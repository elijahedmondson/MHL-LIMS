using MhlLims.Domain.Common;
using MhlLims.Domain.Core;

namespace MhlLims.Domain.Tests.Core;

/// <summary>The animal list reader, with the pilot's cases (pilot/test/animallist.test.mjs) and sample files.</summary>
public class AnimalListsTests
{
    private static readonly DateOnly Today = new(2026, 11, 10);
    private static string Sample(string name) => Path.Combine(AppContext.BaseDirectory, "TestData", "animal-lists", name);

    private static IReadOnlyList<IReadOnlyList<string>> Grid(params string[][] rows) => rows;

    [Fact]
    public void The_header_is_found_below_a_title_and_unknown_columns_are_noted()
    {
        var grid = Grid(["Abernathy lab, necropsy submission"], ["NAS CS900471", "Investigator"], [], ["Mouse #", "Group", "Gender", "Weight (g)"], ["4101", "G1", "Female", "21.5"]);
        var h = AnimalLists.FindHeader(grid);
        Assert.NotNull(h);
        Assert.Equal(3, h.Row);
        Assert.Equal(new Dictionary<string, int> { ["label"] = 0, ["groupCode"] = 1, ["sex"] = 2 }, h.Map);
        Assert.Equal(new[] { "Weight (g)" }, h.Unknown);
        Assert.Null(AnimalLists.FindHeader(Grid(["Group", "Sex"], ["G1", "F"])));
    }

    [Fact]
    public void The_sheet_with_the_animals_is_picked()
    {
        var animals = new Sheet("Animals", false, Grid(["Animal ID", "Sex"], ["1", "F"]));
        var log = new Sheet("Dosing log", false, Grid(["Date", "Note"]));
        var hidden = new Sheet("Old", true, Grid(["Animal ID", "Group", "Sex", "Strain"], ["1", "G1", "F", "B6"]));
        Assert.Equal("Animals", AnimalLists.PickSheet(new Workbook("xlsx", [log, hidden, animals], false))!.Value.Sheet.Name);
    }

    [Theory]
    [InlineData("46209", "2026-07-06")]          // an Excel day number
    [InlineData("2026-07-06", "2026-07-06")]
    [InlineData("7/6/2026", "2026-07-06")]       // month first, as in the US
    [InlineData("16/7/2026", "2026-07-16")]      // day first when the first number is over 12
    [InlineData("6-Jul-2026", "2026-07-06")]
    [InlineData("Jul 6, 2026", "2026-07-06")]
    [InlineData("7/6/26", "2026-07-06")]
    [InlineData("7/6/98", "1998-07-06")]
    [InlineData("2026-07-06 00:00:00", "2026-07-06")]
    public void Dates_are_read_as_people_type_them(string typed, string expected) =>
        Assert.Equal(DateOnly.ParseExact(expected, "yyyy-MM-dd", System.Globalization.CultureInfo.InvariantCulture), AnimalLists.ParseDate(typed, Today).Value);

    [Theory]
    [InlineData("13/45/2026")]
    [InlineData("2026-02-30")]
    [InlineData("soon")]
    public void Impossible_dates_are_errors(string typed) => Assert.Contains("not a date", AnimalLists.ParseDate(typed, Today).Error, StringComparison.Ordinal);

    [Fact]
    public void Sex_and_priority_are_read_as_people_type_them()
    {
        Assert.Equal(new[] { "F", "F", "M", "M", "U", "U", "" }, new[] { "F", "female", "Male", "m", "U", "unknown", "" }.Select(v => AnimalLists.ParseSex(v).Value).ToArray());
        Assert.Contains("F, M or U", AnimalLists.ParseSex("X").Error, StringComparison.Ordinal);
        Assert.Equal(new[] { "S", "S", "", "", "P" }, new[] { "STAT", "yes", "Routine", "", "Priority" }.Select(v => AnimalLists.ParsePriority(v).Value).ToArray());
        Assert.Contains("treated as routine", AnimalLists.ParsePriority("maybe").Warning, StringComparison.Ordinal);
        Assert.Equal("DMY", AnimalLists.DateOrder(["5/4/2026", "16/4/2026"]));
        Assert.Equal("MIXED", AnimalLists.DateOrder(["16/4/2026", "4/16/2026"]));
    }

