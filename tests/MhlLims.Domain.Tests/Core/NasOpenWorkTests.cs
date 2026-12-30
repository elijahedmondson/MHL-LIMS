using MhlLims.Domain.Core;

namespace MhlLims.Domain.Tests.Core;

/// <summary>
/// The NAS open-work import: the pilot's reading cases (pilot/test/v15.test.mjs) and the production plan, where NAS's
/// feed owns a NAS request's status and authorization and the spreadsheet only adds what the feed lacks. Everything
/// here is made up: the pilot's sample export or grids written in the tests.
/// </summary>
public class NasOpenWorkTests
{
    private static readonly DateOnly Today = new(2026, 12, 14);
    private const string Mhl = "Molecular Histopathology Laboratory (MHL)";

    private static readonly string[] Head =
    [
        "Request ID", "Submitted", "Requester", "Supervisor", "Lead Service Area", "Status", "Estimate", "Tags", "Total Billed Amount", "Institute/Division",
        "Study or Project Name. Helps groups with more than one NCI-F PID funding source keep track", "Annual FY Budget.  Enter value. e.g. 10,000  Omit the dollar sign.  ",
        "Approval Expiry Date (Select. Click header to change year.", "Colleagues / Authorized Users: List staff", "Additional Comments",
        "Financial account, NCI-F Project ID (e.g., 602.001.001.00#)", "Preferred Annual Approval Billing Start Date",
    ];

    private static string[] Row(string id, string status = "Work In Progress", string estimate = "$1,000.00", string billed = "$0.00",
        string requester = "Pat Example", string supervisor = "Example, Pat", string area = Mhl, string project = "Test project",
        string expires = "N/A", string account = "N/A", string fy = "N/A", string tags = "ODRS/OSTR (-)") =>
        [id, "46360.5", requester, supervisor, area, status, estimate, tags, billed, "NCI-Center for Cancer Research - Bethesda", project, fy, expires, "N/A", "N/A", account, "N/A"];

    private static Workbook Book(params string[][] rows) => new("xlsx", [new Sheet("Your Work", false, rows)], false);

    private static NasOpenWorkFile ReadRows(params string[][] rows) => NasOpenWork.Read(Book([Head, .. rows]), Today);

    private static string Sample => Path.Combine(AppContext.BaseDirectory, "TestData", "nas-open-work", "NAS-open-work-sample.xlsx");

    private static NasRequest Nas(int id, string number, decimal? authorized = 1000m, string status = "Work In Progress", bool? inOpenWork = null,
        DateTime? completed = null) =>
        new()
        {
            Id = id, RequestDisplayId = number, RequesterLastName = "Example", RequesterFirstName = "Pat", AuthorizedAmount = authorized,
            RequestStatus = status, InOpenWork = inOpenWork, DateWorkCompleted = completed,
        };

    // ---------- reading the export ----------

    [Fact]
    public void The_sample_export_is_read_with_every_column_found_by_its_heading()
    {
        var file = NasOpenWork.Read(Spreadsheets.Read(File.ReadAllBytes(Sample), "NAS-open-work-sample.xlsx"), Today);
        Assert.True(file.Ok, file.Error);
        Assert.Equal("Your Work", file.SheetName);
        Assert.Equal(1, file.HeaderRow);
        Assert.Equal(NasOpenWork.Columns.Select(c => c.Key), file.Columns.Select(c => c.Key));
        Assert.Equal(18, file.Rows.Count);
        Assert.Equal(new[] { "CS900506" }, file.Other.Select(r => r.Id));

        var sato = file.Rows.Single(r => r.Id == "CS900474");
        Assert.Equal(("Work In Progress", NasStatusKind.Authorized, 4800m, 1200m, new DateOnly(2026, 12, 10)),
            (sato.Status, sato.Kind, sato.Estimate!.Value, sato.Billed!.Value, sato.Submitted!.Value));
        var cruz = file.Rows.Single(r => r.Id == "CS900503");
        Assert.Equal(("de la Cruz", "Rosa"), (cruz.Requester.Last, cruz.Requester.First));   // from the supervisor column: the same person
        Assert.Equal("WGMCC", cruz.Institute);   // "WGMCC\r\n-N/A": the line break and the empty division gone
        Assert.Equal((10000m, new DateOnly(2027, 9, 30), new DateOnly(2026, 10, 1)), (cruz.FyBudget!.Value, cruz.Expires!.Value, cruz.BillingStart!.Value));
        var ortiz = file.Rows.Single(r => r.Id == "CS900507");
        Assert.Null(ortiz.Estimate);   // "TBD"
        Assert.Equal(new[] { "Total Billed Amount: “see invoice” is not an amount.", "Approval Expiry Date: “next September” is not a date." }, ortiz.Notes);
        Assert.Equal(new[] { "billed", "expires" }, ortiz.Unreadable.Order(StringComparer.Ordinal));
    }

