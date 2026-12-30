using System.Data;
using System.Globalization;
using MhlLims.Domain.Billing;
using Microsoft.Data.SqlClient;

namespace MhlLims.Infrastructure.Services;

/// <summary>
/// Where PHL.exe's charges are read from: FASDATA on the PHL server (ConnectionStrings:Phl, or ConnectionStrings:Nas,
/// which is the same database). Null when not set up.
/// </summary>
public sealed record PhlSourceOptions(string? ConnectionString);

/// <summary>Reads PHL.exe's charges for a lab and period. An interface so the comparison can be tested without FASDATA.</summary>
public interface IPhlChargeReader
{
    bool IsConfigured { get; }

    /// <summary>Where it reads from, for the page ("fr-s-cs-db-05.nih.gov / FASDATA").</summary>
    string Describe();

    Task<IReadOnlyList<PhlChargeRow>> ReadAsync(string lab, DateOnly firstDay, DateOnly lastDay, CancellationToken ct = default);
}

/// <summary>
/// Reads dbo.phl_charge with the app's Windows identity, read-only: one SELECT, the connection opened with
/// ApplicationIntent=ReadOnly. It never writes to FASDATA. Lines with no units are left out (as the migration leaves
/// them out), and an extract date before 1950 counts as not extracted (the migration's rule).
/// </summary>
public sealed class SqlPhlChargeReader(PhlSourceOptions options) : IPhlChargeReader
{
    private const string Query =
        "SELECT c_req_id, c_phl_no, c_charge_date, c_charge_code, c_charge_units, c_charge_price, c_charge_desc, c_extract_date " +
        "FROM dbo.phl_charge " +
        "WHERE c_charge_date >= @start AND c_charge_date < @after AND UPPER(LTRIM(RTRIM(c_lab))) = @lab";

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

    public async Task<IReadOnlyList<PhlChargeRow>> ReadAsync(string lab, DateOnly firstDay, DateOnly lastDay, CancellationToken ct = default)
    {
        if (!IsConfigured) throw new InvalidOperationException("PHL.exe's database is not set up (ConnectionStrings:Phl).");
        var csb = new SqlConnectionStringBuilder(options.ConnectionString)
        {
            ApplicationIntent = ApplicationIntent.ReadOnly,
            ApplicationName = "MHL-LIMS-parallel-billing",
        };
        await using var connection = new SqlConnection(csb.ConnectionString);
        await connection.OpenAsync(ct);
        await using var command = connection.CreateCommand();
        command.CommandText = Query;
        command.CommandTimeout = 120;
        command.Parameters.Add(new SqlParameter("@start", SqlDbType.DateTime) { Value = firstDay.ToDateTime(TimeOnly.MinValue) });
        command.Parameters.Add(new SqlParameter("@after", SqlDbType.DateTime) { Value = lastDay.AddDays(1).ToDateTime(TimeOnly.MinValue) });
        command.Parameters.Add(new SqlParameter("@lab", SqlDbType.VarChar, 10) { Value = lab.Trim().ToUpperInvariant() });
        await using var reader = await command.ExecuteReaderAsync(ct);
        var rows = new List<PhlChargeRow>();
        while (await reader.ReadAsync(ct))
        {
            if (reader.IsDBNull(2)) continue;
            var units = Number(reader, 4);
            if (units == 0m) continue;
            var extracted = reader.IsDBNull(7) ? (DateTime?)null : reader.GetDateTime(7);
            rows.Add(new PhlChargeRow(
                Text(reader, 0) ?? string.Empty, Text(reader, 1), DateOnly.FromDateTime(reader.GetDateTime(2)), (Text(reader, 3) ?? string.Empty).ToUpperInvariant(),
                units, Number(reader, 5), Text(reader, 6),
                extracted is DateTime x && x.Year >= 1950 ? DateOnly.FromDateTime(x) : null));
        }
        return rows;
    }

    private static string? Text(SqlDataReader r, int i)
    {
        if (r.IsDBNull(i)) return null;
        var s = Convert.ToString(r.GetValue(i), CultureInfo.InvariantCulture)?.Trim();
        return string.IsNullOrEmpty(s) ? null : s;
    }

    private static decimal Number(SqlDataReader r, int i) =>
        r.IsDBNull(i) ? 0m : Convert.ToDecimal(r.GetValue(i), CultureInfo.InvariantCulture);
}
