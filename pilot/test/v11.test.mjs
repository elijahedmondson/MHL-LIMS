// Tests for version 11 of the pilot (December 2026, the lab's comments on version 10): the dilution calculator's
// 150 µL default, RNAscope assays in IHC requests, building a multiplex from catalog assays, the antibody price sheets
// (cost per µL charged as HP009003, and the freezer or fridge location on the worksheet and in the catalog), and the
// path from a cost estimate to a new request.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createCore } from '../core/core.mjs';
import { seedState } from '../core/seed.mjs';
import * as IHC from '../core/ihc.mjs';
import * as STOCK from '../core/antibodystock.mjs';
import * as ESTX from '../core/estimates.mjs';
import { parseCatalogDilution } from '../core/dilution.mjs';
import { PER_SLIDE_DEFAULT, DEFAULT_PER_SLIDE_UL } from '../core/dilution.mjs';
import { bundleModules } from '../build-standalone.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const lims = path.resolve(here, '..', '..');
const priceList = JSON.parse(readFileSync(path.join(lims, 'src', 'SeedData', 'price-list-CY2027.json'), 'utf8'));
const rawCatalog = JSON.parse(readFileSync(path.join(lims, 'src', 'SeedData', 'ihc-assays.json'), 'utf8'));
const stockJson = JSON.parse(readFileSync(path.join(lims, 'src', 'SeedData', 'antibody-stock.json'), 'utf8'));
const ihcCatalog = { ...rawCatalog, stockFiles: stockJson.files };   // as the server and the standalone load it
const TODAY = '2026-12-09';
const seeded = seedState({ priceList, ihcCatalog, today: TODAY });

function fresh({ catalog = ihcCatalog, state = null } = {}) {
  const st = state || structuredClone(seeded);
  st.settings.initials = 'MS';
  const core = createCore({ state: st, priceList, ihcCatalog: catalog, clock: { today: () => TODAY, now: () => `${TODAY}T14:00:00` } });
  const call = (method, p, body = null, query = {}) => { const r = core.handle(method, p, query, body); if (r.status !== 200) throw new Error(`${method} ${p}: ${r.json?.error}`); return r.file || r.json; };
  const fails = (method, p, body = null, query = {}) => { const r = core.handle(method, p, query, body); assert.notEqual(r.status, 200, `${method} ${p} should fail`); return r.json.error; };
  return { state: st, core, call, fails };
}
const find = (t, pred) => t.state.assays.find((a) => a.status === 'Active' && pred(a));
const units = (lines, code) => Math.round(lines.filter((l) => l.code === code).reduce((n, l) => n + l.units, 0) * 100) / 100;
const ihcBody = (stains, extra = {}) => ({ tissue: 'Tumor', sampleType: 'BLOCK', addOn: false, he: { on: false, perBlock: 1 }, unstained: { on: false, perBlock: 1 }, scan: { x20: false, x40: false }, stains, ...extra });
// An IHC request made with a new request, as New request makes it.
function order(t, stains, { n = 4, species = 'MOUSE', fixative = '10%NBF', ...extra } = {}) {
  const nas = t.state.nas.find((x) => x.requester.last === 'Abernathy');
  const ihc = ihcBody(stains, extra);
  const est = t.call('POST', '/api/requests/ihc-estimate', { n, species, fixative, ihc }).estimate;
  const res = t.call('POST', '/api/requests', { nasId: nas.id, type: 'MCRT-STAIN', n, species, fixative, study: { mode: 'none' }, areas: est.areas, lines: est.lines, ihc });
  return { w: t.state.ihcRequests.find((x) => x.requestId === res.id), r: t.state.requests.find((x) => x.id === res.id), est };
}

// ---------- 1. the dilution calculator ----------
test('the dilution calculator starts every platform at 150 µL a slide', () => {
  assert.equal(DEFAULT_PER_SLIDE_UL, 150);
  assert.deepEqual(new Set(Object.values(PER_SLIDE_DEFAULT)), new Set([150]));
  const src = readFileSync(path.join(here, '..', 'web', 'views', 'calculator.js'), 'utf8');
  assert.ok(!/\|\|\s*100\b/.test(src) && !/perSlide: 100\b/.test(src), 'no 100 µL default left in the calculator');
});

// ---------- 4 and 5. the antibody price sheets ----------
test('price sheets are read like the lab writes them: the header row, sizes in µL or mg, a second location in two columns', () => {
  const grid = [
    ['Antibody', 'Manufacturer', 'Catalog#', 'Size (µl)', 'Price', 'S/H price', 'Total Price', 'Cost per µl', 'Enter\n# of µl used for staining', '$ total ', '', ' 4°C / -20°C', 'Location (Rack)', '2nd Location', ''],
    ['CD45', 'Cell Signaling Technology', '13917S', '100', '265.2', '35', '300.2', '3.002', '', '0', '', '-20°C', 'MHL C 2/2', '', ''],
    ['p19', 'Abcam', 'ab80', '100', '570', '26', '596', '', '', '0', '', '4°C', 'MHL Rabbit 2/2', '4°C', 'MHL Conjugated'],
    ['CD206 (a/Mannose)', 'Cell Signaling Technology', '24595', '100', '283', '10', '293', '2.93', '', '', '', '-20°C', 'MHL A→C 1/2', 'Moved from 4°C to -20°C 12/31', ''],
    ['Alx647 a/DIG', 'Jackson ImmunoResearch Laboratories', '200-602-156', '0.5 mg', '', '', '', '', '', '', '', '-20°C', 'MHL A→C 1/2', '', ''],
    ['VEGF', 'Bio Rad', 'AAM51', '100', '455', '42.65', '497.65', '4.9765', '', '0', '', '', '', '4°C', 'MHL Mouse'],
    [],
    ['TOTAL COST FOR Ab & Iso', '', '', '', '', '', '', '', '', '0'],
  ];
  const { rows } = STOCK.readStockSheet({ name: 'Ab Prices+Locations', grid });
  assert.deepEqual(rows.map((r) => r.antibody), ['CD45', 'p19', 'CD206 (a/Mannose)', 'Alx647 a/DIG', 'VEGF']);
  assert.deepEqual([rows[1].costPerUl, rows[1].location2], [5.96, '4°C, MHL Conjugated'], 'a missing cost per µL is the total price over the size');
  assert.equal(rows[2].note, 'Moved from 4°C to -20°C 12/31');
  assert.deepEqual([rows[3].sizeUl, rows[3].sizeText, rows[3].costPerUl], [null, '0.5 mg', null]);
  assert.deepEqual([rows[4].storage, rows[4].rack], ['4°C', 'MHL Mouse'], 'only a second location given: it is the location');
  assert.equal(STOCK.readStockSheet({ name: 'x', grid: [['nothing here']] }).rows.length, 0);
});

