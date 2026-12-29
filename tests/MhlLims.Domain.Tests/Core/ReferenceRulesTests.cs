using MhlLims.Domain.Core;

namespace MhlLims.Domain.Tests.Core;

public class ReferenceRulesTests
{
    private static readonly string[] ActiveAreas = ["ENTRY", "NECRO", "TRIMM", "MICRO", "STAIN", "PATHO"];

    [Fact]
    public void Every_list_is_described_once()
    {
        Assert.Equal(Enum.GetValues<ReferenceList>().Length, ReferenceRules.Lists.Count);
        Assert.Equal(ReferenceRules.Lists.Count, ReferenceRules.Lists.Select(l => l.List).Distinct().Count());
        // Nothing can be added to a list that cannot be edited.
        Assert.All(ReferenceRules.Lists, l => Assert.True(l.Editable || !l.CanAdd, l.Title));
    }

    [Theory]
    [InlineData(" 10%nbf2 ", "10%NBF2")]
    [InlineData("qc-hp2", "QC-HP2")]
    [InlineData("FORMOL_SALINE", "FORMOL_SALINE")]
    public void New_fixative_codes_are_read_in_capitals(string typed, string expected)
    {
        var (code, problems) = ReferenceRules.CheckNewCode(ReferenceRules.Info(ReferenceList.Fixatives), typed, ["10%NBF", "NONE"]);
        Assert.Empty(problems);
        Assert.Equal(expected, code);
    }

    [Theory]
    [InlineData("", "Enter a code.")]
    [InlineData("10%nbf", "already exists")]
    [InlineData("-X", "capital letters")]
    [InlineData("NEW CODE", "capital letters")]
    [InlineData("ABCDEFGHIJKLMNOPQRSTU", "at most 20")]
    public void Bad_new_codes_are_refused(string typed, string problem)
    {
        var (code, problems) = ReferenceRules.CheckNewCode(ReferenceRules.Info(ReferenceList.Fixatives), typed, ["10%NBF", "NONE"]);
        Assert.Null(code);
        Assert.Contains(problems, p => p.Contains(problem, StringComparison.Ordinal));
    }

    [Fact]
    public void Request_types_and_work_areas_are_not_added_here()
    {
        Assert.NotEmpty(ReferenceRules.CheckNewCode(ReferenceRules.Info(ReferenceList.RequestTypes), "NEW-TYPE", []).Problems);
        Assert.NotEmpty(ReferenceRules.CheckNewCode(ReferenceRules.Info(ReferenceList.WorkAreas), "NEWAR", []).Problems);
    }

    [Fact]
    public void A_request_type_needs_a_name_an_active_start_area_and_a_sensible_turnaround()
    {
        var info = ReferenceRules.Info(ReferenceList.RequestTypes);
        Assert.Empty(ReferenceRules.CheckEdit(info, new ReferenceEdit("Necropsy and pathology", true, 1, "necro", 30), ActiveAreas));
        Assert.Empty(ReferenceRules.CheckEdit(info, new ReferenceEdit("Necropsy and pathology", true, 1, "NECRO", null), ActiveAreas));

        var bad = ReferenceRules.CheckEdit(info, new ReferenceEdit(" ", true, 10000, "IMAGE", 400), ActiveAreas);
        Assert.Equal(4, bad.Count);   // name, order, turnaround, start area not active
        Assert.Contains(bad, p => p.Contains("IMAGE is not an active work area", StringComparison.Ordinal));

        // Making an old type inactive is allowed even if its start area is inactive too.
        Assert.Empty(ReferenceRules.CheckEdit(info, new ReferenceEdit("Old type", false, 1, "IMAGE", null), ActiveAreas));
    }

    [Fact]
    public void Fixed_lists_cannot_be_changed()
    {
        var problems = ReferenceRules.CheckEdit(ReferenceRules.Info(ReferenceList.Priorities), new ReferenceEdit("Urgent", true, 1, null, null), ActiveAreas);
        Assert.Contains(problems, p => p.Contains("fixed", StringComparison.Ordinal));
    }

    [Fact]
    public void A_work_area_in_use_as_a_start_or_billing_default_stays_active()
    {
        (string, string, bool)[] types = [("NEC-PATH", "NECRO", true), ("NEC-BLOCK", "NECRO", true), ("OLD-TYPE", "STAGE", false)];
        (string, string)[] sections = [("NECRO", "NECRO"), ("PATH", "PATHO")];

        var necro = ReferenceRules.WorkAreaDeactivationProblem("NECRO", types, sections);
        Assert.NotNull(necro);
        Assert.Contains("NEC-BLOCK, NEC-PATH", necro, StringComparison.Ordinal);
        Assert.Contains("billing section NECRO", necro, StringComparison.Ordinal);

        Assert.NotNull(ReferenceRules.WorkAreaDeactivationProblem("PATHO", types, sections));
        Assert.Null(ReferenceRules.WorkAreaDeactivationProblem("STAGE", types, sections));   // only an inactive type starts there
        Assert.Null(ReferenceRules.WorkAreaDeactivationProblem("OUT", types, sections));
    }
}
