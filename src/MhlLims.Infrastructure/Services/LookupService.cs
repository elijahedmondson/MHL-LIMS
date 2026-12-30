using MhlLims.Domain.Billing;
using MhlLims.Domain.Common;
using MhlLims.Domain.Core;
using MhlLims.Domain.Pathology;
using MhlLims.Domain.Tracking;
using MhlLims.Infrastructure.Data;
using Microsoft.EntityFrameworkCore;

namespace MhlLims.Infrastructure.Services;

public sealed record LookupHit(
    int RequestId, string RequestNumber, string Investigator, string? NasNumber, string? ZapNumber,
    string Status, DateOnly ReceivedDate, string MatchedOn, bool IsLegacy);

public sealed record RequestSummary(int RequestId, string RequestNumber, string LabCode, string Status, DateOnly ReceivedDate);

public sealed record SubjectRow(
    int SubjectId, string PhlNumber, string? AnimalNumber, string? GroupCode, string? Sex, string Priority, string Status,
    string? CurrentArea, string? CurrentAreaName, DateTime? ArrivedAt,
    bool IsFollowOnLine, DateOnly? NecropsyDate, string? NecropsyStatus, string? PathologyStatus, int Diagnoses);

/// <summary>Charges of one billing section, not counting void lines. NotReleased = pending or approved.</summary>
public sealed record SectionCharges(string SectionCode, int Lines, decimal Amount, decimal Released, decimal NotReleased);

public sealed record RequestDetail(
    int RequestId, string RequestNumber, string LabCode, string RequestType, string? RequestTypeName, string Status, bool IsLegacy,
    string ChargeType, DateOnly ReceivedDate, DateOnly? DueDate, DateOnly? CompletedDate, string? Description,
    string? SpeciesCode, string? FixativeCode, string? TissueDisposition,
    string Investigator, string? InvestigatorEmail,
    string? NasNumber, decimal? NasAuthorized, decimal? NasEstimated, string? NasStatus, decimal? NasChargedAllRequests, int NasRequestCount,
    string? ProjectNumber, string? ZapNumber, string? StudyTitle,
    IReadOnlyList<string> Areas,
    RequestSummary? FollowOf, IReadOnlyList<RequestSummary> FollowOns,
    IReadOnlyList<SubjectRow> Subjects,
    IReadOnlyList<SectionCharges> Charges,
    decimal ChargedTotal,
    decimal EstimateTotal,
    string? AssignedTo = null,
    IReadOnlyList<string>? AreaCodes = null,
    RequestChargeType ChargeTypeCode = RequestChargeType.Charge);

/// <summary>One request line for the same animal (the first line, and any follow-on or copied lines).</summary>
public sealed record AnimalLine(int SubjectId, int RequestId, string RequestNumber, string LabCode, string RequestStatus,
    string Priority, string? CurrentArea, DateTime? ArrivedAt, bool IsAnimalRecordLine);

public sealed record TrackingRow(DateTime PerformedAt, string RequestNumber, string? FromArea, string ToArea, string ToAreaName,
    string By, decimal? Units, string? ProcedureCode, bool IsRedo, string? Comment);

public sealed record NecropsyOrganRow(int Sequence, string Organ, string? Block, decimal? WeightG, bool NotCollected, string? Observations,
    IReadOnlyList<string> Findings);

public sealed record NecropsyView(DateOnly Date, string Status, string Protocol, string Prosector, string Fate, string? Condition,
    decimal? BodyWeightG, string? Perfusion, bool IsPartial, string? Observations, IReadOnlyList<NecropsyOrganRow> Organs);

public sealed record PathologyTissueRow(int Sequence, string Organ, string? Block, string Result, string? Comment, bool RecutRequested,
    IReadOnlyList<string> Diagnoses);

public sealed record PathologyView(string Status, int Version, DateTime? SignedAt, string? SignedBy, string? CauseOfDeath,
    string? PathologistComment, int SlidesRead, IReadOnlyList<PathologyTissueRow> Tissues);

public sealed record ChargeRow(DateOnly Date, string RequestNumber, string SectionCode, string ChargeCode, string? Description,
    decimal Units, decimal UnitPrice, decimal Amount, string Status, string Source);

