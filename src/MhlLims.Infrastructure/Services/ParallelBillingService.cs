using MhlLims.Domain.Billing;
using MhlLims.Domain.Security;
using MhlLims.Infrastructure.Data;
using Microsoft.Data.SqlClient;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;

namespace MhlLims.Infrastructure.Services;

/// <summary>A comparison with PHL.exe, or why there is none.</summary>
public sealed record ParallelCheck(ParallelComparison? Comparison, string Source, IReadOnlyList<string> Problems);

/// <summary>
/// Running billing alongside PHL.exe (<see cref="ParallelBilling"/>): reads PHL.exe's charges for MHL (FASDATA, read-only)
/// and the LIMS's charges for the same period, and compares them. Nothing is written anywhere. The billing role may
/// compare; on a read-only copy anyone may.
/// </summary>
public sealed class ParallelBillingService(IDbContextFactory<LimsDbContext> factory, CallerAccess caller, IPhlChargeReader phl,
    ILogger<ParallelBillingService> log)
{
    public bool PhlConfigured => phl.IsConfigured;

    public string PhlSource => phl.Describe();

    public async Task<bool> CallerCanCompareAsync(CancellationToken ct = default) =>
        caller.IsReadOnly || await caller.AllowsAsync(Policies.ReviewCharges, ct);

    public async Task<ParallelCheck> CompareAsync(DateOnly start, DateOnly end, CancellationToken ct = default)
    {
        if (!await CallerCanCompareAsync(ct)) return new ParallelCheck(null, phl.Describe(), ["Comparing billing with PHL.exe needs the billing role."]);
        if (ParallelBilling.PeriodProblem(start, end, DateOnly.FromDateTime(DateTime.Now)) is { } problem) return new ParallelCheck(null, phl.Describe(), [problem]);
        if (!phl.IsConfigured)
            return new ParallelCheck(null, phl.Describe(),
                ["PHL.exe's database is not set up for this copy of the LIMS (ConnectionStrings:Phl, or ConnectionStrings:Nas: both are FASDATA)."]);

        IReadOnlyList<PhlChargeRow> phlRows;
        try
        {
            phlRows = await phl.ReadAsync(BillingBatchRules.Lab, start, end, ct);
        }
        catch (Exception ex) when (ex is SqlException or InvalidOperationException or InvalidCastException or FormatException)
        {
            log.LogError(ex, "Reading PHL.exe's charges failed ({Source}).", phl.Describe());
            return new ParallelCheck(null, phl.Describe(), [$"Could not read PHL.exe's charges ({phl.Describe()}). The details are in the app's log."]);
        }

        await using var db = await factory.CreateDbContextAsync(ct);
        var limsRows = await db.ChargeLines.AsNoTracking()
            .Where(c => c.ChargeDate >= start && c.ChargeDate <= end && c.Status != ChargeLineStatus.Void)
            .Join(db.Requests.Where(r => r.LabCode == BillingBatchRules.Lab), c => c.RequestId, r => r.Id,
                (c, r) => new { r.Id, r.RequestNumber, c.ChargeDate, c.ChargeCode, c.Units, c.Amount, c.Status, c.SourceType })
            .ToListAsync(ct);
        var lims = limsRows.Select(x => new LimsChargeRow(x.Id, x.RequestNumber, x.ChargeDate, x.ChargeCode, x.Units, x.Amount, x.Status, x.SourceType)).ToList();
        return new ParallelCheck(ParallelBilling.Compare(start, end, phlRows, lims), phl.Describe(), []);
    }
}
