using MhlLims.Domain.Core;

namespace MhlLims.Domain.Tests.Core;

public class NewRequestRulesTests
{
    private static readonly DateOnly Today = new(2026, 12, 29);

    private static NewRequestInput Valid(int count = 3, IReadOnlyList<NewAnimal>? animals = null) => new(
        NasRequestId: 42523, NoCharge: false, InvestigatorId: 7, RequestTypeCode: "NEC-PATH", ReceivedDate: Today, PriorityCode: "R",
        SpeciesCode: "MOUSE", FixativeCode: "10%NBF", TissueDisposition: "", ZapNumber: null, Description: "Study of mice",
        TypedRequestNumber: null, Count: count, Animals: animals ?? [], EstimateLines: [new NewEstimateLine("NECRO", "HP002001", 3)]);

    [Fact]
    public void Every_PHL_request_type_has_a_plan_and_known_areas()
    {
        string[] areas = ["NECRO", "BLOOD", "TRIMM", "EMBED", "MICRO", "STAIN", "IMAGE", "SPATL", "PATHO"];
        Assert.Equal(23, RequestTypePlans.All.Count);
        Assert.All(RequestTypePlans.All.Values, p => Assert.All(p.Areas, a => Assert.Contains(a, areas)));
        var necPath = RequestTypePlans.For("nec-path");
        Assert.Equal(new[] { "NECRO", "TRIMM", "EMBED", "MICRO", "STAIN", "PATHO" }, necPath.Areas);
        Assert.Equal(3m, necPath.Lines.Single(l => l.ChargeCode == "PA001002").UnitsPerSubject);
        Assert.Empty(RequestTypePlans.For("NEW-TYPE").Lines);
    }

    [Fact]
    public void A_complete_request_has_no_problems() => Assert.Empty(NewRequestRules.Check(Valid(), Today));

    [Fact]
    public void Missing_choices_are_all_reported()
    {
        var input = Valid() with { NasRequestId = null, InvestigatorId = null, RequestTypeCode = " ", SpeciesCode = null, FixativeCode = "", PriorityCode = "X" };
        Assert.Equal(6, NewRequestRules.Check(input, Today).Count);
    }

    [Fact]
    public void A_no_charge_request_needs_no_NAS_request()
    {
        var input = Valid() with { NasRequestId = null, NoCharge = true };
        Assert.Empty(NewRequestRules.Check(input, Today));
    }

    [Theory]
    [InlineData(0)]
    [InlineData(501)]
    public void The_number_of_MHL_numbers_is_1_to_500(int count) =>
        Assert.Contains(NewRequestRules.Check(Valid(count), Today), p => p.Contains("1 to 500", StringComparison.Ordinal));

    [Fact]
    public void Dates_in_the_future_or_long_ago_are_refused()
    {
        Assert.NotEmpty(NewRequestRules.Check(Valid() with { ReceivedDate = Today.AddDays(1) }, Today));
        Assert.NotEmpty(NewRequestRules.Check(Valid() with { ReceivedDate = Today.AddDays(-400) }, Today));
    }

    [Fact]
    public void The_animal_list_must_match_the_count_and_have_no_repeats()
    {
        var animals = new[] { new NewAnimal("A1", "M"), new NewAnimal("a1", "F"), new NewAnimal("A3", "X") };
        var problems = NewRequestRules.Check(Valid(4, animals), Today);
        Assert.Contains(problems, p => p.Contains("4 MHL numbers but the animal list has 3", StringComparison.Ordinal));
        Assert.Contains(problems, p => p.Contains("a1 is in the list twice", StringComparison.Ordinal));
        Assert.Contains(problems, p => p.Contains("A3: sex is M, F or U", StringComparison.Ordinal));
    }

    [Fact]
    public void Pasted_animals_are_read_with_their_sex_and_a_header_line_is_skipped()
    {
        var animals = NewRequestRules.ParseAnimals("Animal ID\tSex\r\nM-101\tmale\r\n\r\nM-102, F\nM-103\n \n\"M-104\";unknown");
        Assert.Equal(new[] { "M-101", "M-102", "M-103", "M-104" }, animals.Select(a => a.Label).ToArray());
        Assert.Equal(new string?[] { "M", "F", null, "U" }, animals.Select(a => a.Sex).ToArray());
    }

