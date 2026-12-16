/* =============================================================================
   MHL LIMS  -  100_seed_reference_data.sql
   Reference data. Idempotent: inserts missing rows, updates names of existing
   rows, never deletes. Codes marked PLACEHOLDER must be replaced with the
   lab's real values (PHL code sets REQTY, FIXAT, SPECI, etc.) in Phase 0.
   ============================================================================= */
SET NOCOUNT ON;
SET XACT_ABORT ON;
BEGIN TRANSACTION;

MERGE ref.Lab AS t
USING (VALUES (N'HP', N'Histotechnology (MHL)', 1),
              (N'PA', N'Pathology', 2)) AS s (LabCode, Name, SortOrder)
ON t.LabCode = s.LabCode
WHEN MATCHED THEN UPDATE SET Name = s.Name, SortOrder = s.SortOrder
WHEN NOT MATCHED THEN INSERT (LabCode, Name, SortOrder) VALUES (s.LabCode, s.Name, s.SortOrder);

-- Work areas: legacy PHL codes, plus SPATL for spatial (Xenium) work.
MERGE ref.WorkArea AS t
USING (VALUES
    (N'ENTRY', N'Accessioning',                 N'HP', 0, 10),
    (N'NECRO', N'Necropsy',                     N'HP', 0, 20),
    (N'BLOOD', N'Blood / clinical pathology',   N'HP', 0, 30),
    (N'TRIMM', N'Trimming',                     N'HP', 0, 40),
    (N'EMBED', N'Embedding',                    N'HP', 0, 50),
    (N'MICRO', N'Microtomy',                    N'HP', 0, 60),
    (N'STAIN', N'Staining / IHC / ISH',         N'HP', 0, 70),
    (N'IMAGE', N'Slide scanning / imaging',     N'HP', 0, 80),
    (N'SPATL', N'Spatial (10x Xenium)',         N'HP', 0, 85),
    (N'STAGE', N'Staging',                      N'HP', 0, 90),
    (N'QC-HP', N'Histology QC',                 N'HP', 0, 95),
    (N'PATHO', N'Pathology',                    N'PA', 0, 100),
    (N'QC-PA', N'Pathology QC (complete)',      N'PA', 1, 110),
    (N'TOSUB', N'Sent to subcontractor',        NULL,  0, 120),
    (N'OTHER', N'Other',                        NULL,  0, 130),
    (N'OUT',   N'Out of lab',                   NULL,  0, 140),
    (N'BILLN', N'Billing',                      NULL,  0, 150),
    (N'ARCHV', N'Archived (complete)',          NULL,  1, 160),
    (N'INVES', N'Returned to investigator (complete)', NULL, 1, 170)
) AS s (AreaCode, Name, LabCode, IsTerminal, SortOrder)
ON t.AreaCode = s.AreaCode
WHEN MATCHED THEN UPDATE SET Name = s.Name, LabCode = s.LabCode, IsTerminal = s.IsTerminal, SortOrder = s.SortOrder
WHEN NOT MATCHED THEN INSERT (AreaCode, Name, LabCode, IsTerminal, SortOrder) VALUES (s.AreaCode, s.Name, s.LabCode, s.IsTerminal, s.SortOrder);

MERGE ref.Priority AS t
USING (VALUES (N'R', N'Routine', 1), (N'P', N'Priority', 2), (N'S', N'STAT', 3)) AS s (PriorityCode, Name, SortOrder)
ON t.PriorityCode = s.PriorityCode
WHEN MATCHED THEN UPDATE SET Name = s.Name, SortOrder = s.SortOrder
WHEN NOT MATCHED THEN INSERT (PriorityCode, Name, SortOrder) VALUES (s.PriorityCode, s.Name, s.SortOrder);

MERGE ref.SubjectType AS t
USING (VALUES
    (N'MOUSE',         N'Mouse',                0),
    (N'RAT',           N'Rat',                  0),
    (N'OTHER_ANIMAL',  N'Other animal',         0),
    (N'HUMAN_DONOR',   N'Human donor (coded)',  1),
    (N'PDX_MODEL',     N'PDX model',            1),
    (N'ORGANOID_LINE', N'Organoid line',        1),
    (N'CELL_LINE',     N'Cell line',            0)
) AS s (SubjectTypeCode, Name, IsRestrictedAccess)
ON t.SubjectTypeCode = s.SubjectTypeCode
WHEN MATCHED THEN UPDATE SET Name = s.Name, IsRestrictedAccess = s.IsRestrictedAccess
WHEN NOT MATCHED THEN INSERT (SubjectTypeCode, Name, IsRestrictedAccess) VALUES (s.SubjectTypeCode, s.Name, s.IsRestrictedAccess);

