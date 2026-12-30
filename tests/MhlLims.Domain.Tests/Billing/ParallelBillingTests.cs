using MhlLims.Domain.Billing;

namespace MhlLims.Domain.Tests.Billing;

/// <summary>Running billing alongside PHL.exe: the comparison, request by request and code by code. Made-up numbers.</summary>
public class ParallelBillingTests
{
    private static readonly DateOnly Start = new(2027, 1, 1);
    private static readonly DateOnly End = new(2027, 1, 31);

    private static PhlChargeRow Phl(string req, string code, decimal units, decimal price, int day = 10, DateOnly? extracted = null) =>
        new(req, null, new DateOnly(2027, 1, day), code, units, price, null, extracted);

    private static LimsChargeRow Lims(string req, string code, decimal units, decimal amount, int day = 10,
        ChargeLineStatus status = ChargeLineStatus.Approved, ChargeSourceType source = ChargeSourceType.Event) =>
        new(int.Parse(req[..6], System.Globalization.CultureInfo.InvariantCulture), req, new DateOnly(2027, 1, day), code, units, amount, status, source);

    [Fact]
    public void The_same_work_split_into_different_lines_is_the_same()
    {
        // PHL.exe charged two lines of 2 blocks; the LIMS one line of 4 on another day of the period.
        var c = ParallelBilling.Compare(Start, End,
            [Phl("270333", "HP001001", 2, 12.50m), Phl("270333", "HP001001", 2, 12.50m, day: 11)],
            [Lims("270333", "HP001001", 4, 50m, day: 12)]);
        Assert.True(c.TotalsMatch);
        Assert.True(c.AllSame);
        var r = Assert.Single(c.Requests);
        Assert.Equal(ParallelOutcome.Same, r.Outcome);
        Assert.Equal((2, 50m, 1, 50m), (r.PhlLines, r.PhlAmount, r.LimsLines, r.LimsAmount));
    }

    [Fact]
    public void Differences_are_listed_first_with_what_differs()
    {
        var c = ParallelBilling.Compare(Start, End,
            [
                Phl("270333", "HP001001", 4, 12.50m),
                Phl("270334", "HP001001", 3, 12.50m), Phl("270334", "HP002001", 1, 80m),
                Phl("270335", "HP001006", 2, 20m),
                Phl("270336", "HP001001", 1, 12.50m),
            ],
            [
                Lims("270333", "HP001001", 4, 50m),
                Lims("270334", "HP001001", 2, 25m), Lims("270334", "HP002001", 1, 85m),
                Lims("270337", "HP001001", 1, 12.50m),
                Lims("270335", "HP001006", 2, 40m),
            ]);
        Assert.False(c.TotalsMatch);
        Assert.Equal(c.LimsTotal - c.PhlTotal, c.Difference);
        // Differences first, the largest first (then by number); the requests that match last.
        Assert.Equal(new[] { "270336", "270337", "270334", "270333", "270335" }, c.Requests.Select(r => r.RequestNumber));
        Assert.Equal(ParallelOutcome.Same, c.Requests[^1].Outcome);

        var r334 = c.Requests.Single(r => r.RequestNumber == "270334");
        Assert.Equal(ParallelOutcome.Different, r334.Outcome);
        Assert.Equal("units 3 in PHL.exe, 2 in the LIMS", r334.Codes.Single(x => x.Code == "HP001001").Difference);
        Assert.Equal("same units, different amount (the price differs)", r334.Codes.Single(x => x.Code == "HP002001").Difference);
        Assert.Equal(ParallelOutcome.OnlyInPhl, c.Requests.Single(r => r.RequestNumber == "270336").Outcome);
        Assert.Equal(ParallelOutcome.OnlyInLims, c.Requests.Single(r => r.RequestNumber == "270337").Outcome);
        Assert.Equal(2, c.Count(ParallelOutcome.Same));
        Assert.Equal(1, c.Count(ParallelOutcome.Different));
    }

    [Fact]
    public void Void_lines_and_dates_outside_the_period_are_left_out_and_the_rest_is_described()
    {
        var c = ParallelBilling.Compare(Start, End,
            [Phl("270333", "HP001001", 1, 12.50m, extracted: new DateOnly(2027, 2, 3)), Phl(" 270333 ", "hp001001", 1, 12.50m), Phl("270333", "HP001001", 9, 12.50m) with { ChargeDate = new DateOnly(2026, 12, 31) }],
            [
                Lims("270333", "HP001001", 1, 12.50m, source: ChargeSourceType.Migrated),
                Lims("270333", "HP001001", 1, 12.50m, status: ChargeLineStatus.Pending),
                Lims("270333", "HP001001", 5, 62.50m, status: ChargeLineStatus.Void),
            ]);
        Assert.True(c.AllSame);
        Assert.Equal((2, 25m, 2, 25m), (c.PhlLines, c.PhlTotal, c.LimsLines, c.LimsTotal));
        Assert.Equal((1, 1, 1), (c.PhlExtracted, c.LimsMigrated, c.LimsNotApproved));
    }

    [Fact]
    public void A_PHL_line_amount_is_units_times_price_to_the_cent()
    {
        Assert.Equal(4.17m, Phl("270333", "HP001001", 1, 4.165m).Amount);
        Assert.Equal(-25m, Phl("270333", "HP001001", -2, 12.50m).Amount);
    }

    [Fact]
    public void The_period_and_last_month()
    {
        var today = new DateOnly(2027, 1, 15);
        Assert.Null(ParallelBilling.PeriodProblem(Start, End, today));
        Assert.NotNull(ParallelBilling.PeriodProblem(End, Start, today));
        Assert.NotNull(ParallelBilling.PeriodProblem(new DateOnly(2027, 2, 1), new DateOnly(2027, 2, 2), today));
        Assert.NotNull(ParallelBilling.PeriodProblem(new DateOnly(2025, 1, 1), End, today));
        Assert.Equal((new DateOnly(2026, 12, 1), new DateOnly(2026, 12, 31)), ParallelBilling.LastMonth(today));
        Assert.Equal((new DateOnly(2027, 2, 1), new DateOnly(2027, 2, 28)), ParallelBilling.LastMonth(new DateOnly(2027, 3, 1)));
    }
}
