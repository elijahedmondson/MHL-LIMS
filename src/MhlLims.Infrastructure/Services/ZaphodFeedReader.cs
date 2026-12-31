using System.Data;
using System.Globalization;
using MhlLims.Domain.Core;
using Microsoft.Data.SqlClient;

namespace MhlLims.Infrastructure.Services;

/// <summary>
/// Where Zaphod is read from: its database (ConnectionStrings:Zaphod, the ZAPHOD database) and the investigator registry
/// with PHL.exe's MHL numbers (FASDATA: ConnectionStrings:Phl, or ConnectionStrings:Nas). Null when not set up.
/// </summary>
public sealed record ZaphodSourceOptions(string? ZaphodConnectionString, string? FasdataConnectionString);

/// <summary>What the FASDATA copy job has done: the rows it added to phl_phl_no (marked 'LIM') and when it last wrote one.</summary>
public sealed record ZaphodCopyStatus(int RowsFromLims, DateTime? LastCopied);

/// <summary>Zaphod's studies and groups and the investigator registry, as read.</summary>
public sealed record ZaphodFeedData(IReadOnlyList<SsgInvestigatorRow> Registry, IReadOnlyList<ZaphodStudyRow> Studies, IReadOnlyList<ZaphodGroupRow> Groups);

/// <summary>Reads Zaphod and FASDATA. An interface so the sync can be tested without the real databases.</summary>
public interface IZaphodFeedReader
{
    bool IsConfigured { get; }

    /// <summary>Where it reads from, for the page.</summary>
    string Describe();

    Task<ZaphodFeedData> ReadAsync(CancellationToken ct = default);

    /// <summary>Which of these MHL numbers FASDATA's phl_phl_no has (the table Zaphod looks MHL numbers up in), upper-cased.</summary>
    Task<IReadOnlySet<string>> InPhlNumbersAsync(IReadOnlyCollection<string> mhlNumbers, CancellationToken ct = default);

    /// <summary>The copy job's rows in FASDATA's phl_phl_no (tools/zaphod-bridge/install-in-fasdata.sql).</summary>
    Task<ZaphodCopyStatus> CopyStatusAsync(CancellationToken ct = default);
}

/// <summary>
/// Reads ZAPHOD's tblStudies and tblGroup and FASDATA's ssg_investigators and phl_phl_no with the app's Windows identity,
/// read-only: SELECTs only, on connections opened with ApplicationIntent=ReadOnly. It never writes to either database.
/// </summary>
public sealed class SqlZaphodFeedReader(ZaphodSourceOptions options) : IZaphodFeedReader
{
    private const string StudiesQuery = "SELECT ZAPNbr, InvestigatorID, StudyTitle, Remarks, Obsolete, DateEntered, NecropsyProtocolID, TrimProtocolID FROM dbo.tblStudies";
    private const string GroupsQuery = "SELECT ZAPNbr, GroupID, GroupNbr, Sex, GroupName, Genotype, Treatment, Description FROM dbo.tblGroup";
    private const string RegistryQuery =
        "SELECT i_inves_no, i_sys, i_last_name, i_first_name_mi, i_title, i_institute, i_division, i_email_addr, i_phone, i_act_inact, i_update_date " +
        "FROM dbo.ssg_investigators WHERE i_sys = 'PHL'";
    private const string InPhlNumbersQuery =
        "SELECT DISTINCT UPPER(LTRIM(RTRIM(p.p_phl_no))) FROM dbo.phl_phl_no AS p " +
        "JOIN (SELECT n.value('.', 'varchar(9)') AS v FROM @numbers.nodes('/n') AS t(n)) AS w ON w.v = p.p_phl_no";
    private const string CopyStatusQuery = "SELECT COUNT(*), MAX(p_update_date) FROM dbo.phl_phl_no WHERE p_update_user = 'LIM'";
    private const int Chunk = 500;

    public bool IsConfigured => !string.IsNullOrWhiteSpace(options.ZaphodConnectionString) && !string.IsNullOrWhiteSpace(options.FasdataConnectionString);

    public string Describe()
    {
        if (string.IsNullOrWhiteSpace(options.ZaphodConnectionString)) return "not set up (ConnectionStrings:Zaphod)";
        if (string.IsNullOrWhiteSpace(options.FasdataConnectionString)) return "not set up (ConnectionStrings:Phl or ConnectionStrings:Nas, for FASDATA)";
        return $"{Where(options.ZaphodConnectionString)} and {Where(options.FasdataConnectionString)}";
    }

