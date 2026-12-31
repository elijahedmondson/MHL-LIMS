using System.Globalization;

namespace MhlLims.Domain.Pathology;

public enum ProtocolKind { Necropsy, Trim }

/// <summary>
/// What is collected at every necropsy on a protocol, beyond its organs: bloodwork with the tube for each test, a tail
/// snip, cytology and biohazard disposal (pilot/core/protocols.mjs collections; columns of path.NecropsyProtocol). Shown
/// on each necropsy started from the protocol and on the protocol sheet the investigator gets.
/// </summary>
public sealed record ProtocolCollections(
    bool Cbc, string CbcTube, bool Chemistry, string ChemistryTube, bool OtherBlood, string? OtherBloodTest, string? OtherBloodTube,
    bool TailSnip, bool Cytology, bool Biohazard)
{
    public const string DefaultCbcTube = "EDTA (purple top)";
    public const string DefaultChemistryTube = "Heparin (green top)";   // plasma chemistry (open question 86)

    public static ProtocolCollections None { get; } = new(false, DefaultCbcTube, false, DefaultChemistryTube, false, null, null, false, false, false);

    public bool TakesBlood => Cbc || Chemistry || OtherBlood;

    public static ProtocolCollections Of(NecropsyProtocol p)
    {
        ArgumentNullException.ThrowIfNull(p);
        return Clean(new ProtocolCollections(p.CollectCbc, p.CbcTube ?? string.Empty, p.CollectChemistry, p.ChemistryTube ?? string.Empty, p.CollectOtherBlood,
            p.OtherBloodTest, p.OtherBloodTube, p.CollectTailSnip, p.CollectCytology, p.BiohazardDisposal));
    }

    /// <summary>Trimmed and cut to the columns' lengths; a blank CBC or chemistry tube is the default one.</summary>
    public static ProtocolCollections Clean(ProtocolCollections c)
    {
        ArgumentNullException.ThrowIfNull(c);
        return c with
        {
            CbcTube = Protocols.Clip(c.CbcTube, 60) ?? DefaultCbcTube,
            ChemistryTube = Protocols.Clip(c.ChemistryTube, 60) ?? DefaultChemistryTube,
            OtherBloodTest = Protocols.Clip(c.OtherBloodTest, 80),
            OtherBloodTube = Protocols.Clip(c.OtherBloodTube, 60),
        };
    }

    public void ApplyTo(NecropsyProtocol p)
    {
        ArgumentNullException.ThrowIfNull(p);
        var c = Clean(this);
        p.CollectCbc = c.Cbc;
        p.CbcTube = c.CbcTube;
        p.CollectChemistry = c.Chemistry;
        p.ChemistryTube = c.ChemistryTube;
        p.CollectOtherBlood = c.OtherBlood;
        p.OtherBloodTest = c.OtherBloodTest;
        p.OtherBloodTube = c.OtherBloodTube;
        p.CollectTailSnip = c.TailSnip;
        p.CollectCytology = c.Cytology;
        p.BiohazardDisposal = c.Biohazard;
    }

    /// <summary>The ticked collections in words, for the necropsy page and lists: (label, detail such as the tube).</summary>
    public IReadOnlyList<(string Label, string? Detail)> Lines()
    {
        var lines = new List<(string, string?)>();
        if (Cbc) lines.Add(("CBC", CbcTube));
        if (Chemistry) lines.Add(("Plasma chemistry", ChemistryTube));
        if (OtherBlood) lines.Add((string.IsNullOrWhiteSpace(OtherBloodTest) ? "Other bloodwork" : OtherBloodTest.Trim(), string.IsNullOrWhiteSpace(OtherBloodTube) ? null : OtherBloodTube.Trim()));
        if (TailSnip) lines.Add(("Tail snip (for genotyping)", null));
        if (Cytology) lines.Add(("Cytology", null));
        if (Biohazard) lines.Add(("Biohazard disposal", null));
        return lines;
    }

    public string Text() => string.Join("; ", Lines().Select(l => l.Detail is null ? l.Label : $"{l.Label}: {l.Detail}"));
}

