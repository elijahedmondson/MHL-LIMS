# Open questions blocking design choices

Each has an owner to find and a phase by which it must be answered.

| # | Question | Why it matters | Needed by |
|---|---|---|---|
| 1 | When does contract year 2027 start? The CY2027 price list is loaded with a placeholder effective date of 1 January 2027. | Charges are priced by date | Before approving the price list |
| 2 | The worksheet's price columns are labeled "CY2026 Price" and "CY2024 Price". Are these the CY2027 prices? | Wrong prices for a whole year | Before approving the price list |
| 3 | What are the prices for HP002017, HP002018 and HP003007 (blank on the worksheet)? What is the unit for HP006005? | Unpriced codes cannot be charged | Before approving the price list |
| 4 | Are STAT surcharges still charged, and with which code (legacy HP009050)? | STAT rule is disabled until confirmed | Phase 2 |
| 5 | For WSI analysis labor: which code (HP009002 or PA001004), and how are partial groups of 6 images rounded? | Rule is disabled until confirmed | Phase 4 |
| 6 | How are 10x Xenium runs billed? No code mentions Xenium. | Missing service in billing | Phase 4 |
| 7 | Sequential or year-prefixed PHL numbers? If year-prefixed, calendar or contract year? | Number generator configuration | Phase 2 |
| 8 | Keep the legacy request ID format? | Rpt080 trans_id uses the last 5 characters | Phase 2 |
| 9 | Which system is the billing system of record: the Rpt080 extract, NAS, or both? | Billing export design | Phase 0 |
| 10 | A real Rpt080 file and a description of who consumes it. | Verify field order, delimiter, dates | Phase 2 |
| 11 | Should billing batches split by the request's lab (as PHL did) or by the charge code's lab? | Batch selection rule | Phase 2 |
| 12 | Which AD groups map to which LIMS roles? | Authorization policies | Phase 1 |
| 13 | Access to `nas_information` (read grant) and a NAS API, if any. | NAS intake and status | Phase 1 |
| 14 | The real code sets: request types (REQTY), fixatives, species, work areas in use. | Seed data marked PLACEHOLDER | Phase 1 |

## IHC request system (phlrequest.ncifcrf.gov)

Added November 2026, when the IHC assay database and request form were brought into the pilot. Questions about the catalog's content itself (the "DOUBLE STAIN" rows, the two lists, unrecognized species, missing incubation times) are in `docs/ihc-catalog-review.md`.

| # | Question | Why it matters | Needed by |
|---|---|---|---|
| 15 | Who hosts phlrequest.ncifcrf.gov and its database (C&SS?), and is it what fills PHL's `r_web_id` and `r_est_turn`? Can MHL get a schema export and a full data export, not just the assay list? | Migrating request history and the full assay table, not a CSV | Phase 0 |
| 16 | Must an IHC request have a NAS request before work starts? The old form asks for a project ID but no NAS#. The pilot lets staff accept it and link the NAS request later. | Intake rule and billing | Phase 2 |
| 17 | When an IHC request is for blocks MHL already holds, should the request reuse their PHL numbers (as PHL.exe allowed) or issue new ones linked to the originals? The pilot issues new ones and keeps the link. | PHL# uniqueness and specimen history | Phase 2 |
| 18 | How are these billed: a chromogenic duplex or multiplex (the pilot assumes n × HP006004 per slide), non-Opal immunofluorescence (assumed HP006004), optimizing a new antibody (assumed HP009002 × 8), and scanning Opal slides (assumed HP001009)? | Estimates and charges for IHC | Phase 4 |
| 19 | Should investigators see the whole assay catalog, including control-tissue notes, and an estimated cost when they submit? | Investigator portal design | Phase 4 |
| 20 | Which pathologists should the form offer, and does choosing one assign the case? | Form choices and pathology worklists | Phase 3 |

## Pathology (added to the pilot November 2026)