public sealed record SubjectDetail(
    int SubjectId, string PhlNumber, string? AnimalNumber, string? AltId, string SubjectType, string? Species, string? Sex, string? Genotype,
    DateOnly? BirthDate, DateOnly? DeathDate, string Status, bool IsLegacy,
    int RequestId, string RequestNumber, string Investigator,
    string? ZapNumber, string? StudyTitle, string? GroupCode, string? GroupName,
    IReadOnlyList<AnimalLine> Lines,
    IReadOnlyList<TrackingRow> Tracking,
    NecropsyView? Necropsy,
    PathologyView? Pathology,
    IReadOnlyList<ChargeRow> Charges,
    string? Strain = null, string? Cage = null, string? Age = null, string? Notes = null, DateOnly? RequestedNecropsyDate = null, string? TissuesWanted = null);

/// <summary>
/// The unified lookup: find a request by request number, MHL#, animal number, ZAP#, NAS# or investigator, then show
/// everything about it on one page, and everything about one animal on another. Read-only.
/// <para>Animal records (necropsy, pathology) belong to the animal, not to one request: a follow-on request's line for
/// the same MHL# points at the first line through Subject.OriginSubjectId, and the records hang off that first line.</para>
/// </summary>
public sealed class LookupService(LimsDbContext db)
{
    public async Task<IReadOnlyList<LookupHit>> SearchAsync(string term, int maxResults = 50, CancellationToken ct = default)
    {
        term = (term ?? string.Empty).Trim();
        if (term.Length < 2) return [];
        var upper = term.ToUpperInvariant();
        var matches = new Dictionary<int, string>();

        void Add(int requestId, string matchedOn) => matches.TryAdd(requestId, matchedOn);

        foreach (var r in await db.Requests.AsNoTracking()
                     .Where(r => r.RequestNumber.StartsWith(upper))
                     .OrderBy(r => r.RequestNumber)
                     .Select(r => new { r.Id, r.RequestNumber }).Take(maxResults).ToListAsync(ct))
            Add(r.Id, $"Request {r.RequestNumber}");

        foreach (var s in await db.Subjects.AsNoTracking()
                     .Where(s => s.PhlNumber.StartsWith(upper))
                     .OrderBy(s => s.PhlNumber)
                     .Select(s => new { s.RequestId, s.PhlNumber }).Take(maxResults).ToListAsync(ct))
            Add(s.RequestId, $"MHL# {s.PhlNumber}");

        foreach (var s in await db.Subjects.AsNoTracking()
                     .Where(s => s.AnimalNumber == term)
                     .Select(s => new { s.RequestId, s.AnimalNumber }).Take(maxResults).ToListAsync(ct))
            Add(s.RequestId, $"Animal {s.AnimalNumber}");

        foreach (var r in await db.Requests.AsNoTracking()
                     .Where(r => r.Study != null && r.Study.ZapNumber == upper)
                     .Select(r => r.Id).Take(maxResults).ToListAsync(ct))
            Add(r, $"ZAP# {upper}");

        foreach (var r in await db.Requests.AsNoTracking()
                     .Where(r => r.NasRequest != null && r.NasRequest.RequestDisplayId == upper)
                     .Select(r => r.Id).Take(maxResults).ToListAsync(ct))
            Add(r, $"NAS# {upper}");

        foreach (var r in await db.Requests.AsNoTracking()
                     .Where(r => r.Investigator != null && r.Investigator.LastName.StartsWith(term))
                     .OrderByDescending(r => r.ReceivedDate)
                     .Select(r => new { r.Id, r.Investigator!.LastName }).Take(maxResults).ToListAsync(ct))
            Add(r.Id, $"Investigator {r.LastName}");

        if (matches.Count == 0) return [];
        var ids = matches.Keys.Take(maxResults).ToList();
        var rows = await db.Requests.AsNoTracking()
            .Where(r => ids.Contains(r.Id))
            .Select(r => new
            {
                r.Id, r.RequestNumber, r.Status, r.ReceivedDate, r.IsLegacy,
                InvLast = r.Investigator!.LastName, InvFirst = r.Investigator.FirstName,
                Nas = r.NasRequest != null ? r.NasRequest.RequestDisplayId : null,
                Zap = r.Study != null ? r.Study.ZapNumber : null,
            })
            .ToListAsync(ct);

        return rows
            .OrderByDescending(r => r.ReceivedDate).ThenBy(r => r.RequestNumber, StringComparer.Ordinal)
            .Select(r => new LookupHit(r.Id, r.RequestNumber,
                string.IsNullOrWhiteSpace(r.InvFirst) ? r.InvLast : $"{r.InvLast}, {r.InvFirst}",
                r.Nas, r.Zap, r.Status.ToString(), r.ReceivedDate, matches[r.Id], r.IsLegacy))
            .ToList();
    }

