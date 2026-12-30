using MhlLims.Domain.Printing;

namespace MhlLims.Domain.Tests.Printing;

/// <summary>The tracking form's layout rules (the pilot's trackingSheet, open questions 43 and 44).</summary>
public class TrackingSheetTests
{
    private static readonly Dictionary<string, int> Order = new(StringComparer.OrdinalIgnoreCase)
    {
        ["ENTRY"] = 10, ["NECRO"] = 20, ["BLOOD"] = 30, ["TRIMM"] = 40, ["EMBED"] = 50, ["MICRO"] = 60, ["STAIN"] = 70,
        ["IMAGE"] = 80, ["SPATL"] = 85, ["PATHO"] = 100, ["QC-PA"] = 110, ["OTHER"] = 130,
    };

    private static PrintAnimal Animal(int id, string phl, string priority = "R", string? label = null, bool restricted = false) =>
        new(id, phl, label ?? id.ToString(System.Globalization.CultureInfo.InvariantCulture), "G1", "F", restricted, priority);

    private static TrackingSheetHeader Header() => new("Histotechnology (MHL)", "270123", "NEC-PATH", "Necropsy, stained slides and pathology",
        "Abernathy, Jane", "RTRN", "NBF", "Mouse", "EF", null, "ZAP2240", "A study", null, null,
        new DateOnly(2027, 1, 5), new DateOnly(2027, 2, 4), "C", 30, "Necropsy of three mice", "CS900471", 5000m, 627.27m, new DateOnly(2027, 1, 5));

    [Fact]
    public void Columns_shade_areas_not_in_the_request_and_show_Xenium_only_when_asked()
    {
        var cols = TrackingSheets.ColumnsFor(["NECRO", "TRIMM", "EMBED", "MICRO", "STAIN", "PATHO"]);
        Assert.DoesNotContain(cols, c => c.AreaCode == "SPATL");
        Assert.Equal(10, cols.Count);
        Assert.False(cols.Single(c => c.AreaCode == "BLOOD").InRequest);
        Assert.False(cols.Single(c => c.AreaCode == "IMAGE").InRequest);
        Assert.True(cols.Single(c => c.AreaCode == "NECRO").InRequest);
        Assert.True(cols.Single(c => c.AreaCode == "OTHER").InRequest);
        Assert.True(cols.Single(c => c.AreaCode == "QC-PA").InRequest);
        Assert.Equal("QC", cols[^1].Label);

        var xenium = TrackingSheets.ColumnsFor(["spatl"]);
        Assert.Equal(11, xenium.Count);
        Assert.True(xenium.Single(c => c.AreaCode == "SPATL").InRequest);
    }

    [Fact]
    public void Nine_to_a_page_and_a_new_page_for_each_priority_STAT_first()
    {
        var animals = Enumerable.Range(1, 10).Select(i => Animal(i, $"270000{i:00}")).ToList();
        animals.Add(Animal(11, "27000099", "S"));
        animals.Add(Animal(12, "27000098", "P"));
        animals.Add(Animal(13, "27000097", ""));
        var sheet = TrackingSheets.Build(Header(), ["NECRO"], animals, [], Order);

        Assert.Equal(13, sheet.Count);
        Assert.Equal(new[] { "S", "P", "R", "R" }, sheet.Pages.Select(p => p.Priority));
        Assert.Equal(new[] { "STAT", "Priority", "Routine", "Routine" }, sheet.Pages.Select(p => p.PriorityName));
        Assert.All(sheet.Pages, p => Assert.Equal(4, p.Of));
        Assert.Equal(new[] { 1, 2, 3, 4 }, sheet.Pages.Select(p => p.Number));
        Assert.Equal(9, sheet.Pages[2].Rows.Count);
        Assert.Equal(2, sheet.Pages[3].Rows.Count);
        // Routine rows in MHL# order; a blank priority counts as routine.
        Assert.Equal("27000001", sheet.Pages[2].Rows[0].Animal.PhlNumber);
        Assert.Equal("27000097", sheet.Pages[3].Rows[^1].Animal.PhlNumber);
        Assert.Empty(TrackingSheets.Build(Header(), [], [], [], Order).Pages);
    }

    [Fact]
    public void Captions_follow_the_pilot()
    {
        Assert.Equal("An# 4101 · G1 F", TrackingSheets.Caption(Animal(1, "1", label: "4101")));
        Assert.Equal("4101 · G1 F", TrackingSheets.Caption(Animal(1, "1", label: "4101", restricted: true)));
        Assert.Equal("M-17 · G1 F", TrackingSheets.Caption(Animal(1, "1", label: "M-17")));
        Assert.Equal("F", TrackingSheets.Caption(new PrintAnimal(1, "1", null, null, "F", false, "R")));
        Assert.Equal(string.Empty, TrackingSheets.Caption(new PrintAnimal(1, "1", " ", " ", null, false, "R")));
    }

