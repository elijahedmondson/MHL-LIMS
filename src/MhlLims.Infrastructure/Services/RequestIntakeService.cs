using System.Data;
using System.Globalization;
using MhlLims.Domain.Billing;
using MhlLims.Domain.Common;
using MhlLims.Domain.Core;
using MhlLims.Domain.Identifiers;
using MhlLims.Domain.Security;
using MhlLims.Domain.Tracking;
using MhlLims.Infrastructure.Data;
using Microsoft.EntityFrameworkCore;

namespace MhlLims.Infrastructure.Services;

public sealed record CodeOption(string Code, string Name);

public sealed record RequestTypeOption(string Code, string Name, string StartAreaCode, int? TurnaroundDays);

/// <param name="Staff">Active LIMS users a request can be assigned to: initials and name (the tracking form's "Contact").</param>
public sealed record IntakeOptions(IReadOnlyList<RequestTypeOption> RequestTypes, IReadOnlyList<CodeOption> Species, IReadOnlyList<CodeOption> Fixatives,
    IReadOnlyList<CodeOption> Staff);

public sealed record NasChoice(int Id, string DisplayId, string Requester, string? Supervisor, string? Project, string? Status, decimal? Authorized,
    decimal? Left, string? Description, bool WorkEnded);

public sealed record InvestigatorChoice(int Id, string Name, string? Email, string? Division, bool IsActive);

public sealed record StudyChoice(int Id, string ZapNumber, string? Title, string Investigator);

public sealed record PricedLine(string SectionCode, string ChargeCode, string Description, decimal Units, decimal? UnitPrice, decimal? Amount, string? Problem);

/// <summary>What the page shows before Create: problems that stop it, warnings, and what it would make.</summary>
public sealed record IntakePreview(
    IReadOnlyList<string> Problems, IReadOnlyList<string> Warnings, string NextNumber, bool NumberTyped, int Count, DateOnly? DueDate,
    IReadOnlyList<PricedLine> Estimate, decimal EstimateTotal, decimal? NasLeftAfter, StudyChoice? Study);

/// <summary>One animal of a first request that a follow-on can be made for.</summary>
public sealed record FollowOnLine(int SubjectId, string PhlNumber, string? AnimalNumber, string? Sex, string? GroupCode, string Requests);

/// <summary>What the New request page needs to make a follow-on request of a first request.</summary>
public sealed record FollowOnPlan(int RootId, string RootNumber, string? NextNumber, string RootStatus, int? NasRequestId, string? NasDisplayId,
    int InvestigatorId, string Investigator, string? SpeciesCode, string? FixativeCode, string? ZapNumber, IReadOnlyList<FollowOnLine> Lines);

public sealed record IntakeResult(int? RequestId, string? RequestNumber, IReadOnlyList<string> PhlNumbers, IReadOnlyList<string> Problems, IReadOnlyList<string> Warnings)
{
    public bool Ok => Problems.Count == 0;
    public static IntakeResult Fail(IReadOnlyList<string> problems) => new(null, null, [], problems, []);
}

/// <summary>
/// The New request page (PHL.exe's request entry): look up the NAS request, investigator and study, preview the
/// request, and create it with its request number, MHL numbers, work areas, starting estimate and the first tracking
/// step (each MHL number into ENTRY, accessioned). Everything is saved in one transaction, the numbers included, so a
/// failed save gives the numbers back. Rules: <see cref="NewRequestRules"/>, <see cref="RequestTypePlans"/>.
/// <para>While PHL.exe still issues numbers, the two systems would draw from the same contract-year ranges: before
/// running both, agree how to keep them apart (open question 107).</para>
/// </summary>
public sealed class RequestIntakeService(IDbContextFactory<LimsDbContext> factory, CallerAccess caller, ZaphodOptions? zaphod = null)
{
    private const string Lab = "HP";

    /// <summary>
    /// While Zaphod is used for necropsy and pathology it owns studies (Zaphod:OwnsStudies, on unless set off): New
    /// request then makes no new study or ZAP number, only uses studies read from Zaphod (<see cref="ZaphodService"/>).
    /// </summary>
    public bool StudiesFromZaphod => zaphod?.OwnsStudies ?? true;

    public Task<bool> CallerCanCreateAsync(CancellationToken ct = default) => caller.AllowsAsync(Policies.CreateRequests, ct);

    public bool IsReadOnly => caller.IsReadOnly;

    public async Task<IntakeOptions> OptionsAsync(CancellationToken ct = default)
    {
        await using var db = await factory.CreateDbContextAsync(ct);
        var types = await db.RequestTypes.AsNoTracking().Where(t => t.IsActive).OrderBy(t => t.SortOrder).ThenBy(t => t.Code)
            .Select(t => new RequestTypeOption(t.Code, t.Name, t.StartAreaCode, t.TurnaroundDays)).ToListAsync(ct);
        var species = await db.SpeciesCodes.AsNoTracking().Where(s => s.IsActive).OrderBy(s => s.Name)
            .Select(s => new CodeOption(s.Code, s.Name)).ToListAsync(ct);
        var fixatives = await db.Fixatives.AsNoTracking().Where(f => f.IsActive).OrderBy(f => f.Name)
            .Select(f => new CodeOption(f.Code, f.Name)).ToListAsync(ct);
        return new IntakeOptions(types, species, fixatives, await StaffAsync(db, ct));
    }

    /// <summary>Who a request can be assigned to: active LIMS users (not the placeholders made for migrated history).</summary>
    public async Task<IReadOnlyList<CodeOption>> StaffAsync(CancellationToken ct = default)
    {
        await using var db = await factory.CreateDbContextAsync(ct);
        return await StaffAsync(db, ct);
    }

    private static async Task<IReadOnlyList<CodeOption>> StaffAsync(LimsDbContext db, CancellationToken ct) =>
        await db.Users.AsNoTracking()
            .Where(u => u.IsActive && u.Initials != "" && !u.AdAccount.StartsWith("LEGACY\\"))
            .OrderBy(u => u.DisplayName).ThenBy(u => u.Initials)
            .Select(u => new CodeOption(u.Initials, u.DisplayName))
            .ToListAsync(ct);

