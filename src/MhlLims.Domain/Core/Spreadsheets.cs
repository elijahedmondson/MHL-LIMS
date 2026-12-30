using System.Globalization;
using System.IO.Compression;
using System.Text;
using System.Text.RegularExpressions;
using System.Xml;
using System.Xml.Linq;
using MhlLims.Domain.Common;

namespace MhlLims.Domain.Core;

/// <summary>One sheet of a spreadsheet: its tab name, whether it is hidden, and its cells as text (row by row).</summary>
public sealed record Sheet(string Name, bool Hidden, IReadOnlyList<IReadOnlyList<string>> Grid);

/// <summary>A spreadsheet file read into sheets. Date1904: the workbook counts days from 1904 (old Mac Excel).</summary>
public sealed record Workbook(string Format, IReadOnlyList<Sheet> Sheets, bool Date1904);

/// <summary>
/// Reads .xlsx and CSV (or tab-separated) files into grids of text, with no outside libraries (the pilot's
/// pilot/core/sheets.mjs). Numbers come back as Excel stores them, so a date cell is its day number (46209); the
/// animal list reader turns those into dates. A merged cell's value is copied into every cell it covers (a group
/// written once beside several animals). Old Excel 97-2003 .xls files are refused with a message.
/// </summary>
public static partial class Spreadsheets
{
    public const int MaxBytes = 10 * 1024 * 1024;
    private const long MaxUnpackedBytes = 100L * 1024 * 1024;
    private static readonly XNamespace Main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
    private static readonly XNamespace OfficeRels = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
    private static readonly XNamespace PackageRels = "http://schemas.openxmlformats.org/package/2006/relationships";

    public static Workbook Read(byte[] bytes, string fileName)
    {
        if (bytes.Length > MaxBytes) throw new DomainException($"The file is larger than {MaxBytes / (1024 * 1024)} MB.");
        if (bytes.Length >= 8 && bytes[0] == 0xD0 && bytes[1] == 0xCF && bytes[2] == 0x11 && bytes[3] == 0xE0)
            throw new DomainException("This is an old Excel 97-2003 (.xls) file. Open it in Excel, save it as .xlsx (or CSV), and read that.");
        if (bytes.Length >= 4 && bytes[0] == 0x50 && bytes[1] == 0x4B && bytes[2] == 0x03 && bytes[3] == 0x04)
            return ReadXlsx(bytes);
        var name = Path.GetFileNameWithoutExtension(fileName ?? string.Empty);
        return new Workbook("csv", [new Sheet(name.Length == 0 ? "Sheet1" : name, false, TextToGrid(DecodeText(bytes)))], false);
    }

    // ---------- text ----------

    /// <summary>UTF-8 when the bytes are valid UTF-8, otherwise Latin-1 (close to the Windows-1252 that Excel's CSV writes).</summary>
    public static string DecodeText(byte[] bytes)
    {
        // Excel's "Unicode Text" is UTF-16 with a byte-order mark.
        if (bytes.Length >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE) return Encoding.Unicode.GetString(bytes, 2, bytes.Length - 2);
        if (bytes.Length >= 2 && bytes[0] == 0xFE && bytes[1] == 0xFF) return Encoding.BigEndianUnicode.GetString(bytes, 2, bytes.Length - 2);
        try
        {
            return new UTF8Encoding(false, true).GetString(bytes).TrimStart('\uFEFF');
        }
        catch (DecoderFallbackException)
        {
            return Encoding.Latin1.GetString(bytes);
        }
    }

