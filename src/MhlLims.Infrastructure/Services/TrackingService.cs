using System.Data;
using System.Globalization;
using MhlLims.Domain.Common;
using MhlLims.Domain.Core;
using MhlLims.Domain.Security;
using MhlLims.Domain.Tracking;
using MhlLims.Infrastructure.Data;
using Microsoft.EntityFrameworkCore;

namespace MhlLims.Infrastructure.Services;

public sealed record AreaOption(string Code, string Name);

/// <summary>Someone who can be named as having done the work (an active LIMS user).</summary>
public sealed record StaffOption(int UserId, string Initials, string Name);

/// <summary>One MHL number's line, where it is now.</summary>
public sealed record TrackLine(int SubjectId, string PhlNumber, string? AnimalNumber, int RequestId, string RequestNumber, string RequestStatus,
    string? CurrentArea, string? CurrentAreaName, bool Cancelled);

/// <summary>
/// A scan, looked up: for an MHL number (or a slide label), the line it means (<paramref name="Line"/>); for a request
/// number, the request's lines (<paramref name="RequestLines"/>). <paramref name="Problem"/> when nothing can be moved.
/// </summary>
public sealed record ScanOutcome(ScanKind Kind, string? PhlNumber, string? RequestNumber, TrackLine? Line, IReadOnlyList<TrackLine> RequestLines,
    string? Problem, string? Note);

/// <summary>
/// What happened to one line on a move: moved, already there (<paramref name="Moved"/> false, no problem), or refused.
/// <paramref name="Charged"/>: the work charges the move made for it ("HP003003 × 3, HP004001 × 3"); <paramref name="EventId"/>:
/// the move's tracking event, to undo a scan made by mistake.
/// </summary>
public sealed record MovedLine(int SubjectId, string PhlNumber, int RequestId, string RequestNumber, string? From, string? FromName, string To, string ToName,
    bool Moved, string? Problem, string? Warning, string? Charged = null, long? EventId = null);

/// <summary>A move's result: each line, problems that stopped it all, and the work charges it made (part 2).</summary>
public sealed record MoveOutcome(IReadOnlyList<MovedLine> Lines, IReadOnlyList<string> Problems, WorkSummary? Work = null)
{
    public int Moved => Lines.Count(l => l.Moved);
    public static MoveOutcome Fail(string problem) => new([], [problem]);
}

/// <summary>
/// Tracking (part 1): moving MHL numbers through the work areas, by scanning their barcodes (the Tracking page) or from
/// the request page, and completing requests. Every move is a tracking event (append-only) saying who did the work (open
/// question 113) and who recorded it; one audit line per request. Rules: <see cref="TrackingRules"/>.
/// Part 2: the moves charge the histology work done (<see cref="Domain.Billing.WorkCharges"/>, made by WorkChargeMaker in
/// the same transaction), and an investigator's recut is recorded on the move back to Microtomy.
/// </summary>
public sealed class TrackingService(IDbContextFactory<LimsDbContext> factory, CallerAccess caller)
{
    public const int MaxLinesPerMove = 1000;

    public bool IsReadOnly => caller.IsReadOnly;

    public Task<bool> CallerCanMoveAsync(CancellationToken ct = default) => caller.AllowsAsync(Policies.MoveSamples, ct);

    /// <summary>The signed-in person's user id: who did the work, unless someone else is named.</summary>
    public async Task<int?> CurrentUserIdAsync(CancellationToken ct = default) => (await caller.CurrentAsync(ct))?.UserId;

    /// <summary>The work areas MHL numbers can be moved to, in the lab's order (ref.WorkArea).</summary>
    public async Task<IReadOnlyList<AreaOption>> AreasAsync(CancellationToken ct = default)
    {
        await using var db = await factory.CreateDbContextAsync(ct);
        var areas = await db.WorkAreas.AsNoTracking().Where(a => a.IsActive).OrderBy(a => a.SortOrder).ThenBy(a => a.Code).ToListAsync(ct);
        return areas.Where(a => TrackingRules.IsLineArea(a.Code)).Select(a => new AreaOption(a.Code, string.IsNullOrWhiteSpace(a.Name) ? a.Code : a.Name)).ToList();
    }

