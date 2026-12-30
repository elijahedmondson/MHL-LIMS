using MhlLims.Domain.Core;
using MhlLims.Domain.Printing;
using MhlLims.Domain.Tracking;
using MhlLims.Infrastructure.Data;
using Microsoft.EntityFrameworkCore;

namespace MhlLims.Infrastructure.Services;

/// <summary>A request's tracking form. <paramref name="LeftOff"/>: cancelled MHL numbers, which are not printed.</summary>
public sealed record TrackingForm(int RequestId, bool IsLegacy, TrackingSheet Sheet, int LeftOff);

/// <summary>
/// What New request prints (part 3): the MHL Request Tracking Form and the request and jar labels, for any request,
/// new or migrated. Read-only. Layout rules: <see cref="TrackingSheets"/>, <see cref="RequestLabels"/>.
/// </summary>
public sealed class RequestPrintService(IDbContextFactory<LimsDbContext> factory)
{
    public async Task<TrackingForm?> TrackingFormAsync(int requestId, CancellationToken ct = default)
    {
        await using var db = await factory.CreateDbContextAsync(ct);
        var loaded = await LoadAsync(db, requestId, ct);
        if (loaded is null) return null;
        var (r, lines, animals, leftOff) = loaded;

        var lab = await db.Labs.AsNoTracking().Where(x => x.Code == r.LabCode).Select(x => x.Name).FirstOrDefaultAsync(ct);
        var type = await db.RequestTypes.AsNoTracking().Where(t => t.Code == r.RequestTypeCode)
            .Select(t => new { t.Name, t.TurnaroundDays }).FirstOrDefaultAsync(ct);
        var species = r.SpeciesCode is null ? null
            : await db.SpeciesCodes.AsNoTracking().Where(s => s.Code == r.SpeciesCode).Select(s => s.Name).FirstOrDefaultAsync(ct);

        // Pathologists: the one assigned to the request, then those of its animals' cases (kept on each animal's first
        // line: the case's pathologist, else whoever it is assigned to; migrated cases have only the pathologist), then
        // the study's; failing all of them, the one asked for on an IHC request made with it.
        var animalLineIds = lines.Select(s => s.OriginSubjectId ?? s.Id).Distinct().ToList();
        var pathologistIds = new List<int>();
        if (r.AssignedPathologistUserId is int assigned) pathologistIds.Add(assigned);
        pathologistIds.AddRange(await db.PathologyCases.AsNoTracking()
            .Where(c => animalLineIds.Contains(c.SubjectId) && (c.PathologistUserId != null || c.AssignedToUserId != null))
            .Select(c => (c.PathologistUserId ?? c.AssignedToUserId)!.Value).Distinct().ToListAsync(ct));
        if (pathologistIds.Count == 0 && r.Study?.PathologistUserId is int studyPathologist) pathologistIds.Add(studyPathologist);
        var ihc = await db.IhcRequests.AsNoTracking().Where(i => i.LimsRequestId == r.Id)
            .OrderBy(i => i.RequestNumber).Select(i => new { i.RequestNumber, i.PathologistUserId }).ToListAsync(ct);
        if (pathologistIds.Count == 0) pathologistIds.AddRange(ihc.Where(i => i.PathologistUserId is not null).Select(i => i.PathologistUserId!.Value));
        pathologistIds = pathologistIds.Distinct().ToList();

        // Tracking history of this request's lines, for "fill in work already recorded".
        var lineIds = lines.Select(s => s.Id).ToList();
        var events = await db.TrackingEvents.AsNoTracking()
            .Where(e => e.EntityType == TrackedEntityType.Subject && lineIds.Contains(e.EntityId))
            .OrderBy(e => e.PerformedAt).ThenBy(e => e.Id)
            .Select(e => new { e.EntityId, e.FromAreaCode, e.ToAreaCode, e.PerformedAt, e.PerformedByUserId })
            .ToListAsync(ct);

        var userIds = events.Select(e => e.PerformedByUserId).Concat(pathologistIds).Distinct().ToList();
        var users = userIds.Count == 0
            ? new Dictionary<int, AppUser>()
            : await db.Users.AsNoTracking().Where(u => userIds.Contains(u.Id)).ToDictionaryAsync(u => u.Id, ct);
        var areaOrder = await db.WorkAreas.AsNoTracking().ToDictionaryAsync(a => a.Code, a => a.SortOrder, StringComparer.OrdinalIgnoreCase, ct);
        var estimate = await db.EstimateLines.AsNoTracking().Where(e => e.RequestId == r.Id).SumAsync(e => (decimal?)e.Amount, ct) ?? 0m;

        var pathologists = string.Join(", ", pathologistIds.Select(id => users.TryGetValue(id, out var u) ? PersonName(u) : null)
            .Where(n => !string.IsNullOrWhiteSpace(n)).Distinct());
        var header = new TrackingSheetHeader(
            LabName: string.IsNullOrWhiteSpace(lab) ? r.LabCode : lab,
            RequestNumber: r.RequestNumber, RequestTypeCode: r.RequestTypeCode, RequestTypeName: type?.Name,
            Investigator: r.Investigator?.DisplayName ?? "(unknown)",
            TissueDisposition: r.TissueDisposition, Fixative: r.FixativeCode, Species: species ?? r.SpeciesCode,
            Contact: r.AssignedTo, Pathologist: pathologists.Length == 0 ? null : pathologists,
            ZapNumber: r.Study?.ZapNumber, StudyTitle: r.Study?.Title, AcucProtocol: r.Study?.AcucProtocol,
            IhcRequestNumber: ihc.Count == 0 ? null : string.Join(", ", ihc.Select(i => i.RequestNumber)),
            Received: r.ReceivedDate, Due: r.DueDate, ChargeType: $"{(char)r.ChargeType}",
            TurnaroundDays: TrackingSheets.TurnaroundDays(type?.TurnaroundDays, r.DefaultPriorityCode),
            Description: r.Description, NasNumber: r.NasRequest?.RequestDisplayId, ApprovedBudget: r.NasRequest?.AuthorizedAmount,
            EstimatedCost: estimate, PrintedOn: DateOnly.FromDateTime(DateTime.Now));

        var moves = events.Select(e => new SheetMove(e.EntityId, e.FromAreaCode, e.ToAreaCode, e.PerformedAt,
            users.TryGetValue(e.PerformedByUserId, out var u) && !string.IsNullOrWhiteSpace(u.Initials) ? u.Initials : "?"));
        var sheet = TrackingSheets.Build(header, r.Areas.Select(a => a.AreaCode), animals, moves, areaOrder);
        return new TrackingForm(r.Id, r.IsLegacy, sheet, leftOff);
    }

