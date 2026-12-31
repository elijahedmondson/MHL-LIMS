/* =============================================================================
   MHL LIMS  -  install-in-fasdata.sql   (for C&SS: how Zaphod finds the LIMS's MHL numbers)

   ON HOLD (31 December 2026): PHL.exe and Zaphod are replaced at the same go-live, so this is not needed. It is kept
   only in case PHL.exe is ever retired before Zaphod. Do not install it unless the LIMS team asks.

   Open question 107, decided by the lab on 30 December 2026: option A. Zaphod cannot be rebuilt, and it looks each
   MHL number up in FASDATA's dbo.phl_phl_no, which PHL.exe stops filling at cutover. So the MHL numbers the LIMS makes
   are copied into phl_phl_no every two minutes, by a SQL Server Agent job that C&SS owns. The LIMS application never
   writes to FASDATA. See README.md in this folder before running this.

   This script installs, in FASDATA (or the FASTEST test copy):
     dbo.mhl_lims_phl_phl_no              a synonym for the LIMS's view zaphod.phl_phl_no (db/180_zaphod_bridge.sql)
     dbo.usp_mhl_copy_lims_mhl_numbers    the copy; a dry run unless called with @DryRun = 0
   and, with CreateJob = 1 and no such job yet, the Agent job "MHL LIMS - copy MHL numbers to FASDATA" (every 2
   minutes, created DISABLED: enable it at cutover, after a dry run looks right). An existing job is left as it is.

   What the copy does, in one transaction, one run at a time:
     1. Adds each MHL number the LIMS made (made_in_lims = 1) that phl_phl_no does not have for that lab and request.
        Rows it adds are marked p_update_user = 'LIM'.
     2. Brings rows it added earlier ('LIM') up to date when the LIMS changes the animal number, group, ZAP number,
        alternate ID or priority. Rows PHL.exe wrote are never changed, and nothing is ever deleted.
     MHL numbers longer than phl_phl_no's 9 characters, or request numbers longer than 7, are never copied (a dry run
     lists them).

   Run in SQLCMD mode (sqlcmd, or SSMS with Query > SQLCMD Mode and your own :setvar lines for the two variables):
     sqlcmd -b -E -S <server> -d FASDATA -i install-in-fasdata.sql -v LimsView="[MhlLims].[zaphod].[phl_phl_no]" CreateJob="0"
   With the LIMS database on another server, through a linked server on FASDATA's server:
     LimsView="[LINKNAME].[MhlLims].[zaphod].[phl_phl_no]"
   Safe to run again: it checks the new LimsView before replacing the synonym, replaces the procedure, and never
   touches an existing job. To remove: delete the job, then
     DROP PROCEDURE dbo.usp_mhl_copy_lims_mhl_numbers; DROP SYNONYM dbo.mhl_lims_phl_phl_no;
   ============================================================================= */
:on error exit
:setvar SqlCmdModeIsOn "yes"
GO
-- Without SQLCMD mode the lines above are not understood: stop everything that follows from running.
IF N'$(SqlCmdModeIsOn)' <> N'yes'
BEGIN
    RAISERROR(N'Run this in SQLCMD mode (sqlcmd, or SSMS: Query > SQLCMD Mode). Nothing was installed.', 16, 1);
    SET NOEXEC ON;
END
GO
SET NOCOUNT ON;
SET QUOTED_IDENTIFIER ON;
SET ANSI_NULLS ON;
-- FASRETIRE has a phl_phl_no of the same shape: refuse anything but FASDATA and its test copy.
IF DB_NAME() <> N'FASDATA' AND DB_NAME() NOT LIKE N'FASTEST%'
BEGIN
    RAISERROR(N'Run this in FASDATA (or the FASTEST test copy). Nothing was installed.', 16, 1);
    SET NOEXEC ON;
END
PRINT N'Installing in ' + DB_NAME() + N'; LimsView = $(LimsView); CreateJob = $(CreateJob).';
GO
-- The new LimsView must reach the view (and whoever runs this must be able to read it), before anything is replaced.
SELECT TOP (0) made_in_lims FROM $(LimsView);
GO
IF OBJECT_ID(N'dbo.mhl_lims_phl_phl_no', N'SN') IS NOT NULL DROP SYNONYM dbo.mhl_lims_phl_phl_no;
CREATE SYNONYM dbo.mhl_lims_phl_phl_no FOR $(LimsView);
GO
DECLARE @inLims int = (SELECT COUNT(*) FROM dbo.mhl_lims_phl_phl_no WHERE made_in_lims = 1);
PRINT CONCAT(N'The LIMS view answers: ', @inLims, N' MHL numbers made in the LIMS.');
GO
IF OBJECT_ID(N'dbo.usp_mhl_copy_lims_mhl_numbers', N'P') IS NULL
    EXEC (N'CREATE PROCEDURE dbo.usp_mhl_copy_lims_mhl_numbers AS RETURN 0;');
