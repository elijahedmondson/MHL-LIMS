# Legacy data migration (PHL.exe and Zaphod → MHL LIMS)

This folder brings the old tracking/billing history (PHL requests, PHL numbers, tracking, charges) and the old Zaphod studies (animals, necropsy, pathology) into the LIMS database.

> **Status: rehearsing on the development server.** The read-only snapshot (14–15 December 2026) found every column the loaders need in ZAPHOD, FASDATA and FASRETIRE. C&SS granted the migration account SELECT on the PHL tables and the right to create a database on fr-s-cs-db-05d. The first rehearsal (22 December 2026, requests received since 31 August 2026) ran with no errors and reconciled PHL to the cent; the loaders were then fixed for what it showed in Zaphod's data (see "First rehearsal" below). Everything is built to fail safely: legacy databases are only ever read, each loader runs in one transaction, and every correction or skipped row is logged.

## How it works

```
 legacy databases ──read-only──▶  stage.*  (raw copies)  ──clean views──▶  loaders  ──▶  lims / billing / path / trk
 (PHL, PHL archive, Zaphod)        Copy-LegacyToStage.ps1   005_stage_views.sql  100…230        + legacy.IdCrosswalk
                                                                                                 + legacy.LoadIssue
```

* Legacy data never goes straight into the LIMS tables. It is copied unchanged into a `stage` schema first, so loads can be repeated and reviewed.
* Every migrated row is recorded in `legacy.IdCrosswalk` (old key → new row), so an old PHL#, request id or ZAPNbr can still be found. Every migrated row is flagged `IsLegacy = 1` where the table has that column.
* Everything the loaders correct, skip or want a person to look at is written to `legacy.LoadIssue`. `legacy.MapValue` holds the editable translation tables (severity words, neoplasm words, species, request types, ...).

## What you need first

1. **Read access** to the legacy databases with Windows authentication. PHL.exe's `fas.ini` names FASPROD and FASRETIREPROD, but the PHL server (fr-s-cs-db-05) has only FASDATA, FASRETIRE and Zaphod (lookup 18), and FASDATA holds every PHL table, live to the day. So the config reads PHL from **FASDATA**, the archive from **FASRETIRE** and Zaphod from **ZAPHOD** (open question 103 asks C&SS to confirm). C&SS granted SELECT on the FASDATA tables the loaders read in December 2026; check what you have with `Invoke-LegacySchemaSnapshot.ps1`.
2. A **development** database you can write to. For MHL that is a database you create yourself on **fr-s-cs-db-05d** (C&SS gave the migration account CREATE DATABASE there): `Initialize-StageDatabase.ps1` creates it and builds the LIMS schema. Never use a production server.
3. Windows PowerShell 5.1 (or PowerShell 7) and a development SQL Server 2017 or later; 2019 or later is what the scripts were written for (they use `CONCAT_WS`, `DROP TABLE IF EXISTS`, `CREATE OR ALTER`). **sqlcmd and SSMS are not needed:** `Invoke-SqlFile.ps1` runs the SQL files.
4. Permission to copy production records into the development database (ask C&SS or your data steward). Real animal and investigator data must stay out of Git: `pilot/data`, `migration/out` and `migration/config/sources.psd1` are already git-ignored.
5. **Tell the C&SS DBA before a full-size load** (disk space; see "Disk space" below). The first rehearsal is small.

## Steps

Run everything from the `migration\scripts` folder in Windows PowerShell. Each command starts with `powershell -ExecutionPolicy Bypass -File`, shortened to `PS>` below. Every script takes `-ConfigPath ..\config\sources.psd1`.

