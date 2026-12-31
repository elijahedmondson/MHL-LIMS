# Working alongside Zaphod

> **31 December 2026: the lab decided to replace PHL.exe and Zaphod at the same go-live.** Nobody will use Zaphod with the LIMS after go-live, so the copy job for MHL numbers (option A below, `tools/zaphod-bridge`) is **on hold**: it is kept in case the plan changes, but nothing asks C&SS to install it. Until go-live, Zaphod is where necropsy and pathology are done and the LIMS is being built and tried alongside it. The studies feed below still keeps the LIMS's studies in step with Zaphod, which matters for testing and for parallel running. At go-live:
> - the final migration brings Zaphod's records across;
> - `Zaphod:OwnsStudies` is turned off, so New request makes studies again;
> - the Zaphod sync is turned off.
>
> The rest of this note describes the PHL.exe-first plan as it was prepared.

December 2026, Cutover part 1. Zaphod (the in-house necropsy and pathology program) stays in use until the LIMS replaces it ("Then: Replace Zaphod" in `docs/build-plan.md`). PHL.exe goes read-only at cutover. From then on the LIMS makes the requests and MHL numbers, and Zaphod still records necropsies and pathology. This note says how the two keep working together. It was written from Zaphod's source code (`_local-only/Source Projects/Zaphod`, kept out of the repository).

## What Zaphod reads from PHL.exe's side

Zaphod opens two databases on its server (fr-s-cs-db-05): its own, ZAPHOD, and FASDATA (the constants `gcstrServer` and `gcstrLegacyDB` in `Zaphod.vb`; changing them means rebuilding Zaphod). From FASDATA it reads:

| What | Where in Zaphod | Used for |
|---|---|---|
| `phl_phl_no`: `p_phl_no, p_req_id, p_study_no, p_an_no, p_comment, p_group`, looked up by MHL number | `Animals.vb`, when staff add an animal ("Please Enter PHL Number") | The animal's request number and animal number; **the ZAP number is read from `p_comment`** (where PHL.exe staff typed it); the group from `p_group` ("M1" becomes "M01"). The ZAP number and group must already be in Zaphod's own `tblStudies` and `tblGroup`, or Zaphod says "Zap Number From Tracking System Not Found In Zaphod!" |
| `ssg_investigators` (system PHL, active) | `Investigator.vb`, `Studies.vb`, `PathologyStatus.vb` | The investigator list for studies |
| `ssg_investigators` (inserts, through a synonym in ZAPHOD) | `NewInvestigator.vb` | Staff add investigators from Zaphod |

`phl_request` is not read: Zaphod knows a request only by the number in `phl_phl_no`.

## Studies are made in Zaphod

Zaphod needs every study and group in its own tables before an animal can be added, and the LIMS cannot write there. So, while Zaphod is in use, **studies are made in Zaphod**, as today, and the LIMS reads them:

- **Zaphod page** (`/zaphod`, "Bring studies up to date from Zaphod"): reads `tblStudies`, `tblGroup` and the investigator registry, read-only, and adds or updates `lims.Study`, `lims.StudyGroup` and `lims.Investigator` with the migration's rules (`MhlLims.Domain.Core.ZaphodFeed`; migration scripts 100 and 210).
  - New registry investigators are added. An investigator made in the LIMS with the same last name and first name (its first word, as the registry adds middle initials), no registry number and no different e-mail address gets the number instead of a duplicate.
  - New studies and groups are added, and Zaphod's changes to titles, remarks, the obsolete flag, investigators and groups are followed. Nothing is deleted.
  - A study made in the LIMS under a ZAP number Zaphod also has is left alone and reported.
  - It needs the new "sync Zaphod" permission (lab staff, IHC staff, pathologists, the lab manager). It can also run on a schedule on the server (`Zaphod:SyncEveryMinutes`, off by default). Each study added or changed is in the audit log; a scheduled run is recorded there as SYSTEM\zaphod-sync (the tables' own history shows "system").
- **New request** makes no new study or ZAP number while `Zaphod:OwnsStudies` is on (the default). Staff make the study in Zaphod, bring studies up to date, then choose it as an existing study. If the animal list names groups that the study does not have in Zaphod, New request warns that Zaphod will not know them.
- Connections: `ConnectionStrings:Zaphod` (the ZAPHOD database) and FASDATA (`ConnectionStrings:Phl`, or `ConnectionStrings:Nas`). `Invoke-LimsBuild.ps1 -SetAppConnection` sets both from `migration/config/sources.psd1`. Both are opened read-only.

When the LIMS replaces Zaphod, turn `Zaphod:OwnsStudies` off: New request then makes studies again.

## MHL numbers: open question 107, option A

After cutover the LIMS makes the MHL numbers, but Zaphod looks them up in FASDATA's `phl_phl_no`, which PHL.exe no longer fills. **Decided by the lab on 30 December 2026: option A.** Zaphod cannot be rebuilt, which rules out the other option (changing Zaphod to read the LIMS). So the LIMS's numbers are copied into FASDATA:

- The LIMS database has **`zaphod.phl_phl_no`** (`db/180_zaphod_bridge.sql`). This view has a row for every MHL number in the LIMS that is not cancelled, in exactly the shape of FASDATA's table, with the ZAP number in `p_comment` and the group code in `p_group`, plus `made_in_lims`.
- **C&SS installs the copy in FASDATA** with `tools/zaphod-bridge/install-in-fasdata.sql`. It adds a synonym for the view and the procedure `dbo.usp_mhl_copy_lims_mhl_numbers`, which runs a dry run unless asked otherwise. Run with `CreateJob = 1`, it also creates a SQL Server Agent job that runs the copy every two minutes; the job is created disabled and is turned on at cutover. An existing job is never changed.
- The copy adds each MHL number the LIMS made that `phl_phl_no` lacks for that lab and request, marked `p_update_user = 'LIM'`. It keeps those rows up to date and never touches PHL.exe's rows or deletes anything. `tools/zaphod-bridge/README.md` is the guide for C&SS: prerequisites, permissions, a test run in FASTEST, how to watch it and how to undo it.
- The LIMS application never writes to FASDATA. Only the job does, under its owner's permissions.

What it needs from C&SS:
- The production LIMS database on FASDATA's server (fr-s-cs-db-05), or a linked server on FASDATA's server that points to the LIMS's server.
- A job owner: if it isn't sysadmin, it needs `EXECUTE` on the procedure. Whichever account runs the step needs `SELECT` on the LIMS's `zaphod` schema.
- Before the first real run, checks of `phl_phl_no`'s keys, triggers and column collations, and that no row is already marked `LIM` (the README lists the queries).

The **Zaphod page's "Check MHL numbers"** shows how many rows the job has copied and when it last added or updated one. It also lists the MHL numbers the LIMS made (on requests with a study, received in the last 120 days) that `phl_phl_no` does not have yet. With the job running, nothing older than a few minutes should be listed.

`phl_phl_no` keeps 10 characters of an animal number, so New request warns when an animal number on a request with a study is longer. A cancelled MHL number leaves the view but stays in `phl_phl_no`, because the copy deletes nothing.

## Investigators

Zaphod's studies name investigators by registry number (`ssg_investigators.i_inves_no`), and staff can add investigators from Zaphod. The LIMS reads new registry investigators with the studies. Investigators made at New request are not written back to the registry. So for a study, the investigator must exist in Zaphod first (staff add them there, as today). When the study comes across, the LIMS links its own copy of that person by name.
