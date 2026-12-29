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
    /// </summary>
    public static IServiceCollection AddLimsInfrastructure(this IServiceCollection services, string connectionString, bool readOnly = false)
    {
        services.AddScoped<AuditStampInterceptor>();
        services.AddDbContext<LimsDbContext>((sp, options) =>
        {
            // No automatic retry: it conflicts with explicit transactions (billing release, request intake).
            options.UseSqlServer(connectionString);
            options.AddInterceptors(sp.GetRequiredService<AuditStampInterceptor>());
            if (readOnly) options.AddInterceptors(ReadOnlyGuard.Interceptors);
        });
        services.AddScoped<INumberAllocator, SqlNumberAllocator>();
        services.AddScoped<PriceCatalogLoader>();
        services.AddScoped<LookupService>();
        return services;
    }
}