    /// <summary>
    /// Assigns the request to a team member (their initials; blank for nobody), printed as "Contact" on the tracking
    /// form (open question 43). Needs the permission to make requests; recorded in the audit log.
    /// </summary>
    public async Task<IReadOnlyList<string>> AssignAsync(int requestId, string? initials, CancellationToken ct = default)
    {
        var who = caller.IsReadOnly ? null : await caller.CurrentAsync(ct);
        if (who is null || !Policies.Allows(Policies.CreateRequests, who.Roles))
            return [caller.IsReadOnly ? "This copy of the LIMS is read-only." : "You do not have permission to change requests."];
        await using var db = await factory.CreateDbContextAsync(ct);
        var request = await db.Requests.FirstOrDefaultAsync(r => r.Id == requestId, ct);
        if (request is null) return ["That request no longer exists."];
        var value = string.IsNullOrWhiteSpace(initials) ? null : initials.Trim();
        // Unchanged (a contact carried over from PHL.exe may not be a LIMS user): nothing to do.
        if (string.Equals(request.AssignedTo, value, StringComparison.Ordinal)) return [];
        if (value is not null)
        {
            var (staff, problem) = await StaffInitialsAsync(db, value, ct);
            if (problem is not null) return [problem];
            value = staff;
        }
        if (string.Equals(request.AssignedTo, value, StringComparison.Ordinal)) return [];
        AuditLog.Add(db, who.Account, "lims.Request", request.Id.ToString(CultureInfo.InvariantCulture), "REQUEST_ASSIGNED",
            new { number = request.RequestNumber, from = request.AssignedTo, to = value });
        request.AssignedTo = value;
        try
        {
            await db.SaveChangesAsync(ct);
        }
        catch (DbUpdateConcurrencyException)
        {
            return ["Someone else changed this request just now. Reload the page and try again."];
        }
        catch (DbUpdateException ex)
        {
            return ["The database refused the change: " + (ex.InnerException?.Message ?? ex.Message)];
        }
        return [];
    }

    /// <summary>
    /// A request is assigned to an active LIMS user, by their initials as the Users page has them (typed in any case).
    /// Returns those initials, or why not.
    /// </summary>
    private static async Task<(string? Initials, string? Problem)> StaffInitialsAsync(LimsDbContext db, string typed, CancellationToken ct)
    {
        if (typed.Length > 10) return (null, "Assigned to: initials are at most 10 characters.");
        // The database compares without regard to case, so "ef" finds EF; the user's own spelling is kept.
        var match = await db.Users.AsNoTracking()
            .Where(u => u.IsActive && u.Initials == typed && !u.AdAccount.StartsWith("LEGACY\\"))
            .Select(u => u.Initials).FirstOrDefaultAsync(ct);
        return match is null ? (null, $"Assigned to: {typed} are not the initials of an active LIMS user.") : (match, null);
    }

    /// <summary>NAS requests to choose from: a NAS number or requester's last name; open ones first, newest first.</summary>
    public async Task<IReadOnlyList<NasChoice>> FindNasAsync(string? term, CancellationToken ct = default)
    {
        var t = (term ?? string.Empty).Trim();
        if (t.Length < 2) return [];
        var upper = t.ToUpperInvariant();
        await using var db = await factory.CreateDbContextAsync(ct);
        var rows = await db.NasRequests.AsNoTracking()
            .Where(n => n.RequestDisplayId.StartsWith(upper) || (n.RequesterLastName != null && n.RequesterLastName.StartsWith(t))
                        || (n.SupervisorName != null && n.SupervisorName.StartsWith(t)))
            .OrderByDescending(n => n.DateSubmitted)
            .Take(30)
            .ToListAsync(ct);
        var left = await LeftAsync(db, rows.Select(n => n.Id).ToList(), ct);
        return rows
            .Select(n => new NasChoice(n.Id, n.RequestDisplayId, Person(n.RequesterLastName, n.RequesterFirstName), n.SupervisorName, n.CostpointProjectId,
                n.RequestStatus, n.AuthorizedAmount, left.GetValueOrDefault(n.Id), n.Description, n.DateWorkCompleted is not null || n.DateWorkCancelled is not null))
            .OrderBy(n => n.WorkEnded)
            .ToList();
    }

    public async Task<NasChoice?> GetNasAsync(int id, CancellationToken ct = default)
    {
        await using var db = await factory.CreateDbContextAsync(ct);
        var n = await db.NasRequests.AsNoTracking().FirstOrDefaultAsync(x => x.Id == id, ct);
        if (n is null) return null;
        var left = await LeftAsync(db, [id], ct);
        return new NasChoice(n.Id, n.RequestDisplayId, Person(n.RequesterLastName, n.RequesterFirstName), n.SupervisorName, n.CostpointProjectId,
            n.RequestStatus, n.AuthorizedAmount, left.GetValueOrDefault(id), n.Description, n.DateWorkCompleted is not null || n.DateWorkCancelled is not null);
    }

    public async Task<IReadOnlyList<InvestigatorChoice>> FindInvestigatorsAsync(string? lastName, CancellationToken ct = default)
    {
        var t = (lastName ?? string.Empty).Trim();
        if (t.Length < 2) return [];
        await using var db = await factory.CreateDbContextAsync(ct);
        return await db.Investigators.AsNoTracking()
            .Where(i => i.LastName.StartsWith(t))
            .OrderByDescending(i => i.LastName == t).ThenByDescending(i => i.IsActive).ThenBy(i => i.LastName).ThenBy(i => i.FirstName)
            .Take(30)
            .Select(i => new InvestigatorChoice(i.Id, i.FirstName == null || i.FirstName == "" ? i.LastName : i.LastName + ", " + i.FirstName, i.Email, i.Division, i.IsActive))
            .ToListAsync(ct);
    }

    /// <summary>
    /// The investigator a NAS request points to: its supervisor when the open-work spreadsheet gave one (open question
    /// 93), else its requester; matched by last name and, when both have one, first name. Null when none matches.
    /// </summary>
    public async Task<InvestigatorChoice?> SuggestInvestigatorAsync(int nasId, CancellationToken ct = default)
    {
        await using var db = await factory.CreateDbContextAsync(ct);
        var n = await db.NasRequests.AsNoTracking().FirstOrDefaultAsync(x => x.Id == nasId, ct);
        if (n is null) return null;
        var (last, first) = SupervisorOrRequester(n);
        if (string.IsNullOrWhiteSpace(last)) return null;
        var candidates = await db.Investigators.AsNoTracking().Where(i => i.LastName == last).ToListAsync(ct);
        var match = candidates
            .Where(i => string.IsNullOrWhiteSpace(first) || string.IsNullOrWhiteSpace(i.FirstName)
                        || string.Equals(FirstWord(i.FirstName), FirstWord(first), StringComparison.OrdinalIgnoreCase))
            .OrderByDescending(i => i.IsActive)
            .ThenByDescending(i => string.Equals(FirstWord(i.FirstName), FirstWord(first), StringComparison.OrdinalIgnoreCase))
            .ThenBy(i => i.Id)
            .FirstOrDefault();
        return match is null ? null : new InvestigatorChoice(match.Id, match.DisplayName, match.Email, match.Division, match.IsActive);
    }

    /// <summary>The name the page offers for a new investigator from a NAS request (supervisor, else requester).</summary>
    public async Task<(string? Last, string? First, string? Email)> NasPersonAsync(int nasId, CancellationToken ct = default)
    {
        await using var db = await factory.CreateDbContextAsync(ct);
        var n = await db.NasRequests.AsNoTracking().FirstOrDefaultAsync(x => x.Id == nasId, ct);
        if (n is null) return (null, null, null);
        var (last, first) = SupervisorOrRequester(n);
        var email = n.SupervisorName is null ? n.RequesterEmail : null;
        return (last, first, email);
    }

