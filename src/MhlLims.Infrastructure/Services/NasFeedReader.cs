using MhlLims.Domain.Core;
using Microsoft.Data.SqlClient;

namespace MhlLims.Infrastructure.Services;

/// <summary>Where the NAS feed is read from (ConnectionStrings:Nas: FASDATA on the PHL server). Null when not set up.</summary>
public sealed record NasFeedOptions(string? ConnectionString);

/// <summary>Reads NAS's feed. An interface so the sync can be tested without the real database.</summary>
public interface INasFeedReader
{
    bool IsConfigured { get; }

    /// <summary>Where it reads from, for the page ("fr-s-cs-db-05.nih.gov / FASDATA").</summary>
    string Describe();

    Task<IReadOnlyList<NasFeedRow>> ReadAsync(CancellationToken ct = default);
}

/// <summary>
/// Reads dbo.nas_information from FASDATA with the app's Windows identity, read-only: one SELECT, the connection
/// opened with ApplicationIntent=ReadOnly. It never writes to FASDATA. About 22,000 rows (every facility's), read
/// whole and filtered in memory by <see cref="NasFeed.Choose"/>, so nothing depends on FASDATA's SQL features.
/// </summary>
public sealed class SqlNasFeedReader(NasFeedOptions options) : INasFeedReader
{
    private const string Query =
        "SELECT NasRequestId, RequestDisplayId, ServiceAreaId, ServiceAreaName, RequesterFirstName, RequesterLastName, RequesterEmail, " +
        "ProjectId, RequestDescription, TotalEstimatedCost, ServiceAreaEstimatedCost, ServiceAreaEstimatedCostAdjusted, AuthorizedAmount, " +
        "RequestStatus, DateRequestSubmitted, DateFullyReviewedAndAuthorized, DateWorkStarted, DateWorkCompleted, DateWorkCancelled " +
        "FROM dbo.nas_information";

    public bool IsConfigured => !string.IsNullOrWhiteSpace(options.ConnectionString);

    public string Describe()
    {
        if (!IsConfigured) return "not set up";
        try
        {
            var csb = new SqlConnectionStringBuilder(options.ConnectionString);
            return $"{csb.DataSource} / {csb.InitialCatalog}";
        }
        catch (ArgumentException)
        {
            return "(connection string cannot be read)";
        }
    }

    public async Task<IReadOnlyList<NasFeedRow>> ReadAsync(CancellationToken ct = default)
    {
        if (!IsConfigured) throw new InvalidOperationException("The NAS feed is not set up (ConnectionStrings:Nas).");
        var csb = new SqlConnectionStringBuilder(options.ConnectionString)
        {
            ApplicationIntent = ApplicationIntent.ReadOnly,
            ApplicationName = "MHL-LIMS-nas-sync",
        };
        await using var connection = new SqlConnection(csb.ConnectionString);
        await connection.OpenAsync(ct);
        await using var command = connection.CreateCommand();
        command.CommandText = Query;
        command.CommandTimeout = 120;
        await using var reader = await command.ExecuteReaderAsync(ct);
        var rows = new List<NasFeedRow>(25000);
        while (await reader.ReadAsync(ct))
        {
            rows.Add(new NasFeedRow(
                NullableInt(reader, 0), Text(reader, 1), reader.IsDBNull(2) ? 0 : Convert.ToInt32(reader.GetValue(2), System.Globalization.CultureInfo.InvariantCulture),
                Text(reader, 3), Text(reader, 4), Text(reader, 5), Text(reader, 6), Text(reader, 7), Text(reader, 8),
                Money(reader, 9), Money(reader, 10), Money(reader, 11), Money(reader, 12),
                Text(reader, 13), When(reader, 14), When(reader, 15), When(reader, 16), When(reader, 17), When(reader, 18)));
        }
        return rows;
    }

    private static string? Text(SqlDataReader r, int i) => r.IsDBNull(i) ? null : r.GetValue(i).ToString();

    private static int? NullableInt(SqlDataReader r, int i) =>
        r.IsDBNull(i) ? null : Convert.ToInt32(r.GetValue(i), System.Globalization.CultureInfo.InvariantCulture);

    private static decimal? Money(SqlDataReader r, int i) =>
        r.IsDBNull(i) ? null : Convert.ToDecimal(r.GetValue(i), System.Globalization.CultureInfo.InvariantCulture);

    private static DateTime? When(SqlDataReader r, int i) => r.IsDBNull(i) ? null : r.GetDateTime(i);
}
