/* =============================================================================
   MHL LIMS  -  190_protocols.sql   (Replace Zaphod, part 1: studies and protocols)
   Necropsy and trim protocols as Zaphod keeps them (tblNecropsyProtocols + tblNecropsyProtocolSteps, tblTrimProtocols +
   tblTrimOrgans) and as the pilot shows them (pilot/core/protocols.mjs):
     * path.NecropsyProtocol: description, date, who approved it and when, what is collected at every necropsy
       (bloodwork with its tubes, tail snip, cytology, biohazard disposal), and a row version for safe editing.
     * path.NecropsyProtocolOrgan: each step's fixative, freeze, whether the organ is measured, and its description.
     * path.TrimProtocol, path.TrimProtocolOrgan: which block each organ goes in, and for which sex.
     * lims.Study.TrimProtocolId (Zaphod tblStudies.TrimProtocolID), and ref.Organ.Sex (Zaphod tblOrgans.Sex: N, M, F).
   A necropsy protocol seeded with default blocks (db/120) gets a trim protocol of the same name made from them.
   IDEMPOTENT: safe to run again. deploy_all.sql runs it on a new database; upgrade.sql runs it on an existing one.
   ============================================================================= */
SET NOCOUNT ON;
SET QUOTED_IDENTIFIER ON;
SET ANSI_NULLS ON;
GO
IF COL_LENGTH(N'ref.Organ', N'Sex') IS NULL
    ALTER TABLE ref.Organ ADD Sex nchar(1) NOT NULL CONSTRAINT DF_Organ_Sex DEFAULT (N'N') CONSTRAINT CK_Organ_Sex CHECK (Sex IN (N'N', N'M', N'F'));
GO
IF COL_LENGTH(N'path.NecropsyProtocol', N'Description') IS NULL ALTER TABLE path.NecropsyProtocol ADD Description nvarchar(500) NULL;
IF COL_LENGTH(N'path.NecropsyProtocol', N'ProtocolDate') IS NULL ALTER TABLE path.NecropsyProtocol ADD ProtocolDate date NULL;
IF COL_LENGTH(N'path.NecropsyProtocol', N'ApprovedBy') IS NULL ALTER TABLE path.NecropsyProtocol ADD ApprovedBy nvarchar(100) NULL;
IF COL_LENGTH(N'path.NecropsyProtocol', N'ApprovedOn') IS NULL ALTER TABLE path.NecropsyProtocol ADD ApprovedOn date NULL;
IF COL_LENGTH(N'path.NecropsyProtocol', N'CollectCbc') IS NULL
    ALTER TABLE path.NecropsyProtocol ADD CollectCbc bit NOT NULL CONSTRAINT DF_NecropsyProtocol_CollectCbc DEFAULT (0);
IF COL_LENGTH(N'path.NecropsyProtocol', N'CbcTube') IS NULL ALTER TABLE path.NecropsyProtocol ADD CbcTube nvarchar(60) NULL;
IF COL_LENGTH(N'path.NecropsyProtocol', N'CollectChemistry') IS NULL
    ALTER TABLE path.NecropsyProtocol ADD CollectChemistry bit NOT NULL CONSTRAINT DF_NecropsyProtocol_CollectChemistry DEFAULT (0);
IF COL_LENGTH(N'path.NecropsyProtocol', N'ChemistryTube') IS NULL ALTER TABLE path.NecropsyProtocol ADD ChemistryTube nvarchar(60) NULL;
IF COL_LENGTH(N'path.NecropsyProtocol', N'CollectOtherBlood') IS NULL
    ALTER TABLE path.NecropsyProtocol ADD CollectOtherBlood bit NOT NULL CONSTRAINT DF_NecropsyProtocol_CollectOtherBlood DEFAULT (0);
IF COL_LENGTH(N'path.NecropsyProtocol', N'OtherBloodTest') IS NULL ALTER TABLE path.NecropsyProtocol ADD OtherBloodTest nvarchar(80) NULL;
IF COL_LENGTH(N'path.NecropsyProtocol', N'OtherBloodTube') IS NULL ALTER TABLE path.NecropsyProtocol ADD OtherBloodTube nvarchar(60) NULL;
IF COL_LENGTH(N'path.NecropsyProtocol', N'CollectTailSnip') IS NULL
    ALTER TABLE path.NecropsyProtocol ADD CollectTailSnip bit NOT NULL CONSTRAINT DF_NecropsyProtocol_CollectTailSnip DEFAULT (0);
IF COL_LENGTH(N'path.NecropsyProtocol', N'CollectCytology') IS NULL
    ALTER TABLE path.NecropsyProtocol ADD CollectCytology bit NOT NULL CONSTRAINT DF_NecropsyProtocol_CollectCytology DEFAULT (0);
IF COL_LENGTH(N'path.NecropsyProtocol', N'BiohazardDisposal') IS NULL
    ALTER TABLE path.NecropsyProtocol ADD BiohazardDisposal bit NOT NULL CONSTRAINT DF_NecropsyProtocol_BiohazardDisposal DEFAULT (0);
