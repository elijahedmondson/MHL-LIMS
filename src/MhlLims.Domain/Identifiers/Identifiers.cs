using System.Globalization;
using MhlLims.Domain.Common;

namespace MhlLims.Domain.Identifiers;

/// <summary>
/// An MHL number: eight digits (e.g. 27000123), as PHL.exe's GUIDs always were. Numbers with a letter after the digits
/// (27000123A, given out by the pilot before December 2026) and legacy six-digit "PM" numbers (e.g. 123456B) still parse,
/// so migrated and older records keep their numbers.
/// </summary>
public readonly record struct PhlNumber
{
    private PhlNumber(string value) => Value = value;

    public string Value { get; }

    /// <summary>The digits without any suffix letter.</summary>
    public string Base => HasSuffix ? Value[..^1] : Value;

    /// <summary>The letter after the digits, or null for a number without one (every new number).</summary>
    public char? Suffix => HasSuffix ? Value[^1] : null;

    private bool HasSuffix => Value is { Length: > 0 } && Value[^1] is >= 'A' and <= 'Z';

    /// <summary>True for the old six-digit format, which new numbers never use.</summary>
    public bool IsLegacyPmFormat => Value.Length == 7;

    public static bool TryParse(string? text, out PhlNumber result)
    {
        result = default;
        if (string.IsNullOrWhiteSpace(text)) return false;
        var t = text.Trim().ToUpperInvariant();
        var letter = t.Length > 0 && t[^1] is >= 'A' and <= 'Z';
        var digits = letter ? t[..^1] : t;
        // Eight digits with or without a letter; six digits only with one (legacy PM numbers).
        if (!(digits.Length == 8 || (digits.Length == 6 && letter))) return false;
        foreach (var ch in digits)
            if (ch < '0' || ch > '9') return false;
        result = new PhlNumber(t);
        return true;
    }

    public static PhlNumber Parse(string text) =>
        TryParse(text, out var p)
            ? p
            : throw new DomainException($"'{text}' is not a valid MHL number (eight digits, e.g. 27000123).");

    public override string ToString() => Value ?? string.Empty;
}

public enum PhlNumberFormat
{
    /// <summary>A single counter that never resets, zero-padded to eight digits.</summary>
    Sequential,

    /// <summary>Two-digit contract year of the received date followed by a six-digit counter that restarts each contract year.</summary>
    YearPrefixed,
}

/// <summary>
/// The contract year that MHL and request numbers start with, as PHL.exe's do: contract year 2027 runs from
/// 31 August 2026 to 30 August 2027. PHL.exe keeps each year's dates in fas_sys_table (system FAS, set CYDTS);
/// <see cref="Known"/> copies them (December 2026). A date outside the table falls in the year that starts on the
/// 31 August before it. Mirrors contractYear in tools/rules-reference/rules.mjs.
/// </summary>
public static class ContractYear
{
    public static readonly IReadOnlyList<(int Year, DateOnly Start, DateOnly End)> Known = new (int, string, string)[]
    {
        (1992, "1991-09-28", "1992-09-25"), (1993, "1992-09-26", "1993-09-24"), (1994, "1993-09-25", "1994-09-25"),
        (1995, "1994-09-26", "1995-09-22"), (1996, "1995-09-23", "1996-09-27"), (1997, "1996-09-28", "1997-09-26"),
        (1998, "1997-09-27", "1998-09-25"), (1999, "1998-09-26", "1999-09-24"), (2000, "1999-09-25", "2000-09-29"),
        (2001, "2000-09-30", "2001-09-25"), (2002, "2001-09-26", "2002-09-27"), (2003, "2002-09-28", "2003-09-26"),
        (2004, "2003-09-27", "2004-09-24"), (2005, "2004-09-25", "2005-09-30"), (2006, "2005-10-01", "2006-09-29"),
        (2007, "2006-09-30", "2007-09-28"), (2008, "2007-09-29", "2008-09-25"), (2009, "2008-09-26", "2009-09-25"),
        (2010, "2009-09-26", "2010-09-24"), (2011, "2010-09-25", "2011-09-23"), (2012, "2011-09-24", "2012-09-28"),
        (2013, "2012-09-29", "2013-09-27"), (2014, "2013-09-28", "2014-09-26"), (2015, "2014-09-27", "2015-09-25"),
        (2016, "2015-09-26", "2016-09-30"), (2017, "2016-10-01", "2017-09-29"), (2018, "2017-09-30", "2018-09-28"),
        (2019, "2018-09-29", "2019-08-30"), (2020, "2019-08-31", "2020-08-30"), (2021, "2020-08-31", "2021-08-30"),
        (2022, "2021-08-31", "2022-08-30"), (2023, "2022-08-31", "2023-08-30"), (2024, "2023-08-31", "2024-09-27"),
        (2025, "2024-09-28", "2025-08-30"), (2026, "2025-08-31", "2026-08-30"),
    }.Select(y => (y.Item1, DateOnly.ParseExact(y.Item2, "yyyy-MM-dd", CultureInfo.InvariantCulture), DateOnly.ParseExact(y.Item3, "yyyy-MM-dd", CultureInfo.InvariantCulture))).ToList();

