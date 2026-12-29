using System.Globalization;

namespace MhlLims.Domain.Core;

/// <summary>One row of NAS's feed (FASDATA dbo.nas_information): one NAS request and one service area.</summary>
public sealed record NasFeedRow(
    int? NasRequestId, string? RequestDisplayId, int ServiceAreaId, string? ServiceAreaName,
    string? RequesterFirstName, string? RequesterLastName, string? RequesterEmail, string? ProjectId, string? RequestDescription,
    decimal? TotalEstimatedCost, decimal? ServiceAreaEstimatedCost, decimal? ServiceAreaEstimatedCostAdjusted, decimal? AuthorizedAmount,
    string? RequestStatus, DateTime? DateRequestSubmitted, DateTime? DateFullyReviewedAndAuthorized,
    DateTime? DateWorkStarted, DateTime? DateWorkCompleted, DateTime? DateWorkCancelled);

/// <summary>What the LIMS keeps of one NAS request (the NAS fields of lims.NasRequest), taken from the row chosen in the feed.</summary>
public sealed record NasRecord(
    int Key, string DisplayId, string? RequesterLastName, string? RequesterFirstName, string? RequesterEmail,
    string? ServiceAreaName, string? CostpointProjectId, string? Description, decimal? TotalEstimatedCost, decimal? AuthorizedAmount,
    string? RequestStatus, DateTime? DateSubmitted, DateTime? DateAuthorized, DateTime? DateWorkStarted, DateTime? DateWorkCompleted,
    DateTime? DateWorkCancelled, bool HasMhlRow, bool AuthorizedUncertain);

public enum NasPlanKind { Add, Update, Unchanged }

public sealed record NasFieldChange(string Field, string? Before, string? After);

public sealed record NasPlanItem(NasRecord Record, NasPlanKind Kind, IReadOnlyList<NasFieldChange> Changes);

/// <summary>What a sync would do: each NAS request added, changed (with what changes) or unchanged, and what it cannot settle.</summary>
public sealed record NasSyncPlan(IReadOnlyList<NasPlanItem> Items, IReadOnlyList<string> Issues, int NotInFeed, int FeedRows)
{
    public int Added => Items.Count(i => i.Kind == NasPlanKind.Add);
    public int Updated => Items.Count(i => i.Kind == NasPlanKind.Update);
    public int Unchanged => Items.Count(i => i.Kind == NasPlanKind.Unchanged);
}

/// <summary>
/// Reading NAS's feed into lims.NasRequest. The same rules as the migration (migration/sql/100_load_reference.sql):
/// <list type="bullet">
/// <item>The feed has one row per NAS request and service area, and its NasRequestId is empty, so the CS number
/// (CS042523) is the key: its digits become the NAS request's id (42523). A real NasRequestId is used if present.</item>
/// <item>Only NAS requests that concern MHL are kept: those with an MHL service-area row (service area 18, or a name
/// containing "Histopath" or "MHL") and those the LIMS already has (named on a request).</item>
/// <item>For each, the MHL row is kept (else a pathology or histology row, else the latest). The feed repeats each
/// service-area row once per service area's authorization, so among the MHL rows the one whose authorized amount
/// equals MHL's own estimate wins; when none does and they disagree, the amount is flagged as uncertain (open
/// question 94).</item>
/// </list>
/// The sync only sets the fields NAS owns; what the open-work spreadsheet import adds (billed amount, supervisor...)
/// is left alone.
/// </summary>
public static class NasFeed
{
    public const int MhlServiceAreaId = 18;

    public static string? CleanDisplayId(string? displayId)
    {
        var d = (displayId ?? string.Empty).Trim().ToUpperInvariant();
        return d.Length == 0 ? null : d;
    }

    /// <summary>The NAS request's id: a real NasRequestId if the feed has one, else the digits of CS + digits.</summary>
    public static int? KeyOf(int? nasRequestId, string? displayId)
    {
        if (nasRequestId is > 0) return nasRequestId;
        var d = CleanDisplayId(displayId);
        if (d is null || d.Length < 3 || !d.StartsWith("CS", StringComparison.Ordinal)) return null;
        var digits = d[2..];
        if (!digits.All(char.IsAsciiDigit)) return null;
        return int.TryParse(digits, NumberStyles.None, CultureInfo.InvariantCulture, out var n) && n > 0 ? n : null;
    }

