using System.Globalization;
using System.Text.RegularExpressions;

namespace MhlLims.Domain.Core;

/// <summary>A column the animal list reader knows: its key, heading, longest value and the headings that name it.</summary>
public sealed record AnimalListColumn(string Key, string Title, int Max, IReadOnlyList<string> Aliases);

/// <summary>The header row found in a sheet: its zero-based row, each known column's index and heading, and headings not read.</summary>
public sealed record HeaderRow(int Row, IReadOnlyDictionary<string, int> Map, IReadOnlyDictionary<string, string> Headings, IReadOnlyList<string> Unknown, int Score);

/// <summary>One animal of the list, as read (blank values are empty strings), with its own problems and warnings.</summary>
public sealed record ListedAnimal(
    int Row, string Label, string GroupCode, string Sex, string Strain, string Genotype, DateOnly? Dob, string Age, string Cage,
    string Treatment, string Priority, DateOnly? NecropsyDate, string Tissues, string Notes, IReadOnlyList<string> Problems, IReadOnlyList<string> Warnings);

public sealed record GroupSummary(string Code, int Count, int Female, int Male, IReadOnlyList<string> Treatments);

/// <summary>An existing study group, for matching the list's group codes (the study's spelling wins).</summary>
public sealed record KnownGroup(string Code, string? Sex);

public sealed record AnimalListOptions(DateOnly Today, bool Phi = false, IReadOnlyList<KnownGroup>? StudyGroups = null, bool HasStudy = true,
    int? Expected = null, bool Necropsy = false, bool Date1904 = false);

/// <summary>The animal list read and checked. Problems stop it being used; warnings say what will happen.</summary>
public sealed record AnimalListResult(
    int? HeaderRow, IReadOnlyList<ListedAnimal> Animals, IReadOnlyList<string> Problems, IReadOnlyList<string> Warnings,
    IReadOnlyList<string> Columns, IReadOnlyList<GroupSummary> Groups, int Female, int Male, int NoSex)
{
    public bool Usable => Problems.Count == 0 && Animals.Count > 0;
}

/// <summary>
/// Reads the investigator's animal list: one line per animal, in any sheet, with headings found by their usual names
/// ("Mouse #", "Gender", "DOB", "Cage card" ...). A port of the pilot's pilot/core/animallist.mjs, with its rules and
/// messages: the header is the row in the first 25 that names the most columns including the animal ID; the list
/// ends at the first empty line or a totals line; dates may be typed in several ways or stored as Excel day numbers
/// (a column of 5/4/2026 is read day-first if any first number is over 12); dates of birth are not kept for human
/// samples or organoid lines, and ages over 89 become "90 or older".
/// </summary>
public static partial class AnimalLists
{
    public const int MaxAnimals = 500;

    public static IReadOnlyList<AnimalListColumn> Columns { get; } =
    [
        new("label", "Animal ID", 30, ["animal id", "animal", "animal no", "animal number", "animal #", "mouse id", "mouse", "mouse no", "mouse number", "rat id", "rat", "ear tag", "eartag", "tag", "tag no", "id", "subject", "subject id", "sample id", "sample", "case", "case id", "specimen id", "animal identifier"]),
        new("groupCode", "Group", 20, ["group", "group code", "grp", "group no", "group number", "cohort", "arm", "study group", "treatment group", "dose group"]),
        new("sex", "Sex", 10, ["sex", "gender", "m f", "f m"]),
        new("strain", "Strain", 100, ["strain", "strain stock", "stock", "line", "mouse line", "background", "strain background"]),
        new("genotype", "Genotype", 100, ["genotype", "geno", "genotypes", "allele", "alleles", "model"]),
        new("dob", "Date of birth", 30, ["date of birth", "dob", "birth date", "birthdate", "born", "birthday", "d o b"]),
        new("age", "Age", 30, ["age", "age weeks", "age wk", "age wks", "age days", "age at necropsy"]),
        new("cage", "Cage", 30, ["cage", "cage id", "cage card", "cage no", "cage number", "cage #", "cage card no", "cage card number"]),
        new("treatment", "Treatment", 200, ["treatment", "treatments", "dose", "dosing", "compound", "test article", "regimen", "drug"]),
        new("priority", "Priority", 20, ["priority", "stat", "urgent", "urgency"]),
        new("necropsyDate", "Requested necropsy date", 30, ["requested necropsy date", "necropsy date", "date of necropsy", "harvest date", "sac date", "euthanasia date", "termination date", "takedown date"]),
        new("tissues", "Tissues, if different from the protocol", 300, ["tissues if different from the protocol", "tissues", "tissue", "tissues wanted", "tissues to collect", "organs wanted", "organs to collect"]),
        new("notes", "Notes", 300, ["notes", "note", "comments", "comment", "remarks", "observations", "other"]),
    ];

