/* =============================================================================
   MHL LIMS  -  copy-new-mhl-numbers-to-fasdata.sql   (for C&SS: option A of open question 107)

   While Zaphod is still used, it looks each MHL number up in FASDATA's dbo.phl_phl_no. After cutover PHL.exe no
   longer adds rows there, so the MHL numbers the LIMS makes must be copied in for Zaphod to find them. This script
   copies them from the LIMS's view zaphod.phl_phl_no (db/180_zaphod_bridge.sql). It is meant to be run by C&SS, who
   own FASDATA, every few minutes: as a SQL Server Agent job, use an Operating system (CmdExec) step that runs the
   sqlcmd line below (a T-SQL step cannot read the sqlcmd variables). The LIMS application itself never writes to FASDATA.

   What it does, in FASDATA:
     1. Adds each MHL number the LIMS made (made_in_lims = 1) that phl_phl_no does not have for that lab and request.
        Rows it adds are marked p_update_user = 'LIM'.
     2. Brings rows it added earlier ('LIM') up to date when the LIMS changes the animal number, group, ZAP number,
        alternate ID or priority. Rows PHL.exe wrote are never changed.
   Nothing is deleted.

   Run in SQLCMD mode, in FASDATA, on the server that holds both databases (or through a linked server: change the
   four-part name below):
     sqlcmd -b -S <server> -d FASDATA -E -i copy-new-mhl-numbers-to-fasdata.sql -v LimsDatabase="MhlLims" DryRun="1"
   Both variables must be given (sqlcmd stops if one is missing; in SSMS's SQLCMD mode add your own :setvar lines).
   DryRun = 1 only lists what it would add and change; DryRun = 0 makes the changes, in one transaction. MHL numbers
   longer than FASDATA's 9 characters, or request numbers longer than 7, are listed and never copied.
   Comparisons use FASDATA's collation (COLLATE DATABASE_DEFAULT), so the two databases may differ.
   Before the first real run, C&SS should confirm phl_phl_no's keys and triggers (open question 107).
   ============================================================================= */
:on error exit
SET NOCOUNT ON;
SET XACT_ABORT ON;
GO
-- Everything is one batch, so the check below stops it all (FASRETIRE has a phl_phl_no of the same shape).
IF DB_NAME() <> N'FASDATA' AND DB_NAME() NOT LIKE N'FASTEST%'
BEGIN
    RAISERROR(N'Run this in FASDATA (or the FASTEST test copy). Nothing was done.', 16, 1);
    RETURN;
END
DECLARE @dry bit = $(DryRun);
DROP TABLE IF EXISTS #new, #changed, #too_long;

SELECT v.p_phl_no, v.p_req_id, v.p_lab
INTO #too_long
FROM [$(LimsDatabase)].zaphod.phl_phl_no AS v
WHERE v.made_in_lims = 1 AND (LEN(v.p_phl_no) > 9 OR LEN(v.p_req_id) > 7);

SELECT DISTINCT v.p_phl_no, v.p_req_id, v.p_lab, v.p_alt_id, v.p_priority, v.p_comment, v.p_an_no, v.p_group
INTO #new
FROM [$(LimsDatabase)].zaphod.phl_phl_no AS v
WHERE v.made_in_lims = 1 AND LEN(v.p_phl_no) <= 9 AND LEN(v.p_req_id) <= 7
  AND NOT EXISTS (SELECT 1 FROM dbo.phl_phl_no AS p
                  WHERE p.p_lab = v.p_lab COLLATE DATABASE_DEFAULT AND p.p_req_id = v.p_req_id COLLATE DATABASE_DEFAULT
                    AND p.p_phl_no = v.p_phl_no COLLATE DATABASE_DEFAULT);

SELECT p.p_phl_no, p.p_req_id, p.p_lab, v.p_alt_id, v.p_priority, v.p_comment, v.p_an_no, v.p_group
INTO #changed
FROM dbo.phl_phl_no AS p
JOIN [$(LimsDatabase)].zaphod.phl_phl_no AS v
  ON v.p_lab COLLATE DATABASE_DEFAULT = p.p_lab AND v.p_req_id COLLATE DATABASE_DEFAULT = p.p_req_id
 AND v.p_phl_no COLLATE DATABASE_DEFAULT = p.p_phl_no AND v.made_in_lims = 1
WHERE p.p_update_user = 'LIM'
  AND (   ISNULL(p.p_an_no, '')    <> ISNULL(v.p_an_no, '') COLLATE DATABASE_DEFAULT
       OR ISNULL(p.p_group, '')    <> ISNULL(v.p_group, '') COLLATE DATABASE_DEFAULT
       OR ISNULL(p.p_comment, '')  <> ISNULL(v.p_comment, '') COLLATE DATABASE_DEFAULT
       OR ISNULL(p.p_alt_id, '')   <> ISNULL(v.p_alt_id, '') COLLATE DATABASE_DEFAULT
       OR ISNULL(p.p_priority, '') <> ISNULL(v.p_priority, '') COLLATE DATABASE_DEFAULT);

DECLARE @nNew int = (SELECT COUNT(*) FROM #new), @nChanged int = (SELECT COUNT(*) FROM #changed), @nLong int = (SELECT COUNT(*) FROM #too_long);
IF @nLong > 0
BEGIN
    SELECT N'too long for FASDATA, not copied' AS [action], * FROM #too_long ORDER BY p_req_id, p_phl_no;
    PRINT CONCAT(@nLong, N' MHL or request numbers are longer than FASDATA allows and were not copied.');
END
IF @dry = 1
BEGIN
    SELECT N'would add' AS [action], * FROM #new ORDER BY p_req_id, p_phl_no;
    SELECT N'would change' AS [action], * FROM #changed ORDER BY p_req_id, p_phl_no;
    PRINT CONCAT(N'Dry run: ', @nNew, N' to add, ', @nChanged, N' to change. Nothing was written.');
    RETURN;
END

BEGIN TRANSACTION;
INSERT INTO dbo.phl_phl_no (p_phl_no, p_req_id, p_lab, p_alt_id, p_priority, p_comment, p_update_date, p_update_user, p_an_no, p_group)
SELECT p_phl_no, p_req_id, p_lab, p_alt_id, p_priority, p_comment, GETDATE(), 'LIM', p_an_no, p_group FROM #new;
DECLARE @added int = @@ROWCOUNT;

UPDATE p
SET p.p_alt_id = c.p_alt_id, p.p_priority = c.p_priority, p.p_comment = c.p_comment, p.p_an_no = c.p_an_no, p.p_group = c.p_group,
    p.p_update_date = GETDATE()
FROM dbo.phl_phl_no AS p
JOIN #changed AS c ON c.p_lab COLLATE DATABASE_DEFAULT = p.p_lab AND c.p_req_id COLLATE DATABASE_DEFAULT = p.p_req_id
                   AND c.p_phl_no COLLATE DATABASE_DEFAULT = p.p_phl_no
WHERE p.p_update_user = 'LIM';
DECLARE @changed int = @@ROWCOUNT;
COMMIT TRANSACTION;

PRINT CONCAT(N'Copied MHL numbers from the LIMS: ', @added, N' added, ', @changed, N' changed.');
GO
