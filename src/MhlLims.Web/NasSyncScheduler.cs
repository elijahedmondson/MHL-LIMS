using MhlLims.Infrastructure.Services;

namespace MhlLims.Web;

/// <summary>
/// Brings the NAS requests up to date from NAS's feed every Nas:SyncEveryMinutes minutes (0 = off, the default, so a
/// developer's copy never syncs on its own). Off in read-only mode. On the server this runs under the app's service
/// identity, and each run is recorded in the audit log as SYSTEM\nas-sync.
/// </summary>
public sealed class NasSyncScheduler(IServiceScopeFactory scopes, IConfiguration configuration, LimsSite site, ILogger<NasSyncScheduler> log)
    : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        var minutes = configuration.GetValue<int>("Nas:SyncEveryMinutes");
        if (minutes <= 0 || site.ReadOnly) return;
        log.LogInformation("NAS sync every {Minutes} minutes.", minutes);
        using var timer = new PeriodicTimer(TimeSpan.FromMinutes(minutes));
        do
        {
            try
            {
                using var scope = scopes.CreateScope();
                var nas = scope.ServiceProvider.GetRequiredService<NasService>();
                var result = await nas.RunScheduledAsync(stoppingToken);
                if (result.Ok)
                    log.LogInformation("NAS sync: {Added} added, {Updated} changed, {Unchanged} unchanged, {NotInFeed} not in the feed.",
                        result.Added, result.Updated, result.Unchanged, result.NotInFeed);
                else
                    log.LogWarning("NAS sync did not run: {Problems}", string.Join(" ", result.Problems));
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                log.LogError(ex, "NAS sync failed.");
            }
        }
        while (await timer.WaitForNextTickAsync(stoppingToken));
    }
}
