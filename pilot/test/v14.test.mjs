// Tests for version 14 of the pilot (December 2026, the lab's request): request numbers are six digits for every lab
// (no "HP" or "PA" in front, one counter), and a follow-on request on the same MHL numbers (the same animals, blocks
// and tissues) is numbered after its first request with a letter: 270097 -> 270097A, 270097B ...
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createCore, upgradeToV14 } from '../core/core.mjs';
import { seedState } from '../core/seed.mjs';
import { bundleModules } from '../build-standalone.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const lims = path.resolve(here, '..', '..');
const priceList = JSON.parse(readFileSync(path.join(lims, 'src', 'SeedData', 'price-list-CY2027.json'), 'utf8'));
const ihcCatalog = JSON.parse(readFileSync(path.join(lims, 'src', 'SeedData', 'ihc-assays.json'), 'utf8'));
const TODAY = '2026-12-14';
const seeded = seedState({ priceList, ihcCatalog, today: TODAY });

function fresh(state = structuredClone(seeded)) {
  state.settings.initials = 'FE';
  const core = createCore({ state, priceList, ihcCatalog, clock: { today: () => TODAY, now: () => `${TODAY}T10:00:00` } });
  const call = (method, p, body = null, query = {}) => { const r = core.handle(method, p, query, body); if (r.status !== 200) throw new Error(`${method} ${p}: ${r.json?.error}`); return r.file || r.json; };
  const fails = (method, p, body = null, query = {}) => { const r = core.handle(method, p, query, body); assert.notEqual(r.status, 200, `${method} ${p} should fail`); return r.json.error; };
  const req = (number) => state.requests.find((r) => r.number === number);
  const linesOf = (r) => state.subjects.filter((s) => s.requestId === r.id).sort((a, b) => a.phl.localeCompare(b.phl));
  return { state, core, call, fails, req, linesOf };
}
const freeNas = (state) => state.nas.find((n) => !n.closed && !n.requestId);
const followOn = (t, from, ids, extra = {}) => t.call('POST', '/api/requests', { nasId: freeNas(t.state).id, type: 'TRM-HSTAIN', followOf: from.id, subjectIds: ids, priority: 'R',
  areas: ['MICRO', 'STAIN'], lines: [{ section: 'MICROTOMY', code: 'HP004001', units: ids.length }], ...extra });

// ---------- the seed's follow-on ----------
test('the seed has a follow-on: 270097A, Ki-67 on six of 270097\'s MHL numbers, from a NAS request of its own', () => {
  const t = fresh();
  const base = t.req('270097'); const fo = t.req('270097A');
  assert.equal(fo.followOf, base.id);
  assert.equal(fo.studyId, base.studyId);
  assert.notEqual(fo.nasId, base.nasId);
  const lines = t.linesOf(fo);
  assert.equal(lines.length, 6);
  for (const s of lines) {
    const first = t.state.subjects.find((x) => x.id === s.originId);
    assert.deepEqual([first.requestId, first.phl, first.label, first.groupCode], [base.id, s.phl, s.label, s.groupCode]);
  }
  // No MHL numbers were issued for it, and its IHC order is on those six.
  assert.equal(new Set(t.state.subjects.filter((s) => !s.originId).map((s) => s.phl)).size, t.state.subjects.filter((s) => !s.originId).length);
  const d = t.call('GET', `/api/requests/${fo.id}`);
  assert.equal(d.ihcOrder.stains, 1);
  assert.deepEqual([d.family.isFollowOn, d.family.root.number, d.family.next], [true, '270097', '270097B']);
  assert.ok(d.subjects.every((s) => s.alsoOn.includes('270097') && s.necropsy === 'APPROVED'), 'each line knows its first request, and shows the animal\'s necropsy');
  const b = t.call('GET', `/api/requests/${base.id}`);
  assert.deepEqual(b.family.followOns.map((x) => [x.number, x.subjects]), [['270097A', 6]]);
  assert.equal(b.subjects.filter((s) => s.alsoOn.includes('270097A')).length, 6);
  assert.ok(t.state.audit.some((a) => a.action === 'FOLLOW_ON_CREATED' && a.entityId === base.id && /^270097A: 6 of its MHL numbers/.test(a.detail)));
});

