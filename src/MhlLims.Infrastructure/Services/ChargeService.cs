using System.Globalization;
using MhlLims.Domain.Billing;
using MhlLims.Domain.Common;
using MhlLims.Domain.Core;
using MhlLims.Domain.Security;
using MhlLims.Infrastructure.Data;
using Microsoft.EntityFrameworkCore;

namespace MhlLims.Infrastructure.Services;

/// <summary>One charge line as the request page lists it. <paramref name="RowVer"/>: the version shown, so a change made since is caught.</summary>
public sealed record RequestChargeRow(int Id, DateOnly Date, int? SubjectId, string? PhlNumber, string SectionCode, string ChargeCode, string? CodeDescription,
    string? Description, decimal Units, decimal UnitPrice, decimal Amount, string Status, string Source, bool IsAdjustment, int? AdjustsId,
    string? Batch, string EnteredBy, string? VoidReason, byte[]? RowVer);

public sealed record ReviewRow(DateTime At, string By, BillingReviewOutcome Outcome, string? Comment);

/// <summary>A request's charges, what can be done with them, and by whom.</summary>
/// <param name="AcceptsCharges">Charges can be added (the request is charged and not cancelled); <paramref name="WhyNot"/> says why not.</param>
public sealed record ChargeSheet(int RequestId, string RequestNumber, string RequestStatus, DateOnly Received, IReadOnlyList<RequestChargeRow> Lines,
    IReadOnlyList<ReviewRow> Reviews, decimal Charged, decimal Released, decimal NotReleased, decimal Estimate,
    bool CanEnter, bool CanReview, bool AcceptsCharges, string? WhyNot);

public sealed record ChargeCodeOption(string Code, string Description, string Unit, bool NeedsDescription, decimal? Price);

public sealed record SectionOption(string Code, string Name, IReadOnlyList<ChargeCodeOption> Codes);

public sealed record LineOption(int SubjectId, string PhlNumber);

/// <summary>What the Add a charge form offers: sections and their codes with today's prices, and the request's MHL numbers.</summary>
public sealed record ChargeOptions(IReadOnlyList<SectionOption> Sections, IReadOnlyList<LineOption> Lines, string? PriceList);

/// <summary>A charge typed by hand. <paramref name="SubjectId"/>: one MHL number, or null for the whole request.</summary>
public sealed record ChargeInput(string? SectionCode, string? ChargeCode, decimal Units, DateOnly ChargeDate, int? SubjectId, string? Description);

public sealed record ChargeResult(IReadOnlyList<string> Problems, string? Warning = null)
{
    public bool Ok => Problems.Count == 0;
    public static ChargeResult Fail(string problem) => new([problem]);
    public static ChargeResult Done(string? warning = null) => new([], warning);
}

/// <summary>A request in the billing QC queue: charges waiting for QC (pending) or for a billing batch (approved).</summary>
public sealed record QueueRow(int RequestId, string RequestNumber, string Investigator, string Status, int Pending, decimal PendingAmount,
    int Approved, decimal ApprovedAmount, DateTime? LastReviewAt, BillingReviewOutcome? LastReviewOutcome);

/// <summary>
/// Charges and billing QC (part 1): a request's charges, adding one by hand, correcting or voiding a pending one, and
/// billing QC (approve, return, adjust a billed one, record a review), with the queue of requests waiting for QC. Every
/// change is checked against the caller's roles in the database and written to the audit log. Rules:
/// <see cref="ChargeEntryRules"/>, <see cref="ChargeCalculator"/>, <see cref="ChargeLine"/>.
/// </summary>
public sealed class ChargeService(IDbContextFactory<LimsDbContext> factory, CallerAccess caller)
{
    private const string LineEntity = "billing.ChargeLine";

    public bool IsReadOnly => caller.IsReadOnly;

    public Task<bool> CallerCanReviewAsync(CancellationToken ct = default) => caller.AllowsAsync(Policies.ReviewCharges, ct);