test('an antibody is found however its catalog number is written; a plain number needs the maker to agree', () => {
  const entries = STOCK.mergeStock([{ name: 'MHL', rows: STOCK.checkRows([
    { antibody: 'CD45', manufacturer: 'Cell Signaling Technology', catalog: '13917S', sizeUl: 100, costPerUl: 3.002, storage: '-20°C', rack: 'MHL C 2/2' },
    { antibody: 'CD3', manufacturer: 'Biocare', catalog: 'CME324', sizeUl: 500, costPerUl: 0.888, storage: '4°C', rack: 'MHL Rabbit 1/2' },
    { antibody: 'F4/80', manufacturer: 'eBioscience', catalog: '14-4801-85', sizeUl: 1000, costPerUl: 0.33, storage: '4°C', rack: 'MHL Rat' },
    { antibody: 'CD68', manufacturer: 'Agilent', catalog: 'M0876', sizeUl: 200, costPerUl: 1.48 },
    { antibody: 'CD68', manufacturer: 'Agilent', catalog: 'M0876', sizeUl: 1000, costPerUl: 0.65, storage: '4°C', rack: 'MHL Mouse' },
    { antibody: 'Ki67', manufacturer: 'Cell Signaling Technology', catalog: '9027', sizeUl: 100, costPerUl: 2.378, storage: '-20°C', rack: 'MHL K → O' },
    { antibody: 'BCL2', manufacturer: 'Agilent', catalog: 'M088701-2', sizeUl: 1000, costPerUl: 1.122 },
  ]) }]);
  const idx = STOCK.stockIndex(entries);
  const at = (cat, maker) => STOCK.findStock(idx, cat, maker);
  assert.equal(at('13917', 'CST')?.costPerUl, 3.002, 'CST 13917 is 13917S');
  assert.equal(at('CME324B (rabb mAb)', 'Biocare')?.rack, 'MHL Rabbit 1/2', 'Biocare CME324B is CME324');
  assert.equal(at('14-4801 (rat IgG2a)', 'eBioscience')?.costPerUl, 0.33, 'eBioscience 14-4801 is 14-4801-85');
  assert.equal(at('M0887', 'DAKO')?.costPerUl, 1.122, 'Dako M0887 is Agilent M088701-2');
  const cd68 = at('M0876 (ms IgG3)', 'DAKO');
  assert.deepEqual([cd68.costPerUl, cd68.rack, cd68.alternatives], [0.65, 'MHL Mouse', 1], 'of two sizes, the one in stock');
  assert.equal(at('9027', 'Cell Signaling Technology')?.rack, 'MHL K → O');
  assert.equal(at('9027', 'Abcam'), null, 'a plain number from another maker is another antibody');
  assert.equal(at('9027', ''), null, 'a plain number with no maker is not trusted');
  assert.equal(at('N/A (rabb)', 'non-commercial'), null);
});

test('the price sheets that ship with the pilot are loaded and matched: catalog columns, the assay page and the Excel download', () => {
  const t = fresh();
  const s = t.call('GET', '/api/ihc/stock');
  assert.deepEqual(s.files.map((f) => f.importedBy), ['CATALOG', 'CATALOG']);
  assert.ok(s.entries > 200 && s.priced > 150 && s.located > 150 && s.assaysWithStock > 200);
  const cd8 = find(t, (a) => a.name === 'CD8' && a.catalog.startsWith('ab101500'));
  const row = t.call('GET', '/api/ihc/assays', null, { q: `#${cd8.id}` }).assays[0];
  assert.deepEqual([row.stock.costPerUl, row.stock.location], [4.15, '4°C, MHL Rabbit 1/2']);
  const full = t.call('GET', '/api/ihc/assays', null, { q: `#${cd8.id}`, full: '1' }).assays[0];
  assert.deepEqual([full.costPerUl, full.storage, full.rack], [4.15, '4°C', 'MHL Rabbit 1/2']);
  const sheet = IHC.catalogSheets([full])[0].rows;
  const head = sheet[0].map((h) => h.v);
  assert.equal(sheet[1][head.indexOf('Cost per µL ($)')], '4.15');
  assert.equal(sheet[1][head.indexOf('Location (rack)')], 'MHL Rabbit 1/2');
  // A panel lists each antibody's location.
  const panel = find(t, (a) => a.name.startsWith('6-plex PDL1 + Ki67'));
  const d = t.call('GET', `/api/ihc/assays/${panel.id}`);
  assert.equal(d.stock.length, 6);
  assert.deepEqual(d.stock.map((x) => x.name), ['PDL1', 'Ki67', 'Cleaved Casp3', 'CD8', 'CD3', 'CD45(LCA)']);
  assert.equal(d.stock[1].stock.rack, 'MHL K → O');
  assert.equal(t.call('GET', '/api/ihc/assays', null, { q: `#${panel.id}` }).assays[0].stock.antibodies, 6);
});

