using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace MhlLims.Domain.Core;

/// <summary>How the LIMS reads a NAS status from the open-work export.</summary>
public enum NasStatusKind { Authorized, Pending, Ended, Unknown }

/// <summary>A person as NAS writes them, split into last and first names (either may be empty).</summary>
public sealed record NasPerson(string Display, string Last, string First)
{
    public static readonly NasPerson None = new(string.Empty, string.Empty, string.Empty);
}

/// <summary>A column of the export that was found: its key (<see cref="NasOpenWork.Columns"/>), the LIMS's title, the heading in the file and its index.</summary>
public sealed record NasOpenWorkColumn(string Key, string Title, string Header, int Col);

/// <summary>A line that could not be used, or a cell on a line that could not be read. Line is the spreadsheet's row number.</summary>
public sealed record NasOpenWorkProblem(int? Line, string? Id, string Text);

/// <summary>One NAS request read from the export. Unreadable: the keys of money or date cells that could not be read.</summary>
public sealed record NasOpenWorkRow(
    int Line, string Id, string Key, string Status, NasStatusKind Kind,
    decimal? Estimate, decimal? Billed, decimal? FyBudget, DateOnly? Submitted, DateOnly? Expires, DateOnly? BillingStart,
    NasPerson Requester, NasPerson Supervisor, string ServiceArea, string Institute, string ProjectName, string Colleagues,
    string Comments, string Account, string Tags, IReadOnlyList<string> Notes, IReadOnlySet<string> Unreadable);

/// <summary>
/// The export read: the sheet and heading row used, the columns found, MHL's rows, the rows of another service area
/// and the problems. When Ok is false, Error says why and there are no rows.
/// </summary>
public sealed record NasOpenWorkFile(
    bool Ok, string? Error, string? SheetName, int HeaderRow, IReadOnlyList<NasOpenWorkColumn> Columns, IReadOnlyList<string> Missing,
    IReadOnlyList<NasOpenWorkRow> Rows, IReadOnlyList<NasOpenWorkRow> Other, IReadOnlyList<NasOpenWorkProblem> Problems)
{
    public bool Has(string key) => Columns.Any(c => string.Equals(c.Key, key, StringComparison.Ordinal));

    internal static NasOpenWorkFile Fail(string error, string? sheet = null, int headerRow = 0,
        IReadOnlyList<NasOpenWorkColumn>? columns = null, IReadOnlyList<string>? missing = null) =>
        new(false, error, sheet, headerRow, columns ?? [], missing ?? [], [], [], []);
}

/// <summary>What the open-work import keeps on a NAS request (the open-work columns of lims.NasRequest).</summary>
public sealed record NasOpenWorkValues(
    decimal? TotalBilledAmount, decimal? PendingEstimate, string? SupervisorName, string? InstituteDivision, string? ProjectName,
    string? FinancialAccount, decimal? AnnualBudget, DateOnly? ApprovalExpires, DateOnly? BillingStart, string? AuthorizedUsers,
    string? NasComments, string? NasTags)
{
    public static NasOpenWorkValues Of(NasRequest n) => new(
        n.TotalBilledAmount, n.PendingEstimate, n.SupervisorName, n.InstituteDivision, n.ProjectName, n.FinancialAccount, n.AnnualBudget,
        n.ApprovalExpires, n.BillingStart, n.AuthorizedUsers, n.NasComments, n.NasTags);

    public void ApplyTo(NasRequest n)
    {
        n.TotalBilledAmount = TotalBilledAmount;
        n.PendingEstimate = PendingEstimate;
        n.SupervisorName = SupervisorName;
        n.InstituteDivision = InstituteDivision;
        n.ProjectName = ProjectName;
        n.FinancialAccount = FinancialAccount;
        n.AnnualBudget = AnnualBudget;
        n.ApprovalExpires = ApprovalExpires;
        n.BillingStart = BillingStart;
        n.AuthorizedUsers = AuthorizedUsers;
        n.NasComments = NasComments;
        n.NasTags = NasTags;
    }
}

public sealed record NasOpenWorkChange(string Field, string Label, string? From, string? To);

/// <summary>A NAS request the LIMS has that the export lists: what changes (none for an unchanged one) and what to check.</summary>
public sealed record NasOpenWorkUpdate(
    int NasId, string Number, string Requester, NasOpenWorkRow Row, NasOpenWorkValues Next,
    IReadOnlyList<NasOpenWorkChange> Changes, IReadOnlyList<string> Warnings, NasBudget? Budget);

/// <summary>A row of the export for a NAS request the LIMS does not have: shown, never added (NAS's feed adds MHL's NAS requests).</summary>
public sealed record NasOpenWorkNotInLims(NasOpenWorkRow Row, string Why, IReadOnlyList<string> Warnings);

/// <summary>A NAS request that was in NAS's open work at an earlier import and is not in this export.</summary>
public sealed record NasOpenWorkMissing(int NasId, string Number, string Requester, decimal? Authorized, string? Status, DateOnly? BilledAsOf);

/// <summary>A row of another service area, with the LIMS's NAS request of that number if it has one.</summary>
public sealed record NasOpenWorkOther(NasOpenWorkRow Row, int? NasId);

