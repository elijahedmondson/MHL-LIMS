using MhlLims.Domain.Identifiers;
using MhlLims.Infrastructure.Data;
using MhlLims.Infrastructure.Services;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace MhlLims.Infrastructure;

public static class DependencyInjection
{
    /// <summary>
    /// Registers the database context and data services. The host must register an <see cref="ICurrentUser"/>.
    /// With <paramref name="readOnly"/>, every write is refused (<see cref="ReadOnlyGuard"/>).
    /// <paramref name="nasConnectionString"/>: where NAS's feed is read (FASDATA); null when this copy has none.
    /// <paramref name="phlConnectionString"/>: where PHL.exe's charges are read for the parallel billing comparison
    /// (FASDATA too); null means the NAS connection string is used.
    /// <paramref name="zaphodConnectionString"/>: Zaphod's database, read for its studies while Zaphod is in use;
    /// <paramref name="zaphodOwnsStudies"/>: Zaphod still makes the studies (New request then makes none).
    /// </summary>
    public static IServiceCollection AddLimsInfrastructure(this IServiceCollection services, string connectionString, bool readOnly = false,
        string? nasConnectionString = null, string? phlConnectionString = null, string? zaphodConnectionString = null, bool zaphodOwnsStudies = true)
    {
        void Configure(IServiceProvider sp, DbContextOptionsBuilder options)
        {
            // No automatic retry: it conflicts with explicit transactions (billing release, request intake).
            options.UseSqlServer(connectionString);
            options.AddInterceptors(sp.GetRequiredService<AuditStampInterceptor>());
            if (readOnly) options.AddInterceptors(ReadOnlyGuard.Interceptors);
        }

        services.AddScoped<AuditStampInterceptor>();
        // A scoped factory: interactive pages that change data create one short-lived context per save (ADR 0001).
        // AddDbContextFactory also registers LimsDbContext itself as a scoped service, which the lookup pages use.
        // (Calling AddDbContext as well would apply Configure twice: EF Core 9+ adds up options actions.)
        services.AddDbContextFactory<LimsDbContext>(Configure, ServiceLifetime.Scoped);
        services.AddMemoryCache();
        services.AddScoped<INumberAllocator, SqlNumberAllocator>();
        services.AddScoped<PriceCatalogLoader>();
        services.AddScoped<LookupService>();
        services.AddSingleton(new LimsDatabaseMode(readOnly));
        services.AddScoped<CallerAccess>();
        services.AddScoped<UserDirectory>();
        services.AddScoped<UserAdminService>();
        services.AddScoped<PriceListService>();
        services.AddScoped<ReferenceDataService>();
        services.AddSingleton(new NasFeedOptions(string.IsNullOrWhiteSpace(nasConnectionString) ? null : nasConnectionString));
        services.AddSingleton<INasFeedReader, SqlNasFeedReader>();
        services.AddScoped<NasService>();
        services.AddScoped<NasOpenWorkService>();
        services.AddScoped<RequestIntakeService>();
        services.AddScoped<RequestPrintService>();
        services.AddScoped<TrackingService>();
        services.AddScoped<ChargeService>();
        services.AddScoped<BillingService>();
        var phl = string.IsNullOrWhiteSpace(phlConnectionString) ? nasConnectionString : phlConnectionString;
        services.AddSingleton(new PhlSourceOptions(string.IsNullOrWhiteSpace(phl) ? null : phl));
        services.AddSingleton<IPhlChargeReader, SqlPhlChargeReader>();
        services.AddScoped<ParallelBillingService>();
        services.AddSingleton(new ZaphodOptions(zaphodOwnsStudies));
        services.AddSingleton(new ZaphodSourceOptions(string.IsNullOrWhiteSpace(zaphodConnectionString) ? null : zaphodConnectionString,
            string.IsNullOrWhiteSpace(phl) ? null : phl));
        services.AddSingleton<IZaphodFeedReader, SqlZaphodFeedReader>();
        services.AddScoped<ZaphodService>();
        services.AddScoped<ProtocolService>();
        services.AddScoped<StudyService>();
        return services;
    }
}
