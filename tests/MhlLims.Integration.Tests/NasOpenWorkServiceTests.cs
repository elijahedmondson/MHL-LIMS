using MhlLims.Infrastructure.Data;
using MhlLims.Infrastructure.Services;
using Microsoft.EntityFrameworkCore;

namespace MhlLims.Integration.Tests;

/// <summary>
/// The NAS open-work import (Charges and billing, part 3) against real rows: the pilot's made-up export is checked
/// against the database's NAS requests (its CS9 numbers are a range NAS has not reached, so it should change nothing
/// real), the import log is read, and importing is refused on a read-only copy. Nothing is written.
/// </summary>
public class NasOpenWorkServiceTests(ITestOutputHelper output)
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
    public async Task The_sample_export_is_checked_against_real_NAS_requests_and_importing_is_refused_read_only()
    {
        var factory = new Factory();
        var service = new NasOpenWorkService(factory, new CallerAccess(factory, new Nobody(), new LimsDatabaseMode(ReadOnly: true)),
            Microsoft.Extensions.Logging.Abstractions.NullLogger<NasOpenWorkService>.Instance);
        var bytes = await File.ReadAllBytesAsync(Path.Combine(AppContext.BaseDirectory, "TestData", "NAS-open-work-sample.xlsx"));

        var started = DateTime.UtcNow;
        var check = await service.CheckAsync("NAS-open-work-sample.xlsx", bytes);
        Assert.Empty(check.Problems);
        Assert.NotNull(check.Plan);
        Assert.NotNull(check.Fingerprint);
        Assert.Equal(18, check.File!.Rows.Count);
        var plan = check.Plan;
        Assert.Equal(18, plan.Updates.Count + plan.Unchanged.Count + plan.NotInLims.Count);

        Assert.False(await service.CallerCanImportAsync());
        Assert.False((await service.ImportAsync("NAS-open-work-sample.xlsx", bytes, check.Fingerprint)).Ok);
        var imports = await service.ImportsAsync();
        await using var db = TestDatabase.CreateContext();
        Assert.Equal(Math.Min(10, await db.NasExportImports.CountAsync()), imports.Count);

        output.WriteLine($"Sample checked in {(DateTime.UtcNow - started).TotalMilliseconds:0} ms: {plan.Updates.Count} to change, {plan.Unchanged.Count} up to date, " +
                         $"{plan.NotInLims.Count} not in the LIMS, {plan.Missing.Count} missing, {plan.OpenNeverInExport} open never in an export; {imports.Count} earlier imports.");
    }
}
