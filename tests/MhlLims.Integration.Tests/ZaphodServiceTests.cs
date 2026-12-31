using MhlLims.Domain.Core;
using MhlLims.Infrastructure.Data;
using MhlLims.Infrastructure.Services;
using Microsoft.EntityFrameworkCore;

namespace MhlLims.Integration.Tests;

/// <summary>
/// Working alongside Zaphod (Cutover part 1) against the database's real studies, groups and investigators, with a
/// made-up Zaphod (ZAPHOD and FASDATA are not read here): the check compares, the MHL number check runs its query, and
/// bringing studies up to date is refused on a read-only copy. Nothing is written.
/// </summary>
public class ZaphodServiceTests(ITestOutputHelper output)
{
    private sealed class Factory : IDbContextFactory<LimsDbContext>
    {
        public LimsDbContext CreateDbContext() => TestDatabase.CreateContext();
    }

    private sealed class Nobody : ICurrentUser
    {
        public string AccountName => "system";
    }

    /// <summary>One made-up study in a ZAP range Zaphod has not reached, and FASDATA knowing no MHL number.</summary>
    private sealed class MadeUpZaphod : IZaphodFeedReader
    {
        public bool IsConfigured => true;
        public string Describe() => "made-up rows";
        public Task<ZaphodFeedData> ReadAsync(CancellationToken ct = default) => Task.FromResult(new ZaphodFeedData(
            [new SsgInvestigatorRow(999901, "PHL", "Testperson", "Zed", null, null, null, null, null, "A", new DateTime(2026, 12, 1))],
            [new ZaphodStudyRow("ZAP99901", 999901, "Made-up study", null, false, new DateTime(2026, 12, 1))],
            [new ZaphodGroupRow("ZAP99901", "M01", "01", "M", "Vehicle", "WT", "Vehicle", null)]));
        public Task<IReadOnlySet<string>> InPhlNumbersAsync(IReadOnlyCollection<string> mhlNumbers, CancellationToken ct = default) =>
            Task.FromResult<IReadOnlySet<string>>(new HashSet<string>());
        public Task<ZaphodCopyStatus> CopyStatusAsync(CancellationToken ct = default) => Task.FromResult(new ZaphodCopyStatus(0, null));
    }

    [DatabaseFact]
    public async Task The_check_compares_with_real_studies_and_syncing_is_refused_read_only()
    {
        var factory = new Factory();
        var service = new ZaphodService(factory, new CallerAccess(factory, new Nobody(), new LimsDatabaseMode(ReadOnly: true)), new MadeUpZaphod(),
            new ZaphodOptions(), Microsoft.Extensions.Logging.Abstractions.NullLogger<ZaphodService>.Instance);
        var started = DateTime.UtcNow;
        var check = await service.CheckAsync();
        Assert.Empty(check.Problems);
        var plan = check.Plan!;
        Assert.Contains(plan.Studies, s => s.Record.ZapNumber == "ZAP99901" && s.Kind == ZaphodPlanKind.Add);
        Assert.Contains(plan.Groups, g => g.Record.ZapNumber == "ZAP99901" && g.Kind == ZaphodPlanKind.Add);
        Assert.False((await service.SyncAsync()).Ok);

        var numbers = await service.CheckNumbersAsync(3660);
        Assert.Empty(numbers.Problems);
        Assert.Equal(numbers.Checked, numbers.Missing.Count);   // the made-up FASDATA knows none
        Assert.Equal(new ZaphodCopyStatus(0, null), numbers.Copy);
        // Zaphod's copy of the MHL numbers (db/180): one row per MHL number line that is not cancelled.
        await using var db = TestDatabase.CreateContext();
        var inView = await db.Database.SqlQueryRaw<int>("SELECT COUNT(*) AS Value FROM zaphod.phl_phl_no").SingleAsync();
        var lines = await db.Subjects.CountAsync(s => s.Status != SubjectStatus.Cancelled);
        Assert.Equal(lines, inView);
        output.WriteLine($"Check in {(DateTime.UtcNow - started).TotalMilliseconds:0} ms: {plan.StudiesAdded} studies to add, {plan.InvestigatorsAdded} investigators; " +
                         $"{numbers.Checked} LIMS-made MHL numbers with a study in the last ten years; {inView} rows in zaphod.phl_phl_no.");
    }
}