    [Theory]
    [InlineData("$4,250.00", "4250")]
    [InlineData("4,250.37 ", "4250.37")]
    [InlineData("$0.00", "0")]
    [InlineData("(250.00)", "-250")]
    [InlineData("$ (250.00)", "-250")]
    [InlineData("-$1,000.5", "-1000.5")]
    [InlineData("1,000.00 USD", "1000")]
    [InlineData("1.005", "1.01")]
    [InlineData("1200", "1200")]
    [InlineData("N/A", null)]
    [InlineData("", null)]
    [InlineData("n/a", null)]
    [InlineData("-", null)]
    public void Amounts_as_NAS_writes_them(string text, string? expected)
    {
        var (value, error) = NasOpenWork.ParseMoney(text);
        Assert.Null(error);
        decimal? want = expected is null ? null : decimal.Parse(expected, System.Globalization.CultureInfo.InvariantCulture);
        Assert.Equal(want, value);
    }

    [Theory]
    [InlineData("$1,2O0.00")]
    [InlineData("see invoice")]
    [InlineData("12,34")]
    [InlineData("$")]
    [InlineData("--5")]
    [InlineData("99999999999999999999999999999999")]
    public void Text_that_is_not_an_amount_is_reported(string text) => Assert.NotNull(NasOpenWork.ParseMoney(text).Error);