    [Fact]
    public void Recorded_work_is_the_first_forward_move_out_of_each_area()
    {
        var t = new DateTime(2027, 1, 5, 9, 0, 0);
        var moves = new List<SheetMove>
        {
            new(1, null, "ENTRY", t, "EF"),
            new(1, "ENTRY", "NECRO", t.AddHours(1), "EF"),          // out of ENTRY: not a column
            new(1, "NECRO", "TRIMM", t.AddDays(1), "AB"),           // necropsy done by AB on 1/6
            new(1, "TRIMM", "EMBED", t.AddDays(2), "CD"),
            new(1, "EMBED", "TRIMM", t.AddDays(3), "CD"),           // back for a recut: not trimming finishing again
            new(1, "TRIMM", "EMBED", t.AddDays(4), "GH"),           // trimming already recorded on 1/7 by CD
            new(1, "EMBED", "QC-PA", t.AddDays(5), "QC"),           // embedding done, and completed
            new(2, null, "ENTRY", t, "EF"),
        };
        var done = TrackingSheets.Done(moves, Order);
        var one = done[1];
        Assert.False(one.ContainsKey("ENTRY"));
        Assert.Equal(new WorkDone("AB", new DateOnly(2027, 1, 6)), one["NECRO"]);
        Assert.Equal(new WorkDone("CD", new DateOnly(2027, 1, 7)), one["TRIMM"]);
        Assert.Equal(new WorkDone("QC", new DateOnly(2027, 1, 10)), one["EMBED"]);
        Assert.Equal(new WorkDone("QC", new DateOnly(2027, 1, 10)), one["QC-PA"]);
        Assert.Empty(done[2]);
    }

    [Fact]
    public void A_move_without_a_from_area_comes_from_where_the_line_was()
    {
        var t = new DateTime(2021, 9, 1, 8, 0, 0);
        var moves = new[]
        {
            new SheetMove(5, null, "ENTRY", t, "AA"),
            new SheetMove(5, null, "NECRO", t.AddHours(2), "AA"),
            new SheetMove(5, null, "PATHO", t.AddDays(3), "BB"),
            new SheetMove(5, null, "UNKNOWN", t.AddDays(4), "CC"),   // not a known area: nothing recorded
        };
        var done = TrackingSheets.Done(moves, Order)[5];
        Assert.Equal(new WorkDone("BB", new DateOnly(2021, 9, 4)), done["NECRO"]);
        Assert.Single(done);
    }

    [Fact]
    public void Moves_into_and_out_of_Other_count_and_so_does_any_move_into_QC()
    {
        // OTHER sorts after QC-PA in ref.WorkArea, but it is beside the line of work, not after it.
        var t = new DateTime(2027, 2, 1, 9, 0, 0);
        var moves = new[]
        {
            new SheetMove(9, "STAIN", "OTHER", t, "AA"),
            new SheetMove(9, "OTHER", "QC-PA", t.AddDays(1), "BB"),
            new SheetMove(10, "OUT", "QC-PA", t, "CC"),
            new SheetMove(10, "QC-PA", "QC-PA", t.AddDays(1), "DD"),   // a second scan in the same area changes nothing
        };
        var done = TrackingSheets.Done(moves, Order);
        Assert.Equal(new WorkDone("AA", new DateOnly(2027, 2, 1)), done[9]["STAIN"]);
        Assert.Equal(new WorkDone("BB", new DateOnly(2027, 2, 2)), done[9]["OTHER"]);
        Assert.Equal(new WorkDone("BB", new DateOnly(2027, 2, 2)), done[9]["QC-PA"]);
        Assert.Equal(new WorkDone("CC", new DateOnly(2027, 2, 1)), done[10]["QC-PA"]);
        Assert.Equal(2, done[10].Count);   // OUT and QC-PA
        Assert.True(TrackingSheets.IsSideArea("tosub"));
        Assert.False(TrackingSheets.IsSideArea("STAIN"));
    }

    [Fact]
    public void Recorded_work_reaches_the_rows()
    {
        var t = new DateTime(2027, 1, 5, 9, 0, 0);
        var sheet = TrackingSheets.Build(Header(), ["NECRO"], [Animal(1, "27000001")], [new SheetMove(1, "NECRO", "TRIMM", t, "AB")], Order);
        Assert.Equal("AB", sheet.Pages[0].Rows[0].Done["NECRO"].By);
        Assert.Equal("An# 1 · G1 F", sheet.Pages[0].Rows[0].Caption);
    }

    [Fact]
    public void Dates_text_and_turnaround()
    {
        Assert.Equal("1/5/27", TrackingSheets.ShortDate(new DateOnly(2027, 1, 5)));
        Assert.Equal("12/31/26", TrackingSheets.ShortDate(new DateOnly(2026, 12, 31)));
        Assert.Equal(string.Empty, TrackingSheets.ShortDate(null));
        Assert.Equal(new[] { "1", "5", "27" }, TrackingSheets.DateParts(new DateOnly(2027, 1, 5)));
        Assert.Equal("a b", TrackingSheets.Cut("  a \n b ", 10));
        Assert.Equal("abcd…", TrackingSheets.Cut("abcdefgh", 5));
        Assert.Equal(string.Empty, TrackingSheets.Cut(null, 5));
        Assert.Equal(30, TrackingSheets.TurnaroundDays(30, "R"));
        Assert.Equal(15, TrackingSheets.TurnaroundDays(30, "S"));
        Assert.Equal(4, TrackingSheets.TurnaroundDays(7, "S"));
        Assert.Equal(1, TrackingSheets.TurnaroundDays(1, "S"));
        Assert.Null(TrackingSheets.TurnaroundDays(null, "S"));
        Assert.Equal("Routine", TrackingSheets.PriorityName(null));
        Assert.Equal("X", TrackingSheets.PriorityName("x"));
    }
}
