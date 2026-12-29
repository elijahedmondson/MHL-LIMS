using MhlLims.Domain.Core;

namespace MhlLims.Domain.Tests.Core;

public class NasSyncTests
{
    private static readonly DateTime Submitted = new(2026, 9, 14, 10, 30, 15, 250);

    private static NasFeedRow Row(string display, int area, string areaName, decimal? authorized, decimal? estimate,
        decimal? adjusted = null, string status = "Work In Progress", DateTime? submitted = null, int? nasId = null) =>
        new(nasId, display, area, areaName, "Ada", "Lovelace", "ada@nih.gov", "25X0012345.01", "Mouse study",
            12000m, estimate, adjusted, authorized, status, submitted ?? Submitted, Submitted.AddDays(2), null, null, null);

    [Theory]
    [InlineData(null, "CS042523", 42523)]
    [InlineData(null, " cs042523 ", 42523)]
    [InlineData(777, "CS042523", 777)]
    [InlineData(0, "CS000010", 10)]
    public void The_key_is_a_real_id_or_the_CS_digits(int? id, string display, int expected) =>
        Assert.Equal(expected, NasFeed.KeyOf(id, display));

    [Theory]
    [InlineData("CS")]
    [InlineData("CS12A4")]
    [InlineData("NAS-27-0456")]
    [InlineData("")]
    [InlineData("CS000000")]
    public void Other_display_ids_have_no_key(string display) => Assert.Null(NasFeed.KeyOf(null, display));

    [Fact]
    public void Only_NAS_requests_with_an_MHL_row_or_already_in_the_LIMS_are_kept()
    {
        var rows = new[]
        {
            Row("CS000001", 18, "Molecular Histopathology Laboratory (MHL)", 5000m, 5000m),
            Row("CS000002", 10, "FSGC - Illumina (CCR)", 900m, 900m),
            Row("CS000003", 20, "Animal Diagnostic Laboratory Services", 300m, 300m),
        };
        var (records, issues) = NasFeed.Choose(rows, alsoWanted: ["cs000003"]);

        Assert.Equal(new[] { 1, 3 }, records.Select(r => r.Key).ToArray());
        Assert.True(records[0].HasMhlRow);
        Assert.False(records[1].HasMhlRow);
        Assert.Contains(issues, i => i.StartsWith("1 NAS request in the LIMS has no MHL row", StringComparison.Ordinal));
    }

    [Fact]
    public void The_MHL_row_whose_authorization_equals_MHLs_estimate_is_taken()
    {
        // The feed repeats MHL's row once per service area's authorization on a NAS request with two areas.
        var rows = new[]
        {
            Row("CS000010", 18, "Molecular Histopathology Laboratory (MHL)", 7000m, 3000m),   // the other area's authorization
            Row("CS000010", 18, "Molecular Histopathology Laboratory (MHL)", 3000m, 3000m),   // MHL's
            Row("CS000010", 33, "Mouse Modeling & Cryopreservation (MMC)", 7000m, 9000m),
        };
        var (records, issues) = NasFeed.Choose(rows, []);
        var r = Assert.Single(records);
        Assert.Equal(3000m, r.AuthorizedAmount);
        Assert.False(r.AuthorizedUncertain);
        Assert.Empty(issues);
    }

    [Fact]
    public void An_adjusted_estimate_counts_when_it_is_not_zero()
    {
        var rows = new[]
        {
            Row("CS000011", 18, "MHL", 4500m, 9000m, adjusted: 4500m),
            Row("CS000011", 18, "MHL", 9000m, 9000m, adjusted: 4500m),
        };
        Assert.Equal(4500m, Assert.Single(NasFeed.Choose(rows, []).Records).AuthorizedAmount);
    }

    [Fact]
    public void Disagreeing_MHL_rows_with_no_match_are_flagged()
    {
        var rows = new[]
        {
            Row("CS000012", 18, "MHL", 1000m, 5000m),
            Row("CS000012", 18, "MHL", 2000m, 5000m),
        };
        var (records, issues) = NasFeed.Choose(rows, []);
        Assert.True(Assert.Single(records).AuthorizedUncertain);
        Assert.Contains(issues, i => i.Contains("different authorized amounts", StringComparison.Ordinal));
    }

    [Fact]
    public void Text_is_trimmed_and_dates_are_kept_to_the_second()
    {
        var row = Row(" cs000013 ", 18, " MHL ", 100m, 100m) with { RequesterLastName = "  ", RequestStatus = " Fully Reviewed and Authorized " };
        var r = Assert.Single(NasFeed.Choose([row], []).Records);
        Assert.Equal("CS000013", r.DisplayId);
        Assert.Null(r.RequesterLastName);
        Assert.Equal("Fully Reviewed and Authorized", r.RequestStatus);
        Assert.Equal(new DateTime(2026, 9, 14, 10, 30, 15), r.DateSubmitted);
    }