    [Fact]
    public void Dates_text_names_and_statuses_as_NAS_writes_them()
    {
        Assert.Equal(new DateOnly(2026, 12, 10), NasOpenWork.ParseDate("46366.6879347222", Today).Value);   // Submitted, with its time of day
        Assert.Equal(new DateOnly(2027, 8, 27), NasOpenWork.ParseDate("08/27/2027", Today).Value);
        var (blankDate, blankError) = NasOpenWork.ParseDate("N/A", Today);
        Assert.Null(blankDate);
        Assert.Null(blankError);
        Assert.NotNull(NasOpenWork.ParseDate("13/45/2027", Today).Error);

        Assert.Equal("WGMCC -N/A", NasOpenWork.CleanText("WGMCC_x000D_\n-N/A"));
        Assert.Equal("WGMCC", NasOpenWork.CleanInstitute("WGMCC_x000D_\n-N/A"));
        Assert.Equal("NCI-Center for Cancer Research - Bethesda", NasOpenWork.CleanInstitute("NCI-Center for Cancer Research - Bethesda"));
        Assert.Equal(string.Empty, NasOpenWork.CleanText("  N/A "));
        Assert.Equal("abc", NasOpenWork.CleanText("abcdef", 3));

        static string Names(string s) { var n = NasOpenWork.SplitName(s); return $"{n.First}|{n.Last}"; }
        Assert.Equal("Tove|Lindgren", Names("Lindgren, Tove"));
        Assert.Equal("Ronan|St Clair", Names("Ronan St Clair"));
        Assert.Equal("Yasmin|El Amrani", Names("Yasmin El Amrani"));
        Assert.Equal("Pieter|van der Berg", Names("Pieter van der Berg"));
        Assert.Equal("Pat|Example Jr.", Names("Pat Example Jr."));
        Assert.Equal("|Cher", Names("Cher"));

        string[] statuses =
        [
            "Work In Progress", "Fully Reviewed and Authorized", "Pending Requester Acceptance", "Pending Fiscal Authority Review", "Cancelled", "Work Completed",
            "On the moon", "Fully Reviewed & Authorized", "Pending Completion", "Under review", "Not Yet Authorized", "Unauthorized", "Unapproved", "Pending Cancellation", "",
        ];
        NasStatusKind[] kinds =
        [
            NasStatusKind.Authorized, NasStatusKind.Authorized, NasStatusKind.Pending, NasStatusKind.Pending, NasStatusKind.Ended, NasStatusKind.Ended,
            NasStatusKind.Unknown, NasStatusKind.Authorized, NasStatusKind.Pending, NasStatusKind.Pending, NasStatusKind.Pending, NasStatusKind.Pending,
            NasStatusKind.Pending, NasStatusKind.Pending, NasStatusKind.Unknown,
        ];
        Assert.Equal(kinds, statuses.Select(NasOpenWork.StatusKind));

        Assert.Equal("CS012345", NasOpenWork.Key(" cs-012345 "));
        Assert.True(NasOpenWork.LooksLikeNasId("cs-012345"));
        Assert.False(NasOpenWork.LooksLikeNasId("X12"));
        Assert.True(NasOpenWork.IsMhlArea(Mhl));
        Assert.True(NasOpenWork.IsMhlArea(""));
        Assert.True(NasOpenWork.IsMhlArea("Pathology/Histotechnology Laboratory (PHL)"));
        Assert.False(NasOpenWork.IsMhlArea("Laboratory Animal Sciences Program (LASP)"));
    }

    [Fact]
    public void The_headings_are_found_below_title_rows_in_any_order_and_a_longer_heading_does_not_take_a_column_it_only_starts_like()
    {
        string[][] grid = [["Your open work"], ["Exported 12/14/2026"], [], ["Status", "Requester email", "Request ID", "Estimate", "Requester"], ["Work In Progress", "x@nih.gov", "CS000001", "$5.00", "Ann Lee"]];
        var hidden = new Sheet("Hidden", true, new[] { Head, Row("CS999999") });
        var file = NasOpenWork.Read(new Workbook("xlsx", [hidden, new Sheet("Open", false, grid)], false), Today);
        Assert.Equal("Open", file.SheetName);   // a visible sheet first
        Assert.Equal(4, file.HeaderRow);
        Assert.Equal(4, file.Columns.Single(c => c.Key == "requester").Col);
        Assert.Equal(("CS000001", "Lee", 5m), (file.Rows[0].Id, file.Rows[0].Requester.Last, file.Rows[0].Estimate!.Value));

        var noEstimate = NasOpenWork.Read(Book(["Request ID", "Status", "Requester"], ["CS000001", "Work In Progress", "A B"]), Today);
        Assert.False(noEstimate.Ok);
        Assert.Contains("no Estimate column", noEstimate.Error, StringComparison.Ordinal);
        Assert.Contains("does not look like the NAS open-work export", NasOpenWork.Read(Book(["Animal ID", "Group"]), Today).Error, StringComparison.Ordinal);
    }

    [Fact]
    public void Lines_without_a_Request_ID_and_repeated_Request_IDs_are_left_out_and_reported()
    {
        var file = ReadRows(Row("CS000001"), Row(""), Row("cs000001"), [], Row("X12"), Row("#"));
        Assert.Equal(new[] { "CS000001", "X12" }, file.Rows.Select(r => r.Id));
        Assert.Equal(
            new[] { (3, "No Request ID, so the line was left out."), (4, "CS000001 is on line 2 too, so this line was left out."), (7, "“#” is not a Request ID, so the line was left out.") },
            file.Problems.Select(p => (p.Line!.Value, p.Text)));
        Assert.Contains("does not look like a NAS request ID", file.Rows[1].Notes[0], StringComparison.Ordinal);
    }

