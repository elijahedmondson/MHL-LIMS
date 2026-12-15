// Tests for version 6 of the pilot: a request number entered by hand at New request step 5, and the printable
// MHL Request Tracking Form (the paper sheet that follows the samples through the lab).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createCore } from '../core/core.mjs';
import { seedState } from '../core/seed.mjs';
import * as R from '../../tools/rules-reference/rules.mjs';
import { bundleModules, LOADER } from '../build-standalone.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const lims = path.resolve(here, '..', '..');
const priceList = JSON.parse(readFileSync(path.join(lims, 'src', 'SeedData', 'price-list-CY2027.json'), 'utf8'));
const ihcCatalog = JSON.parse(readFileSync(path.join(lims, 'src', 'SeedData', 'ihc-assays.json'), 'utf8'));
const TODAY = '2026-11-09';

function fresh() {
  const state = seedState({ priceList, ihcCatalog, today: TODAY });
  state.settings.initials = 'TT';
  const core = createCore({ state, priceList, ihcCatalog, clock: { today: () => TODAY, now: () => `${TODAY}T10:00:00` } });
  const call = (method, p, body = null, query = {}) => { const r = core.handle(method, p, query, body); if (r.status !== 200) throw new Error(`${method} ${p}: ${r.json?.error}`); return r.file || r.json; };
  const fails = (method, p, body = null) => { const r = core.handle(method, p, {}, body); assert.notEqual(r.status, 200, `${p} should fail`); return r.json.error; };
  return { raw: state, core, call, fails };
}
const openNas = (state, type) => state.nas.find((n) => !n.requestId && (!type || n.type === type));
const body = (nas, extra = {}) => ({ nasId: nas.id, type: 'TRM-HSTAIN', n: 2, species: 'MOUSE', study: { mode: 'none' },
  lines: [{ section: 'TRIM_EMBED', code: 'HP003003', units: 2 }], ...extra });
const live = (t) => t.core.handle('GET', '/api/requests', {}, null).json.requests;

// ---------- request number by hand ----------
test('a request number entered by hand is used as given, upper-cased, flagged and audited', () => {
  const t = fresh();
  const nas = openNas(t.raw, 'NEC-PATH');
  const before = structuredClone(t.raw.counters.REQ);
  const res = t.call('POST', '/api/requests', body(nas, { requestNumber: ' 270333a ', tissueDisp: 'rtrn' }));
  assert.equal(res.number, '270333A');
  const req = t.raw.requests.find((r) => r.id === res.id);
  assert.equal(req.numberEnteredByHand, true);
  assert.equal(req.tissueDisp, 'RTRN');
  assert.deepEqual(t.raw.counters.REQ, before, 'a number by hand does not use up an automatic number');
  assert.match(t.raw.audit.at(-1).detail, /270333A \(number entered by hand\)/);
  assert.ok(live(t).some((r) => r.number === '270333A'));
});

