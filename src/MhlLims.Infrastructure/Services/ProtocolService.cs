using System.Data;
using System.Globalization;
using MhlLims.Domain.Pathology;
using MhlLims.Domain.Security;
using MhlLims.Infrastructure.Data;
using Microsoft.Data.SqlClient;
using Microsoft.EntityFrameworkCore;

namespace MhlLims.Infrastructure.Services;

/// <summary>A protocol as the Protocols page lists it.</summary>
public sealed record ProtocolRow(ProtocolKind Kind, int Id, string Name, string? Description, DateOnly? Date, bool IsApproved, bool IsObsolete,
    int Rows, int Studies, int Problems, bool FromZaphod);

public sealed record ProtocolStudy(int Id, string ZapNumber, string? Title);

public sealed record ProtocolHistoryLine(DateTime At, string Who, string What);

/// <summary>One protocol with everything the page and the printed sheet show. RowVer: what a save must still match.</summary>
public sealed record ProtocolSheet(
    ProtocolKind Kind, int Id, string Name, string? Description, DateOnly? Date, string? Instructions,
    bool IsApproved, string? ApprovedBy, DateOnly? ApprovedOn, bool IsObsolete, bool FromZaphod,
    bool WeighAnimal, Perfusion? Perfusion, ProtocolCollections Collections,
    IReadOnlyList<NecropsyStepInput> Steps, IReadOnlyList<TrimBlockInput> Blocks, IReadOnlyList<string> Problems,
    IReadOnlyList<ProtocolStudy> Studies, string RowVer, IReadOnlyList<ProtocolHistoryLine> History);

/// <summary>What the page sends to make or change a protocol. Steps for a necropsy protocol, blocks for a trim protocol.</summary>
public sealed record ProtocolEdit(
    string? Name, string? Description, string? Instructions, bool WeighAnimal, Perfusion? Perfusion, ProtocolCollections Collections,
    IReadOnlyList<NecropsyStepInput> Steps, IReadOnlyList<TrimBlockInput> Blocks, bool AddNewOrgans, string? RowVer);

public sealed record ProtocolSaveResult(int? Id, IReadOnlyList<string> Problems, IReadOnlyList<string> NewOrgans)
{
    public bool Ok => Problems.Count == 0;
    public static ProtocolSaveResult Fail(params string[] problems) => new(null, problems, []);
}

/// <summary>The choices the editor offers: organs (with their sex), fixatives and freezes (the usual ones and any already used).</summary>
public sealed record ProtocolChoices(IReadOnlyList<(string Organ, string Sex)> Organs, IReadOnlyList<string> Fixatives, IReadOnlyList<string> Freezes,
    IReadOnlyList<(int Id, string Name)> TrimProtocols);

/// <summary>
/// Necropsy and trim protocols (<see cref="Protocols"/>): the list, one protocol, making one (blank or as a copy),
/// changing it (which takes its approval away), approving it, and making it obsolete or restoring it. The protocols
/// permission makes and changes them; pathologists and the lab manager approve them. Every change is in the audit log.
/// A step or block may name an organ not yet in the organ list only when the editor asks for it to be added.
/// </summary>
public sealed class ProtocolService(IDbContextFactory<LimsDbContext> factory, CallerAccess caller)
{
    public bool IsReadOnly => caller.IsReadOnly;

    public async Task<bool> CallerCanEditAsync(CancellationToken ct = default) => !caller.IsReadOnly && await caller.AllowsAsync(Policies.ManageProtocols, ct);

    public async Task<bool> CallerCanApproveAsync(CancellationToken ct = default) => !caller.IsReadOnly && await caller.AllowsAsync(Policies.ApproveProtocols, ct);

