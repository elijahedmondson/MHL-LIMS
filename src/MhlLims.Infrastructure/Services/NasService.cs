using System.Data;
using System.Globalization;
using MhlLims.Domain.Billing;
using MhlLims.Domain.Core;
using MhlLims.Domain.Security;
using MhlLims.Infrastructure.Data;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;

namespace MhlLims.Infrastructure.Services;

/// <param name="Billed">NAS's Total Billed Amount at the last open-work import; null if never imported.</param>
/// <param name="PendingEstimate">A new estimate NAS has not authorized yet (from the open-work import).</param>
/// <param name="InOpenWork">False once an open-work import no longer lists it; null if never in one.</param>
/// <param name="LastInOpenWork">When the last import that listed it ran (UTC).</param>
public sealed record NasRow(int Id, string DisplayId, string Requester, string? Project, string? Status, DateTime? Submitted,
    decimal? Authorized, decimal Charged, decimal Committed, decimal? Remaining, bool IsOver, int Requests, bool IsOpen, DateTime LastSyncedAt,
    decimal? Billed, decimal? PendingEstimate, bool? InOpenWork, DateOnly? ApprovalExpires, DateTime? LastInOpenWork);

public sealed record NasFundedRequest(int RequestId, string RequestNumber, string LabCode, string Status, DateOnly ReceivedDate, string Investigator,
    decimal Estimate, decimal Charged, decimal Released);

/// <param name="LastInOpenWork">When the last open-work import that listed it ran (UTC); null if none did.</param>
public sealed record NasDetail(NasRequest Nas, NasBudget Budget, IReadOnlyList<NasFundedRequest> Requests, DateTime? LastInOpenWork = null);

/// <summary>A check of NAS against the LIMS: the plan, or why it could not be made.</summary>
public sealed record NasCheck(NasSyncPlan? Plan, string Source, IReadOnlyList<string> Problems);

public sealed record NasSyncResult(int Added, int Updated, int Unchanged, int NotInFeed, IReadOnlyList<string> Issues, IReadOnlyList<string> Problems)
{
    public bool Ok => Problems.Count == 0;
    public static NasSyncResult Fail(params string[] problems) => new(0, 0, 0, 0, [], problems);
}

/// <summary>
/// NAS requests in the LIMS: the list with each one's budget, one NAS request with the requests it funds, and the sync
/// from NAS's feed (<see cref="NasFeed"/>). The sync runs when someone with the "sync NAS" permission asks, and on a
/// schedule on the server (Nas:SyncEveryMinutes). Each sync writes what it changed to the audit log.
/// </summary>
public sealed class NasService(IDbContextFactory<LimsDbContext> factory, CallerAccess caller, INasFeedReader feed, ILogger<NasService> log)
{
    public const string ScheduledAccount = "SYSTEM\\nas-sync";

    public Task<bool> CallerCanSyncAsync(CancellationToken ct = default) => caller.AllowsAsync(Policies.SyncNas, ct);

    /// <summary>
    /// Checking reads the whole feed from the production database, so it needs the "sync NAS" permission too; on a
    /// read-only copy (where nobody can sync) anyone may check.
    /// </summary>
    public async Task<bool> CallerCanCheckAsync(CancellationToken ct = default) => caller.IsReadOnly || await CallerCanSyncAsync(ct);

    public bool FeedConfigured => feed.IsConfigured;

    public string FeedSource => feed.Describe();

    public bool IsReadOnly => caller.IsReadOnly;

