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

## Now: the price list

**Approve the CY2027 price list** (`/admin/price-lists`). It loads as a draft, and nothing can be charged until a list is approved.

- Before approving, the page lists what stops the approval (a list that is not a draft or has no prices, dates overlapping an approved list, codes that are not charge codes), what needs a decision (codes with no price, codes already charged since the start date at a different price, for example by PHL.exe) and notes (how many codes were already charged at exactly the list's price, codes that need a description each time, no end date yet). The checks are `MhlLims.Domain.Billing.PriceListReview`, with tests on the real list.
- Billing (the "approve price lists" permission) can set, change or clear prices while it is a draft, approve it (recorded with their name and the time; the prices are then frozen) and, when the next contract year's list is ready, give it an end date.
- CY2027 today: 55 codes, starting 31 August 2026; HP002017, HP002018 and HP003007 have no price. The December 2026 lookups found every code charged since 31 August 2026 at exactly these prices, and HP002018 charged at $2.02 in March 2026, under the previous year's list.

Sign-in stays Windows authentication until NIH Login is set up (ADR 0006); only `Program.cs` and the sign-in step change then.

## Next: replace PHL.exe

Each module: port the rules from the pilot to `MhlLims.Domain` with tests (re-record the pilot's cases where it has them), then the screens, then a check against migrated data.

1. **Reference data.** Request types, work areas, fixatives and species are seeded from PHL.exe's code sets; a page to view them, and for the lab manager to change names, turnaround days and which are active.
2. **NAS.** Read `nas_information` for the MHL service area into `lims.NasRequest` on a schedule, with the open-work spreadsheet import as a backup. NAS budget page: authorized, charged on every request it funds, and what is left.
3. **New request.** The pilot's wizard: NAS, investigator, animals (typed or from the investigator's animal list), services and estimate, request and MHL numbers by contract year, follow-on requests, the printable tracking form and labels.
4. **Tracking.** Scan MHL# barcodes to move animals through the work areas, with automatic work charges as samples finish each section (pilot version 17 and answer batches 2–3).
5. **Charges and billing.** Charge review, billing QC, weekly Rpt080 batches and file. Run billing alongside PHL.exe for two cycles until the totals match.
6. **Cutover.** Final migration load into a fresh database, PHL.exe read-only. Before this: decide how Zaphod keeps finding MHL numbers (open question 107).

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
