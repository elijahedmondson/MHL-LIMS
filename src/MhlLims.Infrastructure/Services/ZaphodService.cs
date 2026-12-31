using System.Data;
using System.Globalization;
using MhlLims.Domain.Core;
using MhlLims.Domain.Security;
using MhlLims.Infrastructure.Data;
using Microsoft.Data.SqlClient;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;

namespace MhlLims.Infrastructure.Services;

/// <summary>
/// How the LIMS lives alongside Zaphod. OwnsStudies (Zaphod:OwnsStudies, on unless set off): Zaphod is still used for
/// necropsy and pathology, so studies are made there and read into the LIMS; New request makes none.
/// </summary>
public sealed record ZaphodOptions(bool OwnsStudies = true);

/// <summary>A check of Zaphod against the LIMS: the plan, or why it could not be made.</summary>
public sealed record ZaphodCheck(ZaphodSyncPlan? Plan, string Source, IReadOnlyList<string> Problems);

public sealed record ZaphodSyncResult(int StudiesAdded, int StudiesChanged, int GroupsAdded, int GroupsChanged, int InvestigatorsAdded, int InvestigatorsLinked,
    IReadOnlyList<string> Issues, IReadOnlyList<string> Problems)
{
    public bool Ok => Problems.Count == 0;
    public static ZaphodSyncResult Fail(params string[] problems) => new(0, 0, 0, 0, 0, 0, [], problems);
}

/// <summary>An MHL number made in the LIMS, on a request with a study, that FASDATA's phl_phl_no does not have, so Zaphod cannot find it.</summary>
public sealed record ZaphodMissingNumber(int RequestId, string RequestNumber, string MhlNumber, string? ZapNumber, DateOnly ReceivedDate);

/// <summary>
/// Which of the LIMS's recent MHL numbers Zaphod can find (open question 107, option A), and what the FASDATA copy job
/// has done (null when FASDATA could not be read).
/// </summary>
public sealed record ZaphodNumbersCheck(int Checked, IReadOnlyList<ZaphodMissingNumber> Missing, DateOnly Since, IReadOnlyList<string> Problems,
    ZaphodCopyStatus? Copy = null);

