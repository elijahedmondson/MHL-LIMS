/* =============================================================================
   MHL LIMS migration  -  235_sign_pathology_cases.sql   (Zaphod side)
   Signs out migrated pathology cases that Zaphod itself had completed. Signed cases are locked (triggers) and get a
   frozen path.PathologyReportVersion, so this step is deliberately conservative and can be run again after problems
   have been fixed. A case is signed only when ALL of these hold:
     1. Zaphod's PathologyComplete flag is set for the animal;
     2. Zaphod recorded a completion date (tblPathologyHeaders.DateCompleted);
     3. everything loaded: tissue and diagnosis counts equal the Zaphod counts, every gross finding Zaphod
        correlated is correlated (Zaphod may tie one finding to several diagnoses; the LIMS keeps one, so findings
        are counted, not pairs), no tissue is still PENDING, no diagnosis has a neoplasm or severity word that
        legacy.MapValue could not translate, a cause of death that Zaphod recorded was carried over (linked to a
        diagnosis, given a kind, or kept as words in the comment by 230), the case has at least one tissue and at
        least one tissue read (no significant lesions, or lesions: the LIMS refuses to sign a case with none), and the
        completion date is plausible (1990 or later, not in the future).
   Whatever Zaphod did not record is NOT invented:
     * Signed by = the LEGACY\MIGRATION user (Zaphod keeps no signer per case); the study's pathologist stays on the
       case as its pathologist. The report snapshot says so ("signerBasis").
     * Signed at = Zaphod's DateCompleted.
   Cases that are complete in Zaphod but blocked are listed in legacy.LoadIssue as SIGN_BLOCKED, with the reasons.
   The frozen report is a reconstructed snapshot (format "migrated-from-zaphod-v1"), not the original printed report.
   Needs: 230_load_zaphod_pathology.sql.
   ============================================================================= */
SET NOCOUNT ON;
SET XACT_ABORT ON;
SET QUOTED_IDENTIFIER ON;
SET ANSI_NULLS ON;
GO

DECLARE @run int;
DECLARE @cSigned int = 0, @cBlocked int = 0;
DECLARE @t0 datetime2(0) = SYSDATETIME(), @msg nvarchar(400);   -- progress lines (RAISERROR ... WITH NOWAIT shows them at once)
INSERT INTO legacy.LoadRun (SourceSystem, Notes) VALUES (N'ZAPHOD', N'235_sign_pathology_cases.sql');
SET @run = SCOPE_IDENTITY();