    public async Task<RequestDetail?> GetRequestDetailAsync(int requestId, CancellationToken ct = default)
    {
        var r = await db.Requests.AsNoTracking()
            .Include(x => x.Investigator)
            .Include(x => x.NasRequest)
            .Include(x => x.Project)
            .Include(x => x.Study)
            .Include(x => x.Subjects)
            .Include(x => x.Areas)
            .AsSplitQuery()
            .FirstOrDefaultAsync(x => x.Id == requestId, ct);
        if (r is null) return null;

        var areaNames = await AreaNamesAsync(ct);
        var typeName = await db.RequestTypes.AsNoTracking().Where(t => t.Code == r.RequestTypeCode).Select(t => t.Name).FirstOrDefaultAsync(ct);

        var subjects = await SubjectRowsAsync(r.Subjects, areaNames, ct);

        var charges = await db.ChargeLines.AsNoTracking()
            .Where(c => c.RequestId == requestId && c.Status != ChargeLineStatus.Void)
            .Select(c => new { c.SectionCode, c.Units, c.UnitPrice, c.Status })
            .ToListAsync(ct);
        var bySection = charges
            .GroupBy(c => c.SectionCode)
            .Select(g => new SectionCharges(g.Key, g.Count(),
                g.Sum(c => Money.Amount(c.Units, c.UnitPrice)),
                g.Where(c => c.Status == ChargeLineStatus.Released).Sum(c => Money.Amount(c.Units, c.UnitPrice)),
                g.Where(c => c.Status != ChargeLineStatus.Released).Sum(c => Money.Amount(c.Units, c.UnitPrice))))
            .OrderBy(s => s.SectionCode, StringComparer.Ordinal)
            .ToList();

        var estimateTotal = await db.EstimateLines.AsNoTracking().Where(e => e.RequestId == requestId).SumAsync(e => (decimal?)e.Amount, ct) ?? 0m;

        // One NAS request often funds several requests: what is left is the authorization less all of their charges.
        decimal? nasCharged = null;
        var nasRequests = 0;
        if (r.NasRequestId is int nasId)
        {
            var nasRequestIds = await db.Requests.AsNoTracking().Where(x => x.NasRequestId == nasId).Select(x => x.Id).ToListAsync(ct);
            nasRequests = nasRequestIds.Count;
            var nasLines = await db.ChargeLines.AsNoTracking()
                .Where(c => nasRequestIds.Contains(c.RequestId) && c.Status != ChargeLineStatus.Void)
                .Select(c => new { c.Units, c.UnitPrice })
                .ToListAsync(ct);
            nasCharged = nasLines.Sum(c => Money.Amount(c.Units, c.UnitPrice));
        }

        // Follow-on family: every follow-on points at the first request (chains are flattened).
        var rootId = r.FollowOfRequestId ?? r.Id;
        var familyRows = await db.Requests.AsNoTracking()
            .Where(x => x.Id == rootId || x.FollowOfRequestId == rootId)
            .Select(x => new { x.Id, x.RequestNumber, x.LabCode, x.Status, x.ReceivedDate })
            .ToListAsync(ct);
        var family = familyRows.Select(x => new RequestSummary(x.Id, x.RequestNumber, x.LabCode, x.Status.ToString(), x.ReceivedDate)).ToList();
        var followOf = r.FollowOfRequestId is null ? null : family.FirstOrDefault(x => x.RequestId == rootId);
        var followOns = family.Where(x => x.RequestId != rootId)
            .OrderBy(x => x.RequestNumber, StringComparer.Ordinal).ThenBy(x => x.LabCode, StringComparer.Ordinal).ToList();

        var areas = r.Areas.Select(a => a.AreaCode).Distinct()
            .Select(code => (Code: code, Sort: areaNames.TryGetValue(code, out var a) ? a.SortOrder : int.MaxValue))
            .OrderBy(a => a.Sort).ThenBy(a => a.Code, StringComparer.Ordinal)
            .Select(a => $"{a.Code} ({AreaName(areaNames, a.Code)})")
            .ToList();

        return new RequestDetail(
            r.Id, r.RequestNumber, r.LabCode, r.RequestTypeCode, typeName, r.Status.ToString(), r.IsLegacy,
            ChargeTypeText(r.ChargeType), r.ReceivedDate, r.DueDate, r.CompletedDate, r.Description,
            r.SpeciesCode, r.FixativeCode, r.TissueDisposition,
            r.Investigator?.DisplayName ?? "(unknown)", r.Investigator?.Email,
            r.NasRequest?.RequestDisplayId, r.NasRequest?.AuthorizedAmount, r.NasRequest?.TotalEstimatedCost, r.NasRequest?.RequestStatus,
            nasCharged, nasRequests,
            r.Project?.CostpointProjectId, r.Study?.ZapNumber, r.Study?.Title,
            areas, followOf, followOns,
            subjects, bySection, bySection.Sum(s => s.Amount), estimateTotal, r.AssignedTo,
            r.Areas.Select(a => a.AreaCode.ToUpperInvariant()).Distinct().ToList(), r.ChargeType);
    }

