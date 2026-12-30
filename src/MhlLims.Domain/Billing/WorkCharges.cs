using System.Globalization;
using MhlLims.Domain.Common;
using MhlLims.Domain.Core;
using MhlLims.Domain.Pathology;

namespace MhlLims.Domain.Billing;

/// <summary>A price-list section an MHL number has finished by moving on, and the area that did it.</summary>
/// <param name="Skipped">The area was passed on the way (a move from Trim straight to Stain has been embedded and cut).</param>
public sealed record FinishedSection(string Section, string Area, bool Skipped);

/// <summary>Where a work charge's units came from.</summary>
public enum WorkUnitsFrom { Estimate, RequestType, Blocks }

/// <summary>
/// One charge an MHL number gets for a section: the code, its units (its share can be 0), the estimate's total for the
/// code (when shared from the estimate), and where the units came from.
/// </summary>
public sealed record WorkLine(string ChargeCode, decimal Units, decimal? Total, WorkUnitsFrom From);

/// <summary>A line of the request's estimate, as the work charges read it.</summary>
public sealed record EstimatePart(string SectionCode, string ChargeCode, decimal Units);

/// <summary>A charge already on the request, as the work charges see it.</summary>
/// <param name="IsWork">Made by a move (ChargeLine source EVENT); otherwise entered by hand, by a rule, or migrated from PHL.exe.</param>
public sealed record ChargeOnFile(int? SubjectId, string SectionCode, string ChargeCode, bool IsVoid, bool IsWork, long? SourceEventId);

/// <summary>One of the line's tracking events. <paramref name="RecutSlides"/>: an investigator's recut asked for that many extra slides.</summary>
public sealed record LineEvent(long EventId, string ToArea, bool IsRecut, decimal? RecutSlides);

/// <summary>A work charge to make: priced and checked by <see cref="ChargeCalculator"/>; it points at the event that made it.</summary>
public sealed record PlannedWorkCharge(string Section, string ChargeCode, decimal Units, string Description, long SourceEventId);

/// <summary>What one move should charge, and what it did not charge and why.</summary>
public sealed record WorkPlan(IReadOnlyList<PlannedWorkCharge> Charges, IReadOnlyList<string> Skipped);

/// <summary>The move being charged, with everything about its request and line that the rules need.</summary>
/// <param name="Index">The line's place among the request's lines in MHL-number order (its share of the estimate).</param>
/// <param name="Count">How many lines the request has.</param>
/// <param name="Blocks">Blocks the animal's approved necropsy made, for the request that made them; else null.</param>
/// <param name="LineEvents">The line's tracking events, this move included.</param>
public sealed record WorkMove(
    int SubjectId, string PhlNumber, string RequestNumber, string? From, string To, long EventId,
    IReadOnlyCollection<string> RequestAreas, IReadOnlyList<EstimatePart> Estimate, IReadOnlyList<PlanLine> Plan,
    int Count, int Index, int? Blocks, IReadOnlyList<ChargeOnFile> Charges, IReadOnlyList<LineEvent> LineEvents);

/// <summary>A later move of the MHL number's line, for deciding whether a voided work charge is made again.</summary>
/// <param name="IsRecut">An investigator's recut (sent back to Microtomy for extra slides), which is not a return for voided work.</param>
public sealed record LaterMove(long EventId, string ToArea, bool IsRecut);