    public async Task<ChargeSheet?> RequestChargesAsync(int requestId, CancellationToken ct = default)
    {
        await using var db = await factory.CreateDbContextAsync(ct);
        var r = await db.Requests.AsNoTracking().Where(x => x.Id == requestId)
            .Select(x => new { x.Id, x.RequestNumber, x.Status, x.ChargeType, x.ReceivedDate, x.ProjectId }).FirstOrDefaultAsync(ct);
        if (r is null) return null;

        var lines = await db.ChargeLines.AsNoTracking().Where(c => c.RequestId == requestId)
            .OrderBy(c => c.ChargeDate).ThenBy(c => c.Id).ToListAsync(ct);
        var subjectIds = lines.Where(c => c.SubjectId is not null).Select(c => c.SubjectId!.Value).Distinct().ToList();
        var phl = subjectIds.Count == 0 ? new Dictionary<int, string>()
            : await db.Subjects.AsNoTracking().Where(s => subjectIds.Contains(s.Id)).ToDictionaryAsync(s => s.Id, s => s.PhlNumber, ct);
        var codes = lines.Select(c => c.ChargeCode).Distinct().ToList();
        var codeText = await db.ChargeCodes.AsNoTracking().Where(c => codes.Contains(c.Code)).ToDictionaryAsync(c => c.Code, c => c.Description, StringComparer.OrdinalIgnoreCase, ct);
        var batchIds = lines.Where(c => c.BillingBatchId is not null).Select(c => c.BillingBatchId!.Value).Distinct().ToList();
        var batches = batchIds.Count == 0 ? new Dictionary<int, string?>()
            : await db.BillingBatches.AsNoTracking().Where(b => batchIds.Contains(b.Id)).ToDictionaryAsync(b => b.Id, b => b.ExportFileName, ct);
        var reviews = await db.BillingReviews.AsNoTracking().Where(v => v.RequestId == requestId).OrderByDescending(v => v.ReviewedAt).ToListAsync(ct);
        var userIds = lines.Select(c => c.EnteredByUserId).Concat(reviews.Select(v => v.ReviewedByUserId)).Distinct().ToList();
        var users = await db.Users.AsNoTracking().Where(u => userIds.Contains(u.Id)).ToDictionaryAsync(u => u.Id, u => u.Initials, ct);
        var voidIds = lines.Where(c => c.Status == ChargeLineStatus.Void).Select(c => c.Id.ToString(CultureInfo.InvariantCulture)).ToList();
        var voidReasons = voidIds.Count == 0 ? new Dictionary<string, string?>()
            : (await db.AuditEvents.AsNoTracking()
                    .Where(a => a.EntityType == LineEntity && a.Action == "CHARGE_VOIDED" && voidIds.Contains(a.EntityId))
                    .Select(a => new { a.EntityId, a.Reason, a.Id }).ToListAsync(ct))
                .GroupBy(a => a.EntityId).ToDictionary(g => g.Key, g => g.OrderByDescending(a => a.Id).First().Reason);
        var estimate = await db.EstimateLines.AsNoTracking().Where(e => e.RequestId == requestId).SumAsync(e => (decimal?)e.Amount, ct) ?? 0m;

        var rows = lines.Select(c => new RequestChargeRow(c.Id, c.ChargeDate, c.SubjectId, c.SubjectId is int sid ? phl.GetValueOrDefault(sid) : null,
                c.SectionCode, c.ChargeCode, codeText.GetValueOrDefault(c.ChargeCode), c.Description, c.Units, c.UnitPrice, c.Amount, c.Status.ToString(),
                ChargeEntryRules.SourceLabel(c.SourceType), c.SourceType == ChargeSourceType.Adjustment, c.AdjustsChargeLineId,
                c.BillingBatchId is int bid ? batches.GetValueOrDefault(bid) : null, users.GetValueOrDefault(c.EnteredByUserId) ?? "?",
                VoidReason(c, voidReasons), c.RowVer))
            .ToList();
        var live = lines.Where(c => c.Status != ChargeLineStatus.Void).ToList();
        var who = caller.IsReadOnly ? null : await caller.CurrentAsync(ct);
        var whyNot = await NotChargeableAsync(db, requestId, ct);
        return new ChargeSheet(r.Id, r.RequestNumber, r.Status.ToString(), r.ReceivedDate, rows,
            reviews.Select(v => new ReviewRow(v.ReviewedAt, users.GetValueOrDefault(v.ReviewedByUserId) ?? "?", v.Outcome, v.Comment)).ToList(),
            Money.Round(live.Sum(c => c.Amount)), Money.Round(live.Where(c => c.Status == ChargeLineStatus.Released).Sum(c => c.Amount)),
            Money.Round(live.Where(c => c.Status != ChargeLineStatus.Released).Sum(c => c.Amount)), estimate,
            who is not null && Policies.Allows(Policies.EnterCharges, who.Roles), who is not null && Policies.Allows(Policies.ReviewCharges, who.Roles),
            whyNot is null, whyNot);
    }