    /// <summary>Adds an investigator (needs the "make new requests" permission).</summary>
    public async Task<(InvestigatorChoice? Investigator, IReadOnlyList<string> Problems)> AddInvestigatorAsync(
        string? lastName, string? firstName, string? email, CancellationToken ct = default)
    {
        if (caller.IsReadOnly) return (null, ["This copy of the LIMS is read-only."]);
        if (!await CallerCanCreateAsync(ct)) return (null, ["You do not have permission to add investigators."]);
        var last = (lastName ?? string.Empty).Trim();
        var first = string.IsNullOrWhiteSpace(firstName) ? null : firstName.Trim();
        var mail = string.IsNullOrWhiteSpace(email) ? null : email.Trim();
        var problems = new List<string>();
        if (last.Length is 0 or > 100) problems.Add("Enter the investigator's last name (at most 100 characters).");
        if (first is { Length: > 100 }) problems.Add("The first name can be at most 100 characters.");
        if (mail is not null && (mail.Length > 256 || !mail.Contains('@', StringComparison.Ordinal))) problems.Add("The email address does not look right.");
        if (problems.Count > 0) return (null, problems);

        await using var db = await factory.CreateDbContextAsync(ct);
        var same = await db.Investigators.AsNoTracking()
            .Where(i => i.LastName == last && (first == null ? i.FirstName == null : i.FirstName == first)).AnyAsync(ct);
        if (same) return (null, [$"{(first is null ? last : $"{last}, {first}")} is already an investigator: search for them instead."]);
        var inv = new Investigator { LastName = last, FirstName = first, Email = mail, IsActive = true };
        db.Investigators.Add(inv);
        AuditLog.Add(db, caller.SignedInAccount(), "lims.Investigator", last, "INVESTIGATOR_ADDED", new { last, first, mail });
        await db.SaveChangesAsync(ct);
        return (new InvestigatorChoice(inv.Id, inv.DisplayName, inv.Email, inv.Division, true), []);
    }

    /// <summary>An existing study's groups, so the animal list reader can use the study's spelling of each code.</summary>
    public async Task<IReadOnlyList<KnownGroup>?> StudyGroupsAsync(string? zapNumber, CancellationToken ct = default)
    {
        var zap = (zapNumber ?? string.Empty).Trim().ToUpperInvariant();
        if (zap.Length == 0) return null;
        await using var db = await factory.CreateDbContextAsync(ct);
        var studyId = await db.Studies.AsNoTracking().Where(s => s.ZapNumber == zap).Select(s => (int?)s.Id).FirstOrDefaultAsync(ct);
        if (studyId is null) return null;
        return await db.StudyGroups.AsNoTracking().Where(g => g.StudyId == studyId).OrderBy(g => g.GroupCode)
            .Select(g => new KnownGroup(g.GroupCode, g.Sex)).ToListAsync(ct);
    }

    /// <summary>
    /// What a follow-on of a request needs: its first request (a follow-on's is its own first request), the next number
    /// (270123A, B ...), and every animal of the family that can go on it (each MHL number once, on its first line).
    /// </summary>
    public async Task<FollowOnPlan?> FollowOnPlanAsync(int requestId, CancellationToken ct = default)
    {
        await using var db = await factory.CreateDbContextAsync(ct);
        var start = await db.Requests.AsNoTracking().FirstOrDefaultAsync(r => r.Id == requestId, ct);
        if (start is null) return null;
        var rootId = start.FollowOfRequestId ?? start.Id;
        var root = await db.Requests.AsNoTracking().Include(r => r.Investigator).Include(r => r.NasRequest).Include(r => r.Study)
            .FirstOrDefaultAsync(r => r.Id == rootId, ct);
        if (root is null) return null;
        var family = await db.Requests.AsNoTracking().Where(r => r.Id == root.Id || r.FollowOfRequestId == root.Id)
            .Select(r => new { r.Id, r.RequestNumber }).ToListAsync(ct);
        var familyIds = family.Select(f => f.Id).ToList();
        var numberOf = family.ToDictionary(f => f.Id, f => f.RequestNumber);
        var lines = await db.Subjects.AsNoTracking().Where(x => familyIds.Contains(x.RequestId))
            .Select(x => new { x.Id, x.RequestId, x.OriginSubjectId, x.PhlNumber, x.AnimalNumber, x.Sex, x.GroupId })
            .ToListAsync(ct);
        var groupIds = lines.Where(l => l.GroupId is not null).Select(l => l.GroupId!.Value).Distinct().ToList();
        var groupCodes = groupIds.Count == 0 ? new Dictionary<int, string>()
            : await db.StudyGroups.AsNoTracking().Where(g => groupIds.Contains(g.Id)).ToDictionaryAsync(g => g.Id, g => g.GroupCode, ct);
        var originLines = lines.Where(l => l.OriginSubjectId is null)
            .Select(l =>
            {
                var onRequests = lines.Where(x => x.Id == l.Id || x.OriginSubjectId == l.Id).Select(x => numberOf[x.RequestId]).Distinct().Order(StringComparer.Ordinal);
                return new FollowOnLine(l.Id, l.PhlNumber, l.AnimalNumber, l.Sex,
                    l.GroupId is int gid && groupCodes.TryGetValue(gid, out var gc) ? gc : null, string.Join(", ", onRequests));
            })
            .OrderBy(l => l.PhlNumber, StringComparer.Ordinal)
            .ToList();
        return new FollowOnPlan(root.Id, root.RequestNumber, await NextFollowOnNumberAsync(db, root.RequestNumber, ct),
            root.Status.ToString(), root.NasRequestId, root.NasRequest?.RequestDisplayId, root.InvestigatorId,
            root.Investigator?.DisplayName ?? "(unknown)", root.SpeciesCode, root.FixativeCode, root.Study?.ZapNumber, originLines);
    }

    public async Task<IntakePreview> PreviewAsync(NewRequestInput input, CancellationToken ct = default)
    {
        await using var db = await factory.CreateDbContextAsync(ct);
        var c = await CheckAsync(db, input, StudiesFromZaphod, ct);
        string next;
        var typed = NewRequestRules.NormalizeTypedNumber(input.TypedRequestNumber);
        if (input.IsFollowOn) next = c.FollowOnNumber ?? "(no follow-on letter left)";
        else if (typed is not null) next = typed;
        else
        {
            var yy = RequestNumberGenerator.CounterPeriod(input.ReceivedDate);
            var floor = await RequestFloorAsync(db, yy, ct);
            var counter = await NumberCounters.PeekAsync(db, RequestNumberGenerator.SharedCounterName, yy, ct) ?? 1;
            var value = Math.Max(floor, counter);
            next = value <= 9999 ? RequestNumberGenerator.Format(Lab, input.ReceivedDate, value) : "(none left this year)";
        }
        var study = c.Study;
        if (input.NewStudy is { } ns && !input.IsFollowOn)
            study = new StudyChoice(0, NewRequestRules.NormalizeZap(ns.ZapNumber) ?? await NextZapAsync(db, ct), ns.Title?.Trim(), "(new study)");
        return new IntakePreview(c.Problems, c.Warnings, next, typed is not null && !input.IsFollowOn, input.Count, c.Due, c.Estimate, c.EstimateTotal, c.NasLeftAfter, study);
    }