    public static bool IsMhlRow(NasFeedRow r) =>
        r.ServiceAreaId == MhlServiceAreaId
        || (r.ServiceAreaName ?? string.Empty).Contains("Histopath", StringComparison.OrdinalIgnoreCase)
        || (r.ServiceAreaName ?? string.Empty).Contains("MHL", StringComparison.OrdinalIgnoreCase);

    private static decimal? MhlEstimate(NasFeedRow r) =>
        r.ServiceAreaEstimatedCostAdjusted is decimal adj && adj != 0m ? adj : r.ServiceAreaEstimatedCost;

    private static bool AuthorizedMatchesEstimate(NasFeedRow r) => r.AuthorizedAmount is decimal a && MhlEstimate(r) == a;

    private static bool IsPathOrHisto(NasFeedRow r) =>
        (r.ServiceAreaName ?? string.Empty).Contains("path", StringComparison.OrdinalIgnoreCase)
        || (r.ServiceAreaName ?? string.Empty).Contains("histo", StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// Chooses one record per NAS request that concerns MHL. <paramref name="alsoWanted"/>: display ids the LIMS
    /// already has, kept even without an MHL row.
    /// </summary>
    public static (IReadOnlyList<NasRecord> Records, IReadOnlyList<string> Issues) Choose(IEnumerable<NasFeedRow> rows, IEnumerable<string> alsoWanted)
    {
        var wanted = new HashSet<string>(alsoWanted.Select(CleanDisplayId).OfType<string>(), StringComparer.Ordinal);
        var groups = rows
            .Select(r => (Row: r, Id: CleanDisplayId(r.RequestDisplayId)))
            .Where(x => x.Id is not null)
            .GroupBy(x => x.Id!, StringComparer.Ordinal)
            .Where(g => g.Any(x => IsMhlRow(x.Row)) || wanted.Contains(g.Key))
            .OrderBy(g => g.Key, StringComparer.Ordinal)
            .ToList();

        var records = new List<NasRecord>();
        var keysTaken = new HashSet<int>();
        int noKey = 0, collisions = 0, uncertain = 0, withoutMhl = 0;
        foreach (var g in groups)
        {
            var groupRows = g.Select(x => x.Row).ToList();
            var key = groupRows.Select(r => KeyOf(r.NasRequestId, r.RequestDisplayId)).FirstOrDefault(k => k is not null);
            if (key is not int k) { noKey++; continue; }
            if (!keysTaken.Add(k)) { collisions++; continue; }

            var best = groupRows
                .OrderByDescending(IsMhlRow)
                .ThenByDescending(AuthorizedMatchesEstimate)
                .ThenByDescending(IsPathOrHisto)
                .ThenByDescending(r => r.DateRequestSubmitted ?? DateTime.MinValue)
                .ThenBy(r => r.AuthorizedAmount ?? decimal.MinValue)
                .First();
            var mhlRows = groupRows.Where(IsMhlRow).ToList();
            var isUncertain = mhlRows.Count > 1
                && mhlRows.Select(r => r.AuthorizedAmount).Where(a => a is not null).Distinct().Count() > 1
                && !mhlRows.Any(AuthorizedMatchesEstimate);
            if (isUncertain) uncertain++;
            if (mhlRows.Count == 0) withoutMhl++;

            records.Add(new NasRecord(
                k, Clip(g.Key, 30)!,
                Clip(best.RequesterLastName, 100), Clip(best.RequesterFirstName, 100), Clip(best.RequesterEmail, 256),
                Clip(best.ServiceAreaName, 200), Clip(best.ProjectId, 30), Blank(best.RequestDescription),
                best.TotalEstimatedCost, best.AuthorizedAmount, Clip(best.RequestStatus, 50),
                Seconds(best.DateRequestSubmitted), Seconds(best.DateFullyReviewedAndAuthorized), Seconds(best.DateWorkStarted),
                Seconds(best.DateWorkCompleted), Seconds(best.DateWorkCancelled),
                HasMhlRow: mhlRows.Count > 0, AuthorizedUncertain: isUncertain));
        }

        var issues = new List<string>();
        if (uncertain > 0)
            issues.Add($"{uncertain} NAS request{S(uncertain)}: the MHL rows carry different authorized amounts and none equals MHL's estimate, so the amount taken may be another service area's. Check {(uncertain == 1 ? "it" : "them")} in NAS.");
        if (withoutMhl > 0)
            issues.Add($"{withoutMhl} NAS request{S(withoutMhl)} in the LIMS {(withoutMhl == 1 ? "has" : "have")} no MHL row in the feed; {(withoutMhl == 1 ? "it was" : "they were")} read from another service area's row.");
        if (collisions > 0)
            issues.Add($"{collisions} display id{S(collisions)} share a NAS key with another one; only the first was read.");
        if (noKey > 0)
            issues.Add($"{noKey} display id{S(noKey)} are not CS + digits and have no NasRequestId, so they cannot be keyed; not read.");
        return (records, issues);
    }

    /// <summary>Compares the chosen records with the NAS requests the LIMS has.</summary>
    public static NasSyncPlan Plan(IReadOnlyList<NasRecord> records, IEnumerable<NasRequest> existing, IReadOnlyList<string> issues, int feedRows)
    {
        var list = existing.ToList();
        var byId = list.ToDictionary(n => n.Id);
        var byDisplay = list.GroupBy(n => n.RequestDisplayId.Trim().ToUpperInvariant(), StringComparer.Ordinal)
            .ToDictionary(g => g.Key, g => g.First(), StringComparer.Ordinal);
        var items = new List<NasPlanItem>();
        var allIssues = issues.ToList();
        var clashes = 0;
        foreach (var r in records)
        {
            if (byId.TryGetValue(r.Key, out var current))
            {
                var changes = Compare(current, r);
                items.Add(new NasPlanItem(r, changes.Count == 0 ? NasPlanKind.Unchanged : NasPlanKind.Update, changes));
            }
            else if (byDisplay.ContainsKey(r.DisplayId))
            {
                clashes++;
            }
            else
            {
                items.Add(new NasPlanItem(r, NasPlanKind.Add, []));
            }
        }
        if (clashes > 0)
            allIssues.Add($"{clashes} NAS number{S(clashes)} {(clashes == 1 ? "is" : "are")} in the LIMS under a different id; left as {(clashes == 1 ? "it is" : "they are")}.");
        var seen = new HashSet<int>(records.Select(r => r.Key));
        var notInFeed = list.Count(n => !seen.Contains(n.Id));
        return new NasSyncPlan(items, allIssues, notInFeed, feedRows);
    }

    /// <summary>Copies the NAS-owned fields onto the LIMS record.</summary>
    public static void ApplyTo(NasRequest target, NasRecord r, DateTime syncedAtUtc)
    {
        target.Id = r.Key;
        target.RequestDisplayId = r.DisplayId;
        target.RequesterLastName = r.RequesterLastName;
        target.RequesterFirstName = r.RequesterFirstName;
        target.RequesterEmail = r.RequesterEmail;
        target.ServiceAreaName = r.ServiceAreaName;
        target.CostpointProjectId = r.CostpointProjectId;
        target.Description = r.Description;
        target.TotalEstimatedCost = r.TotalEstimatedCost;
        target.AuthorizedAmount = r.AuthorizedAmount;
        target.RequestStatus = r.RequestStatus;
        target.DateSubmitted = r.DateSubmitted;
        target.DateAuthorized = r.DateAuthorized;
        target.DateWorkStarted = r.DateWorkStarted;
        target.DateWorkCompleted = r.DateWorkCompleted;
        target.DateWorkCancelled = r.DateWorkCancelled;
        target.LastSyncedAt = Seconds(syncedAtUtc)!.Value;
    }

    private static List<NasFieldChange> Compare(NasRequest c, NasRecord r)
    {
        var changes = new List<NasFieldChange>();
        void Text(string field, string? before, string? after)
        {
            if (!string.Equals(Blank(before), Blank(after), StringComparison.Ordinal)) changes.Add(new NasFieldChange(field, Blank(before), Blank(after)));
        }
        void Money(string field, decimal? before, decimal? after)
        {
            if (before != after) changes.Add(new NasFieldChange(field, Dollars(before), Dollars(after)));
        }
        void When(string field, DateTime? before, DateTime? after)
        {
            if (Seconds(before) != Seconds(after)) changes.Add(new NasFieldChange(field, Day(before), Day(after)));
        }
        Text("NAS number", c.RequestDisplayId, r.DisplayId);
        Text("Status", c.RequestStatus, r.RequestStatus);
        Money("Authorized", c.AuthorizedAmount, r.AuthorizedAmount);
        Money("Total estimate", c.TotalEstimatedCost, r.TotalEstimatedCost);
        Text("Project", c.CostpointProjectId, r.CostpointProjectId);
        Text("Requester last name", c.RequesterLastName, r.RequesterLastName);
        Text("Requester first name", c.RequesterFirstName, r.RequesterFirstName);
        Text("Requester email", c.RequesterEmail, r.RequesterEmail);
        Text("Service area", c.ServiceAreaName, r.ServiceAreaName);
        When("Submitted", c.DateSubmitted, r.DateSubmitted);
        When("Authorized on", c.DateAuthorized, r.DateAuthorized);
        When("Work started", c.DateWorkStarted, r.DateWorkStarted);
        When("Work completed", c.DateWorkCompleted, r.DateWorkCompleted);
        When("Work cancelled", c.DateWorkCancelled, r.DateWorkCancelled);
        if (!string.Equals(Blank(c.Description), Blank(r.Description), StringComparison.Ordinal))
            changes.Add(new NasFieldChange("Description", "(changed)", null));
        return changes;
    }

    private static string? Blank(string? s) => string.IsNullOrWhiteSpace(s) ? null : s.Trim();

    private static string? Clip(string? s, int max)
    {
        var b = Blank(s);
        return b is null ? null : b.Length <= max ? b : b[..max];
    }

    /// <summary>
    /// The LIMS stores NAS dates to the second (datetime2(0)); the feed has milliseconds. Rounded to the nearest second,
    /// as SQL Server does when the migration copies a datetime into datetime2(0), so migrated dates compare equal.
    /// </summary>
    private static DateTime? Seconds(DateTime? d)
    {
        if (d is not DateTime v) return null;
        var half = TimeSpan.TicksPerSecond / 2;
        var t = v.Ticks > DateTime.MaxValue.Ticks - half ? v.Ticks : v.Ticks + half;
        return new DateTime(t - t % TimeSpan.TicksPerSecond, DateTimeKind.Unspecified);
    }

    private static string? Dollars(decimal? d) => d?.ToString("C", CultureInfo.GetCultureInfo("en-US"));

    private static string? Day(DateTime? d) => d?.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);

