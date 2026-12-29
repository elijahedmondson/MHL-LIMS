using System.Globalization;
using MhlLims.Domain.Billing;
using MhlLims.Domain.Common;
using MhlLims.Domain.Security;
using MhlLims.Infrastructure.Data;
using Microsoft.EntityFrameworkCore;

namespace MhlLims.Infrastructure.Services;

public sealed record PriceListRow(int Id, string Name, string Status, DateOnly EffectiveFrom, DateOnly? EffectiveTo, int Codes, int Unpriced,
    string? ApprovedBy, DateTime? ApprovedAt, string? SourceFile)
{
    /// <summary>"from 2026-08-31", or "2026-08-31 to 2027-08-29" (EffectiveTo is the first day after the list).</summary>
    public string Range => EffectiveTo is DateOnly to
        ? $"{EffectiveFrom.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture)} to {to.AddDays(-1).ToString("yyyy-MM-dd", CultureInfo.InvariantCulture)}"
        : $"from {EffectiveFrom.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture)}";
}

public sealed record PriceListItemRow(string ChargeCode, string Description, string Unit, string Sections, bool RequiresDescription, decimal? UnitPrice);

public sealed record PriceListDetail(PriceListRow List, string? Notes, IReadOnlyList<PriceListItemRow> Items, PriceListReadiness Readiness);

public sealed record PriceListResult(IReadOnlyList<string> Problems)
{
    public bool Ok => Problems.Count == 0;
    public static PriceListResult Done { get; } = new([]);
    public static PriceListResult Fail(params string[] problems) => new(problems);
}

/// <summary>
/// The Price lists page: review a draft, set its missing prices, approve it (it is then frozen), and give an approved
/// list its end date when the next contract year's list is ready. Changes need the "approve price lists" permission
/// (billing), checked against the database on every save. The SQL triggers refuse the same things again
/// (TR_PriceListItem_Frozen, TR_PriceList_NoOverlap).
/// </summary>
public sealed class PriceListService(IDbContextFactory<LimsDbContext> factory, CallerAccess caller)
{
    public Task<bool> CallerCanChangeAsync(CancellationToken ct = default) => caller.AllowsAsync(Policies.ApprovePriceLists, ct);

    /// <summary>True when this copy of the app may not change anything.</summary>
    public bool IsReadOnly => caller.IsReadOnly;

    public async Task<IReadOnlyList<PriceListRow>> ListAsync(CancellationToken ct = default)
    {
        await using var db = await factory.CreateDbContextAsync(ct);
        var lists = await db.PriceLists.AsNoTracking().Include(p => p.Items).OrderByDescending(p => p.EffectiveFrom).ToListAsync(ct);
        var names = await ApproverNamesAsync(db, lists, ct);
        return lists.Select(p => ToRow(p, names)).ToList();
    }

    public async Task<PriceListDetail?> GetAsync(int id, CancellationToken ct = default)
    {
        await using var db = await factory.CreateDbContextAsync(ct);
        var list = await db.PriceLists.AsNoTracking().Include(p => p.Items).FirstOrDefaultAsync(p => p.Id == id, ct);
        if (list is null) return null;
        var (codes, others, charged) = await ReviewInputsAsync(db, list, ct);
        var names = await ApproverNamesAsync(db, [list], ct);
        var codeBy = codes.ToDictionary(c => c.Code, StringComparer.OrdinalIgnoreCase);
        var items = list.Items
            .OrderBy(i => i.ChargeCode, StringComparer.Ordinal)
            .Select(i => codeBy.TryGetValue(i.ChargeCode, out var c)
                ? new PriceListItemRow(i.ChargeCode, c.Description, c.UnitOfMeasure,
                    string.Join(", ", c.Sections.OrderBy(s => s.SortOrder).Select(s => s.SectionCode)), c.RequiresDescription, i.UnitPrice)
                : new PriceListItemRow(i.ChargeCode, "(not a charge code)", string.Empty, string.Empty, false, i.UnitPrice))
            .ToList();
        return new PriceListDetail(ToRow(list, names), list.Notes, items, PriceListReview.Check(list, codes, others, charged));
    }