    /// <summary>Creates the request. Every check runs again here; nothing is saved if one fails.</summary>
    public async Task<IntakeResult> CreateAsync(NewRequestInput input, CancellationToken ct = default)
    {
        var creator = caller.IsReadOnly ? null : await caller.CurrentAsync(ct);
        if (creator is null || !Policies.Allows(Policies.CreateRequests, creator.Roles))
            return IntakeResult.Fail([caller.IsReadOnly ? "This copy of the LIMS is read-only." : "You do not have permission to make requests."]);

        await using var db = await factory.CreateDbContextAsync(ct);
        await using var tx = await db.Database.BeginTransactionAsync(IsolationLevel.ReadCommitted, ct);
        var c = await CheckAsync(db, input, StudiesFromZaphod, ct);
        if (c.Problems.Count > 0) return IntakeResult.Fail(c.Problems);
        // Human material (human donors, PDX, organoids) is restricted: whoever makes the request must be able to see it.
        var speciesCode = c.Root?.SpeciesCode ?? input.SpeciesCode;
        if (NewRequestRules.SubjectTypeFor(speciesCode).Restricted && !Policies.Allows(Policies.SeeHumanTissue, creator.Roles))
            return IntakeResult.Fail([$"{speciesCode} is human material, which only people with the human tissue role may enter."]);

        var received = input.ReceivedDate;
        var yy = ContractYear.TwoDigits(received);

        // ---- the request number: typed (a PHL.exe number carried over) or the next free one ----
        var typed = NewRequestRules.NormalizeTypedNumber(input.TypedRequestNumber);
        string number;
        if (input.IsFollowOn) number = c.FollowOnNumber!;
        else if (typed is not null) number = typed;
        else
        {
            await NumberCounters.RaiseToAsync(db, RequestNumberGenerator.SharedCounterName, yy, Math.Min(await RequestFloorAsync(db, yy, ct), 9999), ct);
            string? candidate = null;
            for (var attempt = 0; attempt < 200 && candidate is null; attempt++)
            {
                var value = await NumberCounters.AllocateAsync(db, RequestNumberGenerator.SharedCounterName, yy, 1, ct);
                if (value > 9999) return IntakeResult.Fail(["No request numbers are left in this contract year (the counter passed 9999)."]);
                var n = RequestNumberGenerator.Format(Lab, received, value);
                if (await RequestNumberProblemAsync(db, n, ct) is null) candidate = n;
            }
            if (candidate is null) return IntakeResult.Fail(["Could not find a free request number; ask the LIMS team."]);
            number = candidate;
        }

        // ---- MHL numbers: a block of consecutive numbers none of which is in use (a follow-on keeps its first request's) ----
        IReadOnlyList<string> phls;
        if (input.IsFollowOn) phls = c.Origins.Select(o => o.PhlNumber).ToList();
        else
        {
            var phlFloor = PhlFloorFrom(await HighestPhlAsync(db, yy, ct), yy);
            await NumberCounters.RaiseToAsync(db, PhlNumberGenerator.CounterName, yy, phlFloor, ct);
            IReadOnlyList<string>? block = null;
            for (var attempt = 0; attempt < 5 && block is null; attempt++)
            {
                var first = await NumberCounters.AllocateAsync(db, PhlNumberGenerator.CounterName, yy, input.Count, ct);
                var values = PhlNumberGenerator.Format(first, input.Count, PhlNumberFormat.YearPrefixed, received).Select(p => p.Value).ToList();
                if (!await db.Subjects.AnyAsync(s => values.Contains(s.PhlNumber), ct)) block = values;
            }
            if (block is null) return IntakeResult.Fail(["Could not find a free block of MHL numbers; ask the LIMS team."]);
            phls = block;
        }

        // ---- the study: existing, new (made here), or the first request's for a follow-on; and its groups ----
        var studyId = c.Root?.StudyId ?? c.Study?.Id;
        string? newZap = null;
        var groupsByCode = new Dictionary<string, StudyGroup>(StringComparer.OrdinalIgnoreCase);
        try
        {
        if (!input.IsFollowOn && input.NewStudy is { } ns)
        {
            newZap = NewRequestRules.NormalizeZap(ns.ZapNumber) ?? await NextZapAsync(db, ct);
            if (await db.Studies.AnyAsync(x => x.ZapNumber == newZap, ct)) return IntakeResult.Fail([$"{newZap} already exists."]);
            var newStudy = new Study
            {
                ZapNumber = newZap, Title = ns.Title!.Trim(), InvestigatorId = input.InvestigatorId!.Value,
                AcucProtocol = string.IsNullOrWhiteSpace(ns.AcucProtocol) ? null : ns.AcucProtocol.Trim(), IsLegacy = false,
            };
            db.Studies.Add(newStudy);
            await db.SaveChangesAsync(ct);
            studyId = newStudy.Id;
        }
        if (!input.IsFollowOn && studyId is int sid && input.Animals.Any(a => !string.IsNullOrWhiteSpace(a.GroupCode)))
        {
            foreach (var existing in await db.StudyGroups.Where(x => x.StudyId == sid).ToListAsync(ct)) groupsByCode.TryAdd(existing.GroupCode, existing);
            foreach (var code in input.Animals.Select(a => a.GroupCode?.Trim()).Where(x => !string.IsNullOrEmpty(x)).Select(x => x!).Distinct(StringComparer.OrdinalIgnoreCase))
            {
                if (groupsByCode.ContainsKey(code)) continue;
                var treatment = input.Animals.FirstOrDefault(a => string.Equals(a.GroupCode?.Trim(), code, StringComparison.OrdinalIgnoreCase) && !string.IsNullOrWhiteSpace(a.Treatment))?.Treatment?.Trim();
                var g = new StudyGroup { StudyId = sid, GroupCode = code, Treatment = treatment is { Length: > 400 } ? treatment[..400] : treatment };
                db.StudyGroups.Add(g);
                groupsByCode[code] = g;
            }
            await db.SaveChangesAsync(ct);   // group ids
        }
        }
        catch (DbUpdateException ex)
        {
            return IntakeResult.Fail(["The database refused the new study or its groups: " + (ex.InnerException?.Message ?? ex.Message)]);
        }

        // ---- the request ----
        var plan = RequestTypePlans.For(c.Type!.Code);
        var projectId = await ProjectIdAsync(db, c.Nas?.CostpointProjectId, ct);
        var request = new Request
        {
            RequestNumber = number,
            LabCode = Lab,
            RequestTypeCode = c.Type.Code,
            InvestigatorId = input.InvestigatorId!.Value,
            ProjectId = projectId,
            NasRequestId = input.NoCharge ? null : input.NasRequestId,
            StudyId = studyId,
            FollowOfRequestId = c.Root?.Id,
            AnimalListFile = input.IsFollowOn || string.IsNullOrWhiteSpace(input.AnimalListFile) ? null : Clip(input.AnimalListFile, 200),
            Status = RequestStatus.Open,
            ChargeType = input.NoCharge ? RequestChargeType.NoCharge : RequestChargeType.Charge,
            DefaultPriorityCode = input.PriorityCode!,
            ReceivedDate = received,
            DueDate = c.Due,
            Description = string.IsNullOrWhiteSpace(input.Description) ? null : input.Description.Trim(),
            SpeciesCode = c.Root is not null ? c.Root.SpeciesCode : input.SpeciesCode!.Trim().ToUpperInvariant(),
            FixativeCode = c.Root is not null ? c.Root.FixativeCode : input.FixativeCode!.Trim().ToUpperInvariant(),
            TissueDisposition = string.IsNullOrWhiteSpace(input.TissueDisposition) ? null : input.TissueDisposition.Trim().ToUpperInvariant(),
            AssignedTo = c.AssignedTo,
            IsLegacy = false,
        };
        foreach (var area in plan.Areas) request.Areas.Add(new RequestArea { AreaCode = area });
        if (input.IsFollowOn)
        {
            // Each chosen MHL number gets a line of its own on the follow-on, pointing at the animal's first line, which
            // keeps its necropsy, pathology and details.
            foreach (var o in c.Origins)
            {
                request.Subjects.Add(new Subject
                {
                    PhlNumber = o.PhlNumber, SubjectTypeCode = o.SubjectTypeCode, StudyId = o.StudyId ?? request.StudyId, GroupId = o.GroupId,
                    AnimalNumber = o.AnimalNumber, SpeciesCode = o.SpeciesCode, Sex = o.Sex, PriorityCode = request.DefaultPriorityCode,
                    OriginSubjectId = o.Id, Status = SubjectStatus.Active,
                });
            }
        }
        else
        {
            var (subjectType, restricted) = NewRequestRules.SubjectTypeFor(request.SpeciesCode);
            var labels = NewRequestRules.Labels(input.Count, input.Animals, restricted);
            for (var i = 0; i < phls.Count; i++)
            {
                var a = i < input.Animals.Count ? input.Animals[i] : null;
                StudyGroup? group = a?.GroupCode is { } code && groupsByCode.TryGetValue(code.Trim(), out var g) ? g : null;
                request.Subjects.Add(new Subject
                {
                    PhlNumber = phls[i],
                    SubjectTypeCode = subjectType,
                    StudyId = request.StudyId,
                    GroupId = group?.Id,
                    AnimalNumber = labels[i],
                    SpeciesCode = request.SpeciesCode,
                    Sex = a?.Sex,
                    Strain = a?.Strain,
                    Genotype = a?.Genotype,
                    BirthDate = NewRequestRules.KeepsNoDates(request.SpeciesCode) ? null : a?.BirthDate,
                    Age = a?.Age,
                    Cage = a?.Cage,
                    Notes = a is null ? null : NewRequestRules.NotesFor(a, group?.Treatment),
                    RequestedNecropsyDate = NewRequestRules.KeepsNoDates(request.SpeciesCode) ? null : a?.NecropsyDate,
                    TissuesWanted = a?.Tissues,
                    PriorityCode = a?.Priority is "S" or "P" ? a.Priority : request.DefaultPriorityCode,
                    Status = SubjectStatus.Active,
                });
            }
        }
        db.Requests.Add(request);
        try
        {
            await db.SaveChangesAsync(ct);   // ids for the tracking events and estimate lines

            var now = DateTime.UtcNow;
            foreach (var s in request.Subjects)
            {
                db.TrackingEvents.Add(new TrackingEvent
                {
                    EntityType = TrackedEntityType.Subject, EntityId = s.Id, RequestId = request.Id, FromAreaCode = null, ToAreaCode = "ENTRY",
                    // Tracking times are local (lab) time, as in the migrated PHL.exe history.
                    PerformedByUserId = creator.UserId, PerformedAt = DateTime.Now,
                    Comment = c.Root is null ? "Accessioned" : $"Accessioned on follow-on {number} (first on {c.Root.RequestNumber})",
                });
            }
            if (c.Catalog is not null)
                foreach (var l in c.Estimate)
                    db.EstimateLines.Add(EstimateCalculator.CreateLine(request.Id, l.SectionCode, l.ChargeCode, l.Units, received, c.Catalog!, creator.Account, now));
            AuditLog.Add(db, creator.Account, "lims.Request", request.Id.ToString(CultureInfo.InvariantCulture), "REQUEST_CREATED", new
            {
                number, typed = typed is not null, type = request.RequestTypeCode, nas = c.Nas?.RequestDisplayId, noCharge = input.NoCharge,
                mhl = $"{phls[0]}–{phls[^1]}", count = phls.Count, estimate = c.EstimateTotal, followOf = c.Root?.RequestNumber,
                newStudy = newZap, animalList = request.AnimalListFile, assignedTo = request.AssignedTo,
            });
            await db.SaveChangesAsync(ct);
            await tx.CommitAsync(ct);
        }
        catch (DbUpdateException ex)
        {
            return IntakeResult.Fail(["The database refused the request: " + (ex.InnerException?.Message ?? ex.Message)]);
        }
        return new IntakeResult(request.Id, number, phls, [], c.Warnings);
    }