/// <summary>What an import of the export would do. Nothing in it has been changed yet.</summary>
public sealed record NasOpenWorkPlan(
    IReadOnlyList<NasOpenWorkUpdate> Updates, IReadOnlyList<NasOpenWorkUpdate> Unchanged, IReadOnlyList<NasOpenWorkNotInLims> NotInLims,
    IReadOnlyList<NasOpenWorkMissing> Missing, int OpenNeverInExport, IReadOnlyList<NasOpenWorkOther> Other, IReadOnlyList<NasOpenWorkProblem> Problems)
{
    /// <summary>MHL rows NAS shows as not authorized yet (in the LIMS or not).</summary>
    public int NotAuthorizedYet =>
        Updates.Concat(Unchanged).Count(u => u.Row.Kind == NasStatusKind.Pending) + NotInLims.Count(n => n.Row.Kind == NasStatusKind.Pending);

    /// <summary>MHL rows NAS shows as finished or cancelled (in the LIMS or not).</summary>
    public int Finished =>
        Updates.Concat(Unchanged).Count(u => u.Row.Kind == NasStatusKind.Ended) + NotInLims.Count(n => n.Row.Kind == NasStatusKind.Ended);

    /// <summary>
    /// A short hash of the file and of everything the import would change, so the import can refuse to apply anything
    /// other than what was checked (someone else imported or NAS's feed changed in between).
    /// </summary>
    public string Fingerprint(string fileSha256)
    {
        var sb = new StringBuilder();
        sb.Append("file|").Append(fileSha256).Append('\n');
        foreach (var u in Updates.OrderBy(u => u.NasId))
        {
            foreach (var c in u.Changes) sb.Append("U|").Append(u.NasId.ToString(CultureInfo.InvariantCulture)).Append('|').Append(c.Field).Append('|').Append(c.To).Append('\n');
        }
        foreach (var u in Unchanged.OrderBy(u => u.NasId)) sb.Append("S|").Append(u.NasId.ToString(CultureInfo.InvariantCulture)).Append('\n');
        foreach (var m in Missing.OrderBy(m => m.NasId)) sb.Append("M|").Append(m.NasId.ToString(CultureInfo.InvariantCulture)).Append('\n');
        foreach (var n in NotInLims.OrderBy(n => n.Row.Key, StringComparer.Ordinal)) sb.Append("N|").Append(n.Row.Key).Append('\n');
        return Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(sb.ToString())))[..16];
    }
}

/// <summary>
/// NAS's open-work spreadsheet (NAS website, Account › Work, Open tab, exported to Excel as YourOpenWork.xlsx, one sheet
/// "Your Work"): one row per open NAS request of the service area, with its status, its estimate and what NAS has
/// billed. The pilot's rules (pilot/core/nasimport.mjs, docs/nas-open-work-import.md), with the production
/// differences the note describes:
/// <list type="bullet">
/// <item>NAS's feed (<see cref="NasFeed"/>) owns a NAS request's status and authorized amount, and adds MHL's NAS
/// requests. The import never changes those and never adds a NAS request: it keeps what only the spreadsheet has
/// (billed amount, a new estimate waiting for authorization, supervisor, institute, project name, account, annual
/// budget, approval dates, authorized users, comments, tags) and points out where the spreadsheet and the feed disagree.</item>
/// <item>A NAS request that was in NAS's open work at an earlier import and is not in this one is marked as no longer
/// in open work. Closing is NAS's: the feed's completion or cancellation date closes it.</item>
/// </list>
/// The heading row is found by its wording in the first 25 rows of any sheet, so the columns may be in any order and
/// NAS's long instructions after a heading do not matter. Amounts come as text ("$4,250.00"), dates as Excel day
/// numbers or US month/day/year, and "N/A" means blank.
/// </summary>
public static partial class NasOpenWork
{
    public const int MaxRows = 5000;

    /// <summary>The export's columns, with other wordings that mean the same. Only Request ID, Status and Estimate are needed.</summary>
    public static readonly IReadOnlyList<(string Key, string Title, string[] Aliases)> Columns =
    [
        ("id", "Request ID", new[] { "request id", "request display id", "requestdisplayid", "nas request id", "nas id", "nas #", "nas no", "nas number", "request #", "request number" }),
        ("submitted", "Submitted", new[] { "submitted", "date submitted", "date request submitted", "submitted on" }),
        ("requester", "Requester", new[] { "requester", "requestor", "requester name", "requestor name" }),
        ("supervisor", "Supervisor", new[] { "supervisor", "supervisor name", "principal investigator" }),
        ("serviceArea", "Lead Service Area", new[] { "lead service area", "service area", "service area name" }),
        ("status", "Status", new[] { "status", "request status" }),
        ("estimate", "Estimate", new[] { "estimate", "estimated cost", "total estimated cost", "service area estimated cost", "estimate amount" }),
        ("tags", "Tags", new[] { "tags", "tag" }),
        ("billed", "Total Billed Amount", new[] { "total billed amount", "total billed", "billed amount", "billed", "amount billed" }),
        ("institute", "Institute/Division", new[] { "institute/division", "institute / division", "institute", "division" }),
        ("projectName", "Study or Project Name", new[] { "study or project name", "project name", "study name", "project title" }),
        ("fyBudget", "Annual FY Budget", new[] { "annual fy budget", "fy budget", "annual budget" }),
        ("expires", "Approval Expiry Date", new[] { "approval expiry date", "approval expiration date", "expiry date", "expiration date" }),
        ("colleagues", "Colleagues / Authorized Users", new[] { "colleagues / authorized users", "colleagues/authorized users", "colleagues", "authorized users" }),
        ("comments", "Additional Comments", new[] { "additional comments", "comments" }),
        ("account", "Financial account, NCI-F Project ID", new[] { "financial account", "nci-f project id", "project id", "projectid" }),
        ("billingStart", "Preferred Annual Approval Billing Start Date", new[] { "preferred annual approval billing start date", "annual approval billing start date", "billing start date" }),
    ];

