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
| Reference data | The code lists page (`/admin/reference-data`) for the lab manager, and the audit log (`audit.EventLog`) for reference data, price list and user changes (`MhlLims.Domain.Core.ReferenceRules`). |

## Now: NAS

**NAS requests** (`/nas`, and `/nas/<id>` for one): the NAS requests that fund MHL work, read from NAS.

- **The feed.** NAS's feed is FASDATA's `nas_information` (one row per NAS request and service area), read with the app's Windows identity, read-only. The same rules as the migration choose what is kept (`MhlLims.Domain.Core.NasFeed`, with tests): every NAS request with an MHL service-area row (area 18), and any the LIMS already has; the CS number is the key; among the MHL rows, the one whose authorized amount equals MHL's estimate wins, and disagreements are flagged (open question 94). Only NAS's own fields are changed; what the open-work spreadsheet import adds (billed amount, supervisor) is left alone.
- **Check, then apply.** "Check NAS" shows what would change (new, changed field by field, unchanged, issues, and NAS requests no longer in the feed, which are left as they are). Staff, IHC staff, billing and the lab manager can apply it ("sync NAS" permission). Each NAS request added or changed, and each sync, goes to the audit log.
- **On a schedule.** On the server the sync runs every `Nas:SyncEveryMinutes` minutes (0, off, by default) as `SYSTEM\nas-sync`.
- **Budgets.** For each NAS request: authorized; charged and released on every request it funds; committed = for each request the larger of its estimate and its charges, plus anything NAS billed that the LIMS has not released; left = authorized − committed (the pilot's rule, `NasBudget`). The list can show only open NAS requests, or only those over budget.
- The build script's `-SetAppConnection` also points the app at the feed (`ConnectionStrings:Nas`, from the PHL source in `migration\config\sources.psd1`).

Sign-in stays Windows authentication until NIH Login is set up (ADR 0006); only `Program.cs` and the sign-in step change then.

## Next: replace PHL.exe

Each module: port the rules from the pilot to `MhlLims.Domain` with tests (re-record the pilot's cases where it has them), then the screens, then a check against migrated data.

1. **New request.** The pilot's wizard: NAS, investigator, animals (typed or from the investigator's animal list), services and estimate, request and MHL numbers by contract year, follow-on requests, the printable tracking form and labels.
2. **Tracking.** Scan MHL# barcodes to move animals through the work areas, with automatic work charges as samples finish each section (pilot version 17 and answer batches 2–3).
3. **Charges and billing.** The NAS open-work spreadsheet import (billed amounts) goes here too. Charge review, billing QC, weekly Rpt080 batches and file. Run billing alongside PHL.exe for two cycles until the totals match.
4. **Cutover.** Final migration load into a fresh database, PHL.exe read-only. Before this: decide how Zaphod keeps finding MHL numbers (open question 107).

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
