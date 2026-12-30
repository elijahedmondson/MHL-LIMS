using MhlLims.Domain.Core;
using MhlLims.Domain.Printing;
using MhlLims.Infrastructure.Data;
using MhlLims.Infrastructure.Services;
using Microsoft.EntityFrameworkCore;

namespace MhlLims.Integration.Tests;

/// <summary>
/// The tracking form and labels (New request, part 3) built from real rows: the request with the most MHL numbers
/// among the latest, and a follow-on if there is one. Read-only.
/// </summary>
public class RequestPrintTests(ITestOutputHelper output)
{
    private sealed class Factory : IDbContextFactory<LimsDbContext>
    {
        public LimsDbContext CreateDbContext() => TestDatabase.CreateContext();
    }

    [DatabaseFact]
    public async Task Tracking_form_and_labels_build_from_real_requests()
    {
        var print = new RequestPrintService(new Factory());
        await using var db = TestDatabase.CreateContext();

        // A recent request with MHL numbers (the biggest of the latest 200), and a follow-on if the database has one.
        var recent = await db.Requests.OrderByDescending(r => r.ReceivedDate).ThenByDescending(r => r.Id).Take(200)
            .Select(r => new { r.Id, r.RequestNumber, Lines = r.Subjects.Count(s => s.Status != SubjectStatus.Cancelled) })
            .ToListAsync();
        var ids = recent.Where(r => r.Lines > 0).OrderByDescending(r => r.Lines).Take(1).Select(r => r.Id).ToList();
        var followOn = await db.Requests.Where(r => r.FollowOfRequestId != null && r.Subjects.Any())
            .OrderByDescending(r => r.Id).Select(r => (int?)r.Id).FirstOrDefaultAsync();
        if (followOn is int f && !ids.Contains(f)) ids.Add(f);
        if (ids.Count == 0)
        {
            output.WriteLine("No request with MHL numbers in this database; nothing to print.");
            Assert.Null(await print.TrackingFormAsync(int.MaxValue));
            return;
        }

        foreach (var id in ids)
        {
            var started = DateTime.UtcNow;
            var form = await print.TrackingFormAsync(id);
            var labels = await print.LabelsAsync(id);
            Assert.NotNull(form);
            Assert.NotNull(labels);
            var sheet = form.Sheet;
            var expectedLines = await db.Subjects.CountAsync(s => s.RequestId == id && s.Status != SubjectStatus.Cancelled);

            Assert.Equal(expectedLines, sheet.Count);
            Assert.Equal(expectedLines, sheet.Pages.Sum(p => p.Rows.Count));
            Assert.All(sheet.Pages, p => Assert.InRange(p.Rows.Count, 1, TrackingSheets.PerPage));
            Assert.All(sheet.Pages, p => Assert.Equal(sheet.Pages.Count, p.Of));
            // STAT pages first, then priority, then routine.
            var ranks = sheet.Pages.Select(p => p.Priority switch { "S" => 0, "P" => 1, "R" => 2, _ => 3 }).ToList();
            Assert.Equal(ranks.Order(), ranks);
            Assert.Contains(sheet.Columns, c => c.AreaCode == TrackingSheets.QcArea && c.InRequest);
            foreach (var row in sheet.Pages.SelectMany(p => p.Rows))
                foreach (var done in row.Done.Values)
                    Assert.False(string.IsNullOrWhiteSpace(done.By));

            Assert.Equal(sheet.Header.RequestNumber, labels.RequestNumber);
            Assert.Equal(expectedLines, labels.AnimalLabels.Count);
            Assert.Equal(expectedLines, labels.Chosen(new HashSet<int>()).Count);
            Assert.All(labels.AnimalLabels, l => Assert.False(string.IsNullOrWhiteSpace(l.Barcode)));
            Assert.False(string.IsNullOrEmpty(Code128.Svg(sheet.Header.RequestNumber)));

            var recorded = sheet.Pages.SelectMany(p => p.Rows).Sum(r => r.Done.Count);
            output.WriteLine($"{sheet.Header.RequestNumber}: {sheet.Count} MHL numbers on {sheet.Pages.Count} pages, {recorded} areas with recorded work, " +
                             $"contact {(sheet.Header.Contact is null ? "not set" : "set")}, {sheet.Columns.Count(c => c.InRequest)} open columns, " +
                             $"{(DateTime.UtcNow - started).TotalMilliseconds:0} ms");
        }
    }
}
