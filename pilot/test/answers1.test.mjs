// Tests for the lab's first batch of answers to the open questions (15 December 2026): estimate terms for later
// contract years (46), work not on the price list as labor (47), NAS requests closed at the contract year's end (52),
// two optional animal-list columns (57), "plasma chemistry" (86), a note on pathologist labor (22), and typed request
// numbers only for PHL.exe carry-overs (41).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createCore } from '../core/core.mjs';
import { seedState } from '../core/seed.mjs';
import * as ESTX from '../core/estimates.mjs';
import * as A from '../core/animallist.mjs';
import * as PROT from '../core/protocols.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const lims = path.resolve(here, '..', '..');
const priceList = JSON.parse(readFileSync(path.join(lims, 'src', 'SeedData', 'price-list-CY2027.json'), 'utf8'));
const ihcCatalog = JSON.parse(readFileSync(path.join(lims, 'src', 'SeedData', 'ihc-assays.json'), 'utf8'));
const TODAY = '2026-12-15';
const seeded = seedState({ priceList, ihcCatalog, today: TODAY });

function fresh(state = structuredClone(seeded)) {
  state.settings.initials = 'FE';
  const core = createCore({ state, priceList, ihcCatalog, clock: { today: () => TODAY, now: () => `${TODAY}T10:00:00` } });
  const call = (method, p, body = null, query = {}) => { const r = core.handle(method, p, query, body); if (r.status !== 200) throw new Error(`${method} ${p}: ${r.json?.error}`); return r.file || r.json; };
  const fails = (method, p, body = null, query = {}) => { const r = core.handle(method, p, query, body); assert.notEqual(r.status, 200, `${method} ${p} should fail`); return r.json.error; };
  return { state, call, fails };
}
const freeNas = (state) => state.nas.find((n) => !n.closed && !n.requestId);