/// <summary>A step of a necropsy protocol as typed on the page.</summary>
public sealed record NecropsyStepInput(string? Organ, string? Fixative, string? Freeze, bool Weigh, bool Measure, string? Description);

/// <summary>A block of a trim protocol as typed on the page. Sex: N (both), M or F.</summary>
public sealed record TrimBlockInput(string? Block, string? Organ, string? Sex, string? Description);

/// <summary>One row of an animal's organ list: the necropsy step and the block the trim protocol puts the organ in.</summary>
public sealed record ResolvedOrgan(string Organ, bool Weigh, bool Measure, string? Fixative, string? Freeze, string Block, string? Description);

/// <summary>An animal's protocol: the necropsy protocol's steps with the trim protocol's blocks, for the animal's sex.</summary>
public sealed record ResolvedProtocol(int? NecropsyProtocolId, int? TrimProtocolId, string Name, string TrimName, bool WeighAnimal, Perfusion? Perfusion,
    string Instructions, IReadOnlyList<ResolvedOrgan> Organs, ProtocolCollections Collections);

/// <summary>
/// Necropsy and trim protocols, as Zaphod keeps them (a study names one of each) and as the pilot shows them
/// (pilot/core/protocols.mjs):
/// <list type="bullet">
/// <item>A necropsy protocol lists the organs taken, in order, each with its fixative or freeze, whether it is weighed
/// or measured, and a description; it also says whether the animal is weighed, any perfusion, and what else is
/// collected (<see cref="ProtocolCollections"/>).</item>
/// <item>A trim protocol says which block each organ goes in, and for which sex.</item>
/// <item>When a necropsy starts, the animal's organ list is the necropsy steps in order, each with its block from the
/// trim protocol (an organ in several blocks gets a row per block and is weighed once), then any organ the trim protocol
/// has that the necropsy protocol does not; organs for the other sex are left out once the sex is known
/// (<see cref="Resolve"/>, Zaphod's CreateNecropsyFromProtocol).</item>
/// </list>
/// A changed protocol needs approving again; an obsolete one is kept for the studies and necropsies that used it but
/// cannot be chosen for a study.
/// </summary>
public static class Protocols
{
    public const int NameMax = 100;
    public const int DescriptionMax = 500;
    public const int InstructionsMax = 2000;
    public const int MaxRows = 300;

    /// <summary>Fixatives offered on a step (any other may be typed); Zaphod's own list comes with the migration.</summary>
    public static readonly IReadOnlyList<string> Fixatives = ["10% NBF", "4% PFA", "Bouin's", "Davidson's", "Zinc formalin", "70% ethanol", "None"];

    /// <summary>Ways an organ is frozen, offered on a step.</summary>
    public static readonly IReadOnlyList<string> Freezes = ["Snap freeze (LN2)", "OCT block", "Dry ice", "RNAlater"];

    /// <summary>N (both), M or F from what was typed (Male, F, ...).</summary>
    public static string SexOf(string? value)
    {
        var s = (value ?? string.Empty).Trim().ToUpperInvariant();
        return s.StartsWith('M') ? "M" : s.StartsWith('F') ? "F" : "N";
    }

    public static string SexText(string? sex) => SexOf(sex) switch { "M" => "Male", "F" => "Female", _ => "Both" };

    /// <summary>Steps as typed, cleaned: blank rows dropped, text trimmed and cut to the columns' lengths.</summary>
    public static IReadOnlyList<NecropsyStepInput> CleanSteps(IEnumerable<NecropsyStepInput> steps) =>
        steps.Where(s => !IsBlank(s.Organ) || !IsBlank(s.Fixative) || !IsBlank(s.Freeze) || !IsBlank(s.Description))
            .Take(MaxRows)
            .Select(s => new NecropsyStepInput(Clip(s.Organ, 40), Clip(s.Fixative, 50), Clip(s.Freeze, 25), s.Weigh, s.Measure, Clip(s.Description, 1000)))
            .ToList();

