using MhlLims.Infrastructure.Services;

namespace MhlLims.Web;

/// <summary>
/// Brings studies up to date from Zaphod every Zaphod:SyncEveryMinutes minutes (0 = off, the default, so a developer's
/// copy never syncs on its own). Off in read-only mode, and once Zaphod no longer owns studies (Zaphod:OwnsStudies false).
/// Each run is recorded in the audit log as SYSTEM\zaphod-sync.
/// </summary>
public sealed class ZaphodSyncScheduler(IServiceScopeFactory scopes, IConfiguration configuration, LimsSite site, ILogger<ZaphodSyncScheduler> log)
    : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        var minutes = configuration.GetValue<int>("Zaphod:SyncEveryMinutes");
        if (minutes <= 0 || site.ReadOnly || !configuration.GetValue("Zaphod:OwnsStudies", true)) return;
        log.LogInformation("Zaphod sync every {Minutes} minutes.", minutes);
        using var timer = new PeriodicTimer(TimeSpan.FromMinutes(minutes));
        do
        {
            try
            {
                using var scope = scopes.CreateScope();
                var zaphod = scope.ServiceProvider.GetRequiredService<ZaphodService>();
                var result = await zaphod.RunScheduledAsync(stoppingToken);
                if (result.Ok)
                    log.LogInformation("Zaphod sync: {Studies} studies added, {Changed} changed, {Groups} groups added, {Investigators} investigators added.",
                        result.StudiesAdded, result.StudiesChanged, result.GroupsAdded, result.InvestigatorsAdded);
                else
                    log.LogWarning("Zaphod sync did not run: {Problems}", string.Join(" ", result.Problems));
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                log.LogError(ex, "Zaphod sync failed.");
            }
        }
        while (await timer.WaitForNextTickAsync(stoppingToken));
    }
}