test('a number by hand is refused when it is malformed, already used, a follow-on of a request in the LIMS, or like an open request on the billing extract', () => {
  const t = fresh();
  const nas = openNas(t.raw);
  for (const bad of ['12', 'ABCD', '27/0333', '-27033', 'X1234567890123', '0000', '000000', '27-0333', '2026-00123', '60106', '2700333', '270333AB', 'HP2603', 'X60097']) {
    assert.match(t.fails('POST', '/api/requests', body(nas, { requestNumber: bad })), /six digits \(270107\), with a letter after it only for a follow-on/, bad);
  }
  // "HP" or "PA" typed in front is dropped, for either lab: the labs share one series of numbers.
  for (const [type, typed] of [['TRM-HSTAIN', 'hp270150'], ['TRM-HSTAIN', 'PA270150'], ['PATH-ONLY', 'HP270150'], ['PATH-ONLY', ' 270 150 ']]) {
    assert.deepEqual(['ok', 'number'].map((k) => t.call('GET', '/api/requests/check-number', null, { type, number: typed })[k]), [true, '270150'], typed);
  }
  assert.match(t.fails('POST', '/api/requests', body(nas, { requestNumber: 'hp270097' })), /already exists/);
  assert.match(t.fails('POST', '/api/requests', body(nas, { requestNumber: 'PA270100' })), /already exists/, 'the PA lab\'s numbers are in the same series');
  // A letter after a request that is in the LIMS is a follow-on, made from that request so it keeps its MHL numbers.
  assert.match(t.fails('POST', '/api/requests', body(nas, { requestNumber: '270097A' })), /already exists/);
  assert.match(t.fails('POST', '/api/requests', body(nas, { requestNumber: '270098A' })), /Request 270098 is in the LIMS: make 270098A from it with "Follow-on request"/);
  // Rpt080 knows 270097 as H70097, so 370097 would be the same request on the billing extract while 270097 is open.
  assert.match(t.fails('POST', '/api/requests', body(nas, { requestNumber: '370097' })), /would be H70097, like 270097, which is open/);
  // ... but not once a request is complete with every charge released: then the two can never be in one extract.
  const nak = t.raw.requests.find((r) => r.number === '270096');
  assert.equal(nak.status, 'Complete');
  const unreleased = t.raw.charges.some((c) => c.requestId === nak.id && (c.status === 'PENDING' || c.status === 'APPROVED'));
  assert.equal(t.call('GET', '/api/requests/check-number', null, { type: 'TRM-HSTAIN', number: '370096' }).ok, !unreleased);
  // Another lab's letter would make a different trans ID, but there is one lab for requests since version 16:
  // a pathology-only request is an HP request, so it clashes like any other.
  assert.equal(R.transId('PA', '270097'), 'P70097');
  assert.equal(t.call('GET', '/api/requests/check-number', null, { type: 'PATH-ONLY', number: '370097' }).ok, false);
  assert.equal(openNas(t.raw).requestId, null, 'nothing was created by the refused calls');
  assert.equal(t.raw.requests.length, 11);
});

test('next-number shows the next automatic number without taking it; check-number explains the answer', () => {
  const t = fresh();
  const peek = (type) => t.call('GET', '/api/requests/next-number', null, { type });
  assert.deepEqual(peek('TRM-HSTAIN'), { number: '270106', lab: 'HP' });
  assert.deepEqual(peek('PATH-ONLY'), { number: '270106', lab: 'HP' }, 'one lab for requests since version 16');
  assert.equal(peek('TRM-HSTAIN').number, '270106', 'peeking twice does not allocate');
  const saved = t.raw.counters.REQ;
  delete t.raw.counters.REQ;
  assert.equal(peek('TRM-HSTAIN').number, '270001', 'with no counter it starts at one');
  assert.equal(t.raw.counters.REQ, undefined, 'a GET writes nothing, not even an empty counter');
  t.raw.counters['REQ-PA'] = { 27: 9 };   // a counter per lab, as before version 14: the higher one carries on
  t.raw.counters['REQ-HP'] = { 27: 96 };
  assert.equal(peek('PATH-ONLY').number, '270106', 'a counter behind the numbers in use steps over them (270096 to 270105)');
  delete t.raw.counters['REQ-PA']; delete t.raw.counters['REQ-HP'];
  t.raw.counters.REQ = saved;
  const ok = t.call('GET', '/api/requests/check-number', null, { type: 'TRM-HSTAIN', number: '270333' });
  assert.deepEqual(ok, { number: '270333', ok: true, problem: '', transId: 'H70333' });
  const clash = t.call('GET', '/api/requests/check-number', null, { type: 'TRM-HSTAIN', number: '370097' });
  assert.equal(clash.ok, false); assert.match(clash.problem, /like 270097/); assert.equal(clash.transId, '');
  // Unknown or missing types fall back to the histopathology lab rather than failing.
  assert.equal(t.call('GET', '/api/requests/check-number', null, { number: '270333' }).ok, true);
  // Then the automatic number is the one that was shown, whichever lab takes it.
  const res = t.call('POST', '/api/requests', body(openNas(t.raw)));
  assert.equal(res.number, '270106');
  assert.equal(peek('PATH-ONLY').number, '270107');
});