    // ---------- the checks, shared by preview and create ----------

    private sealed record Checked(IReadOnlyList<string> Problems, IReadOnlyList<string> Warnings, RequestType? Type, NasRequest? Nas,
        StudyChoice? Study, DateOnly? Due, IReadOnlyList<PricedLine> Estimate, decimal EstimateTotal, PriceCatalog? Catalog, decimal? NasLeftAfter,
        Request? Root, IReadOnlyList<Subject> Origins, string? FollowOnNumber, string? AssignedTo);

    private static async Task<Checked> CheckAsync(LimsDbContext db, NewRequestInput input, bool studiesFromZaphod, CancellationToken ct)
    {
        var today = DateOnly.FromDateTime(DateTime.Now);
        var problems = NewRequestRules.Check(input, today).ToList();
        var warnings = new List<string>();

        RequestType? type = null;
        if (!string.IsNullOrWhiteSpace(input.RequestTypeCode))
        {
            type = await db.RequestTypes.AsNoTracking().FirstOrDefaultAsync(t => t.Code == input.RequestTypeCode, ct);
            if (type is null || !type.IsActive) { problems.Add($"{input.RequestTypeCode} is not an active request type."); type = null; }
        }
        // A follow-on keeps its first request's species and fixative, even codes no longer offered.
        if (!input.IsFollowOn && !string.IsNullOrWhiteSpace(input.SpeciesCode) && !await db.SpeciesCodes.AnyAsync(s => s.Code == input.SpeciesCode && s.IsActive, ct))
            problems.Add($"{input.SpeciesCode} is not an active species.");
        if (!input.IsFollowOn && !string.IsNullOrWhiteSpace(input.FixativeCode) && !await db.Fixatives.AnyAsync(f => f.Code == input.FixativeCode && f.IsActive, ct))
            problems.Add($"{input.FixativeCode} is not an active fixative.");

        // ---- a follow-on: its first request and the animals chosen ----
        Request? root = null;
        var origins = new List<Subject>();
        string? followOnNumber = null;
        if (input.FollowOfRequestId is int followOf)
        {
            var start = await db.Requests.AsNoTracking().FirstOrDefaultAsync(r => r.Id == followOf, ct);
            var rootId = start?.FollowOfRequestId ?? start?.Id;
            root = rootId is int rid ? await db.Requests.AsNoTracking().FirstOrDefaultAsync(r => r.Id == rid, ct) : null;
            if (root is null) problems.Add("The first request of this follow-on no longer exists.");
            else
            {
                if (root.Status == RequestStatus.Cancelled) problems.Add($"Request {root.RequestNumber} is cancelled.");
                var family = await db.Requests.AsNoTracking().Where(r => r.Id == root.Id || r.FollowOfRequestId == root.Id)
                    .Select(r => new { r.Id, r.RequestNumber }).ToListAsync(ct);
                var familyIds = family.Select(f => f.Id).ToHashSet();
                followOnNumber = await NextFollowOnNumberAsync(db, root.RequestNumber, ct);
                if (followOnNumber is null) problems.Add($"No follow-on number is free for request {root.RequestNumber}: every letter to Z is used, or would be confused with an open request in the billing extract.");
                var ids = (input.FollowOnSubjectIds ?? []).Distinct().ToList();
                var chosen = await db.Subjects.AsNoTracking().Where(x => ids.Contains(x.Id)).Select(x => new { x.Id, Origin = x.OriginSubjectId ?? x.Id }).ToListAsync(ct);
                var originIds = chosen.Select(x => x.Origin).Distinct().ToList();
                origins = await db.Subjects.AsNoTracking().Where(x => originIds.Contains(x.Id)).OrderBy(x => x.PhlNumber).ToListAsync(ct);
                if (chosen.Count != ids.Count || origins.Any(o => !familyIds.Contains(o.RequestId)) || origins.Count != originIds.Count)
                    problems.Add($"Only MHL numbers of request {root.RequestNumber} and its follow-ons can go on its follow-on.");
                else if (origins.Count != input.Count)
                    problems.Add($"The chosen MHL numbers stand for {origins.Count} animals, not {input.Count}.");
            }
        }
        if (input.InvestigatorId is int invId && !await db.Investigators.AnyAsync(i => i.Id == invId, ct))
            problems.Add("That investigator no longer exists.");

        NasRequest? nas = null;
        if (!input.NoCharge && input.NasRequestId is int nasId)
        {
            nas = await db.NasRequests.AsNoTracking().FirstOrDefaultAsync(n => n.Id == nasId, ct);
            if (nas is null) problems.Add("That NAS request is not in the LIMS. Bring NAS up to date, or choose another.");
            else if (nas.DateWorkCancelled is not null) problems.Add($"NAS# {nas.RequestDisplayId} was cancelled in NAS.");
            else if (nas.DateWorkCompleted is not null) warnings.Add($"NAS marks the work on {nas.RequestDisplayId} as completed ({nas.DateWorkCompleted:yyyy-MM-dd}). Check that it can pay for more.");
            if (nas is not null && nas.AuthorizedAmount is null) warnings.Add($"NAS# {nas.RequestDisplayId} has no authorized amount yet.");
        }

        StudyChoice? study = null;
        if (!string.IsNullOrWhiteSpace(input.ZapNumber))
        {
            var zap = input.ZapNumber.Trim().ToUpperInvariant();
            study = await db.Studies.AsNoTracking().Where(s => s.ZapNumber == zap)
                .Select(s => new StudyChoice(s.Id, s.ZapNumber, s.Title, s.Investigator != null ? s.Investigator.LastName : ""))
                .FirstOrDefaultAsync(ct);
            if (study is null)
                problems.Add(studiesFromZaphod
                    ? $"Study {zap} is not in the LIMS. Check the ZAP number; if it was made in Zaphod since the last read, bring studies up to date from Zaphod (Zaphod page)."
                    : $"Study {zap} is not in the LIMS. Check the ZAP number, or make a new study.");
        }
        if (root?.StudyId is int rootStudy)
            study = await db.Studies.AsNoTracking().Where(s => s.Id == rootStudy)
                .Select(s => new StudyChoice(s.Id, s.ZapNumber, s.Title, s.Investigator != null ? s.Investigator.LastName : "")).FirstOrDefaultAsync(ct);
        if (!input.IsFollowOn && input.NewStudy is { } newStudy && NewRequestRules.NormalizeZap(newStudy.ZapNumber) is { } typedZap
            && await db.Studies.AnyAsync(s => s.ZapNumber == typedZap, ct))
            problems.Add($"{typedZap} already exists: choose it as the existing study, or leave the new study's ZAP number blank.");
        if (studiesFromZaphod && !input.IsFollowOn && input.NewStudy is not null)
            problems.Add("Zaphod is still used for necropsy and pathology, so studies are made there: make the study in Zaphod, bring studies up to date from Zaphod (Zaphod page), then choose it as an existing study.");
        if (studiesFromZaphod && !input.IsFollowOn && study is not null && study.Id > 0)
        {
            var groupCodes = input.Animals.Select(a => a.GroupCode?.Trim()).Where(x => !string.IsNullOrEmpty(x)).Select(x => x!)
                .Distinct(StringComparer.OrdinalIgnoreCase).ToList();
            if (groupCodes.Count > 0)
            {
                var chosenStudyId = study.Id;
                var knownCodes = await db.StudyGroups.AsNoTracking().Where(x => x.StudyId == chosenStudyId).Select(x => x.GroupCode).ToListAsync(ct);
                var unknown = groupCodes.Where(x => !knownCodes.Contains(x, StringComparer.OrdinalIgnoreCase)).ToList();
                if (unknown.Count > 0)
                    warnings.Add($"{(unknown.Count == 1 ? "Group" : "Groups")} {string.Join(", ", unknown)} {(unknown.Count == 1 ? "is" : "are")} not in {study.ZapNumber} in Zaphod. The LIMS adds {(unknown.Count == 1 ? "it" : "them")} to the study, but Zaphod will not know {(unknown.Count == 1 ? "it" : "them")} until {(unknown.Count == 1 ? "it is" : "they are")} added there too.");
            }
        }
        if (studiesFromZaphod && !input.IsFollowOn && study is not null)
        {
            // Zaphod finds the animal through FASDATA's phl_phl_no, whose animal number holds 10 characters (db/180).
            var tooLong = input.Animals.Select(x => (x.Label ?? string.Empty).Trim()).Where(x => x.Length > 10).ToList();
            if (tooLong.Count > 0)
                warnings.Add($"{(tooLong.Count == 1 ? "An animal number is" : $"{tooLong.Count} animal numbers are")} longer than the 10 characters Zaphod keeps " +
                             $"(for example {tooLong[0]}), so Zaphod will show {(tooLong.Count == 1 ? "it" : "them")} cut short.");
        }
        if (!input.IsFollowOn && study is null && input.NewStudy is null && input.Animals.Any(a => !string.IsNullOrWhiteSpace(a.GroupCode)))
            warnings.Add("There is no study, so the animals' groups are not kept. Choose an existing study or a new one to keep them as the study's groups.");

        var typed = NewRequestRules.NormalizeTypedNumber(input.TypedRequestNumber);
        if (typed is not null && await RequestNumberProblemAsync(db, typed, ct) is { } numberProblem) problems.Add(numberProblem);

        // ---- who the request is assigned to (the tracking form's "Contact"); optional ----
        string? assignedTo = null;
        if (!string.IsNullOrWhiteSpace(input.AssignedTo))
        {
            var (staff, staffProblem) = await StaffInitialsAsync(db, input.AssignedTo.Trim(), ct);
            if (staffProblem is not null) problems.Add(staffProblem);
            assignedTo = staff;
        }

        var due = NewRequestRules.DueDate(input.ReceivedDate, type?.TurnaroundDays, input.PriorityCode);

        // ---- the starting estimate, priced on the received date ----
        var estimate = new List<PricedLine>();
        PriceCatalog? catalogUsed = null;
        if (input.EstimateLines.Count > 0)
        {
            var codes = await db.ChargeCodes.AsNoTracking().Include(x => x.Sections).ToListAsync(ct);
            var lists = await db.PriceLists.AsNoTracking().Include(p => p.Items).Where(p => p.Status == PriceListStatus.Approved).ToListAsync(ct);
            var catalog = new PriceCatalog(codes, lists);
            var list = catalog.ListEffectiveOn(input.ReceivedDate);
            if (list is null) warnings.Add($"No approved price list covers {input.ReceivedDate:yyyy-MM-dd}, so the estimate cannot be priced and the request would be made without one. Approve the price list first (Price lists page).");
            if (list is not null) catalogUsed = catalog;
            foreach (var l in input.EstimateLines)
            {
                var desc = codes.FirstOrDefault(x => string.Equals(x.Code, l.ChargeCode, StringComparison.OrdinalIgnoreCase))?.Description ?? "(unknown code)";
                if (list is null) { estimate.Add(new PricedLine(l.SectionCode, l.ChargeCode, desc, l.Units, null, null, "no approved price list")); continue; }
                try
                {
                    var q = catalog.Quote(l.ChargeCode, input.ReceivedDate);
                    var problem = q.ChargeCode.IsInSection(l.SectionCode) ? null : $"not part of the {l.SectionCode} section of the price list";
                    estimate.Add(new PricedLine(l.SectionCode, q.ChargeCode.Code, desc, l.Units, q.UnitPrice, Money.Amount(l.Units, q.UnitPrice), problem));
                }
                catch (DomainException ex)
                {
                    estimate.Add(new PricedLine(l.SectionCode, l.ChargeCode, desc, l.Units, null, null, ex.Message));
                }
            }
        }
        else if (type is not null && RequestTypePlans.For(type.Code).Lines.Count > 0)
        {
            warnings.Add("The request has no estimate lines.");
        }
        // Lines that cannot be priced stop the request, except when no price list is approved yet: then it is made
        // without an estimate (the warning says so).
        if (catalogUsed is not null)
            problems.AddRange(estimate.Where(l => l.Problem is not null).Select(l => $"{l.ChargeCode}: {l.Problem}"));
        var total = estimate.Where(l => l.Amount is not null).Sum(l => l.Amount!.Value);

        decimal? leftAfter = null;
        if (nas?.AuthorizedAmount is not null)
        {
            var left = (await LeftAsync(db, [nas.Id], ct)).GetValueOrDefault(nas.Id);
            if (left is decimal l)
            {
                leftAfter = l - total;
                if (leftAfter < 0) warnings.Add($"The estimate is {(-leftAfter.Value).ToString("C", CultureInfo.GetCultureInfo("en-US"))} more than is left on NAS# {nas.RequestDisplayId}.");
            }
        }
        return new Checked(problems, warnings, type, nas, study, due, estimate, total, catalogUsed, leftAfter, root, origins, followOnNumber, assignedTo);
    }

