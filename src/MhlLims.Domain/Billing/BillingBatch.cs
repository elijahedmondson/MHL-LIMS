using MhlLims.Domain.Common;

namespace MhlLims.Domain.Billing;

public enum BillingBatchStatus { Open, Released }

/// <summary>
/// A billing run for one lab and period. Releasing it locks every included line and records
/// what was exported. Lines belong to the lab of their request, as in PHL.exe: since the pathology lab stopped making
/// requests (July 2022) its codes (PA001002, PA001004) are charged on MHL requests and go in the HP batch. A caller
/// that does not pass the request's lab gets the old rule (the lab of the charge code). Mirrors isEligible in
/// tools/rules-reference/rules.mjs.
/// Save the batch before releasing it so it has an Id to stamp on the lines.
/// </summary>
public class BillingBatch
{
    public int Id { get; set; }
    public string LabCode { get; set; } = string.Empty;
    public DateOnly PeriodStart { get; set; }

    /// <summary>Inclusive.</summary>
    public DateOnly PeriodEnd { get; set; }

    public BillingBatchStatus Status { get; set; } = BillingBatchStatus.Open;
    public int CreatedByUserId { get; set; }
    public DateTime CreatedAt { get; set; }
    public int? ReleasedByUserId { get; set; }
    public DateTime? ReleasedAt { get; set; }
    public string? ExportFormat { get; set; }
    public string? ExportFileName { get; set; }
    public int? LineCount { get; set; }
    public decimal? TotalAmount { get; set; }

    /// <summary>The billing file as it was sent (db/160_billing_batch_file.sql); null for batches migrated from PHL.exe.</summary>
    public string? ExportText { get; set; }

    public static BillingBatch Open(string labCode, DateOnly periodStart, DateOnly periodEnd, int createdByUserId, DateTime utcNow)
    {
        if (string.IsNullOrWhiteSpace(labCode)) throw new DomainException("A billing batch needs a lab.");
        if (periodEnd < periodStart) throw new DomainException("The billing period ends before it starts.");
        return new BillingBatch
        {
            LabCode = labCode.ToUpperInvariant(),
            PeriodStart = periodStart,
            PeriodEnd = periodEnd,
            CreatedByUserId = createdByUserId,
            CreatedAt = utcNow,
        };
    }

    /// <param name="requestLab">The lab of the line's request (HP); null to place the line by its code.</param>
    public bool IsEligible(ChargeLine line, string? requestLab = null) =>
        line.Status == ChargeLineStatus.Approved
        && line.ChargeDate >= PeriodStart
        && line.ChargeDate <= PeriodEnd
        && (!string.IsNullOrEmpty(requestLab)
            ? string.Equals(requestLab, LabCode, StringComparison.OrdinalIgnoreCase)
            : line.ChargeCode.StartsWith(LabCode, StringComparison.OrdinalIgnoreCase));

    public IReadOnlyList<ChargeLine> SelectEligible(IEnumerable<ChargeLine> lines, Func<ChargeLine, string?>? labOfRequest = null) =>
        lines.Where(l => IsEligible(l, labOfRequest?.Invoke(l))).ToList();

    public void Release(IReadOnlyCollection<ChargeLine> lines, int releasedByUserId, DateTime utcNow, string exportFormat, string exportFileName,
        Func<ChargeLine, string?>? labOfRequest = null)
    {
        if (Status != BillingBatchStatus.Open) throw new DomainException("This billing batch has already been released.");
        if (Id == 0) throw new DomainException("Save the billing batch before releasing it.");
        if (lines.Count == 0) throw new DomainException("There are no approved charge lines in this lab and period to release.");
        var ineligible = lines.FirstOrDefault(l => !IsEligible(l, labOfRequest?.Invoke(l)));
        if (ineligible is not null)
            throw new DomainException(
                $"Charge line {ineligible.Id} ({ineligible.ChargeCode}, {ineligible.ChargeDate:yyyy-MM-dd}, {ineligible.Status}) does not belong in this batch.");

        foreach (var line in lines) line.MarkReleased(Id);
        LineCount = lines.Count;
        TotalAmount = lines.Sum(l => Money.Amount(l.Units, l.UnitPrice));
        Status = BillingBatchStatus.Released;
        ReleasedByUserId = releasedByUserId;
        ReleasedAt = utcNow;
        ExportFormat = exportFormat;
        ExportFileName = exportFileName;
    }
}
