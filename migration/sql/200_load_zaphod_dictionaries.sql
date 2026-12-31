/* =============================================================================
   MHL LIMS migration  -  200_load_zaphod_dictionaries.sql   (Zaphod side)
   Zaphod's organs, diagnoses, small dictionaries and necropsy and trim protocols -> ref.*, path.NecropsyProtocol* and
   path.TrimProtocol*.
     * ref.Organ: the organ NAME is the code. Existing rows with the same name keep their data and get
       LegacyZaphodOrganId filled in.
     * ref.Diagnosis: Zaphod lists diagnoses per organ (the same term can exist for several organs), the new
       dictionary has one row per term, linked to its organs through ref.DiagnosisOrgan. IsNeoplasm is taken from
       Zaphod's Code column: Np, HN and Hx (hematopoietic neoplasms) are neoplasms; see the note below and open
       questions 21 and 28.
     * Small dictionaries (sites, morphology, shape, color, consistency, fate, condition, distribution,
       laterality): terms are added if missing, never changed.
     * Necropsy protocols with their description, date, approval and steps (fixative and freeze by name, weigh,
       measure, description); trim protocols with their blocks (db/190_protocols.sql). Each organ's sex comes from
       tblOrgans.Sex. Rows loaded by an earlier run of this script get the columns added since filled in.
     * Zaphod organ ids with no name (organ 0) get a name from legacy.MapValue ZAPHOD_ORGAN (stage.vZapOrgan, used by
       200, 220 and 230), loaded as an inactive organ. Zaphod offers organ-0 diagnoses only in its cause-of-death list
       (Pathology.vb LoadCauseOfDeathCombobox), so they are tied to that placeholder organ, not made general.
       Protocol steps on organ 0 are not loaded (their wording has no column yet; counted in PROTOCOL_STEP_WITHOUT_ORGAN).
   Needs: 100_load_reference.sql, Zaphod stage tables.
   ============================================================================= */
SET NOCOUNT ON;
SET XACT_ABORT ON;
SET QUOTED_IDENTIFIER ON;
SET ANSI_NULLS ON;
GO

-- Zaphod organ id -> LIMS organ name: Zaphod's own name, else the ZAPHOD_ORGAN map (for organ 0, which has no name).
CREATE OR ALTER VIEW stage.vZapOrgan
AS
SELECT CAST(z.OrganID AS int) AS OrganID,
       COALESCE(LEFT(NULLIF(LTRIM(RTRIM(z.Organ)), N''), 40),
                (SELECT LEFT(m.TargetValue, 40) FROM legacy.MapValue AS m
                 WHERE m.MapName = N'ZAPHOD_ORGAN' AND m.SourceValue = CAST(CAST(z.OrganID AS int) AS nvarchar(20)))) AS OrganCode,
       CAST(CASE WHEN NULLIF(LTRIM(RTRIM(z.Organ)), N'') IS NULL THEN 1 ELSE 0 END AS bit) AS NameFromMap
FROM stage.ZAP_tblOrgans AS z;
GO

DECLARE @run int;
DECLARE @cOrgan int = 0, @cDiag int = 0, @cDiagOrgan int = 0, @cTerm int = 0, @cProt int = 0, @cStep int = 0, @cTrim int = 0, @cTrimOrgan int = 0;
INSERT INTO legacy.LoadRun (SourceSystem, Notes) VALUES (N'ZAPHOD', N'200_load_zaphod_dictionaries.sql');
SET @run = SCOPE_IDENTITY();