    public async Task<IReadOnlyList<ProtocolRow>> ListAsync(bool includeObsolete, CancellationToken ct = default)
    {
        await using var db = await factory.CreateDbContextAsync(ct);
        var links = await db.Studies.AsNoTracking().Select(s => new { s.NecropsyProtocolId, s.TrimProtocolId }).ToListAsync(ct);
        var necUse = links.Where(l => l.NecropsyProtocolId is not null).GroupBy(l => l.NecropsyProtocolId!.Value).ToDictionary(g => g.Key, g => g.Count());
        var trimUse = links.Where(l => l.TrimProtocolId is not null).GroupBy(l => l.TrimProtocolId!.Value).ToDictionary(g => g.Key, g => g.Count());
        var necs = await db.NecropsyProtocols.AsNoTracking().Include(p => p.Organs).Where(p => includeObsolete || p.IsActive).ToListAsync(ct);
        var trims = await db.TrimProtocols.AsNoTracking().Include(p => p.Organs).Where(p => includeObsolete || p.IsActive).ToListAsync(ct);
        var rows = necs.Select(p => new ProtocolRow(ProtocolKind.Necropsy, p.Id, p.Name, p.Description, p.ProtocolDate, p.IsApproved, !p.IsActive, p.Organs.Count,
                necUse.GetValueOrDefault(p.Id), Protocols.NecropsyProblems(p.Name, Protocols.StepsOf(p), ProtocolCollections.Of(p)).Count, p.LegacyZaphodProtocolId is not null))
            .Concat(trims.Select(p => new ProtocolRow(ProtocolKind.Trim, p.Id, p.Name, p.Description, p.ProtocolDate, p.IsApproved, !p.IsActive, p.Organs.Count,
                trimUse.GetValueOrDefault(p.Id), Protocols.TrimProblems(p.Name, Protocols.BlocksOf(p)).Count, p.LegacyZaphodProtocolId is not null)));
        return rows.OrderBy(r => r.Kind).ThenBy(r => r.IsObsolete).ThenBy(r => r.Name, StringComparer.OrdinalIgnoreCase).ToList();
    }

    public async Task<ProtocolSheet?> GetAsync(ProtocolKind kind, int id, CancellationToken ct = default)
    {
        await using var db = await factory.CreateDbContextAsync(ct);
        return await SheetAsync(db, kind, id, ct);
    }

    /// <summary>The trim protocol to print with a necropsy protocol (<see cref="Protocols.SuggestedTrim"/>), or null.</summary>
    public async Task<int?> SuggestedTrimAsync(int necropsyId, CancellationToken ct = default)
    {
        await using var db = await factory.CreateDbContextAsync(ct);
        var nec = await db.NecropsyProtocols.AsNoTracking().FirstOrDefaultAsync(p => p.Id == necropsyId, ct);
        if (nec is null) return null;
        var trims = await db.TrimProtocols.AsNoTracking().ToListAsync(ct);
        var links = await db.Studies.AsNoTracking().Where(s => s.NecropsyProtocolId == necropsyId).Select(s => new { s.NecropsyProtocolId, s.TrimProtocolId }).ToListAsync(ct);
        return Protocols.SuggestedTrim(nec, trims, links.Select(l => (l.NecropsyProtocolId, l.TrimProtocolId)))?.Id;
    }

    public async Task<ProtocolChoices> ChoicesAsync(CancellationToken ct = default)
    {
        await using var db = await factory.CreateDbContextAsync(ct);
        var organs = await db.Organs.AsNoTracking().Where(o => o.IsActive).OrderBy(o => o.Code).Select(o => new { o.Code, o.Sex }).ToListAsync(ct);
        var fixatives = await db.Set<NecropsyProtocolOrgan>().AsNoTracking().Where(o => o.Fixative != null).Select(o => o.Fixative!).Distinct().ToListAsync(ct);
        var freezes = await db.Set<NecropsyProtocolOrgan>().AsNoTracking().Where(o => o.Freeze != null).Select(o => o.Freeze!).Distinct().ToListAsync(ct);
        var trims = await db.TrimProtocols.AsNoTracking().Where(t => t.IsActive).OrderBy(t => t.Name).Select(t => new { t.Id, t.Name }).ToListAsync(ct);
        static List<string> Merge(IEnumerable<string> usual, IEnumerable<string> used) =>
            usual.Concat(used.Where(u => !usual.Contains(u, StringComparer.OrdinalIgnoreCase)).Order(StringComparer.OrdinalIgnoreCase)).ToList();
        return new ProtocolChoices(organs.Select(o => (o.Code, o.Sex)).ToList(), Merge(Protocols.Fixatives, fixatives), Merge(Protocols.Freezes, freezes),
            trims.Select(t => (t.Id, t.Name)).ToList());
    }