    private static readonly string[] Required = ["id", "status", "estimate"];

    /// <summary>Besides Request ID, the heading row must have at least two of these.</summary>
    private static readonly string[] HeaderSignals = ["status", "estimate", "requester", "billed"];

    private static string TitleOf(string key) => Columns.First(c => string.Equals(c.Key, key, StringComparison.Ordinal)).Title;

    // ---------- statuses ----------

    private static readonly Dictionary<string, NasStatusKind> KnownStatuses = new(StringComparer.Ordinal)
    {
        ["fully reviewed and authorized"] = NasStatusKind.Authorized,
        ["work in progress"] = NasStatusKind.Authorized,
        ["pending requester acceptance"] = NasStatusKind.Pending,
        ["pending fiscal authority review"] = NasStatusKind.Pending,
    };

    /// <summary>
    /// The estimate counts as authorized once the fiscal authority has approved it. Others by their words, most
    /// telling first: "Not Yet Authorized" and "Pending Cancellation" are pending, "Fully Reviewed &amp; Authorized"
    /// authorized. Anything that might mean "not authorized" is never read as authorized.
    /// </summary>
    public static NasStatusKind StatusKind(string? status)
    {
        var t = Spaces().Replace((status ?? string.Empty).ToLowerInvariant(), " ").Trim();
        if (t.Length == 0) return NasStatusKind.Unknown;
        if (KnownStatuses.TryGetValue(t, out var known)) return known;
        if (PendingWords().IsMatch(t)) return NasStatusKind.Pending;
        if (CancelledWords().IsMatch(t)) return NasStatusKind.Ended;
        if (AuthorizedWords().IsMatch(t)) return NasStatusKind.Authorized;
        if (CompletedWords().IsMatch(t)) return NasStatusKind.Ended;
        if (ReviewWords().IsMatch(t)) return NasStatusKind.Pending;
        return NasStatusKind.Unknown;
    }

    public static string KindText(NasStatusKind kind) => kind switch
    {
        NasStatusKind.Authorized => "authorized",
        NasStatusKind.Pending => "not authorized yet",
        NasStatusKind.Ended => "finished or cancelled",
        _ => "a status the LIMS does not know",
    };

    /// <summary>A row is MHL's if its lead service area names MHL (or the old PHL), or says nothing.</summary>
    public static bool IsMhlArea(string? serviceArea) => string.IsNullOrWhiteSpace(serviceArea) || MhlArea().IsMatch(serviceArea);

    // ---------- cells ----------

    /// <summary>Text as the export writes it: Excel's _x000D_ escapes decoded, line breaks and runs of spaces made one space, "N/A" and the like made blank.</summary>
    public static string CleanText(string? v, int max = 1000)
    {
        var s = ExcelEscape().Replace(v ?? string.Empty, m => new string((char)int.Parse(m.Groups[1].Value, NumberStyles.HexNumber, CultureInfo.InvariantCulture), 1));
        s = Spaces().Replace(Controls().Replace(s, " "), " ").Trim();
        if (BlankWords().IsMatch(s)) return string.Empty;
        if (s.Length <= max) return s;
        var cut = char.IsHighSurrogate(s[max - 1]) ? max - 1 : max;
        return s[..cut];
    }

    /// <summary>"NIDDK-N/A" (an institute with no division) is shown as "NIDDK".</summary>
    public static string CleanInstitute(string? v) => CleanText(NoDivision().Replace(CleanText(v, 300), string.Empty), 200);

    /// <summary>An amount: "$4,250.00", "4,250.37", "1,000.00 USD", "(250.00)", "$ (250.00)" or "-250" (negative), a plain number, or blank / N/A (null).</summary>
    public static (decimal? Value, string? Error) ParseMoney(string? v)
    {
        var raw = CleanText(v, 100);
        if (raw.Length == 0) return (null, null);
        var s = UsdWord().Replace(Whitespace().Replace(raw, string.Empty), string.Empty, 1);
        var signs = 0;
        for (var k = 0; k < 3; k++)
        {
            if (s.StartsWith('$')) s = s[1..];
            if (s.Length >= 2 && s[0] == '(' && s[^1] == ')') { signs++; s = s[1..^1]; }
            if (s.StartsWith('-')) { signs++; s = s[1..]; }
        }
        var bad = $"“{raw}” is not an amount.";
        if (signs > 1) return (null, bad);
        if (Thousands().IsMatch(s)) s = s.Replace(",", string.Empty, StringComparison.Ordinal);
        if (!PlainNumber().IsMatch(s)) return (null, bad);
        if (!decimal.TryParse(s, NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture, out var n)) return (null, bad);
        n = Math.Round(n, 2, MidpointRounding.AwayFromZero);
        if (n > 1_000_000_000m) return (null, bad);
        return (signs == 1 && n != 0m ? -n : n, null);
    }