    /// <summary>CSV or tab-separated text: tab if a tab appears in the first lines, else ; when it outnumbers , in the first line.</summary>
    public static IReadOnlyList<IReadOnlyList<string>> TextToGrid(string text, char? delimiter = null)
    {
        var t = (text ?? string.Empty).TrimStart('\uFEFF');
        var firstLines = t.Split('\n', 6).Take(5).ToList();
        var firstNonBlank = firstLines.FirstOrDefault(l => l.Trim().Length > 0) ?? string.Empty;
        var d = delimiter ?? (firstLines.Any(l => l.Contains('\t', StringComparison.Ordinal)) ? '\t'
            : firstNonBlank.Count(c => c == ';') > firstNonBlank.Count(c => c == ',') ? ';' : ',');
        var rows = new List<IReadOnlyList<string>>();
        var row = new List<string>();
        var cur = new StringBuilder();
        var quoted = false;
        for (var i = 0; i < t.Length; i++)
        {
            var ch = t[i];
            if (quoted)
            {
                if (ch == '"' && i + 1 < t.Length && t[i + 1] == '"') { cur.Append('"'); i++; }
                else if (ch == '"') quoted = false;
                else cur.Append(ch);
                continue;
            }
            if (ch == '"' && cur.Length == 0) quoted = true;
            else if (ch == d) { row.Add(cur.ToString().Trim()); cur.Clear(); }
            else if (ch is '\n' or '\r')
            {
                if (ch == '\r' && i + 1 < t.Length && t[i + 1] == '\n') i++;
                row.Add(cur.ToString().Trim());
                rows.Add(row);
                row = new List<string>();
                cur.Clear();
            }
            else cur.Append(ch);
        }
        if (cur.Length > 0 || row.Count > 0) { row.Add(cur.ToString().Trim()); rows.Add(row); }
        return rows;
    }

    // ---------- xlsx ----------

    private static Workbook ReadXlsx(byte[] bytes)
    {
        using var zip = new ZipArchive(new MemoryStream(bytes), ZipArchiveMode.Read);
        if (zip.Entries.Sum(e => e.Length) > MaxUnpackedBytes) throw new DomainException("The .xlsx file unpacks to more than 100 MB; it cannot be an animal list.");
        XDocument? Load(string path)
        {
            var entry = zip.GetEntry(path) ?? zip.Entries.FirstOrDefault(e => string.Equals(e.FullName, path, StringComparison.OrdinalIgnoreCase));
            if (entry is null) return null;
            using var s = entry.Open();
            using var reader = XmlReader.Create(s, new XmlReaderSettings { DtdProcessing = DtdProcessing.Prohibit, XmlResolver = null });
            return XDocument.Load(reader);
        }

        var workbook = Load("xl/workbook.xml") ?? throw new DomainException("Not a valid .xlsx file (it has no workbook).");
        var rels = Load("xl/_rels/workbook.xml.rels");
        var targets = rels?.Root?.Elements(PackageRels + "Relationship")
            .Where(r => r.Attribute("Id") is not null && r.Attribute("Target") is not null)
            .ToDictionary(r => (string)r.Attribute("Id")!, r => (string)r.Attribute("Target")!) ?? new Dictionary<string, string>();
        var shared = (Load("xl/sharedStrings.xml")?.Root?.Elements(Main + "si") ?? [])
            .Select(si => string.Concat(si.Descendants(Main + "t").Where(t => t.Parent?.Name != Main + "rPh").Select(t => t.Value)))
            .ToList();
        var pr = workbook.Root?.Element(Main + "workbookPr")?.Attribute("date1904")?.Value;
        var date1904 = pr is "1" or "true";

        var sheets = new List<Sheet>();
        foreach (var s in workbook.Root?.Element(Main + "sheets")?.Elements(Main + "sheet") ?? [])
        {
            var id = (string?)s.Attribute(OfficeRels + "id");
            if (id is null || !targets.TryGetValue(id, out var target)) continue;
            var path = target.StartsWith('/') ? target[1..] : "xl/" + (target.StartsWith("./", StringComparison.Ordinal) ? target[2..] : target);
            var xml = Load(path);
            if (xml is null) continue;
            var state = (string?)s.Attribute("state");
            sheets.Add(new Sheet((string?)s.Attribute("name") ?? $"Sheet{sheets.Count + 1}", state is "hidden" or "veryHidden", SheetGrid(xml, shared)));
        }
        if (sheets.Count == 0) throw new DomainException("The .xlsx file has no worksheet.");
        return new Workbook("xlsx", sheets, date1904);
    }

