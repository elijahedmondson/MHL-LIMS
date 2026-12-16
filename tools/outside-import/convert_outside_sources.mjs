// Builds src/SeedData/outside-sources.json: the Human Protein Atlas genes and Antibody Registry rows that MHL's IHC
// catalog actually needs, so the pilot's Molecular tab has them without anyone importing a file of hundreds of
// megabytes first.
//
// It reads the downloads with the pilot's own readers (pilot/core/outside.mjs), so the file it writes is exactly what
// importing those downloads in the browser would keep — the same columns, the same matching, the same caps.
//
// What may be kept:
//   - Human Protein Atlas (proteinatlas.tsv): CC BY 4.0, so it may be kept and redistributed with attribution. The
//     version and licence travel with the data and are shown wherever it appears.
//   - Antibody Registry (its CSV export): the RRID and the core fields of the export are CC0. Only the rows whose
//     catalog number matches one of MHL's antibodies are kept (a few hundred of a million).
// Neither download is kept in the repository; only this filtered result is.
//
// Usage (paths are to the downloads, wherever they are kept):
//   node tools/outside-import/convert_outside_sources.mjs \
//     --hpa "_local-only/proteinatlas.tsv" \
//     --registry "_local-only/all_ihc_antibodies.csv" \
//     --hpa-version 26.0 \
//     [--tissue "_local-only/normal_ihc_data.tsv"] [--out src/SeedData/outside-sources.json]
//
// The normal tissue file is normal_ihc_data.tsv in HPA version 26 (normal_tissue.tsv before); either is read.
import { createReadStream, readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import readline from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hpaReader, registryReader, csvSplitter, importWants, geneKey } from '../../pilot/core/outside.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq > 0) out[a.slice(2, eq)] = a.slice(eq + 1);
    else { out[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : 'true'; i += out[a.slice(2)] === 'true' ? 0 : 1; }
  }
  return out;
}
const opt = args(process.argv.slice(2));
const need = (k, what) => { const v = opt[k]; if (!v || v === 'true') { console.error(`Give --${k}: ${what}`); process.exit(2); } return path.resolve(repo, v); };

const hpaFile = need('hpa', 'the path to proteinatlas.tsv');
const registryFile = need('registry', 'the path to the Antibody Registry CSV export');
const tissueFile = opt.tissue && opt.tissue !== 'true' ? path.resolve(repo, opt.tissue) : '';
const hpaVersion = opt['hpa-version'] && opt['hpa-version'] !== 'true' ? String(opt['hpa-version']) : '';
const outFile = path.resolve(repo, opt.out && opt.out !== 'true' ? opt.out : path.join('src', 'SeedData', 'outside-sources.json'));
if (!hpaVersion) console.warn('Warning: no --hpa-version given. The HPA asks that its version be shown with its data.');

const catalog = JSON.parse(readFileSync(path.join(repo, 'src', 'SeedData', 'ihc-assays.json'), 'utf8'));
const assays = Array.isArray(catalog) ? catalog : catalog.assays;
const wants = importWants(assays, {});
console.log(`Catalog: ${assays.length} assays, looking for ${wants.symbols.length} gene names and ${wants.catalogs.length} catalog numbers.`);

async function eachLine(file, onLine) {
  const rl = readline.createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  for await (const line of rl) onLine(line);
}

// ---------- the HPA gene summary ----------
const summary = hpaReader({ wanted: wants.symbols, wantedAntibodies: wants.antibodies });
await eachLine(hpaFile, (l) => summary.line(l));
const hpa = summary.result();
if (hpa.kind !== 'summary') { console.error(`${hpaFile} is not the HPA gene summary (it reads as ${hpa.kind}).`); process.exit(1); }
console.log(`HPA: ${hpa.rows.toLocaleString('en-US')} rows read, ${hpa.genes.length} genes kept${hpa.capped ? ' (capped)' : ''}${hpa.missing.length ? `; columns not found: ${hpa.missing.join(', ')}` : ''}.`);

