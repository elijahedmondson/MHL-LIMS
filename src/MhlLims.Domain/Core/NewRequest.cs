using System.Globalization;

namespace MhlLims.Domain.Core;

/// <summary>One line of a request type's estimate plan: so many units of a code per MHL number.</summary>
public sealed record PlanLine(string SectionCode, string ChargeCode, decimal UnitsPerSubject);

/// <summary>A request type's work areas and estimate plan.</summary>
public sealed record RequestTypePlan(string Code, IReadOnlyList<string> Areas, IReadOnlyList<PlanLine> Lines);

/// <summary>
/// The work areas and the starting estimate of each request type, as in the pilot (pilot/core/defs.mjs REQUEST_TYPES):
/// necropsy then three blocks, sections, H&amp;E and slides read per animal, and so on. A type the plans do not know
/// (added in the database later) has no areas and no plan: staff choose them on the request.
/// </summary>
public static class RequestTypePlans
{
    private static readonly PlanLine Necro = new("NECRO", "HP002001", 1);
    private static PlanLine Block(decimal u) => new("TRIM_EMBED", "HP003003", u);
    private static PlanLine Sections(decimal u) => new("MICROTOMY", "HP004001", u);
    private static PlanLine HE(decimal u) => new("STAIN", "HP005003", u);
    private static PlanLine Read(decimal u) => new("PATH", "PA001002", u);
    private static PlanLine Scan20(decimal u) => new("IMAGE", "HP001006", u);

    private static RequestTypePlan P(string code, string[] areas, params PlanLine[] lines) => new(code, areas, lines);

    public static IReadOnlyDictionary<string, RequestTypePlan> All { get; } = new[]
    {
        P("NEC-PATH", ["NECRO", "TRIMM", "EMBED", "MICRO", "STAIN", "PATHO"], Necro, Block(3), Sections(3), HE(3), Read(3)),
        P("NEC-HSTAIN", ["NECRO", "TRIMM", "EMBED", "MICRO", "STAIN"], Necro, Block(3), Sections(3), HE(3)),
        P("NEC-MCRT", ["NECRO", "TRIMM", "EMBED", "MICRO"], Necro, Block(3), Sections(3)),
        P("NEC-BLOCK", ["NECRO", "TRIMM", "EMBED"], Necro, Block(3)),
        P("NEC-TISSUE", ["NECRO"], Necro),
        P("NEC-MOLEC", ["NECRO", "TRIMM", "EMBED", "MICRO", "STAIN", "IMAGE", "PATHO"], Necro, Block(3), Sections(3), HE(3), Scan20(3), Read(3)),
        P("TRM-PATH", ["TRIMM", "EMBED", "MICRO", "STAIN", "PATHO"], Block(1), Sections(1), HE(1), Read(1)),
        P("TRM-HSTAIN", ["TRIMM", "EMBED", "MICRO", "STAIN"], Block(1), Sections(1), HE(1)),
        P("TRM-MCRT", ["TRIMM", "EMBED", "MICRO"], Block(1), Sections(1)),
        P("TRM-BLOCK", ["TRIMM", "EMBED"], Block(1)),
        P("TRM-MOLEC", ["TRIMM", "EMBED", "MICRO", "STAIN", "IMAGE", "PATHO"], Block(1), Sections(1), HE(1), Scan20(1), Read(1)),
        P("MCRT-STAIN", ["MICRO", "STAIN"], Sections(1), HE(1)),
        P("MCRT-PATH", ["MICRO", "STAIN", "PATHO"], Sections(1), HE(1), Read(1)),
        P("MCRT-ONLY", ["MICRO"], Sections(1)),
        P("MCRT-MOLEC", ["MICRO", "STAIN", "IMAGE", "PATHO"], Sections(1), HE(1), Scan20(1), Read(1)),
        P("STAIN-ONLY", ["STAIN"], HE(1)),
        P("STAIN-PATH", ["STAIN", "PATHO"], HE(1), Read(1)),
        P("PATH-ONLY", ["PATHO"], Read(1)),
        P("IMAGE-WSI", ["IMAGE"], Scan20(1)),
        P("BLOOD", ["BLOOD"], new PlanLine("BLOOD", "HP002101", 1)),
        P("XENIUM", ["MICRO", "STAIN", "SPATL", "IMAGE"], Sections(1), HE(1), new PlanLine("IMAGE", "HP001007", 1)),
        P("LABOR", []),
        P("TECH-DEV", []),
    }.ToDictionary(p => p.Code, StringComparer.OrdinalIgnoreCase);

