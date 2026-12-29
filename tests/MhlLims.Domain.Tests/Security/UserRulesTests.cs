using MhlLims.Domain.Security;

namespace MhlLims.Domain.Tests.Security;

public class UserRulesTests
{
    [Theory]
    [InlineData("jdoe", "NIH\\jdoe")]
    [InlineData("NIH\\JDoe", "NIH\\jdoe")]
    [InlineData("nih\\jdoe", "NIH\\jdoe")]
    [InlineData(" jdoe@nih.gov ", "NIH\\jdoe")]
    [InlineData("first.last2", "NIH\\first.last2")]
    public void Accounts_are_read_as_NIH_accounts(string typed, string expected) =>
        Assert.Equal(expected, UserRules.NormalizeAccount(typed));

    [Theory]
    [InlineData("")]
    [InlineData("   ")]
    [InlineData("OTHER\\jdoe")]
    [InlineData("jdoe@gmail.com")]
    [InlineData("LEGACY\\MIG")]
    [InlineData("j doe")]
    [InlineData("NIH\\")]
    public void Other_text_is_not_an_account(string typed) => Assert.Null(UserRules.NormalizeAccount(typed));

    [Fact]
    public void A_complete_user_is_tidied()
    {
        var (user, problems) = UserRules.Check(new UserInput("JDoe", "  Jane Doe ", "jd", " jane.doe@nih.gov", true, true, [Roles.Pathologist, Roles.LabStaff, Roles.LabStaff]));
        Assert.Empty(problems);
        Assert.NotNull(user);
        Assert.Equal("NIH\\jdoe", user.Account);
        Assert.Equal("Jane Doe", user.DisplayName);
        Assert.Equal("JD", user.Initials);
        Assert.Equal("jane.doe@nih.gov", user.Email);
        Assert.Equal(new[] { Roles.LabStaff, Roles.Pathologist }, user.Roles);   // known order, no duplicates
    }

    [Theory]
    [InlineData("J")]
    [InlineData("JDOEX")]
    [InlineData("J1")]
    [InlineData("")]
    public void Initials_are_two_to_four_letters(string initials)
    {
        var (user, problems) = UserRules.Check(new UserInput("jdoe", "Jane Doe", initials, null, false, true, [Roles.ReadOnly]));
        Assert.Null(user);
        Assert.Contains(problems, p => p.StartsWith("Initials", StringComparison.Ordinal));
    }

    [Fact]
    public void An_active_user_needs_a_role_that_can_look()
    {
        var (_, none) = UserRules.Check(new UserInput("jdoe", "Jane Doe", "JD", null, false, true, []));
        Assert.Single(none);
        var (_, humanOnly) = UserRules.Check(new UserInput("jdoe", "Jane Doe", "JD", null, false, true, [Roles.HumanTissue]));
        Assert.Single(humanOnly);
        var (inactive, inactiveProblems) = UserRules.Check(new UserInput("jdoe", "Jane Doe", "JD", null, false, false, []));
        Assert.Empty(inactiveProblems);
        Assert.NotNull(inactive);
    }

    [Fact]
    public void Unknown_roles_and_bad_details_are_all_reported()
    {
        var (user, problems) = UserRules.Check(new UserInput("gmail\\x", "", "1", "not-an-email", false, true, ["SUPERUSER", Roles.ReadOnly]));
        Assert.Null(user);
        Assert.Equal(5, problems.Count);   // account, name, initials, email, unknown role
    }

    [Fact]
    public void The_last_administrator_cannot_be_removed()
    {
        Assert.NotNull(UserRules.LastAdminProblem(0));
        Assert.Null(UserRules.LastAdminProblem(1));
    }
}

public class PolicyTests
{
    [Fact]
    public void Every_policy_names_known_roles_only() =>
        Assert.All(Policies.All, p => Assert.All(p.Roles, r => Assert.True(Roles.IsKnown(r), $"{p.Name}: {r}")));

    [Fact]
    public void Every_role_except_human_tissue_can_look()
    {
        foreach (var role in Roles.All)
            Assert.Equal(role != Roles.HumanTissue, Policies.Allows(Policies.View, [role]));
    }

    [Fact]
    public void Only_administrators_manage_users_and_only_billing_approves_price_lists()
    {
        Assert.Equal(new[] { Roles.Admin }, Policies.Get(Policies.ManageUsers).Roles);
        Assert.Equal(new[] { Roles.Billing }, Policies.Get(Policies.ApprovePriceLists).Roles);
        Assert.False(Policies.Allows(Policies.ManageUsers, [Roles.LabManager, Roles.Billing, Roles.ReadOnly]));
    }

    [Fact]
    public void Only_the_lab_manager_changes_reference_data()
    {
        Assert.Equal(new[] { Roles.LabManager }, Policies.Get(Policies.ManageReferenceData).Roles);
        Assert.False(Policies.Allows(Policies.ManageReferenceData, [Roles.Admin, Roles.LabStaff, Roles.Billing]));
    }

    [Fact]
    public void Policy_names_are_unique() =>
        Assert.Equal(Policies.All.Count, Policies.All.Select(p => p.Name).Distinct().Count());
}