    // Header words that can start a longer header ("Sex (M/F)"); generic words such as "animal" or "id" match only alone.
    private static readonly string[] Prefixes = ["animal id", "mouse id", "ear tag", "group", "sex", "gender", "strain", "genotype", "date of birth", "dob", "birth date", "age", "cage", "treatment", "priority", "requested necropsy date", "necropsy date", "tissues", "notes", "comments"];
    // IDs that could head any table (an instrument export has "Sample ID"): enough for a header only beside another column.
    private static readonly string[] GenericId = ["id", "sample", "sample id", "subject", "subject id", "case", "case id", "specimen id", "tag", "tag no"];
    private static readonly string[] Months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

    public static string NormHeader(string? v)
    {
        var s = (v ?? string.Empty).ToLowerInvariant().Replace("#", " # ", StringComparison.Ordinal);
        s = NonWord().Replace(s, " ");
        s = Spaces().Replace(s, " ").Trim();
        s = TrailingHash().Replace(s, string.Empty).Trim();
        return s;
    }

    /// <summary>The column a heading names, and how sure that is (an exact alias early in its list ranks highest).</summary>
    public static (string Key, int Rank, bool Generic)? MatchHeader(string? v)
    {
        var h = NormHeader(v);
        if (h.Length == 0) return null;
        var tries = h.EndsWith('s') ? new[] { h, h[..^1] } : new[] { h };
        foreach (var t in tries)
            foreach (var c in Columns)
            {
                var i = IndexOf(c.Aliases, t);
                if (i >= 0) return (c.Key, 1000 - i - (t == h ? 0 : 1), c.Key == "label" && GenericId.Contains(t));
            }
        foreach (var p in Prefixes)
            if (h.StartsWith(p + " ", StringComparison.Ordinal))
                return (Columns.First(c => c.Aliases.Contains(p)).Key, 100, false);
        return null;
    }

    /// <summary>The header row: in the first 25 rows, the one naming the most columns, including the animal ID.</summary>
    public static HeaderRow? FindHeader(IReadOnlyList<IReadOnlyList<string>> grid)
    {
        HeaderRow? best = null;
        for (var r = 0; r < Math.Min(25, grid.Count); r++)
        {
            var pick = new Dictionary<string, (int Rank, bool Generic, int Col, string Header)>();
            var unknown = new List<string>();
            var row = grid[r];
            for (var c = 0; c < row.Count; c++)
            {
                var cell = row[c] ?? string.Empty;
                var m = MatchHeader(cell);
                if (m is null) { if (cell.Trim().Length > 0) unknown.Add(cell.Trim()); continue; }
                if (!pick.TryGetValue(m.Value.Key, out var had) || m.Value.Rank > had.Rank)
                {
                    if (pick.ContainsKey(m.Value.Key)) unknown.Add(had.Header);
                    pick[m.Value.Key] = (m.Value.Rank, m.Value.Generic, c, cell.Trim());
                }
                else unknown.Add(cell.Trim());
            }
            if (!pick.TryGetValue("label", out var label)) continue;
            var score = pick.Count;
            if (label.Generic && score < 2) continue;
            if (best is null || score > best.Score)
                best = new HeaderRow(r, pick.ToDictionary(p => p.Key, p => p.Value.Col), pick.ToDictionary(p => p.Key, p => p.Value.Header), unknown, score);
        }
        return best;
    }