    private static List<IReadOnlyList<string>> SheetGrid(XDocument xml, List<string> shared)
    {
        var cells = new Dictionary<(int Row, int Col), string>();
        var maxRow = -1;
        var maxCol = new Dictionary<int, int>();
        var sheetData = xml.Root?.Element(Main + "sheetData");
        var nextRow = 0;
        foreach (var row in sheetData?.Elements(Main + "row") ?? [])
        {
            var r = int.TryParse((string?)row.Attribute("r"), NumberStyles.None, CultureInfo.InvariantCulture, out var rn) ? rn - 1 : nextRow;
            nextRow = r + 1;
            var nextCol = 0;
            foreach (var c in row.Elements(Main + "c"))
            {
                var col = (string?)c.Attribute("r") is { } reference ? ColumnIndex(reference) : nextCol;
                nextCol = col + 1;
                var type = (string?)c.Attribute("t");
                var v = c.Element(Main + "v")?.Value;
                var text = type switch
                {
                    "s" => int.TryParse(v, NumberStyles.None, CultureInfo.InvariantCulture, out var i) && i < shared.Count ? shared[i] : string.Empty,
                    "inlineStr" => string.Concat(c.Element(Main + "is")?.Descendants(Main + "t").Select(t => t.Value) ?? []),
                    "str" or "e" => v ?? string.Empty,
                    _ => v is null ? string.Empty : FormatNumber(v),
                };
                if (text.Length == 0) continue;
                cells[(r, col)] = text;
                maxRow = Math.Max(maxRow, r);
                maxCol[r] = Math.Max(maxCol.GetValueOrDefault(r, -1), col);
            }
        }
        // A merged cell's value belongs to every cell it covers.
        foreach (var m in xml.Root?.Element(Main + "mergeCells")?.Elements(Main + "mergeCell") ?? [])
        {
            var parts = ((string?)m.Attribute("ref") ?? string.Empty).Split(':');
            if (parts.Length != 2) continue;
            var (r1, c1) = (RowIndex(parts[0]), ColumnIndex(parts[0]));
            var (r2, c2) = (RowIndex(parts[1]), ColumnIndex(parts[1]));
            if (r1 < 0 || r2 < r1 || c2 < c1 || (r2 - r1 + 1) * (long)(c2 - c1 + 1) > 100_000) continue;
            if (!cells.TryGetValue((r1, c1), out var value)) continue;
            for (var r = r1; r <= r2; r++)
                for (var c = c1; c <= c2; c++)
                {
                    if (r == r1 && c == c1) continue;
                    cells[(r, c)] = value;
                    maxRow = Math.Max(maxRow, r);
                    maxCol[r] = Math.Max(maxCol.GetValueOrDefault(r, -1), c);
                }
        }
        var grid = new List<IReadOnlyList<string>>(maxRow + 1);
        for (var r = 0; r <= maxRow; r++)
        {
            var width = maxCol.GetValueOrDefault(r, -1) + 1;
            var line = new string[width];
            for (var c = 0; c < width; c++) line[c] = cells.GetValueOrDefault((r, c), string.Empty);
            grid.Add(line);
        }
        return grid;
    }

    /// <summary>A whole number as itself (4101, not 4101.0); others to at most ten decimals, as the pilot writes them.</summary>
    private static string FormatNumber(string v)
    {
        if (!double.TryParse(v, NumberStyles.Float, CultureInfo.InvariantCulture, out var d)) return v;
        if (Math.Abs(d) < 1e15 && d == Math.Floor(d)) return ((long)d).ToString(CultureInfo.InvariantCulture);
        return Math.Round(d, 10).ToString(CultureInfo.InvariantCulture);
    }

    /// <summary>The zero-based column of a cell reference: A1 → 0, AB7 → 27.</summary>
    public static int ColumnIndex(string reference)
    {
        var n = 0;
        foreach (var ch in reference)
        {
            if (ch is >= 'A' and <= 'Z') n = n * 26 + (ch - 'A' + 1);
            else if (ch is >= 'a' and <= 'z') n = n * 26 + (ch - 'a' + 1);
            else break;
        }
        return n - 1;
    }

    private static int RowIndex(string reference)
    {
        var m = RowDigits().Match(reference);
        return m.Success && int.TryParse(m.Value, NumberStyles.None, CultureInfo.InvariantCulture, out var r) ? r - 1 : -1;
    }

    [GeneratedRegex(@"\d+")]
    private static partial Regex RowDigits();
}