| # | Question | Why it matters | Needed by |
|---|---|---|---|
| 21 | Zaphod's diagnosis dictionary (tblDiagnosis), severity, distribution, neoplasm and "H/N" lists, and the per-study diagnosis lists. What does H/N mean? The pilot uses a starter list in INHAND style. | Controlled terms for reports and summaries | Phase 3 |
| 22 | How is pathology billed: PA001002 per glass slide read (the pilot's rule, with tissues on one block counted once), per tissue, or per animal? When is PA001004 (labor per quarter hour) used? | Pathology charges at sign-out | Phase 3 |
| 23 | Must every gross finding be correlated (or marked "no microscopic correlate") before sign-out, as the pilot requires? Is a severity grade required for every non-neoplastic diagnosis? | Sign-out rules | Phase 3 |
| 24 | Does any MHL work need GLP / 21 CFR Part 11 controls for pathology sign-out (signature meaning, peer review, locked versions)? The pilot keeps every signed version and requires a reason to amend. | Electronic signature design and validation | Phase 0 |
| 25 | Which Zaphod reports are still used (more than 30 SSRS reports), and what must the printed animal reports look like, including the lab name, logo and distribution to the PI? | Report templates | Phase 3 |
| 26 | Should pathology cover IHC interpretation (scoring, H-score, percent positive) for IHC requests, or stay with descriptive diagnoses? | Scope of the pathology module | Phase 4 |

## Protocols, terminology, bloodwork and IHC ordering (added to the pilot November 2026)

The Zaphod and PHL source code (November 2026) answered some earlier questions: PHL staff type the IHC web request ID into the request (`r_web_id`), which then sets the estimated turnaround (question 15, in part); Zaphod's protocols are `tblNecropsyProtocols` with `vwNecropsyProtocolStep`, and `tblTrimProtocols` with `vwTrimOrgans` (block and sex per organ); and the chemistry and hematology importers read fixed positions in the PuTTY log and the Hemavet sheet.

| # | Question | Why it matters | Needed by |
|---|---|---|---|
| 27 | Who can run `tools/zaphod-export/export_zaphod_reference.sql` against the production Zaphod database (C&SS?), and do the view and table names match production? | Real protocols, dictionaries and reference ranges in the pilot | Before area testing |
| 28 | What does Zaphod's diagnosis Code (H/N) mean? The import treats N as neoplasm (see question 21). | Neoplasm flag on imported diagnoses | Phase 3 |
| 29 | Were Piccolo results ever imported through Zaphod? Its reader assumes the VetScan Comprehensive Diagnostic Profile order, so a Piccolo panel would have been stored under the wrong analyte names. The pilot reads analytes by name. | Trusting historical chemistry data | Phase 1 (data profiling) |
| 30 | Serial settings for the VS2 and Piccolo (PuTTY's Connection > Serial: speed, data bits, parity, stop bits, flow control), and a real PuTTY log and Hemavet DMS export from each instrument now in use. Which Hemavet layout does the Genesis export today? The chemistry reader was written from sample printouts made for the pilot, not real ones: a real capture from each analyzer (Bloodwork > Analyzer captures > Download as text) is needed to fit it. Is each analyzer set to send its results as a printout (text), not in a host format such as ASTM, which waits for replies? | Testing the imports and the serial capture on real output | Before area testing |
| 31 | Are Zaphod's reference ranges current, and should ranges vary by strain, sex or age rather than species only? | Flags on results | Phase 3 |
| 32 | Is cytology billed? No code on the CY2027 list. Who releases bloodwork: the technician, or a pathologist? | Charges and permissions | Phase 3 |
| 33 | Which SEND controlled-terminology version should the library follow, and does any client need SEND datasets (GLP)? Will MHL use goRENI (free registration) as the reference for INHAND criteria? | Terminology maintenance and export scope | Phase 3 |
| 34 | For IHC ordered with a new request, should stains be chosen per PHL number or block rather than for all? Should the IHC team accept these orders, as for web requests, rather than them being accepted on creation? | Intake workflow for IHC | Phase 2 |

## Whole-slide imaging, dilutions and billing view (added to the pilot November 2026)

| # | Question | Why it matters | Needed by |
|---|---|---|---|
| 35 | How are Aperio FL scans and brightfield scans on the PhenoImager HT billed? The CY2027 list has Aperio 20x and 40x (HP001006, HP001007) and Akoya HT fluorescence at 20x (HP001009) only. The pilot codes the FL and PhenoImager brightfield as Aperio scans by magnification, and 40x multispectral as HP001009 (shown beside each image and on the request; nothing is charged automatically since version 12). | Scan charges | Phase 4 |
| 36 | The header report (WSI > Import image data > Sample headers) of one or two real files from each scanner, and where each scanner saves: output share paths, file-naming rules, and whether the GT 450, AT2, FL and PhenoImager HT write the slide label's barcode into the file (or only into eSlide Manager or the file name). Is eSlide Manager (Aperio database) or HALO Link the place images are catalogued today? | Importing image data reliably; matching by barcode rather than file name | Before WSI testing |
| 37 | Answered (December 2026): slide labels are made with the lab's Excel barcode template, and the 2D barcode holds twenty fields joined by semicolons (requester, request, study, GUID, external ID, group, treatment, group comment, block, slide, fixative, stain, four targets, species, tissue, tissue comment, magnification); see docs/slide-label-barcode.md. Still open: does the LIMS print labels with exactly this barcode content, so labels it prints read the same way? | Matching images to slides; label design (roadmap 5.4) | Phase 2 |
| 38 | Importing an image moves its MHL number to Scan if it was in an earlier area. Is that wanted? (Version 12 removed the scan QC step: images are no longer passed or sent for rescanning in the LIMS, and "scanning done" asks only that an MHL number has at least one image.) | Tracking | Phase 2 |
| 39 | Dispense volume per slide and dead volume on each staining platform (BOND, other autostainers, manual), and the antibody diluent used. The calculator assumes 150 µL on the BOND and 100 µL by hand. | Correct antibody volumes and prep sheets | Before IHC testing |
| 40 | In Lookup, should "charged so far" be compared with the estimate sent to NAS (as now), with the NAS authorization, or both as separate columns? Should released charges be shown separately from pending ones? | What the billing column tells staff | Before area testing |

## Request numbers and the tracking sheet (added to the pilot November 2026)

The pilot's tracking sheet follows PHL.exe's print (`d_cmp001`, made of `d_req_prt` and `d_phl_prt_hp`). On the legacy form, "Contact" is the team member assigned to the request (`r_assign_team`) and "Tissue Disp" is `r_inves_disp` (code set IDISP).

| # | Question | Why it matters | Needed by |
|---|---|---|---|
| 41 | Who may type a request number instead of taking the next automatic one, and when? Only for work carried over from PHL.exe (IDs such as 270333 and 270333A), or for any reason? Since December 2026 the pilot numbers MHL requests year + counter with no lab code (260103), as the lab asked; see question 84 about the year. | Request number policy; the pilot lets anyone type one, checked for duplicates and for clashes on the Rpt080 trans ID (lab letter + last five characters) | Phase 1 |
| 42 | The full list of tissue disposition codes (IDISP) and what each means. Only RTRN is known; the pilot takes free text. | A pick list instead of free text; what happens to tissue after the work | Phase 1 |
| 43 | On the tracking sheet: is six PHL numbers per page right? Which columns does each lab want (the pilot adds Xenium when a request includes it, and shades areas the request does not include)? Who is "Contact": the staff member who entered the request (as in the pilot) or an assigned team member? | Printing a sheet staff will use | Phase 2 |
| 44 | The legacy sheet's barcode is Code 39; the pilot prints Code 128, which is shorter and which most handheld scanners also read. Do any bench scanners read only Code 39? Should each PHL number on the sheet carry its own barcode for scanning at each area? | Barcode choice for sheets and labels (roadmap 5.4) | Phase 2 |

## Estimates for possible new projects (added to the pilot November 2026)

| # | Question | Why it matters | Needed by |
|---|---|---|---|
| 45 | Who prepares and sends estimates, and does any estimate need approval first (the lab manager, or above a dollar amount)? Is 90 days the right validity? | Who can use the Estimates tab, and whether "Mark as sent" needs an approval step | Phase 1 |
| 46 | For projects running past the current price list (CY2027), should estimates add a yearly increase for later phases, or quote today's prices with the terms as printed? | The amount investigators budget for multi-year work | Phase 1 |
| 47 | How should work that is not on the price list be quoted and later charged: Xenium runs, optimizing new antibodies, other custom work? Should each map to a code (HP009002 labor, HP005007 custom stain) when the request is created? | Lines not on the price list are left out of the NAS scope today | Phase 1 |
| 48 | Does the NAS request have a field for an MHL estimate number, so an accepted estimate could be linked automatically? Should the NAS authorized amount be checked against the accepted estimate? | Linking estimates to NAS without retyping | Phase 2 |
| 49 | Do investigators outside NCI (or other rate classes) get different prices or added overhead on estimates? | Whether one price list fits every estimate | Phase 1 |
| 50 | Should investigators accept estimates online, in the Phase 4 investigator portal? Is an estimate template or wording required by the business office? The pilot's suggested email wording and terms are a first draft. | Recording the answer without email back and forth | Phase 4 |
| 51 | Which Outlook do staff use: classic Outlook, new Outlook or Outlook on the web? The pilot's "Open in Outlook" file opens as a ready-to-send message in classic Outlook; the others may show it as a received message (Copy the email works everywhere). In production, can the LIMS server send through the NIH mail relay or Microsoft Graph from a shared MHL mailbox, and how long must sent estimates be kept? | How estimates are emailed in production, and records retention | Phase 1 |

## Several requests per NAS request, Molecular work and study reports (added to the pilot November 2026)

| # | Question | Why it matters | Needed by |
|---|---|---|---|
| 52 | When one NAS request funds several requests, who closes it, and should a new request be refused (rather than warned) when its estimate is more than what is left of the authorization? Does NAS itself allow one approval to fund several MHL requests, or should each request have its own NAS request? | Funding control; how the LIMS reads NAS | Phase 1 |
| 53 | Who assigns IHC work and Xenium runs, and to whom (a staff list by role)? Are Not started, In progress and Done enough, or does the IHC team want steps (cut, stained, scanned, QC)? Should assignment notify the person by email? | Molecular work tracking | Phase 2 |
| 54 | Xenium: which panels MHL stocks, how many Xenium Analyzers, which steps and quality numbers to record, where output data is delivered, and how runs are billed (no code on CY2027). Can the run summary files be read automatically? | Xenium tracking and billing | Phase 2 |
| 55 | Study reports: which statistics the pathologists want (Fisher's exact test for incidence, as in the pilot; Dunnett's test or ANOVA for organ weights and clinical pathology), which group is the control (the pilot uses the first group), whether historical control data should appear, and whether study reports need sign-off and versioning like animal reports (and GLP controls, question 24). | Study report content and sign-off | Phase 3 |
| 56 | The pilot fixed the order of the request tabs and the top tabs as the lab asked. Should tabs that do not apply to a request (Necropsy for a slide-scanning request, say) be hidden instead of grayed? | Screen design | Phase 2 |

## Animal lists from investigators (added to the pilot November 2026)

| # | Question | Why it matters | Needed by |
|---|---|---|---|
| 57 | Are the template's columns the right ones (Animal ID, Group, Sex, Strain, Genotype, Date of birth, Age, Cage, Treatment, Priority, Notes)? Should it ask for more, such as the requested necropsy date, body weight at dosing, or the tissues wanted per animal? A few investigators' real spreadsheets would show what they already send. | What investigators fill in, and what the LIMS keeps per animal | Phase 1 |
| 58 | When the list arrives after the request has been created, should it update the existing PHL numbers (labels, sex, groups) rather than only filling in a new request? Who may change an animal's details once necropsy has started? | Lists rarely arrive before the request | Phase 2 |
| 59 | For human samples and organoid lines the pilot keeps no date of birth, keeps ages over 89 as "90 or older", and warns that notes must hold no identifiers. Is that what the NIH privacy office and the IRB expect, and should PDX models be treated the same? | Identifiable information in the LIMS | Phase 1 |


## Outside IHC sources (added to the pilot November 2026)

What each source allows, and what the pilot does with it, is in `docs/outside-ihc-sources.md`.

| # | Question | Why it matters | Needed by |
|---|---|---|---|
| 60 | Does the IHC team want a target gene and RRID recorded for every antibody in use, and who does the first pass through the roughly 700 single-antibody protocols (the pilot suggests about 570 gene symbols before any import, and RRIDs once the registry list is imported, but a person must check each)? Should RRIDs appear on investigators' deliverables, ready for a methods section? | Who fills in the identifiers, and whether investigators see them | Phase 4 |
| 61 | **Mostly answered (14 December 2026).** Both real files were imported: `proteinatlas.tsv` read correctly first time (every column found, 388 of 20,162 genes matched), and the Antibody Registry export needed one fix — it writes RRIDs as `ab:350359`, so every matching row was thrown away until the reader learned that form. 517 products now match, suggesting RRIDs for 531 of the 709 active single-antibody protocols. Still open: which download the registry's four CC0 fields are (the export has 18 columns, and the pilot now keeps RRID, catalog number, vendor, product name, clone, host and species from the matching rows), and whether `normal_tissue.tsv` should be imported too. See `docs/outside-ihc-sources.md`. | The readers were written from the sources' documentation, not from the real files | Phase 4 |
| 62 | Does the NIH Library or NCI have an institutional subscription to ImmunoQuery (or ExpertPath) or a CiteAb data licence, and would MHL pay for one? Should MHL ask Atlas Antibodies for permission to keep Antibodypedia validation summaries, and does MHL want to enrol in NordiQC's quality assessment for its human tissue IHC? | Today these four are links only, by their terms | Phase 4 |
| 63 | In production, may the LIMS server reach proteinatlas.org and antibodyregistry.org (and scicrunch.org, with an API key) through the NIH firewall, and who owns refreshing the data after each HPA release? | The scheduled refresh replaces importing files by hand | Phase 4 |

## Groups without a study, IHC only from New request, and the lab calendar (added to the pilot December 2026)

| # | Question | Why it matters | Needed by |
|---|---|---|---|
| 64 | The pilot now takes IHC requests only under New request, from a NAS request, as the lab asked; the investigator web form is gone. In production, when is phlrequest.ncifcrf.gov switched off, and how do investigators then say which antibodies they want: in the NAS request description, by email to the IHC team, or in the Phase 4 portal (which would then show requests and results but take no orders)? Do questions 16, 19 and 20 still apply? | Intake for IHC, and the scope of the investigator portal | Phase 2 |
| 65 | For requests with no ZAP study (slides or blocks submitted for pathology), the pilot keeps groups on the request, edited from the Pathology tab. Is that enough, or should such work get a ZAP-style study record so it can have study reports? May a group or sex be changed after a report is signed out (the pilot allows it with a warning, and the report shows the new group), or should that need an amendment? | Grouping and statistics for submitted material; report integrity | Phase 3 |
| 66 | The lab calendar (staff birthdays and lab events): should it live in the LIMS at all, or in the lab's shared Outlook calendar, perhaps with the LIMS adding instrument service days and deadlines to it? Who may add or change entries? Is keeping staff birthdays (month and day only, shown only with the person's agreement) acceptable to the NIH privacy office? Should the calendar also show work from the LIMS, such as necropsies scheduled, request due dates and scanners out of service? | Where lab events are kept, and personal information in the LIMS | Phase 2 |

## Signing in with the NIH PIV card (added December 2026)

The proposal is in `docs/piv-sign-on.md` and ADR 0006.

| # | Question | Why it matters | Needed by |
|---|---|---|---|
| 67 | Does CIT want a new internal NIH application like the LIMS to sign in through NIH Login (OpenID Connect, or SAML), or through NIH's Microsoft Entra ID tenant? Can the LIMS be set to PIV (and PIV-D) only, and if not, how are people with a PIV exemption handled and can the LIMS tell from the token how someone signed in? | Which sign-in service to build against, and whether PIV is enforced | Phase 1 |
| 68 | Does everyone who will use the LIMS have an NIH PIV card linked to an NIH AD account (contractor staff, fellows, students, temporary staff, new hires waiting for a badge)? Which shared bench computers and instrument PCs lack a smart card reader? | Who can sign in on day one; readers to buy | Phase 1 |
| 69 | Where is the production LIMS hosted (C&SS at Frederick, CIT, or the cloud), and on which network and domain? What are its development, test and production addresses, and may each server make outbound HTTPS calls to NIH Login? | The addresses registered with NIH Login; firewall rules | Phase 1 |
| 70 | What idle timeout and maximum session length should the LIMS use, especially on shared bench computers? Must pathology sign-out (and amendment) ask for a fresh PIV sign-in as an electronic signature, and does NIH Login support forcing one (prompt=login or max_age)? | Session security on shared computers; Part 11 if GLP work is in scope (question 24) | Phase 3 |
| 71 | Who approves LIMS access and roles, and who removes them when someone leaves or changes jobs? Should the LIMS deactivate accounts automatically from the NIH directory, or is a periodic access review enough? | Account lifecycle and the ATO's access-control controls | Phase 2 |

## RNAscope, multiplexes, antibody costs and the path from estimate to request (added to the pilot December 2026)

| # | Question | Why it matters | Needed by |
|---|---|---|---|
| 72 | Should antibodies be charged at cost as HP009003 (Reagent & Kit, $1 a unit) on top of the per-slide IHC price, for every investigator, or does the per-slide price (HP006004 and the Opal codes) already include the antibody? Are some institutes or kinds of work exempt? The pilot charges at cost by default, with a tick box on each order and estimate to leave it out. | Whether the HP009003 line belongs on estimates and charges at all | Phase 4 |
| 73 | The pilot works out the antibody used as 150 µL a slide at the catalog dilution, one slide per block, with no control slides, spare or dead volume, and no repeats of failed runs; staff correct the µL before charging. Should control slides, dead volume (Bond and Ventana dispensers differ) or repeats be charged to the investigator? Dilutions given in µg/mL cannot be worked out without the stock concentration: should the price sheet carry it? | The amount of each HP009003 charge | Phase 4 |
| 74 | RNAscope: the pilot charges HP006017 (ISH 1 to 3, per slide) for every 3 probes on a slide, so a 4-plex is 2 units, and co-detection adds HP006004 for each antibody. Is that right, and is there (or should there be) a code for RNAscope HiPlex, more than 3 probes, or fluorescent RNAscope scanned on the PhenoImager? ACD probes are not on the price sheets: should they be charged at cost too? The seven probes in the pilot are examples; who adds the lab's real probe list? | Pricing RNAscope and co-detection | Phase 4 |
| 75 | Who keeps the MHL and PHL antibody price sheets, how often are they renewed, and should the LIMS become where antibody stock is kept (lot, expiry, date received and opened, amount left, fridge or freezer and rack), replacing the sheets? 114 antibodies on the sheets match no catalog protocol, and 75 have no cost per µL (74 of them have a location): who corrects them? The sheets hold real prices, so the repository must stay private. | Keeping costs and locations current; whether the LIMS needs an antibody inventory | Phase 4 |
| 76 | A multiplex built in the LIMS goes into the catalog as "Being optimized" (internal). Must the IHC team approve it before it can be ordered, and does a new combination need optimization (charged as HP009002, question 18) before the first request? Who records the Opal dye for each marker, and should the dye order follow the lab's panel design rules (bright dyes for weak markers)? | Ordering combinations that have not been validated | Phase 4 |
| 77 | From estimate to request, the pilot replaces the lines an estimate priced for one IHC order with the stains chosen on step 3 of New request (so nothing is counted twice), keeps the phase's other IHC orders as priced (a request sends one order to the bench), carries the phase's number of animals and the fixative, and lists optional lines and work without a code. Where an estimate's IHC lines were typed as codes rather than added with "Add IHC and stains", the stains replace the lines with the same codes. Are these the right rules? Should a request be able to carry several IHC orders (tumor and spleen, say)? Should notes on the estimate's lines be carried onto the request's estimate, and should a request whose MHL numbers differ from the phase's animals be stopped rather than warned? | The request's estimate staying faithful to what the investigator accepted | Phase 2 |

## Slide image import (pilot version 12, December 2026)

| # | Question | Why it matters | Needed by |
|---|---|---|---|
| 78 | With no review step, nothing is charged when an image is imported; scan charges are entered on the request (often in one line, as in PHL.exe), and its Slide images tab shows images by scan code beside the scan charges. Should the LIMS instead propose scan charges from the imported images for staff to confirm, and how should rescans and test scans be told apart (a rescan is just another image of the same slide)? | Scan billing completeness | Before WSI testing |
| 79 | Which image data should the LIMS keep beyond what it imports now (barcode, scanner, magnification, µm/pixel, size, scan date and time, instrument ID, operator, channels, file path)? For example focus quality or scan time from eSlide Manager, or the label image. | What the slide image record holds | Phase 4 |
| 80 | If a scanner does not write the barcode into the file, can it be set to name each file by the barcode (Aperio Console and GT 450 SAM file-name format), so the LIMS matches by file name? | Matching without eSlide Manager | Before WSI testing |
| 81 | Does the Aperio AT2 write the slide label's barcode text into its .svs files on P:\Static (send the header report of one file)? If not, can the LIMS have read-only access to eSlide Manager's database to look up each image number's barcode, or should it decode the DataMatrix in the label picture inside each file? (If the barcode is in the file: the Aperio header separates its keys with "|", so a "|" typed into a label field would cut the barcode short.) | The AT2 names files with its own image numbers (17244495.svs), so without the barcode its images cannot be matched to slides | Before WSI testing |
| 82 | Do the GT 450, Aperio FL and PhenoImager HT also name files with their own numbers, and where does each save? The pilot assumes their file names may hold the slide ID until their header reports show otherwise. | The "file names are" setting for each scanner | Before WSI testing |
| 83 | From which date should the LIMS read P:\Static (the share holds years of scans)? Should older images be imported at all, for example to link migrated legacy MHL numbers to their scans? | First import of the AT2 share; history of legacy slides | Before WSI testing |

## Necropsy protocol collections, protocol PDF and numbering (pilot, December 2026)

| # | Question | Why it matters | Needed by |
|---|---|---|---|
| 84 | Request and MHL numbers start with a two-digit year. The pilot uses the calendar year of the received date (260107 in December 2026), but a real label from December 2026 shows request 270536, and PHL.exe's number key is reset "to the current contract year", so the lab may number by contract or fiscal year (FY2027 began 1 October 2026). Which year should numbers carry, and when does it change? Without the "HP" in front, a new 26xxxx number from the calendar year could repeat a request number PHL.exe already gave out in contract year 26, and migrated requests keep their PHL.exe numbers. The same holds for MHL numbers: without the letter, a new 26xxxxxx can equal a migrated PHL.exe GUID, and the database's unique index on new MHL numbers skips legacy rows, so the number allocator must skip numbers already in the legacy data. | Request and MHL numbers must never repeat one already in the migrated data | Before go-live |
| 85 | Answered (December 2026): every request number is six digits with no lab code, the PA lab's too, from one counter the labs share (pilot version 14; old PA260008 numbers become 260008 unless taken). Still open: in PHL.exe the same request ID could exist in both labs, and migration appends the lab code to the second one (question 8); how many such pairs are in FASDATA, and is "-PA" the right way to keep them apart? | Request number format for the pathology lab; migrated duplicates | Before migration |
| 86 | The chemistry tube on necropsy protocols defaults to "Heparin (green top)", as on Zaphod protocols that say "serum chemistry (Heparin-green top)". A heparin tube gives plasma; serum needs a tube with no anticoagulant (red or gold top). Which does the lab mean, and should the protocol say "plasma chemistry"? Each protocol can change the tube text. | What the investigator and the prosector read on the protocol | Before investigator use |
| 87 | Should a ticked tail snip, cytology or bloodwork on the protocol also be charged or expected automatically (bloodwork results and cytology waiting on the Bloodwork page, a tail-snip line on the request)? Today bloodwork ticks Blood collection (HP002021) and biohazard disposal ticks HP002006 on each necropsy; the rest is a reminder on the necropsy page and the PDF. There is no tail-snip code on the CY2027 list. | Billing completeness and worklists | Phase 2 |

## Follow-on requests (pilot version 14, December 2026)

A follow-on request is more work on MHL numbers already in the LIMS, numbered after its first request with a letter (260097 then 260097A, 260097B), as PHL.exe's daughter letter. Each MHL number gets a line on the follow-on, pointing at its line on the first request, which keeps the animal's necropsy, blocks, pathology case and details.

| # | Question | Why it matters | Needed by |
|---|---|---|---|
| 88 | Is one pathology case per animal right for a follow-on? The pilot shares the case: more pathology on a follow-on (scoring IHC, say) reopens the animal's signed report as an amendment, and its slides are charged to the follow-on only beyond those already billed. Or should a follow-on with Pathology have a case (and report) of its own? | Pathology reports and charges on follow-ons | Phase 2 |
| 89 | The Rpt080 extract knows a request by its lab letter and last five characters, so follow-on letters repeat every year (250097A and 260097A are both H0097A) and six-digit numbers every ten (160097 and 260097). The pilot now refuses a new number only when it matches a request that could be in the same extract (open, or with charges not yet released), and the billing preview warns if two requests in one batch share a trans ID. Does C&SS match trans IDs over a longer time, so they must never repeat? | New numbers and follow-on letters; billing extract | Before parallel billing |
| 90 | Can a follow-on add new animals or samples (new MHL numbers), or must those be a new request? The pilot allows only MHL numbers of the first request. And may a follow-on use a different investigator's NAS request? | Follow-on rules | Phase 2 |
| 91 | When migrating, should legacy follow-ons (270333A whose PHL numbers are also on 270333) be linked the same way (OriginSubjectId), so their necropsy and pathology show once? PHL.exe copied the PHL numbers, and Zaphod may have an animal row for each request. | Migration of legacy follow-ons; study reports counting animals once | Before migration |
| 92 | The pilot listens to an analyzer from a browser tab, which stops when the tab is closed or the computer sleeps, and (in the standalone file) keeps results in that browser only. For production, should an always-on listener on the instrument PC (or a serial-to-network adapter) save each capture to a shared folder or send it to the LIMS? Who would support it? | Reliable analyzer capture after go-live | Before go-live |

## NAS open-work import (pilot version 15, December 2026)

Billing › NAS budgets imports the spreadsheet NAS exports of MHL's open work (see `docs/nas-open-work-import.md`).

| # | Question | Why it matters | Needed by |
|---|---|---|---|
| 93 | Should a NAS request's investigator be NAS's Requester (who submitted it) or its Supervisor (the PI)? In the sample export about two thirds of rows name different people; `nas_information` (and so PHL.exe) has only the requester. The pilot uses the requester and keeps the supervisor beside it. | The investigator on requests made from imported NAS requests, labels and the Rpt080 requestor field | Phase 2 |
| 94 | Is the export's Estimate the MHL service area's estimate or the whole NAS request's (which may cover several service areas), and is it what the fiscal authority authorized? The pilot takes it as MHL's authorized amount once the status is Work In Progress or Fully Reviewed and Authorized. | What the LIMS counts as authorized | Before the NAS import is used for real |
| 95 | NCI-F project IDs now look like 600.999.99.01.024.001.0001.001, but the Rpt080 center number is cut from the Costpoint form (characters 3 to 12 of 25X0012345.01). What should the center number be for the new IDs (the billing preview now warns)? And PHL.exe writes the NAS number as `CS-` + `r_apo_no`: if that already holds "CS012345", is "CS-CS012345" what finance expects? | Billing files for requests on new-style projects | Before go-live |
| 96 | When does NAS's Total Billed Amount include an MHL billing file (after finance processes the monthly Rpt080 file, or later)? If NAS can say which files or up to which date it has billed, the LIMS can count NAS billing exactly instead of using the larger of NAS's figure and the LIMS's released charges. | How exact "left" is between a billing file and the next import | Phase 2 |
| 97 | Should NAS requests missing from the open-work export be closed automatically after a grace period, or always by hand (as in the pilot)? Does the export ever leave open work out (paging, filters)? And could NAS publish the open work with Total Billed Amount as a FASDATA view or API, so the LIMS reads it nightly instead of a monthly import? | Keeping the NAS list right without manual steps | Phase 2 |

## Outside sources, the real downloads (December 2026)

The first import of the real HPA and Antibody Registry files, and the matched rows that now ship with the pilot (see `docs/outside-ihc-sources.md`).

| # | Question | Why it matters | Needed by |
|---|---|---|---|
| 98 | May the rows of the Antibody Registry export that match MHL's catalog (517 of them: RRID, catalog number, vendor, product name, clone, host, species) be kept in the repository and in the standalone file handed round the lab? The RRIDs are CC0 and the registry states that the core fields of its download are too, but the export has 18 columns and it is not stated which four those are. The HPA's CC BY 4.0 clearly allows its 388 genes to travel with the attribution the pilot shows. | Whether `src/SeedData/outside-sources.json` keeps the registry part, or only the HPA part and the RRIDs | Before the repository leaves NCI |
| 99 | Which version of the HPA is `proteinatlas.tsv` (downloaded 14 December 2026)? The file itself says nowhere, and the version has to be shown with the data under CC BY 4.0. The pilot was told 26.0, the release of 11 November 2026, which should be confirmed on proteinatlas.org. | Correct attribution wherever HPA data appears | Phase 4 |
| 100 | What is this export, exactly? It has 1,058,672 rows against the registry's roughly 3 million, 130 of MHL's 546 catalog numbers are in none of them, and its name says IHC — but only 2,760 rows (0.26 per cent) mention IHC anywhere, and it carries `EnrichmentStatus`, `FieldProvenance` and `EnrichmentNotes` columns that are not the registry's own, some attributing a value to the vendor rather than the registry. A full export would suggest RRIDs for most of those 130. Or is the registry's API the better way to ask for just the catalog's numbers? | How many antibodies can get an RRID without hand searching | Phase 4 |
| 101 | Should `normal_tissue.tsv` be imported as well? It is what shows where a target stains in normal human tissue, which is the guide to control tissue; the pilot has the reader and the screen for it but no data. It is a separate download of about 100 MB. | Control-tissue guidance on the assay page | Phase 4 |
| 102 | The registry confirmed 181 of the clones, hosts and clonalities the pilot had read from antibody names (on 148 protocols) and contradicted none, and can fill 127 more on 86 protocols. Should the IHC team accept those 127 in bulk, as they do gene symbols and RRIDs, rather than one assay at a time? | Filling clone and host across the catalog | Phase 4 |