    /// <summary>Makes a protocol: from the page's fields, or a copy of another (<paramref name="copyFromId"/>) under a new name. Not approved.</summary>
    public async Task<ProtocolSaveResult> CreateAsync(ProtocolKind kind, ProtocolEdit edit, int? copyFromId = null, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(edit);
        var who = await EditorAsync(ct);
        if (who is null) return ProtocolSaveResult.Fail(caller.IsReadOnly ? "This copy of the LIMS is read-only." : "Making protocols needs the protocols permission.");
        await using var db = await factory.CreateDbContextAsync(ct);
        if (copyFromId is int from)
        {
            var source = await SheetAsync(db, kind, from, ct);
            if (source is null) return ProtocolSaveResult.Fail("The protocol to copy was not found.");
            var name = string.IsNullOrWhiteSpace(edit.Name) ? $"{source.Name} (copy)" : edit.Name;
            edit = new ProtocolEdit(name, source.Description, source.Instructions, source.WeighAnimal, source.Perfusion, source.Collections, source.Steps, source.Blocks,
                AddNewOrgans: false, RowVer: null);
        }
        var cleaned = Clean(kind, edit);
        var problems = RowProblems(cleaned);
        if (string.IsNullOrWhiteSpace(cleaned.Name)) problems.Add("Give the protocol a name.");
        else if (await NameTakenAsync(db, kind, cleaned.Name!, null, ct)) problems.Add($"There is already a {Word(kind)} protocol called \"{cleaned.Name}\".");
        var (organMap, newOrgans, organProblems) = await OrgansAsync(db, cleaned, ct);
        problems.AddRange(organProblems);
        if (problems.Count > 0) return new ProtocolSaveResult(null, problems, newOrgans);

        try
        {
            return await CreateCoreAsync(db, kind, who, cleaned, newOrgans, organMap, copyFromId, ct);
        }
        catch (DbUpdateException ex) when (SqlError(ex) is 2601 or 2627)
        {
            return ProtocolSaveResult.Fail(Clash(ex, kind, cleaned.Name));
        }
    }

    private static async Task<ProtocolSaveResult> CreateCoreAsync(LimsDbContext db, ProtocolKind kind, LimsUser who, ProtocolEdit cleaned, List<string> newOrgans,
        Dictionary<string, string> organMap, int? copyFromId, CancellationToken ct)
    {
        await using var tx = await db.Database.BeginTransactionAsync(IsolationLevel.ReadCommitted, ct);
        AddOrgans(db, who, newOrgans);
        await db.SaveChangesAsync(ct);   // new organs first: the steps and blocks point at them
        var today = DateOnly.FromDateTime(DateTime.Now);
        int id;
        if (kind == ProtocolKind.Necropsy)
        {
            var p = new NecropsyProtocol { Name = cleaned.Name!, ProtocolDate = today, IsActive = true };
            SetHeader(p, cleaned);
            p.Organs = Steps(cleaned, organMap).ToList();
            db.NecropsyProtocols.Add(p);
            await db.SaveChangesAsync(ct);
            id = p.Id;
        }
        else
        {
            var p = new TrimProtocol { Name = cleaned.Name!, ProtocolDate = today, IsActive = true };
            SetHeader(p, cleaned);
            p.Organs = Blocks(cleaned, organMap).ToList();
            db.TrimProtocols.Add(p);
            await db.SaveChangesAsync(ct);
            id = p.Id;
        }
        AuditLog.Add(db, who.Account, Entity(kind), id.ToString(CultureInfo.InvariantCulture), "PROTOCOL_CREATED",
            new { name = cleaned.Name, copiedFrom = copyFromId, rows = kind == ProtocolKind.Necropsy ? cleaned.Steps.Count : cleaned.Blocks.Count, newOrgans });
        await db.SaveChangesAsync(ct);
        await tx.CommitAsync(ct);
        return new ProtocolSaveResult(id, [], newOrgans);
    }