    /// <summary>Why a number cannot be used, or null: in use (or a follow-on of it), base in use, or the Rpt080 trans ID clashes.</summary>
    private static async Task<string?> RequestNumberProblemAsync(LimsDbContext db, string number, CancellationToken ct, bool followOn = false)
    {
        var exists = await db.Requests.AnyAsync(r => r.RequestNumber == number, ct);
        // A follow-on is meant to share its first request's base number.
        var baseNumber = number.Length >= 6 ? number[..6] : number;
        var baseExists = !followOn && number.Length == 7 && await db.Requests.AnyAsync(r => r.RequestNumber == baseNumber, ct);
        // An automatic number must also be free of follow-ons (270123A means 270123 was used).
        var followOnsExist = !followOn && number.Length == 6 && await db.Requests.AnyAsync(r => r.RequestNumber.StartsWith(number) && r.RequestNumber != number, ct);
        if (followOnsExist) return $"Request numbers starting {number} are already in use.";
        var transId = Rpt080Extract.TransId(Lab, number);
        var tail = number.Length <= 5 ? number : number[^5..];
        var candidates = await db.Requests.AsNoTracking()
            .Where(r => r.LabCode == Lab && r.RequestNumber != number && r.RequestNumber.EndsWith(tail))
            .Select(r => new { r.Id, r.RequestNumber, r.Status })
            .ToListAsync(ct);
        string? clash = null;
        foreach (var r in candidates.Where(r => Rpt080Extract.TransId(Lab, r.RequestNumber) == transId))
        {
            var billable = r.Status == RequestStatus.Open
                           || await db.ChargeLines.AnyAsync(cl => cl.RequestId == r.Id && (cl.Status == ChargeLineStatus.Pending || cl.Status == ChargeLineStatus.Approved), ct);
            if (billable) { clash = r.RequestNumber; break; }
        }
        return NewRequestRules.TypedNumberProblem(number, exists, baseExists, clash);
    }