    private static string S(int n) => n == 1 ? string.Empty : "s";
}

/// <summary>One request funded by a NAS request: its estimate (sum of estimate lines), what is charged and what is released.</summary>
public sealed record NasRequestSpend(int RequestId, decimal Estimate, decimal Charged, decimal Released);

/// <summary>
/// A NAS request's money, as the pilot counts it (pilot/core/nasimport.mjs nasBudget):
/// <list type="bullet">
/// <item>Committed = for each request it funds, the larger of its estimate and its charges, plus anything NAS has
/// billed that the LIMS has not released (Outside).</item>
/// <item>Remaining = authorized − committed. Spent = charged + outside.</item>
/// </list>
/// </summary>
public sealed record NasBudget(decimal? Authorized, decimal Estimated, decimal Charged, decimal Released, decimal? Billed,
    decimal Outside, decimal Spent, decimal Committed, decimal? Remaining)
{
    /// <summary>
    /// Over budget: more than a cent over, or more than a dollar over when the authorization is a whole-dollar amount
    /// (NAS shows estimates to the dollar, so such an authorization may be up to 99 cents short; the pilot's rule).
    /// Unknown (no authorization) is not over.
    /// </summary>
    public bool IsOver =>
        Remaining is decimal r && r <= -(Authorized is decimal a && a == decimal.Truncate(a) ? 1m : 0.005m);

    public static NasBudget Compute(decimal? authorized, decimal? billed, IEnumerable<NasRequestSpend> requests)
    {
        var list = requests.ToList();
        var estimated = list.Sum(r => r.Estimate);
        var charged = list.Sum(r => r.Charged);
        var released = list.Sum(r => r.Released);
        var byRequests = list.Sum(r => Math.Max(r.Estimate, r.Charged));
        var outside = billed is decimal b ? Math.Round(Math.Max(0m, b - released), 2) : 0m;
        var committed = Math.Round(byRequests + outside, 2);
        return new NasBudget(authorized, estimated, charged, released, billed, outside, Math.Round(charged + outside, 2), committed,
            authorized is decimal a ? Math.Round(a - committed, 2) : null);
    }
}