    /// <summary>Changes a protocol; an approved one needs approving again. Refused for an obsolete one, or if someone else changed it since it was opened.</summary>
    public async Task<ProtocolSaveResult> SaveAsync(ProtocolKind kind, int id, ProtocolEdit edit, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(edit);
        var who = await EditorAsync(ct);
        if (who is null) return ProtocolSaveResult.Fail(caller.IsReadOnly ? "This copy of the LIMS is read-only." : "Changing protocols needs the protocols permission.");
        var cleaned = Clean(kind, edit);
        try
        {
            await using var db = await factory.CreateDbContextAsync(ct);
            var problems = RowProblems(cleaned);
            if (string.IsNullOrWhiteSpace(cleaned.Name)) problems.Add("Give the protocol a name.");
            else if (await NameTakenAsync(db, kind, cleaned.Name!, id, ct)) problems.Add($"There is already a {Word(kind)} protocol called \"{cleaned.Name}\".");
            var (organMap, newOrgans, organProblems) = await OrgansAsync(db, cleaned, ct);
            problems.AddRange(organProblems);
            if (problems.Count > 0) return new ProtocolSaveResult(id, problems, newOrgans);

            await using var tx = await db.Database.BeginTransactionAsync(IsolationLevel.ReadCommitted, ct);
            AddOrgans(db, who, newOrgans);   // saved with the header, before the steps or blocks that point at them
            bool wasApproved;
            if (kind == ProtocolKind.Necropsy)
            {
                var p = await db.NecropsyProtocols.FirstOrDefaultAsync(x => x.Id == id, ct);   // its steps are not loaded: they are replaced below
                if (p is null) return ProtocolSaveResult.Fail("The protocol was not found.");
                if (!p.IsActive) return ProtocolSaveResult.Fail("This protocol is obsolete. Restore it before changing it.");
                Expect(db, p, edit.RowVer);
                wasApproved = p.IsApproved;
                SetHeader(p, cleaned);
                Unapprove(p);
                db.Entry(p).Property(x => x.Name).IsModified = true;   // always an UPDATE, so the row version is checked and moves on
                await db.SaveChangesAsync(ct);
                await db.Set<NecropsyProtocolOrgan>().Where(o => o.ProtocolId == id).ExecuteDeleteAsync(ct);
                foreach (var o in Steps(cleaned, organMap)) { o.ProtocolId = id; db.Set<NecropsyProtocolOrgan>().Add(o); }
            }
            else
            {
                var p = await db.TrimProtocols.FirstOrDefaultAsync(x => x.Id == id, ct);
                if (p is null) return ProtocolSaveResult.Fail("The protocol was not found.");
                if (!p.IsActive) return ProtocolSaveResult.Fail("This protocol is obsolete. Restore it before changing it.");
                Expect(db, p, edit.RowVer);
                wasApproved = p.IsApproved;
                SetHeader(p, cleaned);
                Unapprove(p);
                db.Entry(p).Property(x => x.Name).IsModified = true;
                await db.SaveChangesAsync(ct);
                await db.Set<TrimProtocolOrgan>().Where(o => o.TrimProtocolId == id).ExecuteDeleteAsync(ct);
                foreach (var o in Blocks(cleaned, organMap)) { o.TrimProtocolId = id; db.Set<TrimProtocolOrgan>().Add(o); }
            }
            AuditLog.Add(db, who.Account, Entity(kind), id.ToString(CultureInfo.InvariantCulture), "PROTOCOL_EDITED", new
            {
                name = cleaned.Name, rows = kind == ProtocolKind.Necropsy ? cleaned.Steps.Count : cleaned.Blocks.Count, approvalRemoved = wasApproved, newOrgans,
            });
            await db.SaveChangesAsync(ct);
            await tx.CommitAsync(ct);
            return new ProtocolSaveResult(id, [], newOrgans);
        }
        catch (DbUpdateConcurrencyException)
        {
            return ProtocolSaveResult.Fail("Someone else changed this protocol since you opened it. Nothing was saved; open it again.");
        }
        catch (DbUpdateException ex) when (SqlError(ex) is 2601 or 2627)
        {
            return ProtocolSaveResult.Fail(Clash(ex, kind, cleaned.Name));
        }
    }

    /// <summary>A duplicate key: an organ someone else added at the same moment, or the protocol's name.</summary>
    private static string Clash(Exception ex, ProtocolKind kind, string? name) =>
        (ex.InnerException?.Message ?? ex.Message).Contains("PK_Organ", StringComparison.OrdinalIgnoreCase)
            ? "Someone added the same new organ at the same moment. Nothing was saved; save again."
            : $"There is already a {Word(kind)} protocol called \"{name}\".";

    /// <summary>Rows with something typed but no organ cannot be saved (an empty block number can: it is a draft until approved).</summary>
    private static List<string> RowProblems(ProtocolEdit e)
    {
        var problems = new List<string>();
        if (e.Steps.Any(s => string.IsNullOrWhiteSpace(s.Organ)) || e.Blocks.Any(b => string.IsNullOrWhiteSpace(b.Organ)))
            problems.Add("Every row needs an organ (or clear the row).");
        return problems;
    }

