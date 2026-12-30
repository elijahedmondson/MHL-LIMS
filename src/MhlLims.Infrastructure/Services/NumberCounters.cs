using System.Data;
using MhlLims.Infrastructure.Data;
using Microsoft.Data.SqlClient;
using Microsoft.EntityFrameworkCore;

namespace MhlLims.Infrastructure.Services;

/// <summary>
/// The number counters (lims.NumberCounter, lims.usp_AllocateNumbers), used on the caller's own DbContext so the
/// allocation is part of the caller's transaction: if the save fails, the numbers are given back.
/// </summary>
internal static class NumberCounters
{
    /// <summary>The first value of a block of <paramref name="count"/> consecutive values.</summary>
    public static async Task<int> AllocateAsync(LimsDbContext db, string counterName, short period, int count, CancellationToken ct)
    {
        var first = new SqlParameter("@FirstValue", SqlDbType.Int) { Direction = ParameterDirection.Output };
        await db.Database.ExecuteSqlRawAsync(
            "EXEC lims.usp_AllocateNumbers @CounterName, @Period, @Count, @FirstValue OUTPUT",
            [
                new SqlParameter("@CounterName", SqlDbType.VarChar, 40) { Value = counterName },
                new SqlParameter("@Period", SqlDbType.SmallInt) { Value = period },
                new SqlParameter("@Count", SqlDbType.Int) { Value = count },
                first,
            ],
            ct);
        return (int)first.Value;
    }

    /// <summary>
    /// Makes sure the counter will hand out nothing below <paramref name="floor"/>: numbers already in the database
    /// (migrated PHL.exe numbers, numbers typed by hand) are never given out again. Holds the counter's lock until the
    /// caller's transaction ends.
    /// </summary>
    public static Task RaiseToAsync(LimsDbContext db, string counterName, short period, int floor, CancellationToken ct) =>
        db.Database.ExecuteSqlRawAsync(
            """
            UPDATE lims.NumberCounter WITH (UPDLOCK, HOLDLOCK) SET NextValue = @Floor
             WHERE CounterName = @CounterName AND Period = @Period AND NextValue < @Floor;
            IF NOT EXISTS (SELECT 1 FROM lims.NumberCounter WITH (UPDLOCK, HOLDLOCK) WHERE CounterName = @CounterName AND Period = @Period)
                INSERT INTO lims.NumberCounter (CounterName, Period, NextValue) VALUES (@CounterName, @Period, @Floor);
            """,
            [
                new SqlParameter("@CounterName", SqlDbType.VarChar, 40) { Value = counterName },
                new SqlParameter("@Period", SqlDbType.SmallInt) { Value = period },
                new SqlParameter("@Floor", SqlDbType.Int) { Value = Math.Max(1, floor) },
            ],
            ct);

    /// <summary>The next value without taking it (for the page's preview).</summary>
    public static async Task<int?> PeekAsync(LimsDbContext db, string counterName, short period, CancellationToken ct) =>
        await db.Database.SqlQueryRaw<int>(
                "SELECT NextValue AS [Value] FROM lims.NumberCounter WHERE CounterName = @CounterName AND Period = @Period",
                new SqlParameter("@CounterName", SqlDbType.VarChar, 40) { Value = counterName },
                new SqlParameter("@Period", SqlDbType.SmallInt) { Value = period })
            .Select(v => (int?)v)
            .FirstOrDefaultAsync(ct);
}