    /// <summary>The sheet that holds the animal list: hidden sheets left out; the best header wins, then the first tab.</summary>
    public static (Sheet Sheet, HeaderRow Header)? PickSheet(Workbook workbook) =>
        workbook.Sheets
            .Select((s, i) => (Sheet: s, Header: s.Hidden ? null : FindHeader(s.Grid), Index: i))
            .Where(x => x.Header is not null)
            .OrderByDescending(x => x.Header!.Score).ThenBy(x => x.Index)
            .Select(x => ((Sheet, HeaderRow)?)(x.Sheet, x.Header!))
            .FirstOrDefault();

    // ---------- values ----------

    /// <summary>A date as typed or as Excel stores it (a day number). Month first unless told otherwise or the first number is over 12.</summary>
    public static (DateOnly? Value, string? Error) ParseDate(string? v, DateOnly today, string? order = null, bool date1904 = false)
    {
        var s = TimePart().Replace((v ?? string.Empty).Trim(), string.Empty);
        if (s.Length == 0) return (null, null);
        Match m;
        if (WholeOrDecimal().IsMatch(s))
        {
            var n = (long)Math.Floor(double.Parse(s, CultureInfo.InvariantCulture)) + (date1904 ? 1462 : 0);
            if (n is >= 61 and < 2958466) return (DateOnly.FromDateTime(new DateTime(1899, 12, 30).AddDays(n)), null);
            return (null, $"{s} is not a date.");
        }
        DateOnly? result = null;
        if ((m = YearFirst().Match(s)).Success) result = Make(Int(m, 1), Int(m, 2), Int(m, 3));
        else if ((m = DayOrMonthFirst().Match(s)).Success)
        {
            int a = Int(m, 1), b = Int(m, 2), y = FullYear(Int(m, 3), today);
            var dayFirst = order is not null ? order == "DMY" : a > 12;
            result = dayFirst ? Make(y, b, a) : Make(y, a, b);
        }
        else if ((m = DayMonthName().Match(s)).Success)
        {
            var mo = MonthOf(m.Groups[2].Value);
            result = mo > 0 ? Make(FullYear(Int(m, 3), today), mo, Int(m, 1)) : null;
        }
        else if ((m = MonthNameDay().Match(s)).Success)
        {
            var mo = MonthOf(m.Groups[1].Value);
            result = mo > 0 ? Make(Int(m, 3), mo, Int(m, 2)) : null;
        }
        return result is not null ? (result, null) : (null, $"“{s}” is not a date MHL can read; use year-month-day, for example 2026-05-04.");
    }

    /// <summary>Day first or month first for a column like 5/4/2026: DMY if any first number is over 12, MDY if any second is; both = MIXED.</summary>
    public static string DateOrder(IEnumerable<string> values)
    {
        bool dmy = false, mdy = false;
        foreach (var v in values)
        {
            var m = NumericDateStart().Match((v ?? string.Empty).Trim());
            if (!m.Success) continue;
            int a = Int(m, 1), b = Int(m, 2);
            if (a > 12 && b > 12) continue;
            if (a > 12) dmy = true;
            if (b > 12) mdy = true;
        }
        return dmy && mdy ? "MIXED" : dmy ? "DMY" : "MDY";
    }

