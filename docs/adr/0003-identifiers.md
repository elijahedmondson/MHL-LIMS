# ADR 0003: Identifiers and barcodes

**Status:** Proposed. The number format is an open question.

**Name (November 2026):** at the IHC department's request, screens, labels, reports and exports call it the **MHL number** (MHL#), after the lab's current name. PHL.exe and the legacy data call the same number the PHL number; the database column stays `PhlNumber` so the migration crosswalk keeps its meaning.

## Context
The accession numbers (8 digits, called PHL numbers or GUIDs in PHL.exe; contract year + a 6-digit counter) are known to staff and investigators and appear on years of reports. PHL.exe generated them from a `phl_key` table that had to be reset by hand each contract year, allowed the same PHL# on several requests, and printed Code 39 barcodes with fonts installed on every PC.

## Decision
- **Keep the number** (now shown as the MHL number) as the accession for subjects. New numbers are unique (`UX_Subject_PhlNumber_New`); migrated legacy rows may repeat (`IsLegacy = 1`).
- **Allocate numbers with `lims.usp_AllocateNumbers`**, a counter per name and period that creates the next period's row on first use, so no annual reset exists.
- **Two supported formats**, chosen in configuration: `Sequential` (one counter, 8 digits) or `YearPrefixed` (two-digit year + 6-digit counter per year). **Decided (December 2026):** `YearPrefixed`, with the **contract year**, which starts on 31 August (contract year 2027 runs from 31 August 2026 to 30 August 2027), as PHL.exe numbers. `ContractYear` in `Identifiers.cs` (and `contractYear` in the rules reference) holds PHL.exe's own contract-year dates and the 31 August rule after them.
- **Numbers as the lab writes them (December 2026):** MHL numbers are eight digits with no letter (`27000123`), as on the lab's slide labels; numbers with a letter (the pilot's before December 2026) and legacy six-digit PM numbers still parse. MHL request numbers are two-digit contract year + counter with no lab code (`270123`), like PHL.exe request IDs, with a daughter letter (`270123A`) for a follow-on. There is one lab for requests (the pathology lab no longer makes its own), so no other lab code exists for new numbers. *Open question 84:* how numbering continues after PHL.exe's last numbers at go-live, so that new numbers never repeat legacy ones.
- **Blocks and slides** get barcodes derived from the MHL#: `27000123-B3`, `27000123-B3-S02`; loose slides `27000123-S01`.
- **Labels:** no barcode fonts on PCs. Jar and request labels (Code 128) print on the lab's DYMO LabelWriter 450 Turbo, on 30252 address labels (1-1/8 × 3-1/2 in), through its Windows driver from the browser; the LIMS draws the barcodes as SVG (`MhlLims.Domain.Printing.Code128`). The DYMO does not read ZPL (open question 115, answered December 2026). Slides and cassettes use DataMatrix; the slide printers (Leica IP S, Zebra GX430t as its backup, Cognitive CX1 for the BOND RX, Brady i5100 for slides to be scanned) each take work differently, so how the LIMS feeds them is open question 118.

## Consequences
- Confirm scanner, stainer and slide-scanner compatibility with the chosen symbology and lengths before buying label stock.