/// <summary>
/// Brings studies, groups and registry investigators into the LIMS from Zaphod (<see cref="ZaphodFeed"/>), on request
/// (the "sync Zaphod" permission) and on a schedule on the server (Zaphod:SyncEveryMinutes); each change is in the audit
/// log. Also checks which MHL numbers made in the LIMS Zaphod cannot find yet (FASDATA's phl_phl_no), read-only.
/// </summary>
public sealed class ZaphodService(IDbContextFactory<LimsDbContext> factory, CallerAccess caller, IZaphodFeedReader feed, ZaphodOptions options,
    ILogger<ZaphodService> log)
{
    public const string ScheduledAccount = "SYSTEM\\zaphod-sync";

    public bool OwnsStudies => options.OwnsStudies;

    public bool FeedConfigured => feed.IsConfigured;

    public string FeedSource => feed.Describe();

    public bool IsReadOnly => caller.IsReadOnly;

    public Task<bool> CallerCanSyncAsync(CancellationToken ct = default) => caller.AllowsAsync(Policies.SyncZaphod, ct);

    /// <summary>Checking reads Zaphod, so it needs the permission too; on a read-only copy anyone may check.</summary>
    public async Task<bool> CallerCanCheckAsync(CancellationToken ct = default) => caller.IsReadOnly || await CallerCanSyncAsync(ct);

    /// <summary>Reads Zaphod and says what bringing the LIMS up to date would change, without changing anything.</summary>
    public async Task<ZaphodCheck> CheckAsync(CancellationToken ct = default)
    {
        if (!feed.IsConfigured) return new ZaphodCheck(null, feed.Describe(), ["Zaphod is not set up for this copy of the LIMS (ConnectionStrings:Zaphod, and FASDATA for the investigator registry)."]);
        if (!await CallerCanCheckAsync(ct)) return new ZaphodCheck(null, feed.Describe(), ["You do not have permission to check Zaphod."]);
        try
        {
            var data = await feed.ReadAsync(ct);
            await using var db = await factory.CreateDbContextAsync(ct);
            return new ZaphodCheck(await PlanAsync(db, data, tracked: false, ct), feed.Describe(), []);
        }
        catch (Exception ex) when (ex is SqlException or InvalidOperationException or InvalidCastException or FormatException)
        {
            log.LogError(ex, "Zaphod check failed reading {Source}.", feed.Describe());
            return new ZaphodCheck(null, feed.Describe(), [$"Could not read Zaphod ({feed.Describe()}). The details are in the app's log."]);
        }
    }

    /// <summary>Brings the LIMS up to date now, for the signed-in person (needs the "sync Zaphod" permission).</summary>
    public async Task<ZaphodSyncResult> SyncAsync(CancellationToken ct = default)
    {
        if (!await CallerCanSyncAsync(ct)) return ZaphodSyncResult.Fail("You do not have permission to bring studies up to date from Zaphod.");
        return await RunAsync(caller.SignedInAccount() ?? "unknown", ct);
    }

    /// <summary>The scheduled sync (the server's background job); recorded as <see cref="ScheduledAccount"/>.</summary>
    public Task<ZaphodSyncResult> RunScheduledAsync(CancellationToken ct = default) => RunAsync(ScheduledAccount, ct);

    private async Task<ZaphodSyncResult> RunAsync(string account, CancellationToken ct)
    {
        if (caller.IsReadOnly) return ZaphodSyncResult.Fail("This copy of the LIMS is read-only.");
        if (!feed.IsConfigured) return ZaphodSyncResult.Fail("Zaphod is not set up for this copy of the LIMS (ConnectionStrings:Zaphod, and FASDATA for the investigator registry).");
        ZaphodFeedData data;
        try
        {
            data = await feed.ReadAsync(ct);
        }
        catch (Exception ex) when (ex is SqlException or InvalidOperationException or InvalidCastException or FormatException)
        {
            log.LogError(ex, "Zaphod sync failed reading {Source}.", feed.Describe());
            return ZaphodSyncResult.Fail($"Could not read Zaphod ({feed.Describe()}). The details are in the app's log.");
        }
        try
        {
            return await ApplyAsync(account, data, ct);
        }
        catch (Exception ex) when (SqlError(ex) == 50072)
        {
            return ZaphodSyncResult.Fail("Studies are already being brought up to date from Zaphod. Try again in a moment.");
        }
        catch (Exception ex) when (SqlError(ex) is 1205 or 2601 or 2627)
        {
            // A deadlock, or New request adding the same group to a study between this sync's read and its save.
            log.LogWarning(ex, "Zaphod sync met another change.");
            return ZaphodSyncResult.Fail("Someone changed studies at the same moment. Nothing was changed; try again.");
        }
        catch (DbUpdateException ex)
        {
            log.LogError(ex, "Zaphod sync failed saving.");
            return ZaphodSyncResult.Fail("The database refused the Zaphod sync: " + (ex.InnerException?.Message ?? ex.Message));
        }
        catch (SqlException ex)
        {
            log.LogError(ex, "Zaphod sync failed.");
            return ZaphodSyncResult.Fail("The Zaphod sync failed. The details are in the app's log.");
        }
    }

    private async Task<ZaphodSyncResult> ApplyAsync(string account, ZaphodFeedData data, CancellationToken ct)
    {
        await using var db = await factory.CreateDbContextAsync(ct);
        await using var tx = await db.Database.BeginTransactionAsync(IsolationLevel.ReadCommitted, ct);
        // One sync at a time (a manual one and the scheduled one could meet); a second waits up to 20 seconds.
        await db.Database.ExecuteSqlRawAsync(
            "DECLARE @r int; EXEC @r = sys.sp_getapplock @Resource = N'mhl-zaphod-sync', @LockMode = N'Exclusive', @LockOwner = N'Transaction', @LockTimeout = 20000; " +
            "IF @r < 0 THROW 50072, N'Another Zaphod sync is running.', 1;", ct);
        var plan = await PlanAsync(db, data, tracked: true, ct);
        var (necropsyProtocols, trimProtocols) = await ProtocolMapsAsync(db, ct);
        var investigators = db.Investigators.Local.ToList();
        var studies = db.Studies.Local.ToList();
        var groups = db.StudyGroups.Local.ToList();

        // ---- investigators: added, or linked to the same person made in the LIMS ----
        foreach (var item in plan.Investigators)
        {
            if (item.Kind == ZaphodPlanKind.Link)
            {
                var i = investigators.First(x => x.Id == item.LimsId);
                i.LegacySsgInvesNo = item.Record.InvesNo;
                AuditLog.Add(db, account, "lims.Investigator", i.Id.ToString(CultureInfo.InvariantCulture), "INVESTIGATOR_LINKED_TO_REGISTRY",
                    new { registry = item.Record.InvesNo, name = i.DisplayName });
            }
            else
            {
                db.Investigators.Add(ZaphodFeed.NewInvestigator(item.Record));
            }
        }
        if (plan.Studies.Any(s => s.InvestigatorUnknown) && !db.Investigators.Local.Any(i => i.LastName == ZaphodFeed.PlaceholderInvestigator))
            db.Investigators.Add(new Investigator { LastName = ZaphodFeed.PlaceholderInvestigator, IsActive = false });
        await db.SaveChangesAsync(ct);   // ids for new investigators
        var added = plan.Investigators.Count(i => i.Kind == ZaphodPlanKind.Add);
        if (added > 0)
            AuditLog.Add(db, account, "lims.Investigator", "registry", "INVESTIGATORS_FROM_REGISTRY",
                new { added, numbers = plan.Investigators.Where(i => i.Kind == ZaphodPlanKind.Add).Select(i => i.Record.InvesNo).Take(500) });

        var byNumber = new Dictionary<int, int>();
        foreach (var i in db.Investigators.Local.Where(i => i.LegacySsgInvesNo is not null).OrderBy(i => i.Id)) byNumber.TryAdd(i.LegacySsgInvesNo!.Value, i.Id);
        var placeholderId = db.Investigators.Local.Where(i => i.LastName == ZaphodFeed.PlaceholderInvestigator).Select(i => (int?)i.Id).Min();

        // ---- studies ----
        foreach (var item in plan.Studies)
        {
            if (item.Kind == ZaphodPlanKind.Add)
            {
                var study = new Study();
                var investigatorId = byNumber.TryGetValue(item.Record.InvesNo, out var id) ? id
                    : placeholderId ?? throw new InvalidOperationException("No placeholder investigator.");
                ZaphodFeed.ApplyTo(study, item.Record, investigatorId, necropsyProtocols, trimProtocols);
                db.Studies.Add(study);
            }
            else
            {
                var study = studies.First(s => s.Id == item.LimsId);
                ZaphodFeed.ApplyTo(study, item.Record, byNumber.TryGetValue(item.Record.InvesNo, out var id) ? id : study.InvestigatorId, necropsyProtocols, trimProtocols);
            }
        }
        await db.SaveChangesAsync(ct);   // ids for new studies

        var studyIdByZap = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        foreach (var s in db.Studies.Local.OrderBy(s => s.Id)) studyIdByZap.TryAdd(s.ZapNumber.Trim(), s.Id);

        // ---- groups ----
        foreach (var item in plan.Groups)
        {
            if (item.Kind == ZaphodPlanKind.Add)
            {
                var group = new StudyGroup { StudyId = studyIdByZap[item.Record.ZapNumber] };
                ZaphodFeed.ApplyTo(group, item.Record);
                db.StudyGroups.Add(group);
            }
            else
            {
                ZaphodFeed.ApplyTo(groups.First(g => g.Id == item.LimsId), item.Record);
            }
        }

        // ---- the audit log: one line per study added or changed, with its groups ----
        var groupsByZap = plan.Groups.GroupBy(g => g.Record.ZapNumber, StringComparer.OrdinalIgnoreCase).ToDictionary(g => g.Key, g => g.ToList(), StringComparer.OrdinalIgnoreCase);
        foreach (var item in plan.Studies)
        {
            groupsByZap.Remove(item.Record.ZapNumber, out var itsGroups);
            AuditLog.Add(db, account, "lims.Study", studyIdByZap[item.Record.ZapNumber].ToString(CultureInfo.InvariantCulture),
                item.Kind == ZaphodPlanKind.Add ? "STUDY_FROM_ZAPHOD" : "STUDY_CHANGED_IN_ZAPHOD", new
                {
                    zap = item.Record.ZapNumber, item.Changes, investigatorUnknown = item.InvestigatorUnknown,
                    groupsAdded = itsGroups?.Where(g => g.Kind == ZaphodPlanKind.Add).Select(g => g.Record.GroupCode),
                    groupsChanged = itsGroups?.Where(g => g.Kind == ZaphodPlanKind.Update).Select(g => new { g.Record.GroupCode, g.Changes }),
                });
        }
        foreach (var (zap, itsGroups) in groupsByZap)   // groups changed on studies that did not change themselves
            AuditLog.Add(db, account, "lims.Study", studyIdByZap[zap].ToString(CultureInfo.InvariantCulture), "STUDY_GROUPS_FROM_ZAPHOD", new
            {
                zap,
                groupsAdded = itsGroups.Where(g => g.Kind == ZaphodPlanKind.Add).Select(g => g.Record.GroupCode),
                groupsChanged = itsGroups.Where(g => g.Kind == ZaphodPlanKind.Update).Select(g => new { g.Record.GroupCode, g.Changes }),
            });
        AuditLog.Add(db, account, "lims.Study", "zaphod", "ZAPHOD_SYNCED", new
        {
            studiesRead = plan.StudiesRead, groupsRead = plan.GroupsRead, registryRead = plan.RegistryRead,
            plan.StudiesAdded, plan.StudiesChanged, plan.GroupsAdded, plan.GroupsChanged, plan.InvestigatorsAdded, plan.InvestigatorsLinked, plan.Issues,
        });
        await db.SaveChangesAsync(ct);
        await tx.CommitAsync(ct);
        return new ZaphodSyncResult(plan.StudiesAdded, plan.StudiesChanged, plan.GroupsAdded, plan.GroupsChanged, plan.InvestigatorsAdded, plan.InvestigatorsLinked,
            plan.Issues, []);
    }

    /// <summary>
    /// MHL numbers made in the LIMS (on requests received since <paramref name="days"/> days ago that have a study, so
    /// Zaphod may be asked for them) that FASDATA's phl_phl_no does not have yet. Read-only on both sides.
    /// </summary>
    public async Task<ZaphodNumbersCheck> CheckNumbersAsync(int days = 120, CancellationToken ct = default)
    {
        var since = DateOnly.FromDateTime(DateTime.Today).AddDays(-Math.Clamp(days, 1, 3660));
        if (!await CallerCanCheckAsync(ct)) return new ZaphodNumbersCheck(0, [], since, ["You do not have permission to check Zaphod."]);
        await using var db = await factory.CreateDbContextAsync(ct);
        var lines = await db.Subjects.AsNoTracking()
            .Where(s => !s.IsLegacy && s.Status != SubjectStatus.Cancelled && s.Request!.ReceivedDate >= since
                        && (s.StudyId != null || s.Request.StudyId != null))
            .Select(s => new
            {
                s.RequestId, s.Request!.RequestNumber, s.PhlNumber, s.Request.ReceivedDate,
                Zap = s.StudyId != null ? db.Studies.Where(x => x.Id == s.StudyId).Select(x => x.ZapNumber).FirstOrDefault()
                    : db.Studies.Where(x => x.Id == s.Request.StudyId).Select(x => x.ZapNumber).FirstOrDefault(),
            })
            .ToListAsync(ct);
        IReadOnlySet<string> found;
        try
        {
            found = lines.Count == 0 ? new HashSet<string>() : await feed.InPhlNumbersAsync(lines.Select(l => l.PhlNumber).ToList(), ct);
        }
        catch (InvalidOperationException)
        {
            return new ZaphodNumbersCheck(lines.Count, [], since, ["FASDATA is not set up for this copy of the LIMS (ConnectionStrings:Phl or ConnectionStrings:Nas)."]);
        }
        catch (SqlException ex)
        {
            log.LogError(ex, "Reading FASDATA's phl_phl_no failed.");
            return new ZaphodNumbersCheck(lines.Count, [], since, ["Could not read FASDATA's phl_phl_no (the table Zaphod looks MHL numbers up in). The details are in the app's log."]);
        }
        // What the copy job has done; left out if it cannot be read (the list above is what matters).
        ZaphodCopyStatus? copy = null;
        try
        {
            copy = await feed.CopyStatusAsync(ct);
        }
        catch (Exception ex) when (ex is SqlException or InvalidOperationException)
        {
            log.LogWarning(ex, "Reading the copy job's rows in FASDATA failed.");
        }
        var missing = lines.Where(l => !found.Contains(l.PhlNumber.Trim()))
            .Select(l => new ZaphodMissingNumber(l.RequestId, l.RequestNumber, l.PhlNumber, l.Zap, l.ReceivedDate))
            .OrderByDescending(m => m.ReceivedDate).ThenBy(m => m.RequestNumber, StringComparer.Ordinal).ThenBy(m => m.MhlNumber, StringComparer.Ordinal)
            .ToList();
        return new ZaphodNumbersCheck(lines.Count, missing, since, [], copy);
    }

    // ---------- helpers ----------

    private static async Task<ZaphodSyncPlan> PlanAsync(LimsDbContext db, ZaphodFeedData data, bool tracked, CancellationToken ct)
    {
        var investigators = tracked ? await db.Investigators.ToListAsync(ct) : await db.Investigators.AsNoTracking().ToListAsync(ct);
        var studies = tracked ? await db.Studies.ToListAsync(ct) : await db.Studies.AsNoTracking().ToListAsync(ct);
        var groups = tracked ? await db.StudyGroups.ToListAsync(ct) : await db.StudyGroups.AsNoTracking().ToListAsync(ct);
        var (necropsy, trim) = await ProtocolMapsAsync(db, ct);
        return ZaphodFeed.Plan(ZaphodFeed.Registry(data.Registry), ZaphodFeed.Studies(data.Studies), ZaphodFeed.Groups(data.Groups), investigators, studies, groups,
            necropsy, trim);
    }

    /// <summary>A Zaphod protocol id and the LIMS protocol the migration loaded it into (legacy.IdCrosswalk).</summary>
    private sealed class ProtocolLink
    {
        public int ZaphodId { get; set; }
        public int Id { get; set; }
        public string Name { get; set; } = string.Empty;
    }

    private const string NecropsyLinks =
        "SELECT TRY_CAST(x.SourceKey AS int) AS ZaphodId, p.ProtocolId AS Id, p.Name FROM legacy.IdCrosswalk AS x " +
        "JOIN path.NecropsyProtocol AS p ON p.ProtocolId = x.TargetId " +
        "WHERE x.SourceSystem = N'ZAPHOD' AND x.SourceTable = N'tblNecropsyProtocols' AND TRY_CAST(x.SourceKey AS int) IS NOT NULL";

    private const string TrimLinks =
        "SELECT TRY_CAST(x.SourceKey AS int) AS ZaphodId, p.TrimProtocolId AS Id, p.Name FROM legacy.IdCrosswalk AS x " +
        "JOIN path.TrimProtocol AS p ON p.TrimProtocolId = x.TargetId " +
        "WHERE x.SourceSystem = N'ZAPHOD' AND x.SourceTable = N'tblTrimProtocols' AND TRY_CAST(x.SourceKey AS int) IS NOT NULL";

    /// <summary>
    /// The LIMS's protocols by Zaphod's protocol id, with their names: every id the migration linked (legacy.IdCrosswalk,
    /// which also covers Zaphod protocols sharing a name), then each protocol's own LegacyZaphodProtocolId.
    /// </summary>
    private static async Task<(Dictionary<int, (int Id, string Name)> Necropsy, Dictionary<int, (int Id, string Name)> Trim)> ProtocolMapsAsync(LimsDbContext db, CancellationToken ct)
    {
        var necLinks = await db.Database.SqlQueryRaw<ProtocolLink>(NecropsyLinks).ToListAsync(ct);
        var trimLinks = await db.Database.SqlQueryRaw<ProtocolLink>(TrimLinks).ToListAsync(ct);
        necLinks.AddRange(await db.NecropsyProtocols.AsNoTracking().Where(p => p.LegacyZaphodProtocolId != null)
            .Select(p => new ProtocolLink { ZaphodId = p.LegacyZaphodProtocolId!.Value, Id = p.Id, Name = p.Name }).ToListAsync(ct));
        trimLinks.AddRange(await db.TrimProtocols.AsNoTracking().Where(p => p.LegacyZaphodProtocolId != null)
            .Select(p => new ProtocolLink { ZaphodId = p.LegacyZaphodProtocolId!.Value, Id = p.Id, Name = p.Name }).ToListAsync(ct));
        var necMap = new Dictionary<int, (int Id, string Name)>();
        foreach (var p in necLinks) necMap.TryAdd(p.ZaphodId, (p.Id, p.Name));
        var trimMap = new Dictionary<int, (int Id, string Name)>();
        foreach (var p in trimLinks) trimMap.TryAdd(p.ZaphodId, (p.Id, p.Name));
        return (necMap, trimMap);
    }

    private static int? SqlError(Exception ex)
    {
        for (var e = ex; e is not null; e = e.InnerException)
            if (e is SqlException sql) return sql.Number;
        return null;
    }
}
