/* =============================================================================
   MHL LIMS  -  150_request_assigned_to.sql
   The team member assigned to a request (initials), printed as "Contact" on the tracking form (open question 43,
   answered 15 December 2026); PHL.exe kept it in r_assign_team (varchar(10)). Blank until someone is assigned.
   IDEMPOTENT: safe to run again. deploy_all.sql runs it on a new database; upgrade.sql runs it on an existing one.
   ============================================================================= */
SET NOCOUNT ON;
SET QUOTED_IDENTIFIER ON;
SET ANSI_NULLS ON;
GO
-- lims.Request is system-versioned: SQL Server adds the new column to history.Request as well.
-- Only in the run that adds the column: a migration copy loaded before this script gets the contact from PHL.exe's
-- r_assign_team, which the load kept in legacy.RequestSource (migration/sql/110_load_requests.sql now loads it
-- straight into lims.Request.AssignedTo). Doing it only once means a request later set to nobody stays that way.
-- Dynamic SQL: legacy.RequestSource exists only in a migration database, and it is compiled after the column exists.
IF COL_LENGTH(N'lims.Request', N'AssignedTo') IS NULL
BEGIN
    ALTER TABLE lims.Request ADD AssignedTo nvarchar(10) NULL;
    IF OBJECT_ID(N'legacy.RequestSource') IS NOT NULL
        EXEC sys.sp_executesql N'
            UPDATE q SET AssignedTo = LEFT(LTRIM(RTRIM(rs.AssignTeam)), 10)
            FROM lims.Request AS q
            JOIN legacy.RequestSource AS rs ON rs.RequestId = q.RequestId
            WHERE q.IsLegacy = 1 AND q.AssignedTo IS NULL AND NULLIF(LTRIM(RTRIM(rs.AssignTeam)), N'''') IS NOT NULL;';
END
GO
PRINT N'150_request_assigned_to: done.';
GO
