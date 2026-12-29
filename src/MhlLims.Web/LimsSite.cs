using Microsoft.Data.SqlClient;

namespace MhlLims.Web;

/// <summary>Which database this copy of the app uses, and whether it may change anything. Shown on every page.</summary>
public sealed record LimsSite(string Server, string Database, bool ReadOnly)
{
    public static LimsSite From(string connectionString, bool readOnly)
    {
        try
        {
            var csb = new SqlConnectionStringBuilder(connectionString);
            return new LimsSite(csb.DataSource ?? string.Empty, csb.InitialCatalog ?? string.Empty, readOnly);
        }
        catch (ArgumentException)
        {
            return new LimsSite(string.Empty, string.Empty, readOnly);
        }
    }
}