    /// <summary>A request's MHL number lines as the request page lists them (for the part of the page that moves them).</summary>
    public async Task<IReadOnlyList<SubjectRow>> GetSubjectRowsAsync(int requestId, CancellationToken ct = default)
    {
        var lines = await db.Subjects.AsNoTracking().Where(s => s.RequestId == requestId).ToListAsync(ct);
        return await SubjectRowsAsync(lines, await AreaNamesAsync(ct), ct);
    }

    private async Task<List<SubjectRow>> SubjectRowsAsync(IReadOnlyCollection<Subject> lines, Dictionary<string, WorkArea> areaNames, CancellationToken ct)
    {
        // Groups: migration copies the first line's study and group onto follow-on lines, so each line's own GroupId is right.
        var groupIds = lines.Where(s => s.GroupId is not null).Select(s => s.GroupId!.Value).Distinct().ToList();
        var groupCodes = groupIds.Count == 0
            ? new Dictionary<int, string>()
            : await db.StudyGroups.AsNoTracking().Where(g => groupIds.Contains(g.Id)).ToDictionaryAsync(g => g.Id, g => g.GroupCode, ct);

        // Latest tracking event per line = where it is now.
        var current = await CurrentAreasAsync(lines.Select(s => s.Id).ToList(), ct);

        // Animal records live on the animal's first line, and so do its details (animal number, sex): migration writes
        // them there only. Follow-on lines show the first line's values where their own are blank.
        var animalIds = lines.Select(AnimalLineId).Distinct().ToList();
        var originIds = lines.Where(s => s.OriginSubjectId is not null).Select(s => s.OriginSubjectId!.Value).Distinct().ToList();
        var origins = originIds.Count == 0
            ? new Dictionary<int, (string? AnimalNumber, string? Sex)>()
            : (await db.Subjects.AsNoTracking().Where(x => originIds.Contains(x.Id))
                    .Select(x => new { x.Id, x.AnimalNumber, x.Sex }).ToListAsync(ct))
                .ToDictionary(x => x.Id, x => (x.AnimalNumber, x.Sex));
        var necropsies = await db.Necropsies.AsNoTracking()
            .Where(n => animalIds.Contains(n.SubjectId))
            .Select(n => new { n.SubjectId, n.NecropsyDate, n.Status })
            .ToListAsync(ct);
        var necropsyBy = necropsies.GroupBy(n => n.SubjectId).ToDictionary(g => g.Key, g => g.First());
        var cases = await db.PathologyCases.AsNoTracking()
            .Where(c => animalIds.Contains(c.SubjectId))
            .Select(c => new { c.SubjectId, c.Status, Diagnoses = c.Tissues.SelectMany(t => t.Diagnoses).Count() })
            .ToListAsync(ct);
        var caseBy = cases.GroupBy(c => c.SubjectId).ToDictionary(g => g.Key, g => g.First());

        var subjects = lines
            .OrderBy(s => s.PhlNumber, StringComparer.Ordinal)
            .Select(s =>
            {
                current.TryGetValue(s.Id, out var loc);
                var animalId = AnimalLineId(s);
                necropsyBy.TryGetValue(animalId, out var nec);
                caseBy.TryGetValue(animalId, out var pc);
                string? group = s.GroupId is int gid && groupCodes.TryGetValue(gid, out var code) ? code : null;
                var origin = s.OriginSubjectId is int oid && origins.TryGetValue(oid, out var o) ? o : default;
                return new SubjectRow(s.Id, s.PhlNumber, s.AnimalNumber ?? origin.AnimalNumber, group, s.Sex ?? origin.Sex,
                    s.PriorityCode, s.Status.ToString(),
                    loc?.ToAreaCode, loc is null ? null : AreaName(areaNames, loc.ToAreaCode), loc?.PerformedAt,
                    s.OriginSubjectId is not null, nec?.NecropsyDate, nec?.Status.ToString(), pc?.Status.ToString(), pc?.Diagnoses ?? 0);
            })
            .ToList();

        return subjects;
    }

