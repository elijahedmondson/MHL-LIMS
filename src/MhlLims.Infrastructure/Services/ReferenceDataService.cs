using System.Data;
using System.Linq.Expressions;
using MhlLims.Domain.Core;
using MhlLims.Domain.Security;
using MhlLims.Infrastructure.Data;
using Microsoft.EntityFrameworkCore;

namespace MhlLims.Infrastructure.Services;

/// <summary>One code on the Reference data page. Columns a list does not have are null.</summary>
public sealed record ReferenceRow(
    string Code, string Name, bool IsActive, int? SortOrder,
    string? LabCode, string? StartAreaCode, int? TurnaroundDays, bool? IsTerminal, bool? IsRestricted, string? DefaultAreaCode,
    int InUse);

public sealed record ReferenceListView(ReferenceListInfo Info, IReadOnlyList<ReferenceRow> Rows);

/// <summary>The outcome of a change: empty when it worked, otherwise what to fix.</summary>
public sealed record ChangeResult(IReadOnlyList<string> Problems)
{
    public bool Ok => Problems.Count == 0;
    public static ChangeResult Done { get; } = new([]);
    public static ChangeResult Fail(params string[] problems) => new(problems);
}

/// <summary>
/// The Reference data page: the code lists (request types, work areas, species, fixatives...). Everyone may look;
/// the lab manager may change names, order, turnaround and whether a code is active, and add species, fixatives,
/// specimen types and embedding media. Rules: <see cref="ReferenceRules"/>. Every change goes to the audit log.
/// <para>After go-live the LIMS is the source of these lists: db/100_seed_reference_data.sql must not be re-run on a
/// live database (its MERGE would put the seeded names back).</para>
/// </summary>
public sealed class ReferenceDataService(IDbContextFactory<LimsDbContext> factory, CallerAccess caller)
{
    public Task<bool> CallerCanChangeAsync(CancellationToken ct = default) => caller.AllowsAsync(Policies.ManageReferenceData, ct);

    public bool IsReadOnly => caller.IsReadOnly;