test('search: a request number finds the request and its follow-ons; an MHL number finds every request it is on', () => {
  const t = fresh();
  const hits = t.call('GET', '/api/search', null, { q: '270097' }).hits.map((h) => h.number);
  assert.deepEqual(hits.filter((n) => n.startsWith('2700')).sort(), ['270097', '270097A']);
  const phl = t.linesOf(t.req('270097A'))[0].phl;
  assert.deepEqual(t.call('GET', '/api/search', null, { q: phl }).hits.map((h) => h.number).sort(), ['270097', '270097A']);
  assert.match(t.call('GET', '/api/search', null, { q: '270097A' }).hits[0].matched, /^Request 270097A \(follow-on to 270097\)$/);
  // The old forms still find them.
  assert.ok(t.call('GET', '/api/search', null, { q: 'PA270100' }).hits.some((h) => h.number === '270100'));
});

// ---------- making a follow-on ----------
test('a follow-on takes the next letter, always after the first request, with the MHL numbers chosen and nothing new', () => {
  const t = fresh();
  const base = t.req('270097'); const a = t.req('270097A');
  const plan = t.call('GET', `/api/requests/${a.id}/follow-on`);
  assert.deepEqual([plan.base.number, plan.number, plan.subjects.length, plan.subjects.filter((s) => s.onFrom).length], ['270097', '270097B', 12, 6]);
  const phlCounter = structuredClone(t.state.counters.PHL); const reqCounter = structuredClone(t.state.counters.REQ);
  // Started from 270097A, with lines of 270097A: they stand for their animals.
  const res = followOn(t, a, t.linesOf(a).slice(0, 2).map((s) => s.id), { species: 'HUMAN', study: { mode: 'new', zap: 'ZAP9999' } });
  assert.deepEqual([res.number, res.followOf, res.phls], ['270097B', '270097', t.linesOf(a).slice(0, 2).map((s) => s.phl)]);
  const b = t.req('270097B');
  assert.deepEqual([b.followOf, b.species, b.studyId, b.numberEnteredByHand], [base.id, base.species, base.studyId, false], 'species and study are the first request\'s');
  assert.ok(t.linesOf(b).every((s) => s.area === 'ENTRY' && t.state.subjects.find((x) => x.id === s.originId).requestId === base.id));
  assert.deepEqual([t.state.counters.PHL, t.state.counters.REQ], [phlCounter, reqCounter], 'no MHL number or automatic request number used');
  assert.ok(!t.state.studies.some((s) => s.zap === 'ZAP9999'));
  // Refused: nothing chosen, another request's MHL numbers, an animal list, a typed number.
  const other = t.linesOf(t.req('270102'))[0];
  assert.match(t.fails('POST', '/api/requests', { nasId: freeNas(t.state).id, type: 'TRM-HSTAIN', followOf: base.id, subjectIds: [], lines: [{ section: 'MICROTOMY', code: 'HP004001', units: 1 }] }), /at least one MHL number of request 270097/);
  assert.match(t.fails('POST', '/api/requests', { nasId: freeNas(t.state).id, type: 'TRM-HSTAIN', followOf: base.id, subjectIds: [other.id], lines: [{ section: 'MICROTOMY', code: 'HP004001', units: 1 }] }), /Only MHL numbers of request 270097/);
  assert.match(t.fails('POST', '/api/requests', { nasId: freeNas(t.state).id, type: 'TRM-HSTAIN', followOf: base.id, subjectIds: [t.linesOf(base)[0].id], animals: [{ label: 'x' }], n: 1, lines: [{ section: 'MICROTOMY', code: 'HP004001', units: 1 }] }), /no animal list/);
  assert.match(t.fails('POST', '/api/requests', { nasId: freeNas(t.state).id, type: 'TRM-HSTAIN', followOf: base.id, subjectIds: [t.linesOf(base)[0].id], requestNumber: '270097Q', lines: [{ section: 'MICROTOMY', code: 'HP004001', units: 1 }] }), /cannot be typed/);
  // A follow-on of a request with no letter yet starts at A; after Z there are no more.
  const hn = t.req('270100');
  assert.equal(followOn(t, hn, [t.linesOf(hn)[0].id]).number, '270100A');
  for (const l of 'BCDEFGHIJKLMNOPQRSTUVWXYZ') t.state.requests.push({ ...structuredClone(hn), id: 990000 + l.charCodeAt(0), number: `270100${l}`, status: 'Complete' });
  assert.match(t.fails('POST', '/api/requests', { nasId: freeNas(t.state).id, type: 'TRM-HSTAIN', followOf: hn.id, subjectIds: [t.linesOf(hn)[0].id], lines: [{ section: 'MICROTOMY', code: 'HP004001', units: 1 }] }), /follow-ons up to 270100Z/);
  assert.match(t.call('GET', `/api/requests/${hn.id}/follow-on`).problem, /up to 270100Z/);
});

