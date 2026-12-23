/* =============================================================================
   MHL LIMS migration  -  920_review_rehearsal.sql   (READ ONLY)
   Explains what the last load left behind, so the loaders and translation tables can be fixed before the next
   rehearsal. Nothing is changed. Run after run_all.sql with:
     Invoke-SqlFile.ps1 -ConfigPath ..\config\sources.psd1 -File ..\sql\920_review_rehearsal.sql
   Output (migration\out\runs\<date-time>-920_review_rehearsal\) holds codes, counts, MHL and request numbers,
   Zaphod vocabulary words and protocol-step wording shared by five or more protocols: no investigator or owner names.
   ============================================================================= */
SET NOCOUNT ON;

/* ---- A. load runs ---- */
SELECT LoadRunId, SourceSystem, Notes, Status, StartedAt, FinishedAt, RowCountsJson
FROM legacy.LoadRun ORDER BY LoadRunId;

/* ---- B. NAS requests: staged, loaded, linked ---- */
SELECT Item, N FROM (
    SELECT 1 AS k, N'staged nas_information rows' AS Item, (SELECT COUNT(*) FROM stage.PHL_nas_information) AS N
    UNION ALL SELECT 2, N'staged rows with NasRequestId > 0 and a display id',
           (SELECT COUNT(*) FROM stage.PHL_nas_information WHERE TRY_CAST(NasRequestId AS int) > 0 AND NULLIF(LTRIM(RTRIM(RequestDisplayId)), N'') IS NOT NULL)
    UNION ALL SELECT 3, N'distinct NAS ids staged', (SELECT COUNT(DISTINCT NasRequestId) FROM stage.PHL_nas_information)
    UNION ALL SELECT 4, N'distinct NAS display ids staged', (SELECT COUNT(DISTINCT LTRIM(RTRIM(RequestDisplayId))) FROM stage.PHL_nas_information)
    UNION ALL SELECT 5, N'rows in lims.NasRequest', (SELECT COUNT(*) FROM lims.NasRequest)
    UNION ALL SELECT 6, N'migrated requests with a NAS number (r_apo_no)', (SELECT COUNT(*) FROM legacy.RequestSource WHERE ApoNo IS NOT NULL)
    UNION ALL SELECT 7, N'... whose NAS number is in the staged NAS feed',
           (SELECT COUNT(*) FROM legacy.RequestSource AS rs WHERE EXISTS (SELECT 1 FROM stage.PHL_nas_information AS n WHERE LTRIM(RTRIM(n.RequestDisplayId)) = rs.ApoNo))
    UNION ALL SELECT 8, N'migrated requests linked to a NAS request', (SELECT COUNT(*) FROM lims.Request WHERE NasRequestId IS NOT NULL)
) AS x ORDER BY k;

SELECT TOP (10) NasRequestId, RequestDisplayId, LEN(RequestDisplayId) AS DisplayIdLength, ServiceAreaId, RequestStatus
FROM stage.PHL_nas_information ORDER BY DateRequestSubmitted DESC;

SELECT TOP (10) rs.ApoNo, LEN(rs.ApoNo) AS ApoNoLength,
       CASE WHEN EXISTS (SELECT 1 FROM stage.PHL_nas_information AS n WHERE LTRIM(RTRIM(n.RequestDisplayId)) = rs.ApoNo) THEN N'in feed' ELSE N'not in feed' END AS InNasFeed
FROM legacy.RequestSource AS rs WHERE rs.ApoNo IS NOT NULL ORDER BY rs.RequestId DESC;

