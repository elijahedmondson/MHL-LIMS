// Tests for the lab's fifth batch of answers to the open questions (16 December 2026): a slide charged once however
// many times it is scanned, Xenium charged as labor until there is a code (6, 54), the lab's roles (12), reference ranges
// by sex (31), a pathologist signs out cytology (32), control slides and dead volume in antibody use (73), new
// multiplexes approved before ordering (76), NAS requests missing from the export (97), and the registry's clones and
// hosts accepted in bulk (102). Questions 49 and 59 needed no change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createCore } from '../core/core.mjs';
import { seedState } from '../core/seed.mjs';
import { readSheets } from '../core/sheets.mjs';
import * as BW from '../core/bloodwork.mjs';
import * as STOCK from '../core/antibodystock.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const lims = path.resolve(here, '..', '..');
const priceList = JSON.parse(readFileSync(path.join(lims, 'src', 'SeedData', 'price-list-CY2027.json'), 'utf8'));
const ihcCatalog = JSON.parse(readFileSync(path.join(lims, 'src', 'SeedData', 'ihc-assays.json'), 'utf8'));
const TODAY = '2026-12-16';
const seeded = seedState({ priceList, ihcCatalog, today: TODAY });
const SAMPLE = path.join(here, '..', 'samples', 'nas-open-work', 'NAS-open-work-sample.xlsx');
const sampleSheets = (await readSheets(new Uint8Array(readFileSync(SAMPLE)), 'NAS-open-work-sample.xlsx')).sheets;

function fresh(state = structuredClone(seeded), clock = { day: TODAY }) {
  state.settings.initials = 'FE';
  const core = createCore({ state, priceList, ihcCatalog, clock: { today: () => clock.day, now: () => `${clock.day}T10:00:00` } });
  const call = (method, p, body = null, query = {}) => { const r = core.handle(method, p, query, body); if (r.status !== 200) throw new Error(`${method} ${p}: ${r.json?.error}`); return r.file || r.json; };
  const fails = (method, p, body = null, query = {}) => { const r = core.handle(method, p, query, body); assert.notEqual(r.status, 200, `${method} ${p} should fail`); return r.json.error; };
  const req = (number) => state.requests.find((r) => r.number === number);
  const linesOf = (r) => state.subjects.filter((s) => s.requestId === r.id).sort((a, b) => a.phl.localeCompare(b.phl));
  return { state, call, fails, req, linesOf, clock };
}
const freeNas = (t) => t.state.nas.find((n) => !n.closed && !n.requestId);

test('a slide scanned at 20x and at 40x is charged once, at 40x', () => {
  const t = fresh();
  const { id } = t.call('POST', '/api/requests', { nasId: freeNas(t).id, type: 'IMAGE-WSI', n: 1, species: 'MOUSE', study: { mode: 'none' }, lines: [{ section: 'IMAGE', code: 'HP001006', units: 1 }] });
  const [a] = t.linesOf({ id });
  const file = (name, mag, slide) => ({ fileName: name, path: `S:\\Scans\\${name}`, format: 'SVS', model: 'GT450', modelStated: true, sizeBytes: 1, scannedOn: TODAY, scannedAt: '10:00', mag,
    serial: 'SS45001', barcode: `${a.phl}-B1-S${slide}`, internalName: name, hasLabel: true, hasMacro: true });
  t.call('POST', '/api/wsi/import', { source: 'folder', label: 'GT 450', files: [file('s1-20x.svs', 20, '001'), file('s1-40x.svs', 40, '001'), file('s2-20x.svs', 20, '002')] });
  const sum = Object.fromEntries(t.call('GET', `/api/requests/${id}`).scanSummary.map((x) => [x.code, [x.images, x.slides, x.proposed]]));
  assert.deepEqual(sum, { HP001006: [2, 1, 1], HP001007: [1, 1, 1] }, 'slide 1 once at 40x; slide 2 at 20x');
});