    // ---------- the plan ----------

    [Fact]
    public void The_import_keeps_what_only_the_spreadsheet_has_and_never_changes_the_feeds_status_or_authorization()
    {
        var nas = Nas(474, "CS900474", authorized: 4800m);
        var file = ReadRows(Row("CS900474", estimate: "$4,800.00", billed: "$1,200.00", project: "RNAscope on glioma blocks", fy: "$10,000.00", expires: "09/30/2027",
            supervisor: "Sato, Kenji", tags: "ODRS"));
        var plan = NasOpenWork.Plan(file, [nas], Today, (n, next) => NasBudget.Compute(n.AuthorizedAmount, next.TotalBilledAmount, []));
        var u = Assert.Single(plan.Updates);
        Assert.Equal(
            new[] { "TotalBilledAmount", "AnnualBudget", "ApprovalExpires", "SupervisorName", "InstituteDivision", "ProjectName", "NasTags" },
            u.Changes.Select(c => c.Field));
        Assert.Equal<(string, string?, string?)>(("Billed in NAS", null, "$1,200.00"), (u.Changes[0].Label, u.Changes[0].From, u.Changes[0].To));
        Assert.Empty(u.Warnings);
        Assert.Equal(3600m, u.Budget!.Remaining);   // NAS's billing from before the LIMS counts against what is left

        u.Next.ApplyTo(nas);
        Assert.Equal((4800m, "Work In Progress", 1200m, "Sato, Kenji"), (nas.AuthorizedAmount!.Value, nas.RequestStatus, nas.TotalBilledAmount!.Value, nas.SupervisorName));
        var again = NasOpenWork.Plan(file, [nas], Today);
        Assert.Empty(again.Updates);
        Assert.Single(again.Unchanged);
    }

    [Fact]
    public void An_authorized_estimate_the_feed_does_not_have_is_pointed_out_and_the_feeds_amount_kept()
    {
        var file = ReadRows(Row("CS900430", estimate: "$3,500.00"), Row("CS900431", estimate: "$700.00"));
        var plan = NasOpenWork.Plan(file, [Nas(430, "CS900430", authorized: 3000m), Nas(431, "CS900431", authorized: null)], Today);
        var all = plan.Updates.Concat(plan.Unchanged).ToList();
        Assert.Contains(all.Single(u => u.NasId == 430).Warnings, w => w.StartsWith("NAS's open work shows $3,500.00 authorized; NAS's feed gave $3,000.00. The LIMS keeps the feed's amount", StringComparison.Ordinal));
        Assert.Contains(all.Single(u => u.NasId == 431).Warnings, w => w.Contains("NAS's feed gives no authorized amount yet", StringComparison.Ordinal));
        Assert.DoesNotContain(all.SelectMany(u => u.Changes), c => c.Field == "AuthorizedAmount");
    }