    /// <summary>Who can be named as having done the work: active LIMS users (not the placeholders for migrated history).</summary>
    public async Task<IReadOnlyList<StaffOption>> StaffAsync(CancellationToken ct = default)
    {
        await using var db = await factory.CreateDbContextAsync(ct);
        return await db.Users.AsNoTracking()
            .Where(u => u.IsActive && u.Initials != "" && !u.AdAccount.StartsWith("LEGACY\\"))
            .OrderBy(u => u.DisplayName).ThenBy(u => u.Initials)
            .Select(u => new StaffOption(u.Id, u.Initials, u.DisplayName))
            .ToListAsync(ct);
    }

    /// <summary>Looks a scan up. <paramref name="toArea"/>: where it is being moved, to choose between an animal's lines.</summary>
    public async Task<ScanOutcome> ResolveAsync(string? text, string? toArea, CancellationToken ct = default)
    {
        var scan = TrackingRules.ReadScan(text);
        if (scan.PhlNumber is null && (scan.RequestNumber is null || scan.Kind == ScanKind.SlideLabel))
            return new ScanOutcome(scan.Kind, null, scan.RequestNumber, null, [], scan.Problem ?? "Nothing to look up.", scan.Note);

        await using var db = await factory.CreateDbContextAsync(ct);
        var names = await AreaNamesAsync(db, ct);

        if (scan.Kind == ScanKind.RequestNumber)
        {
            var request = await db.Requests.AsNoTracking().Where(r => r.RequestNumber == scan.RequestNumber)
                .Select(r => new { r.Id, r.RequestNumber }).FirstOrDefaultAsync(ct);
            if (request is null) return new ScanOutcome(scan.Kind, null, scan.RequestNumber, null, [], $"Request {scan.RequestNumber} is not in the LIMS.", null);
            var lines = await LinesAsync(db, db.Subjects.Where(s => s.RequestId == request.Id), names, ct);
            return new ScanOutcome(scan.Kind, null, request.RequestNumber, null, lines,
                lines.Count == 0 ? $"Request {request.RequestNumber} has no MHL numbers." : null, null);
        }

        var phl = scan.PhlNumber!;
        var rows = await db.Subjects.AsNoTracking().Where(s => s.PhlNumber == phl)
            .Select(s => new { s.Id, s.RequestId, s.OriginSubjectId, s.Status, RequestNumber = s.Request!.RequestNumber, RequestStatus = s.Request.Status })
            .ToListAsync(ct);
        if (rows.Count == 0) return new ScanOutcome(scan.Kind, phl, scan.RequestNumber, null, [], $"MHL number {phl} is not in the LIMS.", scan.Note);

        var requestIds = rows.Select(r => r.RequestId).Distinct().ToList();
        var areasByRequest = (await db.RequestAreas.AsNoTracking().Where(a => requestIds.Contains(a.RequestId)).ToListAsync(ct))
            .GroupBy(a => a.RequestId).ToDictionary(g => g.Key, g => (IReadOnlyCollection<string>)g.Select(a => a.AreaCode.ToUpperInvariant()).ToList());
        var current = await CurrentAreasAsync(db, rows.Select(r => r.Id).ToList(), ct);
        var choices = rows.Select(r => new LineChoice(r.Id, r.RequestId, r.RequestNumber, r.RequestStatus == RequestStatus.Open,
                areasByRequest.TryGetValue(r.RequestId, out var a) ? a : [], current.GetValueOrDefault(r.Id), r.OriginSubjectId is null,
                r.Status == SubjectStatus.Cancelled))
            .ToList();
        var pick = TrackingRules.PickLine(choices, scan.RequestNumber, toArea?.Trim().ToUpperInvariant())!;
        var line = (await LinesAsync(db, db.Subjects.Where(s => s.Id == pick.SubjectId), names, ct)).Single();

        var note = scan.Note;
        if (scan.RequestNumber is { } labelRequest && !string.Equals(labelRequest, line.RequestNumber, StringComparison.OrdinalIgnoreCase))
            note = Join(note, $"The label says request {labelRequest}; {phl} is on {line.RequestNumber}.");
        if (rows.Count > 1)
            note = Join(note, $"{phl} is on {rows.Count} requests ({string.Join(", ", rows.Select(r => r.RequestNumber).Distinct().Order(StringComparer.Ordinal))}); this is the line on {line.RequestNumber}.");
        return new ScanOutcome(scan.Kind, phl, scan.RequestNumber, line, [], null, note);
    }