test('a Xenium run is charged as labor (HP009002) to the requests on it, with a note', () => {
  const t = fresh();
  const run = t.state.xenium.runs[0];
  const d = t.call('GET', `/api/xenium/runs/${run.id}`);
  const reqId = d.slides.flatMap((sl) => sl.sections)[0].requestId;
  assert.match(t.fails('POST', `/api/xenium/runs/${run.id}/labor`, { items: [] }), /quarter hours/);
  assert.match(t.fails('POST', `/api/xenium/runs/${run.id}/labor`, { items: [{ requestId: t.req('270097').id, units: 4 }] }), /no MHL number on this run/);
  const res = t.call('POST', `/api/xenium/runs/${run.id}/labor`, { items: [{ requestId: reqId, units: 12 }], note: 'Probe hybridization and imaging' });
  assert.deepEqual(res.charges.map((c) => [c.code, c.units, c.requestId, c.xeniumRunId]), [['HP009002', 12, reqId, run.id]]);
  assert.match(res.charges[0].note, new RegExp(`^Xenium run ${run.number}: Probe hybridization and imaging \\(labor until the price list has a Xenium code\\)$`));
  assert.equal(t.call('GET', `/api/xenium/runs/${run.id}`).labor.length, 1);
});

test('the lab\'s roles; a pathologist signs out cytology', () => {
  const t = fresh();
  assert.deepEqual(Object.keys(t.call('GET', '/api/meta').roles), ['STAFF', 'IHC_STAFF', 'BILLING', 'PATHOLOGIST', 'LAB_MANAGER', 'ADMIN']);
  t.call('PUT', '/api/settings', { role: 'BILLING' });
  const s = t.linesOf(t.req('270102'))[0];
  const { id } = t.call('POST', '/api/bloodwork/cytology', { subjectId: s.id, specimen: 'Blood smear' });
  t.call('PUT', `/api/bloodwork/cytology/${id}`, { interpretation: 'WNL' });
  assert.match(t.fails('POST', `/api/bloodwork/cytology/${id}/sign`, {}), /signed out by a pathologist/);
  t.call('PUT', '/api/settings', { role: 'PATHOLOGIST' });
  assert.equal(t.call('POST', `/api/bloodwork/cytology/${id}/sign`, {}).cytology.status, 'SIGNED');
});

test('reference ranges by species and sex: the range for the animal\'s sex first, then for both sexes', () => {
  assert.equal(BW.rangeKey('MOUSE', 'F'), 'MOUSE|F');
  const ranges = { MOUSE: { ALT: { low: 20, high: 80 } }, 'MOUSE|F': { ALT: { low: 15, high: 60 } } };
  assert.deepEqual(BW.rangeFor('ALT', 'MOUSE', ranges, null, 'F'), { low: 15, high: 60, source: 'lab', sex: 'F' });
  assert.deepEqual(BW.rangeFor('ALT', 'MOUSE', ranges, null, 'M'), { low: 20, high: 80, source: 'lab' });
  assert.deepEqual(BW.rangeFor('ALT', 'MOUSE', ranges, null, ''), { low: 20, high: 80, source: 'lab' });
  const t = fresh();
  t.call('PUT', '/api/bloodwork/ranges', { species: 'MOUSE', ranges: { ALT: { low: '20', high: '80' } } });
  t.call('PUT', '/api/bloodwork/ranges', { species: 'MOUSE', sex: 'F', ranges: { ALT: { low: '15', high: '60' } } });
  assert.deepEqual(t.state.bloodwork.ranges['MOUSE|F'], { ALT: { low: 15, high: 60 } });
  assert.deepEqual(t.state.bloodwork.ranges.MOUSE, { ALT: { low: 20, high: 80 } }, 'the range for both sexes is kept');
  t.call('PUT', '/api/bloodwork/ranges', { species: 'MOUSE', sex: 'F', ranges: {} });
  assert.equal(t.state.bloodwork.ranges['MOUSE|F'], undefined, 'emptied: back to the range for both sexes');
});