test('a cost or location typed on an assay wins over the sheet, is audited, and can be cleared', () => {
  const t = fresh();
  const cd8 = find(t, (a) => a.name === 'CD8' && a.catalog.startsWith('ab101500'));
  t.call('PATCH', `/api/ihc/assays/${cd8.id}`, { costPerUl: '4.5', storage: '-20 C', rack: 'MHL Box 7' });
  let row = t.call('GET', '/api/ihc/assays', null, { q: `#${cd8.id}` }).assays[0];
  assert.deepEqual([row.stock.costPerUl, row.stock.location], [4.5, '-20°C, MHL Box 7']);
  assert.match(t.call('GET', `/api/ihc/assays/${cd8.id}`).history[0].detail, /Cost and location typed: \(from the price sheet\) → \$4\.5\/µL, -20°C, MHL Box 7/);
  assert.match(t.fails('PATCH', `/api/ihc/assays/${cd8.id}`, { costPerUl: '-1' }), /Cost per µL must be/);
  assert.match(t.fails('PATCH', `/api/ihc/assays/${cd8.id}`, { storage: 'freezer' }), /give a temperature/);
  t.call('PATCH', `/api/ihc/assays/${cd8.id}`, { costPerUl: '', storage: '', rack: '' });
  row = t.call('GET', '/api/ihc/assays', null, { q: `#${cd8.id}` }).assays[0];
  assert.deepEqual([row.stock.costPerUl, row.stock.location], [4.15, '4°C, MHL Rabbit 1/2'], 'back to the sheet');
});

test('importing a price sheet replaces the earlier import of that file; a newer price shows at once; removing it takes its data away', () => {
  const t = fresh();
  const cd8 = find(t, (a) => a.name === 'CD8' && a.catalog.startsWith('ab101500'));
  const res = t.call('POST', '/api/ihc/stock', { fileName: 'MHL 2026 prices.xlsx', rows: [{ antibody: 'CD8', manufacturer: 'Abcam', catalog: 'ab101500', sizeUl: 100, total: 500, sheet: 'Sheet1', line: 2 }] });
  assert.deepEqual([res.rows, res.priced, res.costChanged], [1, 1, 1]);
  assert.equal(t.call('GET', '/api/ihc/assays', null, { q: `#${cd8.id}` }).assays[0].stock.costPerUl, 5, 'the later file wins for the price; the location stays');
  assert.equal(t.call('GET', '/api/ihc/assays', null, { q: `#${cd8.id}` }).assays[0].stock.location, '4°C, MHL Rabbit 1/2');
  t.call('POST', '/api/ihc/stock', { fileName: 'MHL 2026 prices.xlsx', rows: [{ antibody: 'CD8', manufacturer: 'Abcam', catalog: 'ab101500', sizeUl: 100, total: 450 }] });
  assert.equal(t.call('GET', '/api/ihc/stock').files.length, 3, 'the same file name replaces its rows');
  assert.equal(t.call('GET', '/api/ihc/assays', null, { q: `#${cd8.id}` }).assays[0].stock.costPerUl, 4.5);
  t.call('POST', '/api/ihc/stock/remove', { fileName: 'MHL 2026 prices.xlsx' });
  assert.equal(t.call('GET', '/api/ihc/assays', null, { q: `#${cd8.id}` }).assays[0].stock.costPerUl, 4.15);
  assert.match(t.fails('POST', '/api/ihc/stock', { fileName: 'x.xlsx', rows: [{ antibody: 'No catalog number' }] }), /No antibodies with a catalog number/);
  assert.ok(t.state.audit.some((a) => a.action === 'ANTIBODY_STOCK_IMPORTED' && a.by === 'MS'));
});

test('antibodies at cost: HP009003 in the estimate (150 µL a slide at the catalog dilution × cost per µL), unless unticked', () => {
  const t = fresh();
  const cd8 = find(t, (a) => a.name === 'CD8' && a.catalog.startsWith('ab101500') && a.fixative === '10% NBF');
  const factor = Number(cd8.dilution.match(/1:(\d+)/)[1]);
  const est = t.call('POST', '/api/requests/ihc-estimate', { n: 10, species: 'MOUSE', fixative: '10%NBF', ihc: ihcBody([{ assayId: cd8.id }]) }).estimate;
  const line = est.lines.find((l) => l.code === 'HP009003');
  const ul = Math.round(150 / factor * (10 + 1) * 1.1 * 100) / 100;   // 10 blocks and a control slide, with 10% dead volume (question 73)
  assert.equal(line.units, Math.round(ul * 4.15 * 100) / 100);
  assert.equal(line.amount, line.units, 'HP009003 is $1.00 a unit, so the units are the dollars');
  assert.match(line.note, new RegExp(`CD8 ${ul} µL × \\$4\\.15/µL`));
  assert.ok(est.assumptions.some((x) => /charged at cost \(HP009003\): 150 µL per slide/.test(x)));
  const off = t.call('POST', '/api/requests/ihc-estimate', { n: 10, species: 'MOUSE', fixative: '10%NBF', ihc: ihcBody([{ assayId: cd8.id }], { reagentAtCost: false }) }).estimate;
  assert.equal(off.lines.some((l) => l.code === 'HP009003'), false);
  // Data without the price sheets prices no reagent at all.
  const bare = fresh({ catalog: rawCatalog, state: seedState({ priceList, ihcCatalog: rawCatalog, today: TODAY }) });
  assert.equal(bare.call('POST', '/api/requests/ihc-estimate', { n: 10, species: 'MOUSE', fixative: '10%NBF', ihc: ihcBody([{ assayId: cd8.id }]) }).estimate.lines.some((l) => l.code === 'HP009003'), false);
});

