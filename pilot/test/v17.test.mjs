// Tests for version 17 of the pilot (December 2026): trim/embed, microtomy and staining charged as MHL numbers move on
// from those areas, and the Reports tab (staff productivity, services by investigator).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createCore } from '../core/core.mjs';
import { seedState } from '../core/seed.mjs';
import { AREA_ORDER, REQUEST_TYPES } from '../core/defs.mjs';
import * as WC from '../core/workcharges.mjs';
import * as LR from '../core/labreports.mjs';
import { bundleModules } from '../build-standalone.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const lims = path.resolve(here, '..', '..');
const priceList = JSON.parse(readFileSync(path.join(lims, 'src', 'SeedData', 'price-list-CY2027.json'), 'utf8'));
const ihcCatalog = JSON.parse(readFileSync(path.join(lims, 'src', 'SeedData', 'ihc-assays.json'), 'utf8'));
const TODAY = '2026-12-15';
const seeded = seedState({ priceList, ihcCatalog, today: TODAY });

function fresh(state = structuredClone(seeded), clock = { day: TODAY }) {
  state.settings.initials = 'FE';
  state.settings.role = 'LAB_MANAGER';   // staff productivity is for the lab manager (question 113)
  const core = createCore({ state, priceList, ihcCatalog, clock: { today: () => clock.day, now: () => `${clock.day}T10:00:00` } });
  const call = (method, p, body = null, query = {}) => { const r = core.handle(method, p, query, body); if (r.status !== 200) throw new Error(`${method} ${p}: ${r.json?.error}`); return r.file || r.json; };
  const fails = (method, p, body = null, query = {}) => { const r = core.handle(method, p, query, body); assert.notEqual(r.status, 200, `${method} ${p} should fail`); return r.json.error; };
  return { state, core, call, fails, clock };
}
const freeNas = (state) => state.nas.find((n) => !n.closed && !n.requestId);
const L = (section, code, units) => ({ section, code, units });
const make = (t, extra = {}) => t.call('POST', '/api/requests', { nasId: freeNas(t.state).id, type: 'TRM-HSTAIN', n: 3, species: 'MOUSE', study: { mode: 'none' },
  lines: [L('TRIM_EMBED', 'HP003003', 7), L('MICROTOMY', 'HP004001', 3), L('STAIN', 'HP005003', 3), L('STAIN', 'HP009002', 4)], ...extra });
const subjectsOf = (t, id) => t.state.subjects.filter((s) => s.requestId === id).sort((a, b) => a.phl.localeCompare(b.phl));
const work = (t, id) => t.state.charges.filter((c) => c.requestId === id && c.workSection);
const moveAll = (t, id, to, list = subjectsOf(t, id)) => t.call('POST', `/api/requests/${id}/move`, { to, subjectIds: list.map((s) => s.id) });

// ---------- the rules (core/workcharges.mjs) ----------
test('an MHL number finishes the area it leaves, and the skipped request areas unless it goes straight to Complete', () => {
  const areas = ['TRIMM', 'EMBED', 'MICRO', 'STAIN', 'PATHO'];
  assert.deepEqual(WC.areasFinished('TRIMM', 'EMBED', areas, AREA_ORDER), ['TRIMM']);
  assert.deepEqual(WC.areasFinished('TRIMM', 'STAIN', areas, AREA_ORDER), ['TRIMM', 'EMBED', 'MICRO']);
  assert.deepEqual(WC.areasFinished('TRIMM', 'QC-PA', areas, AREA_ORDER), ['TRIMM'], 'straight to Complete: the rest was not done');
  assert.deepEqual(WC.areasFinished('STAIN', 'MICRO', areas, AREA_ORDER), [], 'a move back finishes nothing');
  assert.deepEqual(WC.areasFinished(null, 'ENTRY', areas, AREA_ORDER), []);
  assert.deepEqual(WC.areasFinished('MICRO', 'IMAGE', ['MICRO', 'IMAGE'], AREA_ORDER), ['MICRO'], 'an area the request does not have is not skipped through');
  // Trim and Embed are one section, charged when the block leaves Embed (the lab, December 2026): leaving Trim charges nothing.
  assert.deepEqual(WC.sectionsFinished('ENTRY', 'STAIN', areas, AREA_ORDER), [
    { section: 'TRIM_EMBED', area: 'EMBED', skipped: true }, { section: 'MICROTOMY', area: 'MICRO', skipped: true }]);
  assert.deepEqual(WC.sectionsFinished('TRIMM', 'EMBED', areas, AREA_ORDER), []);
  assert.deepEqual(WC.sectionsFinished('EMBED', 'MICRO', areas, AREA_ORDER), [{ section: 'TRIM_EMBED', area: 'EMBED', skipped: false }]);
});

