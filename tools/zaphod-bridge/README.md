# Copying the LIMS's MHL numbers into FASDATA, for Zaphod

> **On hold (31 December 2026).** The lab decided to replace PHL.exe and Zaphod at the same go-live, so Zaphod will never need the LIMS's MHL numbers and this job doesn't need to be installed. It is kept only in case PHL.exe is ever retired before Zaphod.

This is for C&SS. The decision, open question 107: on 30 December 2026 the lab chose option A, because Zaphod can't be rebuilt.

## Why

Zaphod is still used for necropsy and pathology after the LIMS replaces PHL.exe. When staff add an animal, Zaphod looks its MHL number up in `FASDATA.dbo.phl_phl_no` (`Animals.vb`). It takes the request number, the animal number, the ZAP number from `p_comment` and the group from `p_group`. Its server and database names are compiled in, so it can't be pointed anywhere else.

PHL.exe stops adding rows to `phl_phl_no` at cutover, so the MHL numbers the LIMS makes have to be copied there. A SQL Server Agent job does it every two minutes. The LIMS application itself never writes to FASDATA.

## What gets installed

`install-in-fasdata.sql` adds three things to FASDATA:

- **`dbo.mhl_lims_phl_phl_no`**: a synonym for the LIMS's view `zaphod.phl_phl_no` (`db/180_zaphod_bridge.sql`). The view has one row for each MHL number in the LIMS that isn't cancelled. Its columns have the same names, types and lengths as `phl_phl_no`, and it also has `made_in_lims`.
- **`dbo.usp_mhl_copy_lims_mhl_numbers @DryRun bit = 1`**: the copy. Only one copy runs at a time, and each run is a single transaction.
  - It adds each MHL number the LIMS made that `phl_phl_no` doesn't have for that lab and request, marked `p_update_user = 'LIM'`.
  - It updates the rows it added earlier when the LIMS changes the animal number, group, ZAP number, alternate ID or priority.
  - It never changes PHL.exe's rows and never deletes anything.
  - Numbers too long for `phl_phl_no` (MHL number over 9 characters, request number over 7) are never copied. A dry run lists them.
- With `CreateJob = 1`: the Agent job **"MHL LIMS - copy MHL numbers to FASDATA"**. It runs `EXEC dbo.usp_mhl_copy_lims_mhl_numbers @DryRun = 0;` every 2 minutes and is created **disabled**. If the job already exists, the installer leaves it exactly as it is, so re-running the installer (to update the procedure, say) never stops a running job.

## What C&SS needs to decide or check

1. **Where the production LIMS database lives.** The simplest place is FASDATA's server (fr-s-cs-db-05), so the synonym is `[MhlLims].[zaphod].[phl_phl_no]`. If it lives on another server, a linked server on FASDATA's server pointing to it works instead: `[LINKNAME].[MhlLims].[zaphod].[phl_phl_no]`.
2. **The job's owner and permissions.**
   - A sysadmin owner runs the step as the SQL Server Agent service account. A non-sysadmin owner runs it as itself.
   - A non-sysadmin owner needs `EXECUTE` on `dbo.usp_mhl_copy_lims_mhl_numbers` in FASDATA. The procedure and `phl_phl_no` are both owned by dbo, so ownership chaining covers its writes; no direct `INSERT` or `UPDATE` on the table is needed.
   - Whichever account runs the step needs `SELECT` on the LIMS's view. In the LIMS database: `GRANT SELECT ON SCHEMA::zaphod TO [<that account's user>];`. The `zaphod` and `lims` schemas there are both owned by dbo (db/180), so that one grant covers the tables behind the view.
   - Through a linked server, map the job's account to a remote login that has that `SELECT` (`sp_addlinkedsrvlogin`), or use Kerberos delegation.
   - Only the job needs any of this, not the LIMS application or any staff.

   After the job is created, set an owner that won't be disabled (`EXEC msdb.dbo.sp_update_job @job_name = N'MHL LIMS - copy MHL numbers to FASDATA', @owner_login_name = N'…';`) and an operator to e-mail on failure. Running every 2 minutes, it fills Agent's default history of 100 rows per job in under four hours, so raise that limit if C&SS wants a longer history.
3. **Checks on `phl_phl_no` before the first real run.**
   ```sql
   EXEC sp_helpindex N'dbo.phl_phl_no';                                                  -- keys: lab, request, MHL number?
   SELECT name, is_disabled FROM sys.triggers WHERE parent_id = OBJECT_ID(N'dbo.phl_phl_no');
   SELECT name, collation_name FROM sys.columns
   WHERE object_id = OBJECT_ID(N'dbo.phl_phl_no') AND collation_name IS NOT NULL
     AND collation_name <> CONVERT(sysname, DATABASEPROPERTYEX(DB_NAME(), 'Collation'));  -- should return nothing
   SELECT COUNT(*) FROM dbo.phl_phl_no WHERE p_update_user = 'LIM';                        -- should be 0
   ```
   - Any trigger must handle several rows at once: PHL.exe adds rows one at a time, but the copy adds many in one statement.
   - The collation query must return no rows. The copy compares phl_phl_no's columns with the LIMS's values in the database's collation, and a column with its own collation would make every run fail with a collation conflict. The rows it lists would then need `COLLATE DATABASE_DEFAULT` added to the comparisons.
   - The last query must return 0. If a PHL.exe user has the initials code `LIM`, choose another marker before the first run: change `'LIM'` in the procedure and the LIMS's view, and tell the LIMS team.

## Steps

1. **In the test copy first (FASTEST), if it exists.**

   Run:
   ```
   sqlcmd -b -E -S <server> -d FASTEST -i install-in-fasdata.sql -v LimsView="[MhlLims_App].[zaphod].[phl_phl_no]" CreateJob="0"
   ```

   The script ends with a dry run. Then run `EXEC dbo.usp_mhl_copy_lims_mhl_numbers @DryRun = 0;` once and look at the rows marked `'LIM'`.
2. **In FASDATA, before cutover.** Run it with `-d FASDATA`, the production `LimsView` and `CreateJob="1"`. The job is created disabled. Running `EXEC dbo.usp_mhl_copy_lims_mhl_numbers;` shows what the first run would do and writes nothing.
3. **At cutover**, once PHL.exe is read-only, enable the job.

The installer refuses to run in any database other than FASDATA or `FASTEST…`. FASRETIRE has a `phl_phl_no` of the same shape, so this matters.

## Watching it

- The LIMS's **Zaphod page → "Check MHL numbers"** reads FASDATA and shows two things:
  - how many rows the job has copied and when it last added or updated one;
  - which MHL numbers the LIMS made recently (on requests with a study) that `phl_phl_no` doesn't have yet.

  With the job running, that list should never hold anything older than a few minutes.
- The job's history in SQL Server Agent.

## Undoing it

- Disable or delete the job.
- Every row the job added has `p_update_user = 'LIM'`, so those rows can be listed, or removed if that's ever needed.
- To remove the objects: `DROP PROCEDURE dbo.usp_mhl_copy_lims_mhl_numbers; DROP SYNONYM dbo.mhl_lims_phl_phl_no;`.