    /// <summary>
    /// NAS requests matching <paramref name="search"/> (a NAS number, a requester's last name, or words in the project or
    /// description), newest first, at most <paramref name="max"/>.
    /// </summary>
    public async Task<IReadOnlyList<NasRow>> ListAsync(string? search, bool openOnly, bool overOnly, int max = 200, CancellationToken ct = default)
    {
        await using var db = await factory.CreateDbContextAsync(ct);
        var q = db.NasRequests.AsNoTracking().AsQueryable();
        var term = (search ?? string.Empty).Trim();
        if (term.Length > 0)
        {
            var upper = term.ToUpperInvariant();
            q = q.Where(n => n.RequestDisplayId.StartsWith(upper)
                             || (n.RequesterLastName != null && n.RequesterLastName.StartsWith(term))
                             || (n.CostpointProjectId != null && n.CostpointProjectId.Contains(term))
                             || (n.Description != null && n.Description.Contains(term)));
        }
        if (openOnly) q = q.Where(n => n.DateWorkCompleted == null && n.DateWorkCancelled == null);
        var nas = await q
            .Select(n => new
            {
                n.Id, n.RequestDisplayId, n.RequesterLastName, n.RequesterFirstName, n.CostpointProjectId, n.RequestStatus, n.DateSubmitted,
                n.AuthorizedAmount, n.TotalBilledAmount, n.DateWorkCompleted, n.DateWorkCancelled, n.LastSyncedAt,
                n.PendingEstimate, n.InOpenWork, n.ApprovalExpires,
                LastInOpenWork = db.NasExportImports.Where(i => i.Id == n.LastExportImportId).Select(i => (DateTime?)i.ImportedAt).FirstOrDefault(),
            })
            .ToListAsync(ct);

        var spends = await SpendsByNasAsync(db, nas.Select(n => n.Id).ToList(), ct);
        var rows = nas.Select(n =>
            {
                spends.TryGetValue(n.Id, out var s);
                var budget = NasBudget.Compute(n.AuthorizedAmount, n.TotalBilledAmount, s ?? []);
                return new NasRow(n.Id, n.RequestDisplayId, Person(n.RequesterLastName, n.RequesterFirstName), n.CostpointProjectId, n.RequestStatus,
                    n.DateSubmitted, n.AuthorizedAmount, budget.Charged, budget.Committed, budget.Remaining, budget.IsOver, s?.Count ?? 0,
                    n.DateWorkCompleted is null && n.DateWorkCancelled is null, n.LastSyncedAt,
                    n.TotalBilledAmount, n.PendingEstimate, n.InOpenWork, n.ApprovalExpires, n.LastInOpenWork);
            })
            .Where(r => !overOnly || r.IsOver)
            .OrderByDescending(r => r.Submitted ?? DateTime.MinValue).ThenByDescending(r => r.DisplayId, StringComparer.Ordinal)
            .Take(max)
            .ToList();
        return rows;
    }

    public async Task<NasDetail?> GetAsync(int id, CancellationToken ct = default)
    {
        await using var db = await factory.CreateDbContextAsync(ct);
        var nas = await db.NasRequests.AsNoTracking().FirstOrDefaultAsync(n => n.Id == id, ct);
        if (nas is null) return null;
        var requests = await db.Requests.AsNoTracking()
            .Where(r => r.NasRequestId == id)
            .Select(r => new
            {
                r.Id, r.RequestNumber, r.LabCode, r.Status, r.ReceivedDate,
                InvLast = r.Investigator != null ? r.Investigator.LastName : null,
                InvFirst = r.Investigator != null ? r.Investigator.FirstName : null,
            })
            .ToListAsync(ct);
        var spends = (await SpendsByNasAsync(db, [id], ct)).GetValueOrDefault(id) ?? [];
        var byRequest = spends.ToDictionary(s => s.RequestId);
        var funded = requests
            .Select(r =>
            {
                byRequest.TryGetValue(r.Id, out var s);
                return new NasFundedRequest(r.Id, r.RequestNumber, r.LabCode, r.Status.ToString(), r.ReceivedDate, Person(r.InvLast, r.InvFirst),
                    s?.Estimate ?? 0m, s?.Charged ?? 0m, s?.Released ?? 0m);
            })
            .OrderByDescending(r => r.ReceivedDate).ThenBy(r => r.RequestNumber, StringComparer.Ordinal)
            .ToList();
        var lastInOpenWork = nas.LastExportImportId is int importId
            ? await db.NasExportImports.AsNoTracking().Where(i => i.Id == importId).Select(i => (DateTime?)i.ImportedAt).FirstOrDefaultAsync(ct)
            : null;
        return new NasDetail(nas, NasBudget.Compute(nas.AuthorizedAmount, nas.TotalBilledAmount, spends), funded, lastInOpenWork);
    }