    /// <summary>
    /// Moves MHL number lines to a work area, as the work of <paramref name="doneByUserId"/>. Each line is checked
    /// (<see cref="TrackingRules.CheckMove"/>); those that cannot move are listed with the reason, and the rest move
    /// together. Moves of one request's lines wait for each other, so two scans of one jar cannot both move it.
    /// <paramref name="recutSlides"/>: an investigator's recut (open question 112): MHL numbers sent back to Microtomy for
    /// that many extra slides each, charged (HP004002) when they move on from Microtomy again.
    /// </summary>
    public Task<MoveOutcome> MoveAsync(IReadOnlyCollection<int> subjectIds, string? toArea, int doneByUserId, string? note,
        decimal? recutSlides = null, CancellationToken ct = default) =>
        MoveCoreAsync(subjectIds, toArea, doneByUserId, note, recutSlides, null, ct);

    /// <summary>
    /// Undoes a scan made by mistake: moves the MHL number back to where that move took it from, if it has not moved on
    /// since, and voids the work charges that move made (those not yet billed; a billed one is corrected with an adjustment).
    /// </summary>
    public async Task<MoveOutcome> UndoMoveAsync(long eventId, int doneByUserId, CancellationToken ct = default)
    {
        await using (var db = await factory.CreateDbContextAsync(ct))
        {
            var ev = await db.TrackingEvents.AsNoTracking()
                .Where(e => e.Id == eventId && e.EntityType == TrackedEntityType.Subject)
                .Select(e => new { e.EntityId, e.FromAreaCode, e.ToAreaCode }).FirstOrDefaultAsync(ct);
            if (ev is null) return MoveOutcome.Fail("That move is no longer in the LIMS.");
            if (ev.FromAreaCode is null || !TrackingRules.IsLineArea(ev.FromAreaCode))
                return MoveOutcome.Fail("That move cannot be undone here (it came from an area the LIMS does not move to); move it by hand.");
            return await MoveCoreAsync([ev.EntityId], ev.FromAreaCode, doneByUserId, "Moved back: scanned by mistake", null, (eventId, ev.ToAreaCode), ct);
        }
    }