    public static RequestTypePlan For(string? code) =>
        code is not null && All.TryGetValue(code, out var plan) ? plan : new RequestTypePlan(code ?? string.Empty, [], []);
}

/// <summary>One animal (or sample) typed or pasted on the New request page: its ID and, if known, its sex.</summary>
public sealed record NewAnimal(
    string Label, string? Sex, string? GroupCode = null, string? Strain = null, string? Genotype = null, DateOnly? BirthDate = null,
    string? Age = null, string? Cage = null, string? Treatment = null, string? Priority = null, DateOnly? NecropsyDate = null,
    string? Tissues = null, string? Notes = null)
{
    /// <summary>An animal from the investigator's spreadsheet, as the animal list reader read it.</summary>
    public static NewAnimal From(ListedAnimal a) => new(
        a.Label, Blank(a.Sex), Blank(a.GroupCode), Blank(a.Strain), Blank(a.Genotype), a.Dob, Blank(a.Age), Blank(a.Cage), Blank(a.Treatment),
        Blank(a.Priority), a.NecropsyDate, Blank(a.Tissues), Blank(a.Notes));

    private static string? Blank(string? s) => string.IsNullOrWhiteSpace(s) ? null : s.Trim();
}

/// <summary>A study made with the request: its ZAP number (blank: the next one) and title.</summary>
public sealed record NewStudy(string? ZapNumber, string? Title, string? AcucProtocol);

/// <summary>A line of the starting estimate as the page sends it.</summary>
public sealed record NewEstimateLine(string SectionCode, string ChargeCode, decimal Units);

/// <summary>Everything the New request page sends.</summary>
public sealed record NewRequestInput(
    int? NasRequestId, bool NoCharge, int? InvestigatorId, string? RequestTypeCode, DateOnly ReceivedDate, string? PriorityCode,
    string? SpeciesCode, string? FixativeCode, string? TissueDisposition, string? ZapNumber, string? Description,
    string? TypedRequestNumber, int Count, IReadOnlyList<NewAnimal> Animals, IReadOnlyList<NewEstimateLine> EstimateLines,
    string? AnimalListFile = null, NewStudy? NewStudy = null, int? FollowOfRequestId = null, IReadOnlyList<int>? FollowOnSubjectIds = null,
    string? AssignedTo = null)
{
    public bool IsFollowOn => FollowOfRequestId is not null;
}

/// <summary>
/// Rules for a new request (the pilot's createRequest and insertRequest in pilot/core/core.mjs). What needs the
/// database (does the NAS request exist, is the number free) is checked by the intake service with these helpers.
/// </summary>
public static class NewRequestRules
{
    public const int MaxSubjects = 500;
    private static readonly char[] Separators = ['\t', ',', ';'];
    public const int MaxLabelLength = 30;
    public static readonly IReadOnlyList<(string Code, string Name)> TissueDispositions = [("RTRN", "Return to investigator"), ("DISC", "Discard")];

    /// <summary>The subject type an MHL number gets for a species, and whether its records are restricted (human material).</summary>
    public static (string SubjectType, bool Restricted) SubjectTypeFor(string? speciesCode) => (speciesCode ?? string.Empty).ToUpperInvariant() switch
    {
        "MOUSE" => ("MOUSE", false),
        "RAT" => ("RAT", false),
        "HUMAN" => ("HUMAN_DONOR", true),
        "PDX" => ("PDX_MODEL", true),
        "ORGANOID" => ("ORGANOID_LINE", true),
        _ => ("OTHER_ANIMAL", false),
    };

    /// <summary>Due date: the type's turnaround from the day received; STAT halves it (at least a day), with no surcharge (open question 4).</summary>
    public static DateOnly? DueDate(DateOnly received, int? turnaroundDays, string? priority) =>
        Turnaround(turnaroundDays, priority) is int d ? received.AddDays(d) : null;

    /// <summary>Days to the due date: the request type's turnaround, halved for STAT (at least a day).</summary>
    public static int? Turnaround(int? turnaroundDays, string? priority) =>
        turnaroundDays is int days ? (priority == "S" ? Math.Max(1, (days + 1) / 2) : days) : null;

