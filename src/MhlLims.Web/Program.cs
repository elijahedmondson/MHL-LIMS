using System.Text;
using MhlLims.Domain.Security;
using MhlLims.Infrastructure;
using MhlLims.Infrastructure.Data;
using MhlLims.Web;
using MhlLims.Web.Components;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Negotiate;

var builder = WebApplication.CreateBuilder(args);

builder.Services.AddRazorComponents().AddInteractiveServerComponents();

// NIH single sign-on via Windows authentication (IIS, or Kestrel with Negotiate). Every page requires a signed-in user.
builder.Services.AddAuthentication(NegotiateDefaults.AuthenticationScheme).AddNegotiate();
builder.Services.AddAuthorization(options =>
{
    options.FallbackPolicy = options.DefaultPolicy;
    // One ASP.NET Core policy per entry in the LIMS permission table (MhlLims.Domain.Security.Policies).
    foreach (var policy in Policies.All)
        options.AddPolicy(policy.Name, p => p.RequireAuthenticatedUser().RequireRole(policy.Roles));
});
// LIMS roles from sec.UserRole become role claims after Windows sign-in.
builder.Services.AddScoped<IClaimsTransformation, LimsClaimsTransformation>();
builder.Services.AddCascadingAuthenticationState();
builder.Services.AddHttpContextAccessor();
builder.Services.AddScoped<ICurrentUser, SignedInUser>();

var connectionString = builder.Configuration.GetConnectionString("Lims");
if (string.IsNullOrWhiteSpace(connectionString))
    throw new InvalidOperationException("Connection string 'Lims' is not configured (use user secrets or an environment variable).");

// Lims:ReadOnly = true when the app is pointed at a database it must only read (the migration database MhlLims_Dev);
// tools\dev\Invoke-LimsBuild.ps1 -SetAppConnection sets it. Every write is then refused, and each page says so.
var site = LimsSite.From(connectionString, builder.Configuration.GetValue<bool>("Lims:ReadOnly"));
builder.Services.AddSingleton(site);
// ConnectionStrings:Nas: FASDATA, where NAS's feed (nas_information) is read; read-only. Optional.
builder.Services.AddLimsInfrastructure(connectionString, site.ReadOnly, builder.Configuration.GetConnectionString("Nas"),
    builder.Configuration.GetConnectionString("Phl"), builder.Configuration.GetConnectionString("Zaphod"),
    builder.Configuration.GetValue("Zaphod:OwnsStudies", true));
// Brings NAS requests up to date every Nas:SyncEveryMinutes (0 = off, the default; set it on the server).
builder.Services.AddHostedService<NasSyncScheduler>();
builder.Services.AddHostedService<ZaphodSyncScheduler>();

var app = builder.Build();

if (!app.Environment.IsDevelopment())
{
    app.UseExceptionHandler("/Error", createScopeForErrors: true);
    app.UseHsts();
}

app.UseHttpsRedirection();
app.UseAuthentication();
app.UseAuthorization();
app.UseAntiforgery();
app.MapStaticAssets();
app.MapRazorComponents<App>().AddInteractiveServerRenderMode();
// A released billing batch's Rpt080 file, exactly as it was sent (the Billing page links here). Billing only.
app.MapGet("/billing/batches/{id:int}/file", async (int id, MhlLims.Infrastructure.Services.BillingService billing, CancellationToken ct) =>
        await billing.FileAsync(id, ct) is { } file
            ? Results.File(new UTF8Encoding(encoderShouldEmitUTF8Identifier: false).GetBytes(file.Text), "text/plain; charset=utf-8", file.Name)
            : Results.NotFound())
    .RequireAuthorization(Policies.ReviewCharges);

app.Run();