    /// <summary>
    /// A date: an Excel day number (NAS writes Submitted that way, with the time), or month/day/year as NAS shows it. A
    /// two-digit year is taken as this century up to 30 years ahead (approvals expire in the future; birth dates, which
    /// the animal list reader parses, do not).
    /// </summary>
    public static (DateOnly? Value, string? Error) ParseDate(string? v, DateOnly today, bool date1904 = false)
    {
        var s = CleanText(v, 60);
        if (s.Length == 0) return (null, null);
        var (value, error) = AnimalLists.ParseDate(s, today.AddYears(30), "MDY", date1904);
        return error is null && value is not null ? (value, null) : (null, $"“{s}” is not a date.");
    }

    private static readonly HashSet<string> Particles = new(StringComparer.Ordinal)
    {
        "st", "st.", "ste", "saint", "de", "del", "della", "dela", "der", "den", "da", "das", "do", "dos", "di", "du", "van", "von", "le", "la", "el", "al",
        "bin", "ibn", "ter", "ten", "mac", "y",
    };

    /// <summary>
    /// A person as NAS writes them: "Last, First" (supervisors) or "First Last" (requesters), where a last name may
    /// start with a particle (St Clair, El Amrani, van der Berg) or end with Jr., III and the like.
    /// </summary>
    public static NasPerson SplitName(string? v)
    {
        var t = CleanText(v, 200);
        if (t.Length == 0) return NasPerson.None;
        if (t.Contains(',', StringComparison.Ordinal))
        {
            var parts = t.Split(',').Select(x => x.Trim()).ToList();
            var last = parts[0];
            var first = string.Join(' ', parts.Skip(1).Where(x => !Suffix().IsMatch(x)));
            return new NasPerson(t, last.Length > 0 ? last : first, last.Length > 0 ? first : string.Empty);
        }
        var w = t.Split(' ');
        var end = w.Length;
        if (end > 2 && Suffix().IsMatch(w[end - 1])) end--;
        if (end == 1) return new NasPerson(t, string.Join(' ', w), string.Empty);
        var i = end - 1;
        while (i > 1 && Particles.Contains(w[i - 1].ToLowerInvariant())) i--;
        return new NasPerson(t, string.Join(' ', w[i..]), string.Join(' ', w[..i]));
    }

    /// <summary>The key two NAS numbers are compared by: "CS012345", "cs012345" and "CS-012345" are the same request.</summary>
    public static string Key(string? v) => NotKeyChar().Replace((v ?? string.Empty).ToUpperInvariant(), string.Empty);

    /// <summary>What a NAS request ID looks like (two letters and six digits, e.g. CS012345); other forms are read but noted.</summary>
    public static bool LooksLikeNasId(string? v) => NasIdShape().IsMatch(Key(v));

    // ---------- the heading row ----------

    private static string NormHead(string? v) => Spaces().Replace(SlashSpaces().Replace(CleanText(v, 400).ToLowerInvariant(), "/"), " ").Trim();

    private static string NormAlias(string a) => SlashSpaces().Replace(a.ToLowerInvariant(), "/");

    /// <summary>
    /// The column for each heading: an exact match beats a heading that starts with the words (NAS adds instructions
    /// after some headings), and a longer match beats a shorter one, so "Requester email" does not take Requester's place.
    /// </summary>
    public static IReadOnlyDictionary<string, NasOpenWorkColumn> MatchColumns(IReadOnlyList<string> row)
    {
        var candidates = new List<(string Key, int Col, string Header, bool Exact, int Len)>();
        for (var col = 0; col < row.Count; col++)
        {
            var h = NormHead(row[col]);
            if (h.Length == 0) continue;
            foreach (var (key, _, aliases) in Columns)
            {
                foreach (var alias in aliases.Select(NormAlias))
                {
                    var exact = string.Equals(h, alias, StringComparison.Ordinal);
                    var starts = !exact && h.StartsWith(alias, StringComparison.Ordinal) && h.Length > alias.Length && !char.IsAsciiLetterOrDigit(h[alias.Length]);
                    if (exact || starts) candidates.Add((key, col, CleanText(row[col], 400), exact, alias.Length));
                }
            }
        }
        var byKey = new Dictionary<string, NasOpenWorkColumn>(StringComparer.Ordinal);
        var usedCols = new HashSet<int>();
        foreach (var x in candidates.OrderByDescending(x => x.Exact).ThenByDescending(x => x.Len).ThenBy(x => x.Col))
        {
            if (byKey.ContainsKey(x.Key) || usedCols.Contains(x.Col)) continue;
            byKey[x.Key] = new NasOpenWorkColumn(x.Key, TitleOf(x.Key), x.Header, x.Col);
            usedCols.Add(x.Col);
        }
        return byKey;
    }