/// <summary>
/// Charges for histology work, made when an MHL number moves on from the work area that did it (the pilot's
/// pilot/core/workcharges.mjs, version 17; open questions 109–112). The lab asked for trim/embed, microtomy and
/// staining to be charged as samples move on instead of being typed in by hand.
/// <list type="bullet">
/// <item>Moving forward out of Embed charges the trim/embed section (leaving Trim charges nothing: question 110), out of
/// Microtomy the microtomy section, out of Stain the staining section. A move to a later area also counts the
/// request's areas it skipped; a move straight to Complete counts only the area it leaves (question 111).</item>
/// <item>An MHL number is charged its share of the estimate's lines for the section, so the request's charges add up to
/// its estimate; with no estimate line for the section, the request type's usual work. When the animal's approved
/// necropsy recorded its blocks, the per-block codes (block, first slide, H&amp;E) are charged one per block made
/// (question 109).</item>
/// <item>Labor, reagents at cost and custom stains are never charged this way: they are entered by hand.</item>
/// <item>Once per MHL number and section: a recut is not charged again, except an investigator's recut, whose extra
/// slides (HP004002) are charged once when it leaves Microtomy again (question 112). A voided charge is made again only
/// if the MHL number has come back to the section's areas since.</item>
/// </list>
/// </summary>
public static class WorkCharges
{
    /// <summary>The work areas that make charges, and the price-list section each charges.</summary>
    public static readonly IReadOnlyDictionary<string, string> SectionOfArea =
        new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase) { ["EMBED"] = "TRIM_EMBED", ["MICRO"] = "MICROTOMY", ["STAIN"] = "STAIN" };

    /// <summary>Codes charged one per block made, when the necropsy says how many blocks there are.</summary>
    public static readonly IReadOnlyList<string> PerBlockCodes = ["HP003003", "HP004001", "HP005003"];

    /// <summary>An additional section from a block: the investigator's recut.</summary>
    public const string RecutCode = "HP004002";
    public const string MicrotomySection = "MICROTOMY";
    public const string MicrotomyArea = "MICRO";
    public const int MaxRecutSlides = 50;
    /// <summary>The procedure code on the tracking event of an investigator's recut (with IsRedo and the extra slides in Units).</summary>
    public const string RecutProcedureCode = "INV-RECUT";

    private static readonly HashSet<string> NotPerSample = new(StringComparer.OrdinalIgnoreCase) { "quarter hour", "hour", "dollar unit" };

    /// <summary>The work areas whose leaving charges a section.</summary>
    public static IReadOnlyList<string> AreasOfSection(string section) =>
        SectionOfArea.Where(kv => string.Equals(kv.Value, section, StringComparison.OrdinalIgnoreCase)).Select(kv => kv.Key).ToList();

    /// <summary>
    /// The blocks an approved necropsy made: its organs' different block numbers (an organ not collected, or with no block,
    /// makes none); null when the necropsy is not approved (or there is none), so the estimate's share is used.
    /// </summary>
    public static int? BlocksMade(NecropsyStatus? status, IEnumerable<(string? Block, bool NotCollected)> organs)
    {
        ArgumentNullException.ThrowIfNull(organs);
        if (status != NecropsyStatus.Approved) return null;
        return organs.Where(o => !o.NotCollected && !string.IsNullOrWhiteSpace(o.Block))
            .Select(o => o.Block!.Trim().ToUpperInvariant()).Distinct(StringComparer.Ordinal).Count();
    }

    /// <summary>A code charged per block, slide, pellet or sample, which can be shared out over a request's MHL numbers.</summary>
    public static bool IsPerSampleCode(ChargeCode? code) =>
        code is not null && !code.RequiresDescription && !NotPerSample.Contains((code.UnitOfMeasure ?? string.Empty).Trim());

    /// <summary>
    /// The work areas an MHL number has finished by moving from <paramref name="from"/> to <paramref name="to"/>, in the
    /// lab's <paramref name="order"/>: none for a move back or sideways; otherwise the area it leaves and, unless it goes
    /// straight to <paramref name="terminal"/> (Complete) without <paramref name="through"/>, the request's areas it skipped.
    /// </summary>
    public static IReadOnlyList<string> AreasFinished(string? from, string to, IEnumerable<string> requestAreas, IReadOnlyList<string> order,
        string terminal = "QC-PA", bool through = false)
    {
        ArgumentNullException.ThrowIfNull(order);
        var line = order.Select(a => a.ToUpperInvariant()).ToList();
        var i = from is null ? -1 : line.IndexOf(from.ToUpperInvariant());
        var j = line.IndexOf(to.ToUpperInvariant());
        if (i < 0 || j <= i) return [];
        var areas = requestAreas.Select(a => a.ToUpperInvariant()).ToHashSet();
        var done = new List<string> { line[i] };
        if (!string.Equals(line[j], terminal, StringComparison.OrdinalIgnoreCase) || through)
            done.AddRange(line.Skip(i + 1).Take(j - i - 1).Where(areas.Contains));
        return done;
    }

    /// <summary>The sections those areas charge, each once, in order.</summary>
    public static IReadOnlyList<FinishedSection> SectionsFinished(string? from, string to, IEnumerable<string> requestAreas, IReadOnlyList<string> order,
        string terminal = "QC-PA", bool through = false)
    {
        var done = new List<FinishedSection>();
        var areasFinished = AreasFinished(from, to, requestAreas, order, terminal, through);
        foreach (var area in areasFinished)
            if (SectionOfArea.TryGetValue(area, out var section) && !done.Any(d => d.Section == section))
                done.Add(new FinishedSection(section, area, !string.Equals(area, areasFinished[0], StringComparison.Ordinal)));
        return done;
    }

    /// <summary>
    /// One MHL number's share of <paramref name="total"/> units over <paramref name="count"/> MHL numbers, for the one at
    /// <paramref name="index"/> (0-based, in MHL-number order), so the shares add up to the total: whole units for a whole
    /// total (25 slides over 10 MHL numbers: the first five 3, the rest 2), hundredths otherwise (3.5 over 3: 1.17, 1.17, 1.16).
    /// </summary>
    public static decimal ShareOf(decimal total, int count, int index)
    {
        if (total <= 0 || count <= 0 || index < 0 || index >= count) return 0m;
        var step = decimal.Truncate(total) == total ? 1 : 100;
        var whole = (long)Math.Round(total * step, MidpointRounding.AwayFromZero);
        var share = whole / count;
        if (index < whole - share * count) share++;
        return (decimal)share / step;
    }

    /// <summary>
    /// The charges one MHL number gets for a section: its share of the estimate's per-sample lines for the section (two
    /// lines of one code added up); with no estimate line at all for the section, the request type's usual work per MHL
    /// number; per-block codes one per block when <paramref name="blocks"/> is known. Nothing when the estimate's lines for
    /// the section are all labor, reagents or custom stains. A share can be 0.
    /// </summary>
    public static IReadOnlyList<WorkLine> Lines(string section, IEnumerable<EstimatePart> estimate, IEnumerable<PlanLine> plan, int count, int index,
        Func<string, ChargeCode?> codeOf, int? blocks = null)
    {
        ArgumentNullException.ThrowIfNull(codeOf);
        WorkLine ByBlock(WorkLine l) =>
            blocks is int b && b > 0 && PerBlockCodes.Contains(l.ChargeCode, StringComparer.OrdinalIgnoreCase) ? new WorkLine(l.ChargeCode, b, null, WorkUnitsFrom.Blocks) : l;

        var inSection = estimate.Where(l => string.Equals(l.SectionCode, section, StringComparison.OrdinalIgnoreCase)).ToList();
        if (inSection.Count > 0)
        {
            var totals = new List<(string Code, decimal Total)>();
            foreach (var l in inSection.Where(l => IsPerSampleCode(codeOf(l.ChargeCode))))
            {
                var code = l.ChargeCode.ToUpperInvariant();
                var at = totals.FindIndex(t => t.Code == code);
                if (at < 0) totals.Add((code, Money.Round(l.Units)));
                else totals[at] = (code, Money.Round(totals[at].Total + l.Units));
            }
            return totals.Select(t => ByBlock(new WorkLine(t.Code, ShareOf(t.Total, count, index), t.Total, WorkUnitsFrom.Estimate))).ToList();
        }
        return plan.Where(p => string.Equals(p.SectionCode, section, StringComparison.OrdinalIgnoreCase) && IsPerSampleCode(codeOf(p.ChargeCode)))
            .Select(p => ByBlock(new WorkLine(p.ChargeCode.ToUpperInvariant(), p.UnitsPerSubject, null, WorkUnitsFrom.RequestType)))
            .Where(l => l.Units > 0)
            .ToList();
    }

    /// <summary>The description on an automatic charge: what was done, and where its units came from.</summary>
    public static string Note(string areaName, string toName, bool skipped, WorkLine line, int count)
    {
        ArgumentNullException.ThrowIfNull(line);
        var what = skipped ? $"{areaName} (passed on the way to {toName})" : $"Moved on from {areaName}";
        var inv = CultureInfo.InvariantCulture;
        var why = line.From switch
        {
            WorkUnitsFrom.Blocks => string.Create(inv, $"one per block the necropsy made ({line.Units:0.##})"),
            WorkUnitsFrom.Estimate when count > 1 => string.Create(inv, $"{line.Units:0.##} of the estimate's {line.Total:0.##} for {count} MHL numbers"),
            WorkUnitsFrom.Estimate => "as estimated",
            _ => "the request type's usual work (the estimate has no line for it)",
        };
        return $"{what}; {why}";
    }

    /// <summary>The description on an investigator's recut charge.</summary>
    public static string RecutNote(decimal slides) =>
        string.Create(CultureInfo.InvariantCulture, $"Investigator's recut: {slides:0.##} extra slide{(slides == 1 ? "" : "s")}");

    /// <summary>
    /// Whether a section whose work charges were all voided is charged again: only if the MHL number has since come back to
    /// the section's areas (moved on by mistake, the charge voided, moved back, now moved on for real). Otherwise the void
    /// stands: someone decided not to charge it. <paramref name="lastChargeEventId"/>: the move that made the latest of them.
    /// </summary>
    public static bool ChargeAgainAfterVoid(string section, long lastChargeEventId, IEnumerable<LaterMove> moves, IReadOnlyList<string> order)
    {
        ArgumentNullException.ThrowIfNull(order);
        var line = order.Select(a => a.ToUpperInvariant()).ToList();
        var upTo = AreasOfSection(section).Select(a => line.IndexOf(a.ToUpperInvariant())).DefaultIfEmpty(-1).Max();
        return moves.Any(m => m.EventId > lastChargeEventId && !m.IsRecut
                              && line.IndexOf(m.ToArea.ToUpperInvariant()) is var at && at >= 0 && at <= upTo);
    }

    /// <summary>
    /// What one move charges (the pilot's chargeWork): for each section it finishes, an investigator's recut waiting to be
    /// charged (once, even if voided since), then the section's work unless the MHL number was charged for it already (a
    /// voided charge only after it came back to the section), skipping a code the request already has entered by hand or
    /// migrated, for all its MHL numbers or for this one. The caller prices each charge and saves it.
    /// </summary>
    public static WorkPlan PlanFor(WorkMove move, IReadOnlyList<string> order, Func<string, ChargeCode?> codeOf, Func<string, string> areaName,
        Func<string, string> sectionName)
    {
        ArgumentNullException.ThrowIfNull(move);
        ArgumentNullException.ThrowIfNull(areaName);
        ArgumentNullException.ThrowIfNull(sectionName);
        var charges = new List<PlannedWorkCharge>();
        var skipped = new List<string>();
        void Skip(string message) { if (!skipped.Contains(message, StringComparer.Ordinal)) skipped.Add(message); }
        var recutEvents = move.LineEvents.Where(e => e.IsRecut).Select(e => e.EventId).ToHashSet();

        foreach (var s in SectionsFinished(move.From, move.To, move.RequestAreas, order))
        {
            if (string.Equals(s.Section, MicrotomySection, StringComparison.OrdinalIgnoreCase))
            {
                foreach (var rc in move.LineEvents.Where(e => e.IsRecut && e.EventId < move.EventId && e.RecutSlides is > 0
                                                              && string.Equals(e.ToArea, MicrotomyArea, StringComparison.OrdinalIgnoreCase)))
                {
                    if (move.Charges.Any(c => c.IsWork && c.SourceEventId == rc.EventId)) continue;
                    var slides = rc.RecutSlides!.Value;
                    charges.Add(new PlannedWorkCharge(MicrotomySection, RecutCode, slides, RecutNote(slides), rc.EventId));
                }
            }

            var mine = move.Charges.Where(c => c.IsWork && c.SubjectId == move.SubjectId && c.SourceEventId is long id && !recutEvents.Contains(id)
                                               && string.Equals(c.SectionCode, s.Section, StringComparison.OrdinalIgnoreCase)).ToList();
            if (mine.Any(c => !c.IsVoid)) continue;
            if (mine.Count > 0 && !ChargeAgainAfterVoid(s.Section, mine.Max(c => c.SourceEventId!.Value),
                    move.LineEvents.Select(e => new LaterMove(e.EventId, e.ToArea, e.IsRecut)), order))
                continue;

            var lines = Lines(s.Section, move.Estimate, move.Plan, move.Count, move.Index, codeOf, move.Blocks);
            if (lines.Count == 0)
            {
                Skip(move.Estimate.Any(e => string.Equals(e.SectionCode, s.Section, StringComparison.OrdinalIgnoreCase))
                    ? $"Nothing was charged automatically for {sectionName(s.Section)} on {move.RequestNumber}: the estimate's lines for it are labor, reagents or custom stains (or codes not on the price list), which are entered by hand."
                    : $"Nothing was charged for {sectionName(s.Section)} on {move.RequestNumber}: the estimate has no line for it and the request type no usual work for it.");
                continue;
            }
            foreach (var wl in lines.Where(l => l.Units > 0))
            {
                var byHand = move.Charges.FirstOrDefault(c => !c.IsVoid && !c.IsWork
                                                             && string.Equals(c.SectionCode, s.Section, StringComparison.OrdinalIgnoreCase)
                                                             && string.Equals(c.ChargeCode, wl.ChargeCode, StringComparison.OrdinalIgnoreCase)
                                                             && (c.SubjectId is null || c.SubjectId == move.SubjectId));
                if (byHand is not null)
                {
                    Skip(byHand.SubjectId is null
                        ? $"{wl.ChargeCode} was not charged automatically: request {move.RequestNumber} already has {wl.ChargeCode} charged by hand for all its MHL numbers."
                        : $"{wl.ChargeCode} was not charged to {move.PhlNumber}: it already has one entered by hand.");
                    continue;
                }
                charges.Add(new PlannedWorkCharge(s.Section, wl.ChargeCode, wl.Units, Note(areaName(s.Area), areaName(move.To), s.Skipped, wl, move.Count), move.EventId));
            }
        }
        return new WorkPlan(charges, skipped);
    }

    /// <summary>Why an investigator's recut cannot be recorded, or null (1 to 50 extra slides, back to Microtomy).</summary>
    public static string? RecutProblem(string toArea, decimal slides)
    {
        if (!string.Equals(toArea, MicrotomyArea, StringComparison.OrdinalIgnoreCase)) return "An investigator's recut sends MHL numbers back to Microtomy.";
        if (slides < 1 || slides > MaxRecutSlides || decimal.Truncate(slides) != slides)
            return $"Say how many extra slides the investigator asked for (1 to {MaxRecutSlides}).";
        return null;
    }
}