    public static int Of(DateOnly date)
    {
        foreach (var (year, start, end) in Known)
            if (date >= start && date <= end) return year;
        return date >= new DateOnly(date.Year, 8, 31) ? date.Year + 1 : date.Year;
    }

    /// <summary>The two digits that start MHL and request numbers: 27 for 15 December 2026.</summary>
    public static short TwoDigits(DateOnly date) => (short)(Of(date) % 100);
}

/// <summary>
/// Hands out blocks of consecutive numbers. Implemented in SQL by lims.usp_AllocateNumbers,
/// which replaces PHL's phl_key table and its manual contract-year reset.
/// </summary>
public interface INumberAllocator
{
    /// <returns>The first value of a block of <paramref name="count"/> consecutive values.</returns>
    Task<int> AllocateAsync(string counterName, short period, int count, CancellationToken cancellationToken = default);
}

public static class PhlNumberGenerator
{
    public const string CounterName = "PHL";

    public static short CounterPeriod(PhlNumberFormat format, DateOnly receivedDate) =>
        format == PhlNumberFormat.YearPrefixed ? ContractYear.TwoDigits(receivedDate) : (short)0;

    /// <summary>Formats a block of allocated counter values as MHL numbers.</summary>
    /// <remarks>New numbers have no suffix letter (since December 2026); pass one only to reproduce older numbering.</remarks>
    public static IReadOnlyList<PhlNumber> Format(int firstValue, int count, PhlNumberFormat format, DateOnly receivedDate, char? suffix = null)
    {
        if (count < 1) throw new DomainException("At least one MHL number must be requested.");
        if (firstValue < 1) throw new DomainException("Counter values start at 1.");
        if (suffix is not null and (< 'A' or > 'Z')) throw new DomainException("The MHL number suffix must be a letter A-Z, or none.");

        var numbers = new List<PhlNumber>(count);
        for (var i = 0; i < count; i++)
        {
            long n = (long)firstValue + i;
            string digits = format switch
            {
                PhlNumberFormat.Sequential when n <= 99_999_999 =>
                    n.ToString("D8", CultureInfo.InvariantCulture),
                PhlNumberFormat.YearPrefixed when n <= 999_999 =>
                    ContractYear.TwoDigits(receivedDate).ToString("D2", CultureInfo.InvariantCulture) + n.ToString("D6", CultureInfo.InvariantCulture),
                PhlNumberFormat.Sequential => throw new DomainException("The MHL number counter has exceeded eight digits."),
                PhlNumberFormat.YearPrefixed => throw new DomainException("More than 999,999 MHL numbers were requested in one year."),
                _ => throw new ArgumentOutOfRangeException(nameof(format)),
            };
            numbers.Add(PhlNumber.Parse(digits + (suffix?.ToString() ?? string.Empty)));
        }
        return numbers;
    }
}

public static class RequestNumberGenerator
{
    /// <summary>One counter: request numbers carry no lab code, and since December 2026 there is one lab for requests (the pathology lab no longer makes its own).</summary>
    public const string SharedCounterName = "REQ";

