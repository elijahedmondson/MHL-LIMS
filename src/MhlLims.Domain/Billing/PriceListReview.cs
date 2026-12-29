using System.Globalization;

namespace MhlLims.Domain.Billing;

/// <summary>How often a code was charged at one price since a list's start date (from the charges already in the LIMS).</summary>
public sealed record ChargedPrice(string ChargeCode, decimal UnitPrice, int Lines, DateOnly LastCharged);

/// <summary>
/// What the approver must see before approving a draft price list. <see cref="Blocking"/> stops approval;
/// <see cref="Warnings"/> need a decision (approve anyway, or fix the draft first); <see cref="Notes"/> are for information.
/// </summary>
public sealed record PriceListReadiness(IReadOnlyList<string> Blocking, IReadOnlyList<string> Warnings, IReadOnlyList<string> Notes)
{
    public bool CanApprove => Blocking.Count == 0;
}

/// <summary>Checks a draft price list before approval (ADR 0004: approved lists are frozen; a new year means a new list).</summary>
public static class PriceListReview
{
    public static PriceListReadiness Check(
        PriceList list, IEnumerable<ChargeCode> chargeCodes, IEnumerable<PriceList> otherLists, IEnumerable<ChargedPrice> chargedSinceStart)
    {
        var blocking = new List<string>();
        var warnings = new List<string>();
        var notes = new List<string>();
        var codes = chargeCodes.ToDictionary(c => c.Code, StringComparer.OrdinalIgnoreCase);
        var items = list.Items.ToDictionary(i => i.ChargeCode, StringComparer.OrdinalIgnoreCase);

        if (list.Status != PriceListStatus.Draft)
            blocking.Add($"{list.Name} is {list.Status.ToString().ToLowerInvariant()}, not a draft: it can no longer be approved or changed.");
        if (list.Items.Count == 0)
            blocking.Add($"{list.Name} has no prices.");
        foreach (var clash in otherLists.Where(o => o.Id != list.Id && o.Status == PriceListStatus.Approved && o.Overlaps(list)).OrderBy(o => o.EffectiveFrom))
            blocking.Add($"Its dates overlap the approved list {clash.Name} ({Range(clash)}). Give {clash.Name} an end date first.");
        foreach (var unknown in items.Keys.Where(c => !codes.ContainsKey(c)).Order(StringComparer.Ordinal))
            blocking.Add($"{unknown} is on the list but is not a charge code.");

        var unpriced = list.UnpricedCodes();
        if (unpriced.Count > 0)
            warnings.Add($"{unpriced.Count} code{(unpriced.Count == 1 ? " has" : "s have")} no price and cannot be charged while this list is in effect: " +
                         string.Join(", ", unpriced.Select(c => Describe(c, codes))) + ". Set a price now, or approve without it.");

        // Charges already recorded since the list's start date (e.g. by PHL.exe) at a price this list does not have.
        foreach (var g in chargedSinceStart.GroupBy(c => c.ChargeCode, StringComparer.OrdinalIgnoreCase).OrderBy(g => g.Key, StringComparer.Ordinal))
        {
            items.TryGetValue(g.Key, out var item);
            var others = g.Where(c => item?.UnitPrice is not decimal p || c.UnitPrice != p).ToList();
            if (others.Count == 0) continue;
            var seen = string.Join("; ", others.OrderByDescending(c => c.Lines)
                .Select(c => $"{Dollars(c.UnitPrice)} on {c.Lines} line{(c.Lines == 1 ? "" : "s")}, last {c.LastCharged:yyyy-MM-dd}"));
            var listPrice = item is null ? "it is not on this list" : item.UnitPrice is decimal lp ? $"this list has {Dollars(lp)}" : "this list has no price";
            warnings.Add($"{Describe(g.Key, codes)} was charged at {seen} since {list.EffectiveFrom:yyyy-MM-dd}; {listPrice}.");
        }
        var matching = chargedSinceStart
            .Where(c => items.TryGetValue(c.ChargeCode, out var i) && i.UnitPrice == c.UnitPrice)
            .Select(c => c.ChargeCode).Distinct(StringComparer.OrdinalIgnoreCase).Count();
        if (matching > 0)
            notes.Add($"{matching} code{(matching == 1 ? " was" : "s were")} already charged since {list.EffectiveFrom:yyyy-MM-dd} at exactly this list's price.");

        var describe = items.Keys.Where(c => codes.TryGetValue(c, out var cc) && cc.RequiresDescription).Order(StringComparer.Ordinal).ToList();
        if (describe.Count > 0)
            notes.Add($"Charges for {string.Join(", ", describe)} need a description of the work each time.");

        if (list.EffectiveTo is null)
            notes.Add($"It has no end date. When the next contract year's list is ready, give {list.Name} an end date the day that list starts.");

        return new PriceListReadiness(blocking, warnings, notes);
    }

    public static string Range(PriceList list) =>
        list.EffectiveTo is DateOnly to
            ? $"{list.EffectiveFrom:yyyy-MM-dd} to {to.AddDays(-1):yyyy-MM-dd}"
            : $"from {list.EffectiveFrom:yyyy-MM-dd}";

    private static string Describe(string code, Dictionary<string, ChargeCode> codes) =>
        codes.TryGetValue(code, out var c) ? $"{code} ({c.Description})" : code;

    private static string Dollars(decimal amount) => amount.ToString("C", CultureInfo.GetCultureInfo("en-US"));
}
