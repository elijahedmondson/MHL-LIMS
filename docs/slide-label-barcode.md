# Slide label barcodes and the AT2's file names

How the LIMS reads MHL's slide labels when it imports slide image data (pilot, December 2026). This comes from the lab's
Excel template `PHL Barcode Template FNLCR 12_08_26.xltx` and a photo of a real label. The template and photo are
internal and are not stored in this repository.

## What the label carries

The lab fills in one row of the template for each slide. Column V joins columns B to U, putting a semicolon after each
field (`=CONCATENATE(B2,";",C2,";",…,U2,";")`). That text is what the 2D barcode on the label holds. The printed text
shows the same fields: GUID, request and block-slide on the first line, then requester, group and treatment, external
ID, group comment, tissue, fixative and stain.

| # | Template column | Field | Template rule | Example (made up) |
|---|---|---|---|---|
| 1 | B PI_Requestor | requester | defaults to FNLCR | FNLCR |
| 2 | C Req ID | PHL request number | 6 digits, plus the daughter letter if there is one (6 to 8 characters); 000000 if none | 270999 |
| 3 | D Study ID | study | free text | Recut |
| 4 | E GUID PHL# | MHL number (GUID) | 8 digits, or blank | 25009999 |
| 5 | F Ext ID | external (investigator's) ID | up to 20 characters | F4.80 |
| 6 | G Grp ID_Name | group | e.g. M01_Wt | M03 |
| 7 | H Treatment | treatment | free text | Compound X |
| 8 | I Grp Comment | group comment | up to 20 characters | PK 5 |
| 9 | J Block ID | block | blank, or 1 to 3 letters or digits | 1 |
| 10 | K Slide# | slide (serial section) | 3 digits: 001, 002… | 007 |
| 11 | L Fix | fixative | list (NBF 10, Z-fix, PFA 4…) | NBF 10 |
| 12 | M Stain | stain | list (HE, Hematox, PAS, Unstained…) | Hematox |
| 13–16 | N–Q Tgt1–Tgt4 | IHC targets | list | |
| 17 | R Species | species | list (Mouse, Human, Rat, RM…) | Mouse |
| 18 | S Tissue | tissue | list | Femur |
| 19 | T Tissue Comment | tissue comment | under 12 characters | Nasal |
| 20 | U Mag | magnification | N/A, 5x, 20x, 40x | N/A |

The printed first line, for example `25009999 270999 1-007`, is GUID, request, then block-slide.

## How the LIMS uses it

`parseLabelBarcode` in `pilot/core/wsi.mjs` treats any barcode with ten or more fields separated by semicolons as a
label. Such a barcode is never searched for loose 8-digit numbers, so an External ID or Study ID of eight digits is not
taken for an MHL number. A correct label has twenty fields, each followed by a semicolon; a missing final semicolon or a
trailing line end is fine. These cases are noted on the image:

- **Fewer fields:** the barcode was cut short. The fields that are there are used.
- **More fields:** a semicolon typed inside a field (in a treatment, say) has shifted everything after it. The GUID is
  kept, but block, slide, stain and tissue are not used.
- **A field of the wrong shape:** a GUID that is not 8 digits, a request that is not 6 digits (plus a daughter letter),
  a block that is not 1 to 3 letters or digits, or a slide that is not 3 digits (or is 000). Each is noted, and a bad
  GUID, block or slide is not used.

When those hold, the image is put on the MHL number named by the GUID, with the label's block, slide, stain, targets and
tissue. The import also keeps every filled-in field on the image record, and the image page lists them under **From the
slide label**.

The image also says so when:

- the label's GUID is not an MHL number in the LIMS, or matches more than one. If the file name gave the MHL number
  instead, the label's tissue is not copied to that slide.
- the label's request differs from the MHL number's request. This is checked when both are 6-digit request numbers
  (260097, or 270333A with a daughter letter, which is ignored), as MHL requests are numbered since December 2026; 000000
  on the label means no request.

A file imported once is known by its path and size, and also by its name and size. So a file read first through a
browser folder pick and then by the server from `P:\Static` is not read twice.

MHL numbers are eight digits (`26000307`), the same as the label's GUID, so the two match directly. Numbers the pilot
gave out before December 2026 had a letter after the digits (`26000307A`); the upgrade drops it, and a label or
analyzer printout that still carries the letter matches the number without it.

Anything that is not in this format (for example a barcode that holds only `26000325-S01`) is searched for an MHL
number as before.

## The AT2's file names

The Aperio AT2 saves to `P:\Static` and names each file with its own 8-digit image number, for example `17244495.svs`.
This is eSlide Manager's image ID; it is also stored inside the file as `Filename` and possibly `ImageID`. These numbers
look like MHL numbers (8 digits), and migrated data from 2017 will have real MHL numbers starting with 17. So each
scanner has a setting, **Its file names are**, under WSI > Scanners:

- **Its own image numbers** (the AT2's default): the number a file name starts with (17244495, also in copies such as
  `17244495_1.svs`) is kept as the scanner image number. It is never read as an MHL number from any source: the file
  name, the name stored in the file, a slide ID or a barcode. The slide is found from the label barcode in the file. A
  file renamed by hand, such as `26000307-B4-HE.svs`, is still read. The setting also applies when an AT2 file that
  does not say which scanner made it is read under another scanner's folder or choice. It does not apply to a plain
  TIFF exported by hand.
- **Named after the slide**: the file name may hold the MHL number (the earlier behaviour).

Each scanner also has **Read files saved on or after**, and the import tab has the same date for a folder chosen in
the browser. `P:\Static` holds years of scans, so for new data the AT2 starts from the day the LIMS is set up. One read
takes at most 2,000 new files, newest first; reading again takes the next 2,000.

## Still to find out

Whether the AT2 writes the label's barcode text into its .svs files is not known yet (open question 36). The header
report (WSI > Import image data > Sample headers) of one file from `P:\Static` will show it. If the barcode is not in
the file, there are two ways to find each image's slide:

- read it from eSlide Manager's database, by the image number, with read-only access
- decode the DataMatrix in the label picture that each .svs carries

The pilot's samples `17244495.svs` (with a label barcode) and `17244496.svs` (without) show both cases.
