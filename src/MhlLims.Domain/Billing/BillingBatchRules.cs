using System.Globalization;
using System.Text.RegularExpressions;

namespace MhlLims.Domain.Billing;

/// <summary>A request in a billing batch, for the warnings: its lab, number and project.</summary>
public sealed record BatchRequest(string LabCode, string RequestNumber, string? CostpointProjectId);

/// <summary>
/// Rules for billing batches (the pilot's eligible, transIdWarnings, projectWarnings and releaseBatch in
/// pilot/core/core.mjs): one lab (HP, since the pathology lab stopped making requests: open question 108), a period of
/// charge dates, the approved charges of the lab's requests in it, and the Rpt080 file (<see cref="Rpt080Extract"/>).
/// </summary>
public static partial class BillingBatchRules
{
    /// <summary>The only lab that makes requests, and so the only lab billed (open questions 11 and 108).</summary>
    public const string Lab = "HP";

    [GeneratedRegex(@"^\d{2}[A-Z]\d{7}\.\d{2}$", RegexOptions.IgnoreCase)]
    private static partial Regex CostpointForm();

    /// <summary>A billing period: it ends on or after it starts, and not after today (charges are never dated ahead).</summary>
    public static string? PeriodProblem(DateOnly start, DateOnly end, DateOnly today)
    {
        if (end < start) return "The billing period ends before it starts.";
        if (end > today) return "The billing period cannot end after today.";
        return null;
    }

    /// <summary>
    /// The period offered: from the earliest approved charge not yet billed (or the day after the last batch, if that is
    /// earlier), to today.
    /// </summary>
    public static (DateOnly Start, DateOnly End) DefaultPeriod(DateOnly? lastBatchEnd, DateOnly? earliestApproved, DateOnly today)
    {
        var start = new[] { lastBatchEnd?.AddDays(1), earliestApproved }.Where(d => d is not null).Select(d => d!.Value).DefaultIfEmpty(today).Min();
        return (start > today ? today : start, today);
    }

    /// <summary>
    /// Requests the extract would show with the same trans ID (lab letter + last five characters: H0097A for 250097A and
    /// 260097A), which C&amp;SS could not tell apart (open question 89).
    /// </summary>
    public static IReadOnlyList<string> TransIdClashes(IEnumerable<BatchRequest> requests) =>
        requests
            .GroupBy(r => Rpt080Extract.TransId(r.LabCode, r.RequestNumber), StringComparer.OrdinalIgnoreCase)
            .Select(g => (TransId: g.Key, Numbers: g.Select(r => r.RequestNumber).Distinct(StringComparer.Ordinal).Order(StringComparer.Ordinal).ToList()))
            .Where(x => x.Numbers.Count > 1)
            .OrderBy(x => x.TransId, StringComparer.Ordinal)
            .Select(x => $"{string.Join(" and ", x.Numbers)} {(x.Numbers.Count == 2 ? "both" : "all")} appear as {x.TransId} in the extract (the lab letter and the last five characters). Release one of them in another period, or tell C&SS which is which.")
            .ToList();

    /// <summary>
    /// Requests whose project number is not in the Costpoint form the extract's center number is cut from (25X0012345.01
    /// gives X0012345.0): none at all, or one of NCI-F's new dotted project IDs (open question 95).
    /// </summary>
    public static IReadOnlyList<string> ProjectWarnings(IEnumerable<BatchRequest> requests) =>
        requests
            .GroupBy(r => r.RequestNumber, StringComparer.Ordinal)
            .Select(g => g.First())
            .OrderBy(r => r.RequestNumber, StringComparer.Ordinal)
            .Select(r => string.IsNullOrWhiteSpace(r.CostpointProjectId)
                ? $"{r.RequestNumber} has no project number, so its center number in the extract is blank."
                : !CostpointForm().IsMatch(r.CostpointProjectId.Trim())
                    ? $"{r.RequestNumber}'s project number {r.CostpointProjectId.Trim()} is not in the Costpoint form (25X0012345.01), so its center number in the extract would be \"{Rpt080Extract.CenterNo(r.CostpointProjectId.Trim())}\". Ask C&SS how this project should appear before releasing."
                    : null)
            .Where(w => w is not null)
            .Select(w => w!)
            .ToList();

    /// <summary>A warning when approved charges dated before the period will not be in this batch.</summary>
    public static string? EarlierApprovedWarning(int count, DateOnly? earliest, DateOnly start) =>
        count > 0 && earliest is DateOnly e && e < start
            ? string.Create(CultureInfo.InvariantCulture, $"{count} approved charge{(count == 1 ? " is" : "s are")} dated before {start:yyyy-MM-dd} (from {e:yyyy-MM-dd}) and will not be in this batch. Start the period earlier to include them.")
            : null;

    /// <summary>
    /// The batch's file name, PHL.exe's pattern (HP271231.txt for a period ending 31 December 2026), with -2, -3 … when a
    /// batch already used it.
    /// </summary>
    public static string FileName(DateOnly periodEnd, IEnumerable<string?> existing)
    {
        var used = existing.Where(n => !string.IsNullOrWhiteSpace(n)).Select(n => ShortName(n!)).ToHashSet(StringComparer.OrdinalIgnoreCase);
        var name = ShortName(Rpt080Extract.FileName(Lab, periodEnd));
        if (!used.Contains(name)) return name;
        var stem = name[..^4];
        for (var k = 2; ; k++)
        {
            var candidate = string.Create(CultureInfo.InvariantCulture, $"{stem}-{k}.txt");
            if (!used.Contains(candidate)) return candidate;
        }
    }

    /// <summary>The file name without PHL.exe's folder (hp\HP271231.txt → HP271231.txt).</summary>
    public static string ShortName(string path)
    {
        ArgumentNullException.ThrowIfNull(path);
        var i = path.AsSpan().LastIndexOfAny('\\', '/');
        return i < 0 ? path : path[(i + 1)..];
    }
}