    public static (string Value, string? Error) ParseSex(string? v)
    {
        var s = (v ?? string.Empty).Trim().ToLowerInvariant();
        if (s.Length == 0) return (string.Empty, null);
        if (s is "f" or "female" or "fem" or "♀") return ("F", null);
        if (s is "m" or "male" or "♂") return ("M", null);
        if (s is "u" or "unknown" or "unk" or "?" or "n/a" or "na" or "nd" or "not known") return ("U", null);
        return (v!.Trim(), $"Sex “{v.Trim()}” should be F, M or U.");
    }

    public static (string Value, string? Warning) ParsePriority(string? v)
    {
        var s = (v ?? string.Empty).Trim().ToLowerInvariant();
        if (s.Length == 0 || s is "r" or "routine" or "normal" or "standard" or "no" or "n" or "false" or "0") return (string.Empty, null);
        if (s is "s" or "stat" or "urgent" or "yes" or "y" or "true" or "1" or "asap") return ("S", null);
        if (s is "p" or "priority" or "high") return ("P", null);
        return (string.Empty, $"Priority “{v!.Trim()}” was not understood; it is treated as routine.");
    }

    // ---------- the whole list ----------

    /// <summary>Reads the best sheet of a workbook. Null header = no header row with an animal ID column.</summary>
    public static AnimalListResult Read(Workbook workbook, AnimalListOptions options)
    {
        var pick = PickSheet(workbook);
        return pick is null
            ? Read([], options with { Date1904 = workbook.Date1904 }, null)
            : Read(pick.Value.Sheet.Grid, options with { Date1904 = workbook.Date1904 }, pick.Value.Header);
    }

