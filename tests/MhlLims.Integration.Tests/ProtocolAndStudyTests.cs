using MhlLims.Domain.Pathology;
using MhlLims.Infrastructure.Data;
using MhlLims.Infrastructure.Services;
using Microsoft.EntityFrameworkCore;

namespace MhlLims.Integration.Tests;

/// <summary>
/// Protocols and studies (Replace Zaphod, part 1) against real rows: the lists, a protocol of each kind, an animal's
/// organ list made from a study's two protocols, and studies with their groups. Read-only: changes are refused here.
/// </summary>
public class ProtocolAndStudyTests(ITestOutputHelper output)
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
    public async Task Protocols_and_studies_load_and_changes_are_refused_read_only()
    {
        var factory = new Factory();
        var caller = new CallerAccess(factory, new Nobody(), new LimsDatabaseMode(ReadOnly: true));
        var protocols = new ProtocolService(factory, caller);
        var studies = new StudyService(factory, caller, new ZaphodOptions(OwnsStudies: false));
        var started = DateTime.UtcNow;

        var list = await protocols.ListAsync(includeObsolete: true);
        foreach (var kind in new[] { ProtocolKind.Necropsy, ProtocolKind.Trim })
        {
            var first = list.FirstOrDefault(p => p.Kind == kind);
            if (first is null) continue;
            var sheet = await protocols.GetAsync(kind, first.Id);
            Assert.NotNull(sheet);
            Assert.Equal(first.Rows, kind == ProtocolKind.Necropsy ? sheet.Steps.Count : sheet.Blocks.Count);
            Assert.Equal(first.Studies, sheet.Studies.Count);
            Assert.False((await protocols.SaveAsync(kind, first.Id, new ProtocolEdit(sheet.Name, sheet.Description, sheet.Instructions, sheet.WeighAnimal, sheet.Perfusion,
                sheet.Collections, sheet.Steps, sheet.Blocks, false, sheet.RowVer))).Ok);
        }
        Assert.NotNull(await protocols.ChoicesAsync());

        // A study with both protocols: the organ list for a female animal, as a necropsy started now would get it.
        await using var db = TestDatabase.CreateContext();
        var linked = await db.Studies.AsNoTracking().Where(s => s.NecropsyProtocolId != null && s.TrimProtocolId != null).Select(s => s.Id).FirstOrDefaultAsync();
        var organs = 0;
        if (linked > 0)
        {
            var s = await db.Studies.AsNoTracking().FirstAsync(x => x.Id == linked);
            var nec = await db.NecropsyProtocols.AsNoTracking().Include(p => p.Organs).FirstAsync(p => p.Id == s.NecropsyProtocolId);
            var trim = await db.TrimProtocols.AsNoTracking().Include(p => p.Organs).FirstAsync(p => p.Id == s.TrimProtocolId);
            var sexes = await db.Organs.AsNoTracking().ToDictionaryAsync(o => o.Code, o => o.Sex, StringComparer.OrdinalIgnoreCase);
            var resolved = Protocols.Resolve(nec, trim, "F", o => sexes.GetValueOrDefault(o, "N"));
            Assert.DoesNotContain(resolved.Organs, o => sexes.GetValueOrDefault(o.Organ, "N") == "M");
            organs = resolved.Organs.Count;
        }

        var studyList = await studies.ListAsync(null, includeObsolete: true, max: 20);
        foreach (var row in studyList.Take(5))
        {
            var d = await studies.GetAsync(row.Id);
            Assert.NotNull(d);
            Assert.Equal(row.Groups, d.Groups.Count);
            Assert.Equal(row.Requests, d.Requests.Count);
            Assert.True(d.NecropsiesApproved <= d.Animals || d.Animals == 0);
        }
        Assert.False(await studies.CallerCanEditAsync());
        if (studyList.Count > 0)
            Assert.False((await studies.SaveAsync(studyList[0].Id, new StudyEdit("x", 0, null, null, null, null, null, false, null, null, []))).Ok);

        output.WriteLine($"{list.Count(p => p.Kind == ProtocolKind.Necropsy)} necropsy and {list.Count(p => p.Kind == ProtocolKind.Trim)} trim protocols; " +
                         $"{studyList.Count} studies listed; {organs} organs for a female on study {linked}; {(DateTime.UtcNow - started).TotalMilliseconds:0} ms");
    }
}
