using MhlLims.Domain.Billing;

namespace MhlLims.Domain.Tests.Billing;

/// <summary>Billing batches: periods, the warnings before release, and file names (the pilot's billing preview and release).</summary>
public class BillingBatchRulesTests
{
    private static readonly DateOnly Today = new(2027, 1, 15);

    [Fact]
    public void A_period_ends_on_or_after_it_starts_and_not_after_today()
    {
        Assert.Null(BillingBatchRules.PeriodProblem(new DateOnly(2027, 1, 8), new DateOnly(2027, 1, 14), Today));
        Assert.Null(BillingBatchRules.PeriodProblem(Today, Today, Today));
        Assert.NotNull(BillingBatchRules.PeriodProblem(new DateOnly(2027, 1, 14), new DateOnly(2027, 1, 8), Today));
        Assert.NotNull(BillingBatchRules.PeriodProblem(Today, Today.AddDays(1), Today));
    }

    [Fact]
    public void The_period_offered_starts_at_the_earliest_charge_waiting_or_after_the_last_batch()
    {
        Assert.Equal((new DateOnly(2027, 1, 8), Today), BillingBatchRules.DefaultPeriod(new DateOnly(2027, 1, 7), new DateOnly(2027, 1, 10), Today));
        Assert.Equal((new DateOnly(2026, 12, 20), Today), BillingBatchRules.DefaultPeriod(new DateOnly(2027, 1, 7), new DateOnly(2026, 12, 20), Today));
        Assert.Equal((new DateOnly(2027, 1, 3), Today), BillingBatchRules.DefaultPeriod(null, new DateOnly(2027, 1, 3), Today));
        Assert.Equal((Today, Today), BillingBatchRules.DefaultPeriod(null, null, Today));
        Assert.Equal((Today, Today), BillingBatchRules.DefaultPeriod(Today, null, Today));   // a batch ended today: nothing earlier to start from
    }

    [Fact]
    public void Requests_the_extract_cannot_tell_apart_are_named()
    {
        var clash = Assert.Single(BillingBatchRules.TransIdClashes(
        [
            new("HP", "260097A", "25X0012345.01"), new("HP", "250097A", "25X0012345.01"), new("HP", "270123", null), new("HP", "260097A", null),
        ]));
        Assert.StartsWith("250097A and 260097A both appear as H0097A", clash, StringComparison.Ordinal);
        Assert.Empty(BillingBatchRules.TransIdClashes([new("HP", "270123", null), new("HP", "270124", null)]));
    }

    [Fact]
    public void Project_numbers_not_in_the_Costpoint_form_are_flagged_once_per_request()
    {
        var warnings = BillingBatchRules.ProjectWarnings(
        [
            new("HP", "270124", "600.999.99.01.024.001.0001.001"), new("HP", "270123", null), new("HP", "270125", "25X0012345.01"),
            new("HP", "270123", null),
        ]);
        Assert.Equal(2, warnings.Count);
        Assert.StartsWith("270123 has no project number", warnings[0], StringComparison.Ordinal);
        Assert.Contains("is not in the Costpoint form", warnings[1], StringComparison.Ordinal);
        Assert.Contains("\"0.999.99.0\"", warnings[1], StringComparison.Ordinal);   // characters 3 to 12, as PHL.exe cuts it
    }

    [Fact]
    public void Approved_charges_before_the_period_get_a_warning()
    {
        Assert.Contains("3 approved charges are dated before 2027-01-08 (from 2026-12-20)",
            BillingBatchRules.EarlierApprovedWarning(3, new DateOnly(2026, 12, 20), new DateOnly(2027, 1, 8)), StringComparison.Ordinal);
        Assert.Contains("1 approved charge is", BillingBatchRules.EarlierApprovedWarning(1, new DateOnly(2026, 12, 20), new DateOnly(2027, 1, 8)), StringComparison.Ordinal);
        Assert.Null(BillingBatchRules.EarlierApprovedWarning(0, null, new DateOnly(2027, 1, 8)));
    }

    [Fact]
    public void File_names_follow_PHL_exe_and_never_repeat()
    {
        var end = new DateOnly(2026, 12, 31);
        Assert.Equal("HP261231.txt", BillingBatchRules.FileName(end, []));
        Assert.Equal("HP261231-2.txt", BillingBatchRules.FileName(end, ["HP261231.txt", null]));
        Assert.Equal("HP261231-3.txt", BillingBatchRules.FileName(end, ["hp\\HP261231.txt", "HP261231-2.txt"]));
        Assert.Equal("HP261231.txt", BillingBatchRules.ShortName("hp\\HP261231.txt"));
        Assert.Equal("HP261231.txt", BillingBatchRules.ShortName("HP261231.txt"));
    }

    [Fact]
    public void The_extract_keeps_to_plain_ASCII_so_ANSI_and_UTF8_read_the_same()
    {
        Assert.Equal("Nunez  Jose", Rpt080Extract.Clean("Núñez, José"));
        Assert.Equal("Rivera  Jordan", Rpt080Extract.Clean(" Rivera, Jordan\r\n"));
        Assert.Equal("?rsted", Rpt080Extract.Clean("Ørsted"));
    }
}
