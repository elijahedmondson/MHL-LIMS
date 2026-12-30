using System.Globalization;

namespace MhlLims.Domain.Billing;

public enum BillingReviewOutcome { Ok, CorrectionsNeeded }

/// <summary>
/// Someone checked a request's charges: the "BILLING QC" row of the billing worksheet (billing.BillingReview). The
/// charges themselves are approved one by one, or all pending at once.
/// </summary>
public class BillingReview
{
    public int Id { get; set; }
    public int RequestId { get; set; }
    public int ReviewedByUserId { get; set; }
    public DateTime ReviewedAt { get; set; }
    public BillingReviewOutcome Outcome { get; set; }
    public string? Comment { get; set; }
}

/// <summary>A charge already on the request that may be the same work as one being added by hand.</summary>
public sealed record ChargeSeen(int? SubjectId, string ChargeCode, decimal Units, bool IsWork, bool IsVoid);

/// <summary>
/// Rules for charges entered by hand and for billing QC (the pilot's addCharge, editCharge, voidCharge, adjustCharge,
/// approvePending and review in pilot/core/core.mjs). Pricing, sections and the request's charge type are checked by
/// <see cref="ChargeCalculator"/>; the line's own life cycle (approve, return, void, adjust) by <see cref="ChargeLine"/>.
/// </summary>
public static class ChargeEntryRules
{
    public const int MaxNoteLength = 500;
    public const int MaxReasonLength = 300;

    /// <summary>Codes that need a note even though the price list does not mark them "(DEFINE)".</summary>
    public static readonly IReadOnlyDictionary<string, string> NoteNeeded = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
    {
        // Pathologist labor is only for time beyond reading the slides (open question 22).
        ["PA001004"] = "Say what the pathologist time was for (a consult, special scoring, image analysis or cytology review).",
    };

    /// <summary>Why the note is missing, or null.</summary>
    public static string? NoteProblem(string chargeCode, string? note) =>
        NoteNeeded.TryGetValue(chargeCode, out var why) && string.IsNullOrWhiteSpace(note) ? why : null;

    /// <summary>A charge is dated between the request's received date and today.</summary>
    public static string? DateProblem(DateOnly chargeDate, DateOnly receivedDate, DateOnly today)
    {
        if (chargeDate > today) return "The charge date cannot be in the future.";
        if (chargeDate < receivedDate) return string.Create(CultureInfo.InvariantCulture, $"The charge date is before the request was received ({receivedDate:yyyy-MM-dd}).");
        return null;
    }

    /// <summary>
    /// A warning when a code typed by hand was already charged as the MHL numbers moved on (for that MHL number, or for any
    /// of them when the new charge is for the whole request): it may be the same work twice (the pilot's addCharge).
    /// </summary>
    public static string? AutoChargedWarning(string chargeCode, int? subjectId, string requestNumber, IEnumerable<ChargeSeen> existing)
    {
        var auto = existing.Where(c => c.IsWork && !c.IsVoid && string.Equals(c.ChargeCode, chargeCode, StringComparison.OrdinalIgnoreCase)
                                       && (subjectId is null || c.SubjectId == subjectId)).ToList();
        if (auto.Count == 0) return null;
        var units = auto.Sum(c => c.Units);
        return string.Create(CultureInfo.InvariantCulture,
            $"{chargeCode} was already charged on {requestNumber} as its MHL numbers moved on ({auto.Count} line{(auto.Count == 1 ? "" : "s")}, {units:0.##} units). Check this is not the same work charged twice; void one if it is.");
    }

    /// <summary>
    /// Why an adjustment of a released charge cannot be made: a change in units (at most two decimals), a reason, and in
    /// all not reversing more than was charged (<paramref name="priorAdjustments"/>: the units of its live adjustments so far).
    /// </summary>
    public static string? AdjustmentProblem(decimal originalUnits, decimal priorAdjustments, decimal delta, string? reason)
    {
        if (delta == 0 || decimal.Round(delta, 2) != delta) return "Enter a change in units that is not zero, with at most two decimals.";
        if (string.IsNullOrWhiteSpace(reason)) return "An adjustment needs a reason.";
        if (originalUnits + priorAdjustments + delta < 0) return "The adjustments would reverse more units than were charged.";
        return null;
    }

    /// <summary>A short note or reason: trimmed, cut to the column, null when blank.</summary>
    public static string? Clean(string? text, int max)
    {
        if (string.IsNullOrWhiteSpace(text)) return null;
        var t = text.Trim();
        return t.Length > max ? t[..max] : t;
    }

    /// <summary>Where a charge came from, as the request page says it.</summary>
    public static string SourceLabel(ChargeSourceType source) => source switch
    {
        ChargeSourceType.Event => "as the samples moved on",
        ChargeSourceType.Manual => "entered by hand",
        ChargeSourceType.Rule => "by a charge rule",
        ChargeSourceType.Adjustment => "adjustment of a billed charge",
        ChargeSourceType.Migrated => "from PHL.exe",
        _ => source.ToString(),
    };
}