test('whole units are shared out so the shares add up to the estimate; decimals are divided evenly', () => {
  const shares = (total, n) => Array.from({ length: n }, (_, i) => WC.shareOf(total, n, i));
  assert.deepEqual(shares(25, 10), [3, 3, 3, 3, 3, 2, 2, 2, 2, 2]);
  assert.deepEqual(shares(36, 12), Array(12).fill(3));
  assert.deepEqual(shares(3, 5), [1, 1, 1, 0, 0]);
  assert.deepEqual(shares(2.5, 2), [1.25, 1.25]);
  assert.deepEqual(shares(3.5, 3), [1.17, 1.17, 1.16], 'hundredths shared so they add up');
  assert.deepEqual(shares(0.5, 3), [0.17, 0.17, 0.16]);
  assert.equal(WC.shareOf(10, 4, 4), 0, 'out of range');
  assert.equal(WC.shareOf(0, 4, 0), 0);
});

test('labor, reagents and custom stains are never shared out; with no estimate line the request type\'s usual work is used', () => {
  const item = (code) => priceList.items.find((i) => i.code === code);
  assert.ok(WC.isPerSampleCode(item('HP003003')) && WC.isPerSampleCode(item('HP006004')) && WC.isPerSampleCode(item('HP005016')));
  assert.ok(!WC.isPerSampleCode(item('HP009002')) && !WC.isPerSampleCode(item('HP009003')) && !WC.isPerSampleCode(item('HP005007')));
  const lines = [L('STAIN', 'HP005003', 6), L('STAIN', 'HP005003', 3), L('STAIN', 'HP009002', 8), L('MICROTOMY', 'HP004001', 9)];
  assert.deepEqual(WC.workLines({ section: 'STAIN', estimateLines: lines, count: 3, index: 0, items: priceList.items }),
    [{ code: 'HP005003', units: 3, total: 9, from: 'estimate' }], 'two lines of one code are added up; labor left out');
  const plan = REQUEST_TYPES['TRM-HSTAIN'].plan;
  assert.deepEqual(WC.workLines({ section: 'TRIM_EMBED', estimateLines: lines, plan, count: 3, index: 2, items: priceList.items }),
    [{ code: 'HP003003', units: 1, total: null, from: 'type' }]);
  assert.deepEqual(WC.workLines({ section: 'STAIN', estimateLines: [L('STAIN', 'HP009002', 8)], plan, count: 3, index: 0, items: priceList.items }), [],
    'the estimate has lines for the section, all labor: nothing, not the type\'s usual work');
  assert.deepEqual(WC.workLines({ section: 'STAIN', estimateLines: [L('STAIN', 'HP005007', 150)], plan, count: 3, index: 0, items: priceList.items }), [], 'custom stain only');
  assert.deepEqual(WC.workLines({ section: 'TRIM_EMBED', estimateLines: [L('TRIM_EMBED', 'HP003003', 3)], count: 5, index: 4, items: priceList.items }),
    [{ code: 'HP003003', units: 0, total: 3, from: 'estimate' }], 'a share of nothing is returned as 0');
});