| # | Step | Command | What to check |
|---|---|---|---|
| 1 | Copy `config\sources.example.psd1` to `config\sources.psd1` and fill in server and database names | — | no user names or passwords go in this file |
| 2 | Look at the legacy schemas (read-only) | `PS> .\Invoke-LegacySchemaSnapshot.ps1 -ConfigPath ..\config\sources.psd1` | each source says "connected"; row counts and date ranges in `out\*.csv` |
| 2a | Optional: answer open questions from the legacy data (read-only) | `PS> .\Invoke-OpenQuestionLookups.ps1 -ConfigPath ..\config\sources.psd1` | `out\lookup-summary.csv`; each `out\lookup-NN-*.csv` is the "Lookup NN" named in `docs\open-questions.md` |
| 3 | Create the development database, the LIMS schema and the migration support objects | `PS> .\Initialize-StageDatabase.ps1 -ConfigPath ..\config\sources.psd1` | "created MhlLims_Dev", "LIMS schema built" and a table count per schema. Once built, running it again only re-runs `000_support.sql`. If the build stops with an error, send the log; after the fix, `-Recreate` drops and rebuilds the database (only one this script created) |
| 4 | Copy the legacy tables into `stage` | first rehearsal: `PS> .\Copy-LegacyToStage.ps1 -ConfigPath ..\config\sources.psd1 -Since 2026-08-31`; full copy: the same without `-Since` (add `-WhatIf` to see what would be copied) | row counts per table; no "not readable" warnings |
| 5 | Check the stage tables have the columns the loaders need | `PS> .\Invoke-SqlFile.ps1 -ConfigPath ..\config\sources.psd1 -File ..\sql\010_check_stage.sql` | **fix every BLOCKING item** (see below) |
| 6 | (inside step 8) Create the clean views | `005_stage_views.sql` runs at the start of `run_all.sql` | no errors |
| 7 | Review `legacy.MapValue` | `PS> .\Invoke-SqlFile.ps1 -ConfigPath ..\config\sources.psd1 -File ..\sql\015_show_maps.sql` | have pathologists and the lab lead confirm the rows marked "guess" |
| 8 | Load | `PS> .\Invoke-SqlFile.ps1 -ConfigPath ..\config\sources.psd1 -File ..\sql\run_all.sql` (or `000`, `005`, `100`, `110`, `120`, `130`, then `200`–`235` one at a time) | each loader prints a summary line; `legacy.LoadRun` shows SUCCEEDED; it stops at the first error and names the file and line |
| 9 | Reconcile | `900_reconcile.sql` (PHL) and `910_reconcile_zaphod.sql` run at the end of `run_all.sql`, or on their own with `Invoke-SqlFile.ps1` | see below |
| 10 | Resolve issues, fix maps, re-run | section D of `900_reconcile.sql` lists `legacy.LoadIssue` by code; `PS> .\Invoke-SqlFile.ps1 -ConfigPath ..\config\sources.psd1 -File ..\sql\920_review_rehearsal.sql` explains them (read-only: NAS links, why cases were not signed, tissue finding words, cause of death, Zaphod animals that matched several lines) | loaders add only what is not loaded yet, so re-running is safe; after loader fixes, start again with `-Recreate` |