    public async Task<SubjectDetail?> GetSubjectDetailAsync(int subjectId, CancellationToken ct = default)
    {
        var s = await db.Subjects.AsNoTracking()
            .Include(x => x.Request).ThenInclude(r => r!.Investigator)
            .FirstOrDefaultAsync(x => x.Id == subjectId, ct);
        if (s?.Request is null) return null;

        var areaNames = await AreaNamesAsync(ct);
        var animalId = AnimalLineId(s);
        // The animal's details (number, sex, genotype, dates) are on its first line; a follow-on line's own are often blank.
        var first = s.OriginSubjectId is null ? s : await db.Subjects.AsNoTracking().FirstOrDefaultAsync(x => x.Id == animalId, ct) ?? s;

        var lineRows = await db.Subjects.AsNoTracking()
            .Where(x => x.Id == animalId || x.OriginSubjectId == animalId)
            .Select(x => new
            {
                x.Id, x.RequestId, x.PriorityCode,
                RequestNumber = x.Request!.RequestNumber, x.Request.LabCode, RequestStatus = x.Request.Status, x.Request.ReceivedDate,
            })
            .ToListAsync(ct);
        if (!lineRows.Any(l => l.Id == s.Id))   // should not happen; keep this line visible whatever the data says
            lineRows.Add(new { s.Id, s.RequestId, s.PriorityCode, RequestNumber = s.Request.RequestNumber, s.Request.LabCode, RequestStatus = s.Request.Status, s.Request.ReceivedDate });
        var lineIds = lineRows.Select(l => l.Id).ToList();
        var requestIds = lineRows.Select(l => l.RequestId).Distinct().ToList();
        var requestNumber = lineRows.GroupBy(l => l.RequestId).ToDictionary(g => g.Key, g => g.First().RequestNumber);
        string NumberOf(int requestId) => requestNumber.TryGetValue(requestId, out var n) ? n : requestId.ToString(System.Globalization.CultureInfo.InvariantCulture);

        var events = await db.TrackingEvents.AsNoTracking()
            .Where(e => e.EntityType == TrackedEntityType.Subject && lineIds.Contains(e.EntityId))
            .OrderBy(e => e.PerformedAt).ThenBy(e => e.Id)
            .ToListAsync(ct);
        var current = events.GroupBy(e => e.EntityId)
            .ToDictionary(g => g.Key, g => g.OrderByDescending(e => e.PerformedAt).ThenByDescending(e => e.Id).First());

        // Necropsy and pathology: normally on the animal's first line; take another line's only if the first has none.
        var necropsies = await db.Necropsies.AsNoTracking()
            .Where(n => lineIds.Contains(n.SubjectId))
            .Include(n => n.Organs).ThenInclude(o => o.Findings)
            .AsSplitQuery()
            .ToListAsync(ct);
        var necropsy = necropsies.OrderBy(n => n.SubjectId == animalId ? 0 : 1).ThenBy(n => n.Id).FirstOrDefault();
        var cases = await db.PathologyCases.AsNoTracking()
            .Where(c => lineIds.Contains(c.SubjectId))
            .Include(c => c.Tissues).ThenInclude(t => t.Diagnoses)
            .AsSplitQuery()
            .ToListAsync(ct);
        var pathologyCase = cases.OrderBy(c => c.SubjectId == animalId ? 0 : 1).ThenBy(c => c.Id).FirstOrDefault();

        var userIds = events.Select(e => e.PerformedByUserId).ToList();
        if (pathologyCase?.SignedByUserId is int signer) userIds.Add(signer);
        userIds = userIds.Distinct().ToList();
        var users = userIds.Count == 0
            ? new Dictionary<int, AppUser>()
            : await db.Users.AsNoTracking().Where(u => userIds.Contains(u.Id)).ToDictionaryAsync(u => u.Id, ct);

        var tracking = events.Select(e => new TrackingRow(
                e.PerformedAt, NumberOf(e.RequestId), e.FromAreaCode, e.ToAreaCode, AreaName(areaNames, e.ToAreaCode),
                users.TryGetValue(e.PerformedByUserId, out var u) ? UserText(u) : $"user {e.PerformedByUserId}",
                e.Units, e.ProcedureCode, e.IsRedo, e.Comment))
            .ToList();

        NecropsyView? necropsyView = null;
        if (necropsy is not null)
        {
            var protocol = await db.NecropsyProtocols.AsNoTracking().Where(p => p.Id == necropsy.ProtocolId).Select(p => p.Name).FirstOrDefaultAsync(ct);
            necropsyView = new NecropsyView(
                necropsy.NecropsyDate, necropsy.Status.ToString(), protocol ?? $"protocol {necropsy.ProtocolId}",
                necropsy.ProsectorInitials, necropsy.Fate, necropsy.Condition, necropsy.BodyWeightG, necropsy.Perfusion?.ToString(),
                necropsy.IsPartial, necropsy.Observations,
                necropsy.Organs.OrderBy(o => o.Sequence)
                    .Select(o => new NecropsyOrganRow(o.Sequence, o.OrganCode, o.BlockCode, o.WeightG, o.NotCollected, o.Observations,
                        o.Findings.OrderBy(f => f.Id).Select(f => f.Text()).ToList()))
                    .ToList());
        }

        PathologyView? pathologyView = null;
        if (pathologyCase is not null)
        {
            var allDx = pathologyCase.Tissues.SelectMany(t => t.Diagnoses).ToList();
            string? cause = null;
            if (pathologyCase.CauseOfDeathKind is CauseOfDeathKind kind)
            {
                var dx = pathologyCase.CauseOfDeathDiagnosisEntryId is int dxId ? allDx.FirstOrDefault(d => d.Id == dxId) : null;
                cause = kind switch
                {
                    CauseOfDeathKind.Diagnosis when dx is not null => dx.Term,
                    CauseOfDeathKind.Diagnosis => "a diagnosis (not linked)",
                    CauseOfDeathKind.Undetermined => "Undetermined",
                    _ => "Not applicable",
                };
            }
            if (!string.IsNullOrWhiteSpace(pathologyCase.CauseOfDeathComment))
                cause = cause is null ? pathologyCase.CauseOfDeathComment : $"{cause}. {pathologyCase.CauseOfDeathComment}";

            pathologyView = new PathologyView(
                pathologyCase.Status.ToString(), pathologyCase.Version, pathologyCase.SignedAt,
                pathologyCase.SignedByUserId is int by && users.TryGetValue(by, out var signedBy) ? UserText(signedBy) : null,
                cause, pathologyCase.PathologistComment, PathologyRules.SlidesRead(pathologyCase),
                pathologyCase.TissuesInOrder
                    .Select(t => new PathologyTissueRow(t.Sequence, t.OrganCode, t.BlockCode, ResultText(t.Result), t.Comment, t.RecutRequested,
                        t.DiagnosesInOrder.Select(PathologyRules.DiagnosisText).ToList()))
                    .ToList());
        }

        // Charges for this animal's lines. Filter by request first: ChargeLine is indexed by request, not by subject.
        var lineIdsN = lineIds.Select(i => (int?)i).ToList();
        var chargeLines = await db.ChargeLines.AsNoTracking()
            .Where(c => requestIds.Contains(c.RequestId) && lineIdsN.Contains(c.SubjectId))
            .OrderBy(c => c.ChargeDate).ThenBy(c => c.Id)
            .ToListAsync(ct);
        var charges = chargeLines.Select(c => new ChargeRow(c.ChargeDate, NumberOf(c.RequestId), c.SectionCode, c.ChargeCode, c.Description,
                c.Units, c.UnitPrice, Money.Amount(c.Units, c.UnitPrice), c.Status.ToString(), c.SourceType.ToString()))
            .ToList();

        var study = s.StudyId is int studyId
            ? await db.Studies.AsNoTracking().Where(x => x.Id == studyId).Select(x => new { x.ZapNumber, x.Title }).FirstOrDefaultAsync(ct)
            : null;
        var group = s.GroupId is int groupId
            ? await db.StudyGroups.AsNoTracking().Where(g => g.Id == groupId).Select(g => new { g.GroupCode, g.Name }).FirstOrDefaultAsync(ct)
            : null;

        var lines = lineRows
            .OrderBy(l => l.ReceivedDate).ThenBy(l => l.RequestNumber, StringComparer.Ordinal)
            .Select(l =>
            {
                current.TryGetValue(l.Id, out var loc);
                return new AnimalLine(l.Id, l.RequestId, l.RequestNumber, l.LabCode, l.RequestStatus.ToString(), l.PriorityCode,
                    loc?.ToAreaCode, loc?.PerformedAt, l.Id == animalId);
            })
            .ToList();

        return new SubjectDetail(
            s.Id, s.PhlNumber, s.AnimalNumber ?? first.AnimalNumber, s.AltId ?? first.AltId, s.SubjectTypeCode,
            s.SpeciesCode ?? first.SpeciesCode, s.Sex ?? first.Sex, s.Genotype ?? first.Genotype,
            s.BirthDate ?? first.BirthDate, s.DeathDate ?? first.DeathDate, s.Status.ToString(), s.IsLegacy,
            s.RequestId, s.Request.RequestNumber, s.Request.Investigator?.DisplayName ?? "(unknown)",
            study?.ZapNumber, study?.Title, group?.GroupCode, group?.Name,
            lines, tracking, necropsyView, pathologyView, charges,
            s.Strain ?? first.Strain, s.Cage ?? first.Cage, s.Age ?? first.Age, s.Notes ?? first.Notes,
            s.RequestedNecropsyDate ?? first.RequestedNecropsyDate, s.TissuesWanted ?? first.TissuesWanted);
    }

