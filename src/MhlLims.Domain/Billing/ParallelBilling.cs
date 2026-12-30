using System.Globalization;

namespace MhlLims.Domain.Billing;

/// <summary>One charge in PHL.exe (FASDATA dbo.phl_charge), as the comparison reads it.</summary>
public sealed record PhlChargeRow(string RequestNumber, string? PhlNumber, DateOnly ChargeDate, string Code, decimal Units, decimal UnitPrice,
    string? Description, DateOnly? ExtractDate)
{
    /// <summary>The line's amount: units × price to the cent, as the Rpt080 extract adds them up.</summary>
    public decimal Amount => Math.Round(Units * UnitPrice, 2, MidpointRounding.AwayFromZero);
}

/// <summary>One charge in the LIMS (billing.ChargeLine, not void), as the comparison reads it.</summary>
public sealed record LimsChargeRow(int RequestId, string RequestNumber, DateOnly ChargeDate, string Code, decimal Units, decimal Amount,
    ChargeLineStatus Status, ChargeSourceType Source);

public enum ParallelOutcome { Same, Different, OnlyInPhl, OnlyInLims }

/// <summary>One charge code on one request, on each side: units and amount.</summary>
public sealed record ParallelCode(string Code, int PhlLines, decimal PhlUnits, decimal PhlAmount, int LimsLines, decimal LimsUnits, decimal LimsAmount)
{
    public bool Same => PhlUnits == LimsUnits && PhlAmount == LimsAmount;

    /// <summary>What differs, in words ("units 4 in PHL.exe, 3 in the LIMS"; "same units, price differs").</summary>
    public string Difference =>
        Same ? string.Empty
        : PhlLines == 0 ? "only in the LIMS"
        : LimsLines == 0 ? "only in PHL.exe"
        : PhlUnits != LimsUnits ? string.Create(CultureInfo.InvariantCulture, $"units {PhlUnits:0.##} in PHL.exe, {LimsUnits:0.##} in the LIMS")
        : "same units, different amount (the price differs)";
}

/// <summary>One request on each side, with its codes.</summary>
public sealed record ParallelRequest(string RequestNumber, int? RequestId, int PhlLines, decimal PhlAmount, int LimsLines, decimal LimsAmount,
    IReadOnlyList<ParallelCode> Codes)
{
    public decimal Difference => LimsAmount - PhlAmount;

    public ParallelOutcome Outcome =>
        PhlLines == 0 ? ParallelOutcome.OnlyInLims
        : LimsLines == 0 ? ParallelOutcome.OnlyInPhl
        : Codes.All(c => c.Same) ? ParallelOutcome.Same
        : ParallelOutcome.Different;
}

/// <summary>
/// The comparison for a period of charge dates: totals on each side, every request (differences first), and what is
/// worth knowing about each side's lines (PHL.exe lines already extracted, LIMS lines brought over from PHL.exe by the
/// migration, LIMS lines not approved yet).
/// </summary>
public sealed record ParallelComparison(DateOnly PeriodStart, DateOnly PeriodEnd, int PhlLines, decimal PhlTotal, int LimsLines, decimal LimsTotal,
    IReadOnlyList<ParallelRequest> Requests, int PhlExtracted, int LimsMigrated, int LimsNotApproved)
{
    public decimal Difference => LimsTotal - PhlTotal;

    public bool TotalsMatch => PhlTotal == LimsTotal;

    /// <summary>Every request has the same codes, units and amounts on both sides.</summary>
    public bool AllSame => Requests.All(r => r.Outcome == ParallelOutcome.Same);

    public int Count(ParallelOutcome outcome) => Requests.Count(r => r.Outcome == outcome);
}