    public async Task<ReferenceListView> GetAsync(ReferenceList list, CancellationToken ct = default)
    {
        await using var db = await factory.CreateDbContextAsync(ct);
        var info = ReferenceRules.Info(list);
        List<ReferenceRow> rows;
        Dictionary<string, int> used;
        switch (list)
        {
            case ReferenceList.RequestTypes:
                rows = (await db.RequestTypes.AsNoTracking().ToListAsync(ct))
                    .Select(x => new ReferenceRow(x.Code, x.Name, x.IsActive, x.SortOrder, x.LabCode, x.StartAreaCode, x.TurnaroundDays, null, null, null, 0)).ToList();
                used = await CountByAsync(db.Requests, r => r.RequestTypeCode, ct);
                break;
            case ReferenceList.WorkAreas:
                rows = (await db.WorkAreas.AsNoTracking().ToListAsync(ct))
                    .Select(x => new ReferenceRow(x.Code, x.Name, x.IsActive, x.SortOrder, x.LabCode, null, null, x.IsTerminal, null, null, 0)).ToList();
                used = await CountByAsync(db.RequestAreas, a => a.AreaCode, ct);
                break;
            case ReferenceList.Species:
                rows = (await db.SpeciesCodes.AsNoTracking().ToListAsync(ct))
                    .Select(x => new ReferenceRow(x.Code, x.Name, x.IsActive, null, null, null, null, null, null, null, 0)).ToList();
                used = await CountByAsync(db.Requests, r => r.SpeciesCode, ct);
                break;
            case ReferenceList.Fixatives:
                rows = (await db.Fixatives.AsNoTracking().ToListAsync(ct))
                    .Select(x => new ReferenceRow(x.Code, x.Name, x.IsActive, null, null, null, null, null, null, null, 0)).ToList();
                used = await CountByAsync(db.Requests, r => r.FixativeCode, ct);
                break;
            case ReferenceList.SubjectTypes:
                rows = (await db.SubjectTypes.AsNoTracking().ToListAsync(ct))
                    .Select(x => new ReferenceRow(x.Code, x.Name, x.IsActive, null, null, null, null, null, x.IsRestrictedAccess, null, 0)).ToList();
                used = await CountByAsync(db.Subjects, s => s.SubjectTypeCode, ct);
                break;
            case ReferenceList.SpecimenTypes:
                rows = (await db.SpecimenTypes.AsNoTracking().ToListAsync(ct))
                    .Select(x => new ReferenceRow(x.Code, x.Name, x.IsActive, null, null, null, null, null, null, null, 0)).ToList();
                used = await CountByAsync(db.Specimens, s => s.SpecimenTypeCode, ct);
                break;
            case ReferenceList.EmbeddingMedia:
                rows = (await db.EmbeddingMedia.AsNoTracking().ToListAsync(ct))
                    .Select(x => new ReferenceRow(x.Code, x.Name, x.IsActive, null, null, null, null, null, null, null, 0)).ToList();
                used = await CountByAsync(db.Blocks, b => b.MediumCode, ct);
                break;
            case ReferenceList.BillingSections:
                rows = (await db.ServiceSections.AsNoTracking().ToListAsync(ct))
                    .Select(x => new ReferenceRow(x.Code, x.Name, true, x.SortOrder, null, null, null, null, null, x.DefaultAreaCode, 0)).ToList();
                used = await CountByAsync(db.ChargeLines, c => c.SectionCode, ct);
                break;
            case ReferenceList.Priorities:
                rows = (await db.Priorities.AsNoTracking().ToListAsync(ct))
                    .Select(x => new ReferenceRow(x.Code, x.Name, true, x.SortOrder, null, null, null, null, null, null, 0)).ToList();
                used = await CountByAsync(db.Subjects, s => s.PriorityCode, ct);
                break;
            case ReferenceList.Labs:
                rows = (await db.Labs.AsNoTracking().ToListAsync(ct))
                    .Select(x => new ReferenceRow(x.Code, x.Name, x.IsActive, x.SortOrder, null, null, null, null, null, null, 0)).ToList();
                used = await CountByAsync(db.Requests, r => r.LabCode, ct);
                break;
            default:
                throw new ArgumentOutOfRangeException(nameof(list), list, null);
        }

        var ordered = rows
            .Select(r => r with { InUse = used.TryGetValue(r.Code.Trim(), out var n) ? n : 0 })
            .OrderByDescending(r => r.IsActive)
            .ThenBy(r => r.SortOrder ?? 0)
            .ThenBy(r => r.Code, StringComparer.Ordinal)
            .ToList();
        return new ReferenceListView(info, ordered);
    }

    /// <summary>Active work areas, for the request type's start-area choice.</summary>
    public async Task<IReadOnlyList<(string Code, string Name)>> ActiveWorkAreasAsync(CancellationToken ct = default)
    {
        await using var db = await factory.CreateDbContextAsync(ct);
        var areas = await db.WorkAreas.AsNoTracking().Where(a => a.IsActive).OrderBy(a => a.SortOrder).ThenBy(a => a.Code).ToListAsync(ct);
        return areas.Select(a => (a.Code, a.Name)).ToList();
    }