    public async Task<ChargeOptions> OptionsAsync(int requestId, CancellationToken ct = default)
    {
        await using var db = await factory.CreateDbContextAsync(ct);
        var today = DateOnly.FromDateTime(DateTime.Now);
        var sections = await db.ServiceSections.AsNoTracking().OrderBy(s => s.SortOrder).ThenBy(s => s.Code).ToListAsync(ct);
        var codes = await db.ChargeCodes.AsNoTracking().Include(c => c.Sections).Where(c => c.IsActive).ToListAsync(ct);
        var lists = await db.PriceLists.AsNoTracking().Include(p => p.Items).Where(p => p.Status == PriceListStatus.Approved).ToListAsync(ct);
        var list = lists.FirstOrDefault(l => l.IsEffectiveOn(today));
        decimal? PriceOf(string code) => list?.Items.FirstOrDefault(i => string.Equals(i.ChargeCode, code, StringComparison.OrdinalIgnoreCase))?.UnitPrice;
        var options = sections.Select(s => new SectionOption(s.Code, string.IsNullOrWhiteSpace(s.Name) ? s.Code : s.Name,
                codes.Where(c => c.Sections.Any(x => string.Equals(x.SectionCode, s.Code, StringComparison.OrdinalIgnoreCase)))
                    .OrderBy(c => c.Sections.First(x => string.Equals(x.SectionCode, s.Code, StringComparison.OrdinalIgnoreCase)).SortOrder).ThenBy(c => c.Code)
                    .Select(c => new ChargeCodeOption(c.Code, c.Description, c.UnitOfMeasure, c.RequiresDescription || ChargeEntryRules.NoteNeeded.ContainsKey(c.Code), PriceOf(c.Code)))
                    .ToList()))
            .Where(s => s.Codes.Count > 0)
            .ToList();
        var lines = await db.Subjects.AsNoTracking().Where(s => s.RequestId == requestId && s.Status != SubjectStatus.Cancelled)
            .OrderBy(s => s.PhlNumber).Select(s => new LineOption(s.Id, s.PhlNumber)).ToListAsync(ct);
        return new ChargeOptions(options, lines, list?.Name);
    }

