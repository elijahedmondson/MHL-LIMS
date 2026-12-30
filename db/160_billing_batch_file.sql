/* =============================================================================
   MHL LIMS  -  160_billing_batch_file.sql
   The billing file a released batch produced (the Rpt080 extract), kept exactly as it was sent, so it can be
   downloaded again and checked later even if a request's project or NAS number changes afterwards.
   IDEMPOTENT: safe to run again. deploy_all.sql runs it on a new database; upgrade.sql runs it on an existing one.
   ============================================================================= */
SET NOCOUNT ON;
SET QUOTED_IDENTIFIER ON;
SET ANSI_NULLS ON;
GO
IF COL_LENGTH(N'billing.BillingBatch', N'ExportText') IS NULL ALTER TABLE billing.BillingBatch ADD ExportText nvarchar(max) NULL;
GO
PRINT N'160_billing_batch_file: done.';
GO