    [Fact]
    public void NAS_shows_estimates_to_the_dollar_so_a_whole_dollar_estimate_within_a_dollar_is_the_same()
    {
        Assert.True(NasOpenWork.SameEstimate(4250m, 4250.37m));
        Assert.False(NasOpenWork.SameEstimate(4251m, 4250.37m));
        Assert.False(NasOpenWork.SameEstimate(4250.5m, 4250.37m));   // not a whole-dollar figure: it is what NAS says
        Assert.True(NasOpenWork.SameEstimate(4776m, 4776.99m));      // cut to the dollar
        Assert.True(NasOpenWork.SameEstimate(4777m, 4776.5m));       // rounded
        Assert.False(NasOpenWork.SameEstimate(100m, null));

        var plan = NasOpenWork.Plan(ReadRows(Row("CS900471", estimate: "$5,000.00")), [Nas(471, "CS900471", authorized: 4999.6m)], Today);
        Assert.Empty(plan.Updates.Concat(plan.Unchanged).Single().Warnings);
        // And billing less than a dollar over the estimate is not worth a warning.
        Assert.Empty(NasOpenWork.Plan(ReadRows(Row("CS900471", estimate: "$2,894.00", billed: "$2,894.12")), [Nas(471, "CS900471", authorized: 2894m)], Today)
            .Updates.Single().Warnings);
        Assert.Contains("NAS has billed $6,512.75, $112.75 more than its $6,400.00 estimate.",
            NasOpenWork.Plan(ReadRows(Row("CS900501", estimate: "$6,400.00", billed: "$6,512.75")), [Nas(501, "CS900501", authorized: 6400m)], Today).Updates.Single().Warnings);
    }

    [Fact]
    public void A_revised_estimate_not_authorized_yet_is_kept_beside_the_authorization_until_NAS_authorizes_it()
    {
        var nas = Nas(441, "CS900441", authorized: 2400m, status: "Pending Requester Acceptance");
        var plan = NasOpenWork.Plan(ReadRows(Row("CS900441", status: "Pending Requester Acceptance", estimate: "$3,100.00")), [nas], Today);
        var u = plan.Updates.Single();
        var waiting = u.Changes.Single(c => c.Field == "PendingEstimate");
        Assert.Equal<(string, string?, string?)>(("New estimate waiting for authorization", null, "$3,100.00"), (waiting.Label, waiting.From, waiting.To));
        Assert.Contains("NAS has a new estimate of $3,100.00 that is not authorized yet; the LIMS keeps the $2,400.00 authorized until it is.", u.Warnings);
        Assert.Equal(1, plan.NotAuthorizedYet);
        u.Next.ApplyTo(nas);

        // A status the LIMS does not know leaves it as it was; once NAS authorizes, it goes.
        var unknown = NasOpenWork.Plan(ReadRows(Row("CS900441", status: "On hold", estimate: "$3,100.00")), [nas], Today).Unchanged.Single();
        Assert.Contains(unknown.Warnings, w => w.StartsWith("The LIMS does not know the NAS status “On hold”", StringComparison.Ordinal));
        nas.AuthorizedAmount = 3100m;
        var authorized = NasOpenWork.Plan(ReadRows(Row("CS900441", estimate: "$3,100.00")), [nas], Today).Updates.Single();
        Assert.Equal<(string, string?, string?)>(("PendingEstimate", "$3,100.00", null), (authorized.Changes[0].Field, authorized.Changes[0].From, authorized.Changes[0].To));
    }

    [Fact]
    public void An_unreadable_estimate_leaves_a_waiting_estimate_and_it_stops_showing_once_the_feed_authorizes_it()
    {
        var nas = Nas(441, "CS900441", authorized: 2400m, status: "Pending Requester Acceptance");
        nas.PendingEstimate = 3100m;
        var plan = NasOpenWork.Plan(ReadRows(Row("CS900441", status: "Pending Requester Acceptance", estimate: "see quote")), [nas], Today);
        var u = plan.Updates.Concat(plan.Unchanged).Single();
        Assert.Equal(3100m, u.Next.PendingEstimate);
        Assert.DoesNotContain("NAS gives no estimate for it.", u.Warnings);
        Assert.Contains(plan.Problems, p => p.Text.StartsWith("Estimate: ", StringComparison.Ordinal));

        Assert.True(NasOpenWork.IsWaiting(3100m, 2400m, true));
        Assert.True(NasOpenWork.IsWaiting(3100m, null, null));
        Assert.False(NasOpenWork.IsWaiting(3100m, 3100m, true));      // the feed has authorized it
        Assert.False(NasOpenWork.IsWaiting(3100m, 3100.40m, true));   // give or take NAS's whole dollars
        Assert.False(NasOpenWork.IsWaiting(3100m, 2400m, false));     // no longer in NAS's open work
        Assert.False(NasOpenWork.IsWaiting(null, 2400m, true));
    }