    /// <summary>Adds a charge typed by hand (pending for billing QC), with a warning if the samples moving on already charged the code.</summary>
    public async Task<ChargeResult> AddAsync(int requestId, ChargeInput input, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(input);
        var (who, refusal) = await WhoAsync(Policies.EnterCharges, "add charges", ct);
        if (who is null) return ChargeResult.Fail(refusal!);
        await using var db = await factory.CreateDbContextAsync(ct);
        var r = await db.Requests.AsNoTracking().FirstOrDefaultAsync(x => x.Id == requestId, ct);
        if (r is null) return ChargeResult.Fail("That request no longer exists.");
        if (r.Status == RequestStatus.Cancelled) return ChargeResult.Fail("This request is cancelled; charges cannot be added.");
        var code = (input.ChargeCode ?? string.Empty).Trim().ToUpperInvariant();
        var section = (input.SectionCode ?? string.Empty).Trim().ToUpperInvariant();
        if (code.Length == 0 || section.Length == 0) return ChargeResult.Fail("Choose the section and the charge code.");
        var note = ChargeEntryRules.Clean(input.Description, ChargeEntryRules.MaxNoteLength);
        var today = DateOnly.FromDateTime(DateTime.Now);
        var problems = new[] { ChargeEntryRules.NoteProblem(code, note), ChargeEntryRules.DateProblem(input.ChargeDate, r.ReceivedDate, today) }
            .Where(p => p is not null).Select(p => p!).ToList();
        if (input.SubjectId is int sid && !await db.Subjects.AnyAsync(s => s.Id == sid && s.RequestId == requestId && s.Status != SubjectStatus.Cancelled, ct))
            problems.Add("That MHL number is not on this request (or is cancelled).");
        if (problems.Count > 0) return new ChargeResult(problems);

        var catalog = await CatalogAsync(db, ct);
        if (catalog.Problem is not null) return ChargeResult.Fail(catalog.Problem);
        var billing = await BillingContextAsync(db, r, ct);
        ChargeLine line;
        try
        {
            line = ChargeCalculator.Create(new NewCharge(section, code, input.ChargeDate, input.Units, note, input.SubjectId), billing, catalog.Catalog!,
                who.UserId, DateTime.UtcNow, ChargeSourceType.Manual);
        }
        catch (DomainException ex)
        {
            return ChargeResult.Fail(ex.Message);
        }
        var existing = await db.ChargeLines.AsNoTracking().Where(c => c.RequestId == requestId)
            .Select(c => new ChargeSeen(c.SubjectId, c.ChargeCode, c.Units, c.SourceType == ChargeSourceType.Event, c.Status == ChargeLineStatus.Void))
            .ToListAsync(ct);
        var warning = ChargeEntryRules.AutoChargedWarning(code, input.SubjectId, r.RequestNumber, existing);
        db.ChargeLines.Add(line);
        AuditLog.Add(db, who.Account, "lims.Request", Id(requestId), "CHARGE_ADDED",
            new { line.ChargeCode, line.SectionCode, line.Units, line.UnitPrice, amount = line.Amount, line.SubjectId, date = Day(line.ChargeDate), note });
        return await SaveAsync(db, warning, ct);
    }

    /// <summary>Corrects a pending charge's units or description.</summary>
    public Task<ChargeResult> EditAsync(int lineId, byte[]? rowVer, decimal units, string? description, CancellationToken ct = default) =>
        ChangeAsync(lineId, rowVer, Policies.EnterCharges, "correct charges", async (db, c, who) =>
        {
            if (c.Status != ChargeLineStatus.Pending) return "Only pending charges can be corrected. Billing QC can return an approved one to pending first.";
            if (c.SourceType == ChargeSourceType.Adjustment) return "Adjustments cannot be corrected; billing QC voids it and adds a new adjustment.";
            var note = ChargeEntryRules.Clean(description, ChargeEntryRules.MaxNoteLength);
            if (ChargeEntryRules.NoteProblem(c.ChargeCode, note) is { } problem) return problem;
            var code = await db.ChargeCodes.AsNoTracking().FirstAsync(x => x.Code == c.ChargeCode, ct);
            var before = new { c.Units, c.Description };
            c.Correct(units, note, code);
            AuditLog.Add(db, who.Account, LineEntity, Id(c.Id), "CHARGE_EDITED", new { requestId = c.RequestId, c.ChargeCode, before, after = new { c.Units, c.Description } });
            return null;
        }, ct);

