using System.Text.RegularExpressions;

namespace MhlLims.Domain.Security;

/// <summary>The LIMS roles (sec.Role, seeded by db/100_seed_reference_data.sql; open question 12).</summary>
public static class Roles
{
    public const string LabStaff = "LAB_STAFF";
    public const string IhcStaff = "IHC_STAFF";
    public const string Billing = "BILLING_ADMIN";
    public const string Pathologist = "PATHOLOGIST";
    public const string LabManager = "LAB_MANAGER";
    public const string Admin = "SYSTEM_ADMIN";
    public const string ReadOnly = "READ_ONLY";
    public const string HumanTissue = "HUMAN_TISSUE";

    public static IReadOnlyList<string> All { get; } =
        [LabStaff, IhcStaff, Billing, Pathologist, LabManager, Admin, ReadOnly, HumanTissue];

    public static bool IsKnown(string? role) => role is not null && All.Contains(role, StringComparer.Ordinal);
}

/// <summary>A named permission and the roles that carry it. Pages and services ask for a policy, never for a role.</summary>
public sealed record Policy(string Name, string Description, IReadOnlyList<string> Roles);

/// <summary>
/// The permission table. One place to read who may do what; the web app registers each entry as an ASP.NET Core
/// authorization policy. Add an entry when a module needs a new permission, with a test.
/// </summary>
public static class Policies
{
    /// <summary>Search and look at records. Every role has it, HUMAN_TISSUE included only with another role.</summary>
    public const string View = "lims.view";

    /// <summary>Register people, give and take away roles.</summary>
    public const string ManageUsers = "lims.users";

    /// <summary>Approve a draft price list (it is then frozen).</summary>
    public const string ApprovePriceLists = "lims.price-lists.approve";

    /// <summary>See restricted human donor, PDX and organoid records.</summary>
    public const string SeeHumanTissue = "lims.human-tissue";

    /// <summary>Change the code lists: names, order, turnaround, active or not; add species, fixatives and the like.</summary>
    public const string ManageReferenceData = "lims.reference-data";

    /// <summary>Bring the NAS requests up to date from NAS now (it also runs on a schedule on the server).</summary>
    public const string SyncNas = "lims.nas.sync";

    /// <summary>Bring studies, groups and registry investigators up to date from Zaphod now (it can also run on a schedule).</summary>
    public const string SyncZaphod = "lims.zaphod.sync";

    /// <summary>Make and change necropsy and trim protocols (a change needs approving again).</summary>
    public const string ManageProtocols = "lims.protocols.manage";

    /// <summary>Approve necropsy and trim protocols.</summary>
    public const string ApproveProtocols = "lims.protocols.approve";

    /// <summary>Change studies and their groups and protocols (once the LIMS, not Zaphod, owns studies).</summary>
    public const string ManageStudies = "lims.studies.manage";

    /// <summary>Make new requests (New request page) and add investigators while doing so.</summary>
    public const string CreateRequests = "lims.requests.create";

    /// <summary>Move MHL numbers through the work areas (scanning or on the request page) and complete requests.</summary>
    public const string MoveSamples = "lims.samples.move";

    /// <summary>Add charges by hand, correct or void pending ones.</summary>
    public const string EnterCharges = "lims.charges.enter";

    /// <summary>Billing QC: approve and return charges, void approved ones, adjust billed ones, record reviews; release billing batches.</summary>
    public const string ReviewCharges = "lims.charges.review";

    public static IReadOnlyList<Policy> All { get; } =
    [
        new(View, "Search and view records",
            [Roles.LabStaff, Roles.IhcStaff, Roles.Billing, Roles.Pathologist, Roles.LabManager, Roles.Admin, Roles.ReadOnly]),
        new(ManageUsers, "Register users and change their roles", [Roles.Admin]),
        new(ApprovePriceLists, "Approve price lists", [Roles.Billing]),
        new(SeeHumanTissue, "See restricted human material", [Roles.HumanTissue]),
        new(ManageReferenceData, "Change the code lists (reference data)", [Roles.LabManager]),
        new(SyncNas, "Bring NAS requests up to date from NAS", [Roles.LabStaff, Roles.IhcStaff, Roles.Billing, Roles.LabManager]),
        new(SyncZaphod, "Bring studies up to date from Zaphod", [Roles.LabStaff, Roles.IhcStaff, Roles.Pathologist, Roles.LabManager]),
        new(ManageProtocols, "Make and change necropsy and trim protocols", [Roles.LabStaff, Roles.Pathologist, Roles.LabManager]),
        new(ApproveProtocols, "Approve necropsy and trim protocols", [Roles.Pathologist, Roles.LabManager]),
        new(ManageStudies, "Change studies, their groups and protocols", [Roles.LabStaff, Roles.IhcStaff, Roles.Pathologist, Roles.LabManager]),
        new(CreateRequests, "Make new requests", [Roles.LabStaff, Roles.IhcStaff, Roles.LabManager]),
        new(MoveSamples, "Move MHL numbers through the work areas and complete requests", [Roles.LabStaff, Roles.IhcStaff, Roles.Pathologist, Roles.LabManager]),
        new(EnterCharges, "Add charges by hand and correct or void pending ones", [Roles.LabStaff, Roles.IhcStaff, Roles.Pathologist, Roles.LabManager, Roles.Billing]),
        new(ReviewCharges, "Billing QC: approve, return, adjust; billing batches", [Roles.Billing]),
    ];