    public async Task<ChangeResult> SaveAsync(ReferenceList list, string code, ReferenceEdit edit, CancellationToken ct = default)
    {
        if (!await CallerCanChangeAsync(ct)) return ChangeResult.Fail("Only the lab manager can change the code lists.");
        var info = ReferenceRules.Info(list);
        await using var db = await factory.CreateDbContextAsync(ct);
        // Serializable: the checks below (active start areas, what still starts in a work area) and the save happen as
        // one, so two changes at the same moment cannot leave an active request type starting in an inactive area.
        await using var tx = await db.Database.BeginTransactionAsync(IsolationLevel.Serializable, ct);
        var activeAreas = await db.WorkAreas.AsNoTracking().Where(a => a.IsActive).Select(a => a.Code).ToListAsync(ct);
        var problems = ReferenceRules.CheckEdit(info, edit, activeAreas);
        if (problems.Count > 0) return new ChangeResult(problems);

        var name = edit.Name!.Trim();
        object before;
        object after;
        switch (list)
        {
            case ReferenceList.RequestTypes:
            {
                var x = await db.RequestTypes.FirstOrDefaultAsync(t => t.Code == code, ct);
                if (x is null) return Missing(code);
                before = new { x.Name, x.IsActive, x.SortOrder, x.StartAreaCode, x.TurnaroundDays };
                x.Name = name;
                x.IsActive = edit.IsActive;
                x.SortOrder = edit.SortOrder ?? x.SortOrder;
                x.StartAreaCode = edit.StartAreaCode!.Trim().ToUpperInvariant();
                x.TurnaroundDays = edit.TurnaroundDays;
                after = new { x.Name, x.IsActive, x.SortOrder, x.StartAreaCode, x.TurnaroundDays };
                break;
            }
            case ReferenceList.WorkAreas:
            {
                var x = await db.WorkAreas.FirstOrDefaultAsync(a => a.Code == code, ct);
                if (x is null) return Missing(code);
                if (x.IsActive && !edit.IsActive)
                {
                    var types = (await db.RequestTypes.AsNoTracking().ToListAsync(ct)).Select(t => (t.Code, t.StartAreaCode, t.IsActive));
                    var sections = (await db.ServiceSections.AsNoTracking().ToListAsync(ct)).Select(s => (s.Code, s.DefaultAreaCode));
                    if (ReferenceRules.WorkAreaDeactivationProblem(x.Code, types, sections) is { } blocked) return ChangeResult.Fail(blocked);
                }
                before = new { x.Name, x.IsActive, x.SortOrder };
                x.Name = name;
                x.IsActive = edit.IsActive;
                x.SortOrder = edit.SortOrder ?? x.SortOrder;
                after = new { x.Name, x.IsActive, x.SortOrder };
                break;
            }
            case ReferenceList.Species:
            {
                var x = await db.SpeciesCodes.FirstOrDefaultAsync(s => s.Code == code, ct);
                if (x is null) return Missing(code);
                before = new { x.Name, x.IsActive };
                (x.Name, x.IsActive) = (name, edit.IsActive);
                after = new { x.Name, x.IsActive };
                break;
            }
            case ReferenceList.Fixatives:
            {
                var x = await db.Fixatives.FirstOrDefaultAsync(f => f.Code == code, ct);
                if (x is null) return Missing(code);
                before = new { x.Name, x.IsActive };
                (x.Name, x.IsActive) = (name, edit.IsActive);
                after = new { x.Name, x.IsActive };
                break;
            }
            case ReferenceList.SubjectTypes:
            {
                var x = await db.SubjectTypes.FirstOrDefaultAsync(s => s.Code == code, ct);
                if (x is null) return Missing(code);
                before = new { x.Name, x.IsActive };
                (x.Name, x.IsActive) = (name, edit.IsActive);
                after = new { x.Name, x.IsActive };
                break;
            }
            case ReferenceList.SpecimenTypes:
            {
                var x = await db.SpecimenTypes.FirstOrDefaultAsync(s => s.Code == code, ct);
                if (x is null) return Missing(code);
                before = new { x.Name, x.IsActive };
                (x.Name, x.IsActive) = (name, edit.IsActive);
                after = new { x.Name, x.IsActive };
                break;
            }
            case ReferenceList.EmbeddingMedia:
            {
                var x = await db.EmbeddingMedia.FirstOrDefaultAsync(m => m.Code == code, ct);
                if (x is null) return Missing(code);
                before = new { x.Name, x.IsActive };
                (x.Name, x.IsActive) = (name, edit.IsActive);
                after = new { x.Name, x.IsActive };
                break;
            }
            default:
                return ChangeResult.Fail($"{info.Title} are fixed and cannot be changed here.");
        }

        AuditLog.Add(db, caller.SignedInAccount(), TableOf(list), code, "REFERENCE_CHANGED", new { before, after });
        var saved = await SaveChangesAsync(db, ct);
        if (saved.Ok) await tx.CommitAsync(ct);
        return saved;
    }