    /// <summary>Voids a charge that is not billed: a pending one by anyone who enters charges, an approved one by billing.</summary>
    /// <summary>
    /// Voids a charge that is not billed: a pending one by anyone who enters charges; an approved one, or an adjustment
    /// (a credit voided would put money back on the bill), by billing.
    /// </summary>
    public async Task<ChargeResult> VoidAsync(int lineId, byte[]? rowVer, string? reason, CancellationToken ct = default)
    {
        ChargeLineStatus status;
        ChargeSourceType source;
        await using (var db = await factory.CreateDbContextAsync(ct))
        {
            var line = await db.ChargeLines.AsNoTracking().Where(c => c.Id == lineId).Select(c => new { c.Status, c.SourceType }).FirstOrDefaultAsync(ct);
            if (line is null) return ChargeResult.Fail("That charge no longer exists.");
            (status, source) = (line.Status, line.SourceType);
        }
        var billingOnly = status == ChargeLineStatus.Approved || source == ChargeSourceType.Adjustment;
        var why = ChargeEntryRules.Clean(reason, ChargeEntryRules.MaxReasonLength);
        return await ChangeAsync(lineId, rowVer, billingOnly ? Policies.ReviewCharges : Policies.EnterCharges,
            billingOnly ? "void approved charges or adjustments" : "void charges", (db, c, who) =>
            {
                if (c.Status != status) return Task.FromResult<string?>("This charge changed just now. Reload the page and try again.");
                c.Void();
                AuditLog.Add(db, who.Account, LineEntity, Id(c.Id), "CHARGE_VOIDED", new { requestId = c.RequestId, c.ChargeCode, c.Units, amount = c.Amount }, why);
                return Task.FromResult<string?>(null);
            }, ct);
    }

    public Task<ChargeResult> ApproveAsync(int lineId, byte[]? rowVer, CancellationToken ct = default) =>
        ChangeAsync(lineId, rowVer, Policies.ReviewCharges, "approve charges", async (db, c, who) =>
        {
            if (await NotChargeableAsync(db, c.RequestId, ct) is { } why) return $"{why} Void the charge instead.";
            c.Approve();
            AuditLog.Add(db, who.Account, LineEntity, Id(c.Id), "CHARGE_APPROVED", new { requestId = c.RequestId, c.ChargeCode, c.Units, amount = c.Amount });
            return null;
        }, ct);

    public Task<ChargeResult> ReturnAsync(int lineId, byte[]? rowVer, CancellationToken ct = default) =>
        ChangeAsync(lineId, rowVer, Policies.ReviewCharges, "return charges", (db, c, who) =>
        {
            c.ReturnToPending();
            AuditLog.Add(db, who.Account, LineEntity, Id(c.Id), "CHARGE_RETURNED", new { requestId = c.RequestId, c.ChargeCode });
            return Task.FromResult<string?>(null);
        }, ct);

    /// <summary>
    /// Approves the pending charges the page showed (billing QC accepts them all); one added or changed since is left for
    /// the next look.
    /// </summary>
    public async Task<ChargeResult> ApproveAllPendingAsync(int requestId, IReadOnlyCollection<int> shownPendingIds, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(shownPendingIds);
        var (who, refusal) = await WhoAsync(Policies.ReviewCharges, "approve charges", ct);
        if (who is null) return ChargeResult.Fail(refusal!);
        await using var db = await factory.CreateDbContextAsync(ct);
        if (await NotChargeableAsync(db, requestId, ct) is { } why) return ChargeResult.Fail($"{why} Void its pending charges instead.");
        var ids = shownPendingIds.Distinct().ToList();
        var pending = await db.ChargeLines.Where(c => c.RequestId == requestId && c.Status == ChargeLineStatus.Pending && ids.Contains(c.Id)).ToListAsync(ct);
        if (pending.Count == 0) return ChargeResult.Fail("Those charges are no longer pending. Reload the page.");
        foreach (var c in pending) c.Approve();
        AuditLog.Add(db, who.Account, "lims.Request", Id(requestId), "CHARGES_APPROVED",
            new { count = pending.Count, amount = Money.Round(pending.Sum(c => c.Amount)), lines = pending.Select(c => c.Id).ToList() });
        var others = await db.ChargeLines.CountAsync(c => c.RequestId == requestId && c.Status == ChargeLineStatus.Pending && !ids.Contains(c.Id), ct);
        var warning = pending.Count < ids.Count || others > 0
            ? $"{pending.Count} approved. {(pending.Count < ids.Count ? $"{ids.Count - pending.Count} had changed since the page was shown. " : "")}{(others > 0 ? $"{others} added since the page was shown wait for the next look." : "")}".Trim()
            : null;
        return await SaveAsync(db, warning, ct);
    }