    /// <summary>Reads NAS and says what a sync would change, without changing anything.</summary>
    public async Task<NasCheck> CheckAsync(CancellationToken ct = default)
    {
        if (!feed.IsConfigured) return new NasCheck(null, feed.Describe(), ["The NAS feed is not set up for this copy of the LIMS (ConnectionStrings:Nas)."]);
        if (!await CallerCanCheckAsync(ct)) return new NasCheck(null, feed.Describe(), ["You do not have permission to check NAS."]);
        try
        {
            var rows = await feed.ReadAsync(ct);
            await using var db = await factory.CreateDbContextAsync(ct);
            var existing = await db.NasRequests.AsNoTracking().ToListAsync(ct);
            var (records, issues) = NasFeed.Choose(rows, existing.Select(n => n.RequestDisplayId));
            return new NasCheck(NasFeed.Plan(records, existing, issues, rows.Count), feed.Describe(), []);
        }
        catch (Exception ex) when (ex is Microsoft.Data.SqlClient.SqlException or InvalidOperationException)
        {
            log.LogError(ex, "NAS check failed reading {Source}.", feed.Describe());
            return new NasCheck(null, feed.Describe(), [$"Could not read NAS ({feed.Describe()}). The details are in the app's log."]);
        }
    }

    /// <summary>Syncs now, for the signed-in person (needs the "sync NAS" permission).</summary>
    public async Task<NasSyncResult> SyncAsync(CancellationToken ct = default)
    {
        if (!await CallerCanSyncAsync(ct)) return NasSyncResult.Fail("You do not have permission to bring NAS requests up to date.");
        return await RunAsync(caller.SignedInAccount() ?? "unknown", ct);
    }

    /// <summary>The scheduled sync (the server's background job); recorded as <see cref="ScheduledAccount"/>.</summary>
    public Task<NasSyncResult> RunScheduledAsync(CancellationToken ct = default) => RunAsync(ScheduledAccount, ct);

    private async Task<NasSyncResult> RunAsync(string account, CancellationToken ct)
    {
        try
        {
            return await RunCoreAsync(account, ct);
        }
        catch (Microsoft.Data.SqlClient.SqlException ex) when (ex.Number == 50071)
        {
            return NasSyncResult.Fail("A NAS open-work import is running. Nothing was changed; try again in a moment.");
        }
        catch (Exception ex) when (ex is Microsoft.Data.SqlClient.SqlException or InvalidOperationException)
        {
            log.LogError(ex, "NAS sync failed.");
            return NasSyncResult.Fail("The NAS sync failed. The details are in the app's log.");
        }
    }