test('a follow-on letter steps over one that would share a trans ID with an open request of the same lab (250097B and 270097B are both H0097B)', () => {
  const t = fresh();
  const nas = freeNas(t.state);
  t.call('POST', '/api/requests', { nasId: nas.id, type: 'TRM-HSTAIN', n: 1, species: 'MOUSE', requestNumber: '250097B', lines: [{ section: 'MICROTOMY', code: 'HP004001', units: 1 }] });
  const base = t.req('270097');
  assert.equal(t.call('GET', `/api/requests/${base.id}/follow-on`).number, '270097C');
  assert.equal(followOn(t, base, [t.linesOf(base)[0].id]).number, '270097C');
  // A pathology-only follow-on is an MHL request too (one lab since version 16): it takes the next letter.
  assert.equal(t.call('GET', `/api/requests/${base.id}/follow-on`, null, { type: 'PATH-ONLY' }).number, '270097D', 'after the highest letter used');
});

// ---------- what the lines share ----------
test('a follow-on\'s lines share the animal\'s necropsy and pathology case; study pages count each animal once', () => {
  const t = fresh();
  const base = t.req('270097'); const a = t.req('270097A');
  const line = t.linesOf(a)[0]; const first = t.state.subjects.find((x) => x.id === line.originId);
  const nec = t.call('GET', `/api/necropsy/${line.id}`);
  assert.deepEqual([nec.necropsy.status, nec.necropsy.subjectId, nec.request.number], ['APPROVED', first.id, '270097A']);
  assert.deepEqual(t.call('GET', `/api/pathology/${line.id}`).case, t.call('GET', `/api/pathology/${first.id}`).case, 'one case per animal');
  // A follow-on with necropsy work does not ask for an animal already necropsied.
  followOn(t, base, [first.id], { type: 'NEC-PATH', areas: ['NECRO', 'TRIMM'] });
  assert.ok(!t.call('GET', '/api/necropsy/worklist').requests.some((r) => r.number === '270097B'));
  // The study still has 12 animals, and its reports one line each.
  const study = t.state.studies.find((s) => s.id === base.studyId);
  const s = t.call('GET', `/api/studies/${study.id}`);
  assert.equal(s.animals.length, 12);
  assert.deepEqual(s.requests.map((r) => r.number), ['270097', '270097A', '270097B'], 'its follow-ons are listed with its requests');
  assert.equal(t.call('GET', `/api/studies/${study.id}/export.csv`).content.trim().split('\r\n').length, 13);
  // The request's Necropsy tab shows the shared necropsies.
  assert.equal(t.call('GET', `/api/requests/${a.id}/necropsy`).approved, 6);
});