test('the bench records the µL used and adds one HP009003 charge per antibody; the worksheet says where each antibody is kept', () => {
  const t = fresh();
  const v = t.state.ihcRequests.find((w) => w.requester.last === 'Varga');
  const d = t.call('GET', `/api/ihc/requests/${v.id}`);
  assert.equal(d.reagents.uses.length, 6, 'the 6-plex panel has six antibodies');
  const ki = d.reagents.uses.find((u) => u.name === 'Ki67');
  assert.deepEqual([ki.ulPerSlide, ki.slides, ki.controlSlides, ki.ul, ki.costPerUl, ki.location], [0.75, 3, 1, 3.3, 2.378, '-20°C, MHL K → O'], '3 slides and a control, with 10% dead volume');
  const ws = t.call('GET', `/api/requests/${v.requestId}/ihc`);
  assert.equal(ws.stains[0].antibodies.find((u) => u.name === 'CD8').location, '4°C, MHL Rabbit 1/2');
  const before = t.state.charges.length;
  const res = t.call('POST', `/api/ihc/requests/${v.id}/reagent-charges`, { items: [{ key: ki.key, ul: 3 }, { key: d.reagents.uses[0].key, ul: 0 }] });
  assert.equal(res.charges.length, 1);
  const c = t.state.charges.at(-1);
  assert.equal(t.state.charges.length, before + 1);
  assert.deepEqual([c.code, c.section, c.units, c.amount, c.status, c.sourceType], ['HP009003', 'STAIN', 7.13, 7.13, 'PENDING', 'IHC_REAGENT']);
  assert.match(c.note, /^Ki67 \(CST 9027\): 3 µL × \$2\.378\/µL, MH26-0150$/, 'the maker and catalog number as the protocol writes them');
  assert.equal(t.call('GET', `/api/ihc/requests/${v.id}`).reagents.charged[0].amount, 7.13);
  assert.match(t.fails('POST', `/api/ihc/requests/${v.id}/reagent-charges`, { items: [] }), /at least one antibody/);
  assert.match(t.fails('POST', `/api/ihc/requests/${v.id}/reagent-charges`, { items: [{ key: '9-9', ul: 1 }] }), /not on this IHC request/);
  const r = t.state.requests.find((x) => x.id === v.requestId);
  r.status = 'Complete';
  assert.match(t.fails('POST', `/api/ihc/requests/${v.id}/reagent-charges`, { items: [{ key: ki.key, ul: 1 }] }), /is complete; charges cannot be added/);
});

test('changing the stains moves the HP009003 line by the difference too', () => {
  const t = fresh();
  const cd8 = find(t, (a) => a.name === 'CD8' && a.catalog.startsWith('ab101500') && a.fixative === '10% NBF');
  const ki = find(t, (a) => a.name === 'Ki67' && a.catalog.startsWith('9027'));
  const { w, r } = order(t, [{ assayId: cd8.id }]);
  const was = units(r.estimateLines, 'HP009003');
  assert.ok(was > 0);
  t.call('PUT', `/api/ihc/requests/${w.id}/stains`, { stains: [{ assayId: cd8.id }, { assayId: ki.id }], reason: 'Ki-67 too' });
  const kiUses = STOCK.reagentUses(ki, { slides: 4, stockFor: (ab) => STOCK.findStock(STOCK.stockIndex(STOCK.mergeStock(t.state.antibodyStock.files)), ab.catalog, ab.manufacturer) });
  assert.equal(units(t.state.requests.find((x) => x.id === r.id).estimateLines, 'HP009003'), Math.round((was + kiUses[0].cost) * 100) / 100);
  t.call('PUT', `/api/ihc/requests/${w.id}/stains`, { stains: [{ assayId: cd8.id }], reason: 'not needed' });
  assert.equal(units(t.state.requests.find((x) => x.id === r.id).estimateLines, 'HP009003'), was);
});

// ---------- 2. RNAscope ----------
test('RNAscope probes are read from the name or kit, priced by HP006017 per 3 probes, and can be ordered', () => {
  assert.deepEqual(IHC.classify({ name: 'RNAscope Mm-Cd8a', kit: 'RNAscope 2.5 LS Reagent Kit - BROWN (Leica BOND RX)' }), { kind: 'RNAscope', plex: 1, chromogen: 'DAB', platform: 'Leica Bond' });
  assert.equal(IHC.classify({ name: 'Mm-Ifng', kit: 'RNAscope Multiplex Fluorescent v2' }).chromogen, 'Fluorescent');
  assert.equal(IHC.classify({ name: 'BaseScope Hs-X', kit: 'BaseScope Detection Reagent v2 - RED' }).chromogen, 'Red');
  assert.equal(IHC.classify({ name: 'Hypoxyprobe-1 Pab', kit: 'Envision+ HRP' }).kind, 'IHC', 'a "probe" in a name is not RNAscope');
  assert.deepEqual(IHC.stainCodes({}, { kind: 'RNAscope', plex: 4 }), [{ section: 'STAIN', code: 'HP006017', perSlide: 2 }]);
  assert.deepEqual(rawCatalog.assays.filter((a) => IHC.classify(a).kind === 'RNAscope').map((a) => a.id), [], 'no protocol in the IHC export changes kind');
  const t = fresh();
  const probes = t.call('GET', '/api/ihc/assays', null, { kind: 'rnascope', limit: 'all' }).assays;
  assert.ok(probes.length >= 6 && probes.every((p) => p.kind === 'RNAscope'));
  const cd8a = probes.find((p) => p.name === 'RNAscope Mm-Cd8a');
  const { r, est } = order(t, [{ assayId: cd8a.id }], { scan: { x20: true, x40: false } });
  assert.equal(units(r.estimateLines, 'HP006017'), 4);
  assert.equal(units(r.estimateLines, 'HP001006'), 4, 'a brown RNAscope slide is scanned on the Aperio');
  assert.equal(est.lines.some((l) => l.code === 'HP009003'), false, 'probes are not on the antibody price sheets');
  const ifng = probes.find((p) => p.name === 'RNAscope Mm-Ifng');
  assert.equal(units(order(t, [{ assayId: ifng.id }], { scan: { x20: true, x40: false } }).r.estimateLines, 'HP001009'), 4, 'a fluorescent one on the Akoya system');
});

