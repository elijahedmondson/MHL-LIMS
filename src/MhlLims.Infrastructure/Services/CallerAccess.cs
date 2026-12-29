using MhlLims.Domain.Security;
using MhlLims.Infrastructure.Data;
using Microsoft.EntityFrameworkCore;

namespace MhlLims.Infrastructure.Services;

/// <summary>Whether this copy of the app may change the database (false for the migration database).</summary>
public sealed record LimsDatabaseMode(bool ReadOnly);

/// <summary>
/// Who is signed in, read fresh from the database (sec.AppUser, sec.UserRole). Services that change data call this
/// before every save: the roles a page was opened with can be out of date (a person removed a minute ago must not
/// keep saving from a page left open).
/// </summary>
public sealed class CallerAccess(IDbContextFactory<LimsDbContext> factory, ICurrentUser currentUser, LimsDatabaseMode mode)
{
    /// <summary>True when this copy of the app may not change anything (setting Lims:ReadOnly).</summary>
    public bool IsReadOnly => mode.ReadOnly;

    /// <summary>The signed-in account as NIH\name, or null when there is none ("unknown" and "system" are not people).</summary>
    public string? SignedInAccount()
    {
        var raw = currentUser.AccountName;
        if (string.IsNullOrWhiteSpace(raw) || raw is "unknown" or "system") return null;
        return UserRules.NormalizeAccount(raw);
    }

    /// <summary>The signed-in person if they are an active LIMS user; otherwise null.</summary>
    public async Task<LimsUser?> CurrentAsync(CancellationToken ct = default)
    {
        var account = SignedInAccount();
        if (account is null) return null;
        await using var db = await factory.CreateDbContextAsync(ct);
        var u = await db.Users.AsNoTracking().Include(x => x.Roles)
            .FirstOrDefaultAsync(x => x.AdAccount == account && x.IsActive, ct);
        return u is null
            ? null
            : new LimsUser(u.Id, u.AdAccount, u.DisplayName, u.Initials, u.IsActive,
                Roles.All.Where(r => u.Roles.Any(ur => ur.RoleCode == r)).ToList());
    }

    /// <summary>
    /// True when the signed-in person is an active user whose roles carry the permission right now. Always false in
    /// read-only mode: services ask this before saving, and nothing can be saved there.
    /// </summary>
    public async Task<bool> AllowsAsync(string policy, CancellationToken ct = default) =>
        !mode.ReadOnly && await CurrentAsync(ct) is { } user && Policies.Allows(policy, user.Roles);
}
