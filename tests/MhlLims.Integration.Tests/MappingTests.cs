using System.Globalization;
using System.Reflection;
using System.Text;
using MhlLims.Infrastructure.Data;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata;

namespace MhlLims.Integration.Tests;

/// <summary>
/// Read-only checks that the EF Core mapping (written without a compiler) matches the schema that db\deploy_all.sql
/// actually built (ADR 0002: the SQL scripts own the schema, EF only maps to it).
/// <list type="bullet">
/// <item>Against an empty build database they catch wrong table and column names: SQL Server checks every name in
/// a query even when no row comes back.</item>
/// <item>Against the migration database (real rows) they also catch wrong types, wrong nullability and codes the
/// C# enums do not know.</item>
/// </list>
/// Nothing here writes to the database.
/// </summary>
public class MappingTests(ITestOutputHelper output)
{
    private const int RowsToRead = 200;

    public static TheoryData<string> EntityNames()
    {
        var names = new TheoryData<string>();
        using var db = TestDatabase.CreateModelOnlyContext();
        foreach (var et in TestDatabase.QueryableEntityTypes(db.Model)) names.Add(et.Name);
        return names;
    }

    [DatabaseTheory]
    [MemberData(nameof(EntityNames))]
    public async Task Every_mapped_column_exists_and_reads(string entityName)
    {
        await using var db = TestDatabase.CreateContext();
        var et = db.Model.FindEntityType(entityName)
                 ?? throw new InvalidOperationException($"{entityName} is no longer in the EF model.");
        var read = typeof(MappingTests)
            .GetMethod(nameof(ReadSome), BindingFlags.NonPublic | BindingFlags.Static)!
            .MakeGenericMethod(et.ClrType);
        // ReadSome is async, so a failing query surfaces here as the SqlException itself, not wrapped by reflection.
        var count = await (Task<int>)read.Invoke(null, [db])!;
        output.WriteLine($"{et.GetSchema()}.{et.GetTableName()}: read {count} row(s)");
    }

    private static async Task<int> ReadSome<T>(LimsDbContext db) where T : class =>
        (await db.Set<T>().AsNoTracking().IgnoreQueryFilters().Take(RowsToRead).ToListAsync()).Count;

    /// <summary>
    /// Every code stored in a column that EF reads into a C# enum must be a value of that enum; otherwise the page
    /// that loads such a row fails. Checks all distinct values, not just a sample.
    /// </summary>
    [DatabaseFact]
    public async Task Stored_codes_are_known_to_the_enums()
    {
        await using var db = TestDatabase.CreateContext();
        var connection = db.Database.GetDbConnection();
        await connection.OpenAsync();
        var problems = new List<string>();
        var checkedColumns = 0;
        foreach (var et in TestDatabase.QueryableEntityTypes(db.Model))
        {
            var table = et.GetTableName()!;
            var schema = et.GetSchema() ?? "dbo";
            var store = StoreObjectIdentifier.Table(table, et.GetSchema());
            foreach (var property in et.GetDeclaredProperties())
            {
                var clrType = Nullable.GetUnderlyingType(property.ClrType) ?? property.ClrType;
                if (!clrType.IsEnum) continue;
                var converter = property.GetTypeMapping().Converter;
                if (converter is null || converter.ProviderClrType != typeof(string)) continue;
                var column = property.GetColumnName(store);
                if (column is null) continue;

                checkedColumns++;
                await using var command = connection.CreateCommand();
                command.CommandTimeout = 300;
                command.CommandText =
                    $"SELECT DISTINCT CAST({TestDatabase.Quote(column)} AS nvarchar(400)) FROM {TestDatabase.Quote(schema)}.{TestDatabase.Quote(table)} " +
                    $"WHERE {TestDatabase.Quote(column)} IS NOT NULL";
                await using var reader = await command.ExecuteReaderAsync();
                while (await reader.ReadAsync())
                {
                    var value = reader.GetString(0);
                    // Some converters never throw (a cast from the first letter), and Enum.Parse accepts "7" or "A, B",
                    // so the result must also be a named value of the enum.
                    bool known;
                    try
                    {
                        var converted = converter.ConvertFromProvider(value);
                        known = converted is not null && Enum.IsDefined(clrType, converted);
                    }
                    catch (Exception ex) when (ex is ArgumentException or FormatException or InvalidOperationException or OverflowException or InvalidCastException or IndexOutOfRangeException)
                    {
                        known = false;
                    }
                    if (!known) problems.Add($"{schema}.{table}.{column} holds '{value}', which is not a {clrType.Name} value");
                }
            }
        }
        output.WriteLine($"Checked {checkedColumns} enum column(s).");
        foreach (var problem in problems) output.WriteLine(problem);
        Assert.True(problems.Count == 0, $"{problems.Count} stored code(s) the C# enums do not know:\n" + string.Join("\n", problems));
    }

    /// <summary>
    /// Not a pass/fail check: lists the tables the SQL scripts create that no C# entity maps yet (writes
    /// unmapped-tables.txt to the build output folder). This is the to-do list for the data layer.
    /// </summary>
    [DatabaseFact]
    public async Task List_tables_the_code_does_not_map_yet()
    {
        await using var db = TestDatabase.CreateContext();
        var mapped = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var et in db.Model.GetEntityTypes())
        {
            var table = et.GetTableName();
            if (table is not null) mapped.Add($"{et.GetSchema() ?? "dbo"}.{table}");
        }

        var connection = db.Database.GetDbConnection();
        await connection.OpenAsync();
        await using var command = connection.CreateCommand();
        // Leave out system-versioning history tables and the migration's stage copies.
        command.CommandText =
            "SELECT s.name, t.name FROM sys.tables AS t JOIN sys.schemas AS s ON s.schema_id = t.schema_id " +
            "WHERE t.is_ms_shipped = 0 AND t.temporal_type <> 1 AND s.name NOT IN (N'stage') ORDER BY s.name, t.name";
        var unmapped = new List<string>();
        var total = 0;
        await using (var reader = await command.ExecuteReaderAsync())
        {
            while (await reader.ReadAsync())
            {
                total++;
                var name = $"{reader.GetString(0)}.{reader.GetString(1)}";
                if (!mapped.Contains(name)) unmapped.Add(name);
            }
        }

        var report = new StringBuilder();
        report.AppendLine(CultureInfo.InvariantCulture, $"{total} tables in the database (history and stage left out); {total - unmapped.Count} mapped by EF; {unmapped.Count} not mapped yet:");
        foreach (var name in unmapped) report.AppendLine("  " + name);
        output.WriteLine(report.ToString());
        if (TestDatabase.OutputFolder is { } folder)
            await File.WriteAllTextAsync(Path.Combine(folder, "unmapped-tables.txt"), report.ToString());
    }
}