    public async Task<ZaphodFeedData> ReadAsync(CancellationToken ct = default)
    {
        if (!IsConfigured) throw new InvalidOperationException("Zaphod is not set up (ConnectionStrings:Zaphod and FASDATA).");
        var studies = new List<ZaphodStudyRow>();
        var groups = new List<ZaphodGroupRow>();
        await using (var zaphod = await OpenAsync(options.ZaphodConnectionString!, ct))
        {
            await using (var cmd = zaphod.CreateCommand())
            {
                cmd.CommandText = StudiesQuery;
                cmd.CommandTimeout = 120;
                await using var r = await cmd.ExecuteReaderAsync(ct);
                while (await r.ReadAsync(ct))
                    studies.Add(new ZaphodStudyRow(Text(r, 0), Int(r, 1), Text(r, 2), Text(r, 3), !r.IsDBNull(4) && Convert.ToBoolean(r.GetValue(4), CultureInfo.InvariantCulture),
                        r.IsDBNull(5) ? null : r.GetDateTime(5), r.IsDBNull(6) ? null : Int(r, 6), r.IsDBNull(7) ? null : Int(r, 7)));
            }
            await using (var cmd = zaphod.CreateCommand())
            {
                cmd.CommandText = GroupsQuery;
                cmd.CommandTimeout = 120;
                await using var r = await cmd.ExecuteReaderAsync(ct);
                while (await r.ReadAsync(ct))
                    groups.Add(new ZaphodGroupRow(Text(r, 0), Text(r, 1), Text(r, 2), Text(r, 3), Text(r, 4), Text(r, 5), Text(r, 6), Text(r, 7)));
            }
        }
        var registry = new List<SsgInvestigatorRow>();
        await using (var fasdata = await OpenAsync(options.FasdataConnectionString!, ct))
        await using (var cmd = fasdata.CreateCommand())
        {
            cmd.CommandText = RegistryQuery;
            cmd.CommandTimeout = 120;
            await using var r = await cmd.ExecuteReaderAsync(ct);
            while (await r.ReadAsync(ct))
            {
                if (r.IsDBNull(0)) continue;
                registry.Add(new SsgInvestigatorRow(Int(r, 0), Text(r, 1), Text(r, 2), Text(r, 3), Text(r, 4), Text(r, 5), Text(r, 6), Text(r, 7), Text(r, 8),
                    Text(r, 9), r.IsDBNull(10) ? null : r.GetDateTime(10)));
            }
        }
        return new ZaphodFeedData(registry, studies, groups);
    }

    public async Task<IReadOnlySet<string>> InPhlNumbersAsync(IReadOnlyCollection<string> mhlNumbers, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(mhlNumbers);
        if (string.IsNullOrWhiteSpace(options.FasdataConnectionString)) throw new InvalidOperationException("FASDATA is not set up (ConnectionStrings:Phl or ConnectionStrings:Nas).");
        var found = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var wanted = mhlNumbers.Select(n => n.Trim().ToUpperInvariant()).Where(n => n.Length is > 0 and <= 9).Distinct(StringComparer.Ordinal).ToList();
        if (wanted.Count == 0) return found;
        await using var fasdata = await OpenAsync(options.FasdataConnectionString!, ct);
        for (var start = 0; start < wanted.Count; start += Chunk)
        {
            // The numbers go in as one XML parameter (works at any compatibility level), so the query text never changes.
            var xml = string.Concat(wanted.Skip(start).Take(Chunk).Select(n => "<n>" + System.Security.SecurityElement.Escape(n) + "</n>"));
            await using var cmd = fasdata.CreateCommand();
            cmd.CommandText = InPhlNumbersQuery;
            cmd.CommandTimeout = 120;
            cmd.Parameters.Add(new SqlParameter("@numbers", SqlDbType.Xml) { Value = xml });
            await using var r = await cmd.ExecuteReaderAsync(ct);
            while (await r.ReadAsync(ct))
                if (!r.IsDBNull(0)) found.Add(r.GetString(0));
        }
        return found;
    }

    public async Task<ZaphodCopyStatus> CopyStatusAsync(CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(options.FasdataConnectionString)) throw new InvalidOperationException("FASDATA is not set up (ConnectionStrings:Phl or ConnectionStrings:Nas).");
        await using var fasdata = await OpenAsync(options.FasdataConnectionString!, ct);
        await using var cmd = fasdata.CreateCommand();
        cmd.CommandText = CopyStatusQuery;
        cmd.CommandTimeout = 120;
        await using var r = await cmd.ExecuteReaderAsync(ct);
        return await r.ReadAsync(ct)
            ? new ZaphodCopyStatus(Int(r, 0), r.IsDBNull(1) ? null : r.GetDateTime(1))
            : new ZaphodCopyStatus(0, null);
    }

    private static async Task<SqlConnection> OpenAsync(string connectionString, CancellationToken ct)
    {
        var csb = new SqlConnectionStringBuilder(connectionString) { ApplicationIntent = ApplicationIntent.ReadOnly, ApplicationName = "MHL-LIMS-zaphod" };
        var connection = new SqlConnection(csb.ConnectionString);
        try
        {
            await connection.OpenAsync(ct);
            return connection;
        }
        catch
        {
            await connection.DisposeAsync();
            throw;
        }
    }

    private static string Where(string? connectionString)
    {
        try
        {
            var csb = new SqlConnectionStringBuilder(connectionString);
            return $"{csb.DataSource} / {csb.InitialCatalog}";
        }
        catch (ArgumentException)
        {
            return "(connection string cannot be read)";
        }
    }

    private static string? Text(SqlDataReader r, int i) => r.IsDBNull(i) ? null : Convert.ToString(r.GetValue(i), CultureInfo.InvariantCulture);

    private static int Int(SqlDataReader r, int i) => r.IsDBNull(i) ? 0 : Convert.ToInt32(r.GetValue(i), CultureInfo.InvariantCulture);
}
