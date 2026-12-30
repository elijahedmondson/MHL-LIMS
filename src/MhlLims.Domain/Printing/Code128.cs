using System.Globalization;
using System.Text;

namespace MhlLims.Domain.Printing;

/// <summary>
/// Code 128 barcodes for request and MHL numbers on the tracking form and labels (open question 44: Code 128, one for
/// each MHL number). Drawn as SVG, so no barcode fonts are needed on any PC (ADR 0003). The same encoding as the
/// pilot's <c>code128Svg</c> (pilot/web/ui.js): an even number of digits uses code set C (two digits to a symbol, so the
/// bars are wider at the same size); anything else uses code set B. Scanners read both as the same characters.
/// </summary>
public static class Code128
{
    public const int StartB = 104;
    public const int StartC = 105;
    public const int Stop = 106;
    /// <summary>Blank modules each side: scanners need a quiet zone of at least ten.</summary>
    public const int QuietZone = 10;

    /// <summary>Bar and space widths of each symbol value (0–106), bar first; the stop symbol has a final bar.</summary>
    private static readonly string[] Patterns =
    [
        "212222", "222122", "222221", "121223", "121322", "131222", "122213", "122312", "132212", "221213", "221312", "231212", "112232",
        "122132", "122231", "113222", "123122", "123221", "223211", "221132", "221231", "213212", "223112", "312131", "311222", "321122",
        "321221", "312212", "322112", "322211", "212123", "212321", "232121", "111323", "131123", "131321", "112313", "132113", "132311",
        "211313", "231113", "231311", "112133", "112331", "132131", "113123", "113321", "133121", "313121", "211331", "231131", "213113",
        "213311", "213131", "311123", "311321", "331121", "312113", "312311", "332111", "314111", "221411", "431111", "111224", "111422",
        "121124", "121421", "141122", "141221", "112214", "112412", "122114", "122411", "142112", "142211", "241211", "221114", "413111",
        "241112", "134111", "111242", "121142", "121241", "114212", "124112", "124211", "411212", "421112", "421211", "212141", "214121",
        "412121", "111143", "111341", "131141", "114113", "114311", "411113", "411311", "113141", "114131", "311141", "411131", "211412",
        "211214", "211232", "2331112",
    ];

    /// <summary>The pattern of one symbol value (for tests and printers).</summary>
    public static string Pattern(int symbol) => Patterns[symbol];

    /// <summary>True when the value is encoded in code set C: one or more pairs of digits.</summary>
    public static bool UsesSetC(string value) =>
        value.Length > 0 && value.Length % 2 == 0 && value.All(c => c is >= '0' and <= '9');

    /// <summary>
    /// The symbol values: start, data, check symbol, stop. In code set B a character outside printable ASCII
    /// (space to ~) is encoded as "?", so a barcode never silently stands for a different number.
    /// </summary>
    public static IReadOnlyList<int> Symbols(string value)
    {
        ArgumentException.ThrowIfNullOrEmpty(value);
        var setC = UsesSetC(value);
        var data = new List<int>();
        if (setC)
            for (var i = 0; i < value.Length; i += 2) data.Add((value[i] - '0') * 10 + (value[i + 1] - '0'));
        else
            foreach (var ch in value) data.Add(ch is >= ' ' and <= '~' ? ch - 32 : '?' - 32);
        var start = setC ? StartC : StartB;
        var check = start;
        for (var i = 0; i < data.Count; i++) check += data[i] * (i + 1);
        return [start, .. data, check % 103, Stop];
    }

    /// <summary>The widths of every bar and space in turn, bar first (each digit is a number of modules).</summary>
    public static string Modules(string value) => string.Concat(Symbols(value).Select(s => Patterns[s]));

    /// <summary>
    /// An SVG drawing of the barcode, stretched to whatever box the page gives it (preserveAspectRatio none), with the
    /// quiet zone included. Empty for a blank value.
    /// </summary>
    public static string Svg(string? value, int height = 38)
    {
        if (string.IsNullOrEmpty(value)) return string.Empty;
        var inv = CultureInfo.InvariantCulture;
        var sb = new StringBuilder();
        var x = QuietZone;
        var bar = true;
        foreach (var w in Modules(value))
        {
            var width = w - '0';
            if (bar) sb.Append(inv, $"<rect x=\"{x}\" y=\"0\" width=\"{width}\" height=\"{height}\"/>");
            x += width;
            bar = !bar;
        }
        return string.Create(inv,
            $"<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 {x + QuietZone} {height}\" preserveAspectRatio=\"none\" shape-rendering=\"crispEdges\" aria-hidden=\"true\" fill=\"#111\">{sb}</svg>");
    }
}
