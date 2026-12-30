using System.Data;
using System.Globalization;
using MhlLims.Domain.Billing;
using MhlLims.Domain.Common;
using MhlLims.Domain.Security;
using MhlLims.Infrastructure.Data;
using Microsoft.Data.SqlClient;
using Microsoft.EntityFrameworkCore;

namespace MhlLims.Infrastructure.Services;

/// <summary>A released billing batch, as the Billing page lists it.</summary>
/// <param name="HasFile">The file was kept (batches migrated from PHL.exe have none).</param>
public sealed record BatchRow(int Id, string LabCode, DateOnly PeriodStart, DateOnly PeriodEnd, string Status, DateTime? ReleasedAt, string ReleasedBy,
    int LineCount, decimal Total, string? FileName, bool HasFile, bool IsMigrated);

/// <summary>One request's part of a batch.</summary>
public sealed record BatchRequestRow(int RequestId, string RequestNumber, string Investigator, string? NasNumber, string? Project, int Lines, decimal Amount);

/// <summary>What releasing a batch for the period would do: its charges by request, the Rpt080 records and file, and warnings.</summary>
/// <param name="LineIds">The charge lines it takes: a release is refused unless it would take exactly these and make exactly this file.</param>
public sealed record BatchPreview(DateOnly PeriodStart, DateOnly PeriodEnd, int LineCount, decimal Total, IReadOnlyList<BatchRequestRow> Requests,
    IReadOnlyList<Rpt080Record> Records, string FileText, string FileName, IReadOnlyList<string> Warnings, IReadOnlyList<string> Problems,
    IReadOnlyList<int> LineIds);

public sealed record ReleaseResult(int? BatchId, string? FileName, int LineCount, decimal Total, IReadOnlyList<string> Problems)
{
    public bool Ok => Problems.Count == 0;
    public static ReleaseResult Fail(string problem) => new(null, null, 0, 0m, [problem]);
}

/// <summary>
/// Billing batches (Charges and billing, part 2): the approved charges of MHL's requests for a period of charge dates,
/// previewed with the pilot's warnings, then released (each line locked into the batch) with the Rpt080 file kept
/// exactly as sent. Only billing may preview, release or download. Rules: <see cref="BillingBatchRules"/>,
/// <see cref="BillingBatch"/>, <see cref="Rpt080Extract"/> (whose format is inferred from PHL.exe's report and still
/// to be checked against a real file: open questions 9 and 10).
/// </summary>
public sealed class BillingService(IDbContextFactory<LimsDbContext> factory, CallerAccess caller)
{
    public bool IsReadOnly => caller.IsReadOnly;

    public Task<bool> CallerCanBillAsync(CancellationToken ct = default) => caller.AllowsAsync(Policies.ReviewCharges, ct);

    public async Task<IReadOnlyList<BatchRow>> BatchesAsync(int take = 100, CancellationToken ct = default)
    {
        if (!await CallerCanBillAsync(ct) && !caller.IsReadOnly) return [];
        await using var db = await factory.CreateDbContextAsync(ct);
        var batches = await db.BillingBatches.AsNoTracking()
            .OrderByDescending(b => b.ReleasedAt ?? b.CreatedAt).ThenByDescending(b => b.Id).Take(take)
            .Select(b => new { b.Id, b.LabCode, b.PeriodStart, b.PeriodEnd, b.Status, b.ReleasedAt, b.ReleasedByUserId, b.CreatedByUserId, b.LineCount, b.TotalAmount,
                b.ExportFileName, HasFile = b.ExportText != null })
            .ToListAsync(ct);
        var userIds = batches.Select(b => b.ReleasedByUserId ?? b.CreatedByUserId).Distinct().ToList();
        var users = await db.Users.AsNoTracking().Where(u => userIds.Contains(u.Id)).ToDictionaryAsync(u => u.Id, u => new { u.Initials, u.AdAccount }, ct);
        return batches.Select(b =>
            {
                var u = users.GetValueOrDefault(b.ReleasedByUserId ?? b.CreatedByUserId);
                var migrated = u is not null && u.AdAccount.StartsWith("LEGACY\\", StringComparison.OrdinalIgnoreCase);
                return new BatchRow(b.Id, b.LabCode, b.PeriodStart, b.PeriodEnd, b.Status.ToString(), b.ReleasedAt, u?.Initials ?? "?",
                    b.LineCount ?? 0, b.TotalAmount ?? 0m, b.ExportFileName, b.HasFile, migrated || (!b.HasFile && b.ExportFileName is null));
            })
            .ToList();
    }