test('the animal\'s details change for all its lines; priority stays with each request', () => {
  const t = fresh();
  const a = t.req('270097A');
  // The animal's necropsy has started, so only the lab manager or a pathologist may change its details (question 58).
  assert.match(t.fails('PATCH', `/api/subjects/${t.linesOf(a)[0].id}`, { label: 'M-17' }), /only the lab manager or a pathologist/);
  const line = t.linesOf(t.req('270097A'))[0]; const first = t.state.subjects.find((x) => x.id === line.originId);   // after the refusal rolled the state back
  t.call('PATCH', `/api/subjects/${line.id}`, { priority: 'S' });   // priority is not one of the animal's details
  t.call('PUT', '/api/settings', { role: 'PATHOLOGIST' });
  // Its pathology report is signed out: a recorded sex or group changes only in an amendment (question 65).
  assert.equal(t.state.pathology[first.id]?.status, 'SIGNED');
  assert.match(t.fails('PATCH', `/api/subjects/${line.id}`, { sex: first.sex === 'F' ? 'M' : 'F' }), /only in an amendment/);
  t.state.pathology[first.id].status = 'DRAFT';   // as if amended
  t.call('PATCH', `/api/subjects/${line.id}`, { label: 'M-17', sex: 'F', priority: 'S' });
  const now = (x) => t.state.subjects.find((y) => y.id === x.id);   // the refusal above rolled the state back, so look again
  assert.deepEqual([now(first).label, now(first).sex, now(line).label, now(line).sex], ['M-17', 'F', 'M-17', 'F']);
  assert.deepEqual([now(line).priority, now(first).priority], ['S', 'R']);
  t.call('PATCH', `/api/subjects/${first.id}`, { groupCode: 'G2' });
  assert.equal(now(line).groupCode, 'G2');
});

test('a follow-on of a request without a study uses its groups; they are set on the first request, and its lines follow', () => {
  const t = fresh();
  const hn = t.req('270100');
  const fo = t.req(followOn(t, hn, t.linesOf(hn).map((s) => s.id)).number);
  assert.match(t.fails('PUT', `/api/requests/${fo.id}/groups`, { groups: [{ code: 'G1' }] }), /follow-on to 270100 and uses its groups/);
  const g = t.call('GET', `/api/requests/${fo.id}/groups`);
  assert.deepEqual([g.editable, g.followOf.number], [false, '270100']);
  const ids = t.linesOf(hn).map((s) => s.id);
  t.call('PUT', `/api/requests/${hn.id}/groups`, { groups: [{ code: 'G1', name: 'Vehicle', sex: 'F' }, { code: 'G2' }], animals: ids.map((id, i) => ({ id, groupCode: i < 3 ? 'G1' : 'G2' })) });
  assert.deepEqual(t.linesOf(fo).map((s) => s.groupCode), ['G1', 'G1', 'G1', 'G2', 'G2', 'G2']);
  assert.deepEqual(t.call('GET', `/api/requests/${fo.id}`).groups.map((x) => x.code), ['G1', 'G2']);
});

test('an MHL number on two requests: a slide label\'s request picks the line; otherwise the newest open request (with the work area)', () => {
  const t = fresh();
  const a = t.req('270097A');
  const line = t.linesOf(a)[0];
  const label = (req) => `FNLCR;${req};ZAP2215;${line.phl};;;;;1;002;NBF 10;Ki-67;;;;;Mouse;Lung;;20x;`;
  const res = t.call('POST', '/api/wsi/import', { files: [
    { fileName: '17260001.svs', path: 'P:\\Static\\17260001.svs', sizeBytes: 11, format: 'SVS', model: 'AT2', barcode: label('270097A') },
    { fileName: '17260002.svs', path: 'P:\\Static\\17260002.svs', sizeBytes: 12, format: 'SVS', model: 'AT2', barcode: label('270097') },
    { fileName: '17260003.svs', path: 'P:\\Static\\17260003.svs', sizeBytes: 13, format: 'SVS', model: 'AT2', barcode: label('000000') }] });
  const imgs = res.results.map((r) => t.state.wsi.images.find((x) => x.id === r.id));
  assert.deepEqual(imgs.map((x) => x.subjectId), [line.id, line.originId, line.id], 'the follow-on is the newest open request with Image');
  assert.ok(imgs.every((x) => !x.warnings.some((w) => /label says request/.test(w))));
  // Assigning by hand can name the request.
  const lost = t.state.wsi.images.find((x) => x.status === 'UNMATCHED');
  assert.equal(t.call('POST', `/api/wsi/images/${lost.id}/assign`, { phl: line.phl, requestId: t.req('270097').id }).subject.id, line.originId);
});