MERGE ref.SpecimenType AS t
USING (VALUES (N'TISSUE', N'Tissue'), (N'BLOOD', N'Whole blood'), (N'SERUM', N'Serum / plasma'),
              (N'MARROW', N'Bone marrow'), (N'PELLET', N'Cell pellet'), (N'CRYOVIAL', N'Cryopreserved vial'),
              (N'FLUID', N'Body fluid'), (N'OTHER', N'Other')) AS s (SpecimenTypeCode, Name)
ON t.SpecimenTypeCode = s.SpecimenTypeCode
WHEN MATCHED THEN UPDATE SET Name = s.Name
WHEN NOT MATCHED THEN INSERT (SpecimenTypeCode, Name) VALUES (s.SpecimenTypeCode, s.Name);

MERGE ref.EmbeddingMedium AS t
USING (VALUES (N'PARAFFIN', N'Paraffin'), (N'OCT', N'OCT (frozen)'), (N'AGAR', N'Agar (vibratome)'), (N'GMA', N'GMA plastic')) AS s (MediumCode, Name)
ON t.MediumCode = s.MediumCode
WHEN MATCHED THEN UPDATE SET Name = s.Name
WHEN NOT MATCHED THEN INSERT (MediumCode, Name) VALUES (s.MediumCode, s.Name);

-- Species: the LIMS codes (as in the pilot), each standing for one of PHL.exe's (set SPECI, December 2026; the
-- migration maps PHL codes through legacy.MapValue SPECIES). PHL.exe has no organoid code.
MERGE ref.Species AS t
USING (VALUES (N'MOUSE', N'Mouse (Mus musculus)'), (N'RAT', N'Rat (Rattus norvegicus)'), (N'HUMAN', N'Human'),
              (N'PDX', N'PDX model (human xenograft in mouse)'), (N'ORGANOID', N'Organoid line'), (N'BLT', N'Humanized mouse (BLT)'),
              (N'MUSXDOG', N'Canine xenograft in mouse'), (N'DOG', N'Dog'), (N'CAT', N'Cat'), (N'LION', N'Other felid'), (N'PIG', N'Pig'),
              (N'RABBIT', N'Rabbit'), (N'RHESUS', N'Rhesus macaque'), (N'MACAQUE', N'Macaque (PHL.exe code PM)'), (N'AGM', N'African green monkey'),
              (N'SOOTY', N'Sooty mangabey'), (N'CHIMP', N'Chimpanzee'), (N'ZEBRAFISH', N'Zebrafish'), (N'FROG', N'Clawed frog (Xenopus)'),
              (N'WOODCHUCK', N'Woodchuck'), (N'OTHER', N'Other')) AS s (SpeciesCode, Name)
ON t.SpeciesCode = s.SpeciesCode
WHEN MATCHED THEN UPDATE SET Name = s.Name
WHEN NOT MATCHED THEN INSERT (SpeciesCode, Name) VALUES (s.SpeciesCode, s.Name);

-- Fixatives: PHL.exe's list (set FIXAT, December 2026). NONE is fresh or frozen tissue.
MERGE ref.Fixative AS t
USING (VALUES (N'10%NBF', N'10% neutral buffered formalin'), (N'4%PFA', N'4% paraformaldehyde'), (N'70%ETOH', N'70% ethanol'),
              (N'ZINCFORM', N'Zinc formalin'), (N'BOU', N'Bouin''s'), (N'CAR', N'Carnoy''s'), (N'TEL', N'Telly''s'), (N'HISTOCHO', N'HistoChoice'),
              (N'MULTI', N'Multiple fixatives'), (N'NONE', N'None (fresh or frozen)'), (N'UNKNOWN', N'Unknown'), (N'OTHER', N'Other')) AS s (FixativeCode, Name)
ON t.FixativeCode = s.FixativeCode
WHEN MATCHED THEN UPDATE SET Name = s.Name
WHEN NOT MATCHED THEN INSERT (FixativeCode, Name) VALUES (s.FixativeCode, s.Name);