    private static async Task<int> RequestFloorAsync(LimsDbContext db, short yy, CancellationToken ct)
    {
        var prefix = yy.ToString("D2", CultureInfo.InvariantCulture);
        var numbers = await db.Requests.AsNoTracking()
            .Where(r => r.RequestNumber.StartsWith(prefix) && (r.RequestNumber.Length == 6 || r.RequestNumber.Length == 7))
            .Select(r => r.RequestNumber)
            .ToListAsync(ct);
        var highest = numbers.Where(n => n[..6].All(char.IsAsciiDigit)).Select(n => n[..6]).DefaultIfEmpty().Max(StringComparer.Ordinal);
        return NewRequestRules.RequestCounterFloor(highest, yy);
    }

    private static async Task<string?> HighestPhlAsync(LimsDbContext db, short yy, CancellationToken ct)
    {
        var prefix = yy.ToString("D2", CultureInfo.InvariantCulture);
        var candidates = await db.Subjects.AsNoTracking()
            .Where(s => s.PhlNumber.StartsWith(prefix) && s.PhlNumber.Length == 8)
            .OrderByDescending(s => s.PhlNumber)
            .Select(s => s.PhlNumber)
            .Take(20)
            .ToListAsync(ct);
        return candidates.FirstOrDefault(p => p.All(char.IsAsciiDigit));
    }

