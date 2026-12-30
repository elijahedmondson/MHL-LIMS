using System.Globalization;
using MhlLims.Domain.Billing;
using MhlLims.Domain.Common;
using MhlLims.Domain.Core;
using MhlLims.Domain.Pathology;
using MhlLims.Domain.Tracking;
using MhlLims.Infrastructure.Data;
using Microsoft.EntityFrameworkCore;

namespace MhlLims.Infrastructure.Services;

/// <summary>One code charged by a call's moves: units and amount in all, and on how many MHL numbers.</summary>
public sealed record CodeTotal(string ChargeCode, decimal Units, decimal Amount, int MhlNumbers);

/// <summary>The work charges a move made (tracking, part 2), and what it did not charge and why.</summary>
public sealed record WorkSummary(int Charges, decimal Amount, IReadOnlyList<CodeTotal> ByCode, IReadOnlyList<string> Skipped)
{
    public static WorkSummary None { get; } = new(0, 0m, [], []);
}

/// <summary>A line that moved, as the work charges see it: <paramref name="EventId"/> is the move's tracking event.</summary>
internal sealed record ChargeableMove(int SubjectId, string PhlNumber, int RequestId, string? From, string To, long EventId);

/// <summary>
/// Makes the work charges for moves just saved, on the caller's context and transaction. What each move charges is
/// decided by <see cref="WorkCharges.PlanFor"/> (tested in Domain); this loads what it needs, prices each charge
/// (<see cref="ChargeCalculator"/>), saves it pending for billing QC, and writes one audit line per request. Only open,
/// charged requests made in the LIMS: work on requests carried over from PHL.exe is charged by hand, as before.
/// </summary>
internal static class WorkChargeMaker
{
    private sealed record Made(int RequestId, int SubjectId, string ChargeCode, decimal Units, decimal Amount);

    public static async Task<(WorkSummary Summary, IReadOnlyDictionary<int, string> ChargedBySubject)> ChargeAsync(
        LimsDbContext db, List<ChargeableMove> moves, int enteredByUserId, string account,
        Dictionary<string, string> areaNames, CancellationToken ct)
    {
        var nothing = (WorkSummary.None, (IReadOnlyDictionary<int, string>)new Dictionary<int, string>());
        if (moves.Count == 0) return nothing;
        var order = TrackingRules.LineAreas;
        var requestIds = moves.Select(m => m.RequestId).Distinct().ToList();
        var requests = await db.Requests.AsNoTracking().Where(r => requestIds.Contains(r.Id))
            .Select(r => new { r.Id, r.RequestNumber, r.Status, r.ChargeType, r.IsLegacy, r.RequestTypeCode, r.ProjectId, r.FollowOfRequestId, Areas = r.Areas.Select(a => a.AreaCode).ToList() })
            .ToDictionaryAsync(r => r.Id, ct);

        var skipped = new Dictionary<int, List<string>>();   // by request, each message once
        void Skip(int requestId, string message)
        {
            if (!skipped.TryGetValue(requestId, out var list)) skipped[requestId] = list = [];
            if (!list.Contains(message, StringComparer.Ordinal)) list.Add(message);
        }

        // Only open, charged requests; only moves that finish a section charge anything.
        var work = new List<ChargeableMove>();
        foreach (var m in moves)
        {
            if (!requests.TryGetValue(m.RequestId, out var r) || r.Status != RequestStatus.Open || r.ChargeType != RequestChargeType.Charge) continue;
            if (WorkCharges.SectionsFinished(m.From, m.To, r.Areas, order).Count == 0) continue;
            if (r.IsLegacy)
            {
                Skip(r.Id, $"Request {r.RequestNumber} was carried over from PHL.exe, so its work is not charged automatically: charge it by hand, as before.");
                continue;
            }
            work.Add(m);
        }
        var made = new List<Made>();
        if (work.Count > 0)
        {
            var codes = await db.ChargeCodes.AsNoTracking().Include(c => c.Sections).ToListAsync(ct);
            var lists = await db.PriceLists.AsNoTracking().Include(p => p.Items).Where(p => p.Status == PriceListStatus.Approved).ToListAsync(ct);
            PriceCatalog? catalog = null;
            try
            {
                catalog = new PriceCatalog(codes, lists);
            }
            catch (DomainException ex)
            {
                // A price list problem (two approved lists overlapping) must not stop samples moving: say so instead.
                foreach (var rid in work.Select(m => m.RequestId).Distinct())
                    Skip(rid, $"Nothing was charged automatically: {ex.Message} Fix the price lists, then charge this work by hand.");
            }
            if (catalog is not null) made = await ChargeWorkAsync(db, work, requests.ToDictionary(kv => kv.Key, kv => (kv.Value.RequestNumber, kv.Value.ChargeType,
                kv.Value.RequestTypeCode, kv.Value.ProjectId, kv.Value.FollowOfRequestId, (IReadOnlyCollection<string>)kv.Value.Areas)), catalog, codes, enteredByUserId,
                areaNames, Skip, ct);
        }

        // One audit line per request for the work its moves charged, or did not.
        foreach (var rid in made.Select(m => m.RequestId).Concat(skipped.Keys).Distinct())
        {
            var mine = made.Where(m => m.RequestId == rid).ToList();
            AuditLog.Add(db, account, "lims.Request", rid.ToString(CultureInfo.InvariantCulture), "WORK_CHARGED", new
            {
                charges = mine.Count, amount = Money.Round(mine.Sum(m => m.Amount)),
                byCode = ByCode(mine).Select(c => new { code = c.ChargeCode, units = c.Units, mhl = c.MhlNumbers }).ToList(),
                skipped = skipped.GetValueOrDefault(rid) ?? [],
            });
        }

        var summary = new WorkSummary(made.Count, Money.Round(made.Sum(m => m.Amount)), ByCode(made), skipped.Values.SelectMany(x => x).ToList());
        var bySubject = made.GroupBy(m => m.SubjectId).ToDictionary(g => g.Key,
            g => string.Join(", ", g.GroupBy(m => m.ChargeCode).Select(c => string.Create(CultureInfo.InvariantCulture, $"{c.Key} × {c.Sum(m => m.Units):0.##}"))));
        return (summary, bySubject);
    }