`Invoke-SqlFile.ps1` shows PRINT messages and result sets on screen and saves them in a new folder `out\runs\<date-time>-<file>\` (`log.txt` and one CSV per result set). The LIMS team can read that folder directly; nothing needs to be emailed.

Run the PHL scripts (100–130) before the Zaphod scripts (200–235): Zaphod animals are matched to the PHL subjects. `235` signs out pathology cases and can be run again after problems are fixed.

### First rehearsal: a smaller copy

`Copy-LegacyToStage.ps1 -Since 2026-08-31` copies only the PHL requests received in contract year 2027 so far (about 700 by mid-December 2026), plus the earlier requests that hold one of their MHL numbers (the animal's first request, earlier follow-ons), with their MHL numbers, tracking and charges, and only the Zaphod animals of the MHL numbers received since the date, with their studies, necropsies, pathology and bloodwork. Code tables, investigators, NAS requests, Zaphod dictionaries and protocols are copied whole. Every stage table is created, so the check and the views work exactly as for the full copy, and the loaders and reconcile reports run on the subset in minutes. Fix what the first run finds, then start again from an empty database for the full copy:

```
PS> .\Initialize-StageDatabase.ps1 -ConfigPath ..\config\sources.psd1 -Recreate
PS> .\Copy-LegacyToStage.ps1 -ConfigPath ..\config\sources.psd1
PS> .\Invoke-SqlFile.ps1 -ConfigPath ..\config\sources.psd1 -File ..\sql\010_check_stage.sql
PS> .\Invoke-SqlFile.ps1 -ConfigPath ..\config\sources.psd1 -File ..\sql\run_all.sql
```

The first rehearsal (22 December 2026) ran without errors; PHL reconciled to the cent, and `920_review_rehearsal.sql` explained the Zaphod gaps (fixed for the second rehearsal: NAS keys, follow-on requests, Zaphod tissue codes, cause of death, correlation counting). The second rehearsal (23 December 2026; 1,278 requests, $898,817 of charges) reconciled PHL to the cent again and loaded every Zaphod animal (442, all matched by MHL number and request number), all 186 pathology cases and 562 diagnoses, and signed 125 of the 139 cases Zaphod had completed (11 have no tissue read, 3 miss a correlation). It showed Zaphod's nameless organ 0 (211 necropsy rows), now loaded as "General (no organ)", and PA-lab copies of HP requests are now linked to them; a larger rehearsal (`-Since 2021-08-31`, about a tenth of the data, with PA copies) checks both and the timing before the full load.

The third rehearsal (23 December 2026, `-Since 2021-08-31`: 17,685 requests, $10.97 million of charges, 10,198 Zaphod animals, 4,165 pathology cases) reconciled PHL to the cent, loaded every animal, necropsy organ, tissue and diagnosis, linked 905 PA copies to their HP requests and signed 3,352 of 3,777 completed cases. Every PHL loader took seconds, but `230` took 13 minutes and `235` 25 minutes, and section E of `900_reconcile.sql` ran for over an hour: per-case and per-request subqueries over the stage tables, which grow with the square of the data. They now group each table once and join (and print progress lines with the elapsed time), so the full load should take well under an hour of loading; if a progress line stops moving for more than an hour, stop it with Ctrl+C (everything already loaded stays) and send the log. After loader changes always start again with `Initialize-StageDatabase.ps1 -Recreate`: the loaders only add rows, and a schema change (for example the longer cause-of-death comment) needs a fresh database.

### Disk space

From the snapshot row counts (December 2026): PHL has about 3.3 million rows to copy (the largest, `phl_tracking`, 2.0 million), the archive about 0.26 million, and Zaphod about 3.6 million (the largest, `tblNecropsyOrgans`, 1.1 million). Estimated from the column sizes, the stage copy takes roughly 2–4 GB and the loaded LIMS tables, indexes and crosswalk about as much again, so **plan for 5–10 GB of data files after a full load**. Each loader runs in one transaction, so the transaction log can grow by a few GB during the largest one (tracking) even in SIMPLE recovery, which `Initialize-StageDatabase.ps1` sets when it creates the database (for an existing database it only warns). Asking for **about 20 GB of room** leaves a safe margin. The `-Since 2026-08-31` rehearsal needs well under 1 GB.

### Reading the check in step 5

`010_check_stage.sql` lists every table and column the loaders read. **KNOWN** columns were decoded from the legacy source code. **ASSUMED** columns are inferred, mainly the ID column of each Zaphod dictionary (`OrganID`, `FateID`, ...) and `PathologyDiagnosisID` / `PathologyFindingID`. If one is named differently, open `out\ZAPHOD-columns.csv` from step 2, find the real name, and change it in the loader (a search for the assumed name is enough). Do not run a loader whose group shows blocking items.

### Reading the reconcile output (step 9)

* **A, counts:** `NotMigrated` should be explained by skipped rows in `legacy.LoadIssue`.
* **C, money:** per lab, the legacy total (units × price) and the migrated total should match for both Released and Pending. A difference means rows were skipped (zero units, no request, credits with no original). Compare the released batches with the old Rpt080 reports for the same dates.
* **Also in C:** the legacy amounts that were *not* loaded, grouped by reason, and a profile of the legacy extract dates (a date such as 1900-01-01 is a "never extracted" marker; dates before 1950 are treated as not extracted).
* **E and F:** a short list of requests whose subject count or charges differ, and 25 random ones, to check side by side in PHL.exe.
* **910, Zaphod:** how animals were matched (almost all should be `PHL+REQ`), animals with no PHL match (usually requests that live only in the PHL archive database: load the archive, then re-run `210`–`235`), and the cases blocked from signing.

## Decisions built in

These are choices made so loading could proceed; each is easy to change and should be confirmed.

1. **Request numbers keep the legacy id.** If the same id exists in both labs, the PA one gets `-PA` (open question 8). Such a PA request is PHL.exe's copy of the HP request into the pathology lab, which is no longer used; it is linked to the HP request like a follow-on (item 8, open question 85).
2. **PHL numbers may repeat** across legacy requests (`IsLegacy = 1`); new numbers stay unique.
3. **Money is never repriced.** Legacy charges keep the price they were charged at. Extracted charges load as RELEASED (locked) in one batch per lab and extract date. **Charges with no extract date load as PENDING and must be reviewed before any billing batch is created** (except those on requests marked No charge or Cancelled, and those dated before 2017, which load as VOID and are logged: the lab's decision, December 2026). An extract date before 1950 is read as a placeholder, not an export. Charges with zero units, a negative price or no request are skipped and logged, never loaded at a changed amount.
4. **Pathology cases load as DRAFT; `235` signs only the ones Zaphod had completed.** A case is signed only if Zaphod's PathologyComplete flag is set, Zaphod recorded a completion date, and everything in the case loaded (tissue and diagnosis counts match, nothing PENDING, no untranslated words). The signer is recorded as `LEGACY\MIGRATION` (Zaphod does not store who signed), the time is Zaphod's completion date, and the frozen version-1 snapshot (format `migrated-from-zaphod-v1`) says so. Blocked cases are listed as `SIGN_BLOCKED` with the reasons. Necropsies are APPROVED only if the approver, approval date *and* Zaphod's approved flag all agree.
5. **Neoplasm, severity and tissue-result words are translated through `legacy.MapValue`.** The neoplasm and severity rows come from Zaphod's real lists and the lab's answers (December 2026); the tissue-result rows are still guesses. Unmapped words are logged, not guessed. Hematopoietic neoplasms (Zaphod codes HN and Hx) load as neoplasms; their Disseminated / Localized extent is not migrated.
6. **Zaphod animals that cannot be matched to exactly one PHL subject are not loaded.** They are listed, never silently dropped. A follow-on request's lines count as their first line, so a family of requests is one candidate. When the only candidate is not the request Zaphod recorded (its ReqNbr is not among the migrated requests), the animal is loaded on that candidate and listed for review (`ANIMAL_MATCHED_TO_OTHER_REQUEST`).
7. **Users:** initials and user names that match an active `sec.AppUser` are linked to it; everything else becomes an inactive `LEGACY\<name>` placeholder. Create the real users first and the history attaches to them.
8. **Follow-on requests are linked** as in the pilot: 270214A and 270214B point at 270214, and their repeated MHL numbers point at the first line, which holds the animal's necropsy and pathology. PA copies join the HP request's family, right after the HP request at each step.
11. **Zaphod's organ 0**, which has no name, loads as an inactive organ "General (no organ)" (`legacy.MapValue` `ZAPHOD_ORGAN`, open question 118). The diagnoses Zaphod lists on organ 0 (it offers them in its cause-of-death list) are tied to that organ; protocol steps on organ 0 are not loaded (their wording has no column yet).
9. **NAS requests:** only MHL's (and any named on a request) are loaded, keyed by the CS number's digits because FASDATA's NasRequestId is empty.
10. **Zaphod tissue codes and cause of death** go through `legacy.MapValue` (`TISSUE_RESULT`, `TISSUE_FINDING_LABEL`, `COD_KIND`); Zaphod's own words are kept in the comments. Which LIMS result each code becomes is for the pathologists to confirm (open questions 115 and 116).

## What is not migrated yet

Bloodwork results and ranges, trim protocols, Zaphod role flags, the IHC request history from phlrequest (needs a data export from its host), and any stored report files. They are staged where a table exists, so they can be added later without another extraction. The SQL schema has no clinical-pathology tables yet (the pilot has them).

## Known limits

* **One-way and one-shot per row.** A loader adds rows that are not in `legacy.IdCrosswalk`; it does not update rows already loaded. In particular, a charge loaded as PENDING in a rehearsal stays PENDING even if PHL extracts it later, and would then be billed twice. **For the real cutover, load into an empty LIMS database from a fresh copy** (rehearsal loads are for checking). Edits made to old legacy rows after a load never arrive.
* Subject updates by `210` create temporal-history rows in `history.Subject` (one per matched animal). That is expected.
* Copying a legacy table is one transaction per table (delete old copy, bulk copy, tag), so an interrupted copy cannot leave half a table behind.
* The loaders are set-based and should handle hundreds of thousands of rows, but they have not been timed.
* Windows authentication only; scripts never accept or store a password.