    /// <summary>Corrects a billed (released) charge with an adjustment line for the difference, pending for billing QC.</summary>
    public async Task<ChargeResult> AdjustAsync(int lineId, decimal unitsDelta, string? reason, CancellationToken ct = default)
    {
        var (who, refusal) = await WhoAsync(Policies.ReviewCharges, "adjust billed charges", ct);
        if (who is null) return ChargeResult.Fail(refusal!);
        await using var db = await factory.CreateDbContextAsync(ct);
        var c = await db.ChargeLines.AsNoTracking().FirstOrDefaultAsync(x => x.Id == lineId, ct);
        if (c is null) return ChargeResult.Fail("That charge no longer exists.");
        if (c.SourceType == ChargeSourceType.Adjustment) return ChargeResult.Fail("This is an adjustment; adjust the original charge instead.");
        if (c.Status != ChargeLineStatus.Released) return ChargeResult.Fail("Only billed (released) charges are adjusted. Correct or void this one instead.");
        var why = ChargeEntryRules.Clean(reason, ChargeEntryRules.MaxReasonLength);
        var prior = await db.ChargeLines.AsNoTracking()
            .Where(x => x.AdjustsChargeLineId == lineId && x.Status != ChargeLineStatus.Void).SumAsync(x => (decimal?)x.Units, ct) ?? 0m;
        if (ChargeEntryRules.AdjustmentProblem(c.Units, prior, unitsDelta, why) is { } problem) return ChargeResult.Fail(problem);
        if (unitsDelta > 0 && await NotChargeableAsync(db, c.RequestId, ct) is { } notChargeable) return ChargeResult.Fail(notChargeable);
        ChargeLine adjustment;
        try
        {
            adjustment = c.CreateAdjustment(unitsDelta, why!, who.UserId, DateOnly.FromDateTime(DateTime.Now), DateTime.UtcNow);
        }
        catch (DomainException ex)
        {
            return ChargeResult.Fail(ex.Message);
        }
        db.ChargeLines.Add(adjustment);
        AuditLog.Add(db, who.Account, LineEntity, Id(c.Id), "CHARGE_ADJUSTED",
            new { requestId = c.RequestId, c.ChargeCode, unitsDelta, amount = adjustment.Amount }, why);
        return await SaveAsync(db, null, ct);
    }

    /// <summary>Records that billing QC checked the request's charges (the worksheet's Billing QC row).</summary>
    public async Task<ChargeResult> ReviewAsync(int requestId, BillingReviewOutcome outcome, string? comment, CancellationToken ct = default)
    {
        var (who, refusal) = await WhoAsync(Policies.ReviewCharges, "record billing reviews", ct);
        if (who is null) return ChargeResult.Fail(refusal!);
        var text = ChargeEntryRules.Clean(comment, 1000);
        if (outcome == BillingReviewOutcome.CorrectionsNeeded && text is null) return ChargeResult.Fail("Say what needs correcting.");
        await using var db = await factory.CreateDbContextAsync(ct);
        if (!await db.Requests.AnyAsync(r => r.Id == requestId, ct)) return ChargeResult.Fail("That request no longer exists.");
        db.BillingReviews.Add(new BillingReview { RequestId = requestId, ReviewedByUserId = who.UserId, ReviewedAt = DateTime.UtcNow, Outcome = outcome, Comment = text });
        AuditLog.Add(db, who.Account, "lims.Request", Id(requestId), "BILLING_REVIEWED", new { outcome = outcome.ToString(), comment = text });
        return await SaveAsync(db, null, ct);
    }