    /// <summary>Checks what the page sent, before anything is looked up. Problems are worded for the person at the form.</summary>
    public static IReadOnlyList<string> Check(NewRequestInput input, DateOnly today)
    {
        var p = new List<string>();
        if (!input.NoCharge && input.NasRequestId is null) p.Add("Choose the NAS request that pays for the work, or mark the request as no charge.");
        if (input.InvestigatorId is null) p.Add("Choose the investigator.");
        if (string.IsNullOrWhiteSpace(input.RequestTypeCode)) p.Add("Choose a request type.");
        if (string.IsNullOrWhiteSpace(input.SpeciesCode)) p.Add("Choose a species.");
        if (string.IsNullOrWhiteSpace(input.FixativeCode)) p.Add("Choose a fixative.");
        if (input.PriorityCode is not ("R" or "P" or "S")) p.Add("Choose a priority: routine, priority or STAT.");
        var disp = (input.TissueDisposition ?? string.Empty).Trim().ToUpperInvariant();
        if (disp.Length > 0 && !TissueDispositions.Any(t => t.Code == disp)) p.Add("What happens to the tissue afterwards is RTRN (return), DISC (discard), or blank.");
        if (input.ReceivedDate > today) p.Add("The received date cannot be in the future.");
        else if (input.ReceivedDate < today.AddDays(-366)) p.Add("The received date is more than a year ago; check it.");
        if (input.Count is < 1 or > MaxSubjects) p.Add($"The number of MHL numbers is 1 to {MaxSubjects}.");
        if (input.Animals.Count > 0 && input.Animals.Count != input.Count)
            p.Add($"The request is for {input.Count} MHL numbers but the animal list has {input.Animals.Count}.");
        p.AddRange(CheckAnimals(input.Animals));
        foreach (var l in input.EstimateLines.Where(l => l.Units <= 0 || l.Units > 100000 || decimal.Round(l.Units, 2) != l.Units))
            p.Add($"{l.ChargeCode}: the planned units are more than 0 and at most 100,000, with at most two decimals.");
        if (!string.IsNullOrWhiteSpace(input.TypedRequestNumber) && NormalizeTypedNumber(input.TypedRequestNumber) is null)
            p.Add("A request number typed by hand is six digits (270107), with a letter after it only for a follow-on (270107A).");
        if (!string.IsNullOrWhiteSpace(input.ZapNumber) && input.NewStudy is not null)
            p.Add("Choose an existing study or a new one, not both.");
        if (input.NewStudy is { } study)
        {
            if (!string.IsNullOrWhiteSpace(study.ZapNumber) && NormalizeZap(study.ZapNumber) is null) p.Add("A ZAP number looks like ZAP2240 (or leave it blank for the next one).");
            if ((study.Title ?? string.Empty).Trim().Length is 0 or > 400) p.Add("Give the new study a title (at most 400 characters).");
            if ((study.AcucProtocol ?? string.Empty).Trim().Length > 50) p.Add("The ACUC protocol can be at most 50 characters.");
        }
        if (input.IsFollowOn)
        {
            // A follow-on keeps the MHL numbers, species, fixative and study of its first request.
            var ids = input.FollowOnSubjectIds ?? [];
            if (ids.Count == 0) p.Add("Choose the MHL numbers the follow-on request is for.");
            else if (ids.Count != input.Count) p.Add($"The follow-on is for {ids.Count} MHL numbers, not {input.Count}.");
            if (input.Animals.Count > 0) p.Add("A follow-on request keeps the MHL numbers of its first request, so it has no animal list.");
            if (!string.IsNullOrWhiteSpace(input.TypedRequestNumber)) p.Add("A follow-on request is numbered after its first request (270123A, B ...); its number cannot be typed.");
            if (input.NewStudy is not null || !string.IsNullOrWhiteSpace(input.ZapNumber)) p.Add("A follow-on request keeps its first request's study.");
        }
        return p;
    }

    /// <summary>A ZAP number as typed, tidied (ZAP2240); null when it is not ZAP and 3 to 6 digits.</summary>
    public static string? NormalizeZap(string? typed)
    {
        var t = new string((typed ?? string.Empty).Where(c => !char.IsWhiteSpace(c)).ToArray()).ToUpperInvariant();
        if (t.Length is < 6 or > 9 || !t.StartsWith("ZAP", StringComparison.Ordinal) || !t[3..].All(char.IsAsciiDigit)) return null;
        return t;
    }

    /// <summary>The next ZAP number: one more than the highest already in the database (Zaphod's studies included).</summary>
    public static string NextZap(IEnumerable<string> existingZaps)
    {
        var top = existingZaps.Select(NormalizeZap).OfType<string>()
            .Select(z => int.Parse(z.AsSpan(3), NumberStyles.None, CultureInfo.InvariantCulture)).DefaultIfEmpty(2239).Max();
        return "ZAP" + (top + 1).ToString(CultureInfo.InvariantCulture);
    }