    public async Task<RequestLabelSet?> LabelsAsync(int requestId, CancellationToken ct = default)
    {
        await using var db = await factory.CreateDbContextAsync(ct);
        var loaded = await LoadAsync(db, requestId, ct);
        if (loaded is null) return null;
        var (r, _, animals, leftOff) = loaded;
        var investigator = r.Investigator is null ? "(UNKNOWN)" : RequestLabels.InvestigatorText(r.Investigator.LastName, r.Investigator.FirstName, r.Investigator.Title);
        var study = r.Study?.ZapNumber;
        var requestLabel = RequestLabels.ForRequest(r.RequestNumber, study, investigator, r.FixativeCode, r.TissueDisposition, animals.Count);
        var jars = animals.Select(a => RequestLabels.ForAnimal(a, r.RequestNumber, study, investigator, r.FixativeCode, r.TissueDisposition)).ToList();
        return new RequestLabelSet(r.Id, r.RequestNumber, requestLabel, jars, leftOff);
    }

    // ---------- shared ----------

    private sealed record Loaded(Request Request, IReadOnlyList<Subject> Lines, IReadOnlyList<PrintAnimal> Animals, int LeftOff);

    /// <summary>
    /// The request and its MHL numbers as printed: cancelled lines left off; on a follow-on line, the animal ID, sex and
    /// group come from the animal's first line where its own are blank (migration keeps them there only).
    /// </summary>
    private static async Task<Loaded?> LoadAsync(LimsDbContext db, int requestId, CancellationToken ct)
    {
        var r = await db.Requests.AsNoTracking()
            .Include(x => x.Investigator)
            .Include(x => x.NasRequest)
            .Include(x => x.Study)
            .Include(x => x.Subjects)
            .Include(x => x.Areas)
            .AsSplitQuery()
            .FirstOrDefaultAsync(x => x.Id == requestId, ct);
        if (r is null) return null;

        var lines = r.Subjects.Where(s => s.Status != SubjectStatus.Cancelled).ToList();
        var originIds = lines.Where(s => s.OriginSubjectId is not null).Select(s => s.OriginSubjectId!.Value).Distinct().ToList();
        var origins = originIds.Count == 0
            ? new Dictionary<int, (string? AnimalNumber, string? Sex, int? GroupId)>()
            : (await db.Subjects.AsNoTracking().Where(x => originIds.Contains(x.Id))
                    .Select(x => new { x.Id, x.AnimalNumber, x.Sex, x.GroupId }).ToListAsync(ct))
                .ToDictionary(x => x.Id, x => (x.AnimalNumber, x.Sex, x.GroupId));

        (string? AnimalNumber, string? Sex, int? GroupId) OriginOf(Subject s) =>
            s.OriginSubjectId is int oid && origins.TryGetValue(oid, out var o) ? o : default;

        var groupIds = lines.Select(s => s.GroupId ?? OriginOf(s).GroupId).Where(g => g is not null).Select(g => g!.Value).Distinct().ToList();
        var groupCodes = groupIds.Count == 0
            ? new Dictionary<int, string>()
            : await db.StudyGroups.AsNoTracking().Where(g => groupIds.Contains(g.Id)).ToDictionaryAsync(g => g.Id, g => g.GroupCode, ct);
        var restrictedTypes = (await db.SubjectTypes.AsNoTracking().Where(t => t.IsRestrictedAccess).Select(t => t.Code).ToListAsync(ct))
            .ToHashSet(StringComparer.OrdinalIgnoreCase);

        var animals = lines
            .OrderBy(s => s.PhlNumber, StringComparer.Ordinal)
            .Select(s =>
            {
                var o = OriginOf(s);
                var groupId = s.GroupId ?? o.GroupId;
                return new PrintAnimal(s.Id, s.PhlNumber, s.AnimalNumber ?? o.AnimalNumber,
                    groupId is int g && groupCodes.TryGetValue(g, out var code) ? code : null,
                    s.Sex ?? o.Sex, restrictedTypes.Contains(s.SubjectTypeCode), s.PriorityCode);
            })
            .ToList();
        return new Loaded(r, lines, animals, r.Subjects.Count - lines.Count);
    }

    private static string PersonName(AppUser u) =>
        u.IsLegacy || string.IsNullOrWhiteSpace(u.DisplayName) ? u.Initials : u.DisplayName;
}