// ---------- moving MHL numbers on ----------
test('moving on from Trim, Microtomy and Stain charges each MHL number its share, once, labor never', () => {
  const t = fresh();
  const { id } = make(t);
  const subs = subjectsOf(t, id);
  assert.equal(moveAll(t, id, 'TRIMM').work.charges, 0, 'accessioning is not charged work');
  assert.equal(moveAll(t, id, 'EMBED').work.charges, 0, 'leaving Trim charges nothing: the block is made in Embed');
  const res = moveAll(t, id, 'MICRO');
  assert.equal(res.work.charges, 3);
  assert.deepEqual(res.work.byCode, [{ code: 'HP003003', units: 7, amount: 108.29, mhl: 3 }]);
  assert.deepEqual(work(t, id).map((c) => [c.subjectId, c.units, c.status, c.sourceType, c.workArea, c.enteredBy]),
    subs.map((s, i) => [s.id, [3, 2, 2][i], 'PENDING', 'EVENT', 'EMBED', 'FE']));
  assert.match(work(t, id)[0].note, /^Moved on from Embed; 3 of the estimate's 7 for 3 MHL numbers$/);
  assert.equal(moveAll(t, id, 'STAIN').work.charges, 3);
  // A recut: back to Microtomy and on again is not charged twice.
  moveAll(t, id, 'MICRO', [subs[0]]);
  assert.equal(moveAll(t, id, 'STAIN', [subs[0]]).work.charges, 0);
  // Unless the first charge was voided.
  const cut = work(t, id).find((c) => c.subjectId === subs[1].id && c.workSection === 'MICROTOMY');
  t.call('POST', `/api/charges/${cut.id}/void`, { reason: 'Moved on by mistake' });
  moveAll(t, id, 'MICRO', [subs[1]]);
  assert.equal(moveAll(t, id, 'STAIN', [subs[1]]).work.charges, 1);
  assert.equal(moveAll(t, id, 'QC-PA').work.byCode[0].code, 'HP005003');
  const live = work(t, id).filter((c) => c.status !== 'VOID');
  assert.equal(live.length, 9);
  assert.ok(!t.state.charges.some((c) => c.requestId === id && c.code === 'HP009002'), 'labor is entered by hand');
  const audits = t.state.audit.filter((a) => a.entity === 'request' && a.entityId === id && a.action === 'WORK_CHARGED');
  assert.equal(audits.length, 4);
  assert.match(audits[0].detail, /HP003003 x 7 for 3 MHL numbers \(108\.29\)/);
  // Charged work is billed like any other charge: approved in QC, then released.
  assert.equal(t.call('POST', `/api/requests/${id}/approve-pending`, {}).approved, 9);
});

test('a charge voided on purpose stays void as the sample moves on; it is made again only after the sample comes back to that work', () => {
  const t = fresh();
  const { id } = make(t);
  const [a] = subjectsOf(t, id);
  for (const to of ['TRIMM', 'EMBED', 'MICRO']) moveAll(t, id, to, [a]);
  const block = work(t, id).find((c) => c.workSection === 'TRIM_EMBED');
  t.call('POST', `/api/charges/${block.id}/void`, { reason: 'Investigator\'s own blocks: no charge' });
  assert.deepEqual(moveAll(t, id, 'STAIN', [a]).work.byCode.map((c) => c.code), ['HP004001'], 'microtomy only: the voided block stays void');
  assert.equal(work(t, id).filter((c) => c.workSection === 'TRIM_EMBED' && c.status !== 'VOID').length, 0);
  // Back to Embed for the work again (a re-embed), and on: charged again.
  moveAll(t, id, 'EMBED', [a]);
  assert.deepEqual(moveAll(t, id, 'MICRO', [a]).work.byCode.map((c) => c.code), ['HP003003']);
});

test('a charge typed by hand after the samples moving on have charged that code says so', () => {
  const t = fresh();
  const { id } = make(t);
  moveAll(t, id, 'TRIMM'); moveAll(t, id, 'EMBED'); moveAll(t, id, 'MICRO');
  const res = t.call('POST', `/api/requests/${id}/charges`, { section: 'TRIM_EMBED', code: 'HP003003', units: 7 });
  assert.match(res.warning, /HP003003 was already charged on \d{6} as its MHL numbers moved on \(3 lines, 7 units\)\. Check this is not the same work charged twice/);
  assert.equal(t.call('POST', `/api/requests/${id}/charges`, { section: 'TRIM_EMBED', code: 'HP003004', units: 1 }).warning, '', 'another code (re-embedding): no warning');
});

test('a slide image import moving an MHL number on to Scan charges the area it leaves, not the areas it skipped', () => {
  const t = fresh();
  const { id } = make(t, { type: 'TRM-MOLEC', n: 2, lines: [L('TRIM_EMBED', 'HP003003', 2), L('MICROTOMY', 'HP004001', 2), L('STAIN', 'HP005003', 2), L('IMAGE', 'HP001006', 2)] });
  const [a, b] = subjectsOf(t, id);
  for (const to of ['TRIMM', 'EMBED', 'MICRO', 'STAIN']) moveAll(t, id, to, [a]);   // by hand: trim/embed and microtomy charged
  const file = (phl) => ({ fileName: `${phl}-S01.svs`, path: `S:\\Scans\\${phl}-S01.svs`, format: 'SVS', model: 'GT450', modelStated: true, sizeBytes: 2_400_000_000, scannedOn: TODAY, scannedAt: '10:00',
    mag: 40, mpp: 0.263, width: 98304, height: 61440, serial: 'SS45001', barcode: `${phl}-S01`, internalName: `${phl}-S01`, hasLabel: true, hasMacro: true });
  const imp = t.call('POST', '/api/wsi/import', { source: 'folder', label: 'GT 450 test', files: [file(a.phl), file(b.phl)] });
  // b is still Accessioned, before Stain: the image does not move it (question 111), and says so.
  assert.equal(a.area, 'IMAGE'); assert.equal(b.area, 'ENTRY');
  assert.match(imp.notMoved[0], new RegExp(`${b.phl} is in Accessioned, before Stain, so the image did not move it to Scan`));
  const stain = work(t, id).find((c) => c.subjectId === a.id && c.workSection === 'STAIN');
  assert.deepEqual([stain.code, stain.workVia], ['HP005003', 'image'], 'its slides were stained');
  assert.equal(work(t, id).filter((c) => c.subjectId === b.id).length, 0, 'b jumped from Accessioned: nothing charged by the image');
  assert.equal(t.state.events.filter((e) => e.subjectId === a.id).at(-1).via, 'image');
  // Removing or reassigning an image changes no charges (the stain charge is for work done on a, whose slides exist).
  const img = t.state.wsi.images.find((x) => x.subjectId === a.id);
  t.call('POST', `/api/wsi/images/${img.id}/remove`, { reason: 'Duplicate scan' });
  assert.equal(stain.status, 'PENDING');
  // The image's move is nobody's Stain work, and its charge is not the importer's work charged.
  const rep = t.call('GET', '/api/reports/productivity', null, { from: TODAY, to: TODAY });
  const fe = rep.people.find((p) => p.who === 'FE');
  assert.ok(!fe.activities.STAIN);
  assert.deepEqual([fe.activities.TRIMM.count, fe.activities.TRIMM.units, fe.activities.EMBED.count, fe.activities.EMBED.units, fe.activities.MICRO.count, fe.activities.MICRO.units], [1, 1, 1, 1, 1, 1], 'a moved on by hand from Trim, Embed and Microtomy');
  const byHand = work(t, id).filter((c) => !c.workVia && c.status !== 'VOID');
  assert.equal(fe.value, Math.round(byHand.reduce((x, c) => x + c.amount, 0) * 100) / 100);
});

test('a pathology sign-out from an earlier area charges the cutting and staining of the slides read', () => {
  const t = fresh();
  const { id } = make(t, { type: 'TRM-PATH', n: 1, lines: [L('TRIM_EMBED', 'HP003003', 1), L('MICROTOMY', 'HP004001', 1), L('STAIN', 'HP005003', 1), L('PATH', 'PA001002', 1)] });
  const [a] = subjectsOf(t, id);
  moveAll(t, id, 'MICRO');   // trim/embed charged (skipped areas)
  const base = t.call('GET', `/api/pathology/${a.id}`).case;
  const tissues = [{ id: 's1', organ: 'Liver', block: '1', result: 'NSL', diagnoses: [], comment: '', recut: false, recutNote: '' }];
  const body = { ...base, tissues, grossNoCorrelate: {}, causeOfDeath: { kind: 'NA', dxId: null, comment: '' } };
  t.call('PUT', `/api/pathology/${a.id}`, body);
  t.call('POST', `/api/pathology/${a.id}/signout`, body);
  assert.equal(a.area, 'QC-PA');
  assert.deepEqual(t.state.charges.filter((c) => c.requestId === id && c.status !== 'VOID').map((c) => c.code).sort(), ['HP003003', 'HP004001', 'HP005003', 'PA001002']);
  const ev = t.state.events.filter((e) => e.subjectId === a.id).at(-1);
  assert.equal(ev.via, 'signout');
  const rep = t.call('GET', '/api/reports/productivity', null, { from: TODAY, to: TODAY });
  const fe = rep.people.find((p) => p.who === 'FE');
  assert.ok(!fe.activities.MICRO, 'the pathologist is not credited with microtomy');
  assert.equal(fe.activities.pathology.count, 1);
  const pathAndTrim = t.state.charges.filter((c) => c.requestId === id && ['PA001002', 'HP003003'].includes(c.code));
  assert.equal(fe.value, Math.round(pathAndTrim.reduce((x, c) => x + c.amount, 0) * 100) / 100, 'the sign-out\'s histology charges are not the pathologist\'s work');
});

test('jumping ahead charges the skipped areas; going straight to Complete charges only the area left', () => {
  const t = fresh();
  const { id } = make(t);
  const [a, b] = subjectsOf(t, id);
  const res = moveAll(t, id, 'STAIN', [a]);
  assert.deepEqual(res.work.byCode.map((c) => c.code), ['HP003003', 'HP004001']);
  assert.match(work(t, id).find((c) => c.code === 'HP004001').note, /^Microtomy \(passed on the way to Stain\)/);
  moveAll(t, id, 'TRIMM', [b]); moveAll(t, id, 'EMBED', [b]);
  assert.deepEqual(moveAll(t, id, 'QC-PA', [b]).work.byCode.map((c) => c.code), ['HP003003'], 'the investigator stopped the work after embedding');
});

test('a code the request already has a whole-request charge for, entered by hand, is not charged again', () => {
  const t = fresh();
  const { id } = make(t);
  t.call('POST', `/api/requests/${id}/charges`, { section: 'MICROTOMY', code: 'HP004001', units: 3 });
  t.call('POST', `/api/requests/${id}/charges`, { section: 'STAIN', code: 'HP005017', units: 2 });   // another code: no effect
  moveAll(t, id, 'TRIMM');
  const res = moveAll(t, id, 'STAIN');
  assert.deepEqual(res.work.byCode.map((c) => c.code), ['HP003003']);
  assert.equal(res.work.skipped.length, 1);
  assert.match(res.work.skipped[0], /HP004001 was not charged automatically: the request already has HP004001 charged by hand for all its MHL numbers/);
  assert.equal(moveAll(t, id, 'QC-PA').work.byCode[0].code, 'HP005003');
});

test('a share of nothing is charged nothing, without a warning; a section estimated only as labor says so', () => {
  const t = fresh();
  const { id } = make(t, { n: 5, lines: [L('TRIM_EMBED', 'HP003003', 3), L('STAIN', 'HP009002', 4)] });
  moveAll(t, id, 'TRIMM'); moveAll(t, id, 'EMBED');
  const res = moveAll(t, id, 'MICRO');
  assert.deepEqual(res.work.byCode, [{ code: 'HP003003', units: 3, amount: 46.41, mhl: 3 }]);
  assert.deepEqual(res.work.skipped, []);
  moveAll(t, id, 'STAIN');   // microtomy: no line in the estimate, so the type's usual HP004001 x 1
  const out = moveAll(t, id, 'QC-PA');
  assert.equal(out.work.charges, 0);
  assert.equal(out.work.skipped.length, 1);
  assert.match(out.work.skipped[0], /Nothing was charged automatically for Staining \/ molecular: the estimate's lines for it are labor, reagents or custom stains/);
});

test('with no estimate line for the section, the request type\'s usual work is charged, and the note says so', () => {
  const t = fresh();
  const { id } = make(t, { lines: [L('STAIN', 'HP005003', 3)] });
  moveAll(t, id, 'TRIMM');
  moveAll(t, id, 'EMBED');
  moveAll(t, id, 'MICRO');
  assert.deepEqual(work(t, id).filter((c) => c.workSection === 'TRIM_EMBED').map((c) => [c.code, c.units]), [['HP003003', 1], ['HP003003', 1], ['HP003003', 1]]);
  assert.match(work(t, id)[0].note, /usual work/);
});

test('only open, chargeable requests are charged; necropsy approval is not histology work', () => {
  const t = fresh();
  const { id } = make(t);
  const r = t.state.requests.find((x) => x.id === id);
  r.chargeType = 'N';
  moveAll(t, id, 'TRIMM');
  assert.equal(moveAll(t, id, 'EMBED').work.charges, 0);
  r.chargeType = 'C'; r.status = 'Complete';
  assert.equal(moveAll(t, id, 'MICRO').work.charges, 0);
  // Approving a necropsy moves the animal on from Necropsy to Trim: necropsy charges, no histology charges.
  const bre = t.state.requests.find((x) => x.number === '270102');
  const animal = subjectsOf(t, bre.id)[0];
  const n = t.call('GET', `/api/necropsy/${animal.id}`).necropsy;
  const before = work(t, bre.id).length;
  t.call('POST', `/api/necropsy/${animal.id}/approve`, { ...n, bodyWeight: 26.4, matchesCageCard: true, organs: n.organs.map((o) => ({ ...o, weight: o.weigh ? 0.2 : o.weight })) });
  assert.equal(animal.area, 'TRIMM');
  assert.equal(work(t, bre.id).length, before);
  assert.ok(t.state.charges.some((c) => c.requestId === bre.id && c.code === 'HP002001'));
});

test('a follow-on\'s lines are charged to the follow-on, from its own estimate', () => {
  const t = fresh();
  const fo = t.state.requests.find((x) => x.number === '270097A');
  const lines = subjectsOf(t, fo.id);
  assert.equal(lines.length, 6);
  moveAll(t, fo.id, 'MICRO');
  const res = moveAll(t, fo.id, 'STAIN');
  const est = fo.estimateLines.filter((l) => l.section === 'MICROTOMY').reduce((n, l) => n + l.units, 0);
  assert.equal(res.work.byCode.reduce((n, c) => n + c.units, 0), est);
  assert.ok(work(t, fo.id).every((c) => lines.some((s) => s.id === c.subjectId)));
});

test('a move that fails after charging leaves no charges or audit (the whole call is rolled back)', () => {
  const state = structuredClone(seeded); state.settings.initials = 'FE';
  let refuse = false;
  const core = createCore({ state, priceList, ihcCatalog, clock: { today: () => TODAY, now: () => `${TODAY}T10:00:00` }, save: () => { if (refuse) throw new Error('disk full'); } });
  const t = { state, call: (m, p, b = null) => { const r = core.handle(m, p, {}, b); if (r.status !== 200) throw new Error(r.json.error); return r.json; } };
  const { id } = make(t);
  moveAll(t, id, 'TRIMM');
  const charges = state.charges.length; const audits = state.audit.length;
  refuse = true;
  const r = core.handle('POST', `/api/requests/${id}/move`, {}, { to: 'EMBED', subjectIds: subjectsOf(t, id).map((s) => s.id) });
  assert.equal(r.status, 500);
  assert.equal(state.charges.length, charges);
  assert.equal(state.audit.length, audits);
  assert.ok(subjectsOf(t, id).every((s) => s.area === 'TRIMM'));
});

test('the seed\'s histology charges come from samples moving on, not from lines typed for the whole request', () => {
  const nak = seeded.requests.find((r) => r.number === '270096');
  const cs = seeded.charges.filter((c) => c.requestId === nak.id && c.status !== 'VOID');
  assert.equal(cs.length, 60);
  assert.ok(cs.every((c) => c.workSection && c.subjectId && c.status === 'RELEASED'));
  const total = (code) => cs.filter((c) => c.code === code).reduce((n, c) => n + c.units, 0);
  assert.deepEqual(['HP003003', 'HP004001', 'HP005003'].map(total), [20, 20, 20], 'the estimate, exactly');
});

// ---------- Reports: periods ----------
test('report periods: presets by month, contract year (31 August) and fiscal year (1 October), or two dates', () => {
  assert.deepEqual(LR.contractYearBounds(2027), { from: '2026-08-31', to: '2027-08-30' });
  assert.deepEqual(LR.contractYearBounds(2024), { from: '2023-08-31', to: '2024-09-27' }, 'PHL.exe\'s own dates');
  assert.deepEqual(LR.contractYearBounds(2025), { from: '2024-09-28', to: '2025-08-30' });
  assert.equal(LR.fiscalYear('2026-09-30'), 2026); assert.equal(LR.fiscalYear('2026-10-01'), 2027);
  const p = Object.fromEntries(LR.periodPresets(TODAY).map((x) => [x.key, [x.from, x.to]]));
  assert.deepEqual(p, { month: ['2026-12-01', TODAY], lastmonth: ['2026-11-01', '2026-11-30'], last90: ['2026-09-17', TODAY], cy: ['2026-08-31', TODAY],
    lastcy: ['2025-08-31', '2026-08-30'], fy: ['2026-10-01', TODAY], lastfy: ['2025-10-01', '2026-09-30'] });
  assert.equal(LR.periodPresets('2026-03-10')[1].from, '2026-02-01');
  assert.equal(LR.periodPresets('2026-03-10')[1].to, '2026-02-28');
  assert.equal(LR.readPeriod({}, TODAY).key, 'cy');
  assert.deepEqual([LR.readPeriod({ from: '2026-11-01', to: '2026-11-15' }, TODAY)].map((x) => [x.key, x.from, x.to])[0], ['custom', '2026-11-01', '2026-11-15']);
  assert.match(LR.readPeriod({ from: '2026-11-15', to: '2026-11-01' }, TODAY).problem, /ends before it starts/);
  assert.match(LR.readPeriod({ from: '2026-02-30', to: '2026-03-01' }, TODAY).problem, /two dates/);
  const t = fresh();
  assert.match(t.fails('GET', '/api/reports/productivity', null, { from: '2026-12-10', to: '2026-12-01' }), /ends before it starts/);
});

// ---------- Reports: staff productivity ----------
test('productivity: counts per person and activity, units, weeks, system names left out', () => {
  const period = { from: '2026-12-01', to: '2026-12-31' };
  const facts = [
    { who: 'jm', key: 'MICRO', date: '2026-12-02', units: 3, unit: 'slide' }, { who: 'JM', key: 'MICRO', date: '2026-12-09', units: 2, unit: 'slide' },
    { who: 'JM', key: 'MICRO', date: '2026-12-09' }, { who: 'KT', key: 'necropsy', date: '2026-12-03' }, { who: 'KT', key: 'necropsy', date: '2026-11-30' },
    { who: 'UPGRADE', key: 'qc', date: '2026-12-03' }, { who: 'JM', key: 'nonsense', date: '2026-12-03' },
    { who: '', key: 'ihc', date: '2026-12-04' }, { who: 'ME', key: 'ihc', date: '2026-12-05' },
  ];
  const r = LR.productivity(facts, [{ who: 'JM', date: '2026-12-02', amount: 40.65 }, { who: 'JM', date: '2026-11-02', amount: 99 }], period);
  assert.deepEqual(r.people.map((p) => p.who), ['JM', 'KT', LR.NOT_RECORDED], 'no initials (or the pilot\'s ME) is one row, last');
  assert.equal(r.people[2].activities.ihc.count, 2);
  assert.deepEqual(r.people[0].activities.MICRO, { count: 3, units: 5, unitLabel: 'slides' });
  assert.deepEqual(r.people[0].weeks, [{ week: '2026-11-30', counts: { MICRO: 1 } }, { week: '2026-12-07', counts: { MICRO: 2 } }]);
  assert.equal(r.people[0].value, 40.65);
  assert.deepEqual(r.people[1].activities.necropsy, { count: 1, units: 0, unitLabel: '' }, 'the November necropsy is outside the period');
  assert.deepEqual(r.used, ['necropsy', 'MICRO', 'ihc']);
  assert.deepEqual(r.totals.MICRO, { count: 3, units: 5 });
  assert.equal(LR.weekOf('2026-12-15'), '2026-12-14'); assert.equal(LR.weekOf('2026-12-13'), '2026-12-07');
  assert.deepEqual(['MHL number', 'pair of slides', 'each', 'slides'].map(LR.unitPlural), ['MHL numbers', 'pairs of slides', 'units', 'slides']);
});

test('productivity on the seed: who moved samples on (with their blocks and slides), necropsies, sign-outs, releases and QC', () => {
  const t = fresh();
  const rep = t.call('GET', '/api/reports/productivity', null, { preset: 'cy' });
  const of = (who) => rep.people.find((p) => p.who === who);
  // Nakamura's 20, and Okafor's 12 with the 9 blocks each that their necropsies made (blocks charged as made, not as estimated)
  assert.deepEqual(of('KT').activities.TRIMM, { count: 32, units: 128, unitLabel: 'blocks' });
  assert.deepEqual(of('JM').activities.EMBED, { count: 32, units: 128, unitLabel: 'blocks' }, 'the same blocks, embedded');
  assert.deepEqual(of('KT').activities.necropsy, { count: 12, units: 0, unitLabel: '' });
  assert.deepEqual(of('JM').activities.MICRO, { count: 39, units: 139, unitLabel: 'slides' }, 'a first section from each block made');
  assert.equal(of('KM').activities.pathology.count, 6);
  assert.equal(of('KM').activities.pathology.units, 18);
  assert.ok(of('BA').activities.qc.count > 0 && of('BA').activities.estimates.count === 4);
  assert.ok(!rep.people.some((p) => LR.SYSTEM_NAMES.has(p.who)));
  // Work charged: every charge the work made (not void), by who made it.
  const made = t.state.charges.filter((c) => c.sourceType === 'EVENT' && !c.workVia && c.status !== 'VOID' && c.date >= rep.period.from && c.date <= rep.period.to);
  assert.equal(rep.value, Math.round(made.reduce((a, c) => a + c.amount, 0) * 100) / 100);
  // A short period counts less.
  const week = t.call('GET', '/api/reports/productivity', null, { from: '2026-12-14', to: TODAY });
  assert.ok(week.people.length > 0);
  assert.ok(week.people.every((p) => p.weeks.length === 1 && p.weeks[0].week === '2026-12-14'));
  const csv = t.call('GET', '/api/reports/productivity.csv', null, { preset: 'cy' });
  assert.equal(csv.name, `staff-productivity-2026-08-31-to-${TODAY}.csv`);
  const lines = csv.content.trim().split('\r\n');
  assert.match(lines[1], /^Initials,Requests accessioned,Requests accessioned \(MHL numbers\),Necropsies,Trim,Trim \(blocks\)/);
  assert.match(lines.at(-1), /^All staff,/);
  assert.ok(lines.some((l) => /^KT,/.test(l)));
});

// ---------- Reports: services by investigator ----------
test('services by investigator: charges in the period by investigator and code, billed and not billed, totals that add up', () => {
  const t = fresh();
  const rep = t.call('GET', '/api/reports/investigators', null, { preset: 'cy' });
  const live = t.state.charges.filter((c) => c.status !== 'VOID' && c.date >= rep.period.from && c.date <= rep.period.to);
  const sum = (xs) => Math.round(xs.reduce((a, c) => a + c.amount, 0) * 100) / 100;
  assert.equal(rep.totals.total, sum(live));
  assert.equal(rep.totals.released, sum(live.filter((c) => c.status === 'RELEASED')));
  assert.equal(rep.totals.unbilled, Math.round((rep.totals.total - rep.totals.released) * 100) / 100);
  const oka = rep.investigators.find((g) => g.name === 'Okafor, Adaeze');
  assert.deepEqual(oka.requests.map((r) => r.number), ['270097', '270097A'], 'a follow-on counts for the same investigator');
  assert.equal(oka.services.find((s) => s.code === 'HP003003').units, 108, 'the 9 blocks each of the 12 necropsies made');
  assert.equal(Math.round(Object.values(oka.sections).reduce((a, v) => a + v, 0) * 100) / 100, oka.total);
  assert.equal(rep.investigators[0].name, 'Okafor, Adaeze', 'largest first');
  // Requests received in the period are listed before they have charges.
  const varga = rep.investigators.find((g) => g.name.startsWith('Varga'));
  assert.equal(varga.total, 0); assert.equal(varga.received, 1);
  // The two status filters split the whole.
  const billed = t.call('GET', '/api/reports/investigators', null, { preset: 'cy', status: 'released' });
  const unbilled = t.call('GET', '/api/reports/investigators', null, { preset: 'cy', status: 'unbilled' });
  assert.equal(billed.totals.total, rep.totals.released);
  assert.equal(unbilled.totals.total, rep.totals.unbilled);
  assert.equal(t.call('GET', '/api/reports/investigators', null, { preset: 'cy', status: 'bogus' }).status, 'all');
  const csv = t.call('GET', '/api/reports/investigators.csv', null, { preset: 'cy' });
  const rows = csv.content.trim().split('\r\n');
  assert.equal(rows[1], 'Investigator,Institute,Requests,Section,Code,Description,Unit,Units,Amount ($)');
  assert.ok(rows.some((l) => l.startsWith('"Okafor, Adaeze","NCI/CCR, Laboratory of Cancer Biology",270097 270097A,Trim / embed,HP003003,')));
  assert.match(rows.at(-1), /^All investigators,,,Total,,,,,\d+\.\d\d$/);
});

test('one investigator however the name was typed; a request outside the period is left out', () => {
  const pi = (last, first, inst = '') => ({ last, first, inst });
  const requests = [
    { id: 1, number: '270001', received: '2026-12-01', pi: pi('Okafor', 'Adaeze', 'NCI/CCR'), mhl: 2 },
    { id: 2, number: '270002', received: '2026-12-02', pi: pi(' okafor ', 'ADAEZE'), mhl: 3 },
    { id: 3, number: '260900', received: '2026-01-01', pi: pi('Old', 'Request'), mhl: 1 },
  ];
  const charges = [
    { requestId: 1, section: 'STAIN', code: 'HP005003', units: 2, amount: 6.3, status: 'RELEASED', date: '2026-12-03' },
    { requestId: 2, section: 'STAIN', code: 'HP005003', units: 1, amount: 3.15, status: 'PENDING', date: '2026-12-04' },
    { requestId: 2, section: 'STAIN', code: 'HP005003', units: 9, amount: 28.35, status: 'VOID', date: '2026-12-04' },
    { requestId: 3, section: 'PATH', code: 'PA001002', units: 1, amount: 23.84, status: 'RELEASED', date: '2026-11-01' },
  ];
  const r = LR.investigatorServices({ charges, requests, items: priceList.items, sections: priceList.sections, period: { from: '2026-12-01', to: '2026-12-31' } });
  assert.equal(r.investigators.length, 1);
  const g = r.investigators[0];
  assert.deepEqual([g.name, g.inst, g.mhl, g.total, g.released, g.unbilled, g.received], ['Okafor, Adaeze', 'NCI/CCR', 5, 9.45, 6.3, 3.15, 2]);
  assert.deepEqual(g.services, [{ section: 'STAIN', code: 'HP005003', description: 'H&E from slide', unit: 'slide', units: 3, amount: 9.45, lines: 2 }]);
  assert.deepEqual(r.sections, ['STAIN']);
});

test('the standalone bundle has the new modules and the Reports view', () => {
  const src = bundleModules();
  assert.ok(src.includes("__define('workcharges'") && src.includes("__define('labreports'") && src.includes("__define('labreportviews'"));
});