// ---------- 3. a multiplex from catalog assays ----------
test('a multiplex is built from single assays, priced by its kind and plex, and reused rather than added twice', () => {
  const t = fresh();
  const ab = (name, cat) => find(t, (a) => a.name === name && a.catalog.startsWith(cat) && a.plex === 1 && !a.components);
  const cd8 = ab('CD8', 'ab101500'); const ki = ab('Ki67', '9027'); const cd3 = ab('CD3', 'ab231775');
  const kiDab = find(t, (x) => x.name === 'Ki-67' && x.species === 'Mouse' && x.fixative === '10% NBF' && x.chromogen === 'DAB');
  const made = (components, extra) => { const id = mk(components, extra).id; return t.state.assays.find((x) => x.id === id); };
  const probe = (n) => t.state.assays.find((a) => a.name === n);
  const mk = (components, extra = {}) => t.call('POST', '/api/ihc/assays/multiplex', { components, ...extra });
  const opal = mk([cd8.id, ki.id, cd3.id], { format: 'opal', fluors: ['Opal 570', 'Opal 520', 'Opal 690'] });
  const a = t.state.assays.find((x) => x.id === opal.id);
  assert.deepEqual([a.kind, a.plex, a.chromogen, a.visibility, a.result, a.components, a.fluors], ['Opal', 3, 'Opal', 'Internal', 'Optimizing', [cd8.id, ki.id, cd3.id], ['Opal 570', 'Opal 520', 'Opal 690']]);
  assert.match(a.name, /^Multiplex: CD8 \+ Ki67 \+ CD3$/);
  assert.match(a.dilution, /^1st: .* \| 2nd: .* \| 3rd: /);
  assert.ok(t.state.assays.find((x) => x.id === ki.id).partOf.includes(a.id));
  assert.deepEqual(mk([cd8.id, ki.id, cd3.id], { format: 'opal', fluors: ['Opal 570', 'Opal 520', 'Opal 690'] }), { id: a.id, existing: true, assay: mk([cd8.id, ki.id, cd3.id], { format: 'opal', fluors: ['Opal 570', 'Opal 520', 'Opal 690'] }).assay });
  // Ordered once the IHC lead approves it (question 76); its first order carries the optimization run.
  assert.throws(() => order(t, [{ assayId: a.id }], { n: 2 }), /ordered once the IHC lead has approved it/);
  t.call('PUT', '/api/settings', { role: 'IHC_STAFF' });
  t.call('POST', `/api/ihc/assays/${a.id}/approve-multiplex`, {});
  // Priced as an Opal 3-plex, with each antibody at cost.
  const { r, est } = order(t, [{ assayId: a.id }], { n: 2 });
  assert.equal(units(r.estimateLines, 'HP006011'), 2);
  assert.equal(units(r.estimateLines, 'HP009002'), 8, 'the first order: optimization');
  assert.equal(t.state.assays.find((x) => x.id === a.id).firstOrder.ihc, t.state.ihcRequests.find((w) => w.requestId === r.id).number);
  assert.ok(est.lines.find((l) => l.code === 'HP009003').note.includes('Ki67'));
  // A chromogenic duplex is two IHC slides' worth; RNAscope probes go per 3 on a slide; co-detection adds the antibodies.
  const duplex = made([cd8.id, kiDab.id]);
  assert.deepEqual([duplex.kind, duplex.plex, duplex.chromogen], ['IHC', 2, 'DAB + Red'], 'two brightfield antibodies: a chromogenic duplex');
  assert.deepEqual(IHC.stainCodes({}, duplex), [{ section: 'STAIN', code: 'HP006004', perSlide: 2 }]);
  const four = ['RNAscope Mm-Cd8a', 'RNAscope Mm-Ifng', 'RNAscope Mm-Ppib (positive control)', 'RNAscope dapB (negative control)'].map((n) => probe(n).id);
  const fl = made(four);
  assert.deepEqual([fl.kind, fl.multiplexFormat, fl.mix, IHC.stainCodes({}, fl)], ['RNAscope', 'rnascope-fl', { probes: 4, antibodies: 0 }, [{ section: 'STAIN', code: 'HP006017', perSlide: 2 }]]);
  const co = made([four[0], four[1], cd3.id]);
  assert.deepEqual([co.multiplexFormat, IHC.kindLabel(co), IHC.stainCodes({}, co)], ['rnascope-ihc', 'RNAscope + IHC 3-plex', [{ section: 'STAIN', code: 'HP006017', perSlide: 1 }, { section: 'STAIN', code: 'HP006004', perSlide: 1 }]]);
  // What is refused.
  assert.match(t.fails('POST', '/api/ihc/assays/multiplex', { components: [cd8.id] }), /at least two/);
  assert.match(t.fails('POST', '/api/ihc/assays/multiplex', { components: [cd8.id, four[0]], format: 'opal' }), /RNAscope probes need an RNAscope format/);
  assert.match(t.fails('POST', '/api/ihc/assays/multiplex', { components: [cd8.id, ki.id, cd3.id, four[0]], format: 'chromogenic' }), /at most 3/);
  assert.match(t.fails('POST', '/api/ihc/assays/multiplex', { components: [a.id, cd8.id] }), /already a panel or double stain/);
  assert.match(t.fails('POST', '/api/ihc/assays/multiplex', { components: [cd8.id, ki.id], format: 'opal', fluors: ['Opal 520', 'Opal 520'] }), /its own dye/);
  assert.match(t.fails('POST', '/api/ihc/assays/multiplex', { components: [cd8.id, ki.id], format: 'opal', fluors: ['FITC', ''] }), /not one of the Opal dyes/);
  assert.match(t.fails('POST', '/api/ihc/assays/multiplex', { components: [cd8.id, ki.id], format: 'opal', fluors: ['Opal 570', ''] }), /Opal 570 is chosen twice/, 'a gap takes the next default dye, which is checked too');
  // The builder's checks before anything is sent: a dye given twice stops it; mixed species only warn (a PDX may need both).
  assert.deepEqual(IHC.repeatedDyes(['Opal 520', 'Opal 570', 'Opal 520', '']), ['Opal 520']);
  assert.deepEqual(IHC.repeatedDyes(['Opal 520', 'Opal 570']), []);
  assert.deepEqual(IHC.multiplexWarnings([cd8, ki]), [], 'two human protocols');
  assert.match(IHC.multiplexWarnings([cd8, kiDab])[0], /different species \(CD8: Human; Ki-67: Mouse\)/);
  assert.ok(made([cd8.id, kiDab.id], { format: 'chromogenic' }), 'and the multiplex can still be made');
});

