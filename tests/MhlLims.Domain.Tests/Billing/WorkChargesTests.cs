using MhlLims.Domain.Billing;
using MhlLims.Domain.Core;
using MhlLims.Domain.Pathology;
using MhlLims.Domain.Tracking;

namespace MhlLims.Domain.Tests.Billing;

/// <summary>The work charges made as samples move on, with the pilot's cases (pilot/test/v17.test.mjs, answers2.test.mjs).</summary>
public class WorkChargesTests
{
    private static readonly IReadOnlyList<string> Order = TrackingRules.LineAreas;
    private static readonly string[] NecPath = ["TRIMM", "EMBED", "MICRO", "STAIN", "PATHO"];

    private static ChargeCode Code(string code, string unit, bool define = false) => new() { Code = code, UnitOfMeasure = unit, RequiresDescription = define };

    // The codes the cases use, as the CY2027 price list has them (src/SeedData/price-list-CY2027.json).
    private static readonly Dictionary<string, ChargeCode> Codes = new[]
    {
        Code("HP003003", "block"), Code("HP004001", "slide"), Code("HP004002", "slide"), Code("HP005003", "slide"),
        Code("HP006004", "slide"), Code("HP005016", "sample"), Code("HP009002", "quarter hour", true), Code("HP009003", "dollar unit", true),
        Code("HP005007", "dollar unit", true),
    }.ToDictionary(c => c.Code);

    private static ChargeCode? CodeOf(string code) => Codes.GetValueOrDefault(code);

    private static EstimatePart L(string section, string code, decimal units) => new(section, code, units);

    [Fact]
    public void An_MHL_number_finishes_the_area_it_leaves_and_the_skipped_request_areas_unless_it_goes_straight_to_Complete()
    {
        Assert.Equal(new[] { "TRIMM" }, WorkCharges.AreasFinished("TRIMM", "EMBED", NecPath, Order));
        Assert.Equal(new[] { "TRIMM", "EMBED", "MICRO" }, WorkCharges.AreasFinished("TRIMM", "STAIN", NecPath, Order));
        Assert.Equal(new[] { "TRIMM" }, WorkCharges.AreasFinished("TRIMM", "QC-PA", NecPath, Order));
        Assert.Equal(new[] { "TRIMM", "EMBED", "MICRO", "STAIN", "PATHO" }, WorkCharges.AreasFinished("TRIMM", "QC-PA", NecPath, Order, through: true));
        Assert.Empty(WorkCharges.AreasFinished("STAIN", "MICRO", NecPath, Order));
        Assert.Empty(WorkCharges.AreasFinished(null, "ENTRY", NecPath, Order));
        Assert.Empty(WorkCharges.AreasFinished("STAGE", "STAIN", NecPath, Order));   // PHL.exe's staging area is not on the line
        Assert.Equal(new[] { "MICRO" }, WorkCharges.AreasFinished("MICRO", "IMAGE", ["MICRO", "IMAGE"], Order));
    }

    [Fact]
    public void Trim_and_embed_are_one_section_charged_on_leaving_Embed()
    {
        Assert.Equal(
            new[] { new FinishedSection("TRIM_EMBED", "EMBED", true), new FinishedSection("MICROTOMY", "MICRO", true) },
            WorkCharges.SectionsFinished("ENTRY", "STAIN", NecPath, Order));
        Assert.Empty(WorkCharges.SectionsFinished("TRIMM", "EMBED", NecPath, Order));
        Assert.Equal(new[] { new FinishedSection("TRIM_EMBED", "EMBED", false) }, WorkCharges.SectionsFinished("EMBED", "MICRO", NecPath, Order));
        Assert.Equal(new[] { "EMBED" }, WorkCharges.AreasOfSection("TRIM_EMBED"));
    }

    [Fact]
    public void Whole_units_are_shared_so_they_add_up_and_decimals_are_divided_evenly()
    {
        static decimal[] Shares(decimal total, int n) => Enumerable.Range(0, n).Select(i => WorkCharges.ShareOf(total, n, i)).ToArray();
        Assert.Equal(new[] { 3m, 3, 3, 3, 3, 2, 2, 2, 2, 2 }, Shares(25, 10));
        Assert.Equal(Enumerable.Repeat(3m, 12), Shares(36, 12));
        Assert.Equal(new[] { 1m, 1, 1, 0, 0 }, Shares(3, 5));
        Assert.Equal(new[] { 1.25m, 1.25m }, Shares(2.5m, 2));
        Assert.Equal(new[] { 1.17m, 1.17m, 1.16m }, Shares(3.5m, 3));
        Assert.Equal(new[] { 0.17m, 0.17m, 0.16m }, Shares(0.5m, 3));
        Assert.Equal(0m, WorkCharges.ShareOf(10, 4, 4));
        Assert.Equal(0m, WorkCharges.ShareOf(0, 4, 0));
    }