    public static AnimalListResult Read(IReadOnlyList<IReadOnlyList<string>> grid, AnimalListOptions o, HeaderRow? header = null)
    {
        var h = header ?? FindHeader(grid);
        var problems = new List<string>();
        var warnings = new List<string>();
        if (h is null)
        {
            problems.Add($"No header row with an animal ID column was found. The template's headings are: {string.Join(", ", Columns.Select(c => c.Title))}.");
            return new AnimalListResult(null, [], problems, warnings, [], [], 0, 0, 0);
        }
        string Cell(int r, string key) =>
            h.Map.TryGetValue(key, out var col) && r < grid.Count && col < grid[r].Count ? (grid[r][col] ?? string.Empty).Trim() : string.Empty;
        bool Blank(int r) => !h.Map.Keys.Any(k => Cell(r, k).Length > 0);

        // The list ends at the first empty line after it, or at a totals or signature line.
        var rows = new List<int>();
        var end = grid.Count;
        int? stoppedAt = null;
        for (var r = h.Row + 1; r < grid.Count; r++)
        {
            if (Blank(r)) { if (rows.Count > 0) { end = r; break; } continue; }
            var label = Cell(r, "label");
            if (TotalsLine().IsMatch(label) || SignatureLine().IsMatch(label)) { end = r; stoppedAt = r; break; }
            if (rows.Count > MaxAnimals) { end = r; break; }
            rows.Add(r);
        }
        // Lines after the list (after the totals line itself, when there is one) that hold something.
        var belowStart = stoppedAt is not null ? end + 1 : end;
        var below = Enumerable.Range(belowStart, Math.Max(0, grid.Count - belowStart)).Where(r => !Blank(r)).Select(r => r + 1).ToList();
        if (below.Count > 0)
        {
            var one = below.Count == 1;
            warnings.Add($"Line{(one ? "" : "s")} {(one ? below[0].ToString(CultureInfo.InvariantCulture) : $"{below[0]} to {below[^1]}")}, below {(stoppedAt is not null ? "a totals or signature line" : "an empty line")}, {(one ? "was" : "were")} not read. " +
                         $"If {(one ? "it is an animal" : "they are animals")}, {(stoppedAt is not null ? (one ? "move it above that line" : "move them above that line") : "remove the empty line")} and read the file again.");
        }

        var order = h.Map.ContainsKey("dob") ? DateOrder(rows.Select(r => Cell(r, "dob"))) : "MDY";
        string? necropsyOrder = h.Map.ContainsKey("necropsyDate") ? DateOrder(rows.Select(r => Cell(r, "necropsyDate"))) : null;
        if (order == "MIXED")
            problems.Add("The dates of birth mix day-first and month-first (some read as 16/7, others as 7/16). Write them as year-month-day, for example 2026-05-04.");

        var animals = rows.Select(r => Normalize(r, k => Cell(r, k), o, order == "MIXED" ? null : order, necropsyOrder == "MIXED" ? null : necropsyOrder)).ToList();
        if (animals.Count == 0) problems.Add("The sheet has a header row but no animals under it.");
        if (animals.Count > MaxAnimals) problems.Add($"A request can have at most {MaxAnimals} MHL numbers; the list has more than that.");

        // The same ID twice.
        var seen = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        for (var i = 0; i < animals.Count; i++)
        {
            var a = animals[i];
            if (a.Label.Length == 0) continue;
            if (seen.TryGetValue(a.Label, out var firstRow)) animals[i] = a with { Problems = [.. a.Problems, $"Animal ID {a.Label} is also on line {firstRow}."] };
            else seen[a.Label] = a.Row;
        }

        // Groups: an existing study's spelling of a code wins; codes it lacks will be added.
        if (o.StudyGroups is { } groups)
        {
            var known = groups.GroupBy(g => g.Code, StringComparer.OrdinalIgnoreCase).ToDictionary(g => g.Key, g => g.First(), StringComparer.OrdinalIgnoreCase);
            var added = new List<string>();
            var clash = new List<string>();
            for (var i = 0; i < animals.Count; i++)
            {
                var a = animals[i];
                if (a.GroupCode.Length == 0) continue;
                if (!known.TryGetValue(a.GroupCode, out var k))
                {
                    if (!added.Contains(a.GroupCode, StringComparer.OrdinalIgnoreCase)) added.Add(a.GroupCode);
                    continue;
                }
                animals[i] = a = a with { GroupCode = k.Code };
                if (k.Sex is "F" or "M" && a.Sex is "F" or "M" && a.Sex != k.Sex)
                    clash.Add($"line {a.Row} ({a.Label}) is {(a.Sex == "F" ? "female" : "male")} in {k.Code}, a {(k.Sex == "F" ? "female" : "male")} group");
            }
            if (added.Count > 0)
                warnings.Add($"Group{(added.Count == 1 ? "" : "s")} {string.Join(", ", added)} {(added.Count == 1 ? "is" : "are")} not in the study yet and will be added to it.");
            if (clash.Count > 0)
                warnings.Add($"Check the sex: {string.Join("; ", clash.Take(5))}{(clash.Count > 5 ? $"; and {clash.Count - 5} more" : "")}.");
        }
        if (!o.HasStudy && animals.Any(a => a.GroupCode.Length > 0))
            warnings.Add("There is no study, so the groups are not kept. Choose an existing study or a new one to keep them as the study's groups.");

        var summary = Summarize(animals);
        if (o.Expected is int expected && animals.Count > 0 && animals.Count != expected)
            warnings.Add($"The NAS request is for {expected} MHL number{(expected == 1 ? "" : "s")}; the list has {animals.Count} animals, so the request will have {animals.Count}.");
        if (o.Phi && animals.Any(a => a.Notes.Length > 0)) warnings.Add("Human-derived material: check that the notes hold no names, record numbers or dates.");
        if (o.Necropsy && summary.NoSex > 0)
            warnings.Add($"{summary.NoSex} animal{(summary.NoSex == 1 ? " has" : "s have")} no sex given, so {(summary.NoSex == 1 ? "its" : "their")} necropsy organ list will not be sex-specific.");
        foreach (var g in summary.Groups.Where(g => g.Treatments.Count > 1))
            warnings.Add($"Group {g.Code} lists {g.Treatments.Count} treatments ({string.Join("; ", g.Treatments)}); the group keeps the first, and each animal's own treatment goes in its notes.");
        if (animals.Any(a => a.GroupCode.Length == 0) && animals.Any(a => a.GroupCode.Length > 0)) warnings.Add("Some animals have no group.");
        warnings.AddRange(animals.SelectMany(a => a.Warnings).Distinct());
        foreach (var a in animals)
            foreach (var p in a.Problems) problems.Add($"Line {a.Row}: {p}");
        var ignored = h.Unknown.Where(u => u.Trim().Length > 0).ToList();
        if (ignored.Count > 0) warnings.Add($"Not read: the column{(ignored.Count == 1 ? "" : "s")} {string.Join(", ", ignored.Select(u => $"“{u}”"))}.");
        var used = Columns.Where(c => h.Map.ContainsKey(c.Key)).Select(c => c.Key).ToList();
        return new AnimalListResult(h.Row + 1, animals, problems, warnings, used, summary.Groups, summary.Female, summary.Male, summary.NoSex);
    }

