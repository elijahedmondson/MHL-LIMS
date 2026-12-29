using System.Text.RegularExpressions;

namespace MhlLims.Domain.Core;

/// <summary>The code lists on the Reference data page.</summary>
public enum ReferenceList { RequestTypes, WorkAreas, Species, Fixatives, SubjectTypes, SpecimenTypes, EmbeddingMedia, BillingSections, Priorities, Labs }

/// <summary>
/// What the page may do with a list. Codes are never renamed or deleted: requests, tracking, charges and the
/// migrated history point at them. A code that is no longer used is made inactive (kept, but not offered for new work).
/// </summary>
public sealed record ReferenceListInfo(
    ReferenceList List, string Title, string Explanation,
    bool Editable, bool CanAdd, bool HasSortOrder, bool HasActive,
    int CodeMaxLength, int NameMaxLength, string? InUseLabel);

/// <summary>Changes to one code. Fields a list does not have are ignored.</summary>
public sealed record ReferenceEdit(string? Name, bool IsActive, int? SortOrder, string? StartAreaCode, int? TurnaroundDays);

/// <summary>Rules for the code lists (db/010_reference_and_security.sql, seeded by db/100_seed_reference_data.sql).</summary>
public static partial class ReferenceRules
{
    public static IReadOnlyList<ReferenceListInfo> Lists { get; } =
    [
        new(ReferenceList.RequestTypes, "Request types",
            "What a request is for; each starts in one work area and has a planned turnaround. PHL.exe's REQTY codes. New types need their work areas and estimate plan set up by the LIMS team.",
            Editable: true, CanAdd: false, HasSortOrder: true, HasActive: true, CodeMaxLength: 20, NameMaxLength: 200, InUseLabel: "requests"),
        new(ReferenceList.WorkAreas, "Work areas",
            "Where animals, blocks and slides are tracked. PHL.exe's area codes. Whether reaching an area finishes the item (complete) is set by the LIMS team.",
            Editable: true, CanAdd: false, HasSortOrder: true, HasActive: true, CodeMaxLength: 10, NameMaxLength: 100, InUseLabel: "requests routed through"),
        new(ReferenceList.Species, "Species",
            "Species on requests and animals. The migration maps PHL.exe's species codes onto these.",
            Editable: true, CanAdd: true, HasSortOrder: false, HasActive: true, CodeMaxLength: 10, NameMaxLength: 100, InUseLabel: "requests"),
        new(ReferenceList.Fixatives, "Fixatives",
            "How tissue arrived. PHL.exe's fixative codes; NONE is fresh or frozen tissue.",
            Editable: true, CanAdd: true, HasSortOrder: false, HasActive: true, CodeMaxLength: 20, NameMaxLength: 100, InUseLabel: "requests"),
        new(ReferenceList.SubjectTypes, "Subject types",
            "What each MHL number is. Restricted types (human material) are seen only by people with the human tissue role; the LIMS team sets which are restricted.",
            Editable: true, CanAdd: false, HasSortOrder: false, HasActive: true, CodeMaxLength: 20, NameMaxLength: 100, InUseLabel: "MHL numbers"),
        new(ReferenceList.SpecimenTypes, "Specimen types",
            "Kinds of specimen taken from a subject.",
            Editable: true, CanAdd: true, HasSortOrder: false, HasActive: true, CodeMaxLength: 20, NameMaxLength: 100, InUseLabel: "specimens"),
        new(ReferenceList.EmbeddingMedia, "Embedding media",
            "What a block is embedded in.",
            Editable: true, CanAdd: true, HasSortOrder: false, HasActive: true, CodeMaxLength: 20, NameMaxLength: 100, InUseLabel: "blocks"),
        new(ReferenceList.BillingSections, "Billing sections",
            "The price list's sections. They follow the billing worksheet, so they change with the price list, not here.",
            Editable: false, CanAdd: false, HasSortOrder: true, HasActive: false, CodeMaxLength: 20, NameMaxLength: 100, InUseLabel: "charge lines"),
        new(ReferenceList.Priorities, "Priorities",
            "Routine, priority and STAT. Fixed: the rules for due dates depend on them.",
            Editable: false, CanAdd: false, HasSortOrder: true, HasActive: false, CodeMaxLength: 1, NameMaxLength: 50, InUseLabel: "MHL numbers"),
        new(ReferenceList.Labs, "Labs",
            "HP is the MHL lab; PA, the pathology lab, has taken no requests of its own since July 2022. Fixed.",
            Editable: false, CanAdd: false, HasSortOrder: true, HasActive: true, CodeMaxLength: 4, NameMaxLength: 100, InUseLabel: "requests"),
    ];