    /// <summary>
    /// The sheet and row with the headings: the first row, in the first 25 of a sheet (visible sheets first), that has
    /// Request ID and at least two of Status, Estimate, Requester and Total Billed Amount.
    /// </summary>
    public static (Sheet Sheet, int Row, IReadOnlyDictionary<string, NasOpenWorkColumn> Cols)? FindHeader(IReadOnlyList<Sheet> sheets)
    {
        foreach (var s in sheets.Where(s => !s.Hidden).Concat(sheets.Where(s => s.Hidden)))
        {
            for (var r = 0; r < Math.Min(25, s.Grid.Count); r++)
            {
                var cols = MatchColumns(s.Grid[r]);
                var others = HeaderSignals.Count(cols.ContainsKey);
                if (cols.ContainsKey("id") && others >= 2) return (s, r, cols);
            }
        }
        return null;
    }

    // ---------- reading ----------

    /// <summary>Reads the export (a workbook from <see cref="Spreadsheets.Read"/>).</summary>
    public static NasOpenWorkFile Read(Workbook workbook, DateOnly today)
    {
        var found = FindHeader(workbook.Sheets);
        if (found is null)
            return NasOpenWorkFile.Fail("This does not look like the NAS open-work export: no sheet has a Request ID column beside Status, Estimate, Requester or Total Billed Amount in its first rows.");
        var (sheet, headerRow, cols) = found.Value;
        var columns = Columns.Select(c => cols.TryGetValue(c.Key, out var col) ? col : null).OfType<NasOpenWorkColumn>().ToList();
        var missing = Required.Where(k => !cols.ContainsKey(k)).Select(TitleOf).ToList();
        if (missing.Count > 0)
            return NasOpenWorkFile.Fail($"The export has no {string.Join(" or ", missing)} column, which the LIMS needs.", sheet.Name, headerRow + 1, columns, missing);

        var rows = new List<NasOpenWorkRow>();
        var other = new List<NasOpenWorkRow>();
        var problems = new List<NasOpenWorkProblem>();
        var seen = new Dictionary<string, int>(StringComparer.Ordinal);
        var body = sheet.Grid.Skip(headerRow + 1).ToList();
        if (body.Count > MaxRows) problems.Add(new NasOpenWorkProblem(null, null, $"Only the first {MaxRows} lines below the headings were read."));
        for (var i = 0; i < Math.Min(body.Count, MaxRows); i++)
        {
            var cells = body[i];
            var line = headerRow + 2 + i;
            string Cell(string k) => cols.TryGetValue(k, out var c) && c.Col < cells.Count ? cells[c.Col] : string.Empty;
            if (!cells.Any(c => CleanText(c, 50).Length > 0)) continue;   // a blank line
            var id = CleanText(Cell("id"), 30).ToUpperInvariant();
            var key = Key(id);
            if (key.Length == 0)
            {
                problems.Add(new NasOpenWorkProblem(line, null, id.Length > 0 ? $"“{id}” is not a Request ID, so the line was left out." : "No Request ID, so the line was left out."));
                continue;
            }
            if (seen.TryGetValue(key, out var firstLine))
            {
                problems.Add(new NasOpenWorkProblem(line, id, $"{id} is on line {firstLine} too, so this line was left out."));
                continue;
            }
            seen[key] = line;
            var notes = new List<string>();
            var unreadable = new HashSet<string>(StringComparer.Ordinal);
            decimal? Money(string k)
            {
                var (value, error) = ParseMoney(Cell(k));
                if (error is not null) { notes.Add($"{TitleOf(k)}: {error}"); unreadable.Add(k); }
                return value;
            }
            DateOnly? Date(string k)
            {
                var (value, error) = ParseDate(Cell(k), today, workbook.Date1904);
                if (error is not null) { notes.Add($"{TitleOf(k)}: {error}"); unreadable.Add(k); }
                return value;
            }
            var status = CleanText(Cell("status"), 50);
            var supervisor = SplitName(Cell("supervisor"));
            var requester = SplitName(Cell("requester"));
            // A requester who is their own supervisor: the supervisor column ("Last, First") says which part is the last name.
            if (supervisor.First.Length > 0 && string.Equals($"{supervisor.First} {supervisor.Last}", requester.Display, StringComparison.OrdinalIgnoreCase))
                requester = supervisor with { Display = requester.Display };
            var estimate = Money("estimate");
            var billed = Money("billed");
            var fyBudget = Money("fyBudget");
            var submitted = Date("submitted");
            var expires = Date("expires");
            var billingStart = Date("billingStart");
            var row = new NasOpenWorkRow(line, id, key, status, StatusKind(status), estimate, billed, fyBudget, submitted, expires, billingStart,
                requester, supervisor, CleanText(Cell("serviceArea"), 200), CleanInstitute(Cell("institute")), CleanText(Cell("projectName"), 300),
                CleanText(Cell("colleagues"), 500), CleanText(Cell("comments"), 1000), CleanText(Cell("account"), 60), CleanText(Cell("tags"), 100),
                notes, unreadable);
            if (!LooksLikeNasId(id)) notes.Add($"{id} does not look like a NAS request ID (two letters and six digits, such as CS012345).");
            if (estimate < 0m) notes.Add($"The estimate ({Dollars(estimate)}) is below zero.");
            if (!IsMhlArea(row.ServiceArea)) other.Add(row);
            else rows.Add(row);
        }
        return new NasOpenWorkFile(true, null, sheet.Name, headerRow + 1, columns, [], rows, other, problems);
    }

    // ---------- the plan ----------

