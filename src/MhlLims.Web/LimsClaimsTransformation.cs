using System.Globalization;
using System.Security.Claims;
using MhlLims.Domain.Security;
using MhlLims.Infrastructure.Services;
using Microsoft.AspNetCore.Authentication;

namespace MhlLims.Web;

/// <summary>
/// After Windows sign-in, adds the person's LIMS roles (sec.UserRole) as role claims, so pages can ask for a
/// permission (<see cref="Policies"/>). A signed-in account that is not an active LIMS user gets no roles and sees
/// the "not registered" page. In read-only mode everyone signed in may look, and nobody can change anything.
/// </summary>
public sealed class LimsClaimsTransformation(UserDirectory directory, LimsSite site) : IClaimsTransformation
{
    public const string Issuer = "MHL-LIMS";
    public const string UserIdClaim = "mhl-lims/user-id";
    public const string InitialsClaim = "mhl-lims/initials";
    public const string DisplayNameClaim = "mhl-lims/display-name";
    public const string RegisteredClaim = "mhl-lims/registered";

    public async Task<ClaimsPrincipal> TransformAsync(ClaimsPrincipal principal)
    {
        if (principal.Identity?.IsAuthenticated != true) return principal;
        // ASP.NET Core may call this more than once for the same request.
        if (principal.HasClaim(c => c.Type == RegisteredClaim && c.Issuer == Issuer)) return principal;

        var identity = new ClaimsIdentity("MHL-LIMS", ClaimTypes.Name, ClaimTypes.Role);
        void Add(string type, string value) => identity.AddClaim(new Claim(type, value, ClaimValueTypes.String, Issuer));

        if (site.ReadOnly)
        {
            Add(RegisteredClaim, "read-only");
            Add(ClaimTypes.Role, Roles.ReadOnly);
        }
        else
        {
            var user = await directory.FindAsync(principal.Identity.Name);
            if (user is { IsActive: true })
            {
                Add(RegisteredClaim, "true");
                Add(UserIdClaim, user.UserId.ToString(CultureInfo.InvariantCulture));
                Add(InitialsClaim, user.Initials);
                Add(DisplayNameClaim, user.DisplayName);
                foreach (var role in user.Roles) Add(ClaimTypes.Role, role);
            }
            else
            {
                Add(RegisteredClaim, "false");
            }
        }

        var result = new ClaimsPrincipal(principal.Identities);
        result.AddIdentity(identity);
        return result;
    }
}
