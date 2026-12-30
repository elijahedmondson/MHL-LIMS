using MhlLims.Domain.Billing;
using MhlLims.Domain.Security;

namespace MhlLims.Domain.Tests.Billing;

/// <summary>Charges entered by hand and billing QC (the pilot's addCharge, adjustCharge and review).</summary>
public class ChargeEntryRulesTests
{
    [Fact]
    public void Pathologist_labor_needs_a_note_and_other_codes_do_not_here()
    {
        Assert.NotNull(ChargeEntryRules.NoteProblem("PA001004", null));
        Assert.NotNull(ChargeEntryRules.NoteProblem("pa001004", "  "));
        Assert.Null(ChargeEntryRules.NoteProblem("PA001004", "Consult on the lung lesions"));
        Assert.Null(ChargeEntryRules.NoteProblem("HP003003", null));   // "(DEFINE)" codes are checked by ChargeCalculator
    }

    [Fact]
    public void A_charge_is_dated_between_the_received_date_and_today()
    {
        var received = new DateOnly(2027, 1, 5);
        var today = new DateOnly(2027, 2, 1);
        Assert.Null(ChargeEntryRules.DateProblem(received, received, today));
        Assert.Null(ChargeEntryRules.DateProblem(today, received, today));
        Assert.Contains("future", ChargeEntryRules.DateProblem(today.AddDays(1), received, today), StringComparison.Ordinal);
        Assert.Contains("2027-01-05", ChargeEntryRules.DateProblem(received.AddDays(-1), received, today), StringComparison.Ordinal);
    }

    [Fact]
    public void A_code_typed_by_hand_after_the_samples_charged_it_gets_a_warning()
    {
        ChargeSeen[] existing =
        [
            new(7, "HP003003", 3, true, false), new(8, "HP003003", 2, true, false), new(9, "HP003003", 3, true, true),
            new(null, "HP005003", 9, false, false),
        ];
        var whole = ChargeEntryRules.AutoChargedWarning("HP003003", null, "270123", existing);
        Assert.Contains("2 lines, 5 units", whole, StringComparison.Ordinal);    // the voided one is left out
        Assert.Contains("1 line, 3 units", ChargeEntryRules.AutoChargedWarning("hp003003", 7, "270123", existing), StringComparison.Ordinal);
        Assert.Null(ChargeEntryRules.AutoChargedWarning("HP003003", 9, "270123", existing));   // its only one is void
        Assert.Null(ChargeEntryRules.AutoChargedWarning("HP005003", null, "270123", existing)); // charged by hand, not by a move
    }

    [Fact]
    public void Adjustments_change_units_with_a_reason_and_never_reverse_more_than_was_charged()
    {
        Assert.Null(ChargeEntryRules.AdjustmentProblem(3, 0, -1, "One block was not made"));
        Assert.Null(ChargeEntryRules.AdjustmentProblem(3, -1, -2, "The rest"));
        Assert.NotNull(ChargeEntryRules.AdjustmentProblem(3, -1, -2.5m, "Too much"));
        Assert.NotNull(ChargeEntryRules.AdjustmentProblem(3, 0, 0, "Nothing"));
        Assert.NotNull(ChargeEntryRules.AdjustmentProblem(3, 0, 0.125m, "Three decimals"));
        Assert.NotNull(ChargeEntryRules.AdjustmentProblem(3, 0, 1, " "));
        Assert.Null(ChargeEntryRules.AdjustmentProblem(3, 0, 2, "Two more slides were cut"));
    }

    [Fact]
    public void Notes_are_trimmed_and_cut()
    {
        Assert.Null(ChargeEntryRules.Clean("  ", 10));
        Assert.Equal("abc", ChargeEntryRules.Clean(" abc ", 10));
        Assert.Equal("abcde", ChargeEntryRules.Clean("abcdefgh", 5));
        Assert.Equal("from PHL.exe", ChargeEntryRules.SourceLabel(ChargeSourceType.Migrated));
        Assert.Equal("as the samples moved on", ChargeEntryRules.SourceLabel(ChargeSourceType.Event));
    }

    [Fact]
    public void Staff_enter_charges_and_billing_does_the_QC()
    {
        Assert.True(Policies.Allows(Policies.EnterCharges, [Roles.LabStaff]));
        Assert.True(Policies.Allows(Policies.EnterCharges, [Roles.Pathologist]));
        Assert.True(Policies.Allows(Policies.EnterCharges, [Roles.Billing]));
        Assert.False(Policies.Allows(Policies.EnterCharges, [Roles.ReadOnly, Roles.Admin, Roles.HumanTissue]));
        Assert.Equal(new[] { Roles.Billing }, Policies.Get(Policies.ReviewCharges).Roles);
    }
}