    /// <summary>Approves a protocol that has nothing stopping it (pathologists and the lab manager).</summary>
    public async Task<ProtocolSaveResult> ApproveAsync(ProtocolKind kind, int id, string? rowVer, CancellationToken ct = default)
    {
        var who = caller.IsReadOnly ? null : await caller.CurrentAsync(ct);
        if (who is null || !Policies.Allows(Policies.ApproveProtocols, who.Roles))
            return ProtocolSaveResult.Fail(caller.IsReadOnly ? "This copy of the LIMS is read-only." : "Approving protocols needs a pathologist or the lab manager.");
        try
        {
            await using var db = await factory.CreateDbContextAsync(ct);
            var sheet = await SheetAsync(db, kind, id, ct);
            if (sheet is null) return ProtocolSaveResult.Fail("The protocol was not found.");
            if (sheet.IsObsolete) return ProtocolSaveResult.Fail("An obsolete protocol cannot be approved.");
            if (sheet.Problems.Count > 0) return new ProtocolSaveResult(id, ["Before approving: " + string.Join(" ", sheet.Problems)], []);
            var by = string.IsNullOrWhiteSpace(who.DisplayName) ? who.Initials : who.DisplayName;
            var today = DateOnly.FromDateTime(DateTime.Now);
            if (kind == ProtocolKind.Necropsy)
            {
                var p = await db.NecropsyProtocols.FirstAsync(x => x.Id == id, ct);
                Expect(db, p, rowVer);
                (p.IsApproved, p.ApprovedBy, p.ApprovedOn) = (true, Clip(by, 100), today);
            }
            else
            {
                var p = await db.TrimProtocols.FirstAsync(x => x.Id == id, ct);
                Expect(db, p, rowVer);
                (p.IsApproved, p.ApprovedBy, p.ApprovedOn) = (true, Clip(by, 100), today);
            }
            AuditLog.Add(db, who.Account, Entity(kind), id.ToString(CultureInfo.InvariantCulture), "PROTOCOL_APPROVED", new { name = sheet.Name });
            await db.SaveChangesAsync(ct);
            return new ProtocolSaveResult(id, [], []);
        }
        catch (DbUpdateConcurrencyException)
        {
            return ProtocolSaveResult.Fail("Someone else changed this protocol since you opened it. Nothing was approved; open it again and check it.");
        }
    }

    /// <summary>Makes a protocol obsolete (kept for the studies and necropsies that used it, not offered for new ones), or restores it.</summary>
    public async Task<ProtocolSaveResult> SetObsoleteAsync(ProtocolKind kind, int id, bool obsolete, string? rowVer, CancellationToken ct = default)
    {
        var who = await EditorAsync(ct);
        if (who is null) return ProtocolSaveResult.Fail(caller.IsReadOnly ? "This copy of the LIMS is read-only." : "Changing protocols needs the protocols permission.");
        try
        {
            await using var db = await factory.CreateDbContextAsync(ct);
            string name;
            if (kind == ProtocolKind.Necropsy)
            {
                var p = await db.NecropsyProtocols.FirstOrDefaultAsync(x => x.Id == id, ct);
                if (p is null) return ProtocolSaveResult.Fail("The protocol was not found.");
                Expect(db, p, rowVer);
                p.IsActive = !obsolete;
                name = p.Name;
            }
            else
            {
                var p = await db.TrimProtocols.FirstOrDefaultAsync(x => x.Id == id, ct);
                if (p is null) return ProtocolSaveResult.Fail("The protocol was not found.");
                Expect(db, p, rowVer);
                p.IsActive = !obsolete;
                name = p.Name;
            }
            AuditLog.Add(db, who.Account, Entity(kind), id.ToString(CultureInfo.InvariantCulture), obsolete ? "PROTOCOL_OBSOLETE" : "PROTOCOL_RESTORED", new { name });
            await db.SaveChangesAsync(ct);
            return new ProtocolSaveResult(id, [], []);
        }
        catch (DbUpdateConcurrencyException)
        {
            return ProtocolSaveResult.Fail("Someone else changed this protocol since you opened it. Nothing was saved; open it again.");
        }
    }

    // ---------- helpers ----------

    private async Task<LimsUser?> EditorAsync(CancellationToken ct)
    {
        var who = caller.IsReadOnly ? null : await caller.CurrentAsync(ct);
        return who is not null && Policies.Allows(Policies.ManageProtocols, who.Roles) ? who : null;
    }