/* ---- C. why Zaphod-complete pathology cases could not be signed ---- */
SELECT v.Reason, COUNT(*) AS Cases, SUM(CASE WHEN CHARINDEX(N';', i.Detail) = 0 THEN 1 ELSE 0 END) AS CasesWithOnlyThisReason
FROM legacy.LoadIssue AS i
CROSS APPLY (VALUES
    (N'no usable completion date',          CASE WHEN i.Detail LIKE N'%completion date%' THEN 1 END),
    (N'no tissues loaded',                  CASE WHEN i.Detail LIKE N'%no tissues loaded%' THEN 1 END),
    (N'no tissue read',                     CASE WHEN i.Detail LIKE N'%no tissue read%' THEN 1 END),
    (N'some tissues not loaded',            CASE WHEN i.Detail LIKE N'%tissues loaded % of %' THEN 1 END),
    (N'some diagnoses not loaded',          CASE WHEN i.Detail LIKE N'%diagnoses loaded % of %' THEN 1 END),
    (N'some correlations not loaded',       CASE WHEN i.Detail LIKE N'%correlat% loaded % of %' THEN 1 END),
    (N'cause of death not carried over',    CASE WHEN i.Detail LIKE N'%cause of death%' THEN 1 END),
    (N'tissues still PENDING',              CASE WHEN i.Detail LIKE N'%still PENDING%' THEN 1 END),
    (N'unmapped neoplasm or severity word', CASE WHEN i.Detail LIKE N'%unmapped neoplasm or severity%' THEN 1 END)
) AS v(Reason, Hit)
WHERE i.IssueCode = N'SIGN_BLOCKED' AND v.Hit = 1
GROUP BY v.Reason ORDER BY Cases DESC;

SELECT TOP (40) SourceKey AS MhlNumber, Detail FROM legacy.LoadIssue WHERE IssueCode = N'SIGN_BLOCKED' ORDER BY SourceKey;

/* ---- D. Zaphod tissue "Finding" words and what they were loaded as ---- */
SELECT LTRIM(RTRIM(o.Finding)) AS FindingText, COUNT(*) AS Tissues,
       SUM(CASE WHEN dg.PathologyOrganID IS NOT NULL THEN 1 ELSE 0 END) AS WithDiagnoses,
       MAX(m.TargetValue) AS MappedTo
FROM stage.ZAP_tblPathologyOrgans AS o
LEFT JOIN (SELECT DISTINCT PathologyOrganID FROM stage.ZAP_tblPathologyDiagnoses) AS dg ON dg.PathologyOrganID = o.PathologyOrganID
LEFT JOIN legacy.MapValue AS m ON m.MapName = N'TISSUE_RESULT' AND m.SourceValue = LTRIM(RTRIM(o.Finding))
GROUP BY LTRIM(RTRIM(o.Finding)) ORDER BY Tissues DESC;

SELECT Result, COUNT(*) AS Tissues, SUM(CASE WHEN RecutRequested = 1 THEN 1 ELSE 0 END) AS RecutFlagged
FROM path.PathologyTissue GROUP BY Result ORDER BY Tissues DESC;

/* ---- E. cause of death ---- */
SELECT q.CauseOfDeathID, q.CODOrganID, COUNT(*) AS Headers
FROM (SELECT CASE WHEN h.CauseOfDeathID IS NULL THEN N'NULL'
                  WHEN h.CauseOfDeathID = 0 THEN N'0'
                  WHEN EXISTS (SELECT 1 FROM stage.ZAP_tblDiagnosis AS d WHERE d.DiagnosisID = h.CauseOfDeathID) THEN N'a tblDiagnosis id'
                  ELSE N'other value (not a tblDiagnosis id)' END AS CauseOfDeathID,
             CASE WHEN h.CODOrganID IS NULL THEN N'NULL' WHEN h.CODOrganID = 0 THEN N'0' ELSE N'set' END AS CODOrganID
      FROM stage.ZAP_tblPathologyHeaders AS h) AS q
GROUP BY q.CauseOfDeathID, q.CODOrganID
ORDER BY Headers DESC;