    /// <summary>
    /// NAS shows the estimate to the dollar ($4,250.00 for $4,250.37), so a whole-dollar estimate that is the amount
    /// the LIMS has, rounded or cut to the dollar, is the same estimate.
    /// </summary>
    public static bool SameEstimate(decimal? estimate, decimal? authorized) =>
        estimate is decimal e && authorized is decimal a && e == decimal.Truncate(e)
        && (decimal.Floor(a) == e || Math.Round(a, 0, MidpointRounding.AwayFromZero) == e);

    /// <summary>
    /// The new estimate waiting for authorization: one that is not authorized yet and is not the authorized amount
    /// (NAS's feed's); none once NAS shows it authorized, finished or cancelled; a status the LIMS does not know
    /// leaves it as it was, and so does an estimate cell that could not be read.
    /// </summary>
    public static decimal? PendingEstimateFrom(NasOpenWorkRow r, decimal? authorized, decimal? current) => r.Kind switch
    {
        _ when r.Unreadable.Contains("estimate") => current,
        NasStatusKind.Unknown => current,
        NasStatusKind.Pending when r.Estimate is > 0m && r.Estimate != authorized && !SameEstimate(r.Estimate, authorized) => r.Estimate,
        _ => null,
    };

    /// <summary>
    /// Whether to show a NAS request's new estimate as still waiting: only the import clears it, so once NAS's feed has
    /// authorized that amount (give or take NAS's whole dollars), or the NAS request has left NAS's open work, it is not
    /// shown, though it stays stored until the next import.
    /// </summary>
    public static bool IsWaiting(decimal? pendingEstimate, decimal? authorized, bool? inOpenWork) =>
        pendingEstimate is decimal p && inOpenWork != false && p != authorized && !SameEstimate(p, authorized);

    /// <summary>
    /// The open-work values a row sets on a NAS request the LIMS has. Only the columns the file has: one it lacks, or a
    /// money or date cell that could not be read, leaves the LIMS's value as it was. A blank billed amount does too.
    /// </summary>
    public static NasOpenWorkValues ValuesFrom(NasOpenWorkRow r, NasOpenWorkFile file, NasRequest nas)
    {
        string? Text(string key, string value, string? current) => file.Has(key) ? (value.Length == 0 ? null : value) : current;
        T? Kept<T>(string key, T? value, T? current) where T : struct => file.Has(key) && !r.Unreadable.Contains(key) ? value : current;
        return new NasOpenWorkValues(
            r.Billed ?? nas.TotalBilledAmount,
            PendingEstimateFrom(r, nas.AuthorizedAmount, nas.PendingEstimate),
            Text("supervisor", r.Supervisor.Display, nas.SupervisorName),
            Text("institute", r.Institute, nas.InstituteDivision),
            Text("projectName", r.ProjectName, nas.ProjectName),
            Text("account", r.Account, nas.FinancialAccount),
            Kept("fyBudget", r.FyBudget, nas.AnnualBudget),
            Kept("expires", r.Expires, nas.ApprovalExpires),
            Kept("billingStart", r.BillingStart, nas.BillingStart),
            Text("colleagues", r.Colleagues, nas.AuthorizedUsers),
            Text("comments", r.Comments, nas.NasComments),
            Text("tags", r.Tags, nas.NasTags));
    }

