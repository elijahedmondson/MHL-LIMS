using System.Diagnostics;
using MhlLims.Domain.Core;
using MhlLims.Infrastructure.Data;
using MhlLims.Infrastructure.Services;
using Microsoft.EntityFrameworkCore;

namespace MhlLims.Integration.Tests;

/// <summary>
/// The NAS pages' queries against real rows (the migration database holds about 1,700 NAS requests): the list with
/// every NAS request's budget, searches, and the detail page. Read-only, like every check here; the NAS feed itself
/// (FASDATA) is not read.
/// </summary>
public class NasPagesTests(ITestOutputHelper output)
{
    private sealed class Factory : IDbContextFactory<LimsDbContext>
    {
        public LimsDbContext CreateDbContext() => TestDatabase.CreateContext();
    }

    private sealed class Nobody : ICurrentUser
    {
        public string AccountName => "system";
    }

    private sealed class NoFeed : INasFeedReader
    {
        public bool IsConfigured => false;
        public string Describe() => "not set up";
        public Task<IReadOnlyList<NasFeedRow>> ReadAsync(CancellationToken ct = default) => throw new InvalidOperationException("No feed in tests.");
    }

    private static NasService NewService()
    {
        var factory = new Factory();
        return new NasService(factory, new CallerAccess(factory, new Nobody(), new LimsDatabaseMode(ReadOnly: true)), new NoFeed(),
            Microsoft.Extensions.Logging.Abstractions.NullLogger<NasService>.Instance);
    }

    [DatabaseFact]
    public async Task NAS_list_and_detail_load_with_budgets_that_add_up()
    {
        var nas = NewService();
        var sw = Stopwatch.StartNew();
        var all = await nas.ListAsync(null, openOnly: false, overOnly: false);
        var listMs = sw.ElapsedMilliseconds;
        if (all.Count == 0)
        {
            output.WriteLine("No NAS requests in this database: nothing to check.");
            return;
        }
        Assert.True(all.Count <= 200);
        foreach (var r in all)
        {
            Assert.True(r.Committed >= r.Charged, $"{r.DisplayId}: committed {r.Committed} < charged {r.Charged}");
            if (r.Authorized is decimal a) Assert.Equal(a - r.Committed, r.Remaining);
        }

        // Searches: a NAS number, a requester, and the filters.
        var first = all[0];
        Assert.Contains(await nas.ListAsync(first.DisplayId, false, false), r => r.Id == first.Id);
        var surname = first.Requester.Split(',')[0].Trim();
        if (surname.Length >= 2 && surname != "(not named)") Assert.NotEmpty(await nas.ListAsync(surname, false, false));
        var open = await nas.ListAsync(null, openOnly: true, overOnly: false);
        Assert.All(open, r => Assert.True(r.IsOpen));
        var over = await nas.ListAsync(null, openOnly: false, overOnly: true);
        Assert.All(over, r => Assert.True(r.IsOver));

        // Detail pages: their budget matches the list's.
        sw.Restart();
        var details = 0;
        foreach (var r in all.Where(r => r.Requests > 0).Take(10).Concat(all.Take(3)))
        {
            var d = await nas.GetAsync(r.Id);
            Assert.NotNull(d);
            Assert.Equal(r.Requests, d.Requests.Count);
            Assert.Equal(r.Charged, d.Budget.Charged);
            Assert.Equal(r.Remaining, d.Budget.Remaining);
            details++;
        }
        output.WriteLine($"NAS list: {all.Count} rows in {listMs} ms; {open.Count} open, {over.Count} over budget; {details} detail pages in {sw.ElapsedMilliseconds} ms.");
    }
}