// ---------- regressions found in review ----------
test('the shared necropsy is recorded once, on the request that ordered it, and billed there; its other lines move on with it', () => {
  const t = fresh();
  const bre = t.req('270102');
  const first = t.linesOf(bre)[0];   // a necropsy draft is saved on it
  const ihc = t.req(followOn(t, bre, [first.id], { type: 'MCRT-STAIN', areas: ['MICRO', 'STAIN'] }).number);
  const line = t.linesOf(ihc)[0];
  const draft = t.call('GET', `/api/necropsy/${line.id}`).necropsy;
  assert.equal(draft.status, 'DRAFT', 'the follow-on line shows the animal\'s draft');
  assert.match(t.fails('PUT', `/api/necropsy/${line.id}`, draft), /record its necropsy on 270102, which includes necropsy \(270102A does not\)/);
  assert.match(t.fails('POST', `/api/necropsy/${line.id}/approve`, draft), /record its necropsy on 270102/);
  // A follow-on that lists necropsy too: the animal is on the worklist once, under its first request.
  const nec = t.req(followOn(t, bre, [first.id], { type: 'NEC-PATH', areas: ['NECRO', 'TRIMM'] }).number);
  const necLine = t.linesOf(nec)[0];
  t.call('POST', `/api/requests/${nec.id}/move`, { to: 'NECRO', subjectIds: [necLine.id] });
  const wl = t.call('GET', '/api/necropsy/worklist').requests;
  assert.ok(wl.find((r) => r.number === '270102').subjects.some((s) => s.id === first.id));
  assert.ok(!wl.some((r) => r.number === nec.number));
  const before = t.state.charges.length;
  const approved = t.call('POST', `/api/necropsy/${first.id}/approve`, { ...draft, matchesCageCard: true, organs: draft.organs.map((o) => ({ ...o, weight: o.weigh ? 0.2 : null })) });
  assert.equal(approved.necropsy.status, 'APPROVED');
  assert.ok(t.state.charges.slice(before).every((c) => c.requestId === bre.id), 'charged to the request that ordered the necropsy');
  assert.equal(necLine.area, 'TRIMM', 'the follow-on\'s line waiting at Necropsy moved on too');
});

test('pathology on a follow-on starts after the first request\'s necropsy, and amending there keeps the first request\'s charges', () => {
  const t = fresh();
  const bre = t.req('270102');
  const path = t.req(followOn(t, bre, [t.linesOf(bre)[1].id], { type: 'PATH-ONLY', areas: ['PATHO'], lines: [{ section: 'PATH', code: 'PA001002', units: 3 }] }).number);
  assert.match(t.fails('PUT', `/api/pathology/${t.linesOf(path)[0].id}`, {}), /necropsy for this animal is not approved yet/);
  // ZAP2215: a signed case with its slides charged on 270097; amend and sign out through a pathology follow-on.
  const oka = t.req('270097');
  const signed = t.linesOf(oka).find((s) => t.state.pathology[s.id]?.status === 'SIGNED');
  const charged = t.state.pathology[signed.id].chargeIds.map((id) => t.state.charges.find((c) => c.id === id)).filter((c) => c.status !== 'VOID');
  assert.ok(charged.length && charged.every((c) => c.requestId === oka.id));
  const fo = t.req(followOn(t, oka, [signed.id], { type: 'PATH-ONLY', areas: ['PATHO'], lines: [{ section: 'PATH', code: 'PA001002', units: 1 }] }).number);
  const line = t.linesOf(fo)[0];
  t.call('POST', `/api/pathology/${line.id}/amend`, { reason: 'Ki-67 scoring added' });
  assert.ok(charged.every((c) => c.status !== 'VOID'), 'the first request\'s charges are not voided by an amendment on the follow-on');
  const c = t.call('POST', `/api/pathology/${line.id}/signout`, t.call('GET', `/api/pathology/${line.id}`).case);
  assert.equal(c.case.status, 'SIGNED');
  assert.ok(!t.state.charges.some((x) => x.requestId === fo.id && x.code === 'PA001002'), 'no slide is billed twice: the same slides were already charged on 270097');
  assert.ok(charged.every((x) => t.state.pathology[signed.id].chargeIds.includes(x.id)));
});

