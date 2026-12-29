using MhlLims.Domain.Billing;

namespace MhlLims.Domain.Tests.Billing;

/// <summary>The checks shown before a draft price list is approved, on the real CY2027 list.</summary>
public class PriceListReviewTests
{
    private static readonly DateOnly Start = TestCatalog.Cy2027Start;

    [Fact]
    public void The_CY2027_draft_can_be_approved_with_a_warning_about_three_unpriced_codes()
    {
        var (codes, list) = TestCatalog.LoadCy2027(PriceListStatus.Draft);
        var r = PriceListReview.Check(list, codes, [], []);

        Assert.True(r.CanApprove);
        Assert.Empty(r.Blocking);
        var warning = Assert.Single(r.Warnings);
        Assert.Contains("3 codes have no price", warning, StringComparison.Ordinal);
        Assert.Contains("HP002017", warning, StringComparison.Ordinal);
        Assert.Contains("HP002018", warning, StringComparison.Ordinal);
        Assert.Contains("HP003007", warning, StringComparison.Ordinal);
        Assert.Contains(r.Notes, n => n.Contains("HP005007, HP009002, HP009003", StringComparison.Ordinal));
        Assert.Contains(r.Notes, n => n.Contains("no end date", StringComparison.Ordinal));
    }

    [Fact]
    public void Pricing_the_last_codes_clears_the_warning()
    {
        var (codes, list) = TestCatalog.LoadCy2027(PriceListStatus.Draft);
        list.SetPrice("HP002017", 3.00m);
        list.SetPrice("HP002018", 2.02m);
        list.SetPrice("HP003007", 20.00m);
        Assert.Empty(PriceListReview.Check(list, codes, [], []).Warnings);
    }

    [Fact]
    public void An_approved_list_cannot_be_approved_again()
    {
        var (codes, list) = TestCatalog.LoadCy2027(PriceListStatus.Approved);
        var r = PriceListReview.Check(list, codes, [], []);
        Assert.False(r.CanApprove);
        Assert.Contains("not a draft", Assert.Single(r.Blocking), StringComparison.Ordinal);
    }

    [Fact]
    public void Overlapping_an_approved_list_blocks_approval_until_that_list_has_an_end_date()
    {
        var (codes, draft) = TestCatalog.LoadCy2027(PriceListStatus.Draft, id: 28);
        var older = new PriceList { Id = 26, Name = "CY2026", EffectiveFrom = new DateOnly(2025, 9, 1), Status = PriceListStatus.Approved };
        older.Items.Add(new PriceListItem { PriceListId = 26, ChargeCode = "HP002001", UnitPrice = 40m });

        var blocked = PriceListReview.Check(draft, codes, [older], []);
        Assert.False(blocked.CanApprove);
        Assert.Contains("CY2026", Assert.Single(blocked.Blocking), StringComparison.Ordinal);

        older.EndOn(Start);   // CY2026 ends the day CY2027 starts
        Assert.True(PriceListReview.Check(draft, codes, [older], []).CanApprove);
    }

    [Fact]
    public void Charges_since_the_start_date_at_another_price_are_shown()
    {
        var (codes, list) = TestCatalog.LoadCy2027(PriceListStatus.Draft);
        var charged = new[]
        {
            new ChargedPrice("HP002001", 41.06m, 120, Start.AddDays(90)),    // matches the list
            new ChargedPrice("HP005003", 3.15m, 300, Start.AddDays(95)),     // matches the list
            new ChargedPrice("HP002018", 2.02m, 4, Start.AddDays(10)),       // the list has no price
            new ChargedPrice("HP004001", 13.00m, 2, Start.AddDays(5)),       // an old price
            new ChargedPrice("HP005010", 16.17m, 1, Start.AddDays(3)),       // not on the list at all
        };
        var r = PriceListReview.Check(list, codes, [], charged);

        Assert.True(r.CanApprove);
        Assert.Contains(r.Warnings, w => w.StartsWith("HP002018", StringComparison.Ordinal) && w.Contains("$2.02 on 4 lines", StringComparison.Ordinal) && w.Contains("this list has no price", StringComparison.Ordinal));
        Assert.Contains(r.Warnings, w => w.StartsWith("HP004001", StringComparison.Ordinal) && w.Contains("this list has $13.55", StringComparison.Ordinal));
        Assert.Contains(r.Warnings, w => w.StartsWith("HP005010", StringComparison.Ordinal) && w.Contains("not on this list", StringComparison.Ordinal));
        Assert.Contains(r.Notes, n => n.StartsWith("2 codes were already charged", StringComparison.Ordinal));
    }

    [Fact]
    public void A_code_that_is_not_a_charge_code_blocks_approval()
    {
        var (codes, list) = TestCatalog.LoadCy2027(PriceListStatus.Draft);
        list.Items.Add(new PriceListItem { PriceListId = list.Id, ChargeCode = "XX000000", UnitPrice = 1m });
        var r = PriceListReview.Check(list, codes, [], []);
        Assert.Contains("XX000000", Assert.Single(r.Blocking), StringComparison.Ordinal);
    }
}
