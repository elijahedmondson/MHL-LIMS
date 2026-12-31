# Build plan

How the production LIMS gets built, in order. Each step ends with something staff can open and check. The pilot (`pilot/`) is the specification for each module's rules and screens (ADR 0005); the migrated data in `MhlLims_Dev` is the test data for anything that reads history.

Updated 31 December 2026.

## Done

| Step | What it gave |
|---|---|
| First build | The solution compiles with the .NET 10 SDK; 891 tests pass (unit tests, the pilot's recorded cases, and checks of every EF mapping against the real schema). `tools/dev/Invoke-LimsBuild.ps1` builds and tests in one command and saves the results in `out\build`. |
| Two development databases | `MhlLims_App` (schema and seed data, for building) and `MhlLims_Dev` (the migration's copy of the PHL.exe and Zaphod records) on fr-s-cs-db-05d. |
| Release 1, first slice: browse the old records | Read-only mode, and the Look up, request and animal pages over the migrated data: tracking, necropsy, pathology and charges. Checked against real rows on every build (`lookup-timings.txt`). |
| Users and roles | Only registered users get in; roles become permissions (`MhlLims.Domain.Security.Policies`); the Users page; the first administrator set up in development. Services that save check the permission against the database each time (`CallerAccess`). |
| Price list approval | The CY2027 review and approval page (`/admin/price-lists`): what stops approval, what needs a decision, prices set on the draft, approval recorded and frozen, end date for the next contract year (`MhlLims.Domain.Billing.PriceListReview`). |
| Reference data | The code lists page (`/admin/reference-data`) for the lab manager, and the audit log (`audit.EventLog`) for reference data, price list and user changes (`MhlLims.Domain.Core.ReferenceRules`). |
| NAS | NAS requests read from NAS's feed (check, then apply; on a schedule on the server), with each one's budget (`/nas`; `MhlLims.Domain.Core.NasFeed`, `NasBudget`). |

## Done: New request

**New request** (`/requests/new`), in three parts. Part 1:

- One page in five sections: the NAS request that pays (or "no charge"); the investigator (suggested from the NAS request's supervisor or requester, or added); the request (type, received date, priority, species, fixative, what happens to the tissue, an existing study's ZAP#, and a request number typed by hand only for one carried over from PHL.exe); how many MHL numbers, with an optional animal list pasted from the investigator's spreadsheet (ID and sex); and the starting estimate from the request type's plan (`RequestTypePlans`, the pilot's), with units that can be changed or lines left out.
- "Check the request" shows the next request number, the due date (STAT halves the turnaround, no surcharge), the priced estimate and what would be left on the NAS request, with any problems and warnings. Create runs every check again.
- Create saves everything in one transaction: the request number (contract year + counter, skipping any number in use or that the billing extract would confuse with an open one), a block of MHL numbers, the work areas, the estimate lines (when a price list is approved), each MHL number's first tracking step (into ENTRY, accessioned) and an audit line. If anything fails, nothing is saved and the numbers are given back. Counters start after the highest number already in the database for the contract year, so migrated PHL.exe numbers are never reused.
- Human material (human donors, PDX, organoids) can only be entered by someone with the human tissue role. Rules: `MhlLims.Domain.Core.NewRequestRules`, with tests.
- **Before running alongside PHL.exe:** both systems would hand out numbers from the same contract-year ranges. Agree how to keep them apart first (open question 107).

Part 2:

- **The investigator's spreadsheet** (.xlsx or CSV), read with the pilot's rules (`MhlLims.Domain.Core.AnimalLists`, `Spreadsheets`, no outside libraries): the header row found by its usual names in the first 25 rows of any sheet, the list ending at an empty or totals line, dates typed in several ways or stored as Excel day numbers, merged group cells filled in, no dates of birth for human samples, and every problem and warning shown before the list is used. Each MHL number keeps the animal's ID, sex, group, strain, genotype, date of birth, age, cage, notes, the necropsy date asked for and the tissues wanted (new columns, `db/140_subject_details.sql`).
- **Studies and groups:** an existing study (ZAP#) or a new one made with the request (the next ZAP number, or one typed); the list's groups become the study's groups (the study's spelling wins), each with its treatment; an animal's own different treatment goes into its notes.
- **Follow-on requests:** "Make a follow-on request" on a request page opens New request for more work on its animals: the next letter (270123A, B ...), the animals chosen from the family, the first request's species, fixative and study; each MHL number gets a line on the follow-on pointing at its first line, which keeps the necropsy and pathology.
- **Schema changes from now on** are idempotent numbered scripts listed in both `db/deploy_all.sql` and `db/upgrade.sql`; `Initialize-StageDatabase.ps1` applies new ones to an existing database.

Part 3:

- **The MHL Request Tracking Form** (`/requests/{id}/tracking-form`), laid out like PHL.exe's (d_cmp001) and the pilot's: the request at the top of every page (lab, request number and its barcode, investigator, tissue disposition, type, fixative, species, contact, pathologist, ZAP#, study, ACUC, IHC request, received and due dates, charge type, turnaround, description, NAS#, approved budget, estimated cost), then nine MHL numbers to a landscape letter page with a new page for each priority (STAT first), each with its own Code 128 barcode and inits / proc / units rows under every work area; areas the request does not include are shaded (open questions 43 and 44). "Fill in work already recorded in the LIMS" writes in who moved each MHL number on from each area, and when, for a form reprinted part way. It works for migrated requests too. Rules: `MhlLims.Domain.Printing.TrackingSheets`, `Code128` (SVG, no barcode fonts), with tests.
- **Labels** (`/requests/{id}/labels`): one jar label for each MHL number (open question 116), laid out like the jar label PHL.exe printed (Req.ID, Study#, Inves., Fix, Tissue Disp; the MHL number, An#, Gr#), with a Code 128 barcode of the MHL number where the old label had a row of small symbols. For the lab's DYMO LabelWriter 450 Turbo on 30252 address labels (3-1/2 × 1-1/8 in), printed through its Windows driver from the browser, one label per page; letter paper to check them. The DYMO does not read ZPL (question 115), so there is no ZPL file. Some MHL numbers only, more copies, or a label for the request itself, for a reprint.
- **Assigned to:** the team member a request is assigned to (initials of an active LIMS user), chosen on New request or changed on the request page, printed as Contact. Migrated requests keep PHL.exe's `r_assign_team` (`db/150_request_assigned_to.sql`, which also fills it in on the existing migration copy; the migration load now copies it).
- **Printed automatically after Create** (question 116): the tracking form opens with the print dialog already open, then the labels with it open again, then the request page (`wwwroot/print.js`). A browser cannot print without its dialog; printing labels with no dialog through DYMO Connect is question 117.

Sign-in stays Windows authentication until NIH Login is set up (ADR 0006); only `Program.cs` and the sign-in step change then.

## Done: Tracking

**Tracking**, in two parts. Part 1:

- **The Tracking page** (`/tracking`), a scan station: choose the work area and who did the work (the person signed in, by default; open question 113), then scan. A jar label, the tracking form, a block or slide barcode (27000123-B3-S02) or the lab's slide label (its GUID and request) moves that MHL number there at once; typed numbers work too. A request number lists its MHL numbers to move several at once. Each scan shows where it came from and went, or why it did not move, with "Move back" for a scan made by mistake. Scans are handled one at a time in the order scanned, each with the area and person chosen when it was scanned.
- **On the request page:** select MHL numbers, choose the area and who did the work, Move; and Complete request (PHL.exe's rule: every MHL number not cancelled has reached a final area; no MHL number can move while it is checked).
- **The rules** (`MhlLims.Domain.Tracking.TrackingRules`, with tests): which line of an animal a scan means when it is on a follow-on too (based on the pilot's: the request named on a slide label, else the open line whose next step is that area); no moves on cancelled or completed requests (more work on a completed request is a follow-on) or for cancelled MHL numbers; a move to an area the request does not include goes ahead with a warning. Each move is a tracking event (append-only) with who did the work and who recorded it, and one audit line per request; moves of one request wait for each other, so a jar scanned twice moves once. Moving needs the new permission `lims.samples.move` (lab staff, IHC staff, pathologists, the lab manager).

Part 2: **work charges as samples move on** (pilot version 17; open questions 109–112; `MhlLims.Domain.Billing.WorkCharges`, with the pilot's test cases):

- Moving an MHL number on from Embedding charges trim/embed (leaving Trimming charges nothing: question 110), from Microtomy the microtomy section, from Staining the staining section; a move to a later area also counts the request's areas it skipped, and a move straight to Complete only the area it leaves (question 111). Once per MHL number and section.
- Units: one block, first slide and H&E per block the animal's approved necropsy made, on the request that made the blocks (question 109); otherwise the MHL number's share of the estimate's lines for the section, shared so they add up to the estimate; with no estimate line for the section, the request type's usual work. Labor, reagents and custom stains are never charged this way. A code the request already has entered by hand or migrated from PHL.exe, for all its MHL numbers or for this one, is not charged again.
- **The investigator's recut** (question 112): on the request page, moving MHL numbers back to Microtomy offers "Investigator's recut" with the extra slides each; they are charged (HP004002) once, when the MHL number leaves Microtomy again. A recut for the lab's own reasons charges nothing.
- A voided work charge is made again only after the MHL number has come back to the section; "Move back" on the Tracking page (only for the line's latest move) voids the charges the mistaken scan made (not those already billed) and charges nothing itself. Each charge points at the move that made it (`ChargeLine.SourceEventId`; a recut's, at the move back that asked for it), is pending for billing QC, and the page says what was charged and what was not, and why. A charge that cannot be made (no price list in effect, an unpriced code, a closed project) is listed, not retried: charge it by hand.
- Only requests made in the LIMS: work on requests carried over from PHL.exe is charged by hand, as before (open question 119). The decisions are one pure function (`WorkCharges.PlanFor`) with tests for each rule.

## Done: Charges and billing

**Charges and billing**, in parts. Part 1, done: **charges on the request page and billing QC**.

- **Charges** on the request page: every line with its date, MHL number, code, description, units, price, amount and status, where it came from (as the samples moved on, entered by hand, from PHL.exe, an adjustment), who entered it, the billing file it went in, and why a void line was voided; filters for to bill, pending, approved, billed, void and all.
- **Add a charge** by hand: the section and its codes with today's prices, units, the charge date (between the received date and today), the whole request or one MHL number, and a description (needed for labor, reagents and custom stains, and for pathologist labor PA001004: open question 22). It warns when the samples moving on already charged the code. Not on requests marked no charge or cancelled, or on closed projects.
- **Correct or void** a pending charge (anyone who enters charges); **billing QC** (the billing role): approve one or all pending, return an approved one, void an approved one, **adjust** a billed one (a new line for the difference, never reversing more than was charged), and record a review ("charges look right" or "corrections needed", like the worksheet's Billing QC row; `billing.BillingReview`).
- **The Billing page** (`/billing`): the requests with charges pending QC or approved and waiting for a billing batch, with the last review.
- Permissions: `lims.charges.enter` (lab staff, IHC staff, pathologists, the lab manager, billing) and `lims.charges.review` (billing). Every change goes in the audit log. Rules: `MhlLims.Domain.Billing.ChargeEntryRules`, with tests.

Part 2, done: **billing batches and the Rpt080 file** (the Billing page's Billing batches tab; `MhlLims.Domain.Billing.BillingBatchRules`, with tests):

- A period of charge dates (offered from the earliest approved charge not yet billed, or the day after the last batch, to today); the batch takes every approved charge of MHL's requests dated in it, pathology codes included (by the request's lab: open questions 11 and 108).
- **Preview**: the charges by request (investigator, NAS#, project, count, amount), the Rpt080 file line by line, and the pilot's warnings: two requests the extract would show with the same trans ID (question 89), project numbers not in the Costpoint form the center number is cut from (question 95), and approved charges dated before the period that would be left out.
- **Release** (the billing role, after ticking that the charges were checked): refused unless it takes exactly the charges previewed and makes exactly the file previewed; every line is locked as billed into the batch in one serializable transaction (one release at a time), and the **file is kept exactly as sent** (`db/160_billing_batch_file.sql`), named as PHL.exe named it (HP271231.txt, with -2 … if that name was used, PHL.exe's own files included). Names in the file are kept to plain ASCII (accents dropped), so it reads the same as ANSI or UTF-8. Audit lines for the batch and each request. The preview also warns about approved charges dated after the period, and approved charges on another lab's (migrated PA) requests, which no batch takes.
- **Batches list**, migrated PHL.exe batches included, with **Download the file** for those the LIMS released (`/billing/batches/{id}/file`, billing only).
- The file's layout is inferred from PHL.exe's report d_rep080 (`Rpt080Extract`): before the first real batch, compare it with a real Rpt080 file, its encoding and its trans date (the LIMS uses the period's end; PHL.exe probably the day the extract was run), and confirm who receives it (open questions 9 and 10).

Part 3, done: **the NAS open-work import and the comparison with PHL.exe** (`MhlLims.Domain.Core.NasOpenWork` and `MhlLims.Domain.Billing.ParallelBilling`, with tests):

- **Import NAS open work** (`/nas/open-work`, linked from NAS requests): choose NAS's open-work export (YourOpenWork.xlsx), see what would change, then import. The pilot's reading rules (headings found by their wording, amounts as text, Excel dates, "N/A", names, statuses), with the production rule from `docs/nas-open-work-import.md`: **NAS's feed keeps a NAS request's status and authorized amount and adds new NAS requests** (question 94: the authorization comes from `nas_information`'s MHL row), so the import never changes those and never adds one. It keeps what only the spreadsheet has: what NAS has billed (and the day), a new estimate waiting for authorization, supervisor, institute, project name, account, annual budget, approval expiry and billing start, authorized users, comments and tags. A column the file lacks, or a cell it cannot read, leaves the LIMS's value alone.
- The check points out: the spreadsheet's authorized estimate or status differing from the feed's, a new estimate waiting, approvals expired or expiring within 30 days, NAS billing a dollar or more over the estimate, a NAS request back in open work, one the feed shows completed but NAS lists as open work, one NAS shows finished that the feed has not closed yet, and NAS requests over budget with NAS's billing counted. Rows for NAS requests the LIMS does not have are listed (they come with the next NAS read), and rows of another service area are left out.
- NAS requests that were in an earlier export and are not in this one are marked as no longer in open work (`InOpenWork`); the NAS list says "missing from NAS open work for n days" after 30 days (question 97). NAS requests never in an export are only counted.
- Importing needs the "sync NAS" permission and is refused unless the plan is exactly the one checked (another import or a NAS read in between means checking again); one import at a time. Each import is logged (`lims.NasExportImport`, with the file's SHA-256: `db/170_nas_open_work_log.sql`), and each NAS request it changes has an audit line with what changed.
- The NAS list shows what NAS has billed and flags new estimates and approvals; the NAS request page shows everything from the open work. Budgets already counted NAS's billing beyond the LIMS's released charges (`NasBudget`).
- **Compare with PHL.exe** (Billing page, third tab), for running billing alongside PHL.exe: for a period of charge dates (last month by default), PHL.exe's charges for MHL (lab HP, read-only from FASDATA `phl_charge`; `ConnectionStrings:Phl`, or `ConnectionStrings:Nas`, which is the same database) and the LIMS's charges on MHL's requests (every line not void), compared request by request and code by code: totals, then each request that differs (only in PHL.exe, only in the LIMS, different units, or same units at a different price). Two cycles with nothing different are the sign to move on to cutover. Requests are matched by number, so a request entered in both must have PHL.exe's number in the LIMS (open questions 107 and 121).

The two billing cycles themselves are run by the lab: enter the month's work in both systems, compare, and fix what differs.

## Decided 31 December 2026: one go-live replaces PHL.exe and Zaphod

The lab decided to replace PHL.exe and Zaphod **at the same go-live**, not PHL.exe first. So the Zaphod replacement is built next, before cutover. Nobody uses Zaphod with the LIMS after go-live, which removes the need for any link between them.

**Already built for the PHL.exe-first plan** (Cutover part 1, `docs/zaphod-coexistence.md`):

- **The studies feed** (the Zaphod page, `/zaphod`): reads Zaphod's studies, groups and investigators into the LIMS, read-only. It stays useful until go-live, because it keeps the LIMS's studies in step with Zaphod for testing and parallel running.
- **`Zaphod:OwnsStudies`**: while it is on (until go-live), New request uses Zaphod's studies and makes none of its own.
- **The FASDATA copy job** for MHL numbers (open question 107, `tools/zaphod-bridge`): **on hold**. It is only needed if PHL.exe is retired before Zaphod.

## Next: replace Zaphod

In parts, as before: rules from the pilot ported to `MhlLims.Domain` with tests, then services, then pages. The schema already has the tables for protocols, necropsy and pathology (`db/070_necropsy_and_pathology.sql`), the migration loads Zaphod's records into them, and the sign-out, amendment and sign-out charge rules are already in C# (`MhlLims.Domain.Pathology.PathologyRules`).

1. **Studies and protocols, done** (`MhlLims.Domain.Pathology.Protocols`, with tests; `db/190_protocols.sql`):
   - **Protocols** (`/protocols`): necropsy protocols (organs in order, each with its fixative or freeze, weighed or measured, and a description; weigh the animal, perfusion, and what else is collected: CBC and plasma chemistry with their tubes, other bloodwork, tail snip, cytology, biohazard disposal) and trim protocols (each organ's block, and for which sex). Make one, blank or as a copy; change it (a change takes the approval away); approve it (pathologists and the lab manager); make it obsolete or restore it. An organ not yet in the organ list is added only when the editor ticks "Add new organs". Every change is in the audit log and the protocol's history.
   - **The protocol sheet for the investigator** (printable, from a protocol with the trim protocol chosen, or from a study with its groups): the pilot's PDF laid out as a page to print, with the investigator's review box.
   - **Studies** (`/studies`): each study's investigator, pathologist, ACUC protocol, protocols, groups, requests and how far its animals have got. Changed here once the LIMS owns studies (after go-live); until then they are changed in Zaphod and the Zaphod sync now brings each study's protocols across too.
   - The animal's organ list (necropsy steps with the trim protocol's blocks, for its sex) is ready for the necropsy page (part 2): `Protocols.Resolve`.
   - The migration now loads Zaphod's protocol details, fixatives and freezes, trim protocols, organ sexes and each study's trim protocol (`200`, `210`).
   - Protocols made in the LIMS before go-live are for trying out: the final load into a fresh database brings Zaphod's protocols as they are on that day.
2. **Necropsy**: the worksheet for each animal, following the pilot (`necrules.mjs`):
   - body and organ weights, gross findings from the dictionary;
   - fate, condition and cause of death, procedures;
   - prosector, approval, and charges as work moves on.
3. **Pathology**: the worklist and each animal's case:
   - tissues from the trim protocol, diagnoses from the INHAND and SEND terminology (`pathology.mjs`, `terminology.mjs`), severity and distribution;
   - correlation with the gross findings;
   - sign-out and amendments, with the rules already in C#;
   - the pathology report and the sign-out charges.
4. **Bloodwork**: CBC and chemistry results, and the instrument imports: Hemavet DMS export, Abaxis VS2 and Piccolo (`bloodwork.mjs`). This needs new tables.
5. **Study reports**: the necropsy and pathology summaries by group, with Fisher's exact test against the first group (`labreports.mjs`, `stats.mjs`), and each animal's report.

## Then: one go-live for both

- **Two trial cycles shortly before go-live**: billing alongside PHL.exe (Compare with PHL.exe, questions 121 and 122), and necropsy and pathology on a few studies alongside Zaphod.
- **Numbers**: request, MHL and ZAP numbers continue after PHL.exe's and Zaphod's last ones.
- **The final migration load** of PHL.exe and Zaphod into a fresh database, reconciled (`migration/README.md`), and checks before go-live.
- **The switch**:
  - PHL.exe and Zaphod become read-only;
  - `Zaphod:OwnsStudies` goes off, so New request makes studies again;
  - the Zaphod sync is switched off.
- Before go-live, settle open questions 105 (PHL.exe charges never sent) and 119 (charging requests still open at go-live).

## After go-live

- **Molecular, slide images, reports and the investigator website.**

## In parallel (outside the code)

| Item | Why it can't wait |
|---|---|
| Full migration load (`migration/README.md`), after telling Rich (about 20 GB) | Look up shows only requests since 31 August 2021 until then |
| A development web server (IIS) and a service account that can sign in to fr-s-cs-db-05d, from C&SS | Until then only the developer can use the app, on their PC |
| NIH Login (PIV) registration with CIT | ADR 0006; development and test registrations come first |
| The information system security officer, for the authority to operate | Usually the longest wait before production |
| Move the repository to a private NIH organization | It holds the real price list |