    private static async Task<ProtocolSheet?> SheetAsync(LimsDbContext db, ProtocolKind kind, int id, CancellationToken ct)
    {
        var entity = Entity(kind);
        var key = id.ToString(CultureInfo.InvariantCulture);
        var history = (await db.AuditEvents.AsNoTracking().Where(a => a.EntityType == entity && a.EntityId == key)
                .OrderByDescending(a => a.Id).Take(30).Select(a => new { a.OccurredAt, a.UserAccount, a.Action }).ToListAsync(ct))
            .Select(a => new ProtocolHistoryLine(a.OccurredAt, a.UserAccount, HistoryText(a.Action))).ToList();
        if (kind == ProtocolKind.Necropsy)
        {
            var p = await db.NecropsyProtocols.AsNoTracking().Include(x => x.Organs).FirstOrDefaultAsync(x => x.Id == id, ct);
            if (p is null) return null;
            var studies = await db.Studies.AsNoTracking().Where(s => s.NecropsyProtocolId == id).OrderBy(s => s.ZapNumber)
                .Select(s => new ProtocolStudy(s.Id, s.ZapNumber, s.Title)).ToListAsync(ct);
            var steps = Protocols.StepsOf(p);
            var collections = ProtocolCollections.Of(p);
            return new ProtocolSheet(kind, p.Id, p.Name, p.Description, p.ProtocolDate, p.Instructions, p.IsApproved, p.ApprovedBy, p.ApprovedOn, !p.IsActive,
                p.LegacyZaphodProtocolId is not null, p.WeighAnimal, p.Perfusion, collections, steps, [], Protocols.NecropsyProblems(p.Name, steps, collections),
                studies, Convert.ToBase64String(p.RowVer ?? []), history);
        }
        var t = await db.TrimProtocols.AsNoTracking().Include(x => x.Organs).FirstOrDefaultAsync(x => x.Id == id, ct);
        if (t is null) return null;
        var trimStudies = await db.Studies.AsNoTracking().Where(s => s.TrimProtocolId == id).OrderBy(s => s.ZapNumber)
            .Select(s => new ProtocolStudy(s.Id, s.ZapNumber, s.Title)).ToListAsync(ct);
        var blocks = Protocols.BlocksOf(t);
        return new ProtocolSheet(kind, t.Id, t.Name, t.Description, t.ProtocolDate, t.Instructions, t.IsApproved, t.ApprovedBy, t.ApprovedOn, !t.IsActive,
            t.LegacyZaphodProtocolId is not null, false, null, ProtocolCollections.None, [], blocks, Protocols.TrimProblems(t.Name, blocks),
            trimStudies, Convert.ToBase64String(t.RowVer ?? []), history);
    }

    private static ProtocolEdit Clean(ProtocolKind kind, ProtocolEdit e) => e with
    {
        Name = Clip(e.Name, Protocols.NameMax),
        Description = Clip(e.Description, Protocols.DescriptionMax),
        Instructions = Clip(e.Instructions, Protocols.InstructionsMax),
        Collections = ProtocolCollections.Clean(e.Collections ?? ProtocolCollections.None),
        Steps = kind == ProtocolKind.Necropsy ? Protocols.CleanSteps(e.Steps ?? []) : [],
        Blocks = kind == ProtocolKind.Trim ? Protocols.CleanBlocks(e.Blocks ?? []) : [],
    };

