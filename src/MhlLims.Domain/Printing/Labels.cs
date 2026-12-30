using System.Globalization;

namespace MhlLims.Domain.Printing;

/// <summary>One MHL number as the tracking form and labels show it.</summary>
/// <param name="Label">The animal's ID (or a human sample's code) from intake; on a follow-on line, its first line's.</param>
/// <param name="Restricted">Human material: its label is a sample code, never shown as "Animal …".</param>
/// <param name="Priority">R, P or S (STAT).</param>
public sealed record PrintAnimal(int SubjectId, string PhlNumber, string? Label, string? GroupCode, string? Sex, bool Restricted, string Priority);

/// <summary>
/// One label on a DYMO 30252 address label (3-1/2 × 1-1/8 in), laid out like the jar label PHL.exe printed: Req.ID,
/// Study#, Inves., Fix and Tissue Disp on the left; the MHL number (PHL# on the old label), An# and Gr# on the right;
/// and, where the old label had a row of small symbols, a Code 128 barcode of the MHL number for scanning.
/// The request's own label (<see cref="PhlNumber"/> null) shows how many MHL numbers it has, with the request number's barcode.
/// </summary>
/// <param name="Barcode">What the barcode holds: the MHL number, or the request number on the request label.</param>
/// <param name="Study">The study's ZAP number, if the request has a study.</param>
/// <param name="Investigator">As the old label printed it: LAST, FIRST TITLE in capitals.</param>
/// <param name="Restricted">Human material: the ID is a sample code, labelled ID# rather than An#.</param>
/// <param name="Count">On the request label: how many MHL numbers the request has.</param>
public sealed record JarLabel(
    string Barcode, string RequestNumber, string? PhlNumber, string? Study, string Investigator,
    string? AnimalNumber, bool Restricted, string? Group, string? Fixative, string? TissueDisposition,
    int? SubjectId = null, int Count = 0)
{
    public bool IsRequestLabel => PhlNumber is null;
}

/// <summary>A request's labels: its own, then a jar label for each MHL number (cancelled MHL numbers left off: <paramref name="LeftOff"/>).</summary>
public sealed record RequestLabelSet(int RequestId, string RequestNumber, JarLabel RequestLabel, IReadOnlyList<JarLabel> AnimalLabels, int LeftOff)
{
    /// <summary>The jar labels to print: all but those skipped.</summary>
    public IReadOnlyList<JarLabel> Chosen(IReadOnlySet<int> skip) =>
        AnimalLabels.Where(l => l.SubjectId is not int id || !skip.Contains(id)).ToList();
}

/// <summary>
/// What goes on the jar label of each MHL number, and on the request's own label. The lab prints them on a DYMO
/// LabelWriter 450 Turbo, on 30252 address labels, through its Windows driver from the browser (open question 115,
/// answered 30 December 2026), one per MHL number (question 116), in the layout of the labels PHL.exe printed.
/// </summary>
public static class RequestLabels
{
    /// <summary>The label stock, as the labels page names it.</summary>
    public const string Stock = "DYMO 30252 address labels, 1-1/8 × 3-1/2 in";

    /// <summary>The investigator as the old label printed it: "ABERNATHY, JANE DR." (last, first, title, in capitals).</summary>
    public static string InvestigatorText(string? lastName, string? firstName, string? title)
    {
        var last = (lastName ?? string.Empty).Trim();
        var rest = string.Join(' ', new[] { firstName, title }.Where(x => !string.IsNullOrWhiteSpace(x)).Select(x => x!.Trim()));
        var text = rest.Length == 0 ? last : last.Length == 0 ? rest : $"{last}, {rest}";
        return text.ToUpperInvariant();
    }

    /// <summary>"1 MHL number", "9 MHL numbers".</summary>
    public static string CountText(int count) =>
        count == 1 ? "1 MHL number" : string.Create(CultureInfo.InvariantCulture, $"{count} MHL numbers");

    /// <summary>The request's own label: the request number (and its barcode) and how many MHL numbers it has.</summary>
    public static JarLabel ForRequest(string requestNumber, string? study, string investigator, string? fixative, string? tissueDisposition, int count) =>
        new(requestNumber, requestNumber, null, Blank(study), investigator, null, false, null, Blank(fixative), Blank(tissueDisposition), null, count);

    /// <summary>The jar label of one MHL number.</summary>
    public static JarLabel ForAnimal(PrintAnimal a, string requestNumber, string? study, string investigator, string? fixative, string? tissueDisposition)
    {
        ArgumentNullException.ThrowIfNull(a);
        return new JarLabel(a.PhlNumber, requestNumber, a.PhlNumber, Blank(study), investigator, Blank(a.Label), a.Restricted, Blank(a.GroupCode),
            Blank(fixative), Blank(tissueDisposition), a.SubjectId);
    }

    private static string? Blank(string? s) => string.IsNullOrWhiteSpace(s) ? null : s.Trim();
}
