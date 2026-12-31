/* =============================================================================
   MHL LIMS  -  upgrade.sql
   Brings an existing database up to date with the schema scripts added after it was built. Every script listed
   here is IDEMPOTENT (it checks before it changes anything), so this can be run any number of times.
   migration\scripts\Initialize-StageDatabase.ps1 runs it on every run against a database that already has the
   LIMS schema. A new schema change: write a new numbered idempotent script, and add it to BOTH deploy_all.sql and
   this file.
   ============================================================================= */
:on error exit
:setvar DbPath "."
SET QUOTED_IDENTIFIER ON;
SET ANSI_NULLS ON;
GO
:r $(DbPath)\140_subject_details.sql
:r $(DbPath)\150_request_assigned_to.sql
:r $(DbPath)\160_billing_batch_file.sql
:r $(DbPath)\170_nas_open_work_log.sql
:r $(DbPath)\180_zaphod_bridge.sql
:r $(DbPath)\190_protocols.sql
PRINT N'MHL LIMS schema upgrades applied.';