-- Billing sections, in worksheet order.
MERGE ref.ServiceSection AS t
USING (VALUES (N'NECRO', N'Necropsy', N'NECRO', 1), (N'BLOOD', N'Blood / clinical path', N'BLOOD', 2),
              (N'TRIM_EMBED', N'Trim / embed', N'EMBED', 3), (N'MICROTOMY', N'Microtomy', N'MICRO', 4),
              (N'STAIN', N'Staining / molecular', N'STAIN', 5), (N'IMAGE', N'Imaging', N'IMAGE', 6),
              (N'PATH', N'Pathology', N'PATHO', 7)) AS s (SectionCode, Name, DefaultAreaCode, SortOrder)
ON t.SectionCode = s.SectionCode
WHEN MATCHED THEN UPDATE SET Name = s.Name, DefaultAreaCode = s.DefaultAreaCode, SortOrder = s.SortOrder
WHEN NOT MATCHED THEN INSERT (SectionCode, Name, DefaultAreaCode, SortOrder) VALUES (s.SectionCode, s.Name, s.DefaultAreaCode, s.SortOrder);

-- Request types: PHL.exe's 22 active ones (set REQTY, December 2026) and XENIUM (the LIMS's own; PHL.exe has none). Every request is the MHL lab's (HP):
-- the pathology lab stopped making its own in July 2022. Turnaround days are guesses (PHL.exe's TURNA covers only
-- retired types); the pilot's core/defs.mjs REQUEST_TYPES has each type's work areas and estimate plan.
MERGE ref.RequestType AS t
USING (VALUES
    (N'NEC-PATH', N'Necropsy, stained slides and pathology', N'HP', N'NECRO', 30, 1),
    (N'NEC-HSTAIN', N'Necropsy and stained slides, no pathology', N'HP', N'NECRO', 21, 2),
    (N'NEC-MCRT', N'Necropsy to unstained slides', N'HP', N'NECRO', 14, 3),
    (N'NEC-BLOCK', N'Necropsy to paraffin blocks', N'HP', N'NECRO', 14, 4),
    (N'NEC-TISSUE', N'Necropsy, tissue harvest only', N'HP', N'NECRO', 7, 5),
    (N'NEC-MOLEC', N'Necropsy with molecular work and pathology', N'HP', N'NECRO', 30, 6),
    (N'TRM-PATH', N'Fixed tissue to stained slides, with pathology', N'HP', N'TRIMM', 21, 7),
    (N'TRM-HSTAIN', N'Fixed tissue to stained slides, no pathology', N'HP', N'TRIMM', 14, 8),
    (N'TRM-MCRT', N'Fixed tissue to unstained slides', N'HP', N'TRIMM', 10, 9),
    (N'TRM-BLOCK', N'Fixed tissue to paraffin blocks', N'HP', N'TRIMM', 10, 10),
    (N'TRM-MOLEC', N'Fixed tissue with molecular work and pathology', N'HP', N'TRIMM', 30, 11),
    (N'MCRT-STAIN', N'Stained slides from blocks, no pathology', N'HP', N'MICRO', 14, 12),
    (N'MCRT-PATH', N'Stained slides from blocks, with pathology', N'HP', N'MICRO', 21, 13),
    (N'MCRT-ONLY', N'Sections from blocks only (serial, step or complex)', N'HP', N'MICRO', 7, 14),
    (N'MCRT-MOLEC', N'Molecular work from blocks or cores, with pathology', N'HP', N'MICRO', 30, 15),
    (N'STAIN-ONLY', N'Staining of unstained slides, no pathology', N'HP', N'STAIN', 7, 16),
    (N'STAIN-PATH', N'Staining of unstained slides, with pathology', N'HP', N'STAIN', 14, 17),
    (N'PATH-ONLY', N'Pathology of slides or digital images', N'HP', N'PATHO', 14, 18),
    (N'IMAGE-WSI', N'Slide scanning only', N'HP', N'IMAGE', 5, 19),
    (N'BLOOD', N'Blood (clinical pathology)', N'HP', N'BLOOD', 3, 20),
    (N'XENIUM', N'10x Xenium spatial', N'HP', N'MICRO', 30, 21),
    (N'LABOR', N'Labor', N'HP', N'ENTRY', 14, 22),
    (N'TECH-DEV', N'Technical development', N'HP', N'ENTRY', 30, 23)
) AS s (RequestTypeCode, Name, LabCode, StartAreaCode, TurnaroundDays, SortOrder)
ON t.RequestTypeCode = s.RequestTypeCode
WHEN MATCHED THEN UPDATE SET Name = s.Name, LabCode = s.LabCode, StartAreaCode = s.StartAreaCode, TurnaroundDays = s.TurnaroundDays, SortOrder = s.SortOrder
WHEN NOT MATCHED THEN INSERT (RequestTypeCode, Name, LabCode, StartAreaCode, TurnaroundDays, SortOrder)
                      VALUES (s.RequestTypeCode, s.Name, s.LabCode, s.StartAreaCode, s.TurnaroundDays, s.SortOrder);

