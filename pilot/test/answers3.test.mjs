// Tests for the lab's third batch of answers to the open questions (15 December 2026): a signed-out report's group or
// sex changes only in an amendment (65), bloodwork and cytology waiting on the Bloodwork page (87), a slide image does
// not move an MHL number from before Stain (111), investigators' recuts charged (112), who did the work and a report for
// the lab manager (113), and no-charge requests left out of services by investigator (114). Question 93 (the NAS
// Supervisor as the investigator) is tested in test/v15.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createCore } from '../core/core.mjs';
import { seedState } from '../core/seed.mjs';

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
  const req = (number) => state.requests.find((r) => r.number === number);
  const linesOf = (r) => state.subjects.filter((s) => s.requestId === r.id).sort((a, b) => a.phl.localeCompare(b.phl));
  const subj = (id) => state.subjects.find((s) => s.id === id);
  return { state, call, fails, req, linesOf, subj };
}
const L = (section, code, units) => ({ section, code, units });
const make = (t, extra = {}) => t.call('POST', '/api/requests', { nasId: t.state.nas.find((n) => !n.closed && !n.requestId).id, type: 'TRM-HSTAIN', n: 2, species: 'MOUSE', study: { mode: 'none' },
  lines: [L('TRIM_EMBED', 'HP003003', 2), L('MICROTOMY', 'HP004001', 2), L('STAIN', 'HP005003', 2)], ...extra });

// ---------- 65 ----------
test('a signed-out report\'s recorded group or sex changes only in an amendment; one it did not state can be filled in', () => {
  const t = fresh();
  const r = t.req('270100');
  const [a, b] = t.linesOf(r);
  assert.equal(t.state.pathology[a.id].status, 'SIGNED');
  // Haddad's animals have no groups yet: putting them in groups fills in what the reports did not state.
  t.call('PUT', `/api/requests/${r.id}/groups`, { groups: [{ code: 'G1' }, { code: 'G2' }], animals: [{ id: a.id, groupCode: 'G1' }, { id: b.id, groupCode: 'G1' }] });
  assert.equal(t.subj(a.id).groupCode, 'G1');
  // Changing a group now recorded is refused on the groups page and the case page, even for a pathologist.
  t.call('PUT', '/api/settings', { role: 'PATHOLOGIST' });
  assert.match(t.fails('PUT', `/api/requests/${r.id}/groups`, { groups: [{ code: 'G1' }, { code: 'G2' }], animals: [{ id: a.id, groupCode: 'G2' }] }), /signed out, so a recorded group or sex can change only in an amendment/);
  assert.match(t.fails('PATCH', `/api/subjects/${a.id}`, { groupCode: 'G2' }), /Amend report/);
  t.call('PATCH', `/api/subjects/${a.id}`, { groupCode: 'g1' });   // the same group in another case is no change
  // After amending (the report reopened), it can change.
  t.state.pathology[a.id].status = 'DRAFT';
  t.call('PATCH', `/api/subjects/${a.id}`, { groupCode: 'G2' });
  assert.equal(t.subj(a.id).groupCode, 'G2');
});

// ---------- 87 ----------
test('bloodwork and cytology the protocol says were collected wait on the Bloodwork page until a result arrives, or staff say one is not coming', () => {
  const t = fresh();
  const r = t.req('270102');   // Brennan: the lung perfusion protocol ticks CBC, chemistry and a tail snip
  const waiting = t.call('GET', '/api/bloodwork').waiting.filter((w) => w.requestId === r.id);
  assert.ok(waiting.length >= 1);
  const w = waiting[0];
  assert.deepEqual(w.waitingFor.map((x) => x.key).sort(), ['cbc', 'chemistry'], 'the tail snip is only a reminder');
  assert.match(t.fails('POST', '/api/bloodwork/not-expected', { subjectId: w.subjectId, key: 'cbc' }), /Say why/);
  assert.match(t.fails('POST', '/api/bloodwork/not-expected', { subjectId: w.subjectId, key: 'tailSnip', reason: 'x' }), /Choose CBC/);
  t.call('POST', '/api/bloodwork/not-expected', { subjectId: w.subjectId, key: 'cbc', reason: 'Clotted' });
  const after = t.call('GET', '/api/bloodwork').waiting.find((x) => x.subjectId === w.subjectId);
  assert.deepEqual(after.waitingFor.map((x) => x.key), ['chemistry']);
  // A chemistry result for the animal takes it off the list.
  t.state.bloodwork.results.push({ id: 999001, subjectId: w.subjectId, kind: 'CHEMISTRY', status: 'TO_REVIEW', analytes: [] });
  assert.ok(!t.call('GET', '/api/bloodwork').waiting.some((x) => x.subjectId === w.subjectId));
  assert.match(t.state.audit.filter((a) => a.action === 'BLOODWORK_NOT_EXPECTED').pop().detail, /CBC not expected\. Clotted/);
});