test('automatic numbering steps over a number taken by hand, one with a follow-on in use, and one that would clash on the billing extract', () => {
  const t = fresh();
  const [a, b, c] = t.raw.nas.filter((n) => !n.requestId);
  t.call('POST', '/api/requests', body(a, { requestNumber: '270106' }));
  t.call('POST', '/api/requests', body(b, { requestNumber: '370107' }));   // H70107, the trans ID 270107 would have
  t.call('POST', '/api/requests', body(a, { requestNumber: '270108A' }));  // a PHL.exe follow-on whose first request is not in the LIMS
  assert.equal(t.call('GET', '/api/requests/next-number', null, { type: 'TRM-HSTAIN' }).number, '270109');
  assert.equal(t.call('POST', '/api/requests', body(c)).number, '270109');
  const open = t.raw.requests.filter((r) => r.lab === 'HP' && r.status === 'Open').map((r) => R.transId('HP', r.number));
  assert.equal(new Set(open).size, open.length, 'every open HP request has its own billing trans ID');
});

test('a failed create leaves the request counter and NAS request untouched', () => {
  const t = fresh();
  const nas = openNas(t.raw);
  t.fails('POST', '/api/requests', body(nas, { lines: [] }));
  t.fails('POST', '/api/requests', body(nas, { requestNumber: '270097' }));
  assert.equal(t.call('GET', '/api/requests/next-number', null, { type: 'TRM-HSTAIN' }).number, '270106');
});

// ---------- tracking sheet ----------
test('the tracking sheet has the legacy columns, shades the work areas the request does not include, and groups by priority', () => {
  const t = fresh();
  const req = t.raw.requests.find((r) => r.number === '270102');
  const sheet = t.call('GET', `/api/requests/${req.id}/tracking-sheet`);
  assert.deepEqual(sheet.columns.map((c) => c.label), ['Hema/Blood Chem', 'Necro', 'Trimm', 'Embed', 'Micro', 'Stain', 'Image', 'Path', 'Other', 'QC']);
  assert.ok(sheet.columns.every((c) => c.inRequest), 'a full necropsy uses every column');
  assert.deepEqual(sheet.groups.map((g) => g.label), sheet.groups.map((g) => ({ S: 'STAT', P: 'Priority', R: 'Routine' })[g.priority]));
  const order = sheet.groups.map((g) => 'SPR'.indexOf(g.priority));
  assert.deepEqual(order, [...order].sort((x, y) => x - y), 'STAT first, then Priority, then Routine');
  assert.equal(sheet.groups.reduce((n, g) => n + g.rows.length, 0), sheet.count);
  assert.equal(sheet.count, t.raw.subjects.filter((s) => s.requestId === req.id).length);
  const h = sheet.header;
  assert.equal(h.number, '270102'); assert.equal(h.lab, 'HP'); assert.equal(h.typeCode, 'NEC-PATH');
  assert.equal(h.estimatedCost, req.estimateTotal);
  assert.equal(h.approvedBudget, t.raw.nas.find((n) => n.id === req.nasId)?.authorized ?? null);
  assert.equal(h.printedOn, TODAY);

  const histo = t.raw.requests.find((r) => r.number === '270096');
  const hs = t.call('GET', `/api/requests/${histo.id}/tracking-sheet`);
  const shaded = hs.columns.filter((c) => !c.inRequest).map((c) => c.code);
  assert.deepEqual(shaded, ['BLOOD', 'NECRO', 'IMAGE', 'PATHO']);
  assert.ok(!hs.columns.some((c) => c.code === 'SPATL'), 'the Xenium column appears only on Xenium requests');
  const xen = t.raw.requests.find((r) => r.number === '270099');
  assert.ok(t.call('GET', `/api/requests/${xen.id}/tracking-sheet`).columns.some((c) => c.code === 'SPATL' && c.inRequest));
});

