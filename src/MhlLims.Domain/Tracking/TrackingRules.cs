using System.Text.RegularExpressions;
using MhlLims.Domain.Core;

namespace MhlLims.Domain.Tracking;

/// <summary>What a scanned barcode turned out to be.</summary>
public enum ScanKind
{
    /// <summary>An MHL number (8 digits), also from a block or slide barcode (27000123-B3-S02) or an old label with a letter.</summary>
    MhlNumber,
    /// <summary>A request number (270123, a follow-on 270123A).</summary>
    RequestNumber,
    /// <summary>The lab's slide label: twenty fields joined by semicolons (docs/slide-label-barcode.md); its GUID is the MHL number.</summary>
    SlideLabel,
    Unknown,
}

/// <summary>A scanned barcode, read. <paramref name="Note"/>: something staff should know (a block barcode read as its MHL number, say).</summary>
public sealed record ScanResult(ScanKind Kind, string? PhlNumber, string? RequestNumber, string? Problem, string? Note = null);

/// <summary>One line of an animal (its first request, or a follow-on), as <see cref="TrackingRules.PickLine"/> chooses between them.</summary>
/// <param name="CurrentArea">Where the line is now (its latest tracking event).</param>
/// <param name="IsFirstLine">The animal's first line (not a follow-on's), which holds its records.</param>
/// <param name="Cancelled">The MHL number is cancelled on this request: never the line a scan means while another fits.</param>
public sealed record LineChoice(int SubjectId, int RequestId, string RequestNumber, bool RequestOpen, IReadOnlyCollection<string> RequestAreas,
    string? CurrentArea, bool IsFirstLine, bool Cancelled = false);

/// <summary>Whether a line can move to an area.</summary>
public enum MoveCheck { Ok, AlreadyThere, Refused }

/// <summary>
/// Tracking: moving MHL numbers through the work areas, by scanning the barcodes on the tracking form, jar labels and
/// slide labels, or from the request page (the pilot's move and moveSubjects in pilot/core/core.mjs). Each move is a
/// tracking event (trk.TrackingEvent, append-only) that says who did the work (open question 113).
/// </summary>
public static partial class TrackingRules
{
    public const string Entry = "ENTRY";
    public const string Complete = "QC-PA";

    /// <summary>
    /// The work areas of the lab's line (the pilot's AREAS, PHL.exe's codes): where the LIMS moves MHL numbers. Their
    /// order and names come from ref.WorkArea. Migrated history also uses PHL.exe's other areas (STAGE, QC-HP, TOSUB,
    /// OTHER, OUT, BILLN, ARCHV, INVES), which are shown but not offered for new moves.
    /// </summary>
    public static readonly IReadOnlyList<string> LineAreas = [Entry, "NECRO", "BLOOD", "TRIMM", "EMBED", "MICRO", "STAIN", "SPATL", "IMAGE", "PATHO", Complete];

    public static bool IsLineArea(string? code) => code is not null && LineAreas.Contains(code.Trim().ToUpperInvariant());

    /// <summary>The areas a request's MHL numbers pass through: accessioning, the request's own areas, and Complete.</summary>
    public static bool InTrack(string area, IEnumerable<string> requestAreas) =>
        area is Entry or Complete || requestAreas.Contains(area, StringComparer.OrdinalIgnoreCase);

    // ---------- reading a scan ----------

    [GeneratedRegex(@"^(?:MHL|PHL|GUID|REQUEST|REQ(?:\.?\s*ID)?)\s*(?:#|NO\.?|NUMBER)?\s*[:.]?\s*", RegexOptions.IgnoreCase)]
    private static partial Regex Prefix();

    [GeneratedRegex(@"^(\d{8})(?:[A-Z])?(?:-[A-Z0-9-]*)?$")]
    private static partial Regex Mhl();

    [GeneratedRegex(@"^(?:HP|PA)?(\d{6}[A-Z]?(?:-(?:HP|PA))?)$")]
    private static partial Regex Request();

