#!/usr/bin/env node
// Converts the lab's antibody price sheets (Excel) into src/SeedData/antibody-stock.json, which the pilot loads as the
// cost per µL and the storage location (4 °C or −20 °C, and the rack) of each antibody:
//
//   node tools/antibody-import/convert_antibody_prices.mjs                      reads the sheets in _local-only/docs
//   node tools/antibody-import/convert_antibody_prices.mjs a.xlsx b.xlsx [--out file.json]
//
// Files are read in the order given; where two files give the same antibody (maker, catalog number and size), the
// later file wins for the price, and the later file with a location wins for the location. With no files named, the
// PHL sheet is read first and the MHL sheet (which has the locations) second. The same reader runs in the pilot's
// Molecular > Assay catalog > "Import antibody price sheet", so a new year's sheet can also be imported there.
// Needs Node.js 18 or later and nothing else.

import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { readSheets } from '../../pilot/core/sheets.mjs';
import { readStockWorkbook, checkRows, mergeStock } from '../../pilot/core/antibodystock.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const lims = path.resolve(here, '..', '..');
const args = process.argv.slice(2);
const outAt = args.indexOf('--out');
const out = outAt >= 0 ? args[outAt + 1] : path.join(lims, 'src', 'SeedData', 'antibody-stock.json');
let inputs = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--out');
if (!inputs.length) {
  const dir = path.join(lims, '_local-only', 'docs');
  const found = readdirSync(dir).filter((f) => /price sheet/i.test(f) && /\.xlsx?$/i.test(f) && !f.startsWith('~$'));
  inputs = [...found.filter((f) => /^PHL/i.test(f)), ...found.filter((f) => !/^PHL/i.test(f))].map((f) => path.join(dir, f));
}
if (!inputs.length) { console.error('No price sheets found. Name the .xlsx files to read.'); process.exit(1); }

const files = [];
for (const file of inputs) {
  const name = path.basename(file);
  const { sheets } = await readSheets(new Uint8Array(readFileSync(file)), name);
  const wb = readStockWorkbook(sheets);
  const rows = checkRows(wb.rows);
  files.push({ name, sheets: wb.sheets, rows });
  console.log(`${name}: ${wb.sheets.map((s) => `${s.name} ${s.rows}`).join(', ')}; ${rows.length} antibodies kept`);
}
const entries = mergeStock(files);
const result = {
  name: 'MHL antibody stock (price sheets)', convertedOn: new Date().toISOString().slice(0, 10),
  note: 'Cost per µL and storage location of each antibody, from the lab\'s antibody price sheets. Internal: keep the repository private.',
  counts: { entries: entries.length, priced: entries.filter((e) => e.costPerUl != null).length, located: entries.filter((e) => e.storage || e.rack).length },
  files,
};
writeFileSync(out, `${JSON.stringify(result, null, 1)}\n`);
console.log(`Wrote ${out}: ${result.counts.entries} antibodies, ${result.counts.priced} with a cost per µL, ${result.counts.located} with a location`);