    private async Task<MoveOutcome> MoveCoreAsync(IReadOnlyCollection<int> subjectIds, string? toArea, int doneByUserId, string? note,
        decimal? recutSlides, (long EventId, string ToArea)? undo, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(subjectIds);
        var who = caller.IsReadOnly ? null : await caller.CurrentAsync(ct);
        if (who is null || !Policies.Allows(Policies.MoveSamples, who.Roles))
            return MoveOutcome.Fail(caller.IsReadOnly ? "This copy of the LIMS is read-only." : "You do not have permission to move MHL numbers.");
        var to = (toArea ?? string.Empty).Trim().ToUpperInvariant();
        if (!TrackingRules.IsLineArea(to)) return MoveOutcome.Fail("Choose the work area to move them to.");
        var ids = subjectIds.Distinct().ToList();
        if (ids.Count == 0) return MoveOutcome.Fail("Choose at least one MHL number.");
        if (ids.Count > MaxLinesPerMove) return MoveOutcome.Fail($"At most {MaxLinesPerMove} MHL numbers can be moved at once.");
        if (recutSlides is decimal slides && Domain.Billing.WorkCharges.RecutProblem(to, slides) is { } recutProblem) return MoveOutcome.Fail(recutProblem);
        var recut = recutSlides is not null;

        await using var db = await factory.CreateDbContextAsync(ct);
        var doneBy = await db.Users.AsNoTracking()
            .Where(u => u.Id == doneByUserId && u.IsActive && !u.AdAccount.StartsWith("LEGACY\\"))
            .Select(u => new { u.Id, u.Initials }).FirstOrDefaultAsync(ct);
        if (doneBy is null) return MoveOutcome.Fail("Choose who did the work (an active LIMS user).");
        var names = await AreaNamesAsync(db, ct);
        if (!await db.WorkAreas.AnyAsync(a => a.Code == to && a.IsActive, ct)) return MoveOutcome.Fail($"{to} is not an active work area.");
        var toName = names.GetValueOrDefault(to, to);

        await using var tx = await db.Database.BeginTransactionAsync(IsolationLevel.ReadCommitted, ct);
        var requestIds = await db.Subjects.AsNoTracking().Where(s => ids.Contains(s.Id)).Select(s => s.RequestId).Distinct().ToListAsync(ct);
        if (requestIds.Count == 0) return MoveOutcome.Fail("Those MHL numbers are no longer in the LIMS.");
        foreach (var rid in requestIds.Order())
            await LockRequestAsync(db, rid, ct);
        // Read after the locks: up to date.
        var lines = await db.Subjects.AsNoTracking().Where(s => ids.Contains(s.Id))
            .Select(s => new { s.Id, s.PhlNumber, s.Status, s.RequestId }).ToListAsync(ct);
        var requests = await db.Requests.AsNoTracking().Where(r => requestIds.Contains(r.Id))
            .Select(r => new { r.Id, r.RequestNumber, r.Status, r.ChargeType, Areas = r.Areas.Select(a => a.AreaCode).ToList() })
            .ToDictionaryAsync(r => r.Id, ct);
        var current = await CurrentAreasAsync(db, lines.Select(l => l.Id).ToList(), ct);
        // An undo is only for the line's latest move: one made since (on this page or another) is undone by hand.
        long? latestEvent = null;
        if (undo is not null && lines.Count == 1)
            latestEvent = await db.TrackingEvents.AsNoTracking()
                .Where(e => e.EntityType == TrackedEntityType.Subject && e.EntityId == lines[0].Id)
                .OrderByDescending(e => e.PerformedAt).ThenByDescending(e => e.Id)
                .Select(e => (long?)e.Id).FirstOrDefaultAsync(ct);
        var microIndex = TrackingRules.LineAreas.ToList().IndexOf(Domain.Billing.WorkCharges.MicrotomyArea);

        var now = DateTime.Now;   // tracking times are local (lab) time, as in the migrated PHL.exe history
        var comment = TrackingRules.Note(note) ?? (recut ? Domain.Billing.WorkCharges.RecutNote(recutSlides!.Value) : null);
        var results = new List<MovedLine>();
        var added = new List<(TrackingEvent Event, string PhlNumber)>();
        foreach (var l in lines.OrderBy(x => x.PhlNumber, StringComparer.Ordinal))
        {
            var r = requests[l.RequestId];
            var from = current.GetValueOrDefault(l.Id);
            var fromName = from is null ? null : names.GetValueOrDefault(from, from);
            var (check, reason) = TrackingRules.CheckMove(l.PhlNumber, r.RequestNumber, r.Status, l.Status, from, to);
            if (undo is { } u && check != MoveCheck.Refused && (!string.Equals(from, u.ToArea, StringComparison.OrdinalIgnoreCase) || latestEvent != u.EventId))
                (check, reason) = (MoveCheck.Refused, $"{l.PhlNumber} has moved since that scan; move it by hand.");
            if (check == MoveCheck.Refused)
            {
                results.Add(new MovedLine(l.Id, l.PhlNumber, l.RequestId, r.RequestNumber, from, fromName, to, toName, false, reason, null));
                continue;
            }
            if (check == MoveCheck.AlreadyThere)
            {
                results.Add(new MovedLine(l.Id, l.PhlNumber, l.RequestId, r.RequestNumber, from, fromName, to, toName, false, null, $"Already at {toName}."));
                continue;
            }
            // An investigator's recut is charged, so only on a charged request, and only for samples already past Microtomy.
            if (recut && r.ChargeType != RequestChargeType.Charge)
            {
                results.Add(new MovedLine(l.Id, l.PhlNumber, l.RequestId, r.RequestNumber, from, fromName, to, toName, false,
                    $"Request {r.RequestNumber} is not charged, so an investigator's recut on it would not be charged.", null));
                continue;
            }
            if (recut && !(from is not null && TrackingRules.LineAreas.ToList().IndexOf(from.ToUpperInvariant()) > microIndex))
            {
                results.Add(new MovedLine(l.Id, l.PhlNumber, l.RequestId, r.RequestNumber, from, fromName, to, toName, false,
                    $"{l.PhlNumber} has not been past Microtomy, so it is not a recut.", null));
                continue;
            }
            var ev = new TrackingEvent
            {
                EntityType = TrackedEntityType.Subject, EntityId = l.Id, RequestId = l.RequestId, FromAreaCode = from, ToAreaCode = to,
                PerformedByUserId = doneBy.Id, PerformedAt = now, Comment = comment,
                IsRedo = recut, Units = recut ? recutSlides : null, ProcedureCode = recut ? Domain.Billing.WorkCharges.RecutProcedureCode : null,
            };
            db.TrackingEvents.Add(ev);
            added.Add((ev, l.PhlNumber));
            var warning = TrackingRules.InTrack(to, r.Areas.Select(a => a.ToUpperInvariant())) ? null : $"{toName} is not one of request {r.RequestNumber}'s work areas.";
            results.Add(new MovedLine(l.Id, l.PhlNumber, l.RequestId, r.RequestNumber, from, fromName, to, toName, true, null, warning));
        }

        foreach (var group in results.Where(x => x.Moved).GroupBy(x => x.RequestId))
        {
            var moved = group.ToList();
            AuditLog.Add(db, who.Account, "lims.Request", group.Key.ToString(CultureInfo.InvariantCulture), "SUBJECTS_MOVED", new
            {
                to, count = moved.Count, doneBy = doneBy.Initials, recordedBy = who.Initials,
                mhl = moved.Take(50).Select(x => x.PhlNumber).ToList(), more = Math.Max(0, moved.Count - 50), note = comment,
                recutSlides = recut ? recutSlides : null,
            });
        }
        if (added.Count == 0) return new MoveOutcome(results, [], WorkSummary.None);

        WorkSummary work;
        try
        {
            await db.SaveChangesAsync(ct);   // the events' ids, which the work charges point at
            // Undoing a mistaken scan charges nothing (it only puts the line back); other moves charge the work they finish.
            var (summary, chargedBySubject) = undo is not null
                ? (WorkSummary.None, (IReadOnlyDictionary<int, string>)new Dictionary<int, string>())
                : await WorkChargeMaker.ChargeAsync(db,
                    added.Select(a => new ChargeableMove(a.Event.EntityId, a.PhlNumber, a.Event.RequestId, a.Event.FromAreaCode, a.Event.ToAreaCode, a.Event.Id)).ToList(),
                    who.UserId, who.Account, names, ct);
            var undone = undo is { } u2 ? await VoidChargesOfAsync(db, u2.EventId, who.Account, ct) : null;
            await db.SaveChangesAsync(ct);
            await tx.CommitAsync(ct);
            work = summary;
            var eventOf = added.ToDictionary(a => a.Event.EntityId, a => a.Event.Id);
            for (var i = 0; i < results.Count; i++)
            {
                if (!results[i].Moved) continue;
                results[i] = results[i] with
                {
                    Charged = chargedBySubject.TryGetValue(results[i].SubjectId, out var charged) ? charged : null,
                    EventId = eventOf.TryGetValue(results[i].SubjectId, out var id) ? id : null,
                    Warning = undone is null ? results[i].Warning : string.Join(" ", new[] { results[i].Warning, undone }.Where(x => !string.IsNullOrEmpty(x))),
                };
            }
        }
        catch (DbUpdateConcurrencyException)
        {
            return MoveOutcome.Fail("A charge changed while this was being saved (billing QC, perhaps). Nothing was moved; try again.");
        }
        catch (DbUpdateException ex)
        {
            return MoveOutcome.Fail("The database refused the move: " + (ex.InnerException?.Message ?? ex.Message));
        }
        return new MoveOutcome(results, [], work);
    }