GO
ALTER PROCEDURE dbo.usp_mhl_copy_lims_mhl_numbers
    @DryRun bit = 1
AS
/* Copies the MHL numbers the LIMS made into dbo.phl_phl_no so Zaphod can find them (see install-in-fasdata.sql).
   @DryRun = 1 (the default, also when NULL) lists what it would add and change, and writes nothing. */
BEGIN
    SET NOCOUNT ON;
    SET XACT_ABORT ON;
    DECLARE @real bit = CASE WHEN ISNULL(@DryRun, 1) = 0 THEN 1 ELSE 0 END;

    IF @real = 1
    BEGIN
        BEGIN TRANSACTION;
        -- One run at a time: a second waits up to 60 seconds, then fails (the next scheduled run tries again).
        DECLARE @lock int;
        EXEC @lock = sys.sp_getapplock @Resource = N'mhl-lims-copy-mhl-numbers', @LockMode = N'Exclusive', @LockOwner = N'Transaction', @LockTimeout = 60000;
        IF @lock < 0
        BEGIN
            IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
            RAISERROR(N'Another copy of the LIMS''s MHL numbers is running.', 16, 1);
            RETURN 1;
        END
    END

    -- The LIMS's rows, read once, one per lab, request and MHL number, in FASDATA's collation. (The comparisons below
    -- assume phl_phl_no's columns use the database's collation: README.md says how to check.)
    SELECT p_phl_no, p_req_id, p_lab, p_alt_id, p_priority, p_comment, p_an_no, p_group
    INTO #lims
    FROM (
        SELECT v.p_phl_no COLLATE DATABASE_DEFAULT AS p_phl_no, v.p_req_id COLLATE DATABASE_DEFAULT AS p_req_id,
               v.p_lab COLLATE DATABASE_DEFAULT AS p_lab, v.p_alt_id COLLATE DATABASE_DEFAULT AS p_alt_id,
               v.p_priority COLLATE DATABASE_DEFAULT AS p_priority, v.p_comment COLLATE DATABASE_DEFAULT AS p_comment,
               v.p_an_no COLLATE DATABASE_DEFAULT AS p_an_no, v.p_group COLLATE DATABASE_DEFAULT AS p_group,
               ROW_NUMBER() OVER (PARTITION BY v.p_lab, v.p_req_id, v.p_phl_no ORDER BY v.lims_subject_id) AS rn
        FROM dbo.mhl_lims_phl_phl_no AS v
        WHERE v.made_in_lims = 1
    ) AS x
    WHERE x.rn = 1;

    SELECT p_phl_no, p_req_id, p_lab INTO #too_long
    FROM #lims WHERE LEN(p_phl_no) > 9 OR LEN(p_req_id) > 7 OR LEN(p_lab) > 2;

    SELECT l.p_phl_no, l.p_req_id, l.p_lab, l.p_alt_id, l.p_priority, l.p_comment, l.p_an_no, l.p_group
    INTO #new
    FROM #lims AS l
    WHERE LEN(l.p_phl_no) <= 9 AND LEN(l.p_req_id) <= 7 AND LEN(l.p_lab) <= 2
      AND NOT EXISTS (SELECT 1 FROM dbo.phl_phl_no AS p
                      WHERE p.p_lab = l.p_lab AND p.p_req_id = l.p_req_id AND p.p_phl_no = l.p_phl_no);

    -- Changes are compared exactly (a binary collation), so a change only of letter case is copied too.
    SELECT p.p_phl_no, p.p_req_id, p.p_lab, l.p_alt_id, l.p_priority, l.p_comment, l.p_an_no, l.p_group
    INTO #changed
    FROM dbo.phl_phl_no AS p
    JOIN #lims AS l ON l.p_lab = p.p_lab AND l.p_req_id = p.p_req_id AND l.p_phl_no = p.p_phl_no
    WHERE p.p_update_user = 'LIM'
      AND (   ISNULL(p.p_an_no, '')    COLLATE Latin1_General_BIN2 <> ISNULL(l.p_an_no, '')    COLLATE Latin1_General_BIN2
           OR ISNULL(p.p_group, '')    COLLATE Latin1_General_BIN2 <> ISNULL(l.p_group, '')    COLLATE Latin1_General_BIN2
           OR ISNULL(p.p_comment, '')  COLLATE Latin1_General_BIN2 <> ISNULL(l.p_comment, '')  COLLATE Latin1_General_BIN2
           OR ISNULL(p.p_alt_id, '')   COLLATE Latin1_General_BIN2 <> ISNULL(l.p_alt_id, '')   COLLATE Latin1_General_BIN2
           OR ISNULL(p.p_priority, '') COLLATE Latin1_General_BIN2 <> ISNULL(l.p_priority, '') COLLATE Latin1_General_BIN2);

    DECLARE @nNew int = (SELECT COUNT(*) FROM #new), @nChanged int = (SELECT COUNT(*) FROM #changed), @nLong int = (SELECT COUNT(*) FROM #too_long);

    IF @real = 0
    BEGIN
        SELECT N'would add' AS [action], * FROM #new ORDER BY p_req_id, p_phl_no;
        SELECT N'would change' AS [action], * FROM #changed ORDER BY p_req_id, p_phl_no;
        IF @nLong > 0 SELECT N'too long for phl_phl_no, never copied' AS [action], * FROM #too_long ORDER BY p_req_id, p_phl_no;
        PRINT CONCAT(N'Dry run: ', @nNew, N' to add, ', @nChanged, N' to change, ', @nLong, N' too long to copy. Nothing was written.');
        RETURN 0;
    END

    INSERT INTO dbo.phl_phl_no (p_phl_no, p_req_id, p_lab, p_alt_id, p_priority, p_comment, p_update_date, p_update_user, p_an_no, p_group)
    SELECT p_phl_no, p_req_id, p_lab, p_alt_id, p_priority, p_comment, GETDATE(), 'LIM', p_an_no, p_group FROM #new;

    UPDATE p
    SET p.p_alt_id = c.p_alt_id, p.p_priority = c.p_priority, p.p_comment = c.p_comment, p.p_an_no = c.p_an_no, p.p_group = c.p_group,
        p.p_update_date = GETDATE()
    FROM dbo.phl_phl_no AS p
    JOIN #changed AS c ON c.p_lab = p.p_lab AND c.p_req_id = p.p_req_id AND c.p_phl_no = p.p_phl_no
    WHERE p.p_update_user = 'LIM';

    COMMIT TRANSACTION;
    IF @nNew + @nChanged > 0 OR @nLong > 0
        PRINT CONCAT(N'Copied MHL numbers from the LIMS: ', @nNew, N' added, ', @nChanged, N' changed, ', @nLong, N' too long to copy.');
    RETURN 0;
END
GO
-- A dry run now, so the person installing sees what the first real run would do.
EXEC dbo.usp_mhl_copy_lims_mhl_numbers @DryRun = 1;
GO
IF N'$(CreateJob)' = N'1'
BEGIN
    DECLARE @job sysname = N'MHL LIMS - copy MHL numbers to FASDATA', @db sysname = DB_NAME();
    IF EXISTS (SELECT 1 FROM msdb.dbo.sysjobs WHERE name = @job)
        PRINT N'The job "MHL LIMS - copy MHL numbers to FASDATA" already exists; it was left as it is (enabled or not, its owner and its history).';
    ELSE
    BEGIN
        EXEC msdb.dbo.sp_add_job @job_name = @job, @enabled = 0,
            @description = N'Copies the MHL numbers the MHL LIMS makes into phl_phl_no, so Zaphod can find them (MHL LIMS tools/zaphod-bridge). Enable at cutover.';
        EXEC msdb.dbo.sp_add_jobstep @job_name = @job, @step_name = N'Copy MHL numbers from the LIMS', @subsystem = N'TSQL', @database_name = @db,
            @command = N'EXEC dbo.usp_mhl_copy_lims_mhl_numbers @DryRun = 0;';
        EXEC msdb.dbo.sp_add_jobschedule @job_name = @job, @name = N'Every 2 minutes', @enabled = 1,
            @freq_type = 4, @freq_interval = 1, @freq_subday_type = 4, @freq_subday_interval = 2;
        EXEC msdb.dbo.sp_add_jobserver @job_name = @job;
        PRINT N'Job "MHL LIMS - copy MHL numbers to FASDATA" created, disabled. Set its owner and failure alert, then enable it at cutover (README.md).';
    END
END
GO
PRINT N'install-in-fasdata: done.';
GO
SET NOEXEC OFF;
GO
