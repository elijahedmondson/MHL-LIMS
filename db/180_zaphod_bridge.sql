/* =============================================================================
   MHL LIMS  -  180_zaphod_bridge.sql
   While Zaphod is still used for necropsy and pathology, it finds an animal by looking its MHL number up in FASDATA's
   dbo.phl_phl_no (Animals.vb: p_phl_no, p_req_id, p_an_no, the ZAP number in p_comment, the group in p_group).
   Once the LIMS makes the MHL numbers, Zaphod must find them somewhere (open question 107).

   On hold since 31 December 2026: PHL.exe and Zaphod are replaced at the same go-live, so Zaphod never needs the
   LIMS's numbers. The view is harmless and stays for the Zaphod page's check and in case the plan changes.

   zaphod.phl_phl_no: every MHL number in the LIMS, in the shape of FASDATA's dbo.phl_phl_no (same column names, types
   and lengths), plus made_in_lims (1 for numbers the LIMS made) and lims_subject_id. Decided 30 December 2026
   (option A; Zaphod cannot be rebuilt): a SQL Server Agent job that C&SS owns copies the LIMS's new numbers from this
   view into FASDATA's phl_phl_no every two minutes (tools/zaphod-bridge/install-in-fasdata.sql and README.md;
   docs/zaphod-coexistence.md). The LIMS itself never writes to FASDATA. The job's owner needs SELECT on the zaphod
   schema (C&SS grants it).
   IDEMPOTENT: safe to run again. deploy_all.sql runs it on a new database; upgrade.sql runs it on an existing one.
   ============================================================================= */
SET NOCOUNT ON;
SET QUOTED_IDENTIFIER ON;
SET ANSI_NULLS ON;
GO
-- Owned by dbo, like lims, so a SELECT grant on the zaphod schema reaches the tables behind the view (ownership chaining).
IF SCHEMA_ID(N'zaphod') IS NULL EXEC (N'CREATE SCHEMA zaphod AUTHORIZATION dbo');
ELSE IF (SELECT principal_id FROM sys.schemas WHERE name = N'zaphod') <> USER_ID(N'dbo') EXEC (N'ALTER AUTHORIZATION ON SCHEMA::zaphod TO dbo');
GO
CREATE OR ALTER VIEW zaphod.phl_phl_no
AS
-- A follow-on request's line repeats its first request's MHL number (OriginSubjectId): it takes that line's animal
-- number and group, and its request's study, as PHL.exe repeated them (PHL.exe wrote a phl_phl_no row for each line
-- of a follow-on too, so Zaphod already meets the same number twice). p_phl_no is the LIMS's own column, uncast, so a
-- lookup by MHL number uses its index.
SELECT  s.PhlNumber                                                      AS p_phl_no,       -- varchar(12): FASDATA's is 9 (the copy script skips longer ones)
        CAST(r.RequestNumber AS varchar(20))                             AS p_req_id,       -- FASDATA's is 7
        CAST(r.LabCode AS varchar(2))                                    AS p_lab,
        CAST(LEFT(COALESCE(s.AltId, o.AltId), 10) AS varchar(10))        AS p_alt_id,
        CAST(s.PriorityCode AS varchar(1))                               AS p_priority,
        CAST(NULL AS varchar(10))                                        AS p_cenrep_no,
        CAST(LEFT(st.ZapNumber, 25) AS varchar(25))                      AS p_comment,      -- Zaphod reads the ZAP number here
        CAST(r.ReceivedDate AS datetime)                                 AS p_update_date,
        CAST('LIM' AS varchar(3))                                        AS p_update_user,  -- marks rows that came from the LIMS
        CAST(NULL AS varchar(10))                                        AS p_study_no,
        CAST(LEFT(COALESCE(s.AnimalNumber, o.AnimalNumber), 10) AS varchar(10)) AS p_an_no,   -- FASDATA keeps 10 characters
        CAST(LEFT(g.GroupCode, 4) AS varchar(4))                         AS p_group,
        CAST(CASE WHEN s.IsLegacy = 0 THEN 1 ELSE 0 END AS bit)          AS made_in_lims,
        s.SubjectId                                                      AS lims_subject_id
FROM lims.Subject AS s
JOIN lims.Request AS r ON r.RequestId = s.RequestId
LEFT JOIN lims.Subject AS o ON o.SubjectId = s.OriginSubjectId
LEFT JOIN lims.Study AS st ON st.StudyId = COALESCE(s.StudyId, o.StudyId, r.StudyId)
LEFT JOIN lims.StudyGroup AS g ON g.GroupId = COALESCE(s.GroupId, o.GroupId)
WHERE s.Status <> N'CANCELLED';
GO
PRINT N'180_zaphod_bridge: done.';
GO