    /// <summary>
    /// Completes a request (PHL.exe's rules, <see cref="Request.Complete"/>): every MHL number not cancelled has reached
    /// a final area, and the date is between the received date and today.
    /// </summary>
    public async Task<IReadOnlyList<string>> CompleteRequestAsync(int requestId, DateOnly completedOn, CancellationToken ct = default)
    {
        var who = caller.IsReadOnly ? null : await caller.CurrentAsync(ct);
        if (who is null || !Policies.Allows(Policies.MoveSamples, who.Roles))
            return [caller.IsReadOnly ? "This copy of the LIMS is read-only." : "You do not have permission to complete requests."];
        await using var db = await factory.CreateDbContextAsync(ct);
        // The request's lock, as moves take it: no MHL number can move while the request is checked and completed.
        await using var tx = await db.Database.BeginTransactionAsync(IsolationLevel.ReadCommitted, ct);
        await LockRequestAsync(db, requestId, ct);
        var request = await db.Requests.FirstOrDefaultAsync(r => r.Id == requestId, ct);
        if (request is null) return ["That request no longer exists."];
        var subjects = await db.Subjects.AsNoTracking().Where(s => s.RequestId == requestId)
            .Select(s => new { s.Id, s.PhlNumber, s.Status }).ToListAsync(ct);
        var current = await CurrentAreasAsync(db, subjects.Select(s => s.Id).ToList(), ct);
        var terminal = (await db.WorkAreas.AsNoTracking().Where(a => a.IsTerminal).Select(a => a.Code).ToListAsync(ct))
            .ToHashSet(StringComparer.OrdinalIgnoreCase);
        try
        {
            request.Complete(completedOn, DateOnly.FromDateTime(DateTime.Now),
                subjects.Select(s => new SubjectLocation(s.PhlNumber, current.GetValueOrDefault(s.Id), s.Status == SubjectStatus.Cancelled)), terminal);
        }
        catch (DomainException ex)
        {
            return [ex.Message];
        }
        AuditLog.Add(db, who.Account, "lims.Request", request.Id.ToString(CultureInfo.InvariantCulture), "REQUEST_COMPLETED",
            new { number = request.RequestNumber, completedOn = completedOn.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture) });
        try
        {
            await db.SaveChangesAsync(ct);
            await tx.CommitAsync(ct);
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

    // ---------- helpers ----------

    /// <summary>
    /// Voids the work charges a mistaken move made (pending or approved; a released one stays, to be corrected with an
    /// adjustment), with an audit line. Returns what was done, for the person who undid the scan, or null if nothing.
    /// </summary>
    private static async Task<string?> VoidChargesOfAsync(LimsDbContext db, long eventId, string account, CancellationToken ct)
    {
        var lines = await db.ChargeLines
            .Where(c => c.SourceEventId == eventId && c.SourceType == Domain.Billing.ChargeSourceType.Event && c.Status != Domain.Billing.ChargeLineStatus.Void)
            .ToListAsync(ct);
        if (lines.Count == 0) return null;
        var voided = lines.Where(c => c.Status != Domain.Billing.ChargeLineStatus.Released).ToList();
        var billed = lines.Where(c => c.Status == Domain.Billing.ChargeLineStatus.Released).ToList();
        foreach (var c in voided) c.Void();
        AuditLog.Add(db, account, "lims.Request", lines[0].RequestId.ToString(CultureInfo.InvariantCulture), "WORK_CHARGES_VOIDED", new
        {
            eventId, voided = voided.Select(c => new { c.ChargeCode, c.Units }).ToList(), billed = billed.Select(c => new { c.ChargeCode, c.Units }).ToList(),
        });
        static string Text(IEnumerable<Domain.Billing.ChargeLine> cs) =>
            string.Join(", ", cs.Select(c => string.Create(CultureInfo.InvariantCulture, $"{c.ChargeCode} × {c.Units:0.##}")));
        var parts = new List<string>();
        if (voided.Count > 0) parts.Add($"The charges that scan made were voided ({Text(voided)}).");
        if (billed.Count > 0) parts.Add($"Already billed, so not voided: {Text(billed)}; correct with an adjustment.");
        return string.Join(" ", parts);
    }

    /// <summary>Holds the request's row lock until the transaction ends (moves and completion of one request take turns).</summary>
    private static async Task LockRequestAsync(LimsDbContext db, int requestId, CancellationToken ct) =>
        _ = await db.Database.SqlQuery<int>($"SELECT RequestId AS [Value] FROM lims.Request WITH (UPDLOCK, HOLDLOCK) WHERE RequestId = {requestId}").ToListAsync(ct);

    private static async Task<Dictionary<string, string>> AreaNamesAsync(LimsDbContext db, CancellationToken ct) =>
        (await db.WorkAreas.AsNoTracking().Select(a => new { a.Code, a.Name }).ToListAsync(ct))
            .ToDictionary(a => a.Code, a => string.IsNullOrWhiteSpace(a.Name) ? a.Code : a.Name, StringComparer.OrdinalIgnoreCase);

    /// <summary>Where each line is now: its latest tracking event (latest time, then latest event).</summary>
    private static async Task<Dictionary<int, string>> CurrentAreasAsync(LimsDbContext db, List<int> subjectIds, CancellationToken ct)
    {
        if (subjectIds.Count == 0) return new Dictionary<int, string>();
        var events = await db.TrackingEvents.AsNoTracking()
            .Where(e => e.EntityType == TrackedEntityType.Subject && subjectIds.Contains(e.EntityId))
            .Select(e => new { e.EntityId, e.ToAreaCode, e.PerformedAt, e.Id })
            .ToListAsync(ct);
        return events.GroupBy(e => e.EntityId)
            .ToDictionary(g => g.Key, g => g.OrderByDescending(e => e.PerformedAt).ThenByDescending(e => e.Id).First().ToAreaCode);
    }

    /// <summary>Lines with where they are now; a follow-on line shows its first line's animal number when its own is blank.</summary>
    private static async Task<IReadOnlyList<TrackLine>> LinesAsync(LimsDbContext db, IQueryable<Subject> subjects, Dictionary<string, string> names, CancellationToken ct)
    {
        var rows = await subjects.AsNoTracking()
            .Select(s => new { s.Id, s.PhlNumber, s.AnimalNumber, s.OriginSubjectId, s.Status, s.RequestId, RequestNumber = s.Request!.RequestNumber, RequestStatus = s.Request.Status })
            .ToListAsync(ct);
        var originIds = rows.Where(r => r.AnimalNumber == null && r.OriginSubjectId != null).Select(r => r.OriginSubjectId!.Value).Distinct().ToList();
        var originNumbers = originIds.Count == 0
            ? new Dictionary<int, string?>()
            : (await db.Subjects.AsNoTracking().Where(s => originIds.Contains(s.Id)).Select(s => new { s.Id, s.AnimalNumber }).ToListAsync(ct))
                .ToDictionary(s => s.Id, s => s.AnimalNumber);
        var current = await CurrentAreasAsync(db, rows.Select(r => r.Id).ToList(), ct);
        return rows
            .OrderBy(r => r.PhlNumber, StringComparer.Ordinal)
            .Select(r =>
            {
                var at = current.GetValueOrDefault(r.Id);
                var animal = r.AnimalNumber ?? (r.OriginSubjectId is int o ? originNumbers.GetValueOrDefault(o) : null);
                return new TrackLine(r.Id, r.PhlNumber, animal, r.RequestId, r.RequestNumber, r.RequestStatus.ToString(),
                    at, at is null ? null : names.GetValueOrDefault(at, at), r.Status == SubjectStatus.Cancelled);
            })
            .ToList();
    }

    private static string Join(string? a, string b) => string.IsNullOrEmpty(a) ? b : $"{a} {b}";
}
