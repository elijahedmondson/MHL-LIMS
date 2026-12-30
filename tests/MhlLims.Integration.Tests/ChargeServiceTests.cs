using MhlLims.Domain.Billing;
using MhlLims.Infrastructure.Data;
using MhlLims.Infrastructure.Services;
using Microsoft.EntityFrameworkCore;

namespace MhlLims.Integration.Tests;

/// <summary>
/// Charges and billing QC (part 1) against real rows: a request's charges, the Add a charge choices, and the billing QC
/// queue. Read-only: every change is refused without a signed-in LIMS user.
/// </summary>
public class ChargeServiceTests(ITestOutputHelper output)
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
    public async Task Charges_options_and_queue_read_real_rows_and_changes_are_refused()
    {
        var factory = new Factory();
        var charges = new ChargeService(factory, new CallerAccess(factory, new Nobody(), new LimsDatabaseMode(ReadOnly: true)));

        await using var db = TestDatabase.CreateContext();
        var requestId = await db.ChargeLines.OrderByDescending(c => c.Id).Select(c => (int?)c.RequestId).FirstOrDefaultAsync()
                        ?? await db.Requests.OrderByDescending(r => r.Id).Select(r => (int?)r.Id).FirstOrDefaultAsync();
        if (requestId is not int id)
        {
            output.WriteLine("No requests in this database.");
            return;
        }

        var started = DateTime.UtcNow;
        var view = await charges.RequestChargesAsync(id);
        Assert.NotNull(view);
        var lines = await db.ChargeLines.CountAsync(c => c.RequestId == id);
        Assert.Equal(lines, view.Lines.Count);
        var live = await db.ChargeLines.Where(c => c.RequestId == id && c.Status != ChargeLineStatus.Void).SumAsync(c => (decimal?)c.Amount) ?? 0m;
        Assert.Equal(live, view.Charged);
        Assert.Equal(view.Charged, view.Released + view.NotReleased);
        Assert.False(view.CanEnter);
        Assert.False(view.CanReview);

        var options = await charges.OptionsAsync(id);
        Assert.All(options.Sections, s => Assert.NotEmpty(s.Codes));
        var queue = await charges.QueueAsync();
        Assert.All(queue, q => Assert.True(q.Pending + q.Approved > 0));

        var refused = await charges.AddAsync(id, new ChargeInput("STAIN", "HP005003", 1, DateOnly.FromDateTime(DateTime.Today), null, null));
        Assert.False(refused.Ok);
        Assert.False((await charges.ApproveAllPendingAsync(id, [])).Ok);

        output.WriteLine($"Request {view.RequestNumber}: {view.Lines.Count} charge lines, {view.Charged:C} charged; {options.Sections.Count} sections offered " +
                         $"({options.PriceList ?? "no price list in effect"}); {queue.Count} requests in the QC queue; {(DateTime.UtcNow - started).TotalMilliseconds:0} ms");
    }
}