// ---------- 6. from a cost estimate to a new request ----------
test('an estimate remembers its stains and each phase\'s animals; phase names are unique; revisions and copies keep both', () => {
  const t = fresh();
  const h = t.state.estimates.find((e) => e.investigator.last === 'Halvorsen');
  assert.deepEqual(h.phases.map((p) => p.n), [8, 32]);
  assert.equal(h.phases[1].ihc[0].stains.length, 2);
  assert.ok(h.phases[1].lines.filter((l) => l.ihc === 'g1').length >= 3);
  const body = structuredClone(h);
  body.phases[1].name = 'pilot (8 MICE)';
  assert.match(t.fails('PUT', `/api/estimates/${h.id}`, body), /Two phases are called/);
  const copyId = t.call('POST', `/api/estimates/${h.id}/copy`, {}).id;
  const copy = t.state.estimates.find((e) => e.id === copyId);
  assert.deepEqual([copy.phases.map((p) => p.n), copy.phases[1].ihc.length, copy.phases[1].lines.filter((l) => l.ihc).length], [[8, 32], 1, h.phases[1].lines.filter((l) => l.ihc).length]);
});

test('New request starts each phase with its own lines: the estimate\'s stains are replaced by step 3\'s, never added to them', () => {
  const t = fresh();
  const h = t.state.estimates.find((e) => e.investigator.last === 'Halvorsen');
  t.call('POST', `/api/estimates/${h.id}/send`, {});
  t.call('POST', `/api/estimates/${h.id}/accept`, {});
  // Phase by phase: the pilot to one NAS request, the main study later to another.
  t.call('POST', `/api/estimates/${h.id}/nas`, { create: true, phases: [0], type: 'NEC-PATH' });
  assert.match(t.fails('POST', `/api/estimates/${h.id}/nas`, { create: true, phases: [0], type: 'NEC-PATH' }), /Pilot \(8 mice\) is already linked/);
  t.call('POST', `/api/estimates/${h.id}/nas`, { create: true, type: 'NEC-PATH' });
  assert.match(t.fails('POST', `/api/estimates/${h.id}/nas`, { create: true, type: 'NEC-PATH' }), /Every phase .* is already linked/);
  const d = t.call('GET', `/api/estimates/${h.id}`);
  assert.deepEqual(d.links.map((l) => l.phases), [['Pilot (8 mice)'], ['Main study (32 mice)']]);
  assert.deepEqual(d.unlinkedPhases, []);
  const [nasPilot, nasMain] = d.links.map((l) => t.state.nas.find((n) => n.id === l.nas.id));
  assert.deepEqual([nasPilot.n, nasMain.n], [8, 32], 'each NAS request made for one phase has that phase\'s animals');
  const main = nasMain.estimatePhases[0];
  assert.deepEqual([main.n, main.ihc.length, main.ihc[0].stains.map((s) => s.assayId).length], [32, 1, 2]);
  assert.ok(main.optional.some((x) => x.startsWith('HP002204')), 'the optional clinical chemistry is listed for New request');
  assert.ok(main.ihcScope.length >= 3);
  // Step 3 chose the estimate's own stains: the request comes to the phase's subtotal, not more.
  const stainLines = t.call('POST', '/api/requests/ihc-estimate', { n: 32, species: 'MOUSE', fixative: '10%NBF', ihc: { ...main.ihc[0], tissue: 'Tumor' } }).estimate.lines
    .filter((l) => l.amount != null).map((l) => ({ section: l.section, code: l.code, units: l.units }));
  const base = main.scope.map(([section, code, u]) => ({ section, code, units: u }));
  const start = ESTX.requestStartLines({ base, estimateIhc: main.ihcScope, stainLines, fromEstimate: true, ihcRequest: false });
  const sortKey = (ls) => ls.map((l) => `${l.section}|${l.code}|${l.units}`).sort();
  assert.deepEqual(sortKey(start.lines), sortKey(base), 'the same stains give back exactly the phase\'s lines');
  // An IHC-only request type keeps the estimate's other lines too.
  const molec = ESTX.requestStartLines({ base, estimateIhc: main.ihcScope, stainLines, fromEstimate: true, ihcRequest: true });
  assert.ok(molec.lines.some((l) => l.code === 'PA001002') && molec.usedBase);
  // Without an estimate, an IHC request's stains still replace the type's usual lines.
  assert.equal(ESTX.requestStartLines({ base, stainLines, ihcRequest: true }).usedBase, false);
  // The request made from the main study records its phase and stays within the NAS request.
  const lines = start.lines;
  const res = t.call('POST', '/api/requests', { nasId: nasMain.id, type: 'NEC-PATH', n: 32, species: 'MOUSE', study: { mode: 'none' }, lines, estimatePhase: main.name, ihc: { ...main.ihc[0], tissue: 'Tumor' } });
  const req = t.state.requests.find((r) => r.id === res.id);
  assert.equal(req.estimatePhase, 'Main study (32 mice)');
  assert.equal(req.estimateTotal, t.call('GET', `/api/estimates/${h.id}`).priced.phases[1].subtotal);
  assert.ok(res.ihcNumber, 'and its stains became an IHC request for the bench');
  assert.ok(t.call('GET', `/api/nas/${nasMain.id}`).nas.usage.remaining >= 0);
});