    /// <summary>Sets or clears (null) the price of a code already on a draft list.</summary>
    public async Task<PriceListResult> SetPriceAsync(int listId, string chargeCode, decimal? unitPrice, CancellationToken ct = default)
    {
        if (!await CallerCanChangeAsync(ct)) return PriceListResult.Fail("Only billing can change price lists.");
        await using var db = await factory.CreateDbContextAsync(ct);
        var list = await db.PriceLists.Include(p => p.Items).FirstOrDefaultAsync(p => p.Id == listId, ct);
        if (list is null) return PriceListResult.Fail("That price list no longer exists.");
        if (!list.Items.Any(i => string.Equals(i.ChargeCode, chargeCode, StringComparison.OrdinalIgnoreCase)))
            return PriceListResult.Fail($"{chargeCode} is not on {list.Name}.");
        try
        {
            var before = list.Items.First(i => string.Equals(i.ChargeCode, chargeCode, StringComparison.OrdinalIgnoreCase)).UnitPrice;
            list.SetPrice(chargeCode, unitPrice);
            var stored = list.Items.First(i => string.Equals(i.ChargeCode, chargeCode, StringComparison.OrdinalIgnoreCase)).UnitPrice;
            AuditLog.Add(db, caller.SignedInAccount(), "billing.PriceList", list.Id.ToString(CultureInfo.InvariantCulture), "PRICE_CHANGED",
                new { list.Name, ChargeCode = chargeCode.ToUpperInvariant(), Before = before, After = stored });
            await db.SaveChangesAsync(ct);
            return PriceListResult.Done;
        }
        catch (DomainException ex) { return PriceListResult.Fail(ex.Message); }
        catch (DbUpdateException ex) { return PriceListResult.Fail("The database refused the change: " + (ex.InnerException?.Message ?? ex.Message)); }
    }

    /// <summary>
    /// Approves a draft. Blocking problems stop it. Warnings need <paramref name="acceptedWarnings"/>: the number of
    /// warnings the approver saw and accepted. If that is no longer the number (new charges arrived meanwhile), the
    /// approver must look again. The approver is the signed-in person, recorded with the time.
    /// </summary>
    public async Task<PriceListResult> ApproveAsync(int listId, int? acceptedWarnings, CancellationToken ct = default)
    {
        var approver = caller.IsReadOnly ? null : await caller.CurrentAsync(ct);
        if (approver is null || !Policies.Allows(Policies.ApprovePriceLists, approver.Roles))
            return PriceListResult.Fail("Only billing can approve price lists.");

        await using var db = await factory.CreateDbContextAsync(ct);
        var list = await db.PriceLists.Include(p => p.Items).FirstOrDefaultAsync(p => p.Id == listId, ct);
        if (list is null) return PriceListResult.Fail("That price list no longer exists.");
        var (codes, others, charged) = await ReviewInputsAsync(db, list, ct);
        var readiness = PriceListReview.Check(list, codes, others, charged);
        if (!readiness.CanApprove) return new PriceListResult(readiness.Blocking);
        if (readiness.Warnings.Count > 0 && acceptedWarnings is null)
            return PriceListResult.Fail("Read the warnings, then tick the box to approve with them.");
        if (readiness.Warnings.Count > 0 && acceptedWarnings != readiness.Warnings.Count)
            return PriceListResult.Fail("The warnings have changed since the page was opened. Read them again, then approve.");
        try
        {
            list.Approve(approver.UserId, DateTime.UtcNow, others);
            AuditLog.Add(db, approver.Account, "billing.PriceList", list.Id.ToString(CultureInfo.InvariantCulture), "PRICE_LIST_APPROVED",
                new { list.Name, list.EffectiveFrom, Codes = list.Items.Count, Unpriced = list.UnpricedCodes(), AcceptedWarnings = readiness.Warnings });
            await db.SaveChangesAsync(ct);
            return PriceListResult.Done;
        }
        catch (DomainException ex) { return PriceListResult.Fail(ex.Message); }
        catch (DbUpdateException ex) { return PriceListResult.Fail("The database refused the approval: " + (ex.InnerException?.Message ?? ex.Message)); }
    }

