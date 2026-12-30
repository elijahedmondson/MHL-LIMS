using System.Data;
using System.Globalization;
using System.Security.Cryptography;
using MhlLims.Domain.Common;
using MhlLims.Domain.Core;
using MhlLims.Domain.Security;
using MhlLims.Infrastructure.Data;
using Microsoft.Data.SqlClient;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;

namespace MhlLims.Infrastructure.Services;

/// <summary>A check of NAS's open-work spreadsheet against the LIMS: the file read and the plan, or why there is none.</summary>
/// <param name="Fingerprint">What the import must match: it refuses to apply anything other than what was checked.</param>
public sealed record NasOpenWorkCheck(string FileName, NasOpenWorkFile? File, NasOpenWorkPlan? Plan, string? Fingerprint, IReadOnlyList<string> Problems)
{
    public static NasOpenWorkCheck Fail(string fileName, string problem, NasOpenWorkFile? file = null) => new(fileName, file, null, null, [problem]);
}

public sealed record NasOpenWorkResult(int? ImportId, int Updated, int Unchanged, int Missing, int NotInLims, IReadOnlyList<string> Problems)
{
    public bool Ok => Problems.Count == 0;
    public static NasOpenWorkResult Fail(string problem) => new(null, 0, 0, 0, 0, [problem]);
}

/// <summary>An earlier import, as the NAS page lists it.</summary>
public sealed record NasImportRow(int Id, DateTime ImportedAt, string ImportedBy, string FileName, int RowsRead, int Updated, int Unchanged,
    int NotInLims, int MissingFromFile, int Problems);

/// <summary>
/// Imports NAS's open-work spreadsheet (<see cref="NasOpenWork"/>): what NAS has billed, a new estimate waiting for
/// authorization, and the NAS form fields the feed lacks, on the NAS requests the LIMS already has. Checking reads only
/// the file and the LIMS, so anyone who can see NAS requests may check; importing needs the "sync NAS" permission. Each
/// import is logged (lims.NasExportImport), and each NAS request it changes has an audit line with what changed.
/// </summary>
public sealed class NasOpenWorkService(IDbContextFactory<LimsDbContext> factory, CallerAccess caller, ILogger<NasOpenWorkService> log)
{
    public bool IsReadOnly => caller.IsReadOnly;

    public async Task<bool> CallerCanImportAsync(CancellationToken ct = default) => !caller.IsReadOnly && await caller.AllowsAsync(Policies.SyncNas, ct);

    /// <summary>Reads the file and says what an import would change, without changing anything.</summary>
    public async Task<NasOpenWorkCheck> CheckAsync(string fileName, byte[] bytes, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(bytes);
        var name = ShortName(fileName);
        var (file, problem) = ReadFile(name, bytes);
        if (file is null) return NasOpenWorkCheck.Fail(name, problem!);
        if (!file.Ok) return NasOpenWorkCheck.Fail(name, file.Error ?? "The file could not be read.", file);
        try
        {
            await using var db = await factory.CreateDbContextAsync(ct);
            var existing = await db.NasRequests.AsNoTracking().ToListAsync(ct);
            var plan = await PlanAsync(db, file, existing, ct);
            return new NasOpenWorkCheck(name, file, plan, plan.Fingerprint(Sha256(bytes)), []);
        }
        catch (SqlException ex)
        {
            log.LogError(ex, "NAS open-work check failed.");
            return NasOpenWorkCheck.Fail(name, "The LIMS database could not be read. The details are in the app's log.", file);
        }
    }

