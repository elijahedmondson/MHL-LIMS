using System.Data;
using MhlLims.Domain.Core;
using MhlLims.Domain.Security;
using MhlLims.Infrastructure.Data;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Caching.Memory;

namespace MhlLims.Infrastructure.Services;

/// <summary>A registered user as the sign-in step sees them.</summary>
public sealed record LimsUser(int UserId, string Account, string DisplayName, string Initials, bool IsActive, IReadOnlyList<string> Roles);

/// <summary>One row of the Users page.</summary>
public sealed record UserRow(int UserId, string Account, string DisplayName, string Initials, string? Email, bool IsPathologist,
    bool IsActive, bool IsLegacy, DateTime CreatedAt, IReadOnlyList<string> Roles);

public sealed record RoleRow(string Code, string Name, string? Description);

/// <summary>The outcome of a save on the Users page: the user's id, or what to fix.</summary>
public sealed record UserSaveResult(int? UserId, IReadOnlyList<string> Problems)
{
    public bool Ok => Problems.Count == 0;
    public static UserSaveResult Fail(params string[] problems) => new(null, problems);
}

/// <summary>
/// Finds the LIMS user for a signed-in account (sec.AppUser and sec.UserRole). Results are kept for a minute so the
/// sign-in step does not query the database on every request; the Users page forgets an account when it changes it.
/// </summary>
public sealed class UserDirectory(IDbContextFactory<LimsDbContext> factory, IMemoryCache cache)
{
    private static readonly TimeSpan CacheFor = TimeSpan.FromMinutes(1);

    private static string Key(string account) => "mhl-lims-user:" + account.ToUpperInvariant();

    public async Task<LimsUser?> FindAsync(string? account, CancellationToken ct = default)
    {
        var normalized = UserRules.NormalizeAccount(account);
        if (normalized is null) return null;
        if (cache.TryGetValue(Key(normalized), out LimsUser? cached)) return cached;

        await using var db = await factory.CreateDbContextAsync(ct);
        var u = await db.Users.AsNoTracking().Include(x => x.Roles)
            .FirstOrDefaultAsync(x => x.AdAccount == normalized, ct);
        var user = u is null
            ? null
            : new LimsUser(u.Id, u.AdAccount, u.DisplayName, u.Initials, u.IsActive,
                Roles.All.Where(r => u.Roles.Any(ur => ur.RoleCode == r)).ToList());
        cache.Set(Key(normalized), user, CacheFor);
        return user;
    }

    public void Forget(string? account)
    {
        var normalized = UserRules.NormalizeAccount(account);
        if (normalized is not null) cache.Remove(Key(normalized));
    }
}

/// <summary>
/// The Users page: register people, change their details and roles. Rules are in <see cref="UserRules"/>. Every change
/// keeps at least one active administrator. Migrated placeholder users (LEGACY\...) are shown but cannot be edited.
/// </summary>
public sealed class UserAdminService(IDbContextFactory<LimsDbContext> factory, ICurrentUser currentUser, UserDirectory directory, CallerAccess caller)
{
    public async Task<IReadOnlyList<UserRow>> ListAsync(bool includeLegacy, CancellationToken ct = default)
    {
        await using var db = await factory.CreateDbContextAsync(ct);
        var query = db.Users.AsNoTracking().Include(u => u.Roles).AsQueryable();
        if (!includeLegacy) query = query.Where(u => !u.AdAccount.StartsWith("LEGACY\\"));
        var users = await query.ToListAsync(ct);
        return users
            .OrderByDescending(u => u.IsActive).ThenBy(u => u.DisplayName, StringComparer.CurrentCultureIgnoreCase)
            .Select(u => new UserRow(u.Id, u.AdAccount, u.DisplayName, u.Initials, u.Email, u.IsPathologist, u.IsActive, u.IsLegacy,
                u.CreatedAt, Roles.All.Where(r => u.Roles.Any(ur => ur.RoleCode == r)).ToList()))
            .ToList();
    }

