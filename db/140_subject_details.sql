/* =============================================================================
   MHL LIMS  -  140_subject_details.sql
   An animal's details from the investigator's animal list (New request, part 2, December 2026), kept on its
   MHL number: strain, cage card, age, notes, the necropsy date the investigator asked for, and the tissues wanted
   when they differ from the protocol. The request remembers the list's file name.
   IDEMPOTENT: safe to run again. deploy_all.sql runs it on a new database; upgrade.sql runs it on an existing one.
   ============================================================================= */
SET NOCOUNT ON;
SET QUOTED_IDENTIFIER ON;
SET ANSI_NULLS ON;
GO
-- lims.Subject is system-versioned: SQL Server adds each new column to history.Subject as well.
IF COL_LENGTH(N'lims.Subject', N'Strain') IS NULL                ALTER TABLE lims.Subject ADD Strain nvarchar(100) NULL;
IF COL_LENGTH(N'lims.Subject', N'Cage') IS NULL                  ALTER TABLE lims.Subject ADD Cage nvarchar(30) NULL;
IF COL_LENGTH(N'lims.Subject', N'Age') IS NULL                   ALTER TABLE lims.Subject ADD Age nvarchar(30) NULL;
IF COL_LENGTH(N'lims.Subject', N'Notes') IS NULL                 ALTER TABLE lims.Subject ADD Notes nvarchar(500) NULL;
IF COL_LENGTH(N'lims.Subject', N'RequestedNecropsyDate') IS NULL ALTER TABLE lims.Subject ADD RequestedNecropsyDate date NULL;
IF COL_LENGTH(N'lims.Subject', N'TissuesWanted') IS NULL         ALTER TABLE lims.Subject ADD TissuesWanted nvarchar(300) NULL;
GO
IF COL_LENGTH(N'lims.Request', N'AnimalListFile') IS NULL        ALTER TABLE lims.Request ADD AnimalListFile nvarchar(200) NULL;
GO
PRINT N'140_subject_details: done.';
GO