    /// <summary>Requests with charges waiting for billing QC (pending) or for a billing batch (approved).</summary>
    public async Task<IReadOnlyList<QueueRow>> QueueAsync(CancellationToken ct = default)
    {
        await using var db = await factory.CreateDbContextAsync(ct);
        var open = await db.ChargeLines.AsNoTracking()
            .Where(c => c.Status == ChargeLineStatus.Pending || c.Status == ChargeLineStatus.Approved)
            .GroupBy(c => c.RequestId)
            .Select(g => new
            {
                RequestId = g.Key,
                Pending = g.Sum(c => c.Status == ChargeLineStatus.Pending ? 1 : 0),
                PendingAmount = g.Sum(c => c.Status == ChargeLineStatus.Pending ? c.Amount : 0m),
                Approved = g.Sum(c => c.Status == ChargeLineStatus.Approved ? 1 : 0),
                ApprovedAmount = g.Sum(c => c.Status == ChargeLineStatus.Approved ? c.Amount : 0m),
            })
            .ToListAsync(ct);
        if (open.Count == 0) return [];
        // Joined in the database rather than passing every request id (the migration copy has many with charges left open).
        var openLines = db.ChargeLines.Where(c => c.Status == ChargeLineStatus.Pending || c.Status == ChargeLineStatus.Approved);
        var requests = await db.Requests.AsNoTracking().Where(r => openLines.Any(c => c.RequestId == r.Id))
            .Select(r => new { r.Id, r.RequestNumber, r.Status, Last = r.Investigator!.LastName, First = r.Investigator.FirstName })
            .ToDictionaryAsync(r => r.Id, ct);
        var reviews = (await db.BillingReviews.AsNoTracking().Where(v => openLines.Any(c => c.RequestId == v.RequestId))
                .Select(v => new { v.RequestId, v.ReviewedAt, v.Outcome, v.Id }).ToListAsync(ct))
            .GroupBy(v => v.RequestId).ToDictionary(g => g.Key, g => g.OrderByDescending(v => v.ReviewedAt).ThenByDescending(v => v.Id).First());
        return open
            .Where(o => requests.ContainsKey(o.RequestId))
            .Select(o =>
            {
                var r = requests[o.RequestId];
                var v = reviews.GetValueOrDefault(o.RequestId);
                return new QueueRow(o.RequestId, r.RequestNumber, string.IsNullOrWhiteSpace(r.First) ? r.Last : $"{r.Last}, {r.First}", r.Status.ToString(),
                    o.Pending, Money.Round(o.PendingAmount), o.Approved, Money.Round(o.ApprovedAmount), v?.ReviewedAt, v?.Outcome);
            })
            .OrderByDescending(q => q.Pending).ThenBy(q => q.RequestNumber, StringComparer.Ordinal)
            .ToList();
    }

    // ---------- helpers ----------

    private async Task<(LimsUser? Who, string? Refusal)> WhoAsync(string policy, string what, CancellationToken ct)
    {
        if (caller.IsReadOnly) return (null, "This copy of the LIMS is read-only.");
        var who = await caller.CurrentAsync(ct);
        return who is not null && Policies.Allows(policy, who.Roles) ? (who, null) : (null, $"You do not have permission to {what}.");
    }

    /// <summary>Loads one charge line (tracked), checks the caller, applies the change (null = done; text = why not), saves.</summary>
    private async Task<ChargeResult> ChangeAsync(int lineId, byte[]? rowVer, string policy, string what,
        Func<LimsDbContext, ChargeLine, LimsUser, Task<string?>> change, CancellationToken ct)
    {
        var (who, refusal) = await WhoAsync(policy, what, ct);
        if (who is null) return ChargeResult.Fail(refusal!);
        await using var db = await factory.CreateDbContextAsync(ct);
        var c = await db.ChargeLines.FirstOrDefaultAsync(x => x.Id == lineId, ct);
        if (c is null) return ChargeResult.Fail("That charge no longer exists.");
        // The version the page showed: a change made since then (by billing QC, say) stops this one.
        if (rowVer is not null)
        {
            if (c.RowVer is not null && !c.RowVer.AsSpan().SequenceEqual(rowVer)) return ChargeResult.Fail("Someone else changed this charge just now. Reload the page and try again.");
            db.Entry(c).Property(x => x.RowVer).OriginalValue = rowVer;
        }
        try
        {
            if (await change(db, c, who) is { } problem) return ChargeResult.Fail(problem);
        }
        catch (DomainException ex)
        {
            return ChargeResult.Fail(ex.Message);
        }
        return await SaveAsync(db, null, ct);
    }