    public async Task<ChangeResult> AddAsync(ReferenceList list, string? code, string? name, CancellationToken ct = default)
    {
        if (!await CallerCanChangeAsync(ct)) return ChangeResult.Fail("Only the lab manager can change the code lists.");
        var info = ReferenceRules.Info(list);
        await using var db = await factory.CreateDbContextAsync(ct);
        var existing = list switch
        {
            ReferenceList.Species => await db.SpeciesCodes.Select(x => x.Code).ToListAsync(ct),
            ReferenceList.Fixatives => await db.Fixatives.Select(x => x.Code).ToListAsync(ct),
            ReferenceList.SpecimenTypes => await db.SpecimenTypes.Select(x => x.Code).ToListAsync(ct),
            ReferenceList.EmbeddingMedia => await db.EmbeddingMedia.Select(x => x.Code).ToListAsync(ct),
            _ => new List<string>(),
        };
        var (newCode, problems) = ReferenceRules.CheckNewCode(info, code, existing);
        var all = problems.Concat(ReferenceRules.CheckEdit(info, new ReferenceEdit(name, true, null, null, null), [])).Distinct().ToList();
        if (newCode is null || all.Count > 0) return new ChangeResult(all);

        var cleanName = name!.Trim();
        switch (list)
        {
            case ReferenceList.Species: db.SpeciesCodes.Add(new Species { Code = newCode, Name = cleanName }); break;
            case ReferenceList.Fixatives: db.Fixatives.Add(new Fixative { Code = newCode, Name = cleanName }); break;
            case ReferenceList.SpecimenTypes: db.SpecimenTypes.Add(new SpecimenType { Code = newCode, Name = cleanName }); break;
            case ReferenceList.EmbeddingMedia: db.EmbeddingMedia.Add(new EmbeddingMedium { Code = newCode, Name = cleanName }); break;
            default: return ChangeResult.Fail($"New {info.Title.ToLowerInvariant()} are added by the LIMS team.");
        }
        AuditLog.Add(db, caller.SignedInAccount(), TableOf(list), newCode, "REFERENCE_ADDED", new { Name = cleanName });
        return await SaveChangesAsync(db, ct);
    }

    // ---------- helpers ----------

    private static ChangeResult Missing(string code) => ChangeResult.Fail($"{code} no longer exists. Reload the page.");

    /// <summary>The table a list is kept in, as the audit log names it.</summary>
    private static string TableOf(ReferenceList list) => list switch
    {
        ReferenceList.RequestTypes => "ref.RequestType",
        ReferenceList.WorkAreas => "ref.WorkArea",
        ReferenceList.Species => "ref.Species",
        ReferenceList.Fixatives => "ref.Fixative",
        ReferenceList.SubjectTypes => "ref.SubjectType",
        ReferenceList.SpecimenTypes => "ref.SpecimenType",
        ReferenceList.EmbeddingMedia => "ref.EmbeddingMedium",
        ReferenceList.BillingSections => "ref.ServiceSection",
        ReferenceList.Priorities => "ref.Priority",
        ReferenceList.Labs => "ref.Lab",
        _ => "ref." + list,
    };

    private static async Task<ChangeResult> SaveChangesAsync(LimsDbContext db, CancellationToken ct)
    {
        try
        {
            await db.SaveChangesAsync(ct);
            return ChangeResult.Done;
        }
        catch (DbUpdateException ex)
        {
            return ChangeResult.Fail("The database refused the change: " + (ex.InnerException?.Message ?? ex.Message));
        }
    }

    /// <summary>How many rows use each code (blank codes left out).</summary>
    private static async Task<Dictionary<string, int>> CountByAsync<T>(IQueryable<T> source, Expression<Func<T, string?>> key, CancellationToken ct)
        where T : class
    {
        var rows = await source.AsNoTracking().GroupBy(key).Select(g => new { g.Key, N = g.Count() }).ToListAsync(ct);
        return rows.Where(r => !string.IsNullOrWhiteSpace(r.Key))
            .GroupBy(r => r.Key!.Trim(), StringComparer.OrdinalIgnoreCase)
            .ToDictionary(g => g.Key, g => g.Sum(r => r.N), StringComparer.OrdinalIgnoreCase);
    }
}
