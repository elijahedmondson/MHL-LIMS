using System.Diagnostics;
using System.Globalization;
using System.Text;
using MhlLims.Infrastructure.Services;
using Microsoft.EntityFrameworkCore;

namespace MhlLims.Integration.Tests;

/// <summary>
/// Runs the lookup pages' queries (search, request page, animal page) against real rows: the newest and oldest
/// requests, follow-on families, NAS-funded requests, animals with necropsies and pathology cases, and follow-on
/// lines. EF translates LINQ to SQL only when a query runs, so this is where a query that cannot be translated, or
/// that the read-only guard would block, shows up. Against an empty build database there is nothing to run.
/// Writes lookup-timings.txt so slow pages show before the full-size load.
/// </summary>
public class LookupSmokeTests(ITestOutputHelper output)
{
    [DatabaseFact]
    public async Task Lookup_pages_load_for_real_requests_and_animals()
    {
        await using var db = TestDatabase.CreateContext();
        var lookup = new LookupService(db);
        var timings = new List<(string What, long Ms)>();

        async Task<T> Timed<T>(string what, Func<Task<T>> run)
        {
            var sw = Stopwatch.StartNew();
            var result = await run();
            timings.Add((what, sw.ElapsedMilliseconds));
            return result;
        }

        // ---- pick samples ----
        var requestIds = new HashSet<int>();
        requestIds.UnionWith(await db.Requests.OrderByDescending(r => r.Id).Select(r => r.Id).Take(15).ToListAsync());
        requestIds.UnionWith(await db.Requests.OrderBy(r => r.Id).Select(r => r.Id).Take(10).ToListAsync());
        requestIds.UnionWith(await db.Requests.Where(r => r.FollowOfRequestId != null)
            .OrderByDescending(r => r.Id).Select(r => r.FollowOfRequestId!.Value).Take(10).ToListAsync());
        requestIds.UnionWith(await db.Requests.Where(r => r.FollowOfRequestId != null)
            .OrderByDescending(r => r.Id).Select(r => r.Id).Take(5).ToListAsync());
        requestIds.UnionWith(await db.Requests.Where(r => r.NasRequestId != null)
            .OrderByDescending(r => r.Id).Select(r => r.Id).Take(5).ToListAsync());

        var withCase = await db.PathologyCases.OrderByDescending(c => c.Id).Select(c => c.SubjectId).Take(15).ToListAsync();
        var withNecropsy = await db.Necropsies.OrderByDescending(n => n.Id).Select(n => n.SubjectId).Take(10).ToListAsync();
        var followOnLines = await db.Subjects.Where(s => s.OriginSubjectId != null).OrderByDescending(s => s.Id).Select(s => s.Id).Take(10).ToListAsync();
        var subjectIds = new HashSet<int>(withCase.Concat(withNecropsy).Concat(followOnLines));

        if (requestIds.Count == 0)
        {
            output.WriteLine("No requests in this database (the build database has none): nothing to run.");
            return;
        }

        // ---- request pages, and searches for what each page shows ----
        var searches = 0;
        foreach (var id in requestIds.Order())
        {
            var detail = await Timed($"request page {id}", () => lookup.GetRequestDetailAsync(id));
            Assert.NotNull(detail);
            Assert.Equal(id, detail.RequestId);
            foreach (var s in detail.Subjects.Take(3)) subjectIds.Add(s.SubjectId);

            var byNumber = await Timed($"search {detail.RequestNumber}", () => lookup.SearchAsync(detail.RequestNumber));
            Assert.Contains(byNumber, h => h.RequestId == id);
            searches++;

            if (detail.Subjects.Count > 0 && detail.Subjects[0].PhlNumber.Trim().Length >= 2)
            {
                var phl = detail.Subjects[0].PhlNumber.Trim();
                var byPhl = await Timed($"search MHL# {phl}", () => lookup.SearchAsync(phl));
                Assert.Contains(byPhl, h => h.RequestId == id);
                searches++;
            }
            if (detail.NasNumber is { Length: >= 2 } nas)
            {
                Assert.NotEmpty(await Timed($"search NAS# {nas}", () => lookup.SearchAsync(nas)));
                searches++;
            }
            if (detail.ZapNumber is { Length: >= 2 } zap)
            {
                Assert.NotEmpty(await Timed($"search ZAP# {zap}", () => lookup.SearchAsync(zap)));
                searches++;
            }
        }

        // An investigator search (the slowest kind: a name prefix over all requests).
        var someName = await db.Requests.Where(r => r.Investigator != null)
            .OrderByDescending(r => r.Id).Select(r => r.Investigator!.LastName).FirstOrDefaultAsync();
        if (someName is { Length: >= 2 })
        {
            Assert.NotEmpty(await Timed($"search investigator {someName}", () => lookup.SearchAsync(someName)));
            searches++;
        }

        // ---- animal pages ----
        foreach (var id in subjectIds.Order())
        {
            var animal = await Timed($"animal page {id}", () => lookup.GetSubjectDetailAsync(id));
            Assert.NotNull(animal);
            Assert.Equal(id, animal.SubjectId);
            Assert.Contains(animal.Lines, l => l.SubjectId == id);
            if (withCase.Contains(id)) Assert.NotNull(animal.Pathology);
            if (withNecropsy.Contains(id)) Assert.NotNull(animal.Necropsy);
        }

        // ---- report ----
        var report = new StringBuilder();
        report.AppendLine(CultureInfo.InvariantCulture,
            $"{requestIds.Count} request pages, {subjectIds.Count} animal pages, {searches} searches.");
        if (timings.Count > 0)
        {
            var ordered = timings.Select(t => t.Ms).Order().ToList();
            report.AppendLine(CultureInfo.InvariantCulture,
                $"Milliseconds: median {ordered[ordered.Count / 2]}, 90th percentile {ordered[(int)(ordered.Count * 0.9)]}, slowest {ordered[^1]}.");
            report.AppendLine("Slowest 15:");
            foreach (var t in timings.OrderByDescending(t => t.Ms).Take(15))
                report.AppendLine(CultureInfo.InvariantCulture, $"  {t.Ms,6} ms  {t.What}");
        }
        output.WriteLine(report.ToString());
        if (TestDatabase.OutputFolder is { } folder)
            await File.WriteAllTextAsync(Path.Combine(folder, "lookup-timings.txt"), report.ToString());
    }
}