    [Fact]
    public void New_MHL_numbers_are_labelled_from_the_list_or_counted()
    {
        Assert.Equal(new[] { "M-1", "2", "3" }, NewRequestRules.Labels(3, [new NewAnimal("M-1", null)], restricted: false));
        Assert.Equal(new[] { "Case 1", "Case 2" }, NewRequestRules.Labels(2, [], restricted: true));
    }

    [Theory]
    [InlineData("MOUSE", "MOUSE", false)]
    [InlineData("HUMAN", "HUMAN_DONOR", true)]
    [InlineData("PDX", "PDX_MODEL", true)]
    [InlineData("ORGANOID", "ORGANOID_LINE", true)]
    [InlineData("DOG", "OTHER_ANIMAL", false)]
    public void Species_decide_the_subject_type(string species, string subjectType, bool restricted) =>
        Assert.Equal((subjectType, restricted), NewRequestRules.SubjectTypeFor(species));

    [Fact]
    public void STAT_halves_the_turnaround()
    {
        Assert.Equal(Today.AddDays(30), NewRequestRules.DueDate(Today, 30, "R"));
        Assert.Equal(Today.AddDays(15), NewRequestRules.DueDate(Today, 30, "S"));
        Assert.Equal(Today.AddDays(4), NewRequestRules.DueDate(Today, 7, "S"));
        Assert.Equal(Today.AddDays(1), NewRequestRules.DueDate(Today, 0, "S"));
        Assert.Null(NewRequestRules.DueDate(Today, null, "R"));
    }

    [Theory]
    [InlineData("270333", "270333")]
    [InlineData(" hp 270333a ", "270333A")]
    [InlineData("PA270333", "270333")]
    [InlineData("27033", null)]
    [InlineData("270333AB", null)]
    [InlineData("000000", null)]
    public void Typed_request_numbers_are_tidied(string typed, string? expected) =>
        Assert.Equal(expected, NewRequestRules.NormalizeTypedNumber(typed));

    [Fact]
    public void Typed_numbers_that_exist_or_clash_are_refused()
    {
        Assert.Contains("already exists", NewRequestRules.TypedNumberProblem("270333", exists: true, baseExists: false, transIdClash: null), StringComparison.Ordinal);
        Assert.Contains("Follow-on request", NewRequestRules.TypedNumberProblem("270333A", exists: false, baseExists: true, transIdClash: null), StringComparison.Ordinal);
        Assert.Contains("260333", NewRequestRules.TypedNumberProblem("270333", false, false, "260333"), StringComparison.Ordinal);
        Assert.Null(NewRequestRules.TypedNumberProblem("270333", false, false, null));
    }

    [Fact]
    public void Counters_start_after_the_highest_number_already_used_in_the_year()
    {
        Assert.Equal(537, NewRequestRules.RequestCounterFloor("270536", 27));
        Assert.Equal(537, NewRequestRules.RequestCounterFloor("270536B", 27));
        Assert.Equal(1, NewRequestRules.RequestCounterFloor(null, 27));
        Assert.Equal(1, NewRequestRules.RequestCounterFloor("260999", 27));
        Assert.Equal(1765, NewRequestRules.PhlCounterFloor("27001764", 27));
        Assert.Equal(1, NewRequestRules.PhlCounterFloor("26099999", 27));
    }

