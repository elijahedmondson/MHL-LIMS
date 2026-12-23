/* =============================================================================
   MHL LIMS migration  -  000_support.sql
   Run ONCE in the LIMS development database (after db\deploy_all.sql), before the copy script.
   Creates: the stage schema (raw copies of legacy tables), the issue log, the editable value maps,
   the user-resolution table, side tables that keep legacy fields with no home in the new schema,
   and the placeholder objects the loaders need (system user, legacy price list, legacy section).
   Safe to re-run.
   ============================================================================= */
SET NOCOUNT ON;
SET QUOTED_IDENTIFIER ON;
SET ANSI_NULLS ON;
GO

-- The loaders need the current LIMS schema (db\070 widened the cause-of-death comment to 2,000 characters in December 2026).
IF COL_LENGTH(N'path.PathologyCase', N'CauseOfDeathComment') < 4000
    THROW 50000, N'This database was built from an older db\070 script (cause-of-death comment shorter than 2,000 characters). Rebuild it: Initialize-StageDatabase.ps1 -Recreate.', 1;
GO

IF SCHEMA_ID(N'stage') IS NULL EXEC (N'CREATE SCHEMA stage');
GO

/* Everything the loaders correct, skip or want a person to look at is written here. */
IF OBJECT_ID(N'legacy.LoadIssue') IS NULL
CREATE TABLE legacy.LoadIssue (
    IssueId       int IDENTITY(1,1) NOT NULL CONSTRAINT PK_LoadIssue PRIMARY KEY,
    LoadRunId     int           NULL CONSTRAINT FK_LoadIssue_LoadRun REFERENCES legacy.LoadRun (LoadRunId),
    SourceSystem  nvarchar(10)  NOT NULL,
    SourceTable   nvarchar(128) NOT NULL,
    SourceKey     nvarchar(200) NULL,
    Severity      nvarchar(10)  NOT NULL CONSTRAINT CK_LoadIssue_Severity CHECK (Severity IN (N'INFO', N'CORRECTED', N'SKIPPED', N'REVIEW')),
    IssueCode     nvarchar(50)  NOT NULL,
    Detail        nvarchar(1000) NULL,
    LoggedAt      datetime2(0)  NOT NULL CONSTRAINT DF_LoadIssue_LoggedAt DEFAULT (sysutcdatetime())
);
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_LoadIssue_Code' AND object_id = OBJECT_ID(N'legacy.LoadIssue'))
    CREATE INDEX IX_LoadIssue_Code ON legacy.LoadIssue (IssueCode, Severity) INCLUDE (SourceTable);
GO

/* Editable translation tables. The loaders use these instead of hard-coded guesses.
   MapName  : the legacy value family (see the seed rows below)
   SourceValue : the legacy text, compared case-insensitively after trimming
   TargetValue : the new code; NULL means "no equivalent: leave empty and log a REVIEW issue".
   Pathologists and lab leads should review every row marked as a guess in Notes. */
IF OBJECT_ID(N'legacy.MapValue') IS NULL
CREATE TABLE legacy.MapValue (
    MapName      nvarchar(30)  NOT NULL,
    SourceValue  nvarchar(120) NOT NULL,
    TargetValue  nvarchar(120) NULL,
    Notes        nvarchar(400) NULL,
    CONSTRAINT PK_MapValue PRIMARY KEY (MapName, SourceValue)
);
GO

/* Maps any legacy user token (PHL initials, Zaphod user name, prosector, approver) to sec.AppUser.
   Filled by 100_load_reference.sql; staff can correct rows by hand before the later loads. */
IF OBJECT_ID(N'legacy.UserResolve') IS NULL
CREATE TABLE legacy.UserResolve (
    Token    nvarchar(100) NOT NULL CONSTRAINT PK_UserResolve PRIMARY KEY,
    UserId   int           NOT NULL CONSTRAINT FK_UserResolve_User REFERENCES sec.AppUser (UserId),
    Basis    nvarchar(20)  NOT NULL     -- ADACCOUNT, INITIALS, DISPLAYNAME, PLACEHOLDER, MANUAL
);
GO