    // ---------- helpers ----------

    /// <summary>The line that holds the animal's records: the first line for its MHL#.</summary>
    private static int AnimalLineId(Subject s) => s.OriginSubjectId ?? s.Id;

    private async Task<Dictionary<string, WorkArea>> AreaNamesAsync(CancellationToken ct) =>
        await db.WorkAreas.AsNoTracking().ToDictionaryAsync(a => a.Code, StringComparer.OrdinalIgnoreCase, ct);

    private static string AreaName(Dictionary<string, WorkArea> areas, string code) =>
        areas.TryGetValue(code, out var a) && !string.IsNullOrWhiteSpace(a.Name) ? a.Name : code;

    private async Task<Dictionary<int, TrackingEvent>> CurrentAreasAsync(List<int> subjectIds, CancellationToken ct)
    {
        if (subjectIds.Count == 0) return new Dictionary<int, TrackingEvent>();
        var events = await db.TrackingEvents.AsNoTracking()
            .Where(e => e.EntityType == TrackedEntityType.Subject && subjectIds.Contains(e.EntityId))
            .ToListAsync(ct);
        return events.GroupBy(e => e.EntityId)
            .ToDictionary(g => g.Key, g => g.OrderByDescending(e => e.PerformedAt).ThenByDescending(e => e.Id).First());
    }

    private static string UserText(AppUser u) =>
        u.IsLegacy || string.IsNullOrWhiteSpace(u.DisplayName) ? u.Initials : $"{u.DisplayName} ({u.Initials})";

    private static string ChargeTypeText(RequestChargeType t) => t switch
    {
        RequestChargeType.Charge => "Charged",
        RequestChargeType.NoCharge => "No charge",
        RequestChargeType.Cancelled => "Cancelled (no charge)",
        _ => t.ToString(),
    };

    private static string ResultText(TissueResult r) => r switch
    {
        TissueResult.Pending => "Not read yet",
        TissueResult.Nsl => "No significant lesions",
        TissueResult.Lesions => "Lesions",
        TissueResult.NotExamined => "Not examined",
        TissueResult.NotPresent => "Not present",
        _ => r.ToString(),
    };
}
