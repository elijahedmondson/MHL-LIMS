using MhlLims.Domain.Printing;

namespace MhlLims.Domain.Tests.Printing;

/// <summary>Code 128 and label contents. The expected module strings were recorded from the pilot's code128Svg.</summary>
public class BarcodeAndLabelTests
{
    [Fact]
    public void Every_symbol_is_eleven_modules_and_the_stop_thirteen()
    {
        for (var i = 0; i <= 106; i++)
            Assert.Equal(i == Code128.Stop ? 13 : 11, Code128.Pattern(i).Sum(c => c - '0'));
    }

    [Theory]
    [InlineData("123456", new[] { 105, 12, 34, 56, 44, 106 })]
    [InlineData("27000123", new[] { 105, 27, 0, 1, 23, 21, 106 })]
    [InlineData("270123A", new[] { 104, 18, 23, 16, 17, 18, 19, 33, 101, 106 })]
    [InlineData("270123", new[] { 105, 27, 1, 23, 100, 106 })]
    public void Symbols_match_the_pilot(string value, int[] expected) => Assert.Equal(expected, Code128.Symbols(value));

    [Fact]
    public void Modules_match_the_pilot()
    {
        Assert.Equal("2112321122321311233311211321312331112", Code128.Modules("123456"));
        Assert.Equal("2112323122122122222221223121312132122331112", Code128.Modules("27000123"));
        Assert.Equal("2112142232113121311231221232212232112211321113233111412331112", Code128.Modules("270123A"));
    }

    [Fact]
    public void Odd_digit_counts_use_set_B_and_odd_characters_become_question_marks()
    {
        Assert.False(Code128.UsesSetC("2701234"));
        Assert.Equal(Code128.StartB, Code128.Symbols("2701234")[0]);
        Assert.Equal(Code128.Symbols("A?"), Code128.Symbols("Aé"));
        Assert.Throws<ArgumentException>(() => Code128.Symbols(""));
    }

    [Fact]
    public void The_svg_has_a_bar_for_every_bar_module_group_and_quiet_zones()
    {
        var svg = Code128.Svg("27000123", 20);
        var modules = Code128.Modules("27000123");
        Assert.Equal((modules.Length + 1) / 2, svg.Split("<rect").Length - 1);
        var width = modules.Sum(c => c - '0') + 2 * Code128.QuietZone;
        Assert.Contains($"viewBox=\"0 0 {width} 20\"", svg, StringComparison.Ordinal);
        Assert.Equal(string.Empty, Code128.Svg(null));
    }

    [Fact]
    public void The_investigator_prints_as_on_the_old_label()
    {
        Assert.Equal("ABERNATHY, JANE DR.", RequestLabels.InvestigatorText("Abernathy", "Jane", "Dr."));
        Assert.Equal("ABERNATHY, JANE", RequestLabels.InvestigatorText(" Abernathy ", "Jane", null));
        Assert.Equal("ABERNATHY", RequestLabels.InvestigatorText("Abernathy", " ", ""));
        Assert.Equal("1 MHL number", RequestLabels.CountText(1));
        Assert.Equal("9 MHL numbers", RequestLabels.CountText(9));
    }

    [Fact]
    public void Jar_and_request_labels()
    {
        var a = new PrintAnimal(7, "27000123", "349-007", "G1", "F", false, "R");
        var jar = RequestLabels.ForAnimal(a, "270123", "ZAP2240", "ABERNATHY, JANE DR.", "10%NBF", "DISC");
        Assert.Equal(new JarLabel("27000123", "270123", "27000123", "ZAP2240", "ABERNATHY, JANE DR.", "349-007", false, "G1", "10%NBF", "DISC", 7), jar);
        Assert.False(jar.IsRequestLabel);

        var bare = RequestLabels.ForAnimal(a with { Label = " ", GroupCode = null, Restricted = true }, "270123", null, "ABERNATHY", " ", null);
        Assert.Null(bare.AnimalNumber);
        Assert.Null(bare.Group);
        Assert.Null(bare.Study);
        Assert.Null(bare.Fixative);
        Assert.True(bare.Restricted);

        var request = RequestLabels.ForRequest("270123", "ZAP2240", "ABERNATHY, JANE DR.", "10%NBF", "RTRN", 9);
        Assert.True(request.IsRequestLabel);
        Assert.Equal("270123", request.Barcode);
        Assert.Equal(9, request.Count);

        var set = new RequestLabelSet(1, "270123", request, [jar, jar with { SubjectId = 8, PhlNumber = "27000124", Barcode = "27000124" }], 0);
        Assert.Equal(2, set.Chosen(new HashSet<int>()).Count);
        Assert.Equal("27000124", Assert.Single(set.Chosen(new HashSet<int> { 7 })).PhlNumber);
    }
}