    [Fact]
    public void A_two_digit_year_on_an_approval_is_this_century()
    {
        Assert.Equal(new DateOnly(2027, 9, 30), NasOpenWork.ParseDate("9/30/27", Today).Value);
        Assert.Equal(new DateOnly(2049, 1, 1), NasOpenWork.ParseDate("1/1/49", Today).Value);
    }

    [Fact]
    public void Approvals_expired_or_expiring_within_30_days_are_flagged()
    {
        var plan = NasOpenWork.Plan(ReadRows(Row("CS900446", expires: "11/30/2026"), Row("CS900447", expires: "01/13/2027"), Row("CS900448", expires: "01/14/2027")),
            [Nas(446, "CS900446"), Nas(447, "CS900447"), Nas(448, "CS900448")], Today);
        var all = plan.Updates.Concat(plan.Unchanged).ToDictionary(u => u.NasId);
        Assert.Contains("Its NAS approval expired on 30 Nov 2026.", all[446].Warnings);
        Assert.Contains("Its NAS approval expires on 13 Jan 2027.", all[447].Warnings);
        Assert.DoesNotContain(all[448].Warnings, w => w.Contains("approval", StringComparison.Ordinal));
    }

    [Fact]
    public void Rows_the_LIMS_does_not_have_are_shown_and_never_added()
    {
        var plan = NasOpenWork.Plan(ReadRows(Row("CS900501"), Row("CS900504", status: "Pending Fiscal Authority Review"), Row("CS900507", estimate: "TBD")), [], Today);
        Assert.Empty(plan.Updates);
        Assert.Equal(new[] { "CS900501", "CS900504", "CS900507" }, plan.NotInLims.Select(n => n.Row.Id));
        Assert.StartsWith("Not in the LIMS yet. NAS's feed adds MHL's NAS requests", plan.NotInLims[0].Why, StringComparison.Ordinal);
        Assert.Equal("Not in the LIMS; its NAS status is not authorized yet.", plan.NotInLims[1].Why);
    }

    [Fact]
    public void Only_NAS_requests_seen_in_an_earlier_export_are_missing_and_others_are_counted()
    {
        var existing = new[]
        {
            Nas(1, "CS900001", inOpenWork: true),                                    // in this file
            Nas(2, "CS900002", inOpenWork: true),                                    // was in open work, not now: missing
            Nas(3, "CS900003"),                                                      // never in an export, open: counted
            Nas(4, "CS900004", completed: new DateTime(2026, 5, 1)),                 // never in an export, completed: neither
            Nas(5, "CS900005", inOpenWork: false),                                   // already marked
            Nas(6, "CS900006", inOpenWork: true),                                    // in the file as another service area's row
        };
        var plan = NasOpenWork.Plan(ReadRows(Row("CS900001"), Row("CS900006", area: "Laboratory Animal Sciences Program (LASP)")), existing, Today);
        Assert.Equal(new[] { 2 }, plan.Missing.Select(m => m.NasId));
        Assert.Equal(1, plan.OpenNeverInExport);
        Assert.Equal(6, Assert.Single(plan.Other).NasId);

        // A file with no MHL rows (the wrong export, or a filtered one) says nothing about what is missing.
        var empty = NasOpenWork.Plan(ReadRows(Row("CS900006", area: "Laboratory Animal Sciences Program (LASP)")), existing, Today);
        Assert.Empty(empty.Missing);
        Assert.Equal(0, empty.OpenNeverInExport);
    }

