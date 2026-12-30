# NAS open work: importing NAS's spreadsheet to keep NAS budgets up to date

December 2026, pilot version 15. This note is about the lab's request to import the open-work spreadsheet from NAS (the NCI-Frederick accessioning and billing website, Account › Work, *Open* tab, exported to Excel) so that the NAS budgets in the LIMS stay current.

## What the export holds

The file is `YourOpenWork.xlsx`, with one sheet called "Your Work" that has one row for each open NAS request of the service area. A sample of the real export (December 2026) had 119 rows, every one of them for MHL. It has 17 columns:

| Column | What the LIMS does with it |
|---|---|
| Request ID (CS012345) | The NAS number. It is matched to `nas.number` without regard to case, spaces or dashes. |
| Submitted (Excel date and time) | Kept as `nasInfo.submitted`. A NAS request added by the import uses it as its date. |
| Requester ("First Last") | The investigator on NAS requests that the import adds. Rows with no requester use the supervisor. |
| Supervisor ("Last, First") | Kept. It is also used to split the requester's name when the two are the same person. |
| Lead Service Area | Rows for another service area are left out. |
| Status | Decides whether the estimate counts as authorized (see below). |
| Estimate ("$4,250.00", shown to the dollar) | Becomes the authorized amount once NAS has authorized it. |
| Tags, Institute/Division, Study or Project Name, Colleagues / Authorized Users, Additional Comments | Kept as information (`nasInfo`). The project name becomes the description of an added NAS request. |
| Total Billed Amount | Kept as `nas.billed`, dated by the import. It counts against what is left (see below). |
| Annual FY Budget, Approval Expiry Date, Preferred Annual Approval Billing Start Date | Kept. An approval that has expired, or expires within 30 days, is flagged. |
| Financial account, NCI-F Project ID | Kept as the requester typed it. If it looks like a project number, it becomes the project of an added NAS request. |

The reader (`pilot/core/nasimport.mjs`) finds the heading row by its wording, in the first 25 rows of any sheet. That means the columns can be in any order, and the long instructions NAS puts after some headings don't matter. It reads "N/A" as blank, amounts written as text, Excel day numbers, US dates, and Excel's `_x000D_` line-break escapes. Only Request ID, Status and Estimate are required.

## Statuses

| NAS status | Treated as | Effect |
|---|---|---|
| Work In Progress, Fully Reviewed and Authorized | Authorized | The authorized amount becomes the estimate. |
| Pending Requester Acceptance, Pending Fiscal Authority Review | Not authorized yet | For a NAS request the LIMS already has, the authorization stays and the new estimate is kept beside it as `pendingEstimate`. One the LIMS doesn't have is listed but not added. |
| Anything cancelled, declined or completed | Finished | It is offered for closing in the LIMS. |
| Anything else | Unknown | The authorized amount and any waiting estimate are left as they were (the status, billed amount and other information are still updated), and a warning is shown. |

Starting a request from a NAS request is still allowed when it is not authorized, has a new estimate waiting, or its approval has expired, because the lab sometimes starts work while a revised estimate is being reviewed. New request asks for confirmation first.

NAS shows estimates to the dollar ($4,250.00 for $4,250.37). Because of that, a whole-dollar estimate does not replace an authorization the LIMS holds to the cent when the two agree once rounded or cut to the dollar. An authorization taken from a whole-dollar estimate only counts as over once it is a full dollar over.

## What is left of a NAS request

Before version 15, a NAS request's remaining amount was its authorization less what its LIMS requests take: each request's estimate, or its charges if those are higher. The import adds what NAS has billed. Only the part of NAS's billed amount that the LIMS's own billing files don't explain is counted:

- **Outside** is NAS billed less what the LIMS has released, or nothing if that is negative. This is work billed before the LIMS existed (in PHL.exe).
- **Committed** is what the requests take plus outside.
- **Spent** is what the LIMS charged plus outside.
- **Left** is the authorization less committed.

With no billed amount imported, outside is nothing and every figure is exactly what it was before. When NAS has billed less than the LIMS released (NAS catches up with a billing file some time after it is released), the LIMS's own figure counts.

The one case this undercounts is when NAS both lags a billing file *and* holds older billing. Left is then too high by the part of the file NAS hasn't billed yet, until the next import. A precise figure would need to know which billing files NAS has billed (open question 96).

## In the pilot

- **Billing › NAS budgets** lists every NAS request with its NAS status, authorization, what is estimated and charged in the LIMS, what NAS has billed and what is left. It flags any request that is over, has a new estimate waiting, has an approval expiring, is missing from the last export, or where NAS has billed less than the LIMS released. You can filter the list and search it.
- **Import NAS open work** reads the file in the browser and shows what would change before anything happens:
  - updates, with the remaining amount after each one
  - NAS requests already up to date that still have something to check
  - authorized NAS requests to add (tick boxes, all ticked to start)
  - finished or cancelled ones to close (ticked)
  - ones not authorized yet (listed only)
  - open LIMS NAS requests that are not in the file (tick boxes, none ticked)
  - rows for another service area
  - lines with problems

  **Update NAS budgets** sends the same sheets to the core, which reads them again and applies the changes. Each change is in the NAS request's history, and each import is logged (`state.nasImports`).