// ---------- the HPA normal tissue file (optional) ----------
let tissue = null;
if (tissueFile) {
  if (!existsSync(tissueFile)) { console.error(`No such file: ${tissueFile}`); process.exit(1); }
  // As importing the tissue file in the browser after the gene summary: the target suggestions are worked out with the
  // HPA genes, and the tissue rows are kept for every gene the summary kept as well (importWants).
  const loaded = Object.fromEntries(hpa.genes.map((g) => [geneKey(g.gene), g]));
  const wantedTissue = [...new Set([...wants.tissueSymbols, ...importWants(assays, loaded).tissueSymbols, ...Object.keys(loaded)])];
  const r = hpaReader({ wanted: wants.symbols, wantedTissue, wantedAntibodies: wants.antibodies });
  await eachLine(tissueFile, (l) => r.line(l));
  tissue = r.result();
  if (tissue.kind !== 'tissue') { console.error(`${tissueFile} is not the HPA normal tissue file.`); process.exit(1); }
  console.log(`HPA normal tissue: ${tissue.rows.toLocaleString('en-US')} rows read, ${tissue.tissue.length} genes kept${tissue.capped ? ' (capped)' : ''}.`);
}

// ---------- the Antibody Registry export ----------
const registry = registryReader({ catalogs: wants.catalogs });
let readError = null;
const split = csvSplitter((cells) => { try { registry.row(cells); } catch (e) { readError ||= e; } }, 'auto');
await new Promise((resolve, reject) => {
  const s = createReadStream(registryFile, { encoding: 'utf8' });
  s.on('data', (d) => { if (!readError) split.push(d); });
  s.on('close', resolve);
  s.on('error', reject);
});
if (readError) { console.error(readError.message); process.exit(1); }
split.end();
const reg = registry.result();
console.log(`Registry: ${reg.rows.toLocaleString('en-US')} rows read, ${reg.kept.length} kept${reg.duplicates ? ` (${reg.duplicates} repeats of the same product left out)` : ''}${reg.capped ? ' (capped)' : ''}.`);

const withClone = reg.kept.filter((r) => r.clone).length;
const withHost = reg.kept.filter((r) => r.host).length;
console.log(`  of those, ${withClone} give a clone and ${withHost} a host species.`);

const stamp = (f) => { try { return statSync(f).mtime.toISOString().slice(0, 10); } catch { return ''; } };
const out = {
  name: 'Outside IHC source data for the MHL catalog',
  builtOn: new Date().toISOString().slice(0, 10),
  builtBy: 'tools/outside-import/convert_outside_sources.mjs',
  note: 'Filtered to what the MHL IHC catalog matches. The downloads themselves are not kept in this repository.',
  sources: [
    { source: 'Human Protein Atlas', file: path.basename(hpaFile), downloaded: stamp(hpaFile), version: hpaVersion, licence: 'CC BY 4.0', home: 'https://www.proteinatlas.org/', rowsRead: hpa.rows, kept: hpa.genes.length },
    ...(tissue ? [{ source: 'Human Protein Atlas (normal tissue IHC)', file: path.basename(tissueFile), downloaded: stamp(tissueFile), version: hpaVersion, licence: 'CC BY 4.0', home: 'https://www.proteinatlas.org/', rowsRead: tissue.rows, kept: tissue.tissue.length }] : []),
    { source: 'Antibody Registry', file: path.basename(registryFile), downloaded: stamp(registryFile), licence: 'CC0 (RRID and the export\'s core fields)', home: 'https://www.antibodyregistry.org/', rowsRead: reg.rows, kept: reg.kept.length },
  ],
  hpaVersion,
  hpaFile: path.basename(hpaFile),
  hpaRows: hpa.rows,
  genes: hpa.genes,
  ...(tissue ? { tissueFile: path.basename(tissueFile), tissueRows: tissue.rows, tissue: tissue.tissue } : {}),
  registryFile: path.basename(registryFile),
  registryRows: reg.rows,
  registry: reg.kept,
};
writeFileSync(outFile, `${JSON.stringify(out, null, 1)}\n`);
console.log(`Wrote ${path.relative(repo, outFile)} (${Math.round(statSync(outFile).size / 1024).toLocaleString('en-US')} KB).`);