// ---------- 46: estimates for later contract years ----------
test('an estimate says every phase is at today\'s prices and that prices change on 31 August each contract year', () => {
  const terms = ESTX.termsOf({ number: 'EST27-0001', priceListName: 'CY2027', assumptions: [] }, { total: 100, optionalTotal: 0 }, { until: '2027-03-15' });
  assert.ok(terms.some((t) => /today's prices; prices change each contract year \(on 31 August\)/.test(t)));
});

// ---------- 47: work not on the price list ----------
test('work not on the price list reaches the request as labor (HP009002) with what it was for; unpriced work stays listed', () => {
  const t = fresh();
  const draft = { investigator: { last: 'Okoro', first: 'Femi', inst: 'NCI', email: 'femi.okoro@example.org' }, title: 'Xenium pilot', species: 'MOUSE', type: 'TRM-HSTAIN', n: 2,
    phases: [{ name: 'Work', lines: [{ section: 'TRIM_EMBED', code: 'HP003003', units: 2 },
      { section: 'STAIN', code: '', description: 'Xenium run, 1 slide', unit: 'run', units: 1, unitPrice: 300 },
      { section: 'IMAGE', code: '', description: 'Optimizing a new antibody', unit: 'each', units: 1, unitPrice: 0 }] }] };
  const { id } = t.call('POST', '/api/estimates', draft);
  t.call('POST', `/api/estimates/${id}/send`); t.call('POST', `/api/estimates/${id}/accept`);
  const label = t.state.estimates.find((e) => e.id === id).number;
  const nas = freeNas(t.state);
  t.call('POST', `/api/estimates/${id}/nas`, { nasId: nas.id });
  // $300 at $24.95 a quarter hour is 12 quarter hours; the unpriced line cannot become labor and is listed instead.
  assert.deepEqual(nas.scopeLabor, [{ section: 'STAIN', code: 'HP009002', units: 12, note: `Xenium run, 1 slide (estimate ${label}: 1 x $300.00)` }]);
  assert.deepEqual(nas.scopeLeftOut, ['Optimizing a new antibody (1 x price to be confirmed)']);
  // New request sends the labor line with its note, and the request's estimate keeps it.
  const r = t.call('POST', '/api/requests', { nasId: nas.id, type: 'TRM-HSTAIN', n: 2, species: 'MOUSE', study: { mode: 'none' },
    lines: [{ section: 'TRIM_EMBED', code: 'HP003003', units: 2 }, ...nas.scopeLabor] });
  const saved = t.state.requests.find((x) => x.number === r.number);
  const labor = saved.estimateLines.find((l) => l.code === 'HP009002');
  assert.deepEqual([labor.units, labor.amount, labor.note], [12, 299.4, `Xenium run, 1 slide (estimate ${label}: 1 x $300.00)`]);
  // An estimate that is only work off the list still reaches New request (as labor), and a phase of only such work is
  // kept as a phase; pathology work off the list stays listed (it is the pathologist's, PA001004).
  const only = { ...draft, phases: [{ name: 'Coded', lines: [{ section: 'TRIM_EMBED', code: 'HP003003', units: 2 }] },
    { name: 'Xenium', lines: [{ section: 'STAIN', code: '', description: 'Xenium run', unit: 'run', units: 1, unitPrice: 100 }] },
    { name: 'Consult', lines: [{ section: 'PATH', code: '', description: 'Second-opinion consult', unit: 'case', units: 1, unitPrice: 200 }] }] };
  const e2 = t.call('POST', '/api/estimates', only).id;
  t.call('POST', `/api/estimates/${e2}/send`); t.call('POST', `/api/estimates/${e2}/accept`);
  const made = t.call('POST', '/api/nas', { requesterLast: 'Okoro', authorized: 1000, type: 'TRM-HSTAIN', n: 2, species: 'MOUSE' }).nas;
  const nas2 = t.state.nas.find((n) => n.id === made.id);   // one with no scope of its own
  t.call('POST', `/api/estimates/${e2}/nas`, { nasId: nas2.id });
  assert.deepEqual(nas2.estimatePhases.map((p) => [p.name, p.scope.length, p.labor.map((l) => l.units)]), [['Coded', 1, []], ['Xenium', 0, [4]]]);
  assert.ok(nas2.scopeLeftOut.some((x) => /Second-opinion consult/.test(x)));
  // A noted line is kept apart when stains replace an estimate's IHC lines, so it never loses units to them.
  const start = ESTX.requestStartLines({ base: [{ section: 'STAIN', code: 'HP009002', units: 8 }, { section: 'STAIN', code: 'HP009002', units: 12, note: 'Xenium' }],
    estimateIhc: [['STAIN', 'HP009002', 8]], stainLines: [{ section: 'STAIN', code: 'HP006004', units: 2 }], fromEstimate: true });
  assert.deepEqual(start.lines, [{ section: 'STAIN', code: 'HP006004', units: 2 }, { section: 'STAIN', code: 'HP009002', units: 12, note: 'Xenium' }]);
  // The wizard shows and edits the note, and sends it.
  const views = readFileSync(path.join(here, '..', 'web', 'views', 'intake.js'), 'utf8');
  assert.ok(views.includes('data-note=') && views.includes("...(l.note ? { note: l.note } : {})") && views.includes('wiz.nas.scopeLabor'));
});

// ---------- 52: NAS requests close at the end of the contract year ----------
test('NAS requests made in the LIMS in an earlier contract year can be closed in one go; those from NAS follow NAS', () => {
  const t = fresh();
  const old = t.call('POST', '/api/nas', { requesterLast: 'Ivers', authorized: 500, type: 'TRM-HSTAIN', n: 2, species: 'MOUSE' }).nas;
  const synced = t.call('POST', '/api/nas', { requesterLast: 'Lund', authorized: 500, type: 'TRM-HSTAIN', n: 2, species: 'MOUSE' }).nas;
  t.state.nas.find((n) => n.id === old.id).submitted = '2026-08-30';     // contract year 2026
  const s = t.state.nas.find((n) => n.id === synced.id); s.submitted = '2026-05-01'; s.syncedOn = '2026-12-01';   // NAS lists it: NAS decides
  const list = t.call('GET', '/api/nas');
  assert.deepEqual([list.yearEnd.contractYear, list.yearEnd.due, list.yearEnd.numbers], [2027, 1, [old.number]]);
  const res = t.call('POST', '/api/nas/close-year-end', {});
  assert.deepEqual(res, { closed: 1, numbers: [old.number] });
  const closed = t.state.nas.find((n) => n.id === old.id);
  assert.deepEqual([closed.closed, closed.closedReason], [true, 'Contract year 2026 ended (on 2026-08-30)']);
  assert.equal(t.state.nas.find((n) => n.id === synced.id).closed, false);
  assert.match(t.fails('POST', '/api/nas/close-year-end', {}), /No open NAS request is from an earlier contract year/);
  // An estimate over what is left is still warned about, not refused (nothing in createRequest refuses it).
  assert.equal(t.call('GET', '/api/nas').yearEnd.due, 0);
});

// ---------- 57: the animal list's two optional columns ----------
test('the animal list reads a requested necropsy date and the tissues wanted, and the necropsy page shows them', () => {
  assert.equal(A.matchHeader('Requested necropsy date'), 'necropsyDate');
  assert.equal(A.matchHeader('Tissues, if different from the protocol'), 'tissues');
  assert.equal(A.matchHeader('Age at necropsy'), 'age', 'an age column is still an age');
  const ok = A.normalizeAnimal({ label: 'M1', necropsyDate: '12/21/2026', tissues: 'Lung and tumor only' }, { today: TODAY });
  assert.deepEqual([ok.animal.necropsyDate, ok.animal.tissues, ok.problems], ['2026-12-21', 'Lung and tumor only', []]);
  // An optional column: a date that cannot be read is left out with a warning and never stops the list.
  const tbd = A.normalizeAnimal({ label: 'M1', necropsyDate: 'TBD' }, { today: TODAY });
  assert.deepEqual([tbd.problems, tbd.animal.necropsyDate], [[], '']);
  assert.match(tbd.warnings[0], /could not be read as a date, so it was left out/);
  assert.match(A.normalizeAnimal({ label: 'M1', necropsyDate: '2026-12-01' }, { today: TODAY }).warnings[0], /have passed/);
  // Not kept for human samples, and not asked for on their template.
  assert.equal(A.normalizeAnimal({ label: 'C1', necropsyDate: '2026-12-21' }, { today: TODAY, phi: true }).animal.necropsyDate, '');
  assert.ok(!A.templateSheets({ expected: 2, phi: true }).find((x) => x.name === 'Animals').rows[6].some((c) => c.v === 'Requested necropsy date'));
  // Read in its own column's order: day first when a day is over 12, even with no date of birth column.
  const grid = [['Animal ID', 'Necropsy date'], ['M1', '21/12/2026'], ['M2', '05/01/2027']];
  const read = A.parseAnimalList(grid, { today: TODAY });
  assert.deepEqual(read.animals.map((a) => a.necropsyDate), ['2026-12-21', '2027-01-05']);
  const headings = A.templateSheets({ expected: 2 }).find((x) => x.name === 'Animals').rows[6].map((c) => c.v);
  assert.deepEqual(headings.slice(-3), ['Requested necropsy date', 'Tissues, if different from the protocol', 'Notes']);
  const t = fresh();
  const r = t.call('POST', '/api/requests', { nasId: freeNas(t.state).id, type: 'NEC-PATH', n: 2, species: 'MOUSE', study: { mode: 'new', zap: 'ZAP9100', title: 'List' },
    lines: [{ section: 'NECRO', code: 'HP002001', units: 2 }],
    animals: [{ label: 'M1', sex: 'F', necropsyDate: '2026-12-21', tissues: 'Lung and tumor only' }, { label: 'M2', sex: 'M' }] });
  const subj = t.state.subjects.filter((s) => s.requestId === t.state.requests.find((x) => x.number === r.number).id).sort((a, b) => a.phl.localeCompare(b.phl));
  assert.deepEqual([subj[0].necropsyDate, subj[0].tissues, subj[1].necropsyDate, subj[1].tissues], ['2026-12-21', 'Lung and tumor only', null, '']);
  assert.equal(t.call('GET', `/api/necropsy/${subj[0].id}`).subject.tissues, 'Lung and tumor only');
  // Staff can correct them afterwards.
  t.call('PATCH', `/api/subjects/${subj[1].id}`, { necropsyDate: '2026-12-22', tissues: 'Spleen' });
  assert.deepEqual([subj[1].necropsyDate, subj[1].tissues], ['2026-12-22', 'Spleen']);
  const view = readFileSync(path.join(here, '..', 'web', 'views', 'necropsy.js'), 'utf8');
  assert.ok(view.includes('Requested necropsy date:') && view.includes('Tissues asked for'));
});

// ---------- 86, 22, 41 ----------
test('protocols say "Plasma chemistry"; hand-entered pathologist labor needs a note; typed numbers are for PHL.exe carry-overs', () => {
  assert.equal(PROT.COLLECTIONS.find((c) => c.key === 'chemistry').label, 'Plasma chemistry');
  assert.equal(PROT.collectionsText(PROT.collectionsOf({ chemistry: true })), 'Plasma chemistry: Heparin (green top)');
  const t = fresh();
  const had = t.state.requests.find((r) => r.type === 'PATH-ONLY');
  assert.match(t.fails('POST', `/api/requests/${had.id}/charges`, { section: 'PATH', code: 'PA001004', units: 2 }), /consult, image analysis or special scoring/);
  const c = t.call('POST', `/api/requests/${had.id}/charges`, { section: 'PATH', code: 'PA001004', units: 2, note: 'Image analysis of Ki-67' }).charge;
  assert.match(t.fails('PATCH', `/api/charges/${c.id}`, { note: '' }), /consult, image analysis or special scoring/);
  const views = readFileSync(path.join(here, '..', 'web', 'views', 'intake.js'), 'utf8');
  assert.ok(views.includes('only to carry over a request ID from PHL.exe'));
});