    /// <summary>
    /// Reads what a barcode scanner typed (scanners type the barcode and press Enter): an MHL number, a request number,
    /// a block or slide barcode (its MHL number), or the lab's slide label (its GUID and request). Typed text works too,
    /// with or without "MHL#" or "Req.ID" in front.
    /// </summary>
    public static ScanResult ReadScan(string? text)
    {
        var raw = new string((text ?? string.Empty).Where(c => !char.IsControl(c)).ToArray()).Trim().TrimStart('\uFEFF');
        if (raw.Length == 0) return new ScanResult(ScanKind.Unknown, null, null, "Nothing was scanned.");

        // The slide label: ten or more fields joined by semicolons. Its other fields are never searched for numbers.
        var parts = raw.Split(';');
        if (parts.Length >= 10)
        {
            var guid = parts[3].Trim().ToUpperInvariant();
            var req = parts[1].Trim().ToUpperInvariant();
            var noRequest = req.Length == 0 || req.Trim('0').Length == 0;
            var reqNumber = noRequest ? null : Request().Match(req) is { Success: true } rm ? rm.Groups[1].Value : null;
            var labelNote = noRequest || reqNumber is not null ? "Slide label." : $"Slide label; its request \"{Clip(req, 20)}\" is not a request number.";
            if (guid.Length == 8 && guid.All(char.IsAsciiDigit))
                return new ScanResult(ScanKind.SlideLabel, guid, reqNumber, null, labelNote);
            return new ScanResult(ScanKind.SlideLabel, null, reqNumber, guid.Length == 0
                ? "This slide label has no MHL number (GUID)."
                : $"This slide label's GUID \"{Clip(guid, 20)}\" is not an 8-digit MHL number.");
        }
        if (raw.Contains(';', StringComparison.Ordinal))
            return new ScanResult(ScanKind.Unknown, null, null, "This looks like part of a slide label (too few fields): scan it again.");

        var t = Prefix().Replace(raw, string.Empty).Replace(" ", string.Empty, StringComparison.Ordinal).ToUpperInvariant();
        if (Mhl().Match(t) is { Success: true } m)
        {
            var note = t.Length == 8 ? null
                : t.Contains('-', StringComparison.Ordinal) ? $"Read as MHL number {m.Groups[1].Value} (from {Clip(t, 30)})."
                : $"Read as MHL number {m.Groups[1].Value} (an old label with a letter after it).";
            return new ScanResult(ScanKind.MhlNumber, m.Groups[1].Value, null, null, note);
        }
        if (Request().Match(t) is { Success: true } r)
            return new ScanResult(ScanKind.RequestNumber, null, r.Groups[1].Value, null);
        return new ScanResult(ScanKind.Unknown, null, null,
            $"\"{Clip(raw, 40)}\" is not an MHL number (8 digits) or a request number (6 digits, a letter after it for a follow-on).");
    }

    // ---------- which line of an animal ----------

