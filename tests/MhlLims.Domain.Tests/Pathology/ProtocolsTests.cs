using MhlLims.Domain.Pathology;

namespace MhlLims.Domain.Tests.Pathology;

/// <summary>Necropsy and trim protocols: the pilot's cases (pilot/test/v4.test.mjs, v13.test.mjs) and the rules for saving them.</summary>
public class ProtocolsTests
{
    private static NecropsyProtocol Nec(params (int Seq, string Organ, bool Weigh)[] steps) => new()
    {
        Id = 1, Name = "N", WeighAnimal = true,
        Organs = steps.Select(s => new NecropsyProtocolOrgan { ProtocolId = 1, Sequence = s.Seq, OrganCode = s.Organ, WeighOrgan = s.Weigh }).ToList(),
    };

    private static TrimProtocol Trim(params (string Block, string Organ, string Sex)[] blocks) => new()
    {
        Id = 9, Name = "T",
        Organs = blocks.Select((b, i) => new TrimProtocolOrgan { TrimProtocolId = 9, Sequence = i + 1, BlockNumber = b.Block, OrganCode = b.Organ, Sex = b.Sex }).ToList(),
    };

    private static string OrganSex(string organ) => organ switch { "Testes" => "M", "Ovaries" => "F", _ => "N" };

    [Fact]
    public void A_necropsy_protocol_and_a_trim_protocol_combine_into_the_animals_organ_list_by_sex()
    {
        var nec = Nec((2, "Lungs", true), (1, "Brain", true), (3, "Testes", true), (4, "Ovaries", false));
        var trim = Trim(("1", "Brain", "N"), ("2", "lungs", "N"), ("7", "Testes", "M"), ("7", "Ovaries", "F"), ("9", "Skin", "N"));
        Assert.Equal(new[] { "Brain:1", "Lungs:2", "Ovaries:7", "Skin:9" }, Protocols.Resolve(nec, trim, "F", OrganSex).Organs.Select(o => $"{o.Organ}:{o.Block}"));
        Assert.Equal(new[] { "Brain", "Lungs", "Testes", "Skin" }, Protocols.Resolve(nec, trim, "Male", OrganSex).Organs.Select(o => o.Organ));
        Assert.Equal(5, Protocols.Resolve(nec, trim, "", OrganSex).Organs.Count);   // sex unknown: everything
        Assert.Equal(string.Empty, Protocols.Resolve(nec, null, "F", OrganSex).Organs.Single(o => o.Organ == "Lungs").Block);
        var r = Protocols.Resolve(nec, trim, "F", OrganSex);
        Assert.Equal(("N", "T", 1, 9), (r.Name, r.TrimName, r.NecropsyProtocolId!.Value, r.TrimProtocolId!.Value));
    }

    [Fact]
    public void An_organ_in_several_blocks_gets_a_row_per_block_and_is_weighed_once()
    {
        var rows = Protocols.Resolve(Nec((1, "Spinal cord", true)), Trim(("10", "Spinal cord", "N"), ("11", "Spinal cord", "N")), null, OrganSex).Organs;
        Assert.Equal(new[] { ("10", true), ("11", false) }, rows.Select(o => (o.Block, o.Weigh)));
    }

    [Fact]
    public void Collections_default_to_nothing_ticked_with_the_default_tubes()
    {
        var p = new NecropsyProtocol();
        var c = ProtocolCollections.Of(p);
        Assert.Equal(ProtocolCollections.None, c);
        Assert.Equal(("EDTA (purple top)", "Heparin (green top)"), (c.CbcTube, c.ChemistryTube));
        Assert.False(c.TakesBlood);

        (c with { Cbc = true, Chemistry = true, ChemistryTube = "  Lithium heparin (green top) ", OtherBlood = true, OtherBloodTest = "Plasma for PK",
            OtherBloodTube = "K2EDTA", TailSnip = true, Cytology = true, Biohazard = true, CbcTube = " " }).ApplyTo(p);
        var saved = ProtocolCollections.Of(p);
        Assert.Equal(new ProtocolCollections(true, "EDTA (purple top)", true, "Lithium heparin (green top)", true, "Plasma for PK", "K2EDTA", true, true, true), saved);
        Assert.True(saved.TakesBlood);
        Assert.Equal("CBC: EDTA (purple top); Plasma chemistry: Lithium heparin (green top); Plasma for PK: K2EDTA; Tail snip (for genotyping); Cytology; Biohazard disposal",
            saved.Text());
    }

    [Fact]
    public void What_stops_a_protocol_being_approved()
    {
        var steps = Protocols.CleanSteps([new("Brain", "10% NBF", null, true, false, null), new("brain ", null, null, false, false, null), new(null, null, null, false, false, null), new("", "Bouin's", null, false, false, null)]);
        Assert.Equal(3, steps.Count);   // the blank row is dropped
        var problems = Protocols.NecropsyProblems(" ", steps, ProtocolCollections.None with { OtherBlood = true });
        Assert.Equal(new[] { "The protocol needs a name.", "Every row needs an organ.", "Brain appears more than once.", "Name the other bloodwork test." }, problems);
        Assert.Empty(Protocols.NecropsyProblems("Full", Protocols.CleanSteps([new("Brain", null, null, true, false, null)]), ProtocolCollections.None));
        Assert.Contains("List at least one organ.", Protocols.NecropsyProblems("Full", [], ProtocolCollections.None));

        var blocks = Protocols.CleanBlocks([new("1a", "Brain", "female", "Coronal"), new(null, "Liver", null, null), new(null, null, null, null)]);
        Assert.Equal(new[] { new TrimBlockInput("1A", "Brain", "F", "Coronal"), new TrimBlockInput(null, "Liver", "N", null) }, blocks);
        Assert.Equal(new[] { "Every organ needs a block number." }, Protocols.TrimProblems("Trim A", blocks));
        Assert.Contains("List at least one organ and its block.", Protocols.TrimProblems("Trim A", []));
    }

    [Fact]
    public void The_trim_protocol_shown_with_a_necropsy_protocol()
    {
        var nec = new NecropsyProtocol { Id = 1, Name = "Mouse full" };
        TrimProtocol[] trims = [new() { Id = 5, Name = "Other" }, new() { Id = 6, Name = "mouse full", IsActive = false }, new() { Id = 7, Name = "Used" }];
        Assert.Equal(7, Protocols.SuggestedTrim(nec, trims, [(1, 7), (1, 7), (1, 5), (2, 5)])!.Id);   // the same name is obsolete: the one its studies use most
        trims[1].IsActive = true;
        Assert.Equal(6, Protocols.SuggestedTrim(nec, trims, [(1, 7)])!.Id);
        Assert.Null(Protocols.SuggestedTrim(new NecropsyProtocol { Id = 3, Name = "Lone" }, trims, []));
    }

    [Fact]
    public void Blocks_sort_as_numbers_then_letters()
    {
        var blocks = new List<string> { "10", "2", "10A", "1", "B", "11" };
        blocks.Sort(Protocols.CompareBlocks);
        Assert.Equal(new[] { "1", "2", "10", "10A", "11", "B" }, blocks);
        Assert.Equal(("M", "F", "N"), (Protocols.SexOf(" male"), Protocols.SexOf("F"), Protocols.SexOf("both")));
    }
}
