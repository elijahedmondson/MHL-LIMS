using System.Globalization;
using MhlLims.Domain.Core;
using MhlLims.Domain.Pathology;
using MhlLims.Domain.Security;
using MhlLims.Infrastructure.Data;
using Microsoft.Data.SqlClient;
using Microsoft.EntityFrameworkCore;

namespace MhlLims.Infrastructure.Services;

/// <summary>A study as the Studies page lists it.</summary>
public sealed record StudyRow(int Id, string ZapNumber, string? Title, string Investigator, string? NecropsyProtocol, string? TrimProtocol,
    int Groups, int Requests, bool IsObsolete, bool FromZaphod);

public sealed record StudyGroupRow(int Id, string Code, string? Name, string? Sex, string? Genotype, string? Treatment, int Animals);

public sealed record StudyRequestRow(int Id, string Number, DateOnly Received, string Status, int Animals);

/// <summary>One study: its details, protocols, groups, requests and how far its animals have got. RowVer-free: studies keep their history (temporal table).</summary>
public sealed record StudyDetail(
    int Id, string ZapNumber, string? Title, int InvestigatorId, string Investigator, int? PathologistUserId, string? Pathologist,
    string? AcucProtocol, DateOnly? AcucStart, DateOnly? AcucEnd, string? Remarks, bool IsObsolete, bool FromZaphod,
    int? NecropsyProtocolId, string? NecropsyProtocol, int? TrimProtocolId, string? TrimProtocol,
    IReadOnlyList<StudyGroupRow> Groups, IReadOnlyList<StudyRequestRow> Requests, int Animals, int NecropsiesApproved, int CasesSignedOut);

public sealed record StudyGroupEdit(int? Id, string? Code, string? Name, string? Sex, string? Genotype, string? Treatment);

/// <summary>What the study page sends. Groups: every group, changed or new (a group with animals cannot be removed, so none is).</summary>
public sealed record StudyEdit(
    string? Title, int InvestigatorId, int? PathologistUserId, string? AcucProtocol, DateOnly? AcucStart, DateOnly? AcucEnd, string? Remarks,
    bool IsObsolete, int? NecropsyProtocolId, int? TrimProtocolId, IReadOnlyList<StudyGroupEdit> Groups);

public sealed record StudySaveResult(IReadOnlyList<string> Problems)
{
    public bool Ok => Problems.Count == 0;
    public static StudySaveResult Fail(params string[] problems) => new(problems);
}

public sealed record PathologistChoice(int Id, string Name);

/// <summary>
/// Studies: the list, one study, and changing a study, its groups and its protocols. While Zaphod owns studies
/// (Zaphod:OwnsStudies, until go-live) they are changed in Zaphod and read in (<see cref="ZaphodService"/>), so here they
/// can only be looked at; afterwards the studies permission changes them. A protocol newly chosen for a study must not be
/// obsolete. Every change is in the audit log, and lims.Study keeps its own history.
/// </summary>
public sealed class StudyService(IDbContextFactory<LimsDbContext> factory, CallerAccess caller, ZaphodOptions zaphod)
{
    public bool OwnedByZaphod => zaphod.OwnsStudies;

    public bool IsReadOnly => caller.IsReadOnly;

    public async Task<bool> CallerCanEditAsync(CancellationToken ct = default) =>
        !zaphod.OwnsStudies && !caller.IsReadOnly && await caller.AllowsAsync(Policies.ManageStudies, ct);