BEGIN TRY
    BEGIN TRANSACTION;

    /* ---- organs ---- */
    UPDATE o SET LegacyZaphodOrganId = z.OrganID
    FROM ref.Organ AS o
    JOIN (SELECT OrganCode AS Name, MIN(OrganID) AS OrganID FROM stage.vZapOrgan WHERE OrganCode IS NOT NULL GROUP BY OrganCode) AS z
      ON z.Name = o.OrganCode
    WHERE o.LegacyZaphodOrganId IS NULL;

    INSERT INTO ref.Organ (OrganCode, IsPaired, SortOrder, LegacyZaphodOrganId, IsActive)
    SELECT z.Name, 0, 0, z.OrganID, z.IsActive              -- IsPaired unknown: set from the paired-organ list in the admin screen
    FROM (SELECT OrganCode AS Name, MIN(OrganID) AS OrganID,
                 MAX(CASE WHEN NameFromMap = 1 THEN 0 ELSE 1 END) AS IsActive          -- a mapped placeholder (organ 0) is inactive
          FROM stage.vZapOrgan WHERE OrganCode IS NOT NULL GROUP BY OrganCode) AS z
    WHERE NOT EXISTS (SELECT 1 FROM ref.Organ AS o WHERE o.OrganCode = z.Name);
    SET @cOrgan = @@ROWCOUNT;

    -- An organ only one sex has (Zaphod tblOrgans.Sex): a trim protocol leaves it out for the other sex.
    UPDATE o SET Sex = UPPER(LTRIM(RTRIM(z.Sex)))
    FROM ref.Organ AS o
    JOIN stage.ZAP_tblOrgans AS z ON CAST(z.OrganID AS int) = o.LegacyZaphodOrganId
    WHERE o.Sex = N'N' AND UPPER(LTRIM(RTRIM(z.Sex))) IN (N'M', N'F');

    DELETE FROM legacy.LoadIssue WHERE SourceSystem = N'ZAPHOD' AND IssueCode = N'ORGAN_WITHOUT_NAME';
    INSERT INTO legacy.LoadIssue (LoadRunId, SourceSystem, SourceTable, SourceKey, Severity, IssueCode, Detail)
    SELECT @run, N'ZAPHOD', N'tblOrgans', CAST(v.OrganID AS nvarchar(20)),
           CASE WHEN v.OrganCode IS NULL THEN N'SKIPPED' ELSE N'REVIEW' END, N'ORGAN_WITHOUT_NAME',
           CASE WHEN v.OrganCode IS NULL THEN N'Zaphod organ with no name and no ZAPHOD_ORGAN map row; necropsy and pathology rows on it are not loaded.'
                ELSE CONCAT(N'Zaphod organ with no name, loaded as "', v.OrganCode, N'" (legacy.MapValue ZAPHOD_ORGAN; open question 118).') END
    FROM stage.vZapOrgan AS v WHERE v.NameFromMap = 1;

    /* ---- diagnoses: one per term; organs through ref.DiagnosisOrgan ----
       tblDiagnosis.Code (char(2)) is what Zaphod asks for when the diagnosis is entered (Organs.vb ValidateCode,
       AvailableDiagnoses.vb): 'Gr' severity + distribution, 'Np' neoplasm type (tblNeoplasm), 'HN' extent (tblHN:
       Disseminated / Localized), 'Hx' only the side of a paired organ (used for hematopoietic neoplasm in an organ), blank nothing. Neoplasms (lookups 16, 17 and 25,
       December 2026): 'Np'; 'HN', the hematopoietic neoplasm of the animal (lymphoma, leukemia, histiocytic sarcoma ...);
       and 'Hx', "Hematopoietic neoplasm" in each organ it involves, which stays a hematopoietic neoplasm (the lab).
       'N' is kept in case older rows hold it. The HN extent is not migrated (the lab: it can be removed). */
    INSERT INTO ref.Diagnosis (Term, IsNeoplasm, IsGeneral, LegacyZaphodDiagnosisId, IsActive)
    SELECT t.Term,
           CASE WHEN MAX(CASE WHEN UPPER(t.Code) IN (N'NP', N'N', N'HN', N'HX') THEN 1 ELSE 0 END) = 1 THEN 1 ELSE 0 END,
           0, MIN(t.DiagnosisId), 1
    FROM (SELECT LEFT(NULLIF(LTRIM(RTRIM(zd.Diagnosis)), N''), 120) AS Term, NULLIF(LTRIM(RTRIM(zd.Code)), N'') AS Code,
                 CAST(zd.DiagnosisID AS int) AS DiagnosisId
          FROM stage.ZAP_tblDiagnosis AS zd) AS t
    WHERE t.Term IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ref.Diagnosis AS d WHERE d.Term = t.Term)
    GROUP BY t.Term;
    SET @cDiag = @@ROWCOUNT;

    -- terms that were already in ref.Diagnosis (for example the starter dictionary) get their Zaphod id too
    UPDATE d SET LegacyZaphodDiagnosisId = z.MinId
    FROM ref.Diagnosis AS d
    JOIN (SELECT LEFT(NULLIF(LTRIM(RTRIM(Diagnosis)), N''), 120) AS Term, MIN(CAST(DiagnosisID AS int)) AS MinId
          FROM stage.ZAP_tblDiagnosis GROUP BY LEFT(NULLIF(LTRIM(RTRIM(Diagnosis)), N''), 120)) AS z ON z.Term = d.Term
    WHERE d.LegacyZaphodDiagnosisId IS NULL;

    INSERT INTO legacy.LoadIssue (LoadRunId, SourceSystem, SourceTable, SourceKey, Severity, IssueCode, Detail)
    SELECT @run, N'ZAPHOD', N'tblDiagnosis', CAST(DiagnosisID AS nvarchar(20)), N'SKIPPED', N'DIAGNOSIS_BLANK_TERM',
           N'Zaphod diagnosis with no text; not loaded. Any pathology diagnosis that uses it will be reported as not loaded.'
    FROM stage.ZAP_tblDiagnosis WHERE NULLIF(LTRIM(RTRIM(Diagnosis)), N'') IS NULL;

    -- one Zaphod diagnosis id -> one ref.Diagnosis
    INSERT INTO legacy.IdCrosswalk (SourceSystem, SourceTable, SourceKey, TargetTable, TargetId, LoadRunId)
    SELECT N'ZAPHOD', N'tblDiagnosis', CAST(z.DiagnosisID AS nvarchar(20)), N'ref.Diagnosis', d.DiagnosisId, @run
    FROM stage.ZAP_tblDiagnosis AS z
    JOIN ref.Diagnosis AS d ON d.Term = LEFT(NULLIF(LTRIM(RTRIM(z.Diagnosis)), N''), 120)
    WHERE NOT EXISTS (SELECT 1 FROM legacy.IdCrosswalk AS x WHERE x.SourceSystem = N'ZAPHOD' AND x.SourceTable = N'tblDiagnosis' AND x.SourceKey = CAST(z.DiagnosisID AS nvarchar(20)));

    INSERT INTO ref.DiagnosisOrgan (DiagnosisId, OrganCode)
    SELECT DISTINCT d.DiagnosisId, o.OrganCode
    FROM stage.ZAP_tblDiagnosis AS z
    JOIN ref.Diagnosis AS d ON d.Term = LEFT(NULLIF(LTRIM(RTRIM(z.Diagnosis)), N''), 120)
    JOIN stage.vZapOrgan AS zo ON zo.OrganID = z.OrganID
    JOIN ref.Organ AS o ON o.OrganCode = zo.OrganCode
    WHERE NOT EXISTS (SELECT 1 FROM ref.DiagnosisOrgan AS x WHERE x.DiagnosisId = d.DiagnosisId AND x.OrganCode = o.OrganCode);
    SET @cDiagOrgan = @@ROWCOUNT;

    /* ---- small dictionaries ---- */
    INSERT INTO ref.DictionaryTerm (DictionaryCode, Term, SortOrder, IsActive)
    SELECT s.DictionaryCode, s.Term, 0, 1
    FROM (
        SELECT N'NECROPSY_SITE' AS DictionaryCode, LEFT(NULLIF(LTRIM(RTRIM([Site])), N''), 60) AS Term FROM stage.ZAP_tblSite
        UNION SELECT N'MORPHOLOGY',   LEFT(NULLIF(LTRIM(RTRIM(Morphology)), N''), 60)   FROM stage.ZAP_tblMorphology
        UNION SELECT N'SHAPE',        LEFT(NULLIF(LTRIM(RTRIM(Shape)), N''), 60)        FROM stage.ZAP_tblShape
        UNION SELECT N'COLOR',        LEFT(NULLIF(LTRIM(RTRIM(Color)), N''), 60)        FROM stage.ZAP_tblColor
        UNION SELECT N'CONSISTENCY',  LEFT(NULLIF(LTRIM(RTRIM(Consistency)), N''), 60)  FROM stage.ZAP_tblConsistency
        UNION SELECT N'FATE',         LEFT(NULLIF(LTRIM(RTRIM(Fate)), N''), 60)         FROM stage.ZAP_tblFate
        UNION SELECT N'CONDITION',    LEFT(NULLIF(LTRIM(RTRIM([Condition])), N''), 60)  FROM stage.ZAP_tblCondition
        UNION SELECT N'DISTRIBUTION', LEFT(NULLIF(LTRIM(RTRIM(Distribution)), N''), 60) FROM stage.ZAP_tblDistribution
        UNION SELECT N'LATERALITY',   LEFT(NULLIF(LTRIM(RTRIM(PairedOrgans)), N''), 60) FROM stage.ZAP_tblPairedOrgans
    ) AS s
    WHERE s.Term IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM ref.DictionaryTerm AS d WHERE d.DictionaryCode = s.DictionaryCode AND d.Term = s.Term);
    SET @cTerm = @@ROWCOUNT;

    /* ---- necropsy protocols ---- */
    UPDATE p SET LegacyZaphodProtocolId = z.ProtocolId
    FROM path.NecropsyProtocol AS p
    JOIN (SELECT LEFT(LTRIM(RTRIM(ProtocolName)), 100) AS Name, MIN(CAST(ProtocolID AS int)) AS ProtocolId
          FROM stage.ZAP_tblNecropsyProtocols WHERE NULLIF(LTRIM(RTRIM(ProtocolName)), N'') IS NOT NULL GROUP BY LEFT(LTRIM(RTRIM(ProtocolName)), 100)) AS z
      ON z.Name = p.Name
    WHERE p.LegacyZaphodProtocolId IS NULL;

    INSERT INTO path.NecropsyProtocol (Name, Description, ProtocolDate, WeighAnimal, Instructions, IsApproved, ApprovedBy, ApprovedOn, IsActive, LegacyZaphodProtocolId)
    SELECT LEFT(LTRIM(RTRIM(z.ProtocolName)), 100),
           LEFT(NULLIF(LTRIM(RTRIM(z.Description)), N''), 500),
           CAST(z.ProtocolDate AS date),
           COALESCE(legacy.fnBit(z.WeighAnimal), 1),
           LEFT(NULLIF(LTRIM(RTRIM(z.GeneralInstructions)), N''), 2000),
           COALESCE(legacy.fnBit(z.Approved), 0),
           LEFT(NULLIF(LTRIM(RTRIM(z.ApprovedBy)), N''), 100),
           CAST(z.DateApproved AS date),
           CASE WHEN COALESCE(legacy.fnBit(z.Obsolete), 0) = 1 THEN 0 ELSE 1 END,
           CAST(z.ProtocolID AS int)
    FROM (SELECT s.*, ROW_NUMBER() OVER (PARTITION BY LEFT(LTRIM(RTRIM(s.ProtocolName)), 100) ORDER BY s.ProtocolID) AS rn FROM stage.ZAP_tblNecropsyProtocols AS s
          WHERE NULLIF(LTRIM(RTRIM(s.ProtocolName)), N'') IS NOT NULL) AS z
    WHERE z.rn = 1 AND NOT EXISTS (SELECT 1 FROM path.NecropsyProtocol AS p WHERE p.Name = LEFT(LTRIM(RTRIM(z.ProtocolName)), 100));
    SET @cProt = @@ROWCOUNT;

    -- protocols loaded by an earlier run: the columns db/190 added. That run put the description after the general
    -- instructions; it moves to its own column (only where the instructions are still exactly as that run wrote them).
    UPDATE p SET Instructions = CASE WHEN p.Description IS NULL AND p.Instructions =
                                         LEFT(NULLIF(CONCAT(LTRIM(RTRIM(z.GeneralInstructions)), CASE WHEN NULLIF(LTRIM(RTRIM(z.Description)), N'') IS NOT NULL
                                              THEN CONCAT(CHAR(13), CHAR(10), LTRIM(RTRIM(z.Description))) END), N''), 2000)
                                    THEN LEFT(NULLIF(LTRIM(RTRIM(z.GeneralInstructions)), N''), 2000) ELSE p.Instructions END,
                 Description  = COALESCE(p.Description, LEFT(NULLIF(LTRIM(RTRIM(z.Description)), N''), 500)),
                 ProtocolDate = COALESCE(p.ProtocolDate, CAST(z.ProtocolDate AS date)),
                 ApprovedBy   = CASE WHEN p.IsApproved = 1 THEN COALESCE(p.ApprovedBy, LEFT(NULLIF(LTRIM(RTRIM(z.ApprovedBy)), N''), 100)) ELSE p.ApprovedBy END,
                 ApprovedOn   = CASE WHEN p.IsApproved = 1 THEN COALESCE(p.ApprovedOn, CAST(z.DateApproved AS date)) ELSE p.ApprovedOn END
    FROM path.NecropsyProtocol AS p
    JOIN stage.ZAP_tblNecropsyProtocols AS z ON CAST(z.ProtocolID AS int) = p.LegacyZaphodProtocolId;

    INSERT INTO legacy.LoadIssue (LoadRunId, SourceSystem, SourceTable, SourceKey, Severity, IssueCode, Detail)
    SELECT @run, N'ZAPHOD', N'tblNecropsyProtocols', CAST(s.ProtocolID AS nvarchar(20)), N'REVIEW', N'PROTOCOL_NAME_DUPLICATE',
           N'Another Zaphod protocol has the same name; only the lowest id was loaded. Animals using this protocol id are attached to that one.'
    FROM (SELECT x.*, ROW_NUMBER() OVER (PARTITION BY LEFT(LTRIM(RTRIM(x.ProtocolName)), 100) ORDER BY x.ProtocolID) AS rn FROM stage.ZAP_tblNecropsyProtocols AS x
          WHERE NULLIF(LTRIM(RTRIM(x.ProtocolName)), N'') IS NOT NULL) AS s
    WHERE s.rn > 1;

    -- protocol id (Zaphod) -> protocol (LIMS), including the duplicates above
    INSERT INTO legacy.IdCrosswalk (SourceSystem, SourceTable, SourceKey, TargetTable, TargetId, LoadRunId)
    SELECT N'ZAPHOD', N'tblNecropsyProtocols', CAST(z.ProtocolID AS nvarchar(20)), N'path.NecropsyProtocol', p.ProtocolId, @run
    FROM stage.ZAP_tblNecropsyProtocols AS z
    JOIN path.NecropsyProtocol AS p ON p.Name = LEFT(LTRIM(RTRIM(z.ProtocolName)), 100)
    WHERE NOT EXISTS (SELECT 1 FROM legacy.IdCrosswalk AS x WHERE x.SourceSystem = N'ZAPHOD' AND x.SourceTable = N'tblNecropsyProtocols' AND x.SourceKey = CAST(z.ProtocolID AS nvarchar(20)));

    -- the steps, with the fixative and freeze by name
    DROP TABLE IF EXISTS #steps;
    SELECT CAST(s.ProtocolID AS int) AS ProtocolID, CAST(s.OrganID AS int) AS OrganID,
           COALESCE(legacy.fnBit(s.WeighOrgan), 0) AS WeighOrgan, COALESCE(legacy.fnBit(s.MeasureOrgan), 0) AS MeasureOrgan,
           LEFT(NULLIF(LTRIM(RTRIM(f.Fixative)), N''), 50) AS Fixative, LEFT(NULLIF(LTRIM(RTRIM(fr.Freeze)), N''), 25) AS Freeze,
           LEFT(NULLIF(LTRIM(RTRIM(s.Description)), N''), 1000) AS Description,
           ROW_NUMBER() OVER (PARTITION BY s.ProtocolID ORDER BY s.Sequence, s.OrganID, s.ProtocolStepID) AS Seq
    INTO #steps
    FROM stage.ZAP_tblNecropsyProtocolSteps AS s
    LEFT JOIN stage.ZAP_tblFixative AS f ON CAST(f.FixativeID AS int) = CAST(s.FixativeID AS int)
    LEFT JOIN stage.ZAP_tblFreeze AS fr ON CAST(fr.FreezeID AS int) = CAST(s.FreezeID AS int);

    INSERT INTO path.NecropsyProtocolOrgan (ProtocolId, Sequence, OrganCode, Fixative, Freeze, WeighOrgan, MeasureOrgan, Description, DefaultBlock)
    SELECT x.TargetId, st.Seq, o.OrganCode, st.Fixative, st.Freeze, st.WeighOrgan, st.MeasureOrgan, st.Description, NULL
    FROM #steps AS st
    JOIN legacy.IdCrosswalk AS x ON x.SourceSystem = N'ZAPHOD' AND x.SourceTable = N'tblNecropsyProtocols' AND x.SourceKey = CAST(st.ProtocolID AS nvarchar(20))
    JOIN stage.vZapOrgan AS zo ON zo.OrganID = st.OrganID AND zo.NameFromMap = 0       -- steps on nameless organ 0: not loaded
    JOIN ref.Organ AS o ON o.OrganCode = zo.OrganCode
    WHERE NOT EXISTS (SELECT 1 FROM path.NecropsyProtocolOrgan AS e WHERE e.ProtocolId = x.TargetId)    -- never touch a protocol that already has steps
      AND x.TargetId IN (SELECT ProtocolId FROM path.NecropsyProtocol WHERE LegacyZaphodProtocolId = CAST(st.ProtocolID AS int));
    SET @cStep = @@ROWCOUNT;

    -- steps loaded by an earlier run: the columns db/190 added (matched by protocol and step number, as loaded)
    UPDATE e SET Fixative = st.Fixative, Freeze = st.Freeze, MeasureOrgan = st.MeasureOrgan, Description = st.Description
    FROM path.NecropsyProtocolOrgan AS e
    JOIN path.NecropsyProtocol AS p ON p.ProtocolId = e.ProtocolId
    JOIN #steps AS st ON st.ProtocolID = p.LegacyZaphodProtocolId AND st.Seq = e.Sequence
    JOIN stage.vZapOrgan AS zo ON zo.OrganID = st.OrganID AND zo.OrganCode = e.OrganCode
    WHERE e.Fixative IS NULL AND e.Freeze IS NULL AND e.Description IS NULL AND e.MeasureOrgan = 0
      AND (st.Fixative IS NOT NULL OR st.Freeze IS NOT NULL OR st.Description IS NOT NULL OR st.MeasureOrgan = 1);

    /* ---- trim protocols (which block each organ goes in) ---- */
    UPDATE t SET LegacyZaphodProtocolId = z.ProtocolId
    FROM path.TrimProtocol AS t
    JOIN (SELECT LEFT(LTRIM(RTRIM(ProtocolName)), 100) AS Name, MIN(CAST(ProtocolID AS int)) AS ProtocolId
          FROM stage.ZAP_tblTrimProtocols WHERE NULLIF(LTRIM(RTRIM(ProtocolName)), N'') IS NOT NULL GROUP BY LEFT(LTRIM(RTRIM(ProtocolName)), 100)) AS z
      ON z.Name = t.Name
    WHERE t.LegacyZaphodProtocolId IS NULL;

    INSERT INTO path.TrimProtocol (Name, Description, ProtocolDate, Instructions, IsApproved, ApprovedBy, ApprovedOn, IsActive, LegacyZaphodProtocolId)
    SELECT LEFT(LTRIM(RTRIM(z.ProtocolName)), 100),
           LEFT(NULLIF(LTRIM(RTRIM(z.Description)), N''), 500),
           CAST(z.ProtocolDate AS date),
           LEFT(NULLIF(LTRIM(RTRIM(z.GeneralInstructions)), N''), 2000),
           COALESCE(legacy.fnBit(z.Approved), 0),
           LEFT(NULLIF(LTRIM(RTRIM(z.ApprovedBy)), N''), 100),
           CAST(z.DateApproved AS date),
           CASE WHEN COALESCE(legacy.fnBit(z.Obsolete), 0) = 1 THEN 0 ELSE 1 END,
           CAST(z.ProtocolID AS int)
    FROM (SELECT s.*, ROW_NUMBER() OVER (PARTITION BY LEFT(LTRIM(RTRIM(s.ProtocolName)), 100) ORDER BY s.ProtocolID) AS rn FROM stage.ZAP_tblTrimProtocols AS s
          WHERE NULLIF(LTRIM(RTRIM(s.ProtocolName)), N'') IS NOT NULL) AS z
    WHERE z.rn = 1 AND NOT EXISTS (SELECT 1 FROM path.TrimProtocol AS t WHERE t.Name = LEFT(LTRIM(RTRIM(z.ProtocolName)), 100));
    SET @cTrim = @@ROWCOUNT;

    INSERT INTO legacy.LoadIssue (LoadRunId, SourceSystem, SourceTable, SourceKey, Severity, IssueCode, Detail)
    SELECT @run, N'ZAPHOD', N'tblTrimProtocols', CAST(s.ProtocolID AS nvarchar(20)), N'REVIEW', N'TRIM_PROTOCOL_NAME_DUPLICATE',
           N'Another Zaphod trim protocol has the same name; only the lowest id was loaded. Studies using this protocol id are attached to that one.'
    FROM (SELECT x.*, ROW_NUMBER() OVER (PARTITION BY LEFT(LTRIM(RTRIM(x.ProtocolName)), 100) ORDER BY x.ProtocolID) AS rn FROM stage.ZAP_tblTrimProtocols AS x
          WHERE NULLIF(LTRIM(RTRIM(x.ProtocolName)), N'') IS NOT NULL) AS s
    WHERE s.rn > 1 AND NOT EXISTS (SELECT 1 FROM legacy.LoadIssue AS i WHERE i.IssueCode = N'TRIM_PROTOCOL_NAME_DUPLICATE' AND i.SourceKey = CAST(s.ProtocolID AS nvarchar(20)));

    INSERT INTO legacy.IdCrosswalk (SourceSystem, SourceTable, SourceKey, TargetTable, TargetId, LoadRunId)
    SELECT N'ZAPHOD', N'tblTrimProtocols', CAST(z.ProtocolID AS nvarchar(20)), N'path.TrimProtocol', t.TrimProtocolId, @run
    FROM stage.ZAP_tblTrimProtocols AS z
    JOIN path.TrimProtocol AS t ON t.Name = LEFT(LTRIM(RTRIM(z.ProtocolName)), 100)
    WHERE NOT EXISTS (SELECT 1 FROM legacy.IdCrosswalk AS x WHERE x.SourceSystem = N'ZAPHOD' AND x.SourceTable = N'tblTrimProtocols' AND x.SourceKey = CAST(z.ProtocolID AS nvarchar(20)));

    -- blocks: organ 0 (no organ) and rows with no block number are not loaded; the organ's sex is the row's sex
    INSERT INTO path.TrimProtocolOrgan (TrimProtocolId, Sequence, BlockNumber, OrganCode, Sex, Description)
    SELECT x.TargetId, tr.Seq, tr.Block, o.OrganCode, o.Sex, tr.Description
    FROM (SELECT CAST(t.ProtocolID AS int) AS ProtocolID, CAST(t.OrganID AS int) AS OrganID, LEFT(NULLIF(LTRIM(RTRIM(t.BlockNbr)), N''), 10) AS Block,
                 LEFT(NULLIF(LTRIM(RTRIM(t.Description)), N''), 1000) AS Description,
                 ROW_NUMBER() OVER (PARTITION BY t.ProtocolID ORDER BY t.TrimOrganID) AS Seq
          FROM stage.ZAP_tblTrimOrgans AS t) AS tr
    JOIN legacy.IdCrosswalk AS x ON x.SourceSystem = N'ZAPHOD' AND x.SourceTable = N'tblTrimProtocols' AND x.SourceKey = CAST(tr.ProtocolID AS nvarchar(20))
    JOIN stage.vZapOrgan AS zo ON zo.OrganID = tr.OrganID AND zo.NameFromMap = 0
    JOIN ref.Organ AS o ON o.OrganCode = zo.OrganCode
    WHERE tr.Block IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM path.TrimProtocolOrgan AS e WHERE e.TrimProtocolId = x.TargetId)   -- never touch a protocol that already has blocks
      AND x.TargetId IN (SELECT TrimProtocolId FROM path.TrimProtocol WHERE LegacyZaphodProtocolId = tr.ProtocolID);
    SET @cTrimOrgan = @@ROWCOUNT;

    DELETE FROM legacy.LoadIssue WHERE SourceSystem = N'ZAPHOD' AND IssueCode IN (N'TRIM_BLOCK_NOT_LOADED', N'TRIM_PROTOCOL_KEPT_EXISTING');
    INSERT INTO legacy.LoadIssue (LoadRunId, SourceSystem, SourceTable, Severity, IssueCode, Detail)
    SELECT @run, N'ZAPHOD', N'tblTrimOrgans', N'INFO', N'TRIM_BLOCK_NOT_LOADED',
           CONCAT(COUNT(*), N' trim protocol rows on Zaphod organ 0 (no organ) or with no block number were not loaded. They stay in the stage table.')
    FROM stage.ZAP_tblTrimOrgans AS t
    LEFT JOIN stage.vZapOrgan AS zo ON zo.OrganID = CAST(t.OrganID AS int)
    WHERE NULLIF(LTRIM(RTRIM(t.BlockNbr)), N'') IS NULL OR zo.NameFromMap = 1
    HAVING COUNT(*) > 0;
    -- A Zaphod trim protocol whose name matched one made by db/190 from the seeded protocols keeps that one's blocks.
    INSERT INTO legacy.LoadIssue (LoadRunId, SourceSystem, SourceTable, SourceKey, Severity, IssueCode, Detail)
    SELECT @run, N'ZAPHOD', N'tblTrimProtocols', CAST(t.LegacyZaphodProtocolId AS nvarchar(20)), N'REVIEW', N'TRIM_PROTOCOL_KEPT_EXISTING',
           CONCAT(N'Zaphod trim protocol "', t.Name, N'" matched a placeholder made from the seeded necropsy protocols; its blocks were kept, not Zaphod''s. Replace them by hand.')
    FROM path.TrimProtocol AS t
    WHERE t.LegacyZaphodProtocolId IS NOT NULL AND t.Description = N'Made from the blocks on the necropsy protocol of the same name.';

    DELETE FROM legacy.LoadIssue WHERE SourceSystem = N'ZAPHOD' AND IssueCode = N'PROTOCOL_STEP_WITHOUT_ORGAN';
    INSERT INTO legacy.LoadIssue (LoadRunId, SourceSystem, SourceTable, Severity, IssueCode, Detail)
    SELECT @run, N'ZAPHOD', N'tblNecropsyProtocolSteps', N'INFO', N'PROTOCOL_STEP_WITHOUT_ORGAN',
           CONCAT(COUNT(*), N' necropsy protocol steps on Zaphod organ 0 (no organ) were not loaded: the LIMS protocol has organs only, and the step wording has no column yet. They stay in the stage table.')
    FROM stage.ZAP_tblNecropsyProtocolSteps AS s
    JOIN stage.vZapOrgan AS zo ON zo.OrganID = s.OrganID AND zo.NameFromMap = 1
    HAVING COUNT(*) > 0;

    COMMIT TRANSACTION;

    UPDATE legacy.LoadRun SET Status = N'SUCCEEDED', FinishedAt = sysutcdatetime(),
           RowCountsJson = CONCAT(N'{"organs":', @cOrgan, N',"diagnoses":', @cDiag, N',"diagnosisOrgans":', @cDiagOrgan, N',"dictionaryTerms":', @cTerm,
                                  N',"necropsyProtocols":', @cProt, N',"protocolSteps":', @cStep, N',"trimProtocols":', @cTrim, N',"trimBlocks":', @cTrimOrgan, N'}')
     WHERE LoadRunId = @run;
    PRINT CONCAT(N'200_load_zaphod_dictionaries done. Organs ', @cOrgan, N', diagnoses ', @cDiag, N', terms ', @cTerm, N', protocols ', @cProt, N' (steps ', @cStep, N'), trim protocols ', @cTrim, N' (blocks ', @cTrimOrgan, N')');
END TRY
BEGIN CATCH
    IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
    UPDATE legacy.LoadRun SET Status = N'FAILED', FinishedAt = sysutcdatetime(), Notes = LEFT(CONCAT(Notes, N': ', ERROR_MESSAGE()), 4000) WHERE LoadRunId = @run;
    THROW;
END CATCH
GO