/// <summary>
/// Running billing alongside PHL.exe (Charges and billing, part 3): for the same period of charge dates, PHL.exe's
/// charges for MHL (lab HP) and the LIMS's charges on MHL's requests, compared request by request and code by code, so
/// two billing cycles can show the LIMS bills what PHL.exe bills before PHL.exe is retired. Requests are matched by
/// number (the LIMS keeps PHL.exe's numbers, and staff type the PHL.exe number when a request is entered in both).
/// Codes are compared by total units and amount on the request, not line by line, since the two systems may split the
/// same work into lines differently (by MHL number, by day).
/// </summary>
public static class ParallelBilling
{
    public const int MaxDays = 400;

    public static string Key(string? requestNumber) => (requestNumber ?? string.Empty).Trim().ToUpperInvariant();

    /// <summary>Why the period cannot be compared, or null.</summary>
    public static string? PeriodProblem(DateOnly start, DateOnly end, DateOnly today)
    {
        if (end < start) return "The period ends before it starts.";
        if (start > today) return "The period starts in the future.";
        if (end.DayNumber - start.DayNumber + 1 > MaxDays) return $"Compare at most {MaxDays} days at a time.";
        return null;
    }

    /// <summary>Last month (the usual billing cycle): its first and last days.</summary>
    public static (DateOnly Start, DateOnly End) LastMonth(DateOnly today)
    {
        var first = new DateOnly(today.Year, today.Month, 1).AddMonths(-1);
        return (first, first.AddMonths(1).AddDays(-1));
    }

    public static ParallelComparison Compare(DateOnly start, DateOnly end, IEnumerable<PhlChargeRow> phl, IEnumerable<LimsChargeRow> lims)
    {
        var p = phl.Where(c => c.ChargeDate >= start && c.ChargeDate <= end).ToList();
        var l = lims.Where(c => c.ChargeDate >= start && c.ChargeDate <= end && c.Status != ChargeLineStatus.Void).ToList();
        var phlByRequest = p.GroupBy(c => Key(c.RequestNumber), StringComparer.Ordinal).ToDictionary(g => g.Key, g => g.ToList(), StringComparer.Ordinal);
        var limsByRequest = l.GroupBy(c => Key(c.RequestNumber), StringComparer.Ordinal).ToDictionary(g => g.Key, g => g.ToList(), StringComparer.Ordinal);

        var requests = new List<ParallelRequest>();
        foreach (var number in phlByRequest.Keys.Union(limsByRequest.Keys, StringComparer.Ordinal))
        {
            var ps = phlByRequest.GetValueOrDefault(number) ?? [];
            var ls = limsByRequest.GetValueOrDefault(number) ?? [];
            var codes = ps.Select(c => Key(c.Code)).Union(ls.Select(c => Key(c.Code)), StringComparer.Ordinal)
                .Order(StringComparer.Ordinal)
                .Select(code =>
                {
                    var pc = ps.Where(c => Key(c.Code) == code).ToList();
                    var lc = ls.Where(c => Key(c.Code) == code).ToList();
                    return new ParallelCode(code, pc.Count, pc.Sum(c => c.Units), pc.Sum(c => c.Amount), lc.Count, lc.Sum(c => c.Units), lc.Sum(c => c.Amount));
                })
                .ToList();
            requests.Add(new ParallelRequest(number, ls.Count > 0 ? ls[0].RequestId : null, ps.Count, ps.Sum(c => c.Amount), ls.Count, ls.Sum(c => c.Amount), codes));
        }

        var ordered = requests
            .OrderBy(r => r.Outcome == ParallelOutcome.Same)
            .ThenByDescending(r => Math.Abs(r.Difference))
            .ThenBy(r => r.RequestNumber, StringComparer.Ordinal)
            .ToList();
        return new ParallelComparison(start, end, p.Count, p.Sum(c => c.Amount), l.Count, l.Sum(c => c.Amount), ordered,
            p.Count(c => c.ExtractDate is not null), l.Count(c => c.Source == ChargeSourceType.Migrated),
            l.Count(c => c.Status == ChargeLineStatus.Pending));
    }
}