    /// <summary>
    /// Imports the file checked: reads it again and applies the plan in one transaction, refused unless the plan is the
    /// one checked (<paramref name="fingerprint"/>), so nothing changes that the person did not see.
    /// </summary>
    public async Task<NasOpenWorkResult> ImportAsync(string fileName, byte[] bytes, string fingerprint, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(bytes);
        var who = caller.IsReadOnly ? null : await caller.CurrentAsync(ct);
        if (who is null || !Policies.Allows(Policies.SyncNas, who.Roles))
            return NasOpenWorkResult.Fail(caller.IsReadOnly ? "This copy of the LIMS is read-only." : "Importing NAS open work needs the \"sync NAS\" permission.");
        var name = ShortName(fileName);
        var (file, problem) = ReadFile(name, bytes);
        if (file is null) return NasOpenWorkResult.Fail(problem!);
        if (!file.Ok) return NasOpenWorkResult.Fail(file.Error ?? "The file could not be read.");
        var sha = Sha256(bytes);
        var today = Today();

        try
        {
            await using var db = await factory.CreateDbContextAsync(ct);
            await using var tx = await db.Database.BeginTransactionAsync(IsolationLevel.ReadCommitted, ct);
            // One import at a time, and never while NAS's feed is being read (the sync takes the same lock): a second waits
            // up to 20 seconds (less than the command timeout), then finds the plan changed and asks for a new check.
            await db.Database.ExecuteSqlRawAsync(
                "DECLARE @r int; EXEC @r = sys.sp_getapplock @Resource = N'mhl-nas-open-work', @LockMode = N'Exclusive', @LockOwner = N'Transaction', @LockTimeout = 20000; " +
                "IF @r < 0 THROW 50071, N'Another NAS open-work import, or a NAS read, is running. Try again in a moment.', 1;", ct);
            var existing = await db.NasRequests.ToListAsync(ct);   // tracked
            var plan = await PlanAsync(db, file, existing, ct);
            if (!string.Equals(plan.Fingerprint(sha), fingerprint, StringComparison.Ordinal))
                return NasOpenWorkResult.Fail("The NAS requests in the LIMS changed since the check (another import, or a NAS read). Nothing was imported; check the file again.");

            var entry = new NasExportImport
            {
                ImportedAt = Seconds(DateTime.UtcNow), ImportedBy = Clip(who.Account, 100), FileName = Clip(name, 200),
                SheetName = file.SheetName is null ? null : Clip(file.SheetName, 100),
                RowsRead = file.Rows.Count + file.Other.Count, Updated = plan.Updates.Count, Unchanged = plan.Unchanged.Count, Added = 0,
                NotAuthorizedYet = plan.NotAuthorizedYet, OtherServiceArea = plan.Other.Count, MissingFromFile = plan.Missing.Count,
                Closed = plan.Finished, Problems = plan.Problems.Count, NotInLims = plan.NotInLims.Count, FileSha256 = sha,
            };
            db.NasExportImports.Add(entry);
            await db.SaveChangesAsync(ct);   // the import's id, which each NAS request it touches records

            var byId = existing.ToDictionary(n => n.Id);
            foreach (var u in plan.Updates.Concat(plan.Unchanged))
            {
                var n = byId[u.NasId];
                var wasMissing = n.InOpenWork == false;
                u.Next.ApplyTo(n);
                n.InOpenWork = true;
                n.LastExportImportId = entry.Id;
                if (u.Row.Billed is not null) n.BilledAsOf = today;
                if (u.Changes.Count > 0 || wasMissing)
                    AuditLog.Add(db, who.Account, "lims.NasRequest", n.Id.ToString(CultureInfo.InvariantCulture), "NAS_OPEN_WORK_UPDATED", new
                    {
                        number = n.RequestDisplayId, import = entry.Id, file = entry.FileName, backInOpenWork = wasMissing,
                        changes = u.Changes.Select(c => new { c.Label, c.From, c.To }),
                    });
            }
            foreach (var o in plan.Other)
            {
                if (o.NasId is not int id) continue;
                var n = byId[id];
                if (n.InOpenWork == false)
                    AuditLog.Add(db, who.Account, "lims.NasRequest", id.ToString(CultureInfo.InvariantCulture), "NAS_OPEN_WORK_UPDATED",
                        new { number = n.RequestDisplayId, import = entry.Id, file = entry.FileName, backInOpenWork = true, otherServiceArea = o.Row.ServiceArea });
                n.InOpenWork = true;
                n.LastExportImportId = entry.Id;
            }
            foreach (var m in plan.Missing)
            {
                byId[m.NasId].InOpenWork = false;
                AuditLog.Add(db, who.Account, "lims.NasRequest", m.NasId.ToString(CultureInfo.InvariantCulture), "NAS_LEFT_OPEN_WORK",
                    new { number = m.Number, import = entry.Id, file = entry.FileName });
            }
            AuditLog.Add(db, who.Account, "lims.NasExportImport", entry.Id.ToString(CultureInfo.InvariantCulture), "NAS_OPEN_WORK_IMPORTED", new
            {
                file = entry.FileName, sheet = entry.SheetName, sha256 = sha, rows = entry.RowsRead, updated = entry.Updated, unchanged = entry.Unchanged,
                notInLims = entry.NotInLims, missing = entry.MissingFromFile, otherServiceArea = entry.OtherServiceArea, problems = entry.Problems,
            });
            await db.SaveChangesAsync(ct);
            await tx.CommitAsync(ct);
            return new NasOpenWorkResult(entry.Id, plan.Updates.Count, plan.Unchanged.Count, plan.Missing.Count, plan.NotInLims.Count, []);
        }
        catch (Exception ex) when (SqlError(ex) is { } number && number is 1205 or 50071)
        {
            return NasOpenWorkResult.Fail(number == 50071
                ? "Another NAS open-work import, or a NAS read, is running. Nothing was imported; try again in a moment."
                : "Someone was changing NAS requests at the same moment. Nothing was imported; check the file again.");
        }
        catch (DbUpdateException ex)
        {
            return NasOpenWorkResult.Fail("The database refused the import: " + (ex.InnerException?.Message ?? ex.Message));
        }
    }