test('making a NAS request from an estimate needs its species; older estimates get their link recorded phase by phase', () => {
  const t = fresh();
  const id = t.call('POST', '/api/estimates', { investigator: { last: 'Nobody' }, title: 'No species', phases: [{ name: 'Only', lines: [{ section: 'STAIN', code: 'HP005003', units: 10 }] }] }).id;
  t.call('POST', `/api/estimates/${id}/send`, {});
  t.call('POST', `/api/estimates/${id}/accept`, {});
  assert.match(t.fails('POST', `/api/estimates/${id}/nas`, { create: true, type: 'TRM-HSTAIN', n: 10 }), /Choose the species on the estimate/);
  // Saved before version 11: Moreau's estimate was linked with no record of its phases.
  const old = structuredClone(seeded);
  const m = old.estimates.find((e) => e.investigator.last === 'Moreau' && e.nasId);
  delete m.nasLinks; old.version = 10;
  for (const w of old.ihcRequests) delete w.reagentAtCost;
  fresh({ state: old });
  assert.deepEqual(m.nasLinks, [{ nasId: m.nasId, phases: [0] }]);
  assert.equal(old.version, 16);
  assert.ok(old.ihcRequests.every((w) => w.reagentAtCost === false), 'requests priced before version 11 keep their estimate without antibodies at cost');
});

test('the standalone bundle has the new modules and screens', () => {
  const src = bundleModules();
  for (const m of ['antibodystock', 'multiplex']) assert.ok(src.includes(`__define('${m}'`), m);
  for (const s of ['Build a multiplex', 'Add RNAscope probe', 'Antibody price sheets', 'Antibodies at cost', 'Kept at', 'requestStartLines']) assert.ok(src.includes(s), s);
});

// ---------- after the independent review ----------
test('estimate to request: each IHC order keeps its own lines, so a request replaces only the order it sends to the bench', () => {
  const t = fresh();
  const h = t.state.estimates.find((e) => e.investigator.last === 'Halvorsen');
  // A second IHC order on the main study: CD8a on the spleen, priced with its own marked lines.
  const cd8a = h.phases[1].ihc[0].stains[0].assayId;
  const g2 = { id: 'g2', blocks: 32, reagentAtCost: true, tissue: 'Spleen', sampleType: 'BLOCK', addOn: true, he: { on: false, perBlock: 1 }, unstained: { on: false, perBlock: 1 }, scan: { x20: true, x40: false }, stains: [{ assayId: cd8a }] };
  const g2Lines = t.call('POST', '/api/requests/ihc-estimate', { n: 32, species: 'MOUSE', fixative: '10%NBF', ihc: g2 }).estimate.lines.filter((l) => l.amount != null);
  const body = structuredClone(h);
  body.phases[1].ihc.push(g2);
  body.phases[1].lines.push(...g2Lines.map((l) => ({ section: l.section, code: l.code, units: l.units, ihc: 'g2', note: l.note || 'IHC on the spleen: CD8a' })));
  t.call('PUT', `/api/estimates/${h.id}`, body);
  t.call('POST', `/api/estimates/${h.id}/send`, {});
  t.call('POST', `/api/estimates/${h.id}/accept`, {});
  const nasId = t.call('POST', `/api/estimates/${h.id}/nas`, { create: true, phases: [1], type: 'NEC-PATH' }).nasId;
  const main = t.state.nas.find((n) => n.id === nasId).estimatePhases[0];
  assert.deepEqual(Object.keys(main.ihcByOrder), ['g1', 'g2']);
  assert.deepEqual(main.ihc.map((o) => o.names), [['CD8a', 'Ki-67'], ['CD8a']], 'each order with its stains\' names for New request');
  const sum = (ls) => ls.reduce((k, [, , u]) => k + u, 0);
  assert.equal(Math.round((sum(main.ihcByOrder.g1) + sum(main.ihcByOrder.g2)) * 100), Math.round(sum(main.ihcScope) * 100), 'the orders split the phase\'s IHC lines');
  // Step 3 sends g1 to the bench: only g1's lines are replaced, and g2's stay as the estimate priced them.
  const g1Lines = t.call('POST', '/api/requests/ihc-estimate', { n: 32, species: 'MOUSE', fixative: '10%NBF', ihc: main.ihc[0] }).estimate.lines
    .filter((l) => l.amount != null).map((l) => ({ section: l.section, code: l.code, units: l.units }));
  const base = main.scope.map(([section, code, u]) => ({ section, code, units: u }));
  const start = ESTX.requestStartLines({ base, estimateIhc: main.ihcByOrder.g1, stainLines: g1Lines, fromEstimate: true });
  const key = (ls) => ls.map((l) => `${l.section}|${l.code}|${l.units}`).sort();
  assert.deepEqual(key(start.lines), key(base), 'the whole phase, nothing lost and nothing doubled');
});

test('estimate to request: when the estimate never marked its IHC lines, the stains stand for its IHC, and only if it had some', () => {
  const base = [{ section: 'NECRO', code: 'HP002001', units: 10 }, { section: 'STAIN', code: 'HP005003', units: 30 }, { section: 'STAIN', code: 'HP006004', units: 10 },
    { section: 'MICROTOMY', code: 'HP004002', units: 10 }, { section: 'IMAGING', code: 'HP001006', units: 40 }, { section: 'PATH', code: 'PA001002', units: 30 }];
  const stainLines = [{ section: 'MICROTOMY', code: 'HP004002', units: 10 }, { section: 'STAIN', code: 'HP006004', units: 10 }, { section: 'STAIN', code: 'HP009003', units: 12.5 }, { section: 'IMAGING', code: 'HP001006', units: 10 }];
  // A request with a necropsy: the estimate has IHC slides (HP006004), so each code the stains use loses up to the
  // stains' units: its IHC sections and scans go, the H&E sections and scans stay.
  const necro = ESTX.requestStartLines({ base, stainLines, fromEstimate: true });
  assert.deepEqual(necro.replacedLike, [['MICROTOMY', 'HP004002', 10], ['STAIN', 'HP006004', 10], ['IMAGING', 'HP001006', 10]]);
  assert.deepEqual(['HP006004', 'HP004002', 'HP001006', 'HP005003', 'HP009003'].map((c) => units(necro.lines, c)), [10, 10, 40, 30, 12.5], 'nothing doubled');
  // An estimate with no stain code had no IHC: the stains are added.
  const noIhc = base.filter((l) => l.code !== 'HP006004' && l.code !== 'HP004002');
  const added = ESTX.requestStartLines({ base: noIhc, stainLines, fromEstimate: true });
  assert.equal(added.replacedLike, null);
  assert.deepEqual([units(added.lines, 'HP001006'), units(added.lines, 'HP006004')], [50, 10]);
  // An IHC-only request: every code its stains use is its slide work, so each is replaced; other work stays.
  const molec = ESTX.requestStartLines({ base, stainLines, fromEstimate: true, ihcRequest: true });
  assert.deepEqual(molec.replacedLike.map(([, c]) => c), ['HP006004', 'HP004002', 'HP001006']);
  assert.deepEqual(['HP006004', 'HP001006', 'PA001002', 'HP005003'].map((c) => units(molec.lines, c)), [10, 10, 30, 30]);
  // With the estimate's marked lines given, nothing is guessed.
  assert.equal(ESTX.requestStartLines({ base, estimateIhc: [['STAIN', 'HP006004', 10]], stainLines, fromEstimate: true }).replacedLike, null);
});