    /// <summary>
    /// Compares the rows read with the LIMS's NAS requests. budgetOf: the NAS request's budget with the new values (the
    /// service supplies it from the requests it funds; see <see cref="NasBudget"/>); null to leave budgets out.
    /// </summary>
    public static NasOpenWorkPlan Plan(NasOpenWorkFile file, IEnumerable<NasRequest> existing, DateOnly today,
        Func<NasRequest, NasOpenWorkValues, NasBudget>? budgetOf = null)
    {
        var list = existing.ToList();
        var byKey = new Dictionary<string, NasRequest>(StringComparer.Ordinal);
        foreach (var n in list.OrderBy(n => n.Id)) byKey.TryAdd(Key(n.RequestDisplayId), n);
        var updates = new List<NasOpenWorkUpdate>();
        var unchanged = new List<NasOpenWorkUpdate>();
        var notInLims = new List<NasOpenWorkNotInLims>();
        var problems = file.Problems.ToList();
        // Rows of another service area are in the file too: a LIMS NAS request with one of their IDs is not missing.
        var inFile = new HashSet<string>(file.Other.Select(r => r.Key), StringComparer.Ordinal);
        var other = file.Other.Select(r => new NasOpenWorkOther(r, byKey.TryGetValue(r.Key, out var n) ? n.Id : null)).ToList();

        foreach (var r in file.Rows)
        {
            problems.AddRange(r.Notes.Select(t => new NasOpenWorkProblem(r.Line, r.Id, t)));
            inFile.Add(r.Key);
            var warnings = RowWarnings(r, today);
            if (!byKey.TryGetValue(r.Key, out var nas))
            {
                var why = r.Kind == NasStatusKind.Authorized
                    ? "Not in the LIMS yet. NAS's feed adds MHL's NAS requests; it should come with the next NAS read."
                    : $"Not in the LIMS; its NAS status is {KindText(r.Kind)}.";
                notInLims.Add(new NasOpenWorkNotInLims(r, why, warnings));
                continue;
            }

            var current = NasOpenWorkValues.Of(nas);
            var next = ValuesFrom(r, file, nas);
            var changes = Compare(current, next);
            var closedOn = nas.DateWorkCompleted ?? nas.DateWorkCancelled;
            if (nas.InOpenWork == false) warnings.Add("Back in NAS open work: it was missing from an earlier export.");
            if (closedOn is DateTime closed && r.Kind != NasStatusKind.Ended)
                warnings.Add($"NAS's feed shows its work {(nas.DateWorkCompleted is not null ? "completed" : "cancelled")} on {Day(closed)}, but NAS's open work lists it as {Quoted(r.Status)}. Check it in NAS.");
            if (r.Kind == NasStatusKind.Pending && next.PendingEstimate is decimal waiting)
                warnings.Add(nas.AuthorizedAmount is decimal held
                    ? $"NAS has a new estimate of {Dollars(waiting)} that is not authorized yet; the LIMS keeps the {Dollars(held)} authorized until it is."
                    : $"NAS has an estimate of {Dollars(waiting)} that is not authorized yet.");
            if (r.Kind == NasStatusKind.Ended && closedOn is null)
                warnings.Add($"NAS shows it as {r.Status}. The LIMS shows it closed once NAS's feed has its completion or cancellation date.");
            if (r.Kind == NasStatusKind.Unknown)
                warnings.Add($"The LIMS does not know the NAS status {Quoted(r.Status)}, so any new estimate waiting is left as it was.");
            if ((r.Kind is NasStatusKind.Authorized or NasStatusKind.Pending) && r.Estimate is not > 0m && !r.Unreadable.Contains("estimate"))
                warnings.Add("NAS gives no estimate for it.");
            if (r.Kind == NasStatusKind.Authorized && r.Estimate is decimal authorizedEstimate and > 0m
                && authorizedEstimate != nas.AuthorizedAmount && !SameEstimate(authorizedEstimate, nas.AuthorizedAmount))
                warnings.Add(nas.AuthorizedAmount is decimal feed
                    ? $"NAS's open work shows {Dollars(authorizedEstimate)} authorized; NAS's feed gave {Dollars(feed)}. The LIMS keeps the feed's amount; if they still differ after the next NAS read, check it in NAS (open question 94)."
                    : $"NAS's open work shows {Dollars(authorizedEstimate)} authorized, but NAS's feed gives no authorized amount yet.");
            var feedKind = StatusKind(nas.RequestStatus);
            if (feedKind != NasStatusKind.Unknown && r.Kind != NasStatusKind.Unknown && feedKind != r.Kind)
                warnings.Add($"NAS's feed has the status {Quoted(nas.RequestStatus)}; the open work has {Quoted(r.Status)}.");
            NasBudget? budget = null;
            if (budgetOf is not null)
            {
                budget = budgetOf(nas, next);
                if (budget.IsOver && budget.Remaining is decimal left)
                    warnings.Add($"Its requests' estimates and charges{(budget.Outside > 0m ? ", with what NAS has billed beyond the LIMS's billing files," : string.Empty)} come to {Dollars(budget.Committed)}, {Dollars(-left)} more than the {Dollars(budget.Authorized)} authorized.");
            }
            var entry = new NasOpenWorkUpdate(nas.Id, nas.RequestDisplayId, Person(nas.RequesterLastName, nas.RequesterFirstName), r, next, changes, warnings, budget);
            (changes.Count > 0 ? updates : unchanged).Add(entry);   // unchanged ones may still have warnings to show
        }

        // A file with no MHL rows at all (the wrong export, or a filtered one) says nothing about what is missing.
        var missing = new List<NasOpenWorkMissing>();
        var neverInExport = 0;
        if (file.Rows.Count > 0)
        {
            foreach (var n in list)
            {
                if (inFile.Contains(Key(n.RequestDisplayId))) continue;
                if (n.InOpenWork == true)
                    missing.Add(new NasOpenWorkMissing(n.Id, n.RequestDisplayId, Person(n.RequesterLastName, n.RequesterFirstName), n.AuthorizedAmount, n.RequestStatus, n.BilledAsOf));
                else if (n.InOpenWork is null && n.DateWorkCompleted is null && n.DateWorkCancelled is null)
                    neverInExport++;
            }
        }

        return new NasOpenWorkPlan(
            updates.OrderByDescending(u => u.Warnings.Count).ThenBy(u => u.Number, StringComparer.Ordinal).ToList(),
            unchanged.OrderByDescending(u => u.Warnings.Count).ThenBy(u => u.Number, StringComparer.Ordinal).ToList(),
            notInLims.OrderBy(n => n.Row.Id, StringComparer.Ordinal).ToList(),
            missing.OrderBy(m => m.Number, StringComparer.Ordinal).ToList(),
            neverInExport, other, problems);
    }

    /// <summary>
    /// Warnings about a row on its own: billed more than its estimate (a dollar or more, as NAS shows estimates to the
    /// dollar), approval expired or expiring within 30 days.
    /// </summary>
    public static List<string> RowWarnings(NasOpenWorkRow r, DateOnly today)
    {
        var w = new List<string>();
        if (r.Billed is decimal b && r.Estimate is decimal e && e > 0m && b >= e + 1m)
            w.Add($"NAS has billed {Dollars(b)}, {Dollars(b - e)} more than its {Dollars(e)} estimate.");
        if (r.Expires is DateOnly x)
        {
            if (x < today) w.Add($"Its NAS approval expired on {Day(x)}.");
            else if (x <= today.AddDays(30)) w.Add($"Its NAS approval expires on {Day(x)}.");
        }
        return w;
    }

    private static List<NasOpenWorkChange> Compare(NasOpenWorkValues c, NasOpenWorkValues n)
    {
        var changes = new List<NasOpenWorkChange>();
        void Money(string field, string label, decimal? from, decimal? to)
        {
            if (from != to) changes.Add(new NasOpenWorkChange(field, label, Dollars(from), Dollars(to)));
        }
        void Text(string field, string label, string? from, string? to)
        {
            if (!string.Equals(from ?? string.Empty, to ?? string.Empty, StringComparison.Ordinal)) changes.Add(new NasOpenWorkChange(field, label, from, to));
        }
        void Date(string field, string label, DateOnly? from, DateOnly? to)
        {
            if (from != to) changes.Add(new NasOpenWorkChange(field, label, from?.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture), to?.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture)));
        }
        Money("TotalBilledAmount", "Billed in NAS", c.TotalBilledAmount, n.TotalBilledAmount);
        Money("PendingEstimate", "New estimate waiting for authorization", c.PendingEstimate, n.PendingEstimate);
        Money("AnnualBudget", "Annual FY budget", c.AnnualBudget, n.AnnualBudget);
        Date("ApprovalExpires", "Approval expires", c.ApprovalExpires, n.ApprovalExpires);
        Date("BillingStart", "Billing start", c.BillingStart, n.BillingStart);
        Text("SupervisorName", "Supervisor", c.SupervisorName, n.SupervisorName);
        Text("InstituteDivision", "Institute", c.InstituteDivision, n.InstituteDivision);
        Text("ProjectName", "Study or project name", c.ProjectName, n.ProjectName);
        Text("FinancialAccount", "Financial account", c.FinancialAccount, n.FinancialAccount);
        Text("AuthorizedUsers", "Authorized users", c.AuthorizedUsers, n.AuthorizedUsers);
        Text("NasComments", "Comments", c.NasComments, n.NasComments);
        Text("NasTags", "Tags", c.NasTags, n.NasTags);
        return changes;
    }

    // ---------- formatting ----------

    private static readonly CultureInfo Us = CultureInfo.GetCultureInfo("en-US");

    public static string? Dollars(decimal? d) => d?.ToString("C", Us);

    private static string Day(DateOnly d) => d.ToString("d MMM yyyy", CultureInfo.InvariantCulture);

    private static string Day(DateTime d) => Day(DateOnly.FromDateTime(d));

    private static string Quoted(string? s) => $"“{s}”";

    private static string Person(string? last, string? first) =>
        string.IsNullOrWhiteSpace(first) ? last ?? "(not named)" : $"{last}, {first}";

    [GeneratedRegex(@"\s+")] private static partial Regex Spaces();
    [GeneratedRegex(@"\s")] private static partial Regex Whitespace();
    [GeneratedRegex(@"[\u0000-\u001f\u007f]+")] private static partial Regex Controls();
    [GeneratedRegex(@"_x([0-9a-f]{4})_", RegexOptions.IgnoreCase)] private static partial Regex ExcelEscape();
    [GeneratedRegex(@"^(n/?a|none|null|-+|—|tbd)$", RegexOptions.IgnoreCase)] private static partial Regex BlankWords();
    [GeneratedRegex(@"\s*-\s*N/?A$", RegexOptions.IgnoreCase)] private static partial Regex NoDivision();
    [GeneratedRegex(@"^USD|USD$", RegexOptions.IgnoreCase)] private static partial Regex UsdWord();
    [GeneratedRegex(@"^\d{1,3}(,\d{3})+(\.\d+)?$")] private static partial Regex Thousands();
    [GeneratedRegex(@"^(\d+(\.\d*)?|\.\d+)$")] private static partial Regex PlainNumber();
    [GeneratedRegex(@"^(jr|sr|ii|iii|iv|v|md|phd|dvm)\.?$", RegexOptions.IgnoreCase)] private static partial Regex Suffix();
    [GeneratedRegex(@"[^A-Z0-9]")] private static partial Regex NotKeyChar();
    [GeneratedRegex(@"^[A-Z]{2}\d{6}$")] private static partial Regex NasIdShape();
    [GeneratedRegex(@"\s*/\s*")] private static partial Regex SlashSpaces();
    [GeneratedRegex(@"\bMHL\b|molecular histopathology|\bPHL\b|pathology\s*/?\s*histotechnology", RegexOptions.IgnoreCase)] private static partial Regex MhlArea();
    [GeneratedRegex(@"pending|awaiting|waiting|\bnot\b|\bunauthori|\bunapprov|\bnon-?authori")] private static partial Regex PendingWords();
    [GeneratedRegex(@"cancel|declin|reject|withdr[ae]w|denied")] private static partial Regex CancelledWords();
    [GeneratedRegex(@"authori[sz]ed|approved|in progress")] private static partial Regex AuthorizedWords();
    [GeneratedRegex(@"complet|closed|finished")] private static partial Regex CompletedWords();
    [GeneratedRegex(@"review|draft|submitted")] private static partial Regex ReviewWords();
}
