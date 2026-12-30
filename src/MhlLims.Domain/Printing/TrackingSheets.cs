using System.Globalization;
using MhlLims.Domain.Core;

namespace MhlLims.Domain.Printing;

/// <summary>The top of every page of the tracking form: the request, as PHL.exe printed it (d_req_prt).</summary>
/// <param name="ChargeType">C (charge), N (no charge) or L (cancelled), as on the legacy form.</param>
/// <param name="Contact">The team member assigned to the request (open question 43), blank until someone is.</param>
public sealed record TrackingSheetHeader(
    string LabName, string RequestNumber, string RequestTypeCode, string? RequestTypeName,
    string Investigator, string? TissueDisposition, string? Fixative, string? Species,
    string? Contact, string? Pathologist, string? ZapNumber, string? StudyTitle, string? AcucProtocol, string? IhcRequestNumber,
    DateOnly Received, DateOnly? Due, string ChargeType, int? TurnaroundDays,
    string? Description, string? NasNumber, decimal? ApprovedBudget, decimal EstimatedCost, DateOnly PrintedOn);

/// <summary>A work area column. Areas the request does not include are shaded (open question 43).</summary>
public sealed record SheetColumn(string AreaCode, string Label, bool InRequest);

/// <summary>A move of one MHL number's line between work areas (a tracking event), as the form reads it.</summary>
public sealed record SheetMove(int SubjectId, string? FromArea, string ToArea, DateTime At, string By);

/// <summary>Work recorded in the LIMS for one area: who moved the MHL number on, and the day.</summary>
public sealed record WorkDone(string By, DateOnly Date);

public sealed record SheetRow(PrintAnimal Animal, string Caption, IReadOnlyDictionary<string, WorkDone> Done);

/// <summary>One printed page: nine MHL numbers of one priority at most.</summary>
public sealed record SheetPage(int Number, int Of, string Priority, string PriorityName, IReadOnlyList<SheetRow> Rows);

public sealed record TrackingSheet(TrackingSheetHeader Header, IReadOnlyList<SheetColumn> Columns, IReadOnlyList<SheetPage> Pages, int Count);

/// <summary>
/// The MHL Request Tracking Form: a landscape sheet printed when a request is made, which staff fill in by hand
/// (initials, procedure, units and date under each work area) as the samples move through the lab. Laid out like the
/// form PHL.exe printed (d_cmp001 = d_req_prt + d_phl_prt_hp) and the pilot's (pilot/core/core.mjs trackingSheet,
/// pilot/web/views/tracking.js): a new page for each priority, nine MHL numbers to a page, each with its own Code 128
/// barcode (open questions 43 and 44).
/// </summary>
public static class TrackingSheets
{
    public const int PerPage = 9;
    public const string EntryArea = "ENTRY";
    public const string QcArea = "QC-PA";
    public const string XeniumArea = "SPATL";
    public const string OtherArea = "OTHER";

    /// <summary>The columns, in the legacy form's order. Xenium appears only when the request includes it.</summary>
    public static readonly IReadOnlyList<(string Code, string Label)> SheetAreas =
    [
        ("BLOOD", "Hema/Blood Chem"), ("NECRO", "Necro"), ("TRIMM", "Trimm"), ("EMBED", "Embed"), ("MICRO", "Micro"), ("STAIN", "Stain"),
        (XeniumArea, "Xenium"), ("IMAGE", "Image"), ("PATHO", "Path"), (OtherArea, "Other"), (QcArea, "QC"),
    ];

    public static TrackingSheet Build(TrackingSheetHeader header, IEnumerable<string> requestAreas, IReadOnlyList<PrintAnimal> animals,
        IEnumerable<SheetMove> moves, IReadOnlyDictionary<string, int> areaOrder)
    {
        ArgumentNullException.ThrowIfNull(animals);
        return new TrackingSheet(header, ColumnsFor(requestAreas), Pages(animals, Done(moves, areaOrder)), animals.Count);
    }

    /// <summary>Other and QC are always open (anything can go there); the rest only when the request includes the area.</summary>
    public static IReadOnlyList<SheetColumn> ColumnsFor(IEnumerable<string> requestAreas)
    {
        var areas = requestAreas.ToHashSet(StringComparer.OrdinalIgnoreCase);
        return SheetAreas
            .Where(a => a.Code != XeniumArea || areas.Contains(XeniumArea))
            .Select(a => new SheetColumn(a.Code, a.Label, a.Code is OtherArea or QcArea || areas.Contains(a.Code)))
            .ToList();
    }

    public static string PriorityName(string? code) => (code ?? string.Empty).Trim().ToUpperInvariant() switch
    {
        "S" => "STAT",
        "P" => "Priority",
        "R" or "" => "Routine",
        var other => other,
    };

    /// <summary>Under the MHL number: "An# 4101 · G1 F" (a sample code or non-numeric ID as it is), group and sex.</summary>
    public static string Caption(PrintAnimal a)
    {
        ArgumentNullException.ThrowIfNull(a);
        var label = (a.Label ?? string.Empty).Trim();
        var parts = new List<string>();
        if (label.Length > 0) parts.Add(a.Restricted || !label.All(char.IsAsciiDigit) ? label : $"An# {label}");
        if (!string.IsNullOrWhiteSpace(a.GroupCode)) parts.Add(a.GroupCode.Trim());
        var text = string.Join(" · ", parts);
        if (!string.IsNullOrWhiteSpace(a.Sex)) text = text.Length == 0 ? a.Sex.Trim() : $"{text} {a.Sex.Trim()}";
        return text;
    }