BEGIN TRY
    DROP TABLE IF EXISTS #C, #StT, #StD, #StC, #Unm, #LdT, #LdD, #LdC, #AnimalDone;
    BEGIN TRANSACTION;

    DECLARE @mig int = (SELECT UserId FROM sec.AppUser WHERE AdAccount = N'LEGACY\MIGRATION');
    IF @mig IS NULL THROW 50901, N'Run 000_support.sql first (migration user missing).', 1;

    -- these issues describe the current state, so earlier rows are replaced
    DELETE FROM legacy.LoadIssue WHERE SourceSystem = N'ZAPHOD' AND IssueCode = N'SIGN_BLOCKED';

    -- counts grouped once per table (per-case subqueries over the stage tables do not scale to the full load)
    SELECT CAST(UPPER(LTRIM(RTRIM(o.PHLNbr))) AS nvarchar(200)) AS PhlKey, COUNT(*) AS N
    INTO #StT FROM stage.ZAP_tblPathologyOrgans AS o GROUP BY UPPER(LTRIM(RTRIM(o.PHLNbr)));
    SELECT CAST(UPPER(LTRIM(RTRIM(o.PHLNbr))) AS nvarchar(200)) AS PhlKey, COUNT(*) AS N
    INTO #StD FROM stage.ZAP_tblPathologyOrgans AS o JOIN stage.ZAP_tblPathologyDiagnoses AS d ON d.PathologyOrganID = o.PathologyOrganID
    GROUP BY UPPER(LTRIM(RTRIM(o.PHLNbr)));
    -- correlated gross findings; a correlation whose finding row is missing (or has no necropsy finding) counts on its own, so it blocks
    SELECT CAST(UPPER(LTRIM(RTRIM(o.PHLNbr))) AS nvarchar(200)) AS PhlKey,
           COUNT(DISTINCT COALESCE(CAST(pf.NecropsyFindingID AS nvarchar(30)), CONCAT(N'missing:', cr.PathologyFindingId))) AS N
    INTO #StC
    FROM stage.ZAP_tblPathologyOrgans AS o JOIN stage.ZAP_tblPathologyDiagnoses AS d ON d.PathologyOrganID = o.PathologyOrganID
      JOIN stage.ZAP_tblPathologyCorrelation AS cr ON cr.PathologyDiagnosisID = d.PathologyDiagnosisID
      LEFT JOIN stage.ZAP_tblPathologyFindings AS pf ON pf.PathologyFindingID = cr.PathologyFindingId
    GROUP BY UPPER(LTRIM(RTRIM(o.PHLNbr)));
    SELECT CAST(UPPER(LTRIM(RTRIM(o.PHLNbr))) AS nvarchar(200)) AS PhlKey, COUNT(*) AS N
    INTO #Unm
    FROM stage.ZAP_tblPathologyOrgans AS o
    JOIN stage.ZAP_tblPathologyDiagnoses AS d ON d.PathologyOrganID = o.PathologyOrganID
    JOIN legacy.IdCrosswalk AS dc ON dc.SourceSystem = N'ZAPHOD' AND dc.SourceTable = N'tblPathologyDiagnoses' AND dc.SourceKey = CAST(d.PathologyDiagnosisID AS nvarchar(20))
    JOIN path.PathologyDiagnosis AS p ON p.DiagnosisEntryId = dc.TargetId
    LEFT JOIN stage.ZAP_tblNeoplasm AS ne ON ne.NeoplasmID = d.NeoplasmID
    LEFT JOIN legacy.MapValue AS nm ON nm.MapName = N'NEOPLASM' AND nm.SourceValue = LTRIM(RTRIM(ne.Neoplasm))
    LEFT JOIN stage.ZAP_tblSeverity AS sv ON sv.SeverityID = d.SeverityID
    LEFT JOIN legacy.MapValue AS sm ON sm.MapName = N'SEVERITY' AND sm.SourceValue = LTRIM(RTRIM(sv.Severity))
    WHERE (NULLIF(LTRIM(RTRIM(ne.Neoplasm)), N'') IS NOT NULL AND nm.TargetValue IS NULL)
       OR (p.IsNeoplasm = 0 AND NULLIF(LTRIM(RTRIM(sv.Severity)), N'') IS NOT NULL AND sm.TargetValue IS NULL)
    GROUP BY UPPER(LTRIM(RTRIM(o.PHLNbr)));
    SELECT t.PathologyCaseId, COUNT(*) AS Tissues,
           SUM(CASE WHEN t.Result IN (N'NSL', N'LESIONS') THEN 1 ELSE 0 END) AS ReadT,
           SUM(CASE WHEN t.Result = N'PENDING' THEN 1 ELSE 0 END) AS PendingT
    INTO #LdT FROM path.PathologyTissue AS t GROUP BY t.PathologyCaseId;
    SELECT t.PathologyCaseId, COUNT(*) AS N
    INTO #LdD FROM path.PathologyDiagnosis AS d JOIN path.PathologyTissue AS t ON t.PathologyTissueId = d.PathologyTissueId GROUP BY t.PathologyCaseId;
    SELECT t2.PathologyCaseId, COUNT(*) AS N
    INTO #LdC FROM path.PathologyCorrelation AS c2 JOIN path.PathologyDiagnosis AS d2 ON d2.DiagnosisEntryId = c2.DiagnosisEntryId
      JOIN path.PathologyTissue AS t2 ON t2.PathologyTissueId = d2.PathologyTissueId GROUP BY t2.PathologyCaseId;
    CREATE CLUSTERED INDEX IX_StT ON #StT (PhlKey);
    CREATE CLUSTERED INDEX IX_StD ON #StD (PhlKey);
    CREATE CLUSTERED INDEX IX_StC ON #StC (PhlKey);
    CREATE CLUSTERED INDEX IX_Unm ON #Unm (PhlKey);
    CREATE CLUSTERED INDEX IX_LdT ON #LdT (PathologyCaseId);
    CREATE CLUSTERED INDEX IX_LdD ON #LdD (PathologyCaseId);
    CREATE CLUSTERED INDEX IX_LdC ON #LdC (PathologyCaseId);
    -- Zaphod's "pathology complete" flag per animal, worked out once (legacy.fnBit is a scalar function)
    SELECT CAST(UPPER(LTRIM(RTRIM(PHLNbr))) AS nvarchar(200)) AS PhlKey, MAX(CASE WHEN legacy.fnBit(PathologyComplete) = 1 THEN 1 ELSE 0 END) AS PathologyComplete
    INTO #AnimalDone FROM stage.ZAP_tblAnimals GROUP BY UPPER(LTRIM(RTRIM(PHLNbr)));
    CREATE UNIQUE CLUSTERED INDEX IX_AnimalDone ON #AnimalDone (PhlKey);
    SET @msg = CONCAT(N'   235: counts ready (', DATEDIFF(second, @t0, SYSDATETIME()), N' s)'); RAISERROR(@msg, 0, 1) WITH NOWAIT;

    SELECT x.PathologyCaseId, x.PhlNo, x.CompletedAt, x.ZaphodComplete,
           x.StageTissues, x.LoadedTissues, x.StageDiagnoses, x.LoadedDiagnoses, x.StageCorrelations, x.LoadedCorrelations, x.CodUnlinked, x.PendingTissues, x.UnmappedDiagnoses,
           x.ReadTissues,
           CAST(CASE WHEN x.ZaphodComplete = 1 AND x.CompletedAt IS NOT NULL
                      AND x.StageTissues = x.LoadedTissues AND x.LoadedTissues > 0 AND x.ReadTissues > 0 AND x.StageDiagnoses = x.LoadedDiagnoses
                      AND x.StageCorrelations = x.LoadedCorrelations AND x.CodUnlinked = 0
                      AND x.PendingTissues = 0 AND x.UnmappedDiagnoses = 0 THEN 1 ELSE 0 END AS bit) AS Eligible
    INTO #C
    FROM (
        SELECT pc.PathologyCaseId, cx.SourceKey AS PhlNo,
               CASE WHEN h.DateCompleted >= '1990-01-01' AND h.DateCompleted <= SYSDATETIME() THEN CAST(h.DateCompleted AS datetime2(0)) END AS CompletedAt,
               COALESCE(an.PathologyComplete, 0) AS ZaphodComplete,
               COALESCE(st.N, 0) AS StageTissues,
               COALESCE(lt.Tissues, 0) AS LoadedTissues,
               COALESCE(lt.ReadT, 0) AS ReadTissues,
               COALESCE(sd.N, 0) AS StageDiagnoses,
               COALESCE(ld.N, 0) AS LoadedDiagnoses,
               COALESCE(sc.N, 0) AS StageCorrelations,
               COALESCE(lc.N, 0) AS LoadedCorrelations,
               CAST(CASE WHEN (h.CauseOfDeathID > 0 OR h.CODOrganID > 0)                 -- Zaphod stores 0 for none
                          AND pc.CauseOfDeathDiagnosisEntryId IS NULL AND pc.CauseOfDeathKind IS NULL
                          AND (pc.CauseOfDeathComment IS NULL OR pc.CauseOfDeathComment NOT LIKE N'Zaphod cause of death:%')
                         THEN 1 ELSE 0 END AS bit) AS CodUnlinked,
               COALESCE(lt.PendingT, 0) AS PendingTissues,
               COALESCE(um.N, 0) AS UnmappedDiagnoses
        FROM path.PathologyCase AS pc
        JOIN legacy.IdCrosswalk AS cx ON cx.SourceSystem = N'ZAPHOD' AND cx.SourceTable = N'tblPathologyHeaders' AND cx.TargetId = pc.PathologyCaseId
        JOIN (SELECT hh.*, ROW_NUMBER() OVER (PARTITION BY UPPER(LTRIM(RTRIM(hh.PHLNbr))) ORDER BY hh.DateUpdated DESC, hh.PHLNbr) AS rn
              FROM stage.ZAP_tblPathologyHeaders AS hh) AS h ON UPPER(LTRIM(RTRIM(h.PHLNbr))) = cx.SourceKey AND h.rn = 1
        LEFT JOIN #AnimalDone AS an ON an.PhlKey = cx.SourceKey
        LEFT JOIN #StT AS st ON st.PhlKey = cx.SourceKey
        LEFT JOIN #StD AS sd ON sd.PhlKey = cx.SourceKey
        LEFT JOIN #StC AS sc ON sc.PhlKey = cx.SourceKey
        LEFT JOIN #Unm AS um ON um.PhlKey = cx.SourceKey
        LEFT JOIN #LdT AS lt ON lt.PathologyCaseId = pc.PathologyCaseId
        LEFT JOIN #LdD AS ld ON ld.PathologyCaseId = pc.PathologyCaseId
        LEFT JOIN #LdC AS lc ON lc.PathologyCaseId = pc.PathologyCaseId
        WHERE pc.Status = N'DRAFT'
    ) AS x
    WHERE x.ZaphodComplete = 1;      -- only cases Zaphod itself had completed are candidates

    INSERT INTO legacy.LoadIssue (LoadRunId, SourceSystem, SourceTable, SourceKey, Severity, IssueCode, Detail)
    SELECT @run, N'ZAPHOD', N'tblPathologyHeaders', c.PhlNo, N'REVIEW', N'SIGN_BLOCKED',
           CONCAT_WS(N'; ',
                     CASE WHEN c.CompletedAt IS NULL THEN N'Zaphod has no usable completion date (missing, before 1990, or in the future)' END,
                     CASE WHEN c.LoadedTissues = 0 THEN N'no tissues loaded' END,
                     CASE WHEN c.LoadedTissues > 0 AND c.ReadTissues = 0 THEN N'no tissue read (every tissue not examined, not present or pending)' END,
                     CASE WHEN c.StageTissues <> c.LoadedTissues THEN CONCAT(N'tissues loaded ', c.LoadedTissues, N' of ', c.StageTissues) END,
                     CASE WHEN c.StageDiagnoses <> c.LoadedDiagnoses THEN CONCAT(N'diagnoses loaded ', c.LoadedDiagnoses, N' of ', c.StageDiagnoses) END,
                     CASE WHEN c.StageCorrelations <> c.LoadedCorrelations THEN CONCAT(N'correlated findings loaded ', c.LoadedCorrelations, N' of ', c.StageCorrelations) END,
                     CASE WHEN c.CodUnlinked = 1 THEN N'cause of death recorded in Zaphod but not carried over' END,
                     CASE WHEN c.PendingTissues > 0 THEN CONCAT(c.PendingTissues, N' tissue(s) still PENDING (finding text not mapped?)') END,
                     CASE WHEN c.UnmappedDiagnoses > 0 THEN CONCAT(c.UnmappedDiagnoses, N' diagnosis(es) with an unmapped neoplasm or severity word') END)
    FROM #C AS c WHERE c.Eligible = 0;
    SET @cBlocked = @@ROWCOUNT;
    SET @msg = CONCAT(N'   235: cases checked (', DATEDIFF(second, @t0, SYSDATETIME()), N' s)'); RAISERROR(@msg, 0, 1) WITH NOWAIT;

    -- frozen report snapshot, then the status change (children first: signed cases are locked by triggers)
    INSERT INTO path.PathologyReportVersion (PathologyCaseId, Version, SignedByUserId, SignedAt, ReportJson)
    SELECT c.PathologyCaseId, pc.Version, @mig, c.CompletedAt,
           (SELECT N'migrated-from-zaphod-v1' AS [format],
                   N'LEGACY\MIGRATION; Zaphod does not record who signed each case' AS signerBasis,
                   CONVERT(nvarchar(30), c.CompletedAt, 126) AS completedInZaphodAt,
                   su.PhlNumber AS phlNumber, st.ZapNumber AS zapNumber, pu.DisplayName AS studyPathologist,
                   pc.PathologistComment AS pathologistComment, pc.CauseOfDeathKind AS causeOfDeathKind,
                   (SELECT cd.Term FROM path.PathologyDiagnosis AS cd WHERE cd.DiagnosisEntryId = pc.CauseOfDeathDiagnosisEntryId) AS causeOfDeathDiagnosis,
                   pc.CauseOfDeathComment AS causeOfDeathComment,
                   (SELECT t.OrganCode AS organ, t.BlockCode AS block, t.Result AS result, t.Comment AS comment,
                           (SELECT d.Term AS term, d.IsNeoplasm AS isNeoplasm, d.Severity AS severity, d.Behavior AS behavior, d.Origin AS origin,
                                   d.Distribution AS distribution, d.Laterality AS laterality
                            FROM path.PathologyDiagnosis AS d WHERE d.PathologyTissueId = t.PathologyTissueId ORDER BY d.Sequence FOR JSON PATH) AS diagnoses
                    FROM path.PathologyTissue AS t WHERE t.PathologyCaseId = pc.PathologyCaseId ORDER BY t.Sequence FOR JSON PATH) AS tissues
            FOR JSON PATH, WITHOUT_ARRAY_WRAPPER)
    FROM #C AS c
    JOIN path.PathologyCase AS pc ON pc.PathologyCaseId = c.PathologyCaseId
    JOIN lims.Subject AS su ON su.SubjectId = pc.SubjectId
    LEFT JOIN lims.Study AS st ON st.StudyId = su.StudyId
    LEFT JOIN sec.AppUser AS pu ON pu.UserId = pc.PathologistUserId
    WHERE c.Eligible = 1
      AND NOT EXISTS (SELECT 1 FROM path.PathologyReportVersion AS v WHERE v.PathologyCaseId = c.PathologyCaseId AND v.Version = pc.Version);

    UPDATE pc SET Status = N'SIGNED', SignedByUserId = @mig, SignedAt = c.CompletedAt
    FROM path.PathologyCase AS pc
    JOIN #C AS c ON c.PathologyCaseId = pc.PathologyCaseId
    WHERE c.Eligible = 1 AND pc.Status = N'DRAFT';
    SET @cSigned = @@ROWCOUNT;

    -- Zaphod asked for a grade only for some diagnoses; the LIMS asks for one on every non-neoplasm (and a behaviour on
    -- every neoplasm). Migrated cases are signed as Zaphod signed them; count those the LIMS would have refused.
    DELETE FROM legacy.LoadIssue WHERE SourceSystem = N'ZAPHOD' AND IssueCode = N'SIGNED_WITHOUT_GRADE';
    INSERT INTO legacy.LoadIssue (LoadRunId, SourceSystem, SourceTable, Severity, IssueCode, Detail)
    SELECT @run, N'ZAPHOD', N'tblPathologyDiagnoses', N'INFO', N'SIGNED_WITHOUT_GRADE',
           CONCAT(q.Cases, N' migrated signed cases have a non-neoplastic diagnosis without a severity grade or a neoplasm without a behaviour (Zaphod did not ask for one). They stay as Zaphod signed them.')
    FROM (SELECT COUNT(DISTINCT t.PathologyCaseId) AS Cases
          FROM path.PathologyDiagnosis AS d
          JOIN path.PathologyTissue AS t ON t.PathologyTissueId = d.PathologyTissueId
          JOIN path.PathologyCase AS pc ON pc.PathologyCaseId = t.PathologyCaseId AND pc.Status = N'SIGNED' AND pc.SignedByUserId = @mig
          WHERE (d.IsNeoplasm = 0 AND d.Severity IS NULL) OR (d.IsNeoplasm = 1 AND d.Behavior IS NULL)) AS q
    WHERE q.Cases > 0;

    COMMIT TRANSACTION;
    DROP TABLE IF EXISTS #C, #StT, #StD, #StC, #Unm, #LdT, #LdD, #LdC, #AnimalDone;

    UPDATE legacy.LoadRun SET Status = N'SUCCEEDED', FinishedAt = sysutcdatetime(),
           RowCountsJson = CONCAT(N'{"signed":', @cSigned, N',"blocked":', @cBlocked, N'}')
     WHERE LoadRunId = @run;
    PRINT CONCAT(N'235_sign_pathology_cases done. Signed ', @cSigned, N', blocked ', @cBlocked, N' (see legacy.LoadIssue, IssueCode SIGN_BLOCKED)');
END TRY
BEGIN CATCH
    IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
    UPDATE legacy.LoadRun SET Status = N'FAILED', FinishedAt = sysutcdatetime(), Notes = LEFT(CONCAT(Notes, N': ', ERROR_MESSAGE()), 4000) WHERE LoadRunId = @run;
    THROW;
END CATCH
GO