    private async Task<NasSyncResult> RunCoreAsync(string account, CancellationToken ct)
    {
        if (caller.IsReadOnly) return NasSyncResult.Fail("This copy of the LIMS is read-only.");
        if (!feed.IsConfigured) return NasSyncResult.Fail("The NAS feed is not set up for this copy of the LIMS (ConnectionStrings:Nas).");
        IReadOnlyList<NasFeedRow> rows;
        try
        {
            rows = await feed.ReadAsync(ct);
        }
        catch (Exception ex) when (ex is Microsoft.Data.SqlClient.SqlException or InvalidOperationException)
        {
            log.LogError(ex, "NAS sync failed reading {Source}.", feed.Describe());
            return NasSyncResult.Fail($"Could not read NAS ({feed.Describe()}). The details are in the app's log.");
        }

        await using var db = await factory.CreateDbContextAsync(ct);
        await using var tx = await db.Database.BeginTransactionAsync(IsolationLevel.ReadCommitted, ct);
        // Not while a NAS open-work import is applying its plan, which was made from the authorized amounts read here.
        await db.Database.ExecuteSqlRawAsync(
            "DECLARE @r int; EXEC @r = sys.sp_getapplock @Resource = N'mhl-nas-open-work', @LockMode = N'Exclusive', @LockOwner = N'Transaction', @LockTimeout = 20000; " +
            "IF @r < 0 THROW 50071, N'A NAS open-work import is running. Try again in a moment.', 1;", ct);
        var existing = await db.NasRequests.ToListAsync(ct);
        var (records, issues) = NasFeed.Choose(rows, existing.Select(n => n.RequestDisplayId));
        var plan = NasFeed.Plan(records, existing, issues, rows.Count);
        var byId = existing.ToDictionary(n => n.Id);
        var now = DateTime.UtcNow;

        foreach (var item in plan.Items)
        {
            switch (item.Kind)
            {
                case NasPlanKind.Add:
                {
                    var n = new NasRequest();
                    NasFeed.ApplyTo(n, item.Record, now);
                    db.NasRequests.Add(n);
                    AuditLog.Add(db, account, "lims.NasRequest", item.Record.Key.ToString(CultureInfo.InvariantCulture), "NAS_ADDED",
                        new { item.Record.DisplayId, item.Record.RequestStatus, item.Record.AuthorizedAmount, item.Record.AuthorizedUncertain });
                    break;
                }
                case NasPlanKind.Update:
                    NasFeed.ApplyTo(byId[item.Record.Key], item.Record, now);
                    AuditLog.Add(db, account, "lims.NasRequest", item.Record.Key.ToString(CultureInfo.InvariantCulture), "NAS_UPDATED",
                        new { item.Record.DisplayId, item.Changes, item.Record.AuthorizedUncertain });
                    break;
                case NasPlanKind.Unchanged:
                    byId[item.Record.Key].LastSyncedAt = new DateTime(now.Ticks - now.Ticks % TimeSpan.TicksPerSecond, DateTimeKind.Unspecified);
                    break;
            }
        }
        AuditLog.Add(db, account, "lims.NasRequest", "sync", "NAS_SYNCED",
            new { FeedRows = rows.Count, plan.Added, plan.Updated, plan.Unchanged, plan.NotInFeed, plan.Issues });
        try
        {
            await db.SaveChangesAsync(ct);
            await tx.CommitAsync(ct);
        }
        catch (DbUpdateException ex)
        {
            return NasSyncResult.Fail("The database refused the sync: " + (ex.InnerException?.Message ?? ex.Message));
        }
        return new NasSyncResult(plan.Added, plan.Updated, plan.Unchanged, plan.NotInFeed, plan.Issues, []);
    }

    // ---------- helpers ----------

    /// <summary>For each NAS request: each request it funds with its estimate, charges (not void) and released charges.</summary>
    internal static async Task<Dictionary<int, List<NasRequestSpend>>> SpendsByNasAsync(LimsDbContext db, List<int> nasIds, CancellationToken ct)
    {
        var result = new Dictionary<int, List<NasRequestSpend>>();
        if (nasIds.Count == 0) return result;
        var requests = await db.Requests.AsNoTracking()
            .Where(r => r.NasRequestId != null && nasIds.Contains(r.NasRequestId.Value))
            .Select(r => new { r.Id, NasId = r.NasRequestId!.Value })
            .ToListAsync(ct);
        if (requests.Count == 0) return result;
        var requestIds = requests.Select(r => r.Id).ToList();
        var charges = await db.ChargeLines.AsNoTracking()
            .Where(c => requestIds.Contains(c.RequestId) && c.Status != ChargeLineStatus.Void)
            .GroupBy(c => c.RequestId)
            .Select(g => new
            {
                RequestId = g.Key,
                Charged = g.Sum(c => c.Amount),
                Released = g.Sum(c => c.Status == ChargeLineStatus.Released ? c.Amount : 0m),
            })
            .ToDictionaryAsync(x => x.RequestId, ct);
        var estimates = await db.EstimateLines.AsNoTracking()
            .Where(e => requestIds.Contains(e.RequestId))
            .GroupBy(e => e.RequestId)
            .Select(g => new { RequestId = g.Key, Estimate = g.Sum(e => e.Amount) })
            .ToDictionaryAsync(x => x.RequestId, x => x.Estimate, ct);
        foreach (var r in requests)
        {
            charges.TryGetValue(r.Id, out var c);
            var spend = new NasRequestSpend(r.Id, estimates.GetValueOrDefault(r.Id), c?.Charged ?? 0m, c?.Released ?? 0m);
            if (!result.TryGetValue(r.NasId, out var list)) result[r.NasId] = list = new List<NasRequestSpend>();
            list.Add(spend);
        }
        return result;
    }

    private static string Person(string? last, string? first) =>
        string.IsNullOrWhiteSpace(first) ? last ?? "(not named)" : $"{last}, {first}";
}