// ---------- 111 ----------
test('assigning an image to an MHL number before Stain leaves it where it is, with a warning', () => {
  const t = fresh();
  const { id } = make(t, { type: 'TRM-MOLEC', lines: [L('TRIM_EMBED', 'HP003003', 2), L('MICROTOMY', 'HP004001', 2), L('STAIN', 'HP005003', 2), L('IMAGE', 'HP001006', 2)] });
  const [a] = t.linesOf({ id });
  const file = { fileName: 'stray.svs', path: 'S:\\Scans\\stray.svs', format: 'SVS', model: 'GT450', modelStated: true, sizeBytes: 1, scannedOn: TODAY, scannedAt: '10:00', mag: 40, serial: 'SS45001', barcode: '', internalName: 'stray', hasLabel: false, hasMacro: false };
  t.call('POST', '/api/wsi/import', { source: 'folder', label: 'GT 450 test', files: [file] });
  const img = t.state.wsi.images.find((x) => x.fileName === 'stray.svs');
  const res = t.call('POST', `/api/wsi/images/${img.id}/assign`, { phl: a.phl });
  assert.match(res.warning, /before Stain, so the image did not move it to Scan/);
  assert.equal(t.subj(a.id).area, 'ENTRY');
});

// ---------- 112 ----------
test('an investigator\'s recut is charged as extra slides (HP004002) when it leaves Microtomy again; the lab\'s own recut is not', () => {
  const t = fresh();
  const { id } = make(t);
  const [a, b] = t.linesOf({ id });
  const move = (to, ids, extra = {}) => t.call('POST', `/api/requests/${id}/move`, { to, subjectIds: ids, ...extra });
  for (const to of ['TRIMM', 'EMBED', 'MICRO', 'STAIN', 'QC-PA']) move(to, [a.id, b.id]);
  assert.match(t.fails('POST', `/api/requests/${id}/move`, { to: 'STAIN', subjectIds: [a.id], recut: { slides: 2 } }), /back to Microtomy/);
  assert.match(t.fails('POST', `/api/requests/${id}/move`, { to: 'MICRO', subjectIds: [a.id], recut: { slides: 0 } }), /how many extra slides/);
  move('MICRO', [a.id], { recut: { slides: 3 } });   // the investigator asked for three more levels
  move('MICRO', [b.id]);                             // a recut for the lab's own reasons
  move('STAIN', [a.id, b.id]);
  const recut = t.state.charges.filter((c) => c.requestId === id && c.recut);
  assert.deepEqual(recut.map((c) => [c.subjectId, c.code, c.units]), [[a.id, 'HP004002', 3]]);
  assert.match(recut[0].note, /Investigator's recut: 3 extra slides/);
  // Moving on again does not charge it twice.
  move('MICRO', [a.id]); move('STAIN', [a.id]);
  assert.equal(t.state.charges.filter((c) => c.requestId === id && c.recut).length, 1);
});

// ---------- 113 ----------
test('a move says who did the work, and staff productivity is shown only to the lab manager, pathologist and administrator', () => {
  const t = fresh();
  const { id } = make(t);
  const [a] = t.linesOf({ id });
  assert.match(t.fails('POST', `/api/requests/${id}/move`, { to: 'TRIMM', subjectIds: [a.id], doneBy: 'x' }), /initials/);
  t.call('POST', `/api/requests/${id}/move`, { to: 'TRIMM', subjectIds: [a.id] });
  t.call('POST', `/api/requests/${id}/move`, { to: 'EMBED', subjectIds: [a.id], doneBy: 'jm' });
  t.call('POST', `/api/requests/${id}/move`, { to: 'MICRO', subjectIds: [a.id], doneBy: 'kt' });
  const ev = t.state.events.filter((e) => e.subjectId === a.id).at(-1);
  assert.deepEqual([ev.by, ev.recordedBy], ['KT', 'FE']);
  const charge = t.state.charges.find((c) => c.requestId === id && c.workSection === 'TRIM_EMBED');
  assert.equal(charge.doneBy, 'KT');
  assert.match(t.fails('GET', '/api/reports/productivity', null, { from: TODAY, to: TODAY }), /only to the lab manager/);
  for (const role of ['PATHOLOGIST', 'ADMIN']) {
    t.call('PUT', '/api/settings', { role });
    t.call('GET', '/api/reports/productivity', null, { from: TODAY, to: TODAY });
  }
  t.call('PUT', '/api/settings', { role: 'LAB_MANAGER' });
  const rep = t.call('GET', '/api/reports/productivity', null, { from: TODAY, to: TODAY });
  const kt = rep.people.find((p) => p.who === 'KT');
  assert.equal(kt.activities.EMBED.count, 1, 'KT embedded it, though FE recorded the move');
  assert.ok(kt.value > 0);
  assert.equal(rep.people.find((p) => p.who === 'JM').activities.TRIMM.count, 1);
});

// ---------- 114 ----------
test('services by investigator leaves out work on no-charge requests', () => {
  const t = fresh();
  const { id, number } = make(t);
  const r = t.state.requests.find((x) => x.id === id);
  t.call('POST', `/api/requests/${id}/charges`, { section: 'TRIM_EMBED', code: 'HP003003', units: 1, date: TODAY });
  const has = () => t.call('GET', '/api/reports/investigators', null, { from: TODAY, to: TODAY }).investigators.some((g) => g.requests.some((x) => x.number === number));
  assert.equal(has(), true);
  r.chargeType = 'N';
  assert.equal(has(), false);
});

// ---------- from the review of batch 3 ----------
test('a recut is refused where it could not be charged, does not re-charge voided cutting, and is credited to whoever cut it', () => {
  const t = fresh();
  t.state.settings.role = 'LAB_MANAGER';
  const { id } = make(t);
  const [a, b] = t.linesOf({ id });
  const move = (to, ids, extra = {}) => t.call('POST', `/api/requests/${id}/move`, { to, subjectIds: ids, ...extra });
  for (const to of ['TRIMM', 'EMBED', 'MICRO', 'STAIN', 'QC-PA']) move(to, [a.id, b.id]);
  // The first cut of a was voided; the recut charges only its extra slides.
  const cut = t.state.charges.find((c) => c.requestId === id && c.subjectId === a.id && c.code === 'HP004001');
  t.call('POST', `/api/charges/${cut.id}/void`, { reason: 'Investigator\'s own sections' });
  move('MICRO', [a.id], { recut: { slides: 2 } });
  move('STAIN', [a.id], { doneBy: 'AB' });
  const live = t.state.charges.filter((c) => c.requestId === id && c.subjectId === a.id && c.workSection === 'MICROTOMY' && c.status !== 'VOID');
  assert.deepEqual(live.map((c) => [c.code, c.units, !!c.recut]), [['HP004002', 2, true]]);
  const rep = t.call('GET', '/api/reports/productivity', null, { from: TODAY, to: TODAY });
  assert.equal(rep.people.find((p) => p.who === 'AB').activities.MICRO.units, 2, 'the recut\'s slides are AB\'s');
  assert.match(t.fails('POST', `/api/requests/${id}/move`, { to: 'MICRO', subjectIds: [b.id], doneBy: 'A1' }), /their initials/);
  // Not on a completed request.
  move('QC-PA', [a.id]);
  t.call('POST', `/api/requests/${id}/complete`, {});
  assert.match(t.fails('POST', `/api/requests/${id}/move`, { to: 'MICRO', subjectIds: [a.id], recut: { slides: 1 } }), /make a follow-on request/);
});

test('the waiting list is only for animals still on an open request', () => {
  const t = fresh();
  const r = t.req('270102');
  assert.ok(t.call('GET', '/api/bloodwork').waiting.some((w) => w.requestId === r.id));
  r.status = 'Complete';
  assert.ok(!t.call('GET', '/api/bloodwork').waiting.some((w) => w.requestId === r.id));
});