    [Fact]
    public void Labor_reagents_and_custom_stains_are_never_shared_and_the_request_type_fills_in_for_a_missing_section()
    {
        Assert.True(WorkCharges.IsPerSampleCode(CodeOf("HP003003")) && WorkCharges.IsPerSampleCode(CodeOf("HP006004")) && WorkCharges.IsPerSampleCode(CodeOf("HP005016")));
        Assert.False(WorkCharges.IsPerSampleCode(CodeOf("HP009002")) || WorkCharges.IsPerSampleCode(CodeOf("HP009003")) || WorkCharges.IsPerSampleCode(CodeOf("HP005007")));
        Assert.False(WorkCharges.IsPerSampleCode(null));

        var lines = new[] { L("STAIN", "HP005003", 6), L("STAIN", "HP005003", 3), L("STAIN", "HP009002", 8), L("MICROTOMY", "HP004001", 9) };
        Assert.Equal(new[] { new WorkLine("HP005003", 3, 9, WorkUnitsFrom.Estimate) }, WorkCharges.Lines("STAIN", lines, [], 3, 0, CodeOf));

        PlanLine[] plan = [new("TRIM_EMBED", "HP003003", 1), new("MICROTOMY", "HP004001", 1), new("STAIN", "HP005003", 1)];
        Assert.Equal(new[] { new WorkLine("HP003003", 1, null, WorkUnitsFrom.RequestType) }, WorkCharges.Lines("TRIM_EMBED", lines, plan, 3, 2, CodeOf));
        Assert.Empty(WorkCharges.Lines("STAIN", [L("STAIN", "HP009002", 8)], plan, 3, 0, CodeOf));   // all labor: nothing, not the type's work
        Assert.Empty(WorkCharges.Lines("STAIN", [L("STAIN", "HP005007", 150)], plan, 3, 0, CodeOf)); // custom stain only
        Assert.Equal(new[] { new WorkLine("HP003003", 0, 3, WorkUnitsFrom.Estimate) },
            WorkCharges.Lines("TRIM_EMBED", [L("TRIM_EMBED", "HP003003", 3)], [], 5, 4, CodeOf));    // a share of nothing is 0
    }

    [Fact]
    public void Blocks_are_charged_as_the_necropsy_made_them_and_extra_slides_stay_the_estimates_share()
    {
        (string?, bool)[] organs = [("1", false), ("1", false), ("2a", false), ("2A", false), ("3", true), (null, false), ("", false)];
        Assert.Equal(2, WorkCharges.BlocksMade(NecropsyStatus.Approved, organs));
        Assert.Null(WorkCharges.BlocksMade(NecropsyStatus.Draft, organs));
        Assert.Null(WorkCharges.BlocksMade(null, organs));

        var est = new[] { L("MICROTOMY", "HP004001", 36), L("MICROTOMY", "HP004002", 24) };
        var withBlocks = WorkCharges.Lines("MICROTOMY", est, [], 12, 0, CodeOf, blocks: 9);
        Assert.Equal(new[] { new WorkLine("HP004001", 9, null, WorkUnitsFrom.Blocks), new WorkLine("HP004002", 2, 24, WorkUnitsFrom.Estimate) }, withBlocks);
        Assert.Equal("Moved on from Microtomy; one per block the necropsy made (9)", WorkCharges.Note("Microtomy", "Stain", false, withBlocks[0], 12));
        Assert.Equal(new[] { 3m, 2m }, WorkCharges.Lines("MICROTOMY", est, [], 12, 0, CodeOf).Select(l => l.Units));
    }

    [Fact]
    public void Notes_say_what_was_done_and_where_the_units_came_from()
    {
        Assert.Equal("Moved on from Embedding; 3 of the estimate's 36 for 12 MHL numbers",
            WorkCharges.Note("Embedding", "Microtomy", false, new WorkLine("HP003003", 3, 36, WorkUnitsFrom.Estimate), 12));
        Assert.Equal("Embedding (passed on the way to Staining); as estimated",
            WorkCharges.Note("Embedding", "Staining", true, new WorkLine("HP003003", 3, 3, WorkUnitsFrom.Estimate), 1));
        Assert.Equal("Moved on from Staining; the request type's usual work (the estimate has no line for it)",
            WorkCharges.Note("Staining", "Pathology", false, new WorkLine("HP005003", 1, null, WorkUnitsFrom.RequestType), 3));
        Assert.Equal("Investigator's recut: 1 extra slide", WorkCharges.RecutNote(1));
        Assert.Equal("Investigator's recut: 4 extra slides", WorkCharges.RecutNote(4));
    }

