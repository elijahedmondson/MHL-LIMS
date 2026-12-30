using MhlLims.Domain.Tracking;
using MhlLims.Infrastructure.Data;
using MhlLims.Infrastructure.Services;
using Microsoft.EntityFrameworkCore;

namespace MhlLims.Integration.Tests;

/// <summary>
/// Tracking (part 1) against real rows: the work areas offered, and scans of a real MHL number and request number looked
/// up. Read-only: nothing is moved here (MoveAsync refuses anyway without a signed-in LIMS user).
/// </summary>
public class TrackingServiceTests(ITestOutputHelper output)
{
    private sealed class Factory : IDbContextFactory<LimsDbContext>
    {
        public LimsDbContext CreateDbContext() => TestDatabase.CreateContext();
    }

    private sealed class Nobody : ICurrentUser
    {
        public string AccountName => "system";
    }

    private static TrackingService Service()
    {
        var factory = new Factory();
        return new TrackingService(factory, new CallerAccess(factory, new Nobody(), new LimsDatabaseMode(ReadOnly: true)));
    }

    [DatabaseFact]
    public async Task Areas_and_scans_look_up_real_rows()
    {
        var tracking = Service();
        var areas = await tracking.AreasAsync();
        Assert.Contains(areas, a => a.Code == TrackingRules.Entry);
        Assert.Contains(areas, a => a.Code == TrackingRules.Complete);
        Assert.All(areas, a => Assert.True(TrackingRules.IsLineArea(a.Code)));
        _ = await tracking.StaffAsync();

        await using var db = TestDatabase.CreateContext();
        // The newest MHL number in today's formats: 8 digits, on a 6-digit request (older history has other shapes).
        var some = await db.Subjects
            .Where(s => EF.Functions.Like(s.PhlNumber, "[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]")
                        && EF.Functions.Like(s.Request!.RequestNumber, "[0-9][0-9][0-9][0-9][0-9][0-9]"))
            .OrderByDescending(s => s.Id).Select(s => new { s.Id, s.PhlNumber, s.RequestId, s.Request!.RequestNumber }).FirstOrDefaultAsync();
        if (some is null)
        {
            output.WriteLine("No MHL numbers in this database; nothing to look up.");
            return;
        }

        var started = DateTime.UtcNow;
        var byMhl = await tracking.ResolveAsync(some.PhlNumber, "EMBED");
        Assert.Null(byMhl.Problem);
        Assert.NotNull(byMhl.Line);
        Assert.Equal(some.PhlNumber, byMhl.Line.PhlNumber);

        var byRequest = await tracking.ResolveAsync(some.RequestNumber, null);
        Assert.Equal(ScanKind.RequestNumber, byRequest.Kind);
        Assert.Contains(byRequest.RequestLines, l => l.SubjectId == some.Id);
        Assert.All(byRequest.RequestLines, l => Assert.Equal(some.RequestId, l.RequestId));

        var unknown = await tracking.ResolveAsync("99999998", "EMBED");
        Assert.Null(unknown.Line);
        Assert.NotNull(unknown.Problem);

        // Without a signed-in LIMS user (and read-only), a move is refused before anything is written.
        var refused = await tracking.MoveAsync([some.Id], "EMBED", 0, null);
        Assert.Equal(0, refused.Moved);
        Assert.NotEmpty(refused.Problems);
        var noSuchMove = await tracking.UndoMoveAsync(-1, 0);
        Assert.Equal(0, noSuchMove.Moved);
        Assert.NotEmpty(noSuchMove.Problems);

        output.WriteLine($"{areas.Count} work areas; {some.PhlNumber} is at {byMhl.Line.CurrentAreaName ?? "(not tracked)"} on {byMhl.Line.RequestNumber}; " +
                         $"request {some.RequestNumber} has {byRequest.RequestLines.Count} lines; {(DateTime.UtcNow - started).TotalMilliseconds:0} ms");
    }
}
