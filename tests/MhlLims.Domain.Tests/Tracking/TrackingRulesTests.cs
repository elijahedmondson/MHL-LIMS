using MhlLims.Domain.Core;
using MhlLims.Domain.Security;
using MhlLims.Domain.Tracking;

namespace MhlLims.Domain.Tests.Tracking;

/// <summary>Reading scans, choosing an animal's line, and whether a move can be made (tracking, part 1).</summary>
public class TrackingRulesTests
{
    [Theory]
    [InlineData("27000123", "27000123", null)]
    [InlineData(" 27000123\r\n", "27000123", null)]
    [InlineData("MHL# 27000123", "27000123", null)]
    [InlineData("PHL#27000545", "27000545", null)]
    [InlineData("26000404A", "26000404", "an old label")]
    [InlineData("27000123-B3-S02", "27000123", "27000123-B3-S02")]
    [InlineData("27000123-b3", "27000123", "27000123-B3")]
    public void MHL_numbers_are_read_from_jars_blocks_slides_and_old_labels(string scanned, string phl, string? noteContains)
    {
        var r = TrackingRules.ReadScan(scanned);
        Assert.Equal(ScanKind.MhlNumber, r.Kind);
        Assert.Equal(phl, r.PhlNumber);
        Assert.Null(r.Problem);
        if (noteContains is null) Assert.Null(r.Note);
        else Assert.Contains(noteContains, r.Note, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData("270123", "270123")]
    [InlineData("270123a", "270123A")]
    [InlineData("Req.ID 270368", "270368")]
    [InlineData("REQUEST 270368", "270368")]
    [InlineData("HP270150", "270150")]
    [InlineData("260008-PA", "260008-PA")]
    public void Request_numbers_are_read(string scanned, string number)
    {
        var r = TrackingRules.ReadScan(scanned);
        Assert.Equal(ScanKind.RequestNumber, r.Kind);
        Assert.Equal(number, r.RequestNumber);
        Assert.Null(r.PhlNumber);
    }

    [Fact]
    public void The_slide_label_gives_its_GUID_and_request_and_nothing_else_is_searched()
    {
        // Twenty fields, each followed by a semicolon; the External ID is eight digits but is never taken for an MHL number.
        const string label = "FNLCR;270999;Recut;25009999;12345678;M03;Compound X;PK 5;1;007;NBF 10;Hematox;;;;;Mouse;Femur;Nasal;N/A;";
        var r = TrackingRules.ReadScan(label);
        Assert.Equal(ScanKind.SlideLabel, r.Kind);
        Assert.Equal("25009999", r.PhlNumber);
        Assert.Equal("270999", r.RequestNumber);
        Assert.Null(r.Problem);

        var none = TrackingRules.ReadScan("FNLCR;000000;Study;25009999;;M01;;;1;001;");
        Assert.Equal("25009999", none.PhlNumber);
        Assert.Null(none.RequestNumber);

        var bad = TrackingRules.ReadScan("FNLCR;270999;Study;2500999;;M01;;;1;001;");
        Assert.Equal(ScanKind.SlideLabel, bad.Kind);
        Assert.Null(bad.PhlNumber);
        Assert.Contains("not an 8-digit MHL number", bad.Problem, StringComparison.Ordinal);

        Assert.Equal(ScanKind.Unknown, TrackingRules.ReadScan("FNLCR;270999;Study;25009999").Kind);
    }

    [Theory]
    [InlineData("")]
    [InlineData("   ")]
    [InlineData("hello")]
    [InlineData("2700012")]
    [InlineData("270001234")]
    public void Anything_else_is_not_read(string scanned)
    {
        var r = TrackingRules.ReadScan(scanned);
        Assert.Equal(ScanKind.Unknown, r.Kind);
        Assert.NotNull(r.Problem);
    }

    private static readonly string[] NecPath = ["NECRO", "TRIMM", "EMBED", "MICRO", "STAIN", "PATHO"];
    private static readonly string[] McrtStain = ["MICRO", "STAIN"];

    private static LineChoice Line(int id, int requestId, string number, bool open, string[] areas, string? at, bool first) =>
        new(id, requestId, number, open, areas, at, first);

    [Fact]
    public void One_line_is_that_line_and_none_is_null()
    {
        var only = Line(1, 10, "270123", false, NecPath, "QC-PA", true);
        Assert.Same(only, TrackingRules.PickLine([only], null, "EMBED"));
        Assert.Null(TrackingRules.PickLine([], null, "EMBED"));
    }

    [Fact]
    public void A_follow_on_line_is_picked_when_its_request_does_the_work()
    {
        // The first request is complete; its follow-on (more slides from the blocks) is open and includes Microtomy.
        var first = Line(1, 10, "270123", false, NecPath, "QC-PA", true);
        var follow = Line(2, 20, "270123A", true, McrtStain, "ENTRY", false);
        Assert.Same(follow, TrackingRules.PickLine([first, follow], null, "MICRO"));
        // Named on a slide label: that request's line, whatever else fits.
        Assert.Same(first, TrackingRules.PickLine([first, follow], "270123", "MICRO"));
        // Nothing open: the first line (the move will then be refused, with the reason).
        var closedFollow = follow with { RequestOpen = false };
        Assert.Same(first, TrackingRules.PickLine([first, closedFollow], null, "MICRO"));
    }

    [Fact]
    public void An_open_line_whose_next_step_is_the_area_comes_first_then_one_not_yet_there()
    {
        var a = Line(1, 10, "270123", true, NecPath, "STAIN", true);
        var b = Line(2, 20, "270123A", true, McrtStain, "MICRO", false);
        var c = Line(3, 30, "270123B", true, McrtStain, "ENTRY", false);
        Assert.Same(b, TrackingRules.PickLine([a, b, c], null, "STAIN"));       // b has been cut: Stain is its next step
        Assert.Same(c, TrackingRules.PickLine([a, b, c], null, null));          // no area: the latest open line

        var bThere = b with { CurrentArea = "STAIN" };
        var cThere = c with { CurrentArea = "STAIN" };
        Assert.Same(cThere, TrackingRules.PickLine([a, bThere, cThere], null, "STAIN"));   // all there already: the latest

        var aTrim = a with { CurrentArea = "TRIMM" };
        Assert.Same(aTrim, TrackingRules.PickLine([aTrim, bThere, cThere], null, "STAIN")); // only the first still has to go there
        var noArea = Line(4, 40, "270123C", true, ["PATHO"], "ENTRY", false);
        Assert.Same(aTrim, TrackingRules.PickLine([aTrim, noArea], null, "STAIN"));        // 270123C does not stain
    }

    [Fact]
    public void Complete_goes_to_the_line_that_has_finished_its_own_areas()
    {
        // 270123 has been read by the pathologist; its follow-on for IHC has only been accessioned.
        var first = Line(1, 10, "270123", true, NecPath, "PATHO", true);
        var follow = Line(2, 20, "270123A", true, McrtStain, "ENTRY", false);
        Assert.Same(first, TrackingRules.PickLine([first, follow], null, "QC-PA"));
        Assert.Same(follow, TrackingRules.PickLine([first, follow], null, "MICRO"));
    }

    [Fact]
    public void A_cancelled_line_is_not_chosen_while_another_fits()
    {
        var first = Line(1, 10, "270123", true, NecPath, "TRIMM", true);
        var cancelled = Line(2, 20, "270123A", true, NecPath, "TRIMM", false) with { Cancelled = true };
        Assert.Same(first, TrackingRules.PickLine([first, cancelled], null, "EMBED"));
        var closed = first with { RequestOpen = false };
        Assert.Same(closed, TrackingRules.PickLine([closed, cancelled], null, "EMBED"));
    }

    [Fact]
    public void The_next_step_follows_the_request_track()
    {
        Assert.Equal("ENTRY", TrackingRules.NextArea(NecPath, null));
        Assert.Equal("NECRO", TrackingRules.NextArea(NecPath, "ENTRY"));
        Assert.Equal("PATHO", TrackingRules.NextArea(NecPath, "STAIN"));
        Assert.Equal("QC-PA", TrackingRules.NextArea(NecPath, "PATHO"));
        Assert.Null(TrackingRules.NextArea(NecPath, "QC-PA"));
        Assert.Equal("MICRO", TrackingRules.NextArea(McrtStain, "ENTRY"));
        Assert.Equal("MICRO", TrackingRules.NextArea(McrtStain, "TRIMM"));   // a line area the request skips
        Assert.Null(TrackingRules.NextArea(McrtStain, "STAGE"));            // PHL.exe's staging area is not on the line
    }

    [Fact]
    public void Moves_are_refused_on_closed_requests_and_cancelled_numbers()
    {
        Assert.Equal(MoveCheck.Ok, TrackingRules.CheckMove("27000123", "270123", RequestStatus.Open, SubjectStatus.Active, "TRIMM", "EMBED").Result);
        Assert.Equal(MoveCheck.AlreadyThere, TrackingRules.CheckMove("27000123", "270123", RequestStatus.Open, SubjectStatus.Active, "EMBED", "embed").Result);
        Assert.Equal(MoveCheck.Ok, TrackingRules.CheckMove("27000123", "270123", RequestStatus.Open, SubjectStatus.Active, null, "ENTRY").Result);

        var complete = TrackingRules.CheckMove("27000123", "270123", RequestStatus.Complete, SubjectStatus.Active, "QC-PA", "MICRO");
        Assert.Equal(MoveCheck.Refused, complete.Result);
        Assert.Contains("follow-on", complete.Reason, StringComparison.Ordinal);
        Assert.Equal(MoveCheck.Refused, TrackingRules.CheckMove("27000123", "270123", RequestStatus.Cancelled, SubjectStatus.Active, "ENTRY", "NECRO").Result);
        Assert.Equal(MoveCheck.Refused, TrackingRules.CheckMove("27000123", "270123", RequestStatus.Open, SubjectStatus.Cancelled, "ENTRY", "NECRO").Result);
        Assert.Equal(MoveCheck.Refused, TrackingRules.CheckMove("27000123", "270123", RequestStatus.Open, SubjectStatus.Active, "ENTRY", "ARCHV").Result);
    }

    [Fact]
    public void Line_areas_track_and_notes()
    {
        Assert.True(TrackingRules.IsLineArea("embed"));
        Assert.False(TrackingRules.IsLineArea("BILLN"));
        Assert.False(TrackingRules.IsLineArea(null));
        Assert.True(TrackingRules.InTrack("ENTRY", []));
        Assert.True(TrackingRules.InTrack("QC-PA", []));
        Assert.True(TrackingRules.InTrack("STAIN", McrtStain));
        Assert.False(TrackingRules.InTrack("NECRO", McrtStain));
        Assert.Null(TrackingRules.Note("  "));
        Assert.Equal("recut", TrackingRules.Note(" recut "));
        Assert.Equal(1000, TrackingRules.Note(new string('x', 1200))!.Length);
    }

    [Fact]
    public void Lab_staff_IHC_staff_pathologists_and_the_lab_manager_move_samples()
    {
        Assert.True(Policies.Allows(Policies.MoveSamples, [Roles.LabStaff]));
        Assert.True(Policies.Allows(Policies.MoveSamples, [Roles.Pathologist]));
        Assert.False(Policies.Allows(Policies.MoveSamples, [Roles.Billing, Roles.ReadOnly, Roles.Admin, Roles.HumanTissue]));
    }
}