    public static Policy Get(string name) =>
        All.FirstOrDefault(p => p.Name == name) ?? throw new ArgumentException($"Unknown policy '{name}'.", nameof(name));

    public static bool Allows(string policy, IEnumerable<string> roles) =>
        Get(policy).Roles.Intersect(roles, StringComparer.Ordinal).Any();
}

/// <summary>A person's details as typed on the Users page, before they are checked.</summary>
public sealed record UserInput(string? Account, string? DisplayName, string? Initials, string? Email, bool IsPathologist, bool IsActive, IReadOnlyCollection<string> Roles);

/// <summary>The same details once checked and tidied.</summary>
public sealed record CheckedUser(string Account, string DisplayName, string Initials, string? Email, bool IsPathologist, bool IsActive, IReadOnlyList<string> Roles);

/// <summary>Rules for registering people (ADR 0006: an administrator registers each user; nobody is created by signing in).</summary>
public static partial class UserRules
{
    public const string NihDomain = "NIH";

    /// <summary>
    /// The account as Windows sign-in reports it: NIH\jdoe. Accepts "jdoe", "NIH\jdoe", "nih\JDoe" and
    /// "jdoe@nih.gov"; returns null when it cannot be read as an NIH account.
    /// </summary>
    public static string? NormalizeAccount(string? account)
    {
        var a = (account ?? string.Empty).Trim();
        if (a.Length == 0) return null;
        string name;
        var slash = a.IndexOf('\\', StringComparison.Ordinal);
        var at = a.IndexOf('@', StringComparison.Ordinal);
        if (slash >= 0)
        {
            if (!a[..slash].Equals(NihDomain, StringComparison.OrdinalIgnoreCase)) return null;
            name = a[(slash + 1)..];
        }
        else if (at >= 0)
        {
            if (!a[(at + 1)..].Equals("nih.gov", StringComparison.OrdinalIgnoreCase)) return null;
            name = a[..at];
        }
        else name = a;
        if (!AccountName().IsMatch(name)) return null;
        return $"{NihDomain}\\{name.ToLowerInvariant()}";
    }

    /// <summary>Checks a user's details. Problems are worded for the person filling in the form.</summary>
    public static (CheckedUser? User, IReadOnlyList<string> Problems) Check(UserInput input)
    {
        var problems = new List<string>();
        var account = NormalizeAccount(input.Account);
        if (account is null) problems.Add("Enter the person's NIH account, for example NIH\\jdoe or jdoe.");

        var name = (input.DisplayName ?? string.Empty).Trim();
        if (name.Length == 0) problems.Add("Enter the person's name.");
        else if (name.Length > 200) problems.Add("The name can be at most 200 characters.");

        var initials = (input.Initials ?? string.Empty).Trim().ToUpperInvariant();
        if (!InitialsPattern().IsMatch(initials)) problems.Add("Initials are 2 to 4 letters (they appear on worksheets and tracking).");

        var email = string.IsNullOrWhiteSpace(input.Email) ? null : input.Email.Trim();
        if (email is not null && (email.Length > 256 || !email.Contains('@', StringComparison.Ordinal) || email.Contains(' ', StringComparison.Ordinal)))
            problems.Add("The email address does not look right.");

        var roles = input.Roles.Where(r => !string.IsNullOrWhiteSpace(r)).Select(r => r.Trim()).Distinct(StringComparer.Ordinal).ToList();
        foreach (var unknown in roles.Where(r => !Roles.IsKnown(r))) problems.Add($"Unknown role {unknown}.");
        if (input.IsActive && !roles.Any(r => Policies.Allows(Policies.View, [r])))
            problems.Add("Give an active user at least one role besides human tissue access (Read only is enough to look).");

        if (problems.Count > 0) return (null, problems);
        var ordered = Roles.All.Where(r => roles.Contains(r, StringComparer.Ordinal)).ToList();
        return (new CheckedUser(account!, name, initials, email, input.IsPathologist, input.IsActive, ordered), problems);
    }

    /// <summary>
    /// A change must leave at least one active administrator, or nobody could manage users again.
    /// <paramref name="activeAdminsAfter"/> = how many active users would hold SYSTEM_ADMIN after the change.
    /// </summary>
    public static string? LastAdminProblem(int activeAdminsAfter) =>
        activeAdminsAfter > 0 ? null : "This would leave no active administrator. Make someone else an administrator first.";

    [GeneratedRegex(@"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")]
    private static partial Regex AccountName();

    [GeneratedRegex(@"^[A-Z]{2,4}$")]
    private static partial Regex InitialsPattern();
}
