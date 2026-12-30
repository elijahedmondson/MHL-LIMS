using MhlLims.Domain.Billing;
using MhlLims.Infrastructure.Data;
using MhlLims.Infrastructure.Services;
using Microsoft.EntityFrameworkCore;

namespace MhlLims.Integration.Tests;

/// <summary>
/// The comparison with PHL.exe (Charges and billing, part 3) against the LIMS's real charges for a month, with a made-up
/// PHL.exe side (FASDATA is not read here). Read-only.
/// </summary>
public class ParallelBillingServiceTests(ITestOutputHelper output)
{
    private sealed class Factory : IDbContextFactory<LimsDbContext>
    {
        public LimsDbContext CreateDbContext() => TestDatabase.CreateContext();
    }

    private sealed class Nobody : ICurrentUser
    {
        public string AccountName => "system";
    }

    private sealed class MadeUpPhl : IPhlChargeReader
    {
        public bool IsConfigured => true;
        public string Describe() => "made-up rows";
        public Task<IReadOnlyList<PhlChargeRow>> ReadAsync(string lab, DateOnly firstDay, DateOnly lastDay, CancellationToken ct = default) =>
            Task.FromResult<IReadOnlyList<PhlChargeRow>>([new PhlChargeRow("ZZ-TEST-1", null, firstDay, "HP001001", 2m, 12.50m, null, null)]);
    }

    [DatabaseFact]
    public async Task The_LIMS_side_of_a_month_is_read_and_compared()
    {
        var factory = new Factory();
        var service = new ParallelBillingService(factory, new CallerAccess(factory, new Nobody(), new LimsDatabaseMode(ReadOnly: true)), new MadeUpPhl(),
            Microsoft.Extensions.Logging.Abstractions.NullLogger<ParallelBillingService>.Instance);
        Assert.True(await service.CallerCanCompareAsync());

        // The latest month with charges up to today (PHL.exe has a few dated years ahead), so the LIMS side has rows to read.
        await using var db = TestDatabase.CreateContext();
        var today = DateOnly.FromDateTime(DateTime.Today);
        var latest = await db.ChargeLines.AsNoTracking().Where(c => c.ChargeDate <= today).MaxAsync(c => (DateOnly?)c.ChargeDate);
        var month = latest is DateOnly d ? new DateOnly(d.Year, d.Month, 1) : new DateOnly(2026, 11, 1);
        var started = DateTime.UtcNow;
        var check = await service.CompareAsync(month, month.AddMonths(1).AddDays(-1));
        Assert.Empty(check.Problems);
        var c = check.Comparison!;
        Assert.Equal(25m, c.PhlTotal);
        Assert.Equal(ParallelOutcome.OnlyInPhl, c.Requests.Single(r => r.RequestNumber == "ZZ-TEST-1").Outcome);
        Assert.Equal(c.LimsTotal, c.Requests.Sum(r => r.LimsAmount));
        output.WriteLine($"{month:yyyy-MM}: {c.LimsLines} LIMS lines, {c.LimsTotal:C} ({c.LimsMigrated} migrated); {c.Requests.Count} requests; " +
                         $"{(DateTime.UtcNow - started).TotalMilliseconds:0} ms");
    }
}