    [Fact]
    public void A_follow_on_keeps_its_first_requests_numbers_and_study()
    {
        var followOn = Valid(2) with { FollowOfRequestId = 10, FollowOnSubjectIds = [101, 102] };
        Assert.Empty(NewRequestRules.Check(followOn, Today));
        var bad = followOn with { FollowOnSubjectIds = [101], Animals = [new NewAnimal("A", null), new NewAnimal("B", null)], TypedRequestNumber = "270333", ZapNumber = "ZAP2240" };
        var problems = NewRequestRules.Check(bad, Today);
        Assert.Contains(problems, p => p.Contains("for 1 MHL numbers, not 2", StringComparison.Ordinal));
        Assert.Contains(problems, p => p.Contains("no animal list", StringComparison.Ordinal));
        Assert.Contains(problems, p => p.Contains("cannot be typed", StringComparison.Ordinal));
        Assert.Contains(problems, p => p.Contains("keeps its first request's study", StringComparison.Ordinal));
        Assert.Contains(NewRequestRules.Check(followOn with { FollowOnSubjectIds = [] }, Today), p => p.StartsWith("Choose the MHL numbers", StringComparison.Ordinal));
    }

    [Fact]
    public void Follow_on_numbers_take_the_next_letter()
    {
        Assert.Equal("270123A", NewRequestRules.FollowOnNumber("270123", ["270123"]));
        Assert.Equal("270123C", NewRequestRules.FollowOnNumber("270123", ["270123", "270123A", "270123B"]));
        Assert.Equal("270123C", NewRequestRules.FollowOnNumber("270123", ["270123B", "2701234"]));
        Assert.Null(NewRequestRules.FollowOnNumber("270123", ["270123Z"]));
    }

    [Fact]
    public void A_new_study_needs_a_title_and_a_ZAP_number_in_the_usual_form()
    {
        Assert.Empty(NewRequestRules.Check(Valid() with { NewStudy = new NewStudy(null, "Efficacy study", null) }, Today));
        Assert.Contains(NewRequestRules.Check(Valid() with { NewStudy = new NewStudy("Z-1", " ", null) }, Today), p => p.Contains("ZAP2240", StringComparison.Ordinal));
        Assert.Contains(NewRequestRules.Check(Valid() with { NewStudy = new NewStudy(null, "", null) }, Today), p => p.Contains("title", StringComparison.Ordinal));
        Assert.Contains(NewRequestRules.Check(Valid() with { ZapNumber = "ZAP2215", NewStudy = new NewStudy(null, "T", null) }, Today), p => p.Contains("not both", StringComparison.Ordinal));
        Assert.Equal("ZAP2240", NewRequestRules.NormalizeZap(" zap 2240 "));
        Assert.Null(NewRequestRules.NormalizeZap("ZAP12"));
        Assert.Equal("ZAP2241", NewRequestRules.NextZap(["ZAP2240", "ZAP0999", "junk"]));
        Assert.Equal("ZAP2240", NewRequestRules.NextZap([]));
    }

    [Fact]
    public void An_animals_own_treatment_goes_into_its_notes()
    {
        Assert.Null(NewRequestRules.NotesFor(new NewAnimal("1", "F", Treatment: "Vehicle"), "Vehicle"));
        Assert.Equal("Treatment: Drug 30 mg/kg", NewRequestRules.NotesFor(new NewAnimal("1", "F", Treatment: "Drug 30 mg/kg"), "Drug 10 mg/kg"));
        Assert.Equal("Moribund. Treatment: Drug", NewRequestRules.NotesFor(new NewAnimal("1", "F", Treatment: "Drug", Notes: "Moribund"), null));
    }

    [Fact]
    public void Animals_from_the_spreadsheet_keep_their_details()
    {
        var listed = new ListedAnimal(5, "4101", "G1", "F", "NSG", "", new DateOnly(2026, 7, 6), "", "C-210", "Vehicle", "S", null, "", "Ulcerated", [], []);
        var a = NewAnimal.From(listed);
        Assert.Equal(("4101", "F", "G1", "NSG", (string?)null, "C-210", "S", "Ulcerated"), (a.Label, a.Sex, a.GroupCode, a.Strain, a.Genotype, a.Cage, a.Priority, a.Notes));
        Assert.Equal(new DateOnly(2026, 7, 6), a.BirthDate);
        Assert.Contains(NewRequestRules.CheckAnimals([a with { Priority = "X" }]), p => p.Contains("priority", StringComparison.Ordinal));
        Assert.Contains(NewRequestRules.CheckAnimals([a with { Cage = new string('c', 31) }]), p => p.Contains("cage is longer than 30", StringComparison.Ordinal));
    }
}