    public async Task<IReadOnlyList<RoleRow>> RolesAsync(CancellationToken ct = default)
    {
        await using var db = await factory.CreateDbContextAsync(ct);
        var rows = await db.Roles.AsNoTracking().ToListAsync(ct);
        // The order of Roles.All, then anything the database has that the code does not know (shown, never offered).
        return rows
            .OrderBy(r => Roles.IsKnown(r.Code) ? Roles.All.ToList().IndexOf(r.Code) : int.MaxValue).ThenBy(r => r.Code, StringComparer.Ordinal)
            .Select(r => new RoleRow(r.Code, r.Name, r.Description))
            .ToList();
    }

    public async Task<bool> HasActiveAdminAsync(CancellationToken ct = default)
    {
        await using var db = await factory.CreateDbContextAsync(ct);
        return await db.Users.AnyAsync(u => u.IsActive && u.Roles.Any(r => r.RoleCode == Roles.Admin), ct);
    }

    /// <summary>
    /// Adds a user (<paramref name="userId"/> null) or changes one, with their roles. Only an active administrator may:
    /// checked against the database on every save, not against the roles the page was opened with.
    /// </summary>
    public async Task<UserSaveResult> SaveAsync(int? userId, UserInput input, CancellationToken ct = default)
    {
        if (!await CallerIsAdminAsync(ct)) return UserSaveResult.Fail("Only an active LIMS administrator can change users.");
        return await SaveCoreAsync(userId, input, ct);
    }

    /// <summary>True when the signed-in person is an active user holding SYSTEM_ADMIN right now.</summary>
    public Task<bool> CallerIsAdminAsync(CancellationToken ct = default) => caller.AllowsAsync(Policies.ManageUsers, ct);

    /// <summary>
    /// When the database has no active administrator, the signed-in person may make themselves the first one.
    /// <paramref name="setupAllowed"/> comes from the web app: Development environment and not read-only. The account
    /// must be the one they signed in with. A person who already has a (perhaps inactive) record keeps their roles.
    /// </summary>
    public async Task<UserSaveResult> CreateFirstAdminAsync(UserInput input, bool setupAllowed, CancellationToken ct = default)
    {
        if (!setupAllowed) return UserSaveResult.Fail("Only a development copy of the app can create the first administrator this way.");
        var signedIn = caller.SignedInAccount();
        var requested = UserRules.NormalizeAccount(input.Account);
        if (signedIn is null || requested is null || !string.Equals(signedIn, requested, StringComparison.OrdinalIgnoreCase))
            return UserSaveResult.Fail("The first administrator must be the person signed in.");
        if (await HasActiveAdminAsync(ct))
            return UserSaveResult.Fail("This database already has an administrator. Ask them to add you on the Users page.");

        await using var db = await factory.CreateDbContextAsync(ct);
        var existing = await db.Users.AsNoTracking().Include(u => u.Roles).FirstOrDefaultAsync(u => u.AdAccount == requested, ct);
        var roles = input.Roles.Concat(existing?.Roles.Select(r => r.RoleCode) ?? []).Append(Roles.Admin)
            .Where(Roles.IsKnown).Distinct(StringComparer.Ordinal).ToList();
        return await SaveCoreAsync(existing?.Id, input with { IsActive = true, Roles = roles }, ct);
    }