    public static ReferenceListInfo Info(ReferenceList list) => Lists.First(l => l.List == list);

    public const int MaxTurnaroundDays = 365;
    public const int MaxSortOrder = 9999;

    /// <summary>A new code as typed: upper case, letters, digits and - _ . % only (PHL.exe has codes such as 10%NBF and QC-HP).</summary>
    public static (string? Code, IReadOnlyList<string> Problems) CheckNewCode(ReferenceListInfo info, string? code, IEnumerable<string> existingCodes)
    {
        var problems = new List<string>();
        if (!info.CanAdd) problems.Add($"New {info.Title.ToLowerInvariant()} are added by the LIMS team.");
        var c = (code ?? string.Empty).Trim().ToUpperInvariant();
        if (c.Length == 0) problems.Add("Enter a code.");
        else if (c.Length > info.CodeMaxLength) problems.Add($"A code can be at most {info.CodeMaxLength} characters.");
        else if (!CodePattern().IsMatch(c)) problems.Add("A code uses capital letters, digits and - _ . % only, and starts with a letter or digit.");
        else if (existingCodes.Contains(c, StringComparer.OrdinalIgnoreCase)) problems.Add($"{c} already exists. Make it active again instead.");
        return problems.Count == 0 ? (c, problems) : (null, problems);
    }

    /// <summary>Checks a change to one code. <paramref name="activeAreaCodes"/> = work areas that are active now.</summary>
    public static IReadOnlyList<string> CheckEdit(ReferenceListInfo info, ReferenceEdit edit, IReadOnlyCollection<string> activeAreaCodes)
    {
        var problems = new List<string>();
        if (!info.Editable) problems.Add($"{info.Title} are fixed and cannot be changed here.");
        var name = (edit.Name ?? string.Empty).Trim();
        if (name.Length == 0) problems.Add("Enter a name.");
        else if (name.Length > info.NameMaxLength) problems.Add($"The name can be at most {info.NameMaxLength} characters.");
        if (info.HasSortOrder && edit.SortOrder is int sort && (sort < 0 || sort > MaxSortOrder))
            problems.Add($"The order is a number from 0 to {MaxSortOrder}.");
        if (info.List == ReferenceList.RequestTypes)
        {
            if (edit.TurnaroundDays is int days && (days < 0 || days > MaxTurnaroundDays))
                problems.Add($"Turnaround is 0 to {MaxTurnaroundDays} days, or blank.");
            if (string.IsNullOrWhiteSpace(edit.StartAreaCode))
                problems.Add("Choose the work area the request starts in.");
            // An inactive type may keep an inactive start area; an active one must start somewhere work can happen.
            else if (edit.IsActive && !activeAreaCodes.Contains(edit.StartAreaCode.Trim(), StringComparer.OrdinalIgnoreCase))
                problems.Add($"{edit.StartAreaCode.Trim()} is not an active work area.");
        }
        return problems;
    }

    /// <summary>
    /// A work area cannot be made inactive while an active request type starts there or a billing section's charges
    /// default to it; null when it can.
    /// </summary>
    public static string? WorkAreaDeactivationProblem(
        string areaCode, IEnumerable<(string Code, string StartAreaCode, bool IsActive)> requestTypes, IEnumerable<(string Code, string DefaultAreaCode)> sections)
    {
        var types = requestTypes.Where(t => t.IsActive && string.Equals(t.StartAreaCode, areaCode, StringComparison.OrdinalIgnoreCase))
            .Select(t => t.Code).Order(StringComparer.Ordinal).ToList();
        var secs = sections.Where(s => string.Equals(s.DefaultAreaCode, areaCode, StringComparison.OrdinalIgnoreCase))
            .Select(s => s.Code).Order(StringComparer.Ordinal).ToList();
        if (types.Count == 0 && secs.Count == 0) return null;
        var parts = new List<string>();
        if (types.Count > 0) parts.Add($"request type{(types.Count == 1 ? "" : "s")} {string.Join(", ", types)} start{(types.Count == 1 ? "s" : "")} there");
        if (secs.Count > 0) parts.Add($"billing section{(secs.Count == 1 ? "" : "s")} {string.Join(", ", secs)} default{(secs.Count == 1 ? "s" : "")} to it");
        return $"{areaCode} cannot be made inactive: {string.Join(", and ", parts)}.";
    }

    [GeneratedRegex(@"^[A-Z0-9][A-Z0-9_.%-]*$")]
    private static partial Regex CodePattern();
}