    [Fact]
    public void The_plan_says_what_is_new_changed_or_the_same()
    {
        var rows = new[]
        {
            Row("CS000020", 18, "MHL", 5000m, 5000m),
            Row("CS000021", 18, "MHL", 6000m, 6000m, status: "Work Completed"),
            Row("CS000022", 18, "MHL", 7000m, 7000m),
        };
        var (records, issues) = NasFeed.Choose(rows, []);

        var same = new NasRequest();
        NasFeed.ApplyTo(same, records.Single(r => r.Key == 20), DateTime.UtcNow);
        var changed = new NasRequest();
        NasFeed.ApplyTo(changed, records.Single(r => r.Key == 21), DateTime.UtcNow);
        changed.RequestStatus = "Work In Progress";
        changed.AuthorizedAmount = 5500m;
        var gone = new NasRequest { Id = 99, RequestDisplayId = "CS000099" };

        var plan = NasFeed.Plan(records, [same, changed, gone], issues, rows.Length);

        Assert.Equal(1, plan.Added);
        Assert.Equal(1, plan.Updated);
        Assert.Equal(1, plan.Unchanged);
        Assert.Equal(1, plan.NotInFeed);
        var update = plan.Items.Single(i => i.Kind == NasPlanKind.Update);
        Assert.Equal(new[] { "Status", "Authorized" }, update.Changes.Select(c => c.Field).ToArray());
        Assert.Equal("$5,500.00", update.Changes[1].Before);
        Assert.Equal("$6,000.00", update.Changes[1].After);
    }

    [Fact]
    public void A_NAS_number_held_under_another_id_is_left_alone()
    {
        var (records, issues) = NasFeed.Choose([Row("CS000030", 18, "MHL", 100m, 100m)], []);
        var other = new NasRequest { Id = 555, RequestDisplayId = "CS000030" };
        var plan = NasFeed.Plan(records, [other], issues, 1);
        Assert.Empty(plan.Items);
        Assert.Contains(plan.Issues, i => i.Contains("under a different id", StringComparison.Ordinal));
    }

    [Fact]
    public void The_budget_counts_the_larger_of_estimate_and_charges_per_request()
    {
        var b = NasBudget.Compute(10000m, billed: null,
        [
            new NasRequestSpend(1, Estimate: 4000m, Charged: 1500m, Released: 1000m),   // estimate is larger
            new NasRequestSpend(2, Estimate: 0m, Charged: 3000m, Released: 3000m),      // no estimate (migrated)
        ]);
        Assert.Equal(7000m, b.Committed);
        Assert.Equal(3000m, b.Remaining);
        Assert.Equal(4500m, b.Spent);
        Assert.False(b.IsOver);
    }

    [Fact]
    public void NAS_billing_the_LIMS_has_not_released_counts_too()
    {
        var b = NasBudget.Compute(5000m, billed: 4800m, [new NasRequestSpend(1, 0m, 3000m, 2000m)]);
        Assert.Equal(2800m, b.Outside);       // 4,800 billed − 2,000 released
        Assert.Equal(5800m, b.Committed);     // 3,000 charged + 2,800 outside
        Assert.Equal(-800m, b.Remaining);
        Assert.True(b.IsOver);
        Assert.Null(NasBudget.Compute(null, null, []).Remaining);
    }

    [Fact]
    public void A_whole_dollar_authorization_is_over_only_from_a_dollar_over()
    {
        Assert.False(NasBudget.Compute(5000m, null, [new NasRequestSpend(1, 0m, 5000.75m, 0m)]).IsOver);
        Assert.True(NasBudget.Compute(5000m, null, [new NasRequestSpend(1, 0m, 5001.00m, 0m)]).IsOver);
        Assert.True(NasBudget.Compute(5000.50m, null, [new NasRequestSpend(1, 0m, 5000.51m, 0m)]).IsOver);
        Assert.False(NasBudget.Compute(null, null, [new NasRequestSpend(1, 0m, 99m, 0m)]).IsOver);
    }

    [Fact]
    public void Feed_times_are_rounded_to_the_second_as_SQL_Server_stores_them()
    {
        var row = Row("CS000014", 18, "MHL", 1m, 1m, submitted: new DateTime(2026, 9, 14, 10, 30, 15, 750));
        Assert.Equal(new DateTime(2026, 9, 14, 10, 30, 16), Assert.Single(NasFeed.Choose([row], []).Records).DateSubmitted);
    }
}