    /// <summary>Kept for callers written before the shared counter; every lab now gets <see cref="SharedCounterName"/>.</summary>
    public static string CounterName(string labCode) => SharedCounterName;

    public static short CounterPeriod(DateOnly receivedDate) => ContractYear.TwoDigits(receivedDate);

    /// <summary>Labs whose request numbers carry no lab code in front: every lab (HP and PA), like PHL.exe request IDs.</summary>
    public static readonly IReadOnlySet<string> UnprefixedLabs = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "HP", "PA" };

    /// <summary>Six digits: two-digit contract year + a four-digit counter, e.g. 270123 (contract year 2027 starts on 31 August 2026).</summary>
    public static string Format(string labCode, DateOnly receivedDate, int counterValue)
    {
        if (counterValue < 1) throw new DomainException("Counter values start at 1.");
        if (counterValue > 9999) throw new DomainException("More than 9,999 requests in one year: a request number has six digits.");
        return ContractYear.TwoDigits(receivedDate).ToString("D2", CultureInfo.InvariantCulture)
               + counterValue.ToString("D4", CultureInfo.InvariantCulture);
    }

    /// <summary>
    /// A follow-on request on the same MHL numbers is its first request's number with a letter (270123A, 270123B ...),
    /// PHL.exe's "daughter letter". The next letter comes after the highest already used; null after Z.
    /// </summary>
    public static char? NextFollowOnLetter(IEnumerable<char> usedLetters)
    {
        var top = usedLetters.Where(c => c is >= 'A' and <= 'Z').DefaultIfEmpty('\0').Max();
        if (top == '\0') return 'A';
        return top == 'Z' ? null : (char)(top + 1);
    }

    /// <summary>The six digits of a request number and its follow-on letter, if it is written that way (270123 or 270123A).</summary>
    public static bool TryParse(string? text, out string baseNumber, out char? letter)
    {
        baseNumber = string.Empty; letter = null;
        var t = (text ?? string.Empty).Trim().ToUpperInvariant();
        if (t.Length is < 6 or > 7 || !t[..6].All(char.IsAsciiDigit)) return false;
        if (t.Length == 7 && t[6] is < 'A' or > 'Z') return false;
        baseNumber = t[..6];
        letter = t.Length == 7 ? t[6] : null;
        return true;
    }
}

/// <summary>Barcode values for blocks and slides, derived from the MHL number.</summary>
public static class Barcodes
{
    public static string Block(PhlNumber phl, int blockNumber)
    {
        if (blockNumber is < 1 or > 999) throw new DomainException("Block numbers run from 1 to 999.");
        return $"{phl}-B{blockNumber}";
    }

    public static string Slide(PhlNumber phl, int blockNumber, int slideNumber)
    {
        if (slideNumber is < 1 or > 99) throw new DomainException("Slide numbers run from 1 to 99.");
        return $"{Block(phl, blockNumber)}-S{slideNumber:00}";
    }

    /// <summary>Slides with no block: smears, cytospins, touch preps.</summary>
    public static string LooseSlide(PhlNumber phl, int slideNumber)
    {
        if (slideNumber is < 1 or > 99) throw new DomainException("Slide numbers run from 1 to 99.");
        return $"{phl}-S{slideNumber:00}";
    }
}

/// <summary>
/// ZPL for thermal label printers. The printer draws the DataMatrix itself (^BX), so no
/// barcode fonts are needed on any PC. Layouts are starting points to tune on the real printers.
/// </summary>
public static class ZplLabels
{
    /// <summary>A small slide or cassette label: 2D code on the left, three text lines on the right.</summary>
    public static string Small(string barcode, string line1, string line2, string line3) =>
        "^XA^CI28"
        + $"^FO15,15^BXN,4,200^FD{Clean(barcode)}^FS"
        + $"^FO110,12^A0N,24,24^FD{Clean(line1)}^FS"
        + $"^FO110,42^A0N,20,20^FD{Clean(line2)}^FS"
        + $"^FO110,68^A0N,20,20^FD{Clean(line3)}^FS"
        + "^XZ";

    private static string Clean(string s) => s.Replace("^", " ", StringComparison.Ordinal).Replace("~", " ", StringComparison.Ordinal);
}