- Each NAS request has a page (`#/billing/nas/:id`) with its budget, what NAS says about it, the requests made from it and its history. **Start a request from it** opens New request.
- NAS requests added by an import do not say what kind of request, what species or how many MHL numbers are involved. New request guesses these from the project name (xenium, necropsy, IHC/RNAscope, scanning, pathology review, histology; mouse, PDX, organoid, human, canine and so on) and asks staff to check them on step 2.
- The request page's budget meter shows what NAS has billed, and any new estimate that is waiting.
- The billing preview warns when a request's project isn't in the Costpoint form (25X0012345.01) that the Rpt080 center number is cut from. NCI-F's dotted project IDs would give a meaningless center number (open question 95).
- Pilot NAS numbers now look like NAS's but start with CS9 (the test data's CS900412; ones added by hand with no number get CS990001 and up), a range NAS has not reached. The sample export `pilot/samples/nas-open-work/NAS-open-work-sample.xlsx` (written by `tools/nas-samples/make_nas_sample.py`) uses the seed's numbers, so it exercises every case. Its people and figures are invented.
- Old pilot data is upgraded to state version 15 with an empty import log. Nothing else changes.

## In production

The SQL design already keeps NAS requests in `lims.NasRequest`, synchronized read-only from `nas_information`. That table is in FASDATA (on fr-s-cs-db-05), and PHL.exe reads it through `f_nas_lookup`. It holds the estimate, the authorized amount, the status, the project ID, the requester and the work dates. **It has no billed amount**, and none of the NAS form fields (annual budget, expiry, authorized users).

There are two ways to bring in the billed amount:

1. Keep the spreadsheet import as a monthly step, as in the pilot, run by whoever does billing. It needs nothing from C&SS.
2. Ask the NAS team (or C&SS) whether NAS can publish its open work, including Total Billed Amount, as a view in FASDATA or through an API. The LIMS server would then read it nightly, the same way it reads `nas_information`.

Either way, the rules in `nasimport.mjs` for status, authorization, billed amount and what is left stay the same, and are ported to `MhlLims.Domain` when the NAS screens are built. One thing differs: in production a NAS request's row comes from `nas_information`, keyed by NAS's internal id, which the spreadsheet does not have. So the spreadsheet only updates rows already synchronized from `nas_information`; a row it lists that is not there yet is shown, not added (it arrives with the next nightly read). `db/020_core.sql` has the new nullable columns on `lims.NasRequest` and a `lims.NasExportImport` log. (Migration, December 2026: FASDATA's `nas_information.NasRequestId` turned out to be empty in every row, so the migration keys NAS requests by the CS number's digits instead; see `migration/docs/field-mapping.md`.)

## Built in the production LIMS (Charges and billing part 3, December 2026)

The import is built (`MhlLims.Domain.Core.NasOpenWork`, `NasOpenWorkService`, page `/nas/open-work`), as a monthly step for whoever does billing (option 1 above). What differs from the pilot:

- **NAS's feed owns a NAS request's status and authorized amount, and adds NAS requests** (question 94: the authorization is `nas_information`'s MHL row). The import never changes either and never adds a NAS request. It keeps what only the spreadsheet has: Total Billed Amount (with the day of the import), a new estimate waiting for authorization (a "pending" status with an estimate that is not the feed's authorized amount, give or take NAS's whole dollars), supervisor, institute, project name, account, annual budget, approval expiry, billing start, authorized users, comments and tags. Where the spreadsheet's authorized estimate or status disagrees with the feed's, the check says so.
- Rows for NAS requests the LIMS does not have are listed, not added: NAS's feed adds MHL's NAS requests, so one just authorized appears after the next NAS read, and importing the file again then fills in its billed amount.
- Closing is the feed's too (its work-completed or cancelled date). A NAS request that was in an earlier export and is missing from this one is marked as no longer in open work; the NAS list says "missing from NAS open work for n days" once that passes 30 days (question 97). NAS requests never in an export (most of the migrated ones) are counted, not marked.
- A column the file lacks, or a money or date cell it cannot read, leaves the LIMS's value as it was (the pilot blanked it).
- Each import is logged in `lims.NasExportImport` with the file's SHA-256 (`db/170_nas_open_work_log.sql` adds that and a count of rows not in the LIMS); Added is always 0, and Closed counts the rows NAS shows as finished or cancelled. Each NAS request changed gets an audit line listing what changed.
- Importing needs the "sync NAS" permission, takes exactly the plan that was checked (it re-reads the file and refuses if anything changed in between), and runs one at a time.

## Open questions (also in docs/open-questions.md)

93. Should the investigator on a NAS request be NAS's Requester (the person who submitted it) or its Supervisor (the PI)? In the sample export about two thirds of rows name different people. `nas_information`, and therefore PHL.exe's lookup, gives only the requester. The pilot uses the requester and keeps the supervisor.
94. Is the export's Estimate the MHL service area's estimate, or the whole NAS request's estimate (which may cover several service areas)? Is it the amount the fiscal authority authorized? The pilot takes it as MHL's authorized amount once the status is authorized.
95. NCI-F project IDs now look like 600.999.99.01.024.001.0001.001, but the Rpt080 center number is cut from the old Costpoint form (characters 3 to 12 of 25X0012345.01). What should the center number be for the new IDs? Related: PHL.exe writes the NAS number into the extract as `CS-` + `r_apo_no`. If `r_apo_no` already holds "CS012345", is "CS-CS012345" what finance expects?
96. When does NAS's Total Billed Amount include an MHL billing file: after the monthly Rpt080 file is processed by finance, or later? If NAS can say which billing files (or up to which date) it has billed, the LIMS can count NAS's billing exactly instead of using the larger of the two.
97. Should a NAS request missing from the open-work export be closed in the LIMS automatically after a grace period, or always by hand as in the pilot? Does the export ever leave out open work, for example rows on a second page or filtered by the person exporting? And could NAS publish the open work, with Total Billed Amount, as a FASDATA view or an API, so the LIMS reads it nightly instead of a monthly import?