    /// <summary>
    /// Each organ named, matched to the organ list ignoring case (the list's spelling is kept). Organs not in the list
    /// are problems unless the editor asked to add them.
    /// </summary>
    private static async Task<(Dictionary<string, string> Map, List<string> NewOrgans, List<string> Problems)> OrgansAsync(LimsDbContext db, ProtocolEdit e, CancellationToken ct)
    {
        var named = e.Steps.Select(s => s.Organ).Concat(e.Blocks.Select(b => b.Organ)).Where(o => !string.IsNullOrWhiteSpace(o)).Select(o => o!.Trim())
            .Distinct(StringComparer.OrdinalIgnoreCase).ToList();
        var known = await db.Organs.AsNoTracking().Select(o => o.Code).ToListAsync(ct);
        var map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var k in known) map.TryAdd(k.Trim(), k);
        var newOrgans = named.Where(n => !map.ContainsKey(n)).ToList();
        var problems = new List<string>();
        if (newOrgans.Count > 0 && !e.AddNewOrgans)
            problems.Add($"Not in the organ list: {string.Join(", ", newOrgans)}. Choose organs from the list, or tick \"Add new organs to the organ list\" to add {(newOrgans.Count == 1 ? "it" : "them")}.");
        foreach (var n in newOrgans) map[n] = n;
        return (map, newOrgans, problems);
    }

    /// <summary>New organs are for both sexes (a block's sex stays on the block); the organ list can be corrected later.</summary>
    private static void AddOrgans(LimsDbContext db, LimsUser who, List<string> newOrgans)
    {
        foreach (var name in newOrgans)
        {
            db.Organs.Add(new Organ { Code = name, Sex = "N", IsActive = true });
            AuditLog.Add(db, who.Account, "ref.Organ", name, "ORGAN_ADDED", new { from = "protocol editor" });
        }
    }

    private static IEnumerable<NecropsyProtocolOrgan> Steps(ProtocolEdit e, Dictionary<string, string> organs) =>
        e.Steps.Select((s, i) => new NecropsyProtocolOrgan
        {
            Sequence = i + 1, OrganCode = organs[s.Organ!.Trim()], Fixative = s.Fixative, Freeze = s.Freeze, WeighOrgan = s.Weigh, MeasureOrgan = s.Measure,
            Description = s.Description,
        });

    private static IEnumerable<TrimProtocolOrgan> Blocks(ProtocolEdit e, Dictionary<string, string> organs) =>
        e.Blocks.Select((b, i) => new TrimProtocolOrgan
        {
            Sequence = i + 1, BlockNumber = b.Block ?? string.Empty, OrganCode = organs[b.Organ!.Trim()], Sex = Protocols.SexOf(b.Sex), Description = b.Description,
        });

    private static void SetHeader(NecropsyProtocol p, ProtocolEdit e)
    {
        p.Name = e.Name!;
        p.Description = e.Description;
        p.Instructions = e.Instructions;
        p.WeighAnimal = e.WeighAnimal;
        p.Perfusion = e.Perfusion;
        e.Collections.ApplyTo(p);
    }

    private static void SetHeader(TrimProtocol p, ProtocolEdit e)
    {
        p.Name = e.Name!;
        p.Description = e.Description;
        p.Instructions = e.Instructions;
    }

    private static void Unapprove(NecropsyProtocol p) => (p.IsApproved, p.ApprovedBy, p.ApprovedOn) = (false, null, null);

    private static void Unapprove(TrimProtocol p) => (p.IsApproved, p.ApprovedBy, p.ApprovedOn) = (false, null, null);

    /// <summary>The save must still match the row as it was when the page opened it.</summary>
    private static void Expect(LimsDbContext db, NecropsyProtocol p, string? rowVer)
    {
        if (RowVer(rowVer) is { } v) db.Entry(p).Property(x => x.RowVer).OriginalValue = v;
    }

    private static void Expect(LimsDbContext db, TrimProtocol p, string? rowVer)
    {
        if (RowVer(rowVer) is { } v) db.Entry(p).Property(x => x.RowVer).OriginalValue = v;
    }

    private static byte[]? RowVer(string? text)
    {
        if (string.IsNullOrWhiteSpace(text)) return null;
        try
        {
            return Convert.FromBase64String(text);
        }
        catch (FormatException)
        {
            return null;
        }
    }

    private static async Task<bool> NameTakenAsync(LimsDbContext db, ProtocolKind kind, string name, int? exceptId, CancellationToken ct)
    {
        var n = name.Trim();
        return kind == ProtocolKind.Necropsy
            ? await db.NecropsyProtocols.AnyAsync(p => p.Name == n && p.Id != (exceptId ?? 0), ct)
            : await db.TrimProtocols.AnyAsync(p => p.Name == n && p.Id != (exceptId ?? 0), ct);
    }

    private static string Entity(ProtocolKind kind) => kind == ProtocolKind.Necropsy ? "path.NecropsyProtocol" : "path.TrimProtocol";

    private static string Word(ProtocolKind kind) => kind == ProtocolKind.Necropsy ? "necropsy" : "trim";

    private static string HistoryText(string action) => action switch
    {
        "PROTOCOL_CREATED" => "Made",
        "PROTOCOL_EDITED" => "Changed",
        "PROTOCOL_APPROVED" => "Approved",
        "PROTOCOL_OBSOLETE" => "Made obsolete",
        "PROTOCOL_RESTORED" => "Restored",
        _ => action,
    };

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