test('antibody use counts a control slide per stain and 10% dead volume', () => {
  const ab = { name: 'CD8', catalog: 'x1', manufacturer: 'Abcam', dilution: '1:100' };
  const uses = STOCK.reagentUses(ab, { slides: 9, stockFor: () => ({ costPerUl: 1 }) });
  assert.deepEqual([uses[0].slides, uses[0].controlSlides, uses[0].ul], [9, 1, Math.round(1.5 * 10 * 1.1 * 100) / 100]);
  assert.equal(STOCK.reagentUses(ab, { slides: 0, stockFor: () => ({ costPerUl: 1 }) })[0].ul, 0, 'no blocks: nothing used');
});

test('only the IHC lead approves a new multiplex; a stain change cannot add one not yet approved', () => {
  const t = fresh();
  const find = (f) => t.state.assays.find(f);
  const cd8 = find((a) => a.name === 'CD8' && a.catalog.startsWith('ab101500') && a.plex === 1 && !a.components);
  const ki = find((a) => a.name === 'Ki67' && a.catalog.startsWith('9027') && a.plex === 1 && !a.components);
  const mx = t.call('POST', '/api/ihc/assays/multiplex', { components: [cd8.id, ki.id], format: 'opal', fluors: ['Opal 570', 'Opal 520'] });
  assert.match(t.fails('POST', `/api/ihc/assays/${mx.id}/approve-multiplex`, {}), /IHC lead approves/);
  const w = t.state.ihcRequests.find((x) => x.status === 'Accepted' && x.requestId && (x.workStatus || 'Not started') !== 'Done' && t.state.requests.find((r) => r.id === x.requestId)?.status === 'Open');
  const stains = [...w.stains.map((s) => (s.assayId ? { assayId: s.assayId, chromogen: s.chromogen } : { newAntibody: s.newAntibody, chromogen: s.chromogen })), { assayId: mx.id }];
  assert.match(t.fails('PUT', `/api/ihc/requests/${w.id}/stains`, { stains, reason: 'Add the panel' }), /approved it on its catalog page/);
  t.call('PUT', '/api/settings', { role: 'IHC_STAFF' });
  const d = t.call('POST', `/api/ihc/assays/${mx.id}/approve-multiplex`, { note: 'Optimized on spleen' });
  assert.equal(d.assay.approvedForOrder.by, 'FE');
  assert.match(t.fails('POST', `/api/ihc/assays/${mx.id}/approve-multiplex`, {}), /already approved/);
});

test('a NAS request missing from the export is dated, and pointed out after 30 days; staff close it by hand', () => {
  const clock = { day: TODAY };
  const t = fresh(undefined, clock);
  const gone = t.state.nas.find((n) => n.number === 'CS900477');
  gone.syncedOn = '2026-11-01';   // it was in an earlier export
  t.call('POST', '/api/nas/import', { fileName: 'open-work.xlsx', sheets: sampleSheets, add: [], close: [] });
  assert.deepEqual([gone.inOpenWork, gone.missingSince, gone.closed], [false, TODAY, false]);
  clock.day = '2027-01-20';
  t.call('POST', '/api/nas/import', { fileName: 'open-work-2.xlsx', sheets: sampleSheets, add: [], close: [] });
  assert.equal(t.state.nas.find((n) => n.number === 'CS900477').missingSince, TODAY, 'the first day it was missing is kept');
});