    [Fact]
    public void A_voided_charge_is_made_again_only_after_the_sample_came_back_to_the_section()
    {
        // Charged by event 100 on leaving Microtomy, then voided.
        Assert.False(WorkCharges.ChargeAgainAfterVoid("MICROTOMY", 100, [new LaterMove(101, "IMAGE", false)], Order));      // moved on further: the void stands
        Assert.True(WorkCharges.ChargeAgainAfterVoid("MICROTOMY", 100, [new LaterMove(101, "MICRO", false)], Order));       // back to Microtomy
        Assert.True(WorkCharges.ChargeAgainAfterVoid("MICROTOMY", 100, [new LaterMove(101, "EMBED", false)], Order));       // back before it
        Assert.False(WorkCharges.ChargeAgainAfterVoid("MICROTOMY", 100, [new LaterMove(101, "MICRO", true)], Order));       // an investigator's recut is not a return
        Assert.False(WorkCharges.ChargeAgainAfterVoid("MICROTOMY", 100, [new LaterMove(99, "MICRO", false)], Order));       // before the charge
        Assert.False(WorkCharges.ChargeAgainAfterVoid("TRIM_EMBED", 100, [new LaterMove(101, "MICRO", false)], Order));     // after Embed
    }

    // ---------- what one move charges (WorkCharges.PlanFor) ----------

    private static readonly PlanLine[] NecPathPlan = [new("TRIM_EMBED", "HP003003", 3), new("MICROTOMY", "HP004001", 3), new("STAIN", "HP005003", 3)];

    private static WorkMove Move(string from, string to, long eventId = 50, int index = 0, int count = 3, int? blocks = null,
        EstimatePart[]? estimate = null, ChargeOnFile[]? charges = null, LineEvent[]? events = null) =>
        new(7, "27000123", "270123", from, to, eventId, NecPath, estimate ?? [L("TRIM_EMBED", "HP003003", 7), L("MICROTOMY", "HP004001", 7)],
            NecPathPlan, count, index, blocks, charges ?? [], events ?? [new LineEvent(eventId, to, false, null)]);

    private static WorkPlan Plan(WorkMove m) => WorkCharges.PlanFor(m, Order, CodeOf, a => a, s => s);

    [Fact]
    public void Leaving_Embed_charges_the_MHL_numbers_share_of_the_estimate_pointing_at_the_move()
    {
        // 7 blocks over 3 MHL numbers: 3, 2, 2.
        var first = Plan(Move("EMBED", "MICRO", index: 0));
        var c = Assert.Single(first.Charges);
        Assert.Equal(new PlannedWorkCharge("TRIM_EMBED", "HP003003", 3, "Moved on from EMBED; 3 of the estimate's 7 for 3 MHL numbers", 50), c);
        Assert.Equal(2m, Assert.Single(Plan(Move("EMBED", "MICRO", index: 2)).Charges).Units);
        Assert.Empty(Plan(Move("TRIMM", "EMBED")).Charges);                 // leaving Trim charges nothing
        Assert.Empty(Plan(Move("MICRO", "EMBED")).Charges);                 // a move back charges nothing
    }

    [Fact]
    public void Skipping_areas_charges_them_too_and_the_blocks_made_win_over_the_estimate()
    {
        var plan = Plan(Move("TRIMM", "STAIN", blocks: 9));
        Assert.Equal(new[] { ("TRIM_EMBED", "HP003003", 9m), ("MICROTOMY", "HP004001", 9m) },
            plan.Charges.Select(c => (c.Section, c.ChargeCode, c.Units)));
        Assert.Contains("passed on the way to STAIN", plan.Charges[0].Description, StringComparison.Ordinal);
        Assert.Empty(Plan(Move("TRIMM", "QC-PA")).Charges);   // straight to Complete: only Trim was left, which charges nothing
    }

    [Fact]
    public void Once_per_MHL_number_and_section_and_a_void_stands_unless_the_sample_came_back()
    {
        ChargeOnFile Work(bool isVoid, long eventId) => new(7, "TRIM_EMBED", "HP003003", isVoid, true, eventId);
        // Charged by event 20 already: a lab recut back to Embed and on again charges nothing.
        Assert.Empty(Plan(Move("EMBED", "MICRO", charges: [Work(false, 20)])).Charges);
        // Voided, and it has not been back: the void stands.
        Assert.Empty(Plan(Move("EMBED", "MICRO", charges: [Work(true, 20)], events: [new LineEvent(20, "MICRO", false, null), new LineEvent(50, "MICRO", false, null)])).Charges);
        // Voided, then moved back to Embed (event 30), now on again: charged again.
        var again = Plan(Move("EMBED", "MICRO", charges: [Work(true, 20)],
            events: [new LineEvent(20, "MICRO", false, null), new LineEvent(30, "EMBED", false, null), new LineEvent(50, "MICRO", false, null)]));
        Assert.Single(again.Charges);
        // Another MHL number's charge does not count.
        Assert.Single(Plan(Move("EMBED", "MICRO", charges: [new ChargeOnFile(8, "TRIM_EMBED", "HP003003", false, true, 20)])).Charges);
    }