/* Legacy request columns that have no column in lims.Request, kept so nothing is lost. */
IF OBJECT_ID(N'legacy.RequestSource') IS NULL
CREATE TABLE legacy.RequestSource (
    RequestId       int           NOT NULL CONSTRAINT PK_RequestSource PRIMARY KEY CONSTRAINT FK_RequestSource_Request REFERENCES lims.Request (RequestId),
    LegacyLab       nchar(2)      NOT NULL,
    LegacyReqId     nvarchar(20)  NOT NULL,
    SourceDb        nvarchar(20)  NOT NULL,        -- PROD or RETIRE
    CenterNo        nvarchar(60)  NULL,            -- r_center_no (Costpoint project)
    ApoNo           nvarchar(40)  NULL,            -- r_apo_no (NAS#, CSAS#, APO#)
    Division        nvarchar(100) NULL,
    InvestigatorNo  int           NULL,
    InvestigatorNameAsEntered nvarchar(120) NULL,  -- the denormalized copy on the request
    PathologistName nvarchar(100) NULL,            -- r_pa_name
    AssignPathologist nvarchar(100) NULL,          -- r_assign_path
    AssignTeam      nvarchar(50)  NULL,            -- r_assign_team ("Contact" on the tracking form)
    WebId           int           NULL,            -- r_web_id (phlrequest.ncifcrf.gov request id)
    EstTurnaround   int           NULL,            -- r_est_turn
    IsDevelopmental bit           NULL,            -- r_dev
    IsProject       bit           NULL,            -- r_project
    Part            nvarchar(50)  NULL,            -- r_part
    AppBudget       decimal(14,2) NULL,
    OdrsBudget      decimal(14,2) NULL,
    Deliverable     nvarchar(500) NULL,
    SpeciesNameAsEntered nvarchar(200) NULL,
    LastUpdatedAt   datetime2(0)  NULL,
    LastUpdatedBy   nvarchar(20)  NULL
);
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_RequestSource_LegacyReqId' AND object_id = OBJECT_ID(N'legacy.RequestSource'))
    CREATE INDEX IX_RequestSource_LegacyReqId ON legacy.RequestSource (LegacyReqId) INCLUDE (LegacyLab);
GO

/* Legacy PHL-number columns with no column in lims.Subject. */
IF OBJECT_ID(N'legacy.SubjectSource') IS NULL
CREATE TABLE legacy.SubjectSource (
    SubjectId     int           NOT NULL CONSTRAINT PK_SubjectSource PRIMARY KEY CONSTRAINT FK_SubjectSource_Subject REFERENCES lims.Subject (SubjectId),
    SourceDb      nvarchar(20)  NOT NULL,
    AcucNo        nvarchar(50)  NULL,            -- p_cenrep_no ("ACUC#")
    ZapNbrAsEntered nvarchar(50) NULL,           -- p_comment (shown as "ZAPNbr" in PHL)
    StudyNoAsEntered nvarchar(50) NULL,          -- p_study_no
    GroupAsEntered   nvarchar(20) NULL,          -- p_group
    LastUpdatedAt datetime2(0)  NULL,
    LastUpdatedBy nvarchar(20)  NULL
);
GO

/* Every Zaphod animal and necropsy/pathology flag that has no column of its own. */
IF OBJECT_ID(N'legacy.AnimalSource') IS NULL
CREATE TABLE legacy.AnimalSource (
    SubjectId           int NOT NULL CONSTRAINT PK_AnimalSource PRIMARY KEY CONSTRAINT FK_AnimalSource_Subject REFERENCES lims.Subject (SubjectId),
    ZapPhlNbr           nvarchar(30) NOT NULL,
    ZapReqNbr           nvarchar(50) NULL,
    Strain              nvarchar(200) NULL,
    BodyWeight          real NULL,
    BodyWeightUnit      nvarchar(50) NULL,       -- tblAnimals.Measurement
    StartDate           datetime NULL,
    AgeDays             int NULL,
    TimeOnTestDays      int NULL,
    ClinicalObservations nvarchar(1024) NULL,
    NecropsyFlag        bit NULL,
    PathologyFlag       bit NULL,
    NoPathologyRequested bit NULL,
    InPathology         bit NULL,
    NecropsyApproved    bit NULL,
    PathologyComplete   bit NULL,
    Locked              bit NULL,
    NecropsyProtocolId  int NULL,
    TrimProtocolId      int NULL,
    MatchBasis          nvarchar(30) NOT NULL    -- how the animal was matched to a PHL number (see 210_load_zaphod_studies.sql)
);
GO

/* Reads a legacy flag that may be stored as bit, int or text (Y/N, True/False, 1/0). NULL stays NULL. */
CREATE OR ALTER FUNCTION legacy.fnBit (@v sql_variant)
RETURNS bit
AS
BEGIN
    DECLARE @t nvarchar(20) = CONVERT(nvarchar(20), @v);
    IF @t IS NULL RETURN NULL;
    SET @t = UPPER(LTRIM(RTRIM(@t)));
    IF @t = N'' RETURN NULL;
    IF @t IN (N'1', N'-1', N'Y', N'YES', N'T', N'TRUE') RETURN 1;
    RETURN 0;
END
GO

/* ---------- placeholder objects the loaders rely on ---------- */
IF NOT EXISTS (SELECT 1 FROM sec.AppUser WHERE AdAccount = N'LEGACY\MIGRATION')
    INSERT INTO sec.AppUser (AdAccount, DisplayName, Initials, IsPathologist, IsActive)
    VALUES (N'LEGACY\MIGRATION', N'Legacy data migration', N'MIG', 0, 0);
IF NOT EXISTS (SELECT 1 FROM sec.AppUser WHERE AdAccount = N'LEGACY\UNKNOWN')
    INSERT INTO sec.AppUser (AdAccount, DisplayName, Initials, IsPathologist, IsActive)
    VALUES (N'LEGACY\UNKNOWN', N'Unknown legacy user', N'UNK', 0, 0);
GO

-- Charges migrated from PHL need a section; the real section is taken from billing.ChargeCodeSection when the
-- code is on a current price list, otherwise this one is used.
IF NOT EXISTS (SELECT 1 FROM ref.ServiceSection WHERE SectionCode = N'LEGACY')
    INSERT INTO ref.ServiceSection (SectionCode, Name, DefaultAreaCode, SortOrder)
    VALUES (N'LEGACY', N'Legacy (migrated, section unknown)', N'OTHER', 99);
GO

-- One retired price list holds every legacy charge: legacy rows keep the price they were charged
-- (phl_charge.c_charge_price), so no historical price list is reconstructed here.
IF NOT EXISTS (SELECT 1 FROM billing.PriceList WHERE Name = N'LEGACY-PHL')
BEGIN
    DECLARE @mig int = (SELECT UserId FROM sec.AppUser WHERE AdAccount = N'LEGACY\MIGRATION');
    INSERT INTO billing.PriceList (Name, EffectiveFrom, EffectiveTo, Status, ApprovedByUserId, ApprovedAt, Notes)
    VALUES (N'LEGACY-PHL', '1990-01-01', '2100-01-01', N'RETIRED', @mig, sysutcdatetime(),
            N'Placeholder for charges migrated from PHL.exe. Each charge line keeps the unit price it was charged at; this list has no items.');
END
GO

/* ---------- seed value maps (GUESSES: review with the pathologists before loading pathology) ---------- */
MERGE legacy.MapValue AS t
USING (VALUES
  -- Zaphod severity text -> ref severity code on path.PathologyDiagnosis (1..5 or P = present)
  -- Zaphod's tblSeverity (December 2026 lookup 16) is minimal 1, mild 2, moderate 3, severe 4, present P: four grades, no "marked".
  (N'SEVERITY', N'minimal',  N'1', N'Zaphod 1 of 4'),
  (N'SEVERITY', N'mild',     N'2', N'Zaphod 2 of 4'),
  (N'SEVERITY', N'moderate', N'3', N'Zaphod 3 of 4'),
  (N'SEVERITY', N'marked',   N'4', N'not in Zaphod; kept for other sources'),
  (N'SEVERITY', N'severe',   N'5', N'Zaphod''s top grade (4 of 4) stays severe, 5 of 5 (the lab, December 2026)'),
  (N'SEVERITY', N'present',  N'P', N'Zaphod P'),
  (N'SEVERITY', N'1', N'1', NULL), (N'SEVERITY', N'2', N'2', NULL), (N'SEVERITY', N'3', N'3', NULL),
  (N'SEVERITY', N'4', N'4', NULL), (N'SEVERITY', N'5', N'5', NULL),
  -- Zaphod neoplasm text -> BEHAVIOR/ORIGIN pair stored as 'BEHAVIOR|ORIGIN'; NONE = not a neoplasm
  -- Zaphod's tblNeoplasm (December 2026 lookup 16) holds exactly: Benign, Malignant without metastasis,
  -- Malignant with metastasis, Metastasis. "With metastasis" is not kept as a separate category (the lab, December 2026):
  -- the primary tumour loads as malignant primary.
  (N'NEOPLASM', N'benign',            N'BENIGN|PRIMARY',        N'Zaphod tblNeoplasm B'),
  (N'NEOPLASM', N'malignant without metastasis', N'MALIGNANT|PRIMARY', N'Zaphod tblNeoplasm MO'),
  (N'NEOPLASM', N'malignant with metastasis',    N'MALIGNANT|PRIMARY', N'Zaphod tblNeoplasm MW: malignant primary; the lab drops the separate category'),
  (N'NEOPLASM', N'metastasis',        N'MALIGNANT|METASTATIC',  N'Zaphod tblNeoplasm Me'),
  (N'NEOPLASM', N'malignant',         N'MALIGNANT|PRIMARY',     N'guess'),
  (N'NEOPLASM', N'malignant primary', N'MALIGNANT|PRIMARY',     N'guess'),
  (N'NEOPLASM', N'malignant metastatic', N'MALIGNANT|METASTATIC', N'guess'),
  (N'NEOPLASM', N'metastatic',        N'MALIGNANT|METASTATIC',  N'guess'),
  (N'NEOPLASM', N'malignant met',     N'MALIGNANT|METASTATIC',  N'guess'),
  (N'NEOPLASM', N'none',              N'NONE',                  N'guess'),
  (N'NEOPLASM', N'not a neoplasm',    N'NONE',                  N'guess'),
  (N'NEOPLASM', N'n/a',               N'NONE',                  N'guess'),
  -- Zaphod pathology organ Finding text -> path.PathologyTissue.Result
  (N'TISSUE_RESULT', N'dx',            N'LESIONS',      N'Zaphod sets Finding = ''Dx'' when diagnoses were entered'),
  (N'TISSUE_RESULT', N'nsl',           N'NSL',          N'guess: no significant lesions'),
  (N'TISSUE_RESULT', N'no significant lesions', N'NSL', N'guess'),
  (N'TISSUE_RESULT', N'not examined',  N'NOT_EXAMINED', N'guess'),
  (N'TISSUE_RESULT', N'not present',   N'NOT_PRESENT',  N'guess'),
  -- Zaphod's own Finding codes (Pathology.vb, and the legend printed by the Animal.rdl report, December 2026). The code's
  -- MEANING is from Zaphod; which LIMS result it becomes is a guess for the pathologists to confirm (open question 115).
  -- A tissue with diagnoses always loads as LESIONS, whatever its code.
  (N'TISSUE_RESULT', N'n',   N'NSL',          N'Zaphod: Normal. LIMS result: guess'),
  (N'TISSUE_RESULT', N'n1',  N'NSL',          N'Zaphod: Normal, unilaterally examined. LIMS result: guess'),
  (N'TISSUE_RESULT', N'dx1', N'LESIONS',      N'Zaphod: diagnoses entered (variant of Dx)'),
  (N'TISSUE_RESULT', N'a',   N'NOT_EXAMINED', N'Zaphod: Autolysis. LIMS result: guess'),
  (N'TISSUE_RESULT', N'u',   N'NOT_EXAMINED', N'Zaphod: Unsuitable for evaluation. LIMS result: guess'),
  (N'TISSUE_RESULT', N'o',   N'NOT_PRESENT',  N'Zaphod: Organ unavailable. LIMS result: guess'),
  (N'TISSUE_RESULT', N'na',  N'NOT_EXAMINED', N'Zaphod: Not applicable. LIMS result: guess'),
  (N'TISSUE_RESULT', N'tw',  N'NOT_EXAMINED', N'Zaphod: In wets but not evaluated. LIMS result: guess'),
  (N'TISSUE_RESULT', N'tb',  N'NOT_EXAMINED', N'Zaphod: In block but not evaluated. LIMS result: guess'),
  (N'TISSUE_RESULT', N'tnc', N'NOT_PRESENT',  N'Zaphod: Tissue not collected. LIMS result: guess'),
  (N'TISSUE_RESULT', N'r',   N'PENDING',      N'Zaphod: Recut requested; always PENDING with the recut flag set, even with diagnoses (230)'),
  -- A tissue with NO finding code: PENDING while the case is open. For a case Zaphod marked complete, this row decides
  -- (PENDING keeps the case from being signed; NOT_EXAMINED or NSL lets it be signed). Guess: NOT_EXAMINED.
  (N'TISSUE_RESULT', N'(blank, case complete)', N'NOT_EXAMINED', N'guess: a completed Zaphod case with a tissue left blank'),
  -- Zaphod's legend text for each code, added in front of the tissue comment so the original wording is kept
  (N'TISSUE_FINDING_LABEL', N'n1',  N'Normal, unilaterally examined', N'Zaphod legend'),
  (N'TISSUE_FINDING_LABEL', N'dx1', N'Unilaterally examined', N'Zaphod legend (Dx1)'),
  (N'TISSUE_FINDING_LABEL', N'a',   N'Autolysis', N'Zaphod legend'),
  (N'TISSUE_FINDING_LABEL', N'u',   N'Unsuitable for evaluation', N'Zaphod legend'),
  (N'TISSUE_FINDING_LABEL', N'o',   N'Organ unavailable', N'Zaphod legend'),
  (N'TISSUE_FINDING_LABEL', N'na',  N'Not applicable', N'Zaphod legend'),
  (N'TISSUE_FINDING_LABEL', N'tw',  N'In wets but not evaluated', N'Zaphod legend'),
  (N'TISSUE_FINDING_LABEL', N'tb',  N'In block but not evaluated', N'Zaphod legend'),
  (N'TISSUE_FINDING_LABEL', N'tnc', N'Tissue not collected', N'Zaphod legend'),
  (N'TISSUE_FINDING_LABEL', N'r',   N'Recut requested', N'Zaphod legend'),
  -- Zaphod organ ids with no organ name -> the LIMS organ they load as (stage.vZapOrgan, 200). Zaphod's organ 0 has no
  -- name; Zaphod offers organ-0 diagnoses in its cause-of-death list (Pathology.vb), and necropsy rows on it are entries
  -- not tied to one organ (second rehearsal: 211 necropsy rows on 210 animals). Guess (open question 118).
  -- An index for the follow-on and PA-copy lookups in 110 and the animal matching in 210 is created above.
  (N'ZAPHOD_ORGAN', N'0', N'General (no organ)', N'guess: Zaphod organ id 0, which has no name'),
  -- Zaphod cause of death that is not a diagnosis recorded on the animal: its diagnosis text, else its organ name
  -- (Zaphod uses pseudo-organs such as "Euthanasia" and "N/A") -> path.PathologyCase.CauseOfDeathKind. Anything not
  -- listed is kept as text in the cause-of-death comment ("Zaphod cause of death: ..."). Guesses (open question 116).
  (N'COD_KIND', N'scheduled sacrifice', N'NOT_APPLICABLE', N'guess'),
  (N'COD_KIND', N'euthanasia', N'NOT_APPLICABLE', N'guess: Zaphod pseudo-organ'),
  (N'COD_KIND', N'n/a', N'NOT_APPLICABLE', N'guess: Zaphod pseudo-organ / term'),
  (N'COD_KIND', N'undetermined', N'UNDETERMINED', N'guess'),
  (N'COD_KIND', N'undetermined, limited tissues submitted', N'UNDETERMINED', N'guess'),
  (N'COD_KIND', N'autolysis precludes determination of cod', N'UNDETERMINED', N'guess'),
  -- Zaphod laterality text (tblPairedOrgans) -> free text kept as is; this row only normalizes known spellings
  (N'LATERALITY', N'left',      N'Left',      NULL),
  (N'LATERALITY', N'right',     N'Right',     NULL),
  (N'LATERALITY', N'bilateral', N'Bilateral', NULL),
  -- PHL species text that should map onto the seeded ref.Species codes
  (N'SPECIES', N'mouse', N'MOUSE', N'guess'), (N'SPECIES', N'mus musculus', N'MOUSE', N'guess'),
  (N'SPECIES', N'rat', N'RAT', N'guess'),     (N'SPECIES', N'human', N'HUMAN', N'guess'),
  -- PHL.exe's species codes (set SPECI, December 2026) -> the LIMS codes in ref.Species
  (N'SPECIES', N'mus', N'MOUSE', N'PHL SPECI'), (N'SPECIES', N'mus x hum', N'PDX', N'PHL SPECI'), (N'SPECIES', N'blt', N'BLT', N'PHL SPECI'),
  (N'SPECIES', N'mus x dog', N'MUSXDOG', N'PHL SPECI'), (N'SPECIES', N'dog', N'DOG', N'PHL SPECI'), (N'SPECIES', N'cat', N'CAT', N'PHL SPECI'),
  (N'SPECIES', N'lion', N'LION', N'PHL SPECI'), (N'SPECIES', N'pig', N'PIG', N'PHL SPECI'), (N'SPECIES', N'rab', N'RABBIT', N'PHL SPECI'),
  (N'SPECIES', N'rm', N'RHESUS', N'PHL SPECI'), (N'SPECIES', N'pm', N'MACAQUE', N'PHL SPECI'), (N'SPECIES', N'agm', N'AGM', N'PHL SPECI'),
  (N'SPECIES', N'sm', N'SOOTY', N'PHL SPECI'), (N'SPECIES', N'pt', N'CHIMP', N'PHL SPECI'), (N'SPECIES', N'fish', N'ZEBRAFISH', N'PHL SPECI'),
  (N'SPECIES', N'frog', N'FROG', N'PHL SPECI'), (N'SPECIES', N'woodchuck', N'WOODCHUCK', N'PHL SPECI'),
  -- PHL request type codes: the LIMS uses PHL.exe's own active codes (December 2026), so no map is needed for them;
  -- 100_load_reference.sql adds the retired types legacy requests used (starred in REQTY), as inactive types.
  -- Zaphod / PHL sex text
  (N'SEX', N'male', N'M', NULL), (N'SEX', N'm', N'M', NULL), (N'SEX', N'female', N'F', NULL), (N'SEX', N'f', N'F', NULL),
  (N'SEX', N'unknown', N'U', NULL), (N'SEX', N'u', N'U', NULL), (N'SEX', N'mixed', N'U', NULL), (N'SEX', N'both', N'U', NULL)
) AS s (MapName, SourceValue, TargetValue, Notes)
ON t.MapName = s.MapName AND t.SourceValue = s.SourceValue
WHEN NOT MATCHED THEN INSERT (MapName, SourceValue, TargetValue, Notes) VALUES (s.MapName, s.SourceValue, s.TargetValue, s.Notes);
GO

PRINT N'Migration support objects ready. Next: scripts\Copy-LegacyToStage.ps1';
GO