test('the Antibody Registry\'s clones, hosts and clonalities fill in blanks in one go, and nothing already recorded changes', () => {
  // The registry rows shipped with the pilot, and the exact RRID matches accepted first (as the IHC team would).
  const catalog = { ...ihcCatalog, outsideData: JSON.parse(readFileSync(path.join(lims, 'src', 'SeedData', 'outside-sources.json'), 'utf8')) };
  const state = seedState({ priceList, ihcCatalog: catalog, today: TODAY });
  state.settings.initials = 'FE';
  const core = createCore({ state, priceList, ihcCatalog: catalog, clock: { today: () => TODAY, now: () => `${TODAY}T10:00:00` } });
  const t = { state, call: (m, p, b = null) => { const r = core.handle(m, p, {}, b); if (r.status !== 200) throw new Error(r.json?.error); return r.json; }, fails: (m, p, b = null) => core.handle(m, p, {}, b).json.error };
  assert.match(t.fails('POST', '/api/ihc/outside/accept-registry', {}), /Nothing to fill in/, 'no RRIDs yet');
  const items = t.call('GET', '/api/ihc/outside').review.filter((r) => r.rridSuggestion?.level === 'exact').map((r) => ({ assayId: r.id, field: 'rrid', value: r.rridSuggestion.rrid }));
  assert.equal(t.call('POST', '/api/ihc/outside/accept', { items }).accepted, 500);
  const before = new Map(t.state.assays.map((a) => [a.id, { clone: a.clone, host: a.host, clonality: a.clonality }]));
  assert.equal(t.call('GET', '/api/ihc/outside').coverage.registryFills, 86);
  const res = t.call('POST', '/api/ihc/outside/accept-registry', {});
  assert.deepEqual(res, { assays: 86, fields: 127 }, 'the 127 values on 86 protocols the docs quote');
  for (const a of t.state.assays) {
    const was = before.get(a.id);
    for (const k of ['clone', 'host', 'clonality']) if (was[k]) assert.equal(a[k], was[k], `${a.name} ${k} kept`);
  }
  assert.equal(t.call('GET', '/api/ihc/outside').coverage.registryFills, 0);
  assert.match(t.fails('POST', '/api/ihc/outside/accept-registry', {}), /Nothing to fill in/);
});

// ---------- from the review of batch 5 ----------
test('a 40x scan after the 20x scan was charged proposes nothing more; an IHC estimate with both is charged once at 40x', () => {
  const t = fresh();
  const { id } = t.call('POST', '/api/requests', { nasId: freeNas(t).id, type: 'IMAGE-WSI', n: 1, species: 'MOUSE', study: { mode: 'none' }, lines: [{ section: 'IMAGE', code: 'HP001006', units: 1 }] });
  const [a] = t.linesOf({ id });
  const file = (name, mag) => ({ fileName: name, path: `S:\\Scans\\${name}`, format: 'SVS', model: 'GT450', modelStated: true, sizeBytes: 1, scannedOn: TODAY, scannedAt: '10:00', mag,
    serial: 'SS45001', barcode: `${a.phl}-B1-S001`, internalName: name, hasLabel: true, hasMacro: true });
  t.call('POST', '/api/wsi/import', { source: 'folder', label: 'GT 450', files: [file('s1-20x.svs', 20)] });
  t.call('POST', `/api/requests/${id}/scan-charges`, { codes: ['HP001006'] });
  t.call('POST', '/api/wsi/import', { source: 'folder', label: 'GT 450', files: [file('s1-40x.svs', 40)] });
  const sum = Object.fromEntries(t.call('GET', `/api/requests/${id}`).scanSummary.map((x) => [x.code, x]));
  assert.deepEqual([sum.HP001007.slides, sum.HP001007.proposed, sum.HP001006.charged, sum.HP001006.upgraded], [1, 0, 1, 1], 'the slide is charged already (at 20x)');
  const est = t.call('POST', '/api/requests/ihc-estimate', { n: 2, species: 'MOUSE', fixative: '10%NBF', ihc: { sampleType: 'BLOCK', tissue: 'Liver', he: { on: true, perBlock: 1 }, unstained: { on: false }, stains: [], scan: { x20: true, x40: true } } }).estimate;
  assert.deepEqual(est.lines.filter((l) => l.section === 'IMAGE').map((l) => [l.code, l.units]), [['HP001007', 2]]);
});

