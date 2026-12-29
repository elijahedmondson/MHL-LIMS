using System.Data.Common;
using System.Text.RegularExpressions;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;

namespace MhlLims.Infrastructure.Data;

/// <summary>
/// Read-only mode (setting Lims:ReadOnly = true). Used when the app is pointed at a database it must only read, such
/// as the migration database MhlLims_Dev, which holds copies of the real PHL.exe and Zaphod records. Two guards:
/// SaveChanges is refused outright, and every command EF sends must be a single SELECT (or WITH ... SELECT).
/// Raw ADO.NET commands opened outside EF are not covered; the application has none.
/// </summary>
public static partial class ReadOnlyGuard
{
    public const string Message = "This copy of the LIMS is read-only (setting Lims:ReadOnly): nothing can be saved.";

    public static IInterceptor[] Interceptors { get; } = [new RefuseSaveChanges(), new RefuseWriteCommands()];

    /// <summary>True when the SQL is one query that only reads: starts with SELECT or WITH and contains no writing keyword.</summary>
    public static bool IsReadOnlyQuery(string? sql)
    {
        if (string.IsNullOrWhiteSpace(sql)) return false;
        // Drop comments, string literals, [bracketed] identifiers and @parameters, so names such as [UpdatedAt], text
        // such as N'Delete me' or a parameter named after a C# variable (@update) are not taken for keywords. EF
        // brackets every identifier it writes.
        var text = Noise().Replace(sql, " ").TrimStart();
        var first = FirstWord().Match(text);
        if (!first.Success) return false;
        var word = first.Value.ToUpperInvariant();
        if (word is not ("SELECT" or "WITH")) return false;
        return !WriteKeyword().IsMatch(text);
    }

    [GeneratedRegex(@"--[^\r\n]*|/\*.*?\*/|N?'(?:[^']|'')*'|\[(?:[^\]]|\]\])*\]|@\w+", RegexOptions.Singleline)]
    private static partial Regex Noise();

    [GeneratedRegex(@"^[A-Za-z]+")]
    private static partial Regex FirstWord();

    [GeneratedRegex(@"\b(INSERT|UPDATE|DELETE|MERGE|EXEC|EXECUTE|DROP|ALTER|CREATE|TRUNCATE|GRANT|REVOKE|DENY|INTO|BACKUP|RESTORE|DBCC|BULK|OPENROWSET|OPENQUERY|OPENDATASOURCE)\b", RegexOptions.IgnoreCase)]
    private static partial Regex WriteKeyword();

    private static void Check(DbCommand command)
    {
        if (!IsReadOnlyQuery(command.CommandText)) throw new InvalidOperationException(Message);
    }

    private sealed class RefuseSaveChanges : SaveChangesInterceptor
    {
        public override InterceptionResult<int> SavingChanges(DbContextEventData eventData, InterceptionResult<int> result) =>
            throw new InvalidOperationException(Message);

        public override ValueTask<InterceptionResult<int>> SavingChangesAsync(
            DbContextEventData eventData, InterceptionResult<int> result, CancellationToken cancellationToken = default) =>
            throw new InvalidOperationException(Message);
    }

    private sealed class RefuseWriteCommands : DbCommandInterceptor
    {
        public override InterceptionResult<DbDataReader> ReaderExecuting(DbCommand command, CommandEventData eventData, InterceptionResult<DbDataReader> result)
        {
            Check(command);
            return result;
        }

        public override ValueTask<InterceptionResult<DbDataReader>> ReaderExecutingAsync(
            DbCommand command, CommandEventData eventData, InterceptionResult<DbDataReader> result, CancellationToken cancellationToken = default)
        {
            Check(command);
            return ValueTask.FromResult(result);
        }

        public override InterceptionResult<object> ScalarExecuting(DbCommand command, CommandEventData eventData, InterceptionResult<object> result)
        {
            Check(command);
            return result;
        }

        public override ValueTask<InterceptionResult<object>> ScalarExecutingAsync(
            DbCommand command, CommandEventData eventData, InterceptionResult<object> result, CancellationToken cancellationToken = default)
        {
            Check(command);
            return ValueTask.FromResult(result);
        }

        // Queries never use ExecuteNonQuery; anything that does is a write.
        public override InterceptionResult<int> NonQueryExecuting(DbCommand command, CommandEventData eventData, InterceptionResult<int> result) =>
            throw new InvalidOperationException(Message);

        public override ValueTask<InterceptionResult<int>> NonQueryExecutingAsync(
            DbCommand command, CommandEventData eventData, InterceptionResult<int> result, CancellationToken cancellationToken = default) =>
            throw new InvalidOperationException(Message);
    }
}