    private async Task<UserSaveResult> SaveCoreAsync(int? userId, UserInput input, CancellationToken ct)
    {
        var (user, problems) = UserRules.Check(input);
        if (user is null) return new UserSaveResult(null, problems);

        await using var db = await factory.CreateDbContextAsync(ct);
        // Serializable: the last-administrator count and the save happen as one, so two administrators removing each
        // other at the same moment cannot leave nobody.
        await using var tx = await db.Database.BeginTransactionAsync(IsolationLevel.Serializable, ct);

        AppUser? entity = null;
        if (userId is int id)
        {
            entity = await db.Users.Include(u => u.Roles).FirstOrDefaultAsync(u => u.Id == id, ct);
            if (entity is null) return UserSaveResult.Fail("That user no longer exists. Reload the page.");
            if (entity.IsLegacy) return UserSaveResult.Fail("Migrated placeholder users (LEGACY\\...) cannot be changed.");
        }

        var clash = await ClashAsync(db, userId, user, ct);
        if (clash is not null) return UserSaveResult.Fail(clash);

        // At least one active administrator must remain.
        var otherAdmins = await db.Users.CountAsync(u => u.Id != (userId ?? 0) && u.IsActive && u.Roles.Any(r => r.RoleCode == Roles.Admin), ct);
        var thisIsAdmin = user.IsActive && user.Roles.Contains(Roles.Admin);
        if (UserRules.LastAdminProblem(otherAdmins + (thisIsAdmin ? 1 : 0)) is { } lastAdmin)
            return UserSaveResult.Fail(lastAdmin);

        var previousAccount = entity?.AdAccount;
        var previousRoles = entity?.Roles.Select(r => r.RoleCode).Order(StringComparer.Ordinal).ToList();
        if (entity is null)
        {
            entity = new AppUser();
            db.Users.Add(entity);
        }
        Apply(entity, user);
        SetRoles(entity, user.Roles, currentUser.AccountName);
        AuditLog.Add(db, currentUser.AccountName, "sec.AppUser", user.Account, previousAccount is null ? "USER_ADDED" : "USER_CHANGED",
            new { user.Account, PreviousAccount = previousAccount, user.DisplayName, user.Initials, user.IsActive, user.IsPathologist, Roles = user.Roles, PreviousRoles = previousRoles });

        try
        {
            await db.SaveChangesAsync(ct);
            await tx.CommitAsync(ct);
        }
        catch (DbUpdateException ex)
        {
            return UserSaveResult.Fail("The database refused the change: " + (ex.InnerException?.Message ?? ex.Message));
        }
        directory.Forget(previousAccount);
        directory.Forget(entity.AdAccount);
        return new UserSaveResult(entity.Id, []);
    }

    private static async Task<string?> ClashAsync(LimsDbContext db, int? userId, CheckedUser user, CancellationToken ct)
    {
        var self = userId ?? 0;
        if (await db.Users.AnyAsync(u => u.Id != self && u.AdAccount == user.Account, ct))
            return $"{user.Account} is already registered. Edit that user instead.";
        if (user.IsActive && await db.Users.AnyAsync(u => u.Id != self && u.IsActive && u.Initials == user.Initials, ct))
            return $"Another active user already has the initials {user.Initials}. Initials must be unique on worksheets and tracking.";
        return null;
    }

    private static void Apply(AppUser entity, CheckedUser user)
    {
        entity.AdAccount = user.Account;
        entity.DisplayName = user.DisplayName;
        entity.Initials = user.Initials;
        entity.Email = user.Email;
        entity.IsPathologist = user.IsPathologist;
        entity.IsActive = user.IsActive;
    }

    private static void SetRoles(AppUser entity, IReadOnlyList<string> roles, string grantedBy)
    {
        // Roles the code does not know (added in the database by hand) are kept: the page never shows them.
        entity.Roles.RemoveAll(r => Roles.IsKnown(r.RoleCode) && !roles.Contains(r.RoleCode, StringComparer.Ordinal));
        var now = DateTime.UtcNow;
        var by = string.IsNullOrWhiteSpace(grantedBy) ? null : grantedBy.Length > 100 ? grantedBy[..100] : grantedBy;
        foreach (var role in roles.Where(r => !entity.Roles.Any(x => x.RoleCode == r)))
            entity.Roles.Add(new UserRole { RoleCode = role, GrantedAt = now, GrantedBy = by });
    }
}