    /// <summary>Studies matching <paramref name="search"/> (a ZAP number, words of the title, or the investigator's last name), newest ZAP numbers first.</summary>
    public async Task<IReadOnlyList<StudyRow>> ListAsync(string? search, bool includeObsolete, int max = 200, CancellationToken ct = default)
    {
        await using var db = await factory.CreateDbContextAsync(ct);
        var q = db.Studies.AsNoTracking().AsQueryable();
        var term = (search ?? string.Empty).Trim();
        if (term.Length > 0)
            q = q.Where(s => s.ZapNumber.Contains(term) || (s.Title != null && s.Title.Contains(term))
                             || (s.Investigator != null && s.Investigator.LastName.StartsWith(term)));
        if (!includeObsolete) q = q.Where(s => !s.IsObsolete);
        var rows = await q
            .OrderByDescending(s => s.ZapNumber.Length).ThenByDescending(s => s.ZapNumber)
            .Take(Math.Clamp(max, 1, 1000))
            .Select(s => new
            {
                s.Id, s.ZapNumber, s.Title, Last = s.Investigator != null ? s.Investigator.LastName : null, First = s.Investigator != null ? s.Investigator.FirstName : null,
                Nec = db.NecropsyProtocols.Where(p => p.Id == s.NecropsyProtocolId).Select(p => p.Name).FirstOrDefault(),
                Trim = db.TrimProtocols.Where(p => p.Id == s.TrimProtocolId).Select(p => p.Name).FirstOrDefault(),
                Groups = s.Groups.Count, Requests = db.Requests.Count(r => r.StudyId == s.Id), s.IsObsolete, s.IsLegacy,
            })
            .ToListAsync(ct);
        return rows.Select(r => new StudyRow(r.Id, r.ZapNumber, r.Title, Person(r.Last, r.First), r.Nec, r.Trim, r.Groups, r.Requests, r.IsObsolete, r.IsLegacy)).ToList();
    }

    public async Task<StudyDetail?> GetAsync(int id, CancellationToken ct = default)
    {
        await using var db = await factory.CreateDbContextAsync(ct);
        var s = await db.Studies.AsNoTracking().Include(x => x.Investigator).Include(x => x.Groups).FirstOrDefaultAsync(x => x.Id == id, ct);
        if (s is null) return null;
        var pathologist = s.PathologistUserId is int pid
            ? await db.Users.AsNoTracking().Where(u => u.Id == pid).Select(u => u.DisplayName == "" ? u.Initials : u.DisplayName).FirstOrDefaultAsync(ct)
            : null;
        var nec = s.NecropsyProtocolId is int nid ? await db.NecropsyProtocols.AsNoTracking().Where(p => p.Id == nid).Select(p => p.Name).FirstOrDefaultAsync(ct) : null;
        var trim = s.TrimProtocolId is int tid ? await db.TrimProtocols.AsNoTracking().Where(p => p.Id == tid).Select(p => p.Name).FirstOrDefaultAsync(ct) : null;

        // The study's animals: those of its requests (a follow-on's lines repeat the first request's, so only first lines count).
        var subjects = db.Subjects.AsNoTracking().Where(x => x.OriginSubjectId == null && x.Status != SubjectStatus.Cancelled
                                                             && (x.StudyId == id || (x.StudyId == null && x.Request!.StudyId == id)));
        var byGroup = await subjects.Where(x => x.GroupId != null).GroupBy(x => x.GroupId!.Value).Select(g => new { g.Key, N = g.Count() }).ToDictionaryAsync(g => g.Key, g => g.N, ct);
        var animals = await subjects.CountAsync(ct);
        var necropsies = await db.Necropsies.AsNoTracking().CountAsync(n => n.Status == NecropsyStatus.Approved && subjects.Any(x => x.Id == n.SubjectId), ct);
        var signed = await db.PathologyCases.AsNoTracking().CountAsync(c => c.Status == PathologyCaseStatus.Signed && subjects.Any(x => x.Id == c.SubjectId), ct);
        var requests = await db.Requests.AsNoTracking().Where(r => r.StudyId == id).OrderByDescending(r => r.ReceivedDate).ThenBy(r => r.RequestNumber)
            .Select(r => new { r.Id, r.RequestNumber, r.ReceivedDate, r.Status, Animals = r.Subjects.Count(x => x.Status != SubjectStatus.Cancelled) })
            .ToListAsync(ct);

        return new StudyDetail(s.Id, s.ZapNumber, s.Title, s.InvestigatorId, s.Investigator?.DisplayName ?? "(not named)", s.PathologistUserId, pathologist,
            s.AcucProtocol, s.AcucStartDate, s.AcucEndDate, s.Remarks, s.IsObsolete, s.IsLegacy, s.NecropsyProtocolId, nec, s.TrimProtocolId, trim,
            s.Groups.OrderBy(g => g.GroupCode, StringComparer.OrdinalIgnoreCase)
                .Select(g => new StudyGroupRow(g.Id, g.GroupCode, g.Name, g.Sex, g.Genotype, g.Treatment, byGroup.GetValueOrDefault(g.Id))).ToList(),
            requests.Select(r => new StudyRequestRow(r.Id, r.RequestNumber, r.ReceivedDate, r.Status.ToString(), r.Animals)).ToList(),
            animals, necropsies, signed);
    }