IF COL_LENGTH(N'path.NecropsyProtocol', N'RowVer') IS NULL ALTER TABLE path.NecropsyProtocol ADD RowVer rowversion NOT NULL;
GO
IF COL_LENGTH(N'path.NecropsyProtocolOrgan', N'Fixative') IS NULL ALTER TABLE path.NecropsyProtocolOrgan ADD Fixative nvarchar(50) NULL;
IF COL_LENGTH(N'path.NecropsyProtocolOrgan', N'Freeze') IS NULL ALTER TABLE path.NecropsyProtocolOrgan ADD Freeze nvarchar(25) NULL;
IF COL_LENGTH(N'path.NecropsyProtocolOrgan', N'MeasureOrgan') IS NULL
    ALTER TABLE path.NecropsyProtocolOrgan ADD MeasureOrgan bit NOT NULL CONSTRAINT DF_NecropsyProtocolOrgan_Measure DEFAULT (0);
IF COL_LENGTH(N'path.NecropsyProtocolOrgan', N'Description') IS NULL ALTER TABLE path.NecropsyProtocolOrgan ADD Description nvarchar(1000) NULL;
GO
IF OBJECT_ID(N'path.TrimProtocol', N'U') IS NULL
CREATE TABLE path.TrimProtocol (
    TrimProtocolId  int IDENTITY(1,1) NOT NULL CONSTRAINT PK_TrimProtocol PRIMARY KEY,
    Name            nvarchar(100)  NOT NULL CONSTRAINT UQ_TrimProtocol_Name UNIQUE,
    Description     nvarchar(500)  NULL,
    ProtocolDate    date           NULL,
    Instructions    nvarchar(2000) NULL,
    IsApproved      bit            NOT NULL CONSTRAINT DF_TrimProtocol_IsApproved DEFAULT (0),
    ApprovedBy      nvarchar(100)  NULL,
    ApprovedOn      date           NULL,
    IsActive        bit            NOT NULL CONSTRAINT DF_TrimProtocol_IsActive DEFAULT (1),
    LegacyZaphodProtocolId int     NULL,
    RowVer          rowversion     NOT NULL
);
GO
IF OBJECT_ID(N'path.TrimProtocolOrgan', N'U') IS NULL
CREATE TABLE path.TrimProtocolOrgan (
    TrimProtocolId  int            NOT NULL CONSTRAINT FK_TrimProtocolOrgan_Protocol REFERENCES path.TrimProtocol (TrimProtocolId),
    Sequence        int            NOT NULL,
    BlockNumber     nvarchar(10)   NOT NULL,
    OrganCode       nvarchar(40)   NOT NULL CONSTRAINT FK_TrimProtocolOrgan_Organ REFERENCES ref.Organ (OrganCode),
    Sex             nchar(1)       NOT NULL CONSTRAINT DF_TrimProtocolOrgan_Sex DEFAULT (N'N') CONSTRAINT CK_TrimProtocolOrgan_Sex CHECK (Sex IN (N'N', N'M', N'F')),
    Description     nvarchar(1000) NULL,
    CONSTRAINT PK_TrimProtocolOrgan PRIMARY KEY (TrimProtocolId, Sequence)
);
GO
IF COL_LENGTH(N'lims.Study', N'TrimProtocolId') IS NULL
    ALTER TABLE lims.Study ADD TrimProtocolId int NULL CONSTRAINT FK_Study_TrimProtocol REFERENCES path.TrimProtocol (TrimProtocolId);
GO
-- The seeded necropsy protocols (db/120) carry each organ's block: make the matching trim protocols, as the pilot does.
-- Only on the first run (no trim protocol at all yet), so a renamed or emptied one is never made again.
IF NOT EXISTS (SELECT 1 FROM path.TrimProtocol)
BEGIN
INSERT INTO path.TrimProtocol (Name, Description, IsApproved, IsActive)
SELECT p.Name, N'Made from the blocks on the necropsy protocol of the same name.', 0, p.IsActive
FROM path.NecropsyProtocol AS p
WHERE p.LegacyZaphodProtocolId IS NULL
  AND EXISTS (SELECT 1 FROM path.NecropsyProtocolOrgan AS o WHERE o.ProtocolId = p.ProtocolId AND NULLIF(LTRIM(RTRIM(o.DefaultBlock)), N'') IS NOT NULL)
  AND NOT EXISTS (SELECT 1 FROM path.TrimProtocol AS t WHERE t.Name = p.Name);
INSERT INTO path.TrimProtocolOrgan (TrimProtocolId, Sequence, BlockNumber, OrganCode, Sex)
SELECT t.TrimProtocolId, ROW_NUMBER() OVER (PARTITION BY t.TrimProtocolId ORDER BY o.Sequence), LEFT(LTRIM(RTRIM(o.DefaultBlock)), 10), o.OrganCode, N'N'
FROM path.TrimProtocol AS t
JOIN path.NecropsyProtocol AS p ON p.Name = t.Name AND p.LegacyZaphodProtocolId IS NULL
JOIN path.NecropsyProtocolOrgan AS o ON o.ProtocolId = p.ProtocolId AND NULLIF(LTRIM(RTRIM(o.DefaultBlock)), N'') IS NOT NULL
WHERE t.LegacyZaphodProtocolId IS NULL
  AND NOT EXISTS (SELECT 1 FROM path.TrimProtocolOrgan AS x WHERE x.TrimProtocolId = t.TrimProtocolId);
END
GO
PRINT N'190_protocols: done.';
GO