    /// <summary>The period to offer: from the earliest approved charge not yet billed (or after the last batch) to today.</summary>
    public async Task<(DateOnly Start, DateOnly End)> DefaultPeriodAsync(CancellationToken ct = default)
    {
        await using var db = await factory.CreateDbContextAsync(ct);
        var lastEnd = await db.BillingBatches.AsNoTracking().Where(b => b.Status == BillingBatchStatus.Released && b.LabCode == BillingBatchRules.Lab)
            .MaxAsync(b => (DateOnly?)b.PeriodEnd, ct);
        var earliest = await Approved(db).MinAsync(c => (DateOnly?)c.ChargeDate, ct);
        return BillingBatchRules.DefaultPeriod(lastEnd, earliest, Today());
    }

    public async Task<BatchPreview> PreviewAsync(DateOnly start, DateOnly end, CancellationToken ct = default)
    {
        if (!await CallerCanBillAsync(ct))
            return Empty(start, end, caller.IsReadOnly ? "This copy of the LIMS is read-only." : "Billing batches need the billing role.");
        if (BillingBatchRules.PeriodProblem(start, end, Today()) is { } problem) return Empty(start, end, problem);
        await using var db = await factory.CreateDbContextAsync(ct);
        return await BuildAsync(db, start, end, ct);
    }

    /// <summary>
    /// Releases the batch for the period: every approved charge of MHL's requests dated in it is locked into the batch,
    /// and the Rpt080 file is kept as sent. Refused unless it takes exactly the charges the preview showed and makes exactly
    /// the file it showed (<paramref name="lineIds"/>, <paramref name="fileText"/>): a charge approved, voided or changed,
    /// or a request's project or NAS number changed since, means previewing again.
    /// </summary>
    public async Task<ReleaseResult> ReleaseAsync(DateOnly start, DateOnly end, IReadOnlyCollection<int> lineIds, string fileText, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(lineIds);
        var who = caller.IsReadOnly ? null : await caller.CurrentAsync(ct);
        if (who is null || !Policies.Allows(Policies.ReviewCharges, who.Roles))
            return ReleaseResult.Fail(caller.IsReadOnly ? "This copy of the LIMS is read-only." : "Releasing billing batches needs the billing role.");
        if (BillingBatchRules.PeriodProblem(start, end, Today()) is { } problem) return ReleaseResult.Fail(problem);

        try
        {
            await using var db = await factory.CreateDbContextAsync(ct);
            // Serializable: no charge dated in the period can be approved, voided or released elsewhere while this batch is made.
            await using var tx = await db.Database.BeginTransactionAsync(IsolationLevel.Serializable, ct);
            // One release at a time: a second waits (up to 30 seconds) instead of deadlocking with the first.
            await db.Database.ExecuteSqlRawAsync(
                "DECLARE @r int; EXEC @r = sys.sp_getapplock @Resource = N'mhl-billing-release', @LockMode = N'Exclusive', @LockOwner = N'Transaction', @LockTimeout = 30000; " +
                "IF @r < 0 THROW 50070, N'Another billing batch is being released. Try again in a moment.', 1;", ct);
            var preview = await BuildAsync(db, start, end, ct);
            if (preview.Problems.Count > 0) return ReleaseResult.Fail(preview.Problems[0]);
            if (!preview.LineIds.Order().SequenceEqual(lineIds.Distinct().Order()) || !string.Equals(preview.FileText, fileText, StringComparison.Ordinal))
                return ReleaseResult.Fail("The approved charges, or the requests' project or NAS numbers, changed since the preview. Preview again before releasing.");

            var ids = preview.LineIds.ToList();
            var lines = await db.ChargeLines.Where(c => ids.Contains(c.Id)).ToListAsync(ct);   // tracked
            var batch = BillingBatch.Open(BillingBatchRules.Lab, start, end, who.UserId, DateTime.UtcNow);
            db.BillingBatches.Add(batch);
            await db.SaveChangesAsync(ct);   // the batch's id, which Release stamps on each line
            batch.Release(lines, who.UserId, DateTime.UtcNow, Rpt080Extract.FormatName, preview.FileName, _ => BillingBatchRules.Lab);
            batch.ExportText = preview.FileText;
            AuditLog.Add(db, who.Account, "billing.BillingBatch", batch.Id.ToString(CultureInfo.InvariantCulture), "BATCH_RELEASED", new
            {
                file = preview.FileName, period = string.Create(CultureInfo.InvariantCulture, $"{start:yyyy-MM-dd} to {end:yyyy-MM-dd}"),
                lines = lines.Count, total = batch.TotalAmount, records = preview.Records.Count, warnings = preview.Warnings,
            });
            foreach (var r in preview.Requests)
                AuditLog.Add(db, who.Account, "lims.Request", r.RequestId.ToString(CultureInfo.InvariantCulture), "CHARGES_RELEASED",
                    new { batch = batch.Id, file = preview.FileName, lines = r.Lines, amount = r.Amount });
            await db.SaveChangesAsync(ct);
            await tx.CommitAsync(ct);
            return new ReleaseResult(batch.Id, preview.FileName, lines.Count, batch.TotalAmount ?? 0m, []);
        }
        catch (DomainException ex)
        {
            return ReleaseResult.Fail(ex.Message);
        }
        catch (DbUpdateConcurrencyException)
        {
            return ReleaseResult.Fail("A charge changed while the batch was being released. Nothing was released; preview again.");
        }
        catch (Exception ex) when (SqlError(ex) is { } number && number is 1205 or 50070)
        {
            return ReleaseResult.Fail(number == 50070
                ? "Another billing batch is being released. Nothing was released; try again in a moment."
                : "Someone was changing charges at the same moment. Nothing was released; preview again.");
        }
        catch (DbUpdateException ex)
        {
            return ReleaseResult.Fail("The database refused the batch: " + (ex.InnerException?.Message ?? ex.Message));
        }
    }