    /// <summary>
    /// Work already recorded in the LIMS, for a form reprinted part way: for each MHL number's line, who moved it on
    /// from each area and when (the first forward move: a move back for a recut is not the area finishing), and who
    /// completed it (the move into QC). Other, subcontractor and out-of-lab work sits beside the line rather than on
    /// it, so moves into or out of those areas always count, and so does any move into QC. A move with no "from" area
    /// (as in some migrated history) is taken as coming from where the line was before.
    /// </summary>
    public static IReadOnlyDictionary<int, IReadOnlyDictionary<string, WorkDone>> Done(IEnumerable<SheetMove> moves, IReadOnlyDictionary<string, int> areaOrder)
    {
        ArgumentNullException.ThrowIfNull(areaOrder);
        var result = new Dictionary<int, IReadOnlyDictionary<string, WorkDone>>();
        foreach (var line in moves.GroupBy(m => m.SubjectId))
        {
            var done = new Dictionary<string, WorkDone>(StringComparer.OrdinalIgnoreCase);
            string? previous = null;
            foreach (var m in line.OrderBy(m => m.At))   // OrderBy is stable: moves at the same time keep their order
            {
                var from = string.IsNullOrWhiteSpace(m.FromArea) ? previous : m.FromArea;
                previous = m.ToArea;
                if (from is null || string.Equals(from, m.ToArea, StringComparison.OrdinalIgnoreCase)) continue;
                var intoQc = string.Equals(m.ToArea, QcArea, StringComparison.OrdinalIgnoreCase);
                if (!intoQc && !IsSideArea(from) && !IsSideArea(m.ToArea) && !Ahead(from, m.ToArea, areaOrder)) continue;
                var work = new WorkDone(m.By, DateOnly.FromDateTime(m.At));
                if (!string.Equals(from, EntryArea, StringComparison.OrdinalIgnoreCase)) done.TryAdd(from, work);
                if (intoQc) done.TryAdd(QcArea, work);
            }
            result[line.Key] = done;
        }
        return result;
    }

    /// <summary>Areas beside the line of work rather than on it: Other, sent to a subcontractor, out of the lab.</summary>
    public static bool IsSideArea(string area) => area.ToUpperInvariant() is OtherArea or "TOSUB" or "OUT";

    /// <summary>Pages: STAT first, then priority, then routine (then any other code); nine MHL numbers to a page, in MHL# order.</summary>
    public static IReadOnlyList<SheetPage> Pages(IEnumerable<PrintAnimal> animals, IReadOnlyDictionary<int, IReadOnlyDictionary<string, WorkDone>> done)
    {
        ArgumentNullException.ThrowIfNull(done);
        var none = new Dictionary<string, WorkDone>();
        var chunks = new List<(string Priority, List<SheetRow> Rows)>();
        var groups = animals
            .GroupBy(a => string.IsNullOrWhiteSpace(a.Priority) ? "R" : a.Priority.Trim().ToUpperInvariant())
            .OrderBy(g => PriorityRank(g.Key)).ThenBy(g => g.Key, StringComparer.Ordinal);
        foreach (var g in groups)
        {
            var rows = g.OrderBy(a => a.PhlNumber, StringComparer.Ordinal)
                .Select(a => new SheetRow(a, Caption(a), done.TryGetValue(a.SubjectId, out var d) ? d : none))
                .ToList();
            for (var i = 0; i < rows.Count; i += PerPage) chunks.Add((g.Key, rows.GetRange(i, Math.Min(PerPage, rows.Count - i))));
        }
        return chunks.Select((c, i) => new SheetPage(i + 1, chunks.Count, c.Priority, PriorityName(c.Priority), c.Rows)).ToList();
    }

    /// <summary>The estimated turnaround printed on the form: the request type's, halved for STAT (the due date's rule).</summary>
    public static int? TurnaroundDays(int? typeDays, string? priority) => NewRequestRules.Turnaround(typeDays, priority);

    /// <summary>Dates as the legacy form prints them: 1/5/27.</summary>
    public static string ShortDate(DateOnly? date) => date?.ToString("M/d/yy", CultureInfo.InvariantCulture) ?? string.Empty;

    /// <summary>A date split for the three rows under an area's Date column: month, day, two-digit year.</summary>
    public static IReadOnlyList<string> DateParts(DateOnly date) => ShortDate(date).Split('/');

    /// <summary>Long free text shortened so the header stays the same height and each sheet prints on one page.</summary>
    public static string Cut(string? text, int max)
    {
        var t = string.Join(' ', (text ?? string.Empty).Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));
        return t.Length <= max ? t : t[..(max - 1)].TrimEnd() + "…";
    }

    private static bool Ahead(string from, string to, IReadOnlyDictionary<string, int> order) =>
        order.TryGetValue(from, out var f) && order.TryGetValue(to, out var t) && t > f;

    private static int PriorityRank(string p) => p switch { "S" => 0, "P" => 1, "R" => 2, _ => 3 };
}