    /// <summary>One animal, checked. phi: human material, where a date of birth is not kept.</summary>
    private static ListedAnimal Normalize(int row, Func<string, string> cell, AnimalListOptions o, string? order, string? necropsyOrder)
    {
        var problems = new List<string>();
        var warnings = new List<string>();
        var v = new Dictionary<string, string>();
        foreach (var c in Columns)
        {
            var text = LineBreaks().Replace(cell(c.Key), " ").Trim();
            v[c.Key] = text;
            if (text.Length > c.Max) problems.Add($"{c.Title} is longer than {c.Max} characters.");
        }
        var label = TrailingZeros().Replace(v["label"], "$1");   // an ID typed as a number and saved as 1042.0
        if (label.Length == 0) problems.Add("There is no animal ID.");
        var (sex, sexError) = ParseSex(v["sex"]);
        if (sexError is not null) problems.Add(sexError);
        var (priority, priorityWarning) = ParsePriority(v["priority"]);
        if (priorityWarning is not null) warnings.Add(priorityWarning);

        DateOnly? dob = null;
        if (v["dob"].Length > 0)
        {
            if (o.Phi) warnings.Add("Dates of birth are not kept for human samples or organoid lines; they were left out.");
            else
            {
                var (d, error) = ParseDate(v["dob"], o.Today, order, o.Date1904);
                if (error is not null) problems.Add(error);
                else if (d > o.Today) problems.Add($"The date of birth {d:yyyy-MM-dd} is in the future.");
                else if (d < o.Today.AddYears(-30)) problems.Add($"The date of birth reads as {d:yyyy-MM-dd}, more than 30 years ago. Check the column: a year or an ID in it reads as a date.");
                dob = d;
            }
        }
        DateOnly? necropsy = null;
        if (v["necropsyDate"].Length > 0)
        {
            if (o.Phi) warnings.Add("Requested necropsy dates are not kept for human samples or organoid lines; they were left out.");
            else
            {
                var (d, error) = ParseDate(v["necropsyDate"], o.Today, necropsyOrder, o.Date1904);
                if (error is not null) warnings.Add($"The requested necropsy date “{v["necropsyDate"]}” could not be read as a date, so it was left out; use year-month-day.");
                else
                {
                    necropsy = d;
                    if (d < o.Today) warnings.Add("Some requested necropsy dates have passed.");
                }
            }
        }
        var age = v["age"];
        if (o.Phi && age.Length > 0 && FirstNumber().Match(age) is { Success: true } num
            && double.Parse(num.Value, CultureInfo.InvariantCulture) > 89 && !AgeUnit().IsMatch(age))
        {
            age = "90 or older";
            warnings.Add("Ages over 89 are kept as \"90 or older\".");
        }
        return new ListedAnimal(row + 1, label, v["groupCode"], sexError is null ? sex : v["sex"], v["strain"], v["genotype"], dob, age, v["cage"],
            v["treatment"], priority, necropsy, v["tissues"], v["notes"], problems, warnings);
    }