    /// <summary>Blocks as typed, cleaned: blank rows dropped, block numbers in capitals, sex N, M or F.</summary>
    public static IReadOnlyList<TrimBlockInput> CleanBlocks(IEnumerable<TrimBlockInput> blocks) =>
        blocks.Where(b => !IsBlank(b.Block) || !IsBlank(b.Organ) || !IsBlank(b.Description))
            .Take(MaxRows)
            .Select(b => new TrimBlockInput(Clip(b.Block, 10)?.ToUpperInvariant(), Clip(b.Organ, 40), SexOf(b.Sex), Clip(b.Description, 1000)))
            .ToList();

    /// <summary>What stops a necropsy protocol being saved as approved (and is shown on the page meanwhile).</summary>
    public static IReadOnlyList<string> NecropsyProblems(string? name, IReadOnlyList<NecropsyStepInput> steps, ProtocolCollections collections)
    {
        ArgumentNullException.ThrowIfNull(steps);
        ArgumentNullException.ThrowIfNull(collections);
        var problems = new List<string>();
        if (IsBlank(name)) problems.Add("The protocol needs a name.");
        if (steps.Count == 0) problems.Add("List at least one organ.");
        if (steps.Any(s => IsBlank(s.Organ))) problems.Add("Every row needs an organ.");
        var repeated = steps.Where(s => !IsBlank(s.Organ)).GroupBy(s => s.Organ!.Trim(), StringComparer.OrdinalIgnoreCase)
            .Where(g => g.Count() > 1).Select(g => g.First().Organ!.Trim()).ToList();
        if (repeated.Count > 0) problems.Add($"{string.Join(", ", repeated)} {(repeated.Count == 1 ? "appears" : "appear")} more than once.");
        if (collections.OtherBlood && IsBlank(collections.OtherBloodTest)) problems.Add("Name the other bloodwork test.");
        return problems;
    }

    /// <summary>What stops a trim protocol being approved.</summary>
    public static IReadOnlyList<string> TrimProblems(string? name, IReadOnlyList<TrimBlockInput> blocks)
    {
        ArgumentNullException.ThrowIfNull(blocks);
        var problems = new List<string>();
        if (IsBlank(name)) problems.Add("The protocol needs a name.");
        if (blocks.Count == 0) problems.Add("List at least one organ and its block.");
        if (blocks.Any(b => IsBlank(b.Organ))) problems.Add("Every row needs an organ.");
        if (blocks.Any(b => IsBlank(b.Block))) problems.Add("Every organ needs a block number.");
        return problems;
    }

    public static IReadOnlyList<NecropsyStepInput> StepsOf(NecropsyProtocol p) =>
        p.Organs.OrderBy(o => o.Sequence).Select(o => new NecropsyStepInput(o.OrganCode, o.Fixative, o.Freeze, o.WeighOrgan, o.MeasureOrgan, o.Description)).ToList();

    public static IReadOnlyList<TrimBlockInput> BlocksOf(TrimProtocol p) =>
        p.Organs.OrderBy(o => o.Sequence).Select(o => new TrimBlockInput(o.BlockNumber, o.OrganCode, o.Sex, o.Description)).ToList();