    /// <summary>
    /// The notes an MHL number keeps: the list's notes, plus the animal's own treatment when it differs from its
    /// group's (a group keeps one treatment), so it is not lost.
    /// </summary>
    public static string? NotesFor(NewAnimal a, string? groupTreatment)
    {
        var own = !string.IsNullOrWhiteSpace(a.Treatment) && !string.Equals(a.Treatment.Trim(), groupTreatment?.Trim(), StringComparison.Ordinal)
            ? $"Treatment: {a.Treatment.Trim()}" : null;
        var parts = new[] { a.Notes?.Trim(), own }.Where(x => !string.IsNullOrWhiteSpace(x)).ToList();
        var text = string.Join(". ", parts);
        return text.Length == 0 ? null : text.Length > 500 ? text[..500] : text;
    }

    /// <summary>
    /// The base a follow-on number is built on: the first request's six digits (270123, also for a first request whose
    /// own number carries a letter, such as a migrated 270123A), or its whole number when it is not that form.
    /// </summary>
    public static string FollowOnBase(string rootNumber)
    {
        var root = rootNumber.Trim().ToUpperInvariant();
        return root.Length >= 6 && root[..6].All(char.IsAsciiDigit) ? root[..6] : root;
    }

    /// <summary>The follow-on numbers still free, in order: the base with each letter after the highest used (270123A, B ...).</summary>
    public static IReadOnlyList<string> FollowOnCandidates(string rootNumber, IEnumerable<string> numbersInUse)
    {
        var b = FollowOnBase(rootNumber);
        var used = numbersInUse.Select(n => n.Trim().ToUpperInvariant())
            .Where(n => n.Length == b.Length + 1 && n.StartsWith(b, StringComparison.Ordinal) && n[^1] is >= 'A' and <= 'Z')
            .Select(n => n[^1]).ToList();
        var first = Identifiers.RequestNumberGenerator.NextFollowOnLetter(used);
        if (first is not char f) return [];
        return Enumerable.Range(f, 'Z' - f + 1).Select(c => b + (char)c).ToList();
    }

    /// <summary>The next follow-on number of a first request (270123A, B ...); null after Z.</summary>
    public static string? FollowOnNumber(string rootNumber, IEnumerable<string> numbersInUse) =>
        FollowOnCandidates(rootNumber, numbersInUse) is { Count: > 0 } candidates ? candidates[0] : null;

    /// <summary>Dates of birth and requested necropsy dates are not kept for human samples or organoid lines (HIPAA); PDX keeps them.</summary>
    public static bool KeepsNoDates(string? speciesCode) => (speciesCode ?? string.Empty).ToUpperInvariant() is "HUMAN" or "ORGANOID";

    /// <summary>The animals' own rules: an ID each (at most 30 characters, none twice), sex M, F, U or blank.</summary>
    public static IReadOnlyList<string> CheckAnimals(IReadOnlyList<NewAnimal> animals)
    {
        var p = new List<string>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        for (var i = 0; i < animals.Count; i++)
        {
            var a = animals[i];
            var label = (a.Label ?? string.Empty).Trim();
            if (label.Length == 0) p.Add($"Animal {i + 1} has no ID.");
            else if (label.Length > MaxLabelLength) p.Add($"Animal {i + 1}: an ID is at most {MaxLabelLength} characters ({label}).");
            else if (!seen.Add(label)) p.Add($"Animal ID {label} is in the list twice.");
            if (a.Sex is not (null or "M" or "F" or "U")) p.Add($"Animal {label}: sex is M, F or U.");
            if (a.Priority is not (null or "" or "S" or "P")) p.Add($"Animal {label}: priority is S (STAT), P or blank.");
            foreach (var (what, value, max) in new[] { ("group", a.GroupCode, 20), ("strain", a.Strain, 100), ("genotype", a.Genotype, 200), ("age", a.Age, 30),
                         ("cage", a.Cage, 30), ("treatment", a.Treatment, 400), ("tissues", a.Tissues, 300), ("notes", a.Notes, 300) })
                if ((value ?? string.Empty).Length > max) p.Add($"Animal {label}: the {what} is longer than {max} characters.");
        }
        return p;
    }

