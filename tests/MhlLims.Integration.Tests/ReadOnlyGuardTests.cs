using MhlLims.Infrastructure.Data;

namespace MhlLims.Integration.Tests;

/// <summary>The read-only guard's SQL check. No database needed: these always run.</summary>
public class ReadOnlyGuardTests
{
    [Theory]
    [InlineData("SELECT [r].[RequestId] FROM [lims].[Request] AS [r] WHERE [r].[RequestNumber] LIKE @p0 + N'%'")]
    [InlineData("  \r\n SELECT TOP(1) [s].[UpdatedAt], [s].[DeletedFlag] FROM [x].[Insert] AS [s]")]
    [InlineData("WITH c AS (SELECT 1 AS [n]) SELECT [n] FROM c")]
    [InlineData("SELECT [r].[Id] FROM [lims].[Request] AS [r] WHERE [r].[Id] IN (SELECT [i].[value] FROM OPENJSON(@ids) WITH ([value] int '$') AS [i])")]
    [InlineData("-- comment\nSELECT N'Please delete; drop table x' AS [Note]")]
    [InlineData("/* EF tag */ SELECT 1")]
    public void Queries_that_only_read_are_allowed(string sql) => Assert.True(ReadOnlyGuard.IsReadOnlyQuery(sql));

    [Theory]
    [InlineData("SET IMPLICIT_TRANSACTIONS OFF; SET NOCOUNT ON; INSERT INTO [lims].[Request] ([RequestNumber]) VALUES (@p0)")]
    [InlineData("UPDATE [lims].[Request] SET [Status] = N'OPEN' WHERE [RequestId] = @p0")]
    [InlineData("DELETE FROM [lims].[Request] WHERE [RequestId] = @p0")]
    [InlineData("EXEC lims.usp_AllocateNumbers @CounterName, @Period, @Count, @FirstValue OUTPUT")]
    [InlineData("SELECT 1; DELETE FROM [x].[y]")]
    [InlineData("SELECT * INTO [dbo].[copy] FROM [lims].[Request]")]
    [InlineData("WITH c AS (SELECT 1 AS [n]) UPDATE [x].[y] SET [n] = 2")]
    [InlineData("MERGE [x].[y] AS [t] USING (SELECT 1 AS [n]) AS [s] ON 1 = 0 WHEN NOT MATCHED THEN INSERT ([n]) VALUES (1);")]
    [InlineData("")]
    [InlineData("   ")]
    public void Anything_else_is_refused(string sql) => Assert.False(ReadOnlyGuard.IsReadOnlyQuery(sql));
}