-- (each animal's Zaphod diagnoses, grouped once: a per-case search of the stage tables was too slow on larger loads)
SELECT DISTINCT CAST(UPPER(LTRIM(RTRIM(o.PHLNbr))) AS nvarchar(200)) AS PhlKey, CAST(d.DiagnosisID AS int) AS DiagnosisID, CAST(o.OrganID AS int) AS OrganID
INTO #AnimalDx
FROM stage.ZAP_tblPathologyOrgans AS o JOIN stage.ZAP_tblPathologyDiagnoses AS d ON d.PathologyOrganID = o.PathologyOrganID;
CREATE CLUSTERED INDEX IX_AnimalDx ON #AnimalDx (PhlKey, DiagnosisID, OrganID);

SELECT TOP (40) zo.Organ AS CodOrgan, zd.Diagnosis AS CodDiagnosis, COUNT(*) AS UnlinkedCases,
       SUM(f.DxOnAnimal) AS DiagnosisRecordedOnTheAnimal, SUM(f.DxOnOrgan) AS DiagnosisRecordedOnThatOrgan
FROM path.PathologyCase AS pc
JOIN legacy.IdCrosswalk AS cx ON cx.SourceSystem = N'ZAPHOD' AND cx.SourceTable = N'tblPathologyHeaders' AND cx.TargetId = pc.PathologyCaseId
JOIN stage.ZAP_tblPathologyHeaders AS h ON UPPER(LTRIM(RTRIM(h.PHLNbr))) = cx.SourceKey
LEFT JOIN stage.ZAP_tblOrgans AS zo ON zo.OrganID = h.CODOrganID
LEFT JOIN stage.ZAP_tblDiagnosis AS zd ON zd.DiagnosisID = h.CauseOfDeathID
CROSS APPLY (SELECT
    CASE WHEN EXISTS (SELECT 1 FROM #AnimalDx AS x WHERE x.PhlKey = cx.SourceKey AND x.DiagnosisID = h.CauseOfDeathID) THEN 1 ELSE 0 END AS DxOnAnimal,
    CASE WHEN EXISTS (SELECT 1 FROM #AnimalDx AS x WHERE x.PhlKey = cx.SourceKey AND x.DiagnosisID = h.CauseOfDeathID AND x.OrganID = h.CODOrganID) THEN 1 ELSE 0 END AS DxOnOrgan) AS f
WHERE h.CauseOfDeathID > 0 AND pc.CauseOfDeathDiagnosisEntryId IS NULL          -- Zaphod stores 0 for none
GROUP BY zo.Organ, zd.Diagnosis ORDER BY UnlinkedCases DESC;
DROP TABLE #AnimalDx;

SELECT COALESCE(pc.CauseOfDeathKind, N'(no kind)') AS CauseOfDeathKind,
       CASE WHEN pc.CauseOfDeathComment LIKE N'Zaphod cause of death:%' THEN N'Zaphod words kept in comment' ELSE N'-' END AS Words,
       pc.Status, COUNT(*) AS Cases
FROM path.PathologyCase AS pc
GROUP BY COALESCE(pc.CauseOfDeathKind, N'(no kind)'),
         CASE WHEN pc.CauseOfDeathComment LIKE N'Zaphod cause of death:%' THEN N'Zaphod words kept in comment' ELSE N'-' END, pc.Status
ORDER BY Cases DESC;

/* ---- F. tissues and diagnoses of loaded cases that did not load ---- */
SELECT o.OrganID AS ZaphodOrganID, zo.OrganCode AS LoadedAs,
       CASE WHEN zo.OrganID IS NULL THEN N'id not in tblOrgans' WHEN ro.OrganCode IS NULL THEN N'no organ name (no ZAPHOD_ORGAN row)' ELSE N'organ known' END AS OrganState,
       COUNT(*) AS Tissues
FROM stage.ZAP_tblPathologyOrgans AS o
JOIN legacy.IdCrosswalk AS cx ON cx.SourceSystem = N'ZAPHOD' AND cx.SourceTable = N'tblPathologyHeaders' AND cx.SourceKey = UPPER(LTRIM(RTRIM(o.PHLNbr)))
LEFT JOIN legacy.IdCrosswalk AS tx ON tx.SourceSystem = N'ZAPHOD' AND tx.SourceTable = N'tblPathologyOrgans' AND tx.SourceKey = CAST(o.PathologyOrganID AS nvarchar(20))
LEFT JOIN stage.vZapOrgan AS zo ON zo.OrganID = o.OrganID
LEFT JOIN ref.Organ AS ro ON ro.OrganCode = zo.OrganCode
WHERE tx.TargetId IS NULL
GROUP BY o.OrganID, zo.OrganCode, CASE WHEN zo.OrganID IS NULL THEN N'id not in tblOrgans' WHEN ro.OrganCode IS NULL THEN N'no organ name (no ZAPHOD_ORGAN row)' ELSE N'organ known' END
ORDER BY Tissues DESC;

SELECT TOP (40) zd.Diagnosis AS ZaphodDiagnosis, zd.Code AS ZaphodCode,
       CASE WHEN zd.DiagnosisID IS NULL THEN N'id not in tblDiagnosis' WHEN dx.TargetId IS NULL THEN N'term not loaded' ELSE N'term loaded' END AS TermState,
       COUNT(*) AS Diagnoses
FROM stage.ZAP_tblPathologyDiagnoses AS d
JOIN legacy.IdCrosswalk AS tx ON tx.SourceSystem = N'ZAPHOD' AND tx.SourceTable = N'tblPathologyOrgans' AND tx.SourceKey = CAST(d.PathologyOrganID AS nvarchar(20))
LEFT JOIN legacy.IdCrosswalk AS dd ON dd.SourceSystem = N'ZAPHOD' AND dd.SourceTable = N'tblPathologyDiagnoses' AND dd.SourceKey = CAST(d.PathologyDiagnosisID AS nvarchar(20))
LEFT JOIN legacy.IdCrosswalk AS dx ON dx.SourceSystem = N'ZAPHOD' AND dx.SourceTable = N'tblDiagnosis' AND dx.SourceKey = CAST(d.DiagnosisID AS nvarchar(20))
LEFT JOIN stage.ZAP_tblDiagnosis AS zd ON zd.DiagnosisID = d.DiagnosisID
WHERE dd.TargetId IS NULL
GROUP BY zd.Diagnosis, zd.Code, CASE WHEN zd.DiagnosisID IS NULL THEN N'id not in tblDiagnosis' WHEN dx.TargetId IS NULL THEN N'term not loaded' ELSE N'term loaded' END
ORDER BY Diagnoses DESC;

/* ---- G. Zaphod animals matching several MHL-number lines ---- */
;WITH amb AS (SELECT DISTINCT SourceKey AS PhlNo FROM legacy.LoadIssue WHERE IssueCode = N'ANIMAL_AMBIGUOUS'),
z AS (SELECT UPPER(LTRIM(RTRIM(PHLNbr))) AS PhlNo, MAX(NULLIF(LTRIM(RTRIM(ReqNbr)), N'')) AS ReqNbr, MAX(NULLIF(LTRIM(RTRIM(ZAPNbr)), N'')) AS ZapNbr
      FROM stage.ZAP_tblAnimals GROUP BY UPPER(LTRIM(RTRIM(PHLNbr)))),
cand AS (SELECT a.PhlNo, rs.LegacyReqId, r.ReceivedDate,
                CAST(CASE WHEN EXISTS (SELECT 1 FROM lims.RequestArea AS ra WHERE ra.RequestId = r.RequestId AND ra.AreaCode = N'NECRO') THEN 1 ELSE 0 END AS int) AS HasNecro,
                ss.ZapNbrAsEntered
         FROM amb AS a
         JOIN lims.Subject AS s ON s.PhlNumber = a.PhlNo AND s.IsLegacy = 1
         JOIN lims.Request AS r ON r.RequestId = s.RequestId
         JOIN legacy.RequestSource AS rs ON rs.RequestId = r.RequestId
         LEFT JOIN legacy.SubjectSource AS ss ON ss.SubjectId = s.SubjectId),
per AS (SELECT c.PhlNo, COUNT(*) AS Lines, COUNT(DISTINCT LEFT(c.LegacyReqId, 6)) AS RequestFamilies, SUM(c.HasNecro) AS LinesWithNecropsy,
               MAX(z.ReqNbr) AS ZaphodReqNbr,
               MAX(CASE WHEN UPPER(REPLACE(REPLACE(c.LegacyReqId, N' ', N''), N'-', N'')) = UPPER(REPLACE(REPLACE(z.ReqNbr, N' ', N''), N'-', N'')) THEN 1 ELSE 0 END) AS ReqExact,
               MAX(CASE WHEN LEFT(UPPER(REPLACE(REPLACE(z.ReqNbr, N' ', N''), N'-', N'')), 6) = LEFT(c.LegacyReqId, 6) THEN 1 ELSE 0 END) AS ReqSameFamily,
               SUM(CASE WHEN z.ZapNbr IS NOT NULL AND c.ZapNbrAsEntered = z.ZapNbr THEN 1 ELSE 0 END) AS LinesWithSameZap
        FROM cand AS c LEFT JOIN z ON z.PhlNo = c.PhlNo GROUP BY c.PhlNo)
SELECT RequestFamilies, Lines, LinesWithNecropsy,
       CASE WHEN ZaphodReqNbr IS NULL THEN N'blank' WHEN ReqExact = 1 THEN N'equals a line''s request'
            WHEN ReqSameFamily = 1 THEN N'same 6-digit request, other letter' ELSE N'something else' END AS ZaphodReqNbr,
       LinesWithSameZap, COUNT(*) AS Animals
FROM per
GROUP BY RequestFamilies, Lines, LinesWithNecropsy,
         CASE WHEN ZaphodReqNbr IS NULL THEN N'blank' WHEN ReqExact = 1 THEN N'equals a line''s request'
              WHEN ReqSameFamily = 1 THEN N'same 6-digit request, other letter' ELSE N'something else' END,
         LinesWithSameZap
ORDER BY Animals DESC;

;WITH amb AS (SELECT DISTINCT SourceKey AS PhlNo FROM legacy.LoadIssue WHERE IssueCode = N'ANIMAL_AMBIGUOUS')
SELECT a.PhlNo AS MhlNumber, z.ReqNbr AS ZaphodReqNbr, z.ZAPNbr AS ZaphodZapNbr, rs.LegacyReqId AS CandidateRequest, r.ReceivedDate, r.RequestTypeCode,
       CASE WHEN EXISTS (SELECT 1 FROM lims.RequestArea AS ra WHERE ra.RequestId = r.RequestId AND ra.AreaCode = N'NECRO') THEN 1 ELSE 0 END AS HasNecro,
       ss.ZapNbrAsEntered AS PhlZapNbr,
       CASE WHEN EXISTS (SELECT 1 FROM legacy.AnimalSource AS e WHERE e.SubjectId = s.SubjectId) THEN 1 ELSE 0 END AS LineAlreadyHasAnAnimal
FROM amb AS a
JOIN lims.Subject AS s ON s.PhlNumber = a.PhlNo AND s.IsLegacy = 1
JOIN lims.Request AS r ON r.RequestId = s.RequestId
JOIN legacy.RequestSource AS rs ON rs.RequestId = r.RequestId
LEFT JOIN legacy.SubjectSource AS ss ON ss.SubjectId = s.SubjectId
LEFT JOIN (SELECT UPPER(LTRIM(RTRIM(PHLNbr))) AS PhlNo, NULLIF(LTRIM(RTRIM(ReqNbr)), N'') AS ReqNbr, NULLIF(LTRIM(RTRIM(ZAPNbr)), N'') AS ZAPNbr
           FROM stage.ZAP_tblAnimals) AS z ON z.PhlNo = a.PhlNo
ORDER BY a.PhlNo, r.ReceivedDate, rs.LegacyReqId;

/* ---- H. necropsy organs that did not load ---- */
SELECT CASE WHEN nx.TargetId IS NULL THEN N'animal has no migrated necropsy (not matched)'
            WHEN ro.OrganCode IS NULL THEN N'organ name not in ref.Organ'
            ELSE N'other' END AS Reason, COUNT(*) AS Organs
FROM stage.ZAP_tblNecropsyOrgans AS o
LEFT JOIN legacy.IdCrosswalk AS c ON c.SourceSystem = N'ZAPHOD' AND c.SourceTable = N'tblNecropsyOrgans' AND c.SourceKey = CAST(o.NecropsyOrganID AS nvarchar(20))
LEFT JOIN legacy.IdCrosswalk AS nx ON nx.SourceSystem = N'ZAPHOD' AND nx.SourceTable = N'tblNecropsyHeaders' AND nx.SourceKey = UPPER(LTRIM(RTRIM(o.PHLNbr)))
LEFT JOIN stage.vZapOrgan AS zo ON zo.OrganID = o.OrganID
LEFT JOIN ref.Organ AS ro ON ro.OrganCode = zo.OrganCode
WHERE c.TargetId IS NULL
GROUP BY CASE WHEN nx.TargetId IS NULL THEN N'animal has no migrated necropsy (not matched)'
              WHEN ro.OrganCode IS NULL THEN N'organ name not in ref.Organ'
              ELSE N'other' END;

-- which organ ids those are (for animals whose necropsy did load)
SELECT o.OrganID AS ZaphodOrganID,
       CASE WHEN zo.OrganID IS NULL THEN N'id not in tblOrgans' WHEN NULLIF(LTRIM(RTRIM(zo.Organ)), N'') IS NULL THEN N'organ has no name'
            ELSE N'name not in ref.Organ' END AS Problem,
       zo.Organ AS ZaphodOrgan, COUNT(*) AS NecropsyOrgans, COUNT(DISTINCT UPPER(LTRIM(RTRIM(o.PHLNbr)))) AS Animals
FROM stage.ZAP_tblNecropsyOrgans AS o
JOIN legacy.IdCrosswalk AS nx ON nx.SourceSystem = N'ZAPHOD' AND nx.SourceTable = N'tblNecropsyHeaders' AND nx.SourceKey = UPPER(LTRIM(RTRIM(o.PHLNbr)))
LEFT JOIN legacy.IdCrosswalk AS c ON c.SourceSystem = N'ZAPHOD' AND c.SourceTable = N'tblNecropsyOrgans' AND c.SourceKey = CAST(o.NecropsyOrganID AS nvarchar(20))
LEFT JOIN stage.ZAP_tblOrgans AS zo ON zo.OrganID = o.OrganID
WHERE c.TargetId IS NULL
GROUP BY o.OrganID, zo.OrganID, zo.Organ
ORDER BY NecropsyOrgans DESC;

/* ---- J. follow-on requests ---- */
SELECT Item, N FROM (
    SELECT 1 AS k, N'legacy requests linked as follow-ons (FollowOfRequestId)' AS Item,
           (SELECT COUNT(*) FROM lims.Request WHERE IsLegacy = 1 AND FollowOfRequestId IS NOT NULL) AS N
    UNION ALL SELECT 2, N'lettered legacy requests whose 6-digit request is not loaded',
           (SELECT COUNT(*) FROM lims.Request AS q JOIN legacy.RequestSource AS rs ON rs.RequestId = q.RequestId
            WHERE q.IsLegacy = 1 AND q.FollowOfRequestId IS NULL AND LEN(rs.LegacyReqId) = 7
              AND rs.LegacyReqId LIKE N'[0-9][0-9][0-9][0-9][0-9][0-9][A-Za-z]')
    UNION ALL SELECT 3, N'MHL-number lines pointing at an earlier line (OriginSubjectId)',
           (SELECT COUNT(*) FROM lims.Subject WHERE IsLegacy = 1 AND OriginSubjectId IS NOT NULL)
    UNION ALL SELECT 4, N'MHL numbers on several unrelated requests (not linked)',
           (SELECT COUNT(*) FROM (SELECT PhlNumber FROM lims.Subject WHERE IsLegacy = 1 AND OriginSubjectId IS NULL
                                  GROUP BY PhlNumber HAVING COUNT(*) > 1) AS d)
    UNION ALL SELECT 5, N'PA-lab requests linked to the HP request they copy',
           (SELECT COUNT(*) FROM lims.Request AS q JOIN legacy.RequestSource AS rs ON rs.RequestId = q.RequestId
            JOIN legacy.RequestSource AS hs ON hs.RequestId = q.FollowOfRequestId
            WHERE q.IsLegacy = 1 AND rs.LegacyLab = N'PA' AND hs.LegacyLab = N'HP')
    UNION ALL SELECT 6, N'PA-lab lines pointing at an HP line',
           (SELECT COUNT(*) FROM lims.Subject AS s JOIN lims.Request AS q ON q.RequestId = s.RequestId
            JOIN lims.Subject AS o ON o.SubjectId = s.OriginSubjectId JOIN lims.Request AS oq ON oq.RequestId = o.RequestId
            WHERE s.IsLegacy = 1 AND q.LabCode = N'PA' AND oq.LabCode = N'HP')
    UNION ALL SELECT 7, N'Zaphod animals loaded on a PA-lab line',
           (SELECT COUNT(*) FROM legacy.AnimalSource AS a JOIN lims.Subject AS s ON s.SubjectId = a.SubjectId
            JOIN lims.Request AS q ON q.RequestId = s.RequestId WHERE q.LabCode = N'PA')
) AS x ORDER BY k;

/* ---- K. Zaphod organ 0 (no name): what its necropsy rows and protocol steps hold (for open question 118) ---- */
SELECT COALESCE(NULLIF(LTRIM(RTRIM(o.Code)), N''), N'(blank)') AS NecropsyOrganCode,
       COUNT(*) AS NecropsyRows,
       SUM(CASE WHEN NULLIF(LTRIM(RTRIM(o.BlockNbr)), N'') IS NOT NULL THEN 1 ELSE 0 END) AS WithBlock,
       SUM(CASE WHEN NULLIF(LTRIM(RTRIM(o.Observations)), N'') IS NOT NULL THEN 1 ELSE 0 END) AS WithObservations,
       SUM(CASE WHEN f.NecropsyOrganID IS NOT NULL THEN 1 ELSE 0 END) AS WithFindings,
       SUM(CASE WHEN p.NecropsyOrganID IS NOT NULL THEN 1 ELSE 0 END) AS ReadInPathology
FROM stage.ZAP_tblNecropsyOrgans AS o
LEFT JOIN (SELECT DISTINCT NecropsyOrganID FROM stage.ZAP_tblNecropsyFindings) AS f ON f.NecropsyOrganID = o.NecropsyOrganID
LEFT JOIN (SELECT DISTINCT NecropsyOrganID FROM stage.ZAP_tblPathologyOrgans) AS p ON p.NecropsyOrganID = o.NecropsyOrganID
WHERE o.OrganID = 0
GROUP BY COALESCE(NULLIF(LTRIM(RTRIM(o.Code)), N''), N'(blank)');

SELECT COUNT(*) AS ProtocolStepsOnOrgan0, COUNT(DISTINCT s.ProtocolID) AS Protocols,
       SUM(CASE WHEN NULLIF(LTRIM(RTRIM(s.Description)), N'') IS NULL THEN 1 ELSE 0 END) AS WithoutWording
FROM stage.ZAP_tblNecropsyProtocolSteps AS s WHERE s.OrganID = 0;

-- wording only when five or more protocols share it (generic instructions, never one study's notes)
SELECT TOP (25) LEFT(LTRIM(RTRIM(s.Description)), 80) AS StepWording, COUNT(*) AS ProtocolSteps,
       COUNT(DISTINCT s.ProtocolID) AS Protocols
FROM stage.ZAP_tblNecropsyProtocolSteps AS s
WHERE s.OrganID = 0 AND NULLIF(LTRIM(RTRIM(s.Description)), N'') IS NOT NULL
GROUP BY LEFT(LTRIM(RTRIM(s.Description)), 80)
HAVING COUNT(DISTINCT s.ProtocolID) >= 5
ORDER BY ProtocolSteps DESC;

SELECT COUNT(*) AS OrganMeasurementRowsOnOrgan0, SUM(CASE WHEN TRY_CAST(OrganWeight AS decimal(9,4)) > 0 THEN 1 ELSE 0 END) AS WithWeight
FROM stage.ZAP_tblOrganMeasurements WHERE OrganID = 0;

SELECT TOP (25) zd.Diagnosis AS GeneralDiagnosisInZaphod, zd.Code
FROM stage.ZAP_tblDiagnosis AS zd WHERE zd.OrganID = 0 AND NULLIF(LTRIM(RTRIM(zd.Diagnosis)), N'') IS NOT NULL
ORDER BY zd.Diagnosis;

/* ---- L. necropsy findings that did not load, and why ---- */
SELECT q.Problem, q.SourceCode, COUNT(*) AS Findings,
       SUM(q.AnimalHasThatOrgan) AS AnimalHasThatOrganLoaded, SUM(q.InPathology) AS CopiedToPathology
FROM (
    SELECT CASE WHEN f.NecropsyOrganID IS NULL THEN N'no necropsy organ id'
                WHEN f.NecropsyOrganID = 0 THEN N'necropsy organ id 0'
                WHEN so.NecropsyOrganID IS NULL THEN N'its organ row is not in the copy (deleted in Zaphod?)'
                WHEN UPPER(LTRIM(RTRIM(so.PHLNbr))) <> UPPER(LTRIM(RTRIM(f.PHLNbr))) THEN N'its organ row belongs to another MHL number'
                ELSE N'organ row copied but not loaded' END AS Problem,
           COALESCE(NULLIF(LTRIM(RTRIM(f.SourceCode)), N''), N'(blank)') AS SourceCode,
           CASE WHEN alt.PhlKey IS NOT NULL THEN 1 ELSE 0 END AS AnimalHasThatOrgan,
           CASE WHEN pf.NecropsyFindingID IS NOT NULL THEN 1 ELSE 0 END AS InPathology
    FROM stage.ZAP_tblNecropsyFindings AS f
    LEFT JOIN legacy.IdCrosswalk AS x ON x.SourceSystem = N'ZAPHOD' AND x.SourceTable = N'tblNecropsyFindings' AND x.SourceKey = CAST(f.NecropsyFindingID AS nvarchar(20))
    LEFT JOIN stage.ZAP_tblNecropsyOrgans AS so ON so.NecropsyOrganID = f.NecropsyOrganID
    LEFT JOIN (SELECT DISTINCT UPPER(LTRIM(RTRIM(o.PHLNbr))) AS PhlKey, o.OrganID
               FROM stage.ZAP_tblNecropsyOrgans AS o
               JOIN legacy.IdCrosswalk AS xo ON xo.SourceSystem = N'ZAPHOD' AND xo.SourceTable = N'tblNecropsyOrgans' AND xo.SourceKey = CAST(o.NecropsyOrganID AS nvarchar(20))) AS alt
           ON alt.PhlKey = UPPER(LTRIM(RTRIM(f.PHLNbr))) AND alt.OrganID = f.OrganID
    LEFT JOIN (SELECT DISTINCT NecropsyFindingID FROM stage.ZAP_tblPathologyFindings) AS pf ON pf.NecropsyFindingID = f.NecropsyFindingID
    WHERE x.SourceKey IS NULL
) AS q
GROUP BY q.Problem, q.SourceCode
ORDER BY Findings DESC;

/* ---- I. every other issue, in full ---- */
SELECT TOP (200) SourceSystem, SourceTable, SourceKey, Severity, IssueCode, Detail
FROM legacy.LoadIssue
WHERE IssueCode NOT IN (N'ANIMAL_AMBIGUOUS', N'SIGN_BLOCKED', N'NECROPSY_ORGAN_NOT_LOADED', N'NECROPSY_FINDING_NOT_LOADED')
ORDER BY IssueCode, SourceKey;
GO