    private static async Task<List<Made>> ChargeWorkAsync(LimsDbContext db, List<ChargeableMove> work,
        Dictionary<int, (string RequestNumber, RequestChargeType ChargeType, string RequestTypeCode, int? ProjectId, int? FollowOfRequestId, IReadOnlyCollection<string> Areas)> requests,
        PriceCatalog catalog, List<ChargeCode> codes, int enteredByUserId, Dictionary<string, string> areaNames, Action<int, string> skip, CancellationToken ct)
    {
        var order = TrackingRules.LineAreas;
        var codeByCode = codes.ToDictionary(c => c.Code, StringComparer.OrdinalIgnoreCase);
        ChargeCode? CodeOf(string code) => codeByCode.GetValueOrDefault(code);
        var sectionNames = await db.ServiceSections.AsNoTracking().ToDictionaryAsync(s => s.Code, s => s.Name, StringComparer.OrdinalIgnoreCase, ct);
        string SectionName(string code) => sectionNames.TryGetValue(code, out var n) && !string.IsNullOrWhiteSpace(n) ? n : code;
        string AreaName(string code) => areaNames.TryGetValue(code, out var n) ? n : code;

        var requestIds = work.Select(x => x.RequestId).Distinct().ToList();
        var estimates = (await db.EstimateLines.AsNoTracking().Where(e => requestIds.Contains(e.RequestId))
                .Select(e => new { e.RequestId, e.SectionCode, e.ChargeCode, e.PlannedUnits }).ToListAsync(ct))
            .ToLookup(e => e.RequestId, e => new EstimatePart(e.SectionCode, e.ChargeCode, e.PlannedUnits));
        // Each request's lines in MHL-number order: an MHL number's share of the estimate is by its place among them.
        var linesOf = (await db.Subjects.AsNoTracking().Where(s => requestIds.Contains(s.RequestId))
                .Select(s => new { s.Id, s.RequestId, s.PhlNumber, s.OriginSubjectId }).ToListAsync(ct))
            .GroupBy(s => s.RequestId)
            .ToDictionary(g => g.Key, g => g.OrderBy(s => s.PhlNumber, StringComparer.Ordinal).ThenBy(s => s.Id).ToList());
        var onFile = (await db.ChargeLines.AsNoTracking().Where(c => requestIds.Contains(c.RequestId))
                .Select(c => new { c.RequestId, c.SubjectId, c.SectionCode, c.ChargeCode, c.Status, c.SourceType, c.SourceEventId }).ToListAsync(ct))
            .ToLookup(c => c.RequestId, c => new ChargeOnFile(c.SubjectId, c.SectionCode, c.ChargeCode, c.Status == ChargeLineStatus.Void,
                c.SourceType == ChargeSourceType.Event, c.SourceEventId));
        var movedIds = work.Select(x => x.SubjectId).Distinct().ToList();
        var events = (await db.TrackingEvents.AsNoTracking()
                .Where(e => e.EntityType == TrackedEntityType.Subject && movedIds.Contains(e.EntityId))
                .Select(e => new { e.Id, e.EntityId, e.ToAreaCode, e.IsRedo, e.ProcedureCode, e.Units }).ToListAsync(ct))
            .ToLookup(e => e.EntityId, e =>
            {
                // An investigator's recut: marked by its procedure code, not just PHL.exe's redo flag.
                var recut = e.IsRedo && e.ProcedureCode == WorkCharges.RecutProcedureCode;
                return new LineEvent(e.Id, e.ToAreaCode, recut, recut ? e.Units : null);
            });

        // Blocks the necropsy made: for the request that made them (the first request, when it embeds) and the animal's own line.
        var blockLineIds = work
            .Where(x => requests[x.RequestId] is var r && r.FollowOfRequestId is null && r.Areas.Contains("EMBED", StringComparer.OrdinalIgnoreCase))
            .Select(x => x.SubjectId).Distinct().ToList();
        var necropsies = (await db.Necropsies.AsNoTracking().Where(n => blockLineIds.Contains(n.SubjectId))
                .Select(n => new { n.Id, n.SubjectId, n.Status, Organs = n.Organs.Select(o => new { o.BlockCode, o.NotCollected }).ToList() })
                .ToListAsync(ct))
            .GroupBy(n => n.SubjectId)
            .ToDictionary(g => g.Key, g => g.OrderByDescending(n => n.Status == NecropsyStatus.Approved).ThenByDescending(n => n.Id).First());

        var projectIds = requests.Values.Where(r => r.ProjectId is not null).Select(r => r.ProjectId!.Value).Distinct().ToList();
        var projects = projectIds.Count == 0
            ? new Dictionary<int, (bool IsActive, bool AllowCharges)>()
            : (await db.Projects.AsNoTracking().Where(p => projectIds.Contains(p.Id)).Select(p => new { p.Id, p.IsActive, p.AllowCharges }).ToListAsync(ct))
                .ToDictionary(p => p.Id, p => (p.IsActive, p.AllowCharges));

        var today = DateOnly.FromDateTime(DateTime.Now);
        var made = new List<Made>();
        foreach (var move in work)
        {
            var r = requests[move.RequestId];
            if (!linesOf.TryGetValue(move.RequestId, out var all)) continue;
            var index = all.FindIndex(x => x.Id == move.SubjectId);
            if (index < 0) continue;
            int? blocks = all[index].OriginSubjectId is null && necropsies.TryGetValue(move.SubjectId, out var nec)
                ? WorkCharges.BlocksMade(nec.Status, nec.Organs.Select(o => (o.BlockCode, o.NotCollected)))
                : null;
            var plan = WorkCharges.PlanFor(
                new WorkMove(move.SubjectId, move.PhlNumber, r.RequestNumber, move.From, move.To, move.EventId, r.Areas,
                    estimates[move.RequestId].ToList(), RequestTypePlans.For(r.RequestTypeCode).Lines, all.Count, index, blocks,
                    onFile[move.RequestId].ToList(), events[move.SubjectId].ToList()),
                order, CodeOf, AreaName, SectionName);
            foreach (var message in plan.Skipped) skip(move.RequestId, message);

            var project = r.ProjectId is int pid && projects.TryGetValue(pid, out var p) ? p : (IsActive: true, AllowCharges: true);
            var billing = new RequestBillingContext(move.RequestId, r.ChargeType, project.IsActive, project.AllowCharges);
            foreach (var c in plan.Charges)
            {
                try
                {
                    var line = ChargeCalculator.Create(new NewCharge(c.Section, c.ChargeCode, today, c.Units, c.Description, move.SubjectId),
                        billing, catalog, enteredByUserId, DateTime.UtcNow, ChargeSourceType.Event, c.SourceEventId);
                    db.ChargeLines.Add(line);
                    made.Add(new Made(move.RequestId, move.SubjectId, line.ChargeCode, line.Units, line.Amount));
                }
                catch (DomainException ex)
                {
                    skip(move.RequestId, $"{c.ChargeCode} could not be charged on {r.RequestNumber}: {ex.Message} It was not charged; charge it by hand once that is put right.");
                }
            }
        }
        return made;
    }

    private static List<CodeTotal> ByCode(IEnumerable<Made> made) =>
        made.GroupBy(m => m.ChargeCode, StringComparer.OrdinalIgnoreCase)
            .Select(g => new CodeTotal(g.Key, g.Sum(m => m.Units), Money.Round(g.Sum(m => m.Amount)), g.Select(m => m.SubjectId).Distinct().Count()))
            .OrderBy(c => c.ChargeCode, StringComparer.Ordinal)
            .ToList();
}