    /// <summary>A released batch's file, as it was sent; null when there is none (or the caller may not have it).</summary>
    public async Task<(string Name, string Text)?> FileAsync(int batchId, CancellationToken ct = default)
    {
        if (!await CallerCanBillAsync(ct)) return null;
        await using var db = await factory.CreateDbContextAsync(ct);
        var b = await db.BillingBatches.AsNoTracking().Where(x => x.Id == batchId && x.ExportText != null)
            .Select(x => new { x.ExportFileName, x.ExportText, x.PeriodEnd }).FirstOrDefaultAsync(ct);
        if (b is null) return null;
        return (BillingBatchRules.ShortName(b.ExportFileName ?? Rpt080Extract.FileName(BillingBatchRules.Lab, b.PeriodEnd)), b.ExportText!);
    }

    // ---------- helpers ----------

    /// <summary>Approved charges of MHL's requests (the lab of the request, not of the code: open question 11).</summary>
    private static IQueryable<ChargeLine> Approved(LimsDbContext db) =>
        db.ChargeLines.Where(c => c.Status == ChargeLineStatus.Approved
                                  && db.Requests.Any(r => r.Id == c.RequestId && r.LabCode == BillingBatchRules.Lab));

    private static async Task<BatchPreview> BuildAsync(LimsDbContext db, DateOnly start, DateOnly end, CancellationToken ct)
    {
        var approved = Approved(db);
        var inPeriod = approved.Where(c => c.ChargeDate >= start && c.ChargeDate <= end);
        var lines = await inPeriod.AsNoTracking()
            .Select(c => new { c.Id, c.RequestId, c.ChargeCode, c.Units, c.Amount })
            .ToListAsync(ct);
        var requests = await db.Requests.AsNoTracking()
            .Where(r => inPeriod.Any(c => c.RequestId == r.Id))
            .Select(r => new
            {
                r.Id, r.RequestNumber, r.LabCode, Last = r.Investigator!.LastName, First = r.Investigator.FirstName,
                Nas = r.NasRequest != null ? r.NasRequest.RequestDisplayId : null,
                Project = r.Project != null ? r.Project.CostpointProjectId : null,
            })
            .ToDictionaryAsync(r => r.Id, ct);

        string Investigator(int id)
        {
            var r = requests[id];
            return string.IsNullOrWhiteSpace(r.First) ? r.Last : $"{r.Last}, {r.First}";
        }
        var billable = lines.Where(l => requests.ContainsKey(l.RequestId)).Select(l =>
            {
                var r = requests[l.RequestId];
                return new BillableLine(r.RequestNumber, r.LabCode, r.Project, Investigator(l.RequestId), r.Nas, l.ChargeCode, l.Units);
            })
            .ToList();
        var records = Rpt080Extract.Build(billable, end);
        var byRequest = lines.GroupBy(l => l.RequestId)
            .Select(g => new BatchRequestRow(g.Key, requests[g.Key].RequestNumber, Investigator(g.Key), requests[g.Key].Nas, requests[g.Key].Project,
                g.Count(), Money.Round(g.Sum(l => l.Amount))))
            .OrderBy(r => r.RequestNumber, StringComparer.Ordinal)
            .ToList();

        var batchRequests = requests.Values.Select(r => new BatchRequest(r.LabCode, r.RequestNumber, r.Project)).ToList();
        var warnings = BillingBatchRules.TransIdClashes(batchRequests).Concat(BillingBatchRules.ProjectWarnings(batchRequests)).ToList();
        var beforePeriod = approved.Where(c => c.ChargeDate < start);
        var beforeCount = await beforePeriod.CountAsync(ct);
        var beforeEarliest = beforeCount > 0 ? await beforePeriod.MinAsync(c => (DateOnly?)c.ChargeDate, ct) : null;
        if (BillingBatchRules.EarlierApprovedWarning(beforeCount, beforeEarliest, start) is { } earlier) warnings.Add(earlier);
        var after = await approved.CountAsync(c => c.ChargeDate > end, ct);
        if (after > 0) warnings.Add($"{after} approved charge{(after == 1 ? " is" : "s are")} dated after {end.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture)} and will wait for the next batch.");
        // Approved charges on requests of another lab (migrated PA requests) are in no batch: void them or bill them in PHL.exe.
        var otherLab = await db.ChargeLines.CountAsync(c => c.Status == ChargeLineStatus.Approved
                                                            && db.Requests.Any(r => r.Id == c.RequestId && r.LabCode != BillingBatchRules.Lab), ct);
        if (otherLab > 0) warnings.Add($"{otherLab} approved charge{(otherLab == 1 ? " is" : "s are")} on requests of another lab (carried over from PHL.exe), which no batch takes: void them, or bill them as before.");

        // Names already used, PHL.exe's own included (its batches were migrated without a file name: HP + extract date).
        var used = (await db.BillingBatches.AsNoTracking().Select(b => new { b.ExportFileName, b.LabCode, b.PeriodEnd }).ToListAsync(ct))
            .Select(b => b.ExportFileName ?? Rpt080Extract.FileName(b.LabCode, b.PeriodEnd));
        var fileName = BillingBatchRules.FileName(end, used);
        var problems = lines.Count == 0
            ? new List<string> { "There are no approved charges dated in this period. Approve charges in billing QC first, or choose another period." }
            : [];
        return new BatchPreview(start, end, lines.Count, Money.Round(lines.Sum(l => l.Amount)), byRequest, records, Rpt080Extract.Write(records), fileName,
            warnings, problems, lines.Select(l => l.Id).ToList());
    }

    private static BatchPreview Empty(DateOnly start, DateOnly end, string problem) =>
        new(start, end, 0, 0m, [], [], string.Empty, string.Empty, [], [problem], []);

    /// <summary>The SQL Server error number behind an exception (1205: chosen as a deadlock victim), or null.</summary>
    private static int? SqlError(Exception ex)
    {
        for (var e = ex; e is not null; e = e.InnerException)
            if (e is SqlException sql) return sql.Number;
        return null;
    }

    private static DateOnly Today() => DateOnly.FromDateTime(DateTime.Now);
}