test('a multiplex taken off its first order carries the optimization again; the IHC lead can approve one as it is built; old ones count as approved', () => {
  const t = fresh();
  const find = (f) => t.state.assays.find(f);
  const cd8 = find((a) => a.name === 'CD8' && a.catalog.startsWith('ab101500') && a.plex === 1 && !a.components);
  const ki = find((a) => a.name === 'Ki67' && a.catalog.startsWith('9027') && a.plex === 1 && !a.components);
  // Built by staff: not approved, and the estimate preview says so.
  const mx = t.call('POST', '/api/ihc/assays/multiplex', { components: [cd8.id, ki.id], format: 'opal', fluors: ['Opal 570', 'Opal 520'], approve: true });
  assert.equal(find((a) => a.id === mx.id).approvedForOrder, undefined, 'only the IHC lead can approve it');
  const ihc = { sampleType: 'BLOCK', tissue: 'Liver', he: { on: false }, unstained: { on: false }, stains: [{ assayId: mx.id }], scan: {} };
  assert.match(t.call('POST', '/api/requests/ihc-estimate', { n: 1, species: 'MOUSE', fixative: '10%NBF', ihc }).problems.join(' '), /approved it on its catalog page/);
  t.call('PUT', '/api/settings', { role: 'IHC_STAFF' });
  const mx2 = t.call('POST', '/api/ihc/assays/multiplex', { components: [ki.id, cd8.id], format: 'opal', fluors: ['Opal 520', 'Opal 570'], approve: true });
  assert.equal(find((a) => a.id === mx2.id).approvedForOrder.by, 'FE');
  assert.match(t.fails('POST', `/api/ihc/assays/${mx.id}/approve-multiplex`, { approve: false }), /not approved for ordering/);
  // Ordered, taken off, put back: the optimization comes back with it.
  const est = t.call('POST', '/api/requests/ihc-estimate', { n: 1, species: 'MOUSE', fixative: '10%NBF', ihc: { ...ihc, stains: [{ assayId: mx2.id }] } }).estimate;
  const r = t.call('POST', '/api/requests', { nasId: freeNas(t).id, type: 'MCRT-STAIN', n: 1, species: 'MOUSE', study: { mode: 'none' }, lines: est.lines.map((l) => ({ section: l.section, code: l.code, units: l.units })), ihc: { ...ihc, stains: [{ assayId: mx2.id }] } });
  const req = t.state.requests.find((x) => x.id === r.id);
  const w = t.state.ihcRequests.find((x) => x.requestId === r.id);
  const opt = () => req.estimateLines.filter((l) => l.code === 'HP009002').reduce((n, l) => n + l.units, 0);
  assert.equal(opt(), 8);
  assert.equal(find((a) => a.id === mx2.id).firstOrder.ihc, w.number);
  t.call('PUT', `/api/ihc/requests/${w.id}/stains`, { stains: [{ assayId: cd8.id }], reason: 'Single stain first' });
  assert.equal(opt(), 0);
  assert.equal(find((a) => a.id === mx2.id).firstOrder, undefined);
  t.call('PUT', `/api/ihc/requests/${w.id}/stains`, { stains: [{ assayId: cd8.id }, { assayId: mx2.id }], reason: 'The panel after all' });
  assert.equal(opt(), 8, 'back on its first order, with its optimization');
  // Saved data with a multiplex ordered before approval was needed.
  const old = structuredClone(t.state);
  const am = old.assays.find((a) => a.id === mx2.id); delete am.approvedForOrder; delete am.firstOrder;
  const t2 = fresh(old);
  assert.equal(t2.state.assays.find((a) => a.id === mx2.id).approvedForOrder.by, 'UPGRADE');
  assert.equal(t2.state.assays.find((a) => a.id === mx2.id).firstOrder.ihc, w.number);
});

test('saved data is filled in on every load: old signed cytology counts as charged, and old missing NAS requests are dated', () => {
  const old = structuredClone(seeded);
  for (const c of old.bloodwork.cytology) delete c.countedSlides;
  const n = old.nas.find((x) => x.number === 'CS900477'); Object.assign(n, { inOpenWork: false, syncedOn: '2026-11-02' }); delete n.missingSince;
  const t = fresh(old);
  assert.ok(t.state.bloodwork.cytology.filter((c) => c.status === 'SIGNED').every((c) => c.countedSlides >= 1));
  assert.equal(t.state.nas.find((x) => x.number === 'CS900477').missingSince, '2026-11-02');
});