test('the tracking sheet can show who finished each work area, from the recorded moves', () => {
  const t = fresh();
  const nas = openNas(t.raw);
  const res = t.call('POST', '/api/requests', body(nas, { requestNumber: '270333', tissueDisp: 'RTRN' }));
  let sheet = t.call('GET', `/api/requests/${res.id}/tracking-sheet`);
  assert.equal(sheet.header.number, '270333');
  assert.equal(sheet.header.tissueDisp, 'RTRN');
  assert.equal(sheet.header.contact, '', 'the contact is the team member assigned, and nobody is yet (question 43)');
  t.call('PUT', `/api/requests/${res.id}/assign`, { to: 'kd' });
  sheet = t.call('GET', `/api/requests/${res.id}/tracking-sheet`);
  assert.equal(sheet.header.contact, 'KD');
  assert.ok(sheet.groups.flatMap((g) => g.rows).every((r) => Object.keys(r.done).length === 0), 'a new request has nothing done');
  const ids = t.raw.subjects.filter((s) => s.requestId === res.id).map((s) => s.id);
  t.call('POST', `/api/requests/${res.id}/move`, { to: 'TRIMM', subjectIds: ids });
  t.call('POST', `/api/requests/${res.id}/move`, { to: 'EMBED', subjectIds: [ids[0]] });
  sheet = t.call('GET', `/api/requests/${res.id}/tracking-sheet`);
  const rows = sheet.groups.flatMap((g) => g.rows);
  const first = rows.find((r) => r.id === ids[0]);
  assert.deepEqual(first.done.TRIMM, { by: 'TT', date: TODAY });
  assert.equal(first.done.ENTRY, undefined, 'accessioning is not a work area on the sheet');
  assert.deepEqual(rows.find((r) => r.id === ids[1]).done, {});
  // A move back for a recut does not mark the later area done; the real forward move does, by whoever made it.
  t.call('POST', `/api/requests/${res.id}/move`, { to: 'TRIMM', subjectIds: [ids[0]] });
  t.raw.settings.initials = 'QB';
  t.call('POST', `/api/requests/${res.id}/move`, { to: 'EMBED', subjectIds: [ids[0]] });
  t.call('POST', `/api/requests/${res.id}/move`, { to: 'MICRO', subjectIds: [ids[0]] });
  const again = t.call('GET', `/api/requests/${res.id}/tracking-sheet`).groups.flatMap((g) => g.rows).find((r) => r.id === ids[0]);
  assert.deepEqual(again.done.TRIMM, { by: 'TT', date: TODAY }, 'the first time trimming finished');
  assert.deepEqual(again.done.EMBED, { by: 'QB', date: TODAY }, 'embedding finished when it moved on to microtomy, not when it was sent back');
});

test('the sheet names the pathologist assigned in the LIMS ahead of one asked for on an IHC request from the old web form', () => {
  const t = fresh();
  const req = t.raw.requests.find((r) => r.webRequestId);
  assert.ok(req, 'the seed has IHC requests');
  const web = t.raw.ihcRequests.find((w) => w.id === req.webRequestId);
  web.pathologist = 'Dr. Asked For';
  const subs = t.raw.subjects.filter((s) => s.requestId === req.id);
  for (const s of subs) { delete t.raw.pathAssign[s.id]; delete t.raw.pathology[s.id]; }
  assert.equal(t.call('GET', `/api/requests/${req.id}/tracking-sheet`).header.pathologist, 'Dr. Asked For');
  t.raw.pathAssign[subs[0].id] = 'ZZ';
  assert.equal(t.call('GET', `/api/requests/${req.id}/tracking-sheet`).header.pathologist, 'ZZ');
});

test('the tracking sheet of a seeded request in progress has work filled in, and an unknown request fails', () => {
  const t = fresh();
  const req = t.raw.requests.find((r) => r.number === '270097');
  const rows = t.call('GET', `/api/requests/${req.id}/tracking-sheet`).groups.flatMap((g) => g.rows);
  assert.ok(rows.some((r) => Object.keys(r.done).length > 0));
  for (const r of rows) for (const [area, d] of Object.entries(r.done)) {
    assert.ok(['BLOOD', 'NECRO', 'TRIMM', 'EMBED', 'MICRO', 'STAIN', 'SPATL', 'IMAGE', 'PATHO', 'OTHER', 'QC-PA'].includes(area), area);
    assert.match(d.date, /^\d{4}-\d\d-\d\d$/);
  }
  t.fails('GET', '/api/requests/999999/tracking-sheet');
});

test('the standalone bundle includes the tracking sheet view', () => {
  const src = bundleModules();
  assert.ok(src.includes("__define('tracking'"));
  const require = new Function(`${LOADER}\n${src}\nreturn __require;`)();
  assert.equal(typeof require('core').createCore, 'function');
});