    [Fact]
    public void Work_entered_by_hand_or_migrated_is_not_charged_again()
    {
        var wholeRequest = Plan(Move("EMBED", "MICRO", charges: [new ChargeOnFile(null, "TRIM_EMBED", "HP003003", false, false, null)]));
        Assert.Empty(wholeRequest.Charges);
        Assert.Contains("charged by hand for all its MHL numbers", Assert.Single(wholeRequest.Skipped), StringComparison.Ordinal);
        var thisOne = Plan(Move("EMBED", "MICRO", charges: [new ChargeOnFile(7, "TRIM_EMBED", "HP003003", false, false, null)]));
        Assert.Contains("it already has one entered by hand", Assert.Single(thisOne.Skipped), StringComparison.Ordinal);
        // A voided hand charge, or one for another MHL number, does not stop it.
        Assert.Single(Plan(Move("EMBED", "MICRO", charges: [new ChargeOnFile(7, "TRIM_EMBED", "HP003003", true, false, null), new ChargeOnFile(8, "TRIM_EMBED", "HP003003", false, false, null)])).Charges);
    }

    [Fact]
    public void An_investigators_recut_is_charged_once_when_it_leaves_Microtomy_again()
    {
        // Charged for Microtomy at event 20; sent back for an investigator's recut of 2 extra slides at event 40; now on to Stain.
        ChargeOnFile[] microDone = [new(7, "MICROTOMY", "HP004001", false, true, 20)];
        LineEvent[] events = [new(20, "STAIN", false, null), new(40, "MICRO", true, 2), new(50, "STAIN", false, null)];
        var plan = Plan(Move("MICRO", "STAIN", charges: microDone, events: events));
        var recut = Assert.Single(plan.Charges);
        Assert.Equal(new PlannedWorkCharge("MICROTOMY", "HP004002", 2, "Investigator's recut: 2 extra slides", 40), recut);
        // Already charged (even if that charge was voided since): not again.
        ChargeOnFile[] recutDone = [.. microDone, new(7, "MICROTOMY", "HP004002", true, true, 40)];
        Assert.Empty(Plan(Move("MICRO", "STAIN", charges: recutDone, events: events)).Charges);
        // A recut sent back is not a return for voided Microtomy work.
        ChargeOnFile[] microVoided = [new(7, "MICROTOMY", "HP004001", true, true, 20)];
        var onlyRecut = Plan(Move("MICRO", "STAIN", charges: microVoided, events: events));
        Assert.Equal("HP004002", Assert.Single(onlyRecut.Charges).ChargeCode);
    }

    [Fact]
    public void The_request_type_fills_in_and_labor_only_sections_are_explained()
    {
        // No estimate line for Stain: the type's usual work (3 H&E per MHL number).
        var stain = Plan(Move("STAIN", "PATHO"));
        Assert.Equal(("STAIN", "HP005003", 3m), (stain.Charges[0].Section, stain.Charges[0].ChargeCode, stain.Charges[0].Units));
        // Only labor estimated for Stain: nothing, with the reason.
        var labor = Plan(Move("STAIN", "PATHO", estimate: [L("STAIN", "HP009002", 8)]));
        Assert.Empty(labor.Charges);
        Assert.Contains("entered by hand", Assert.Single(labor.Skipped), StringComparison.Ordinal);
    }

    [Theory]
    [InlineData("MICRO", 1, null)]
    [InlineData("micro", 50, null)]
    [InlineData("STAIN", 2, "back to Microtomy")]
    [InlineData("MICRO", 0, "1 to 50")]
    [InlineData("MICRO", 51, "1 to 50")]
    [InlineData("MICRO", 2.5, "1 to 50")]
    public void An_investigators_recut_is_1_to_50_extra_slides_back_to_Microtomy(string to, double slides, string? problem)
    {
        var p = WorkCharges.RecutProblem(to, (decimal)slides);
        if (problem is null) Assert.Null(p);
        else Assert.Contains(problem, p, StringComparison.Ordinal);
    }
}
