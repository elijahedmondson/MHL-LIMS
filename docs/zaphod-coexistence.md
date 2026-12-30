# Working alongside Zaphod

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

## MHL numbers: open question 107

After cutover the LIMS makes the MHL numbers, but Zaphod looks them up in FASDATA's `phl_phl_no`, which PHL.exe no longer fills. The LIMS database now has **`zaphod.phl_phl_no`** (`db/180_zaphod_bridge.sql`). This view has a row for every MHL number in the LIMS that is not cancelled, in exactly the shape of FASDATA's table, with the ZAP number in `p_comment` and the group code in `p_group`, plus `made_in_lims`. There are two ways to use it, and C&SS must choose one:

**A. C&SS copies the new numbers into FASDATA (Zaphod unchanged).** `tools/zaphod-bridge/copy-new-mhl-numbers-to-fasdata.sql` adds each MHL number the LIMS made that `phl_phl_no` lacks, marking the rows it adds `p_update_user = 'LIM'`. It keeps those rows up to date and never touches PHL.exe's rows. Run every few minutes as a SQL Server Agent job, it needs an operating system (CmdExec) step that runs `sqlcmd -b` with the script's two variables; a T-SQL step can't read them. It also needs:
- the LIMS database on the same server as FASDATA, or a linked server;
- C&SS's agreement to write to FASDATA (they own it);
- confirmation of `phl_phl_no`'s keys and triggers.

It has a dry-run mode, which is the default. The LIMS application itself never writes to FASDATA.

**B. Zaphod reads the LIMS (FASDATA not written).** Rebuild Zaphod with `gcstrLegacyDB` set to the LIMS database, and change the query in `Animals.vb` to read `zaphod.phl_phl_no`. The investigator lists already name `FASDATA.dbo.ssg_investigators` in full, so they keep working, but only if the LIMS database is on Zaphod's server (fr-s-cs-db-05). Zaphod's users need SELECT on the view.

Either way, the **Zaphod page's "Check MHL numbers"** lists the MHL numbers the LIMS made (on requests with a study, received in the last 120 days) that FASDATA's `phl_phl_no` does not have. With option A working, this list stays empty. With option B, it lists every new number, because FASDATA is no longer used.

## Investigators

Zaphod's studies name investigators by registry number (`ssg_investigators.i_inves_no`), and staff can add investigators from Zaphod. The LIMS reads new registry investigators with the studies. Investigators made at New request are not written back to the registry. So for a study, the investigator must exist in Zaphod first (staff add them there, as today). When the study comes across, the LIMS links its own copy of that person by name.