    /// <summary>
    /// Of the lines one MHL number has (its first request and its follow-ons), the one a scan means, for a move (based on
    /// the pilot's pickRow): the line on the request the scan named (a slide label's request); else an open line whose
    /// next step is that area; else an open line whose request includes the area and that is not there yet; else an open
    /// line already there; else any open line; else the first line. When several fit, the latest request (270123B
    /// before 270123A before 270123). Cancelled lines are not chosen while another line fits.
    /// </summary>
    public static LineChoice? PickLine(IReadOnlyList<LineChoice> lines, string? requestNumber, string? toArea)
    {
        ArgumentNullException.ThrowIfNull(lines);
        if (lines.Count <= 1) return lines.Count == 1 ? lines[0] : null;
        var named = (requestNumber ?? string.Empty).Trim().ToUpperInvariant();
        if (named.Length > 0 && lines.FirstOrDefault(l => string.Equals(l.RequestNumber, named, StringComparison.OrdinalIgnoreCase)) is { } onRequest)
            return onRequest;
        var open = lines.Where(l => l.RequestOpen && !l.Cancelled).ToList();
        var area = (toArea ?? string.Empty).Trim().ToUpperInvariant();
        var list = open;
        if (area.Length > 0)
        {
            var next = open.Where(l => string.Equals(NextArea(l.RequestAreas, l.CurrentArea), area, StringComparison.Ordinal)).ToList();
            var toGo = open.Where(l => InTrack(area, l.RequestAreas) && !string.Equals(l.CurrentArea, area, StringComparison.OrdinalIgnoreCase)).ToList();
            var there = open.Where(l => string.Equals(l.CurrentArea, area, StringComparison.OrdinalIgnoreCase)).ToList();
            list = next.Count > 0 ? next : toGo.Count > 0 ? toGo : there.Count > 0 ? there : open;
        }
        if (list.Count == 0) list = lines.Where(l => l.IsFirstLine && !l.Cancelled).ToList();
        if (list.Count == 0) list = lines.Where(l => !l.Cancelled).ToList();
        if (list.Count == 0) list = lines.ToList();
        return list.OrderByDescending(l => l.RequestNumber, StringComparer.Ordinal).ThenByDescending(l => l.RequestId).First();
    }

    /// <summary>
    /// The step after <paramref name="currentArea"/> on a request's track (accessioning, the request's areas in the line's
    /// order, Complete); accessioning when it has not been tracked; null at Complete or off the line.
    /// </summary>
    public static string? NextArea(IEnumerable<string> requestAreas, string? currentArea)
    {
        ArgumentNullException.ThrowIfNull(requestAreas);
        if (string.IsNullOrWhiteSpace(currentArea)) return Entry;
        var line = LineAreas.ToList();
        var at = line.IndexOf(currentArea.Trim().ToUpperInvariant());
        if (at < 0) return null;
        var areas = requestAreas.ToList();
        // LineAreas starts with accessioning and ends with Complete, so the track keeps the line's order.
        return line.Skip(at + 1).FirstOrDefault(a => a is Entry or Complete || areas.Contains(a, StringComparer.OrdinalIgnoreCase));
    }

    // ---------- whether a move can be made ----------

    /// <summary>
    /// Whether a line can move to an area: not on a cancelled or completed request (more work on a completed request is
    /// a follow-on), not a cancelled MHL number, and not where it already is.
    /// </summary>
    public static (MoveCheck Result, string? Reason) CheckMove(string phlNumber, string requestNumber, RequestStatus requestStatus,
        SubjectStatus subjectStatus, string? currentArea, string toArea)
    {
        if (!IsLineArea(toArea)) return (MoveCheck.Refused, $"{toArea} is not a work area MHL numbers can be moved to.");
        if (subjectStatus == SubjectStatus.Cancelled) return (MoveCheck.Refused, $"{phlNumber} is cancelled on request {requestNumber}.");
        if (requestStatus == RequestStatus.Cancelled) return (MoveCheck.Refused, $"Request {requestNumber} is cancelled.");
        if (requestStatus == RequestStatus.Complete)
            return (MoveCheck.Refused, $"Request {requestNumber} is complete. For more work on {phlNumber}, make a follow-on request.");
        if (requestStatus != RequestStatus.Open) return (MoveCheck.Refused, $"Request {requestNumber} is not open.");
        if (string.Equals(currentArea, toArea, StringComparison.OrdinalIgnoreCase)) return (MoveCheck.AlreadyThere, null);
        return (MoveCheck.Ok, null);
    }

    /// <summary>A short note on a move: at most 1000 characters (the event's comment), trimmed; null when blank.</summary>
    public static string? Note(string? text) =>
        string.IsNullOrWhiteSpace(text) ? null : Clip(text.Trim(), 1000);

    private static string Clip(string s, int max) => s.Length <= max ? s : s[..max];
}