    [Fact]
    public void What_NAS_and_the_feed_say_differently_about_open_and_finished_work_is_pointed_out()
    {
        var existing = new[]
        {
            Nas(474, "CS900474", inOpenWork: false),                                              // back in open work
            Nas(389, "CS900389", completed: new DateTime(2026, 6, 30)),                           // completed in the feed, open in NAS's work
            Nas(471, "CS900471"),                                                                 // NAS shows it cancelled; the feed has no date yet
            Nas(480, "CS900480", status: "Pending Fiscal Authority Review"),                      // the feed is behind
        };
        var plan = NasOpenWork.Plan(ReadRows(Row("CS900474"), Row("CS900389"), Row("CS900471", status: "Cancelled"), Row("CS900480")), existing, Today);
        var all = plan.Updates.Concat(plan.Unchanged).ToDictionary(u => u.NasId);
        Assert.Contains("Back in NAS open work: it was missing from an earlier export.", all[474].Warnings);
        Assert.Contains(all[389].Warnings, w => w.StartsWith("NAS's feed shows its work completed on 30 Jun 2026, but NAS's open work lists it as “Work In Progress”.", StringComparison.Ordinal));
        Assert.Contains("NAS shows it as Cancelled. The LIMS shows it closed once NAS's feed has its completion or cancellation date.", all[471].Warnings);
        Assert.Contains("NAS's feed has the status “Pending Fiscal Authority Review”; the open work has “Work In Progress”.", all[480].Warnings);
        Assert.Equal(1, plan.Finished);
    }

    [Fact]
    public void A_column_the_file_lacks_or_a_cell_it_cannot_read_leaves_the_LIMS_value_as_it_was()
    {
        var nas = Nas(474, "CS900474", authorized: 4800m);
        nas.NasTags = "ODRS";
        nas.AnnualBudget = 9000m;
        nas.TotalBilledAmount = 500m;
        var noTags = NasOpenWork.Read(Book(["Request ID", "Status", "Estimate", "Annual FY Budget", "Total Billed Amount"],
            ["CS900474", "Work In Progress", "$4,800.00", "lots", "see invoice"]), Today);
        var plan = NasOpenWork.Plan(noTags, [nas], Today);
        var u = plan.Unchanged.Single();
        Assert.Equal(("ODRS", 9000m, 500m), (u.Next.NasTags, u.Next.AnnualBudget!.Value, u.Next.TotalBilledAmount!.Value));
        Assert.Equal(2, plan.Problems.Count);
    }

    [Fact]
    public void A_NAS_request_over_its_authorization_with_NAS_billing_is_flagged()
    {
        var plan = NasOpenWork.Plan(ReadRows(Row("CS900474", estimate: "$4,800.00", billed: "$4,000.00")), [Nas(474, "CS900474", authorized: 4800m)], Today,
            (n, next) => NasBudget.Compute(n.AuthorizedAmount, next.TotalBilledAmount, [new NasRequestSpend(1, Estimate: 2000m, Charged: 500m, Released: 0m)]));
        Assert.Contains("Its requests' estimates and charges, with what NAS has billed beyond the LIMS's billing files, come to $6,000.00, $1,200.00 more than the $4,800.00 authorized.",
            plan.Updates.Single().Warnings);
    }

    [Fact]
    public void The_fingerprint_follows_what_the_import_would_change()
    {
        var file = ReadRows(Row("CS900474", billed: "$1,200.00"));
        var a = NasOpenWork.Plan(file, [Nas(474, "CS900474")], Today);
        var b = NasOpenWork.Plan(file, [Nas(474, "CS900474")], Today);
        var c = NasOpenWork.Plan(ReadRows(Row("CS900474", billed: "$1,300.00")), [Nas(474, "CS900474")], Today);
        Assert.Equal(a.Fingerprint("f"), b.Fingerprint("f"));
        Assert.NotEqual(a.Fingerprint("f"), c.Fingerprint("f"));
        Assert.NotEqual(a.Fingerprint("f"), a.Fingerprint("g"));
        Assert.Equal(16, a.Fingerprint("f").Length);
    }
}