test('reagents: a multiplex with a ready-to-use probe keeps a row per antibody, at the multiplex\'s own dilutions; charges stay with their antibody', () => {
  assert.deepEqual(parseCatalogDilution('1st: Ready to use (C1) | 2nd: 1:400 | 3rd: 1:200'), [{ rtu: true, label: '1st' }, { factor: 400, label: '2nd' }, { factor: 200, label: '3rd' }]);
  assert.deepEqual(parseCatalogDilution('Ready to use (C1)'), [{ rtu: true }]);
  const t = fresh();
  const probe = t.state.assays.find((a) => a.name === 'RNAscope Mm-Cd8a');
  const cd8a = find(t, (a) => a.name === 'CD8a' && a.catalog.startsWith('98941'));
  const ki = find(t, (x) => x.name === 'Ki-67' && x.species === 'Mouse' && x.fixative === '10% NBF' && x.chromogen === 'DAB');
  const id = t.call('POST', '/api/ihc/assays/multiplex', { components: [probe.id, cd8a.id, ki.id], format: 'rnascope-ihc' }).id;
  const mx = t.state.assays.find((a) => a.id === id);
  const uses = STOCK.reagentUses(mx, { slides: 4, assayById: (i) => t.state.assays.find((a) => a.id === i) });
  assert.deepEqual(uses.map((u) => u.name), ['CD8a', 'Ki-67'], 'the probe is not an antibody');
  assert.equal(uses[0].ulPerSlide, 150 / 400);
  // The IHC team runs CD8a at 1:200 in the multiplex: its own dilution column wins.
  mx.dilution = mx.dilution.replace('2nd: 1:400', '2nd: 1:200');
  assert.equal(STOCK.reagentUses(mx, { slides: 4, assayById: (i) => t.state.assays.find((a) => a.id === i) })[0].ulPerSlide, 0.75);
  // TUNEL and β-gal are kits, not antibodies.
  assert.deepEqual(STOCK.reagentUses({ name: 'TUNEL', kind: 'TUNEL', catalog: 'S7100', dilution: '1:10' }, { slides: 2 }), []);
  // Charges are keyed by protocol, so removing an earlier stain does not move them.
  const { w } = order(t, [{ assayId: cd8a.id }, { assayId: ki.id }]);
  const before = t.call('GET', `/api/ihc/requests/${w.id}`).reagents.uses.map((u) => u.key);
  assert.deepEqual(before, [`${cd8a.id}-0`, `${ki.id}-0`]);
  assert.match(t.fails('POST', `/api/ihc/requests/${w.id}/reagent-charges`, { items: [{ key: before[1], ul: 1 }, { key: before[1], ul: 2 }] }), /in the list twice/);
  // The same protocol twice (in DAB and in Red) keeps a key for each, so both can be charged.
  const twice = order(t, [{ assayId: cd8a.id, chromogen: 'DAB' }, { assayId: cd8a.id, chromogen: 'Red' }]).w;
  const keys = t.call('GET', `/api/ihc/requests/${twice.id}`).reagents.uses.map((u) => u.key);
  assert.deepEqual(keys, [`${cd8a.id}-0`, `${cd8a.id}-0-2`]);
  assert.equal(t.call('POST', `/api/ihc/requests/${twice.id}/reagent-charges`, { items: keys.map((key) => ({ key, ul: 1 })) }).charges.length, 2);
});

test('the RNAscope fluorescent format takes as many probes as there are Opal dyes; the upgrade reclassifies probes and covers empty phases', () => {
  assert.equal(IHC.MULTIPLEX_FORMATS.find(([k]) => k === 'rnascope-fl')[2], IHC.OPAL_DYES.length);
  const old = structuredClone(seeded);
  old.version = 10;
  old.assays.push({ ...structuredClone(old.assays.find((a) => a.name === 'CD8')), id: 99999, name: 'RNAscope Mm-Foxp3', kind: 'IHC', manufacturer: 'Advanced Cell Diagnostics (ACD)', kit: 'RNAscope 2.5 HD Detection Reagent - RED', dilution: 'Ready to use (C1)', components: null });
  // Moreau's estimate gains a phase with only a hand-priced line: no scope, so it never reached the NAS request's phases.
  const m = old.estimates.find((e) => e.investigator.last === 'Moreau' && e.nasId);
  m.phases.push({ name: 'Extra (by hand)', n: 1, lines: [{ section: 'STAIN', code: 'HP009002', units: 1, priceByHand: true, unitPrice: 50 }] });
  delete m.nasLinks;
  fresh({ state: old });
  assert.equal(old.assays.find((a) => a.id === 99999).kind, 'RNAscope');
  assert.deepEqual(m.nasLinks[0].phases, [0, 1], 'the link covered the empty phase too, so it cannot be linked again');
});