    /// <summary>
    /// The animal's organ list from its study's protocols, for its sex (blank = not known: everything).
    /// <paramref name="organSex"/> gives an organ's own sex from the organ list (N, M or F).
    /// </summary>
    public static ResolvedProtocol Resolve(NecropsyProtocol? nec, TrimProtocol? trim, string? sex, Func<string, string> organSex)
    {
        ArgumentNullException.ThrowIfNull(organSex);
        var s = SexOf(sex);
        var known = s is "M" or "F";
        bool ForSex(string? entrySex, string organ)
        {
            if (!known) return true;
            var e = SexOf(entrySex);
            var own = SexOf(organSex(organ));
            return (e == "N" || e == s) && (own == "N" || own == s);
        }
        var trimRows = (trim?.Organs ?? []).OrderBy(o => o.Sequence).Where(o => ForSex(o.Sex, o.OrganCode)).ToList();
        var organs = new List<ResolvedOrgan>();
        foreach (var st in (nec?.Organs ?? []).OrderBy(o => o.Sequence).Where(o => ForSex("N", o.OrganCode)))
        {
            var blocks = trimRows.Where(o => SameOrgan(o.OrganCode, st.OrganCode)).Select(o => o.BlockNumber).ToList();
            if (blocks.Count == 0) blocks.Add(string.Empty);
            for (var i = 0; i < blocks.Count; i++)
                organs.Add(new ResolvedOrgan(st.OrganCode, st.WeighOrgan && i == 0, st.MeasureOrgan && i == 0, Blank(st.Fixative), Blank(st.Freeze), blocks[i], Blank(st.Description)));
        }
        var stepped = new HashSet<string>((nec?.Organs ?? []).Select(o => o.OrganCode.Trim()), StringComparer.OrdinalIgnoreCase);
        foreach (var o in trimRows.Where(o => !stepped.Contains(o.OrganCode.Trim())))
            organs.Add(new ResolvedOrgan(o.OrganCode, false, false, null, null, o.BlockNumber, Blank(o.Description)));
        var instructions = string.Join("\n", new[] { nec?.Instructions, trim?.Instructions }.Where(x => !IsBlank(x)).Select(x => x!.Trim()));
        return new ResolvedProtocol(nec?.Id, trim?.Id, nec?.Name ?? trim?.Name ?? "No protocol", trim?.Name ?? string.Empty, nec?.WeighAnimal ?? true,
            nec?.Perfusion, instructions, organs, nec is null ? ProtocolCollections.None : ProtocolCollections.Of(nec));
    }

    /// <summary>
    /// The trim protocol to show with a necropsy protocol: the one of the same name that is not obsolete, else the one
    /// the studies using the necropsy protocol use. <paramref name="studyLinks"/>: each study's (necropsy, trim) protocol ids.
    /// </summary>
    public static TrimProtocol? SuggestedTrim(NecropsyProtocol nec, IReadOnlyList<TrimProtocol> trims, IEnumerable<(int? Necropsy, int? Trim)> studyLinks)
    {
        ArgumentNullException.ThrowIfNull(nec);
        ArgumentNullException.ThrowIfNull(trims);
        var same = trims.FirstOrDefault(t => t.IsActive && string.Equals(t.Name.Trim(), nec.Name.Trim(), StringComparison.OrdinalIgnoreCase));
        if (same is not null) return same;
        var used = studyLinks.Where(l => l.Necropsy == nec.Id && l.Trim is not null)
            .GroupBy(l => l.Trim!.Value).OrderByDescending(g => g.Count()).Select(g => g.Key);
        return used.Select(id => trims.FirstOrDefault(t => t.Id == id && t.IsActive)).FirstOrDefault(t => t is not null);
    }

    /// <summary>Block numbers in the order a person reads them: 2 before 10, then letters (10A after 10).</summary>
    public static int CompareBlocks(string? a, string? b)
    {
        static (long Number, string Tail) Split(string? s)
        {
            var t = (s ?? string.Empty).Trim();
            var digits = new string(t.TakeWhile(char.IsAsciiDigit).ToArray());
            return digits.Length is > 0 and <= 18
                ? (long.Parse(digits, NumberStyles.None, CultureInfo.InvariantCulture), t[digits.Length..])
                : (long.MaxValue, t);
        }
        var (na, ra) = Split(a);
        var (nb, rb) = Split(b);
        var byNumber = na.CompareTo(nb);
        return byNumber != 0 ? byNumber : string.Compare(ra, rb, StringComparison.OrdinalIgnoreCase);
    }

    internal static string? Clip(string? s, int max)
    {
        if (string.IsNullOrWhiteSpace(s)) return null;
        var t = s.Trim();
        return t.Length <= max ? t : t[..max].TrimEnd();
    }

    private static bool IsBlank(string? s) => string.IsNullOrWhiteSpace(s);

    private static string? Blank(string? s) => string.IsNullOrWhiteSpace(s) ? null : s.Trim();

    private static bool SameOrgan(string a, string b) => string.Equals(a.Trim(), b.Trim(), StringComparison.OrdinalIgnoreCase);
}
