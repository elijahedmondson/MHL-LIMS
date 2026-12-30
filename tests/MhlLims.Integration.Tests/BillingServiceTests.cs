using MhlLims.Infrastructure.Data;
using MhlLims.Infrastructure.Services;
using Microsoft.EntityFrameworkCore;

namespace MhlLims.Integration.Tests;

/// <summary>
/// Billing batches (Charges and billing, part 2) against real rows: the batches list (migrated PHL.exe batches
/// included) and the period offered. Read-only: previews, releases and files are refused without the billing role.
/// </summary>
public class BillingServiceTests(ITestOutputHelper output)
{
    private sealed class Factory : IDbContextFactory<LimsDbContext>
    {
        public LimsDbContext CreateDbContext() => TestDatabase.CreateContext();
    }

    private sealed class Nobody : ICurrentUser
    {
        public string AccountName => "system";
    }

    [DatabaseFact]
    public async Task Batches_and_the_period_read_real_rows_and_billing_is_refused_without_the_role()
    {
        var factory = new Factory();
        var billing = new BillingService(factory, new CallerAccess(factory, new Nobody(), new LimsDatabaseMode(ReadOnly: true)));

        var started = DateTime.UtcNow;
        var batches = await billing.BatchesAsync();
        await using var db = TestDatabase.CreateContext();
        Assert.Equal(Math.Min(100, await db.BillingBatches.CountAsync()), batches.Count);
        Assert.All(batches, b => Assert.True(b.PeriodEnd >= b.PeriodStart));

        var (start, end) = await billing.DefaultPeriodAsync();
        Assert.Equal(DateOnly.FromDateTime(DateTime.Now), end);
        Assert.True(start <= end);

        var preview = await billing.PreviewAsync(start, end);
        Assert.NotEmpty(preview.Problems);
        Assert.Equal(0, preview.LineCount);
        Assert.False((await billing.ReleaseAsync(start, end, [], string.Empty)).Ok);
        if (batches.Count > 0) Assert.Null(await billing.FileAsync(batches[0].Id));

        output.WriteLine($"{batches.Count} batches listed ({batches.Count(b => b.IsMigrated)} from PHL.exe); period offered {start:yyyy-MM-dd} to {end:yyyy-MM-dd}; " +
                         $"{(DateTime.UtcNow - started).TotalMilliseconds:0} ms");
    }
}