    /// <summary>The latest imports, newest first.</summary>
    public async Task<IReadOnlyList<NasImportRow>> ImportsAsync(int max = 10, CancellationToken ct = default)
    {
        await using var db = await factory.CreateDbContextAsync(ct);
        return await db.NasExportImports.AsNoTracking()
            .OrderByDescending(i => i.Id)
            .Take(max)
            .Select(i => new NasImportRow(i.Id, i.ImportedAt, i.ImportedBy, i.FileName, i.RowsRead, i.Updated, i.Unchanged, i.NotInLims, i.MissingFromFile, i.Problems))
            .ToListAsync(ct);
    }

    // ---------- helpers ----------

    /// <summary>The plan, with each listed NAS request's budget counted from the requests it funds and the new billed amount.</summary>
    private static async Task<NasOpenWorkPlan> PlanAsync(LimsDbContext db, NasOpenWorkFile file, List<NasRequest> existing, CancellationToken ct)
    {
        var keys = new HashSet<string>(file.Rows.Select(r => r.Key), StringComparer.Ordinal);
        var listed = existing.Where(n => keys.Contains(NasOpenWork.Key(n.RequestDisplayId))).Select(n => n.Id).ToList();
        var spends = await NasService.SpendsByNasAsync(db, listed, ct);
        return NasOpenWork.Plan(file, existing, Today(),
            (n, next) => NasBudget.Compute(n.AuthorizedAmount, next.TotalBilledAmount, spends.GetValueOrDefault(n.Id) ?? []));
    }

    private static (NasOpenWorkFile? File, string? Problem) ReadFile(string name, byte[] bytes)
    {
        if (bytes.Length == 0) return (null, $"{name} is empty.");
        try
        {
            return (NasOpenWork.Read(Spreadsheets.Read(bytes, name), Today()), null);
        }
        catch (DomainException ex)
        {
            return (null, $"{name} could not be read: {ex.Message}");
        }
        catch (Exception ex) when (ex is InvalidDataException or System.Xml.XmlException or FormatException)
        {
            return (null, $"{name} could not be read as a spreadsheet: {ex.Message}");
        }
    }

    private static string ShortName(string? fileName)
    {
        var name = Path.GetFileName(fileName ?? string.Empty).Trim();
        return name.Length == 0 ? "the file" : name;
    }

    private static string Sha256(byte[] bytes) => Convert.ToHexStringLower(SHA256.HashData(bytes));

    private static string Clip(string text, int max) => text.Length <= max ? text : text[..max];

    private static DateTime Seconds(DateTime d) => new(d.Ticks - d.Ticks % TimeSpan.TicksPerSecond, DateTimeKind.Utc);

    private static int? SqlError(Exception ex)
    {
        for (var e = ex; e is not null; e = e.InnerException)
            if (e is SqlException sql) return sql.Number;
        return null;
    }

    private static DateOnly Today() => DateOnly.FromDateTime(DateTime.Now);
}