    /// <summary>
    /// Gives an approved list its end: <paramref name="nextListStarts"/> is the first day it no longer applies (the day
    /// the next contract year's list starts). Charges dated before then keep this list's prices.
    /// </summary>
    public async Task<PriceListResult> EndOnAsync(int listId, DateOnly nextListStarts, CancellationToken ct = default)
    {
        if (!await CallerCanChangeAsync(ct)) return PriceListResult.Fail("Only billing can change price lists.");
        await using var db = await factory.CreateDbContextAsync(ct);
        var list = await db.PriceLists.FirstOrDefaultAsync(p => p.Id == listId, ct);
        if (list is null) return PriceListResult.Fail("That price list no longer exists.");
        // Charges already made on or after the new end date would no longer have a price list behind them.
        var later = await db.ChargeLines.CountAsync(c => c.PriceListId == listId && c.ChargeDate >= nextListStarts && c.Status != ChargeLineStatus.Void, ct);
        if (later > 0)
            return PriceListResult.Fail($"{later} charge line{(later == 1 ? " is" : "s are")} dated {nextListStarts:yyyy-MM-dd} or later on {list.Name}. Choose a later date.");
        try
        {
            list.EndOn(nextListStarts);
            var clash = await db.PriceLists.AsNoTracking()
                .Where(p => p.Id != listId && p.Status == PriceListStatus.Approved).ToListAsync(ct);
            if (clash.FirstOrDefault(o => o.Overlaps(list)) is { } other)
                return PriceListResult.Fail($"With that date {list.Name} would overlap the approved list {other.Name} ({PriceListReview.Range(other)}). Choose an earlier date.");
            AuditLog.Add(db, caller.SignedInAccount(), "billing.PriceList", list.Id.ToString(CultureInfo.InvariantCulture), "PRICE_LIST_ENDED",
                new { list.Name, EffectiveTo = nextListStarts });
            await db.SaveChangesAsync(ct);
            return PriceListResult.Done;
        }
        catch (DomainException ex) { return PriceListResult.Fail(ex.Message); }
        catch (DbUpdateException ex) { return PriceListResult.Fail("The database refused the change: " + (ex.InnerException?.Message ?? ex.Message)); }
    }

    // ---------- helpers ----------

    private static async Task<(List<ChargeCode> Codes, List<PriceList> Others, List<ChargedPrice> Charged)> ReviewInputsAsync(
        LimsDbContext db, PriceList list, CancellationToken ct)
    {
        var codes = await db.ChargeCodes.AsNoTracking().Include(c => c.Sections).ToListAsync(ct);
        var others = await db.PriceLists.AsNoTracking().Where(p => p.Id != list.Id).ToListAsync(ct);
        var charged = new List<ChargedPrice>();
        if (list.Status == PriceListStatus.Draft)
        {
            // What has already been charged since the list's start (by PHL.exe, migrated): a check on the draft's prices.
            var from = list.EffectiveFrom;
            var to = list.EffectiveTo;
            var rows = await db.ChargeLines.AsNoTracking()
                .Where(c => c.ChargeDate >= from && (to == null || c.ChargeDate < to) && c.Status != ChargeLineStatus.Void)
                .GroupBy(c => new { c.ChargeCode, c.UnitPrice })
                .Select(g => new { g.Key.ChargeCode, g.Key.UnitPrice, Lines = g.Count(), Last = g.Max(c => c.ChargeDate) })
                .ToListAsync(ct);
            charged.AddRange(rows.Select(r => new ChargedPrice(r.ChargeCode, r.UnitPrice, r.Lines, r.Last)));
        }
        return (codes, others, charged);
    }

    private static async Task<Dictionary<int, string>> ApproverNamesAsync(LimsDbContext db, IReadOnlyCollection<PriceList> lists, CancellationToken ct)
    {
        var ids = lists.Where(p => p.ApprovedByUserId is not null).Select(p => p.ApprovedByUserId!.Value).Distinct().ToList();
        if (ids.Count == 0) return new Dictionary<int, string>();
        return await db.Users.AsNoTracking().Where(u => ids.Contains(u.Id))
            .ToDictionaryAsync(u => u.Id, u => $"{u.DisplayName} ({u.Initials})", ct);
    }

    private static PriceListRow ToRow(PriceList p, Dictionary<int, string> names) =>
        new(p.Id, p.Name, p.Status.ToString(), p.EffectiveFrom, p.EffectiveTo, p.Items.Count, p.Items.Count(i => i.UnitPrice is null),
            p.ApprovedByUserId is int by && names.TryGetValue(by, out var n) ? n : null, p.ApprovedAt, p.SourceFile);
}