    private static (List<GroupSummary> Groups, int Female, int Male, int NoSex) Summarize(IReadOnlyList<ListedAnimal> animals)
    {
        var groups = animals.Where(a => a.GroupCode.Length > 0)
            .GroupBy(a => a.GroupCode)
            .Select(g => new GroupSummary(g.Key, g.Count(), g.Count(a => a.Sex == "F"), g.Count(a => a.Sex == "M"),
                g.Select(a => a.Treatment).Where(t => t.Length > 0).Distinct().ToList()))
            .ToList();
        return (groups, animals.Count(a => a.Sex == "F"), animals.Count(a => a.Sex == "M"),
            animals.Count(a => a.Problems.Count == 0 && (a.Sex.Length == 0 || a.Sex == "U")));
    }

    // ---------- helpers ----------

    private static int IndexOf(IReadOnlyList<string> list, string value)
    {
        for (var i = 0; i < list.Count; i++) if (list[i] == value) return i;
        return -1;
    }

    private static int Int(Match m, int group) => int.Parse(m.Groups[group].Value, CultureInfo.InvariantCulture);

    private static int FullYear(int y, DateOnly today) => y >= 100 ? y : y + (2000 + y <= today.Year ? 2000 : 1900);

    private static int MonthOf(string name) => Array.IndexOf(Months, name[..Math.Min(3, name.Length)].ToLowerInvariant()) + 1;

    private static DateOnly? Make(int y, int m, int d) =>
        y is >= 1 and <= 9999 && m is >= 1 and <= 12 && d >= 1 && d <= DateTime.DaysInMonth(y, m) ? new DateOnly(y, m, d) : null;

    [GeneratedRegex(@"[^a-z0-9#]+")] private static partial Regex NonWord();
    [GeneratedRegex(@"\s+")] private static partial Regex Spaces();
    [GeneratedRegex(@" #$")] private static partial Regex TrailingHash();
    [GeneratedRegex(@"[ T]\d{1,2}:\d{2}(:\d{2}(\.\d+)?)?(\s?[AP]M)?$", RegexOptions.IgnoreCase)] private static partial Regex TimePart();
    [GeneratedRegex(@"^\d+(\.\d+)?$")] private static partial Regex WholeOrDecimal();
    [GeneratedRegex(@"^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$")] private static partial Regex YearFirst();
    [GeneratedRegex(@"^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$")] private static partial Regex DayOrMonthFirst();
    [GeneratedRegex(@"^(\d{1,2})[ -]([A-Za-z]{3,9})\.?[ ,-]*(\d{2}|\d{4})$")] private static partial Regex DayMonthName();
    [GeneratedRegex(@"^([A-Za-z]{3,9})\.? (\d{1,2}),? (\d{4})$")] private static partial Regex MonthNameDay();
    [GeneratedRegex(@"^(\d{1,2})[/.-](\d{1,2})[/.-]\d{2,4}")] private static partial Regex NumericDateStart();
    [GeneratedRegex(@"^(total|totals|sum|count|mean|average|n)\b[\s:=]*\d*\s*$", RegexOptions.IgnoreCase)] private static partial Regex TotalsLine();
    [GeneratedRegex(@"^(submitted|signed|prepared|approved) by\b", RegexOptions.IgnoreCase)] private static partial Regex SignatureLine();
    [GeneratedRegex(@"[\r\n\t]+")] private static partial Regex LineBreaks();
    [GeneratedRegex(@"^(\d+)\.0+$")] private static partial Regex TrailingZeros();
    [GeneratedRegex(@"\d+(\.\d+)?")] private static partial Regex FirstNumber();
    [GeneratedRegex(@"(week|wk|day|month|mo)", RegexOptions.IgnoreCase)] private static partial Regex AgeUnit();
}