test('bloodwork on a follow-on\'s line is the animal\'s: study tables and the animal\'s report include it; a follow-on\'s pathology summary uses its groups', () => {
  const t = fresh();
  const oka = t.req('270097');
  const first = t.linesOf(oka)[1];
  const fo = t.req(followOn(t, oka, [first.id], { type: 'MCRT-STAIN', areas: ['BLOOD', 'MICRO'] }).number);
  const line = t.linesOf(fo)[0];
  const study = t.state.studies.find((s) => s.id === oka.studyId);
  const csvBefore = t.call('GET', `/api/studies/${study.id}/bloodwork.csv`).content.split('\r\n').length;
  const r = { id: 999901, runId: null, subjectId: line.id, kind: 'CHEMISTRY', instrument: 'VS2', testedOn: TODAY, testedAt: '23:59', status: 'RELEASED', analytes: [{ code: 'ALT', value: 55, unit: 'U/L' }], qc: '', indices: {}, comment: '' };
  t.state.bloodwork.results.push(r);
  assert.ok(t.call('GET', `/api/studies/${study.id}/bloodwork.csv`).content.split('\r\n').length > csvBefore);
  assert.ok(t.call('GET', `/api/subjects/${first.id}/bloodwork`).results.some((x) => x.id === r.id));
  // Haddad's request has groups; its follow-on's pathology summary is by them.
  const hn = t.req('270100');
  const ids = t.linesOf(hn).map((s) => s.id);
  t.call('PUT', `/api/requests/${hn.id}/groups`, { groups: [{ code: 'G1' }, { code: 'G2' }], animals: ids.map((id, i) => ({ id, groupCode: i < 3 ? 'G1' : 'G2' })) });
  const hfo = t.req(followOn(t, hn, ids, { type: 'PATH-ONLY', areas: ['PATHO'], lines: [{ section: 'PATH', code: 'PA001002', units: 1 }] }).number);
  assert.deepEqual(t.call('GET', `/api/requests/${hfo.id}/pathology`).groups.map((g) => g.code), ['G1', 'G2']);
});

test('an image with no request on its label goes to the line already at Scan, before a follow-on that only ordered scanning', () => {
  const t = fresh();
  const oka = t.req('270097');
  const first = t.linesOf(oka)[2];
  t.call('POST', `/api/requests/${oka.id}/move`, { to: 'IMAGE', subjectIds: [first.id] });
  const fo = t.req(followOn(t, oka, [first.id], { type: 'MCRT-STAIN', areas: ['MICRO', 'STAIN', 'IMAGE'] }).number);
  const res = t.call('POST', '/api/wsi/import', { files: [{ fileName: `${first.phl}-B1-S01.svs`, path: `D:\\Scans\\${first.phl}-B1-S01.svs`, sizeBytes: 77, format: 'SVS', model: 'GT450', modelStated: true }] });
  assert.equal(t.state.wsi.images.find((x) => x.id === res.results[0].id).subjectId, first.id);
  assert.equal(t.linesOf(fo)[0].area, 'ENTRY');
});

