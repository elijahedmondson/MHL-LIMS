# Build plan

How the production LIMS gets built, in order. Each step ends with something staff can open and check. The pilot (`pilot/`) is the specification for each module's rules and screens (ADR 0005); the migrated data in `MhlLims_Dev` is the test data for anything that reads history.

Updated 29 December 2026.

## Done

| Step | What it gave |
|---|---|
| First build | The solution compiles with the .NET 10 SDK; 891 tests pass (unit tests, the pilot's recorded cases, and checks of every EF mapping against the real schema). `tools/dev/Invoke-LimsBuild.ps1` builds and tests in one command and saves the results in `out\build`. |
| Two development databases | `MhlLims_App` (schema and seed data, for building) and `MhlLims_Dev` (the migration's copy of the PHL.exe and Zaphod records) on fr-s-cs-db-05d. |
| Release 1, first slice: browse the old records | Read-only mode, and the Look up, request and animal pages over the migrated data: tracking, necropsy, pathology and charges. Checked against real rows on every build (`lookup-timings.txt`). |
| Users and roles | Only registered users get in; roles become permissions (`MhlLims.Domain.Security.Policies`); the Users page; the first administrator set up in development. Services that save check the permission against the database each time (`CallerAccess`). |
| Price list approval | The CY2027 review and approval page (`/admin/price-lists`): what stops approval, what needs a decision, prices set on the draft, approval recorded and frozen, end date for the next contract year (`MhlLims.Domain.Billing.PriceListReview`). |

## Now: reference data

**The code lists** (`/admin/reference-data`): request types, work areas, species, fixatives, subject types, specimen types, embedding media, billing sections, priorities and labs, each with how many records use each code.

- Everyone can look. The lab manager (the "change the code lists" permission) can change names, the order, a request type's start area and turnaround, and whether a code is active; and can add species, fixatives, specimen types and embedding media.
- Codes are never renamed or deleted: requests, tracking, charges and the migrated history point at them. An unused code is made inactive.
- A work area stays active while an active request type starts there or a billing section defaults to it. New request types and work areas, which areas complete an item, and which subject types are restricted are set by the LIMS team. Billing sections, priorities and labs are fixed. Rules: `MhlLims.Domain.Core.ReferenceRules`, with tests.
- Every change, and every price list and user change, is written to the audit log (`audit.EventLog`) in the same save.
- After go-live these lists are kept in the LIMS: `db/100_seed_reference_data.sql` must not be re-run on a live database.

Sign-in stays Windows authentication until NIH Login is set up (ADR 0006); only `Program.cs` and the sign-in step change then.

## Next: replace PHL.exe

Each module: port the rules from the pilot to `MhlLims.Domain` with tests (re-record the pilot's cases where it has them), then the screens, then a check against migrated data.

1. **NAS.** Read `nas_information` for the MHL service area into `lims.NasRequest` on a schedule, with the open-work spreadsheet import as a backup. NAS budget page: authorized, charged on every request it funds, and what is left.
2. **New request.** The pilot's wizard: NAS, investigator, animals (typed or from the investigator's animal list), services and estimate, request and MHL numbers by contract year, follow-on requests, the printable tracking form and labels.
3. **Tracking.** Scan MHL# barcodes to move animals through the work areas, with automatic work charges as samples finish each section (pilot version 17 and answer batches 2–3).
4. **Charges and billing.** Charge review, billing QC, weekly Rpt080 batches and file. Run billing alongside PHL.exe for two cycles until the totals match.
5. **Cutover.** Final migration load into a fresh database, PHL.exe read-only. Before this: decide how Zaphod keeps finding MHL numbers (open question 107).

## Then

- **Replace Zaphod:** protocols, necropsy, pathology sign-out (with the sign-out and amendment rules already in C#), bloodwork and its instrument imports (needs new tables), study reports.
- **Molecular, slide images, reports and the investigator website.**

## In parallel (outside the code)

| Item | Why it can't wait |
|---|---|
| Full migration load (`migration/README.md`), after telling Rich (about 20 GB) | Look up shows only requests since 31 August 2021 until then |
| A development web server (IIS) and a service account that can sign in to fr-s-cs-db-05d, from C&SS | Until then only the developer can use the app, on their PC |
| NIH Login (PIV) registration with CIT | ADR 0006; development and test registrations come first |
| The information system security officer, for the authority to operate | Usually the longest wait before production |
| Move the repository to a private NIH organization | It holds the real price list |
