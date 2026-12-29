using System.Globalization;
using System.Text;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata;

namespace MhlLims.Integration.Tests;

/// <summary>
/// Compares every mapped property with its column in sys.columns. Works on an empty database too, because it reads
/// the schema, not the rows. Fails on what breaks reading: a type EF cannot read (smallint read as int, datetime2 read
/// as date...) and a column that allows NULL where EF expects a value. Everything else (lengths, Unicode, precision,
/// EF allowing NULL where the column does not) is written to schema-differences.txt as notes for the data layer.
/// </summary>
public class SchemaTests(ITestOutputHelper output)
{
    private sealed record DbColumn(string Type, int MaxLength, byte Precision, byte Scale, bool IsNullable, bool IsComputed);

    [DatabaseFact]
    public async Task Mapped_columns_match_the_schema()
    {
        await using var db = TestDatabase.CreateContext();
        var connection = db.Database.GetDbConnection();
        await connection.OpenAsync();

        var columns = new Dictionary<string, DbColumn>(StringComparer.OrdinalIgnoreCase);
        await using (var command = connection.CreateCommand())
        {
            command.CommandText =
                "SELECT s.name, t.name, c.name, ty.name, c.max_length, c.precision, c.scale, c.is_nullable, c.is_computed " +
                "FROM sys.columns AS c JOIN sys.tables AS t ON t.object_id = c.object_id " +
                "JOIN sys.schemas AS s ON s.schema_id = t.schema_id JOIN sys.types AS ty ON ty.user_type_id = c.user_type_id " +
                "WHERE t.is_ms_shipped = 0";
            await using var reader = await command.ExecuteReaderAsync();
            while (await reader.ReadAsync())
            {
                var key = $"{reader.GetString(0)}.{reader.GetString(1)}.{reader.GetString(2)}";
                columns[key] = new DbColumn(reader.GetString(3), reader.GetInt16(4), reader.GetByte(5), reader.GetByte(6), reader.GetBoolean(7), reader.GetBoolean(8));
            }
        }

        var problems = new List<string>();
        var notes = new List<string>();
        var checkedCount = 0;
        foreach (var et in TestDatabase.QueryableEntityTypes(db.Model))
        {
            var schema = et.GetSchema() ?? "dbo";
            var table = et.GetTableName()!;
            var store = StoreObjectIdentifier.Table(table, et.GetSchema());
            foreach (var property in et.GetProperties())
            {
                var columnName = property.GetColumnName(store);
                if (columnName is null) continue;
                checkedCount++;
                var at = $"{schema}.{table}.{columnName} ({et.ClrType.Name}.{property.Name})";
                if (!columns.TryGetValue($"{schema}.{table}.{columnName}", out var col))
                {
                    problems.Add($"{at}: no such column");
                    continue;
                }

                var mapping = property.GetRelationalTypeMapping();
                var efBase = BaseType(mapping.StoreType);
                var dbBase = BaseType(col.Type);
                if (Family(efBase) != Family(dbBase))
                    problems.Add($"{at}: EF reads it as {mapping.StoreType}, but the column is {col.Type}");
                else if (efBase != dbBase)
                    notes.Add($"{at}: EF uses {mapping.StoreType}, the column is {col.Type}{(IsString(dbBase) ? " (Unicode or fixed length differs)" : "")}");

                // SQL Server marks computed columns (ChargeLine.Amount) as nullable even when they never are.
                if (!property.IsNullable && col.IsNullable && col.IsComputed)
                    notes.Add($"{at}: computed column, which SQL Server reports as nullable");
                else if (!property.IsNullable && col.IsNullable && !property.IsKey())
                    problems.Add($"{at}: the column allows NULL but the C# property cannot hold one (a NULL row fails to load)");
                else if (property.IsNullable && !col.IsNullable && !col.IsComputed && property.ValueGenerated == ValueGenerated.Never)
                    notes.Add($"{at}: the C# property may be null but the column requires a value (saving null would fail)");

                if (IsString(dbBase) || dbBase is "varbinary" or "binary")
                {
                    int? dbLength = col.MaxLength == -1 ? null : dbBase is "nvarchar" or "nchar" ? col.MaxLength / 2 : col.MaxLength;
                    var efLength = property.GetMaxLength();
                    if (dbLength is int limit && efLength is null && dbBase != "timestamp")
                        notes.Add($"{at}: C# sets no length; the column holds {limit}");
                    else if (dbLength is int limit2 && efLength is int ef && ef > limit2)
                        notes.Add($"{at}: C# allows {ef} characters; the column holds {limit2}");
                }
                else if (dbBase is "decimal")
                {
                    var p = property.GetPrecision();
                    var s = property.GetScale();
                    if (p is not null && (p != col.Precision || (s ?? 0) != col.Scale))
                        notes.Add($"{at}: C# uses decimal({p},{s ?? 0}); the column is decimal({col.Precision},{col.Scale})");
                    else if (p is null)
                        notes.Add($"{at}: C# sets no precision; the column is decimal({col.Precision},{col.Scale})");
                }
            }
        }

        var report = new StringBuilder();
        report.AppendLine(CultureInfo.InvariantCulture, $"Checked {checkedCount} mapped columns. {problems.Count} must be fixed, {notes.Count} notes.");
        report.AppendLine();
        report.AppendLine("MUST FIX (reading these can fail):");
        foreach (var p in problems) report.AppendLine("  " + p);
        if (problems.Count == 0) report.AppendLine("  none");
        report.AppendLine();
        report.AppendLine("NOTES (no effect on reading; tidy when the module is worked on):");
        foreach (var n in notes) report.AppendLine("  " + n);
        if (notes.Count == 0) report.AppendLine("  none");
        output.WriteLine(report.ToString());
        if (TestDatabase.OutputFolder is { } folder)
            await File.WriteAllTextAsync(Path.Combine(folder, "schema-differences.txt"), report.ToString());

        Assert.True(problems.Count == 0, $"{problems.Count} mapping problem(s):\n" + string.Join("\n", problems));
    }

    private static string BaseType(string? storeType)
    {
        var t = (storeType ?? string.Empty).Trim().ToLowerInvariant();
        var paren = t.IndexOf('(', StringComparison.Ordinal);
        if (paren >= 0) t = t[..paren].Trim();
        return t switch
        {
            "rowversion" => "timestamp",
            "numeric" => "decimal",
            _ => t,
        };
    }

    private static bool IsString(string type) => type is "nvarchar" or "varchar" or "nchar" or "char";

    /// <summary>Types SqlClient reads into the same C# type. A different family means a read can fail.</summary>
    private static string Family(string type) => type switch
    {
        "nvarchar" or "varchar" or "nchar" or "char" => "string",
        "varbinary" or "binary" => "binary",
        "datetime2" or "datetime" or "smalldatetime" => "datetime",
        _ => type,
    };
}