// ---------- billing ----------
test('the billing preview warns when two requests in one extract would share a trans ID', () => {
  const t = fresh();
  const nak = t.req('270096');
  const nas = freeNas(t.state);
  const other = t.call('POST', '/api/requests', { nasId: nas.id, type: 'TRM-HSTAIN', n: 1, species: 'MOUSE', requestNumber: '370096', lines: [{ section: 'MICROTOMY', code: 'HP004001', units: 1 }] });
  for (const id of [nak.id, other.id]) {
    const c = t.call('POST', `/api/requests/${id}/charges`, { section: 'MICROTOMY', code: 'HP004001', units: 1, date: TODAY }).charge;
    t.call('POST', `/api/charges/${c.id}/approve`, {});
  }
  const p = t.call('GET', '/api/billing/preview', null, { lab: 'HP', start: '2026-12-01', end: TODAY });
  assert.deepEqual(p.warnings.length, 1);
  assert.match(p.warnings[0], /^270096 and 370096 both appear as H70096/);
  // While 370096 is open, another 270096-like number is refused.
  assert.match(t.call('GET', '/api/requests/check-number', null, { type: 'TRM-HSTAIN', number: '170096' }).problem, /like (270096|370096)/);
});

// ---------- upgrade ----------
test('saved data from version 13 upgrades: PA numbers lose "PA" unless the six digits are taken, and the labs share one counter', () => {
  const old = structuredClone(seeded);
  old.version = 13;
  const fo = old.requests.find((r) => r.followOf);
  old.requests = old.requests.filter((r) => r !== fo);
  old.subjects = old.subjects.filter((s) => s.requestId !== fo.id);
  old.ihcRequests = old.ihcRequests.filter((w) => w.requestId !== fo.id);
  for (const r of old.requests) delete r.followOf;
  const pa = old.requests.find((r) => r.pi.last === 'Haddad'); pa.lab = 'PA';   // the pathology lab had requests before version 16
  pa.number = 'PA270008';
  const pa2 = structuredClone(pa); pa2.id = 990002; pa2.number = 'PA270097'; old.requests.push(pa2);   // 270097 is taken
  const pa3 = structuredClone(pa); pa3.id = 990003; pa3.number = 'PA270097A'; old.requests.push(pa3);  // follows PA270097, not 270097
  const pa4 = structuredClone(pa); pa4.id = 990004; pa4.number = 'PA270008B'; old.requests.push(pa4);  // follows PA270008, which moves
  old.counters = { ...old.counters, 'REQ-HP': { 27: 106 }, 'REQ-PA': { 27: 9 } }; delete old.counters.REQ;
  const { state, call } = fresh(old);
  assert.equal(state.version, 16);
  assert.deepEqual([pa.number, pa2.number, pa3.number, pa4.number], ['270008', 'PA270097', 'PA270097A', '270008B']);
  assert.deepEqual(state.counters.REQ, { 27: 106 });
  const note = state.audit.filter((a) => a.action === 'NUMBERS_SHORTENED').at(-1);
  assert.match(note.detail, /PA270008 is now 270008, PA270008B is now 270008B; kept as they were because the six digits were taken: PA270097, PA270097A/);
  assert.equal(call('GET', '/api/requests/next-number', null, { type: 'PATH-ONLY' }).number, '270106');
  assert.ok(call('GET', '/api/search', null, { q: 'PA270008' }).hits.some((h) => h.number === '270008'));
  assert.equal(upgradeToV14(state), false);
});

// ---------- screens ----------
test('the standalone bundle has the follow-on screens', () => {
  const src = bundleModules();
  for (const s of ['Make follow-on request', 'stepFollowOn', 'Follow-on request to', '/follow-on', 'Not a follow-on', 'Create follow-on', 'p.warnings']) assert.ok(src.includes(s), s);
});