-- Codes the first versions of this script seeded and PHL.exe's lists replaced (December 2026): kept for any rows that
-- use them, but no longer offered.
UPDATE ref.RequestType SET IsActive = 0 WHERE RequestTypeCode IN (N'NECRO-FULL', N'HISTO', N'CUT-STAIN', N'MOLEC', N'SCAN');
UPDATE ref.Fixative SET IsActive = 0 WHERE FixativeCode IN (N'ZNFORM', N'ETOH70', N'FRESH');

MERGE sec.Role AS t
USING (VALUES
    -- The lab's roles (open question 12, December 2026): staff, IHC staff, billing, pathologist, lab manager and
    -- administrator; plus read-only access and access to restricted human material, which go with any of them.
    (N'LAB_STAFF',      N'Staff',                N'Requests, labels, tracking, necropsy, histology and bloodwork'),
    (N'IHC_STAFF',      N'IHC staff',            N'IHC and Xenium work, worksheets, the antibody catalog and stock'),
    (N'BILLING_ADMIN',  N'Billing',              N'Review charges, approve price lists, release billing batches'),
    (N'PATHOLOGIST',    N'Pathologist',          N'Diagnoses, pathology and cytology sign-out, amendments'),
    (N'LAB_MANAGER',    N'Lab manager',          N'Animal details after necropsy, staff productivity (also pathologist and administrator), reference data and protocols'),
    (N'SYSTEM_ADMIN',   N'Administrator',        N'Users and roles, settings, technical administration'),
    (N'READ_ONLY',      N'Read only',            N'Search and view records'),
    (N'HUMAN_TISSUE',   N'Human tissue access',  N'See restricted human donor, PDX and organoid records')
) AS s (RoleCode, Name, Description)
ON t.RoleCode = s.RoleCode
WHEN MATCHED THEN UPDATE SET Name = s.Name, Description = s.Description
WHEN NOT MATCHED THEN INSERT (RoleCode, Name, Description) VALUES (s.RoleCode, s.Name, s.Description);

-- Charge rules. See docs/price-list-review-CY2027.md, findings 6 and 7, and docs/open-questions.md 4, 5 and 32.
-- STAT: no surcharge (the lab, December 2026); STAT changes the priority and brings the due date forward. Kept disabled.
IF NOT EXISTS (SELECT 1 FROM billing.ChargeRule WHERE RuleCode = N'STAT_SURCHARGE')
    INSERT INTO billing.ChargeRule (RuleCode, RuleType, IsEnabled, ChargeCode, ParametersJson, Notes)
    VALUES (N'STAT_SURCHARGE', N'STAT_SURCHARGE', 0, NULL, N'{"perSubject": true, "units": 1}',
            N'Not used: the lab charges no STAT surcharge (December 2026). Legacy PHL added <lab>009050 per STAT PHL#.');
-- Image analysis by a pathologist: PA001004, one unit per 6 slides by default (the lab, December 2026). Cytology review
-- uses the same code and rate, one unit per 6 cytology slides signed out on a request. In the pilot the pathologist
-- enters it (with the units, which they may change); the rule stays disabled until the C# port has that step, and
-- ImageAnalysisLaborRule must then count slides, not multiplex targets.
IF NOT EXISTS (SELECT 1 FROM billing.ChargeRule WHERE RuleCode = N'WSI_ANALYSIS_LABOR')
    INSERT INTO billing.ChargeRule (RuleCode, RuleType, IsEnabled, ChargeCode, ParametersJson, Notes)
    VALUES (N'WSI_ANALYSIS_LABOR', N'IMAGE_ANALYSIS_LABOR', 0, NULL,
            N'{"laborUnitsPerBlock": 1, "imagesPerBlock": 6, "rounding": "WholeBlocksRoundUp"}',
            N'Image analysis by a pathologist: PA001004, one per 6 slides (7 slides is 2), slides not targets (the lab, December 2026).');

COMMIT TRANSACTION;
PRINT N'Reference data seeded.';
GO