    [Fact]
    public void The_list_is_checked_and_what_will_happen_is_said()
    {
        var grid = Grid(
            ["Animal ID", "Group", "Sex", "Treatment", "Date of birth", "Weight"],
            ["1", "g1", "F", "Vehicle", "2026-05-01", "20"],
            ["2", "G1", "F", "Vehicle (corn oil)", "", ""],
            ["3", "G9", "M", "Drug", "2026-05-01", ""],
            ["3", "G9", "Q", "Drug", "2030-01-01", ""],
            ["", "G9", "M", "", "", ""],
            ["", "", "", "", "", ""]);
        var r = AnimalLists.Read(grid, new AnimalListOptions(Today, StudyGroups: [new KnownGroup("G1", null), new KnownGroup("G2", null)], Expected: 4, Necropsy: true));

        Assert.Equal(new[]
        {
            "Line 5: Sex “Q” should be F, M or U.",
            "Line 5: The date of birth 2030-01-01 is in the future.",
            "Line 5: Animal ID 3 is also on line 4.",
            "Line 6: There is no animal ID.",
        }, r.Problems);
        Assert.Equal("G1", r.Animals[0].GroupCode);   // the study's spelling of a group code
        Assert.Contains("Group G9 is not in the study yet and will be added to it.", r.Warnings);
        Assert.Contains("The NAS request is for 4 MHL numbers; the list has 5 animals, so the request will have 5.", r.Warnings);
        Assert.Contains(r.Warnings, w => w.StartsWith("Group G1 lists 2 treatments", StringComparison.Ordinal));
        Assert.Contains("Not read: the column “Weight”.", r.Warnings);
        Assert.Equal(5, r.Animals.Count);
        Assert.False(r.Usable);
    }

    [Fact]
    public void Human_samples_keep_no_date_of_birth_and_great_ages_are_capped()
    {
        var r = AnimalLists.Read(Grid(["Case ID", "Date of birth", "Age"], ["C-001", "1961-04-02", "93"]), new AnimalListOptions(Today, Phi: true));
        Assert.Empty(r.Problems);
        Assert.Null(r.Animals[0].Dob);
        Assert.Equal("90 or older", r.Animals[0].Age);
        Assert.Contains(r.Warnings, w => w.Contains("not kept for human samples", StringComparison.Ordinal));
    }

    [Fact]
    public void The_list_stops_at_an_empty_line_or_a_totals_line()
    {
        var r = AnimalLists.Read(Grid(["Animal ID", "Sex"], ["1", "F"], ["2", "M"], ["Total", "2"], ["3", "F"]), new AnimalListOptions(Today));
        Assert.Equal(2, r.Animals.Count);
        Assert.Contains(r.Warnings, w => w.StartsWith("Line 5, below a totals or signature line, was not read.", StringComparison.Ordinal));
    }

    [Fact]
    public void The_pilots_sample_workbook_reads_cleanly()
    {
        var wb = Spreadsheets.Read(File.ReadAllBytes(Sample("Abernathy-animal-list.xlsx")), "Abernathy-animal-list.xlsx");
        Assert.Equal("xlsx", wb.Format);
        Assert.Equal(new[] { "Necropsy submission", "Dosing log" }, wb.Sheets.Select(s => s.Name).ToArray());
        var r = AnimalLists.Read(wb, new AnimalListOptions(Today, Expected: 16, Necropsy: true));
        Assert.Equal(4, r.HeaderRow);
        Assert.Equal(16, r.Animals.Count);
        Assert.Empty(r.Problems);
        Assert.Equal(16, r.Female);
        Assert.Equal(new[] { 4, 4, 4, 4 }, r.Groups.Select(g => g.Count).ToArray());
        var first = r.Animals[0];
        Assert.Equal(("4101", new DateOnly(2026, 7, 6), "C-210", "Vehicle, daily IP"), (first.Label, first.Dob!.Value, first.Cage, first.Treatment));
    }

    [Fact]
    public void The_pilots_sample_with_problems_reports_five()
    {
        var wb = Spreadsheets.Read(File.ReadAllBytes(Sample("animal-list-with-problems.csv")), "animal-list-with-problems.csv");
        Assert.Equal("csv", wb.Format);
        Assert.Equal(5, AnimalLists.Read(wb, new AnimalListOptions(Today)).Problems.Count);
    }

    [Fact]
    public void Text_files_are_split_on_the_delimiter_they_use()
    {
        Assert.Equal(new[] { "a", "b;c" }, Spreadsheets.TextToGrid("a,\"b;c\"\r\n1,2")[0]);
        Assert.Equal(new[] { "a", "b" }, Spreadsheets.TextToGrid("a;b\n1;2")[0]);
        Assert.Equal(new[] { "a", "b, c" }, Spreadsheets.TextToGrid("a\tb, c\n")[0]);
        Assert.Equal("ö", Spreadsheets.DecodeText([0xF6]));          // not UTF-8: read as Latin-1
        Assert.Equal(27, Spreadsheets.ColumnIndex("AB7"));
    }

    [Fact]
    public void Old_xls_files_are_refused_with_a_message()
    {
        var bytes = new byte[] { 0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1 };
        Assert.Contains(".xlsx", Assert.Throws<DomainException>(() => Spreadsheets.Read(bytes, "list.xls")).Message, StringComparison.Ordinal);
    }
}