    private static async Task<ChargeResult> SaveAsync(LimsDbContext db, string? warning, CancellationToken ct)
    {
        try
        {
            await db.SaveChangesAsync(ct);
            return ChargeResult.Done(warning);
        }
        catch (DbUpdateConcurrencyException)
        {
            return ChargeResult.Fail("Someone else changed this charge just now. Reload the page and try again.");
        }
        catch (DbUpdateException ex)
        {
            return ChargeResult.Fail("The database refused the change: " + (ex.InnerException?.Message ?? ex.Message));
        }
    }

    private static async Task<(PriceCatalog? Catalog, string? Problem)> CatalogAsync(LimsDbContext db, CancellationToken ct)
    {
        var codes = await db.ChargeCodes.AsNoTracking().Include(c => c.Sections).ToListAsync(ct);
        var lists = await db.PriceLists.AsNoTracking().Include(p => p.Items).Where(p => p.Status == PriceListStatus.Approved).ToListAsync(ct);
        try
        {
            return (new PriceCatalog(codes, lists), null);
        }
        catch (DomainException ex)
        {
            return (null, ex.Message);
        }
    }

    private static async Task<RequestBillingContext> BillingContextAsync(LimsDbContext db, Request r, CancellationToken ct)
    {
        var project = r.ProjectId is int pid
            ? await db.Projects.AsNoTracking().Where(p => p.Id == pid).Select(p => new { p.IsActive, p.AllowCharges }).FirstOrDefaultAsync(ct)
            : null;
        return new RequestBillingContext(r.Id, r.ChargeType, project?.IsActive ?? true, project?.AllowCharges ?? true);
    }

    /// <summary>Why nothing can be charged to the request (cancelled, no charge, a closed project), or null.</summary>
    private static async Task<string?> NotChargeableAsync(LimsDbContext db, int requestId, CancellationToken ct)
    {
        var r = await db.Requests.AsNoTracking().Where(x => x.Id == requestId).Select(x => new { x.Status, x.ChargeType, x.ProjectId }).FirstOrDefaultAsync(ct);
        if (r is null) return "That request no longer exists.";
        if (r.Status == RequestStatus.Cancelled || r.ChargeType == RequestChargeType.Cancelled) return "This request is cancelled, so nothing can be charged to it.";
        if (r.ChargeType == RequestChargeType.NoCharge) return "This request is marked no charge, so nothing can be charged to it.";
        if (r.ProjectId is int pid && await db.Projects.AsNoTracking().AnyAsync(p => p.Id == pid && (!p.IsActive || !p.AllowCharges), ct))
            return "The request's project is inactive or closed to charges, so nothing can be charged to it until the project is put right.";
        return null;
    }

    /// <summary>Why a void line was voided: its reason, or, for one a mistaken scan made, that the scan was undone.</summary>
    private static string? VoidReason(ChargeLine c, Dictionary<string, string?> reasons)
    {
        if (c.Status != ChargeLineStatus.Void) return null;
        var reason = reasons.GetValueOrDefault(c.Id.ToString(CultureInfo.InvariantCulture));
        if (!string.IsNullOrWhiteSpace(reason)) return reason;
        return c.SourceType == ChargeSourceType.Event && !reasons.ContainsKey(c.Id.ToString(CultureInfo.InvariantCulture))
            ? "voided when the move that made it was undone"
            : null;
    }

    private static string Id(int id) => id.ToString(CultureInfo.InvariantCulture);

    private static string Day(DateOnly d) => d.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
}