    public async Task<IReadOnlyList<PathologistChoice>> PathologistsAsync(CancellationToken ct = default)
    {
        await using var db = await factory.CreateDbContextAsync(ct);
        return await db.Users.AsNoTracking().Where(u => u.IsPathologist && u.IsActive && !u.AdAccount.StartsWith("LEGACY\\"))
            .OrderBy(u => u.DisplayName)
            .Select(u => new PathologistChoice(u.Id, u.DisplayName == "" ? u.Initials : u.DisplayName))
            .ToListAsync(ct);
    }

    /// <summary>Changes a study (only once the LIMS owns studies). Groups are matched by id; new ones are added.</summary>
    public async Task<StudySaveResult> SaveAsync(int id, StudyEdit edit, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(edit);
        if (zaphod.OwnsStudies) return StudySaveResult.Fail("Zaphod still owns studies until go-live: change the study in Zaphod, then bring studies up to date (Zaphod page).");
        var who = caller.IsReadOnly ? null : await caller.CurrentAsync(ct);
        if (who is null || !Policies.Allows(Policies.ManageStudies, who.Roles))
            return StudySaveResult.Fail(caller.IsReadOnly ? "This copy of the LIMS is read-only." : "Changing studies needs the studies permission.");

        await using var db = await factory.CreateDbContextAsync(ct);
        var s = await db.Studies.Include(x => x.Groups).FirstOrDefaultAsync(x => x.Id == id, ct);
        if (s is null) return StudySaveResult.Fail("The study was not found.");
        var problems = new List<string>();
        var title = Clip(edit.Title, 400);
        if (title is null) problems.Add("The study needs a title.");
        if (!await db.Investigators.AnyAsync(i => i.Id == edit.InvestigatorId, ct)) problems.Add("Choose the study's investigator.");
        if (edit.PathologistUserId is int pid && !await db.Users.AnyAsync(u => u.Id == pid && u.IsPathologist, ct)) problems.Add("The pathologist chosen is not a pathologist in the LIMS.");
        if (edit.AcucStart is DateOnly a && edit.AcucEnd is DateOnly b && b < a) problems.Add("The ACUC protocol ends before it starts.");
        if (edit.NecropsyProtocolId != s.NecropsyProtocolId && edit.NecropsyProtocolId is int nid
            && !await db.NecropsyProtocols.AnyAsync(p => p.Id == nid && p.IsActive, ct)) problems.Add("That necropsy protocol is obsolete or not found.");
        if (edit.TrimProtocolId != s.TrimProtocolId && edit.TrimProtocolId is int tid
            && !await db.TrimProtocols.AnyAsync(p => p.Id == tid && p.IsActive, ct)) problems.Add("That trim protocol is obsolete or not found.");

        var groups = edit.Groups.Where(g => g.Id is not null || !string.IsNullOrWhiteSpace(g.Code) || !string.IsNullOrWhiteSpace(g.Name)).ToList();
        var codes = groups.Select(g => Clip(g.Code, 20)).ToList();
        if (codes.Any(c => c is null)) problems.Add("Every group needs a code.");
        var repeated = codes.OfType<string>().GroupBy(c => c, StringComparer.OrdinalIgnoreCase).Where(g => g.Count() > 1).Select(g => g.Key).ToList();
        if (repeated.Count > 0) problems.Add($"Group {string.Join(", ", repeated)} appears more than once.");
        if (groups.Any(g => g.Id is int gid && s.Groups.All(x => x.Id != gid))) problems.Add("A group was not found on this study; open the study again.");
        if (problems.Count > 0) return new StudySaveResult(problems);

        var changes = new List<string>();
        void Note(string field, object? before, object? after)
        {
            if (!Equals(before, after)) changes.Add(field);
        }
        Note("title", s.Title, title);
        Note("investigator", s.InvestigatorId, edit.InvestigatorId);
        Note("pathologist", s.PathologistUserId, edit.PathologistUserId);
        Note("ACUC protocol", (s.AcucProtocol, s.AcucStartDate, s.AcucEndDate), (Clip(edit.AcucProtocol, 50), edit.AcucStart, edit.AcucEnd));
        Note("remarks", s.Remarks, Clip(edit.Remarks, 4000));
        Note("obsolete", s.IsObsolete, edit.IsObsolete);
        Note("necropsy protocol", s.NecropsyProtocolId, edit.NecropsyProtocolId);
        Note("trim protocol", s.TrimProtocolId, edit.TrimProtocolId);
        s.Title = title;
        s.InvestigatorId = edit.InvestigatorId;
        s.PathologistUserId = edit.PathologistUserId;
        s.AcucProtocol = Clip(edit.AcucProtocol, 50);
        s.AcucStartDate = edit.AcucStart;
        s.AcucEndDate = edit.AcucEnd;
        s.Remarks = Clip(edit.Remarks, 4000);
        s.IsObsolete = edit.IsObsolete;
        s.NecropsyProtocolId = edit.NecropsyProtocolId;
        s.TrimProtocolId = edit.TrimProtocolId;
        foreach (var g in groups)
        {
            var target = g.Id is int gid ? s.Groups.First(x => x.Id == gid) : null;
            if (target is null)
            {
                target = new StudyGroup { StudyId = s.Id };
                s.Groups.Add(target);
                changes.Add($"group {Clip(g.Code, 20)} added");
            }
            else if (!string.Equals(target.GroupCode, Clip(g.Code, 20), StringComparison.Ordinal) || target.Name != Clip(g.Name, 200)
                     || target.Sex != Sex(g.Sex) || target.Genotype != Clip(g.Genotype, 200) || target.Treatment != Clip(g.Treatment, 400))
            {
                changes.Add($"group {target.GroupCode} changed");
            }
            target.GroupCode = Clip(g.Code, 20)!;
            target.Name = Clip(g.Name, 200);
            target.Sex = Sex(g.Sex);
            target.Genotype = Clip(g.Genotype, 200);
            target.Treatment = Clip(g.Treatment, 400);
        }
        if (changes.Count == 0) return new StudySaveResult([]);
        AuditLog.Add(db, who.Account, "lims.Study", s.Id.ToString(CultureInfo.InvariantCulture), "STUDY_EDITED", new { zap = s.ZapNumber, changes });
        try
        {
            await db.SaveChangesAsync(ct);
        }
        catch (DbUpdateException ex) when (SqlError(ex) is 2601 or 2627)
        {
            return StudySaveResult.Fail("Two groups of this study would have the same code. Nothing was saved.");
        }
        return new StudySaveResult([]);
    }

    private static string? Sex(string? value) => (value ?? string.Empty).Trim().ToUpperInvariant() switch
    {
        "M" or "MALE" => "M",
        "F" or "FEMALE" => "F",
        "U" or "UNKNOWN" => "U",
        _ => null,
    };

    private static string Person(string? last, string? first) =>
        string.IsNullOrWhiteSpace(first) ? last ?? "(not named)" : $"{last}, {first}";

    private static string? Clip(string? s, int max)
    {
        if (string.IsNullOrWhiteSpace(s)) return null;
        var t = s.Trim();
        return t.Length <= max ? t : t[..max].TrimEnd();
    }

    private static int? SqlError(Exception ex)
    {
        for (var e = ex; e is not null; e = e.InnerException)
            if (e is SqlException sql) return sql.Number;
        return null;
    }
}