    /// <summary>
    /// Reads animals pasted from a spreadsheet or typed one per line: the animal ID, then optionally the sex, separated
    /// by a tab, comma or semicolon. A first line that looks like column headings is skipped; blank lines are ignored.
    /// </summary>
    public static IReadOnlyList<NewAnimal> ParseAnimals(string? text)
    {
        var animals = new List<NewAnimal>();
        var lines = (text ?? string.Empty).Replace("\r\n", "\n", StringComparison.Ordinal).Split('\n');
        var first = true;
        foreach (var raw in lines)
        {
            if (string.IsNullOrWhiteSpace(raw)) continue;
            var cells = raw.Split(Separators).Select(c => c.Trim().Trim('"').Trim()).ToArray();
            if (first)
            {
                first = false;
                var h = cells[0].ToLowerInvariant();
                if (h is "animal" or "animal id" or "animalid" or "id" or "label" or "mouse" or "mouse id" or "ear tag" or "animal number") continue;
            }
            if (cells[0].Length == 0) continue;
            animals.Add(new NewAnimal(cells[0], cells.Length > 1 ? ReadSex(cells[1]) : null));
        }
        return animals;
    }

    /// <summary>M, F or U from M/F/U, male/female/unknown (any case); anything else is kept as typed so the check reports it.</summary>
    public static string? ReadSex(string? text)
    {
        var t = (text ?? string.Empty).Trim().ToUpperInvariant();
        return t switch
        {
            "" => null,
            "M" or "MALE" => "M",
            "F" or "FEMALE" => "F",
            "U" or "UNKNOWN" or "?" => "U",
            _ => t.Length > 10 ? t[..10] : t,
        };
    }

    /// <summary>The ID each new MHL number gets: the animal list's, else 1, 2, 3 (Case 1, Case 2 for human material).</summary>
    public static IReadOnlyList<string> Labels(int count, IReadOnlyList<NewAnimal> animals, bool restricted) =>
        Enumerable.Range(0, count)
            .Select(i => i < animals.Count && !string.IsNullOrWhiteSpace(animals[i].Label)
                ? animals[i].Label.Trim()
                : restricted ? $"Case {i + 1}" : (i + 1).ToString(CultureInfo.InvariantCulture))
            .ToList();

    /// <summary>A number typed by hand, tidied: spaces dropped, "HP"/"PA" in front dropped; null when it is not 6 digits (+ letter).</summary>
    public static string? NormalizeTypedNumber(string? typed)
    {
        var t = new string((typed ?? string.Empty).Where(c => !char.IsWhiteSpace(c)).ToArray()).ToUpperInvariant();
        if (t.StartsWith("HP", StringComparison.Ordinal) || t.StartsWith("PA", StringComparison.Ordinal)) t = t[2..];
        if (!Identifiers.RequestNumberGenerator.TryParse(t, out var b, out _)) return null;
        return b.Any(c => c != '0') ? t : null;
    }

    /// <summary>
    /// Why a typed number cannot be used: it exists; its base exists (a follow-on is made from the first request's
    /// page); or the billing extract would confuse it with an open or not fully billed request (<paramref name="transIdClash"/>).
    /// </summary>
    public static string? TypedNumberProblem(string number, bool exists, bool baseExists, string? transIdClash)
    {
        if (exists) return $"Request {number} already exists.";
        if (number.Length == 7 && baseExists)
            return $"Request {number[..6]} is in the LIMS: make {number} from it with \"Follow-on request\" on its page, so it keeps the same MHL numbers.";
        if (transIdClash is not null)
            return $"The billing extract (Rpt080) knows a request by its lab letter and last five characters, and {number} would look like {transIdClash}, which is open or not fully billed. Choose another number.";
        return null;
    }

    /// <summary>
    /// The request counter value to start from in a contract year: one more than the highest six-digit number with that
    /// year's two digits already in the database (migrated PHL.exe numbers included). 1 when there is none.
    /// </summary>
    public static int RequestCounterFloor(string? highestNumber, short contractYy)
    {
        var yy = contractYy.ToString("D2", CultureInfo.InvariantCulture);
        if (highestNumber is null || highestNumber.Length < 6 || !highestNumber.StartsWith(yy, StringComparison.Ordinal)) return 1;
        return int.TryParse(highestNumber.AsSpan(2, 4), NumberStyles.None, CultureInfo.InvariantCulture, out var n) ? n + 1 : 1;
    }

    /// <summary>The same for MHL numbers: one more than the last six digits of the highest eight-digit number of the year.</summary>
    public static int PhlCounterFloor(string? highestPhl, short contractYy)
    {
        var yy = contractYy.ToString("D2", CultureInfo.InvariantCulture);
        if (highestPhl is null || highestPhl.Length < 8 || !highestPhl.StartsWith(yy, StringComparison.Ordinal)) return 1;
        return int.TryParse(highestPhl.AsSpan(2, 6), NumberStyles.None, CultureInfo.InvariantCulture, out var n) ? n + 1 : 1;
    }
}