    private static int PhlFloorFrom(string? highest, short yy) => NewRequestRules.PhlCounterFloor(highest, yy);

    private static string Clip(string text, int max) { var t = text.Trim(); return t.Length <= max ? t : t[..max]; }

    /// <summary>
    /// The first free follow-on number of a first request: the next letter after any used on its six digits (by any
    /// request, in or out of the family), skipping one the billing extract would confuse with an open request.
    /// </summary>
    private static async Task<string?> NextFollowOnNumberAsync(LimsDbContext db, string rootNumber, CancellationToken ct)
    {
        var b = NewRequestRules.FollowOnBase(rootNumber);
        var inUse = await db.Requests.AsNoTracking().Where(r => r.RequestNumber.StartsWith(b)).Select(r => r.RequestNumber).ToListAsync(ct);
        foreach (var candidate in NewRequestRules.FollowOnCandidates(rootNumber, inUse))
            if (await RequestNumberProblemAsync(db, candidate, ct, followOn: true) is null) return candidate;
        return null;
    }

    /// <summary>The next ZAP number after every one in the database (Zaphod's studies included).</summary>
    private static async Task<string> NextZapAsync(LimsDbContext db, CancellationToken ct)
    {
        var zaps = await db.Studies.AsNoTracking().Where(s => s.ZapNumber.StartsWith("ZAP")).Select(s => s.ZapNumber).ToListAsync(ct);
        return NewRequestRules.NextZap(zaps);
    }

    private static async Task<int?> ProjectIdAsync(LimsDbContext db, string? costpointProjectId, CancellationToken ct)
    {
        var p = (costpointProjectId ?? string.Empty).Trim();
        if (p.Length == 0) return null;
        if (p.Length > 30) p = p[..30];
        var existing = await db.Projects.Where(x => x.CostpointProjectId == p).Select(x => (int?)x.Id).FirstOrDefaultAsync(ct);
        if (existing is not null) return existing;
        var project = new Project { CostpointProjectId = p, IsActive = true, AllowCharges = true };
        db.Projects.Add(project);
        await db.SaveChangesAsync(ct);
        return project.Id;
    }

    /// <summary>What is left on each NAS request (authorized less committed), by the same rule as the NAS page.</summary>
    private static async Task<Dictionary<int, decimal?>> LeftAsync(LimsDbContext db, List<int> nasIds, CancellationToken ct)
    {
        var result = new Dictionary<int, decimal?>();
        if (nasIds.Count == 0) return result;
        var nas = await db.NasRequests.AsNoTracking().Where(n => nasIds.Contains(n.Id))
            .Select(n => new { n.Id, n.AuthorizedAmount, n.TotalBilledAmount }).ToListAsync(ct);
        var requests = await db.Requests.AsNoTracking().Where(r => r.NasRequestId != null && nasIds.Contains(r.NasRequestId.Value))
            .Select(r => new { r.Id, NasId = r.NasRequestId!.Value }).ToListAsync(ct);
        var requestIds = requests.Select(r => r.Id).ToList();
        var charges = await db.ChargeLines.AsNoTracking()
            .Where(c => requestIds.Contains(c.RequestId) && c.Status != ChargeLineStatus.Void)
            .GroupBy(c => c.RequestId)
            .Select(g => new { RequestId = g.Key, Charged = g.Sum(c => c.Amount), Released = g.Sum(c => c.Status == ChargeLineStatus.Released ? c.Amount : 0m) })
            .ToListAsync(ct);
        var estimates = await db.EstimateLines.AsNoTracking()
            .Where(e => requestIds.Contains(e.RequestId))
            .GroupBy(e => e.RequestId)
            .Select(g => new { RequestId = g.Key, Estimate = g.Sum(e => e.Amount) })
            .ToListAsync(ct);
        foreach (var n in nas)
        {
            var spends = requests.Where(r => r.NasId == n.Id).Select(r => new NasRequestSpend(r.Id,
                estimates.FirstOrDefault(e => e.RequestId == r.Id)?.Estimate ?? 0m,
                charges.FirstOrDefault(c => c.RequestId == r.Id)?.Charged ?? 0m,
                charges.FirstOrDefault(c => c.RequestId == r.Id)?.Released ?? 0m));
            result[n.Id] = NasBudget.Compute(n.AuthorizedAmount, n.TotalBilledAmount, spends).Remaining;
        }
        return result;
    }

    private static (string? Last, string? First) SupervisorOrRequester(NasRequest n)
    {
        // The open-work spreadsheet writes the supervisor "Last, First".
        if (!string.IsNullOrWhiteSpace(n.SupervisorName))
        {
            var parts = n.SupervisorName.Split(',', 2, StringSplitOptions.TrimEntries);
            return (parts[0], parts.Length > 1 && parts[1].Length > 0 ? parts[1] : null);
        }
        return (n.RequesterLastName?.Trim(), n.RequesterFirstName?.Trim());
    }

    private static string FirstWord(string? name) =>
        (name ?? string.Empty).Trim().Split(NameSeparators, StringSplitOptions.RemoveEmptyEntries).FirstOrDefault() ?? string.Empty;

    private static readonly char[] NameSeparators = [' ', '.'];

    private static string Person(string? last, string? first) =>
        string.IsNullOrWhiteSpace(first) ? last ?? "(not named)" : $"{last}, {first}";
}
