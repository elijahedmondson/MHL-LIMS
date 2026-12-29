using MhlLims.Infrastructure.Data;
using Microsoft.Data.SqlClient;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata;

namespace MhlLims.Integration.Tests;

/// <summary>
/// The database these tests read. Set MHL_LIMS_TEST_DB to a connection string (Windows authentication), e.g.
/// <c>Server=fr-s-cs-db-05d.nih.gov;Database=MhlLims_App;Integrated Security=True;Encrypt=True;TrustServerCertificate=True</c>.
/// Without it every test here is skipped, so <c>dotnet test</c> still passes on a machine with no database.
/// </summary>
internal static class TestDatabase
{
    public const string Variable = "MHL_LIMS_TEST_DB";
    public const string OutputVariable = "MHL_LIMS_TEST_OUT";

    public static string? ConnectionString =>
        Environment.GetEnvironmentVariable(Variable) is { Length: > 0 } value ? value : null;

    /// <summary>Folder for report files (the build script points it at out\build\&lt;time&gt;); null when not set.</summary>
    public static string? OutputFolder =>
        Environment.GetEnvironmentVariable(OutputVariable) is { Length: > 0 } value && Directory.Exists(value) ? value : null;

    public static LimsDbContext CreateContext() =>
        CreateContext(ConnectionString ?? throw new InvalidOperationException($"Set {Variable} to a connection string."));

    /// <summary>A context used only to build the EF model; it never opens a connection.</summary>
    public static LimsDbContext CreateModelOnlyContext() =>
        CreateContext("Server=model-only;Database=model-only;Integrated Security=True");

    private static LimsDbContext CreateContext(string connectionString)
    {
        // Defence in depth: these checks only read, but a hand-set connection string must still never point at a
        // legacy database (FASDATA, FASRETIRE, ZAPHOD and their test copies).
        var catalog = new SqlConnectionStringBuilder(connectionString).InitialCatalog ?? string.Empty;
        if (catalog.StartsWith("fas", StringComparison.OrdinalIgnoreCase) || catalog.StartsWith("zaphod", StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException($"{Variable} names the legacy database '{catalog}'. Point it at a LIMS development database such as MhlLims_App.");
        var options = new DbContextOptionsBuilder<LimsDbContext>()
            .UseSqlServer(connectionString, sql => sql.CommandTimeout(300))
            // The same guard the app uses in read-only mode: proves the checks only read, and that the guard lets
            // every query the lookup pages send through.
            .AddInterceptors(ReadOnlyGuard.Interceptors)
            .Options;
        return new LimsDbContext(options);
    }

    /// <summary>Entity types that have their own table and can be queried with Set&lt;T&gt;().</summary>
    public static IEnumerable<IEntityType> QueryableEntityTypes(IModel model) =>
        model.GetEntityTypes()
            .Where(et => !et.IsOwned() && !et.HasSharedClrType && et.GetTableName() is not null)
            .OrderBy(et => et.Name, StringComparer.Ordinal);

    public static string Quote(string name) => "[" + name.Replace("]", "]]", StringComparison.Ordinal) + "]";
}

/// <summary>A fact that runs only when MHL_LIMS_TEST_DB is set.</summary>
public sealed class DatabaseFactAttribute : FactAttribute
{
    public DatabaseFactAttribute()
    {
        if (TestDatabase.ConnectionString is null) Skip = $"Set {TestDatabase.Variable} to run the database checks.";
    }
}

/// <summary>A theory that runs only when MHL_LIMS_TEST_DB is set.</summary>
public sealed class DatabaseTheoryAttribute : TheoryAttribute
{
    public DatabaseTheoryAttribute()
    {
        if (TestDatabase.ConnectionString is null) Skip = $"Set {TestDatabase.Variable} to run the database checks.";
    }
}
