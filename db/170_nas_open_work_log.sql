/* =============================================================================
   MHL LIMS  -  170_nas_open_work_log.sql
   The NAS open-work import log (lims.NasExportImport), as the LIMS uses it (Charges and billing part 3):
     NotInLims   rows of MHL's open work for NAS requests the LIMS does not have yet (shown, never added: NAS's feed
                 adds MHL's NAS requests from nas_information)
     FileSha256  the SHA-256 of the file imported, so the exact file can be recognized later
   In production Added is always 0 (the import never adds a NAS request) and Closed counts the rows NAS shows as
   finished or cancelled (the LIMS does not close NAS requests itself; the feed's completion or cancellation date does).
   IDEMPOTENT: safe to run again. deploy_all.sql runs it on a new database; upgrade.sql runs it on an existing one.
   ============================================================================= */
SET NOCOUNT ON;
SET QUOTED_IDENTIFIER ON;
SET ANSI_NULLS ON;
GO
IF COL_LENGTH(N'lims.NasExportImport', N'NotInLims') IS NULL
    ALTER TABLE lims.NasExportImport ADD NotInLims int NOT NULL CONSTRAINT DF_NasExportImport_NotInLims DEFAULT (0);
GO
IF COL_LENGTH(N'lims.NasExportImport', N'FileSha256') IS NULL
    ALTER TABLE lims.NasExportImport ADD FileSha256 char(64) NULL;
GO
PRINT N'170_nas_open_work_log: done.';
GO
