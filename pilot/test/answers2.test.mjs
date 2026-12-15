// Tests for the lab's second batch of answers to the open questions (15 December 2026): MHL numbers left out on the
// IHC worksheet (34), the assigned team member as the tracking sheet's contact (43), an animal list that arrives after
// the request (58), a follow-on paid from another investigator's NAS request (90), blocks charged as the necropsy made
// them (109), and trim/embed charged when the MHL number leaves Embed (110).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createCore } from '../core/core.mjs';
import { seedState } from '../core/seed.mjs';
import * as WC from '../core/workcharges.mjs';
import * as IHC from '../core/ihc.mjs';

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
  return { state, call, fails, req, linesOf };
}

// ---------- 34: leaving MHL numbers out on the IHC worksheet ----------
test('the IHC team leaves MHL numbers out on the worksheet; their slides come off the estimate, and come back if put back', () => {
  const t = fresh();
  const r = t.req('270104');
  const w = t.state.ihcRequests.find((x) => x.id === r.webRequestId);
  const total = r.estimateTotal;
  const sheet = t.call('GET', `/api/requests/${r.id}/ihc`);
  assert.deepEqual(sheet.blocks.map((b) => [b.index, b.leftOut]), [[0, false], [1, false]], 'every MHL number gets the same stains by default');
  assert.equal(sheet.web.requestOpen, true);
  assert.match(t.fails('PUT', `/api/ihc/requests/${w.id}/left-out`, { leftOut: [0, 1] }), /Keep at least one block/);
  assert.match(t.fails('PUT', `/api/ihc/requests/${w.id}/left-out`, { leftOut: [5] }), /Choose blocks/);
  assert.match(t.fails('PUT', `/api/ihc/requests/${w.id}/left-out`, { leftOut: [] }), /Nothing changed/);
  const res = t.call('PUT', `/api/ihc/requests/${w.id}/left-out`, { leftOut: [1], reason: 'No tumor in this block' });
  const phl = t.linesOf(r)[1].phl;
  assert.equal(res.change, `Left out ${phl}`);
  assert.ok(res.estimateAfter < total, 'the left-out block\'s slides come off the estimate');
  assert.equal(t.req('270104').estimateTotal, res.estimateAfter);
  assert.deepEqual(t.call('GET', `/api/requests/${r.id}/ihc`).blocks.map((b) => b.leftOut), [false, true]);
  const a = t.state.audit.filter((x) => x.action === 'IHC_BLOCKS_LEFT_OUT').pop();
  assert.equal(a.detail, `Left out ${phl}. Reason: No tumor in this block`);
  // No review step: nothing else changes on the order. Putting it back restores the estimate.
  assert.equal(t.state.ihcRequests.find((x) => x.id === w.id).status, 'Accepted');
  const back = t.call('PUT', `/api/ihc/requests/${w.id}/left-out`, { leftOut: [] });
  assert.equal(back.change, `Put back ${phl}`);
  assert.equal(t.req('270104').estimateTotal, total);
  // Work marked done is closed to changes.
  t.state.ihcRequests.find((x) => x.id === w.id).workStatus = 'Done';
  assert.match(t.fails('PUT', `/api/ihc/requests/${w.id}/left-out`, { leftOut: [0] }), /marked done/);
});

test('the IHC rules give a left-out block no slides', () => {
  const draft = { samples: [{ type: 'FIXED' }, { type: 'FIXED', leftOut: true }], stains: [], he: { on: true, perBlock: 1 }, unstained: { on: false }, scan: {} };
  const est = IHC.estimateIhc(draft, () => null);
  assert.equal(est.blocks, 1);
  assert.deepEqual(est.lines.map((l) => [l.code, l.units]), [['HP003003', 1], ['HP004001', 1], ['HP005003', 1]]);
});

// ---------- 43: the tracking sheet's contact ----------
test('the tracking sheet\'s contact is the team member assigned to the request', () => {
  const t = fresh();
  const r = t.req('270098');
  assert.equal(t.call('GET', `/api/requests/${r.id}/tracking-sheet`).header.contact, '');
  assert.match(t.fails('PUT', `/api/requests/${r.id}/assign`, { to: 'k1' }), /initials/i);
  t.call('PUT', `/api/requests/${r.id}/assign`, { to: 'jm' });
  assert.equal(t.call('GET', `/api/requests/${r.id}/tracking-sheet`).header.contact, 'JM');
  assert.equal(t.call('GET', `/api/requests/${r.id}`).request.assignedTo, 'JM');
  assert.ok(t.call('GET', `/api/requests/${r.id}`).staff.length > 0, 'initials to offer');
  assert.equal(t.call('PUT', `/api/requests/${r.id}/assign`, { to: 'JM' }).changed, 0);
  t.call('PUT', `/api/requests/${r.id}/assign`, { to: '' });
  assert.equal(t.req('270098').assignedTo, null);
  assert.deepEqual(t.state.audit.filter((a) => a.entityId === r.id && /^REQUEST_(UN)?ASSIGNED$/.test(a.action)).map((a) => a.action), ['REQUEST_ASSIGNED', 'REQUEST_UNASSIGNED']);
});

// ---------- 58: an animal list after the request ----------
const animals = (n, prefix = 'A') => Array.from({ length: n }, (_, i) => ({ label: `${prefix}-${i + 1}`, sex: i % 2 ? 'M' : 'F', groupCode: i < n / 2 ? 'G1' : 'G2', strain: 'C57BL/6' }));

test('an animal list that arrives later updates the MHL numbers until necropsy starts; after that only the lab manager or a pathologist', () => {
  const t = fresh();
  const r = t.req('270102');
  const before = t.linesOf(r);
  const started = before.filter((s) => t.state.necropsies[s.id]);
  assert.equal(started.length, 1);
  const kept = { label: started[0].label, sex: started[0].sex };
  assert.match(t.fails('PUT', `/api/requests/${r.id}/animal-list`, { animals: animals(5) }), /5 animals and request 270102 has 6 MHL numbers/);
  const res = t.call('PUT', `/api/requests/${r.id}/animal-list`, { animals: animals(6), animalFile: 'brennan.xlsx' });
  assert.equal(res.changed, 5);
  assert.deepEqual(res.kept, [started[0].phl]);
  assert.match(res.warning, /Only the lab manager or a pathologist may change them/);
  const after = t.linesOf(t.req('270102'));
  after.forEach((s, i) => {
    if (s.id === started[0].id) assert.deepEqual({ label: s.label, sex: s.sex }, kept, 'necropsy started: details kept');
    else assert.deepEqual([s.label, s.strain], [`A-${i + 1}`, 'C57BL/6']);
  });
  assert.equal(t.req('270102').animalList.fileName, 'brennan.xlsx');
  // A pathologist's list updates them all.
  t.call('PUT', '/api/settings', { role: 'PATHOLOGIST' });
  assert.equal(t.call('PUT', `/api/requests/${r.id}/animal-list`, { animals: animals(6, 'B') }).changed, 6);
  assert.deepEqual(t.linesOf(t.req('270102')).map((s) => s.label), ['B-1', 'B-2', 'B-3', 'B-4', 'B-5', 'B-6']);
  assert.match(t.state.audit.filter((a) => a.action === 'ANIMAL_LIST_APPLIED').pop().detail, /after necropsy started, Pathologist/);
  assert.match(t.fails('PUT', '/api/settings', { role: 'BOSS' }), /Choose a role/);
  t.call('PUT', '/api/settings', { role: 'STAFF' });
  assert.equal(t.state.settings.role, undefined);
});

test('after necropsy starts, a group or sex can be changed only by the lab manager or a pathologist; a follow-on takes no list', () => {
  const t = fresh();
  const r = t.req('270100');   // no study, so its groups are set on the request
  const [s, other] = t.linesOf(r);
  t.state.necropsies[s.id] = { status: 'DRAFT', organs: [] };   // a necropsy started on the first
  t.call('PUT', `/api/requests/${r.id}/groups`, { groups: [{ code: 'G1' }, { code: 'G2' }], animals: [{ id: other.id, groupCode: 'G2' }] });
  assert.match(t.fails('PUT', `/api/requests/${r.id}/groups`, { groups: [{ code: 'G1' }, { code: 'G2' }], animals: [{ id: s.id, groupCode: 'G2' }] }), /Necropsy has started on/);
  assert.match(t.fails('PATCH', `/api/subjects/${s.id}`, { sex: 'M' }), /only the lab manager or a pathologist/);
  t.call('PUT', '/api/settings', { role: 'LAB_MANAGER' });
  t.call('PATCH', `/api/subjects/${s.id}`, { sex: 'M' });
  assert.match(t.state.audit.filter((a) => a.action === 'SUBJECT_EDITED').pop().detail, /after necropsy started \(Lab manager\)/);
  const fo = t.req('270097A');
  assert.match(t.fails('PUT', `/api/requests/${fo.id}/animal-list`, { animals: animals(6) }), /follow-on; apply the animal list to 270097/);
});

// ---------- 90: follow-ons ----------
test('any NAS request may pay for a follow-on, with a warning when it is another investigator\'s; only the first request\'s MHL numbers', () => {
  const t = fresh();
  const hn = t.req('270100');
  const ids = t.linesOf(hn).map((s) => s.id);
  const body = (nasId, subjectIds = ids) => ({ nasId, type: 'PATH-ONLY', followOf: hn.id, subjectIds, areas: ['PATHO'], lines: [{ section: 'PATH', code: 'PA001002', units: 1 }] });
  const other = t.state.nas.find((n) => n.requester.last === 'Abernathy');
  const res = t.call('POST', '/api/requests', body(other.id));
  assert.match(res.warning, /NAS# CS900471 is Abernathy.*'s, not Haddad.*'s/);
  assert.match(t.state.audit.filter((a) => a.action === 'FOLLOW_ON_CREATED').pop().detail, /not Haddad/);
  const own = t.call('POST', '/api/requests', body(hn.nasId));
  assert.equal(own.warning, '');
  const stranger = t.linesOf(t.req('270098'))[0].id;
  assert.match(t.fails('POST', '/api/requests', body(hn.nasId, [stranger])), /Only MHL numbers of request 270100/);
});

// ---------- 109 / 110: blocks as made, charged on leaving Embed ----------
test('blocks are charged as the necropsy made them, one first slide each (HP004001); extra slides stay the estimate\'s share', () => {
  const nec = { status: 'APPROVED', organs: [{ block: 1 }, { block: '1' }, { block: '2a' }, { block: '2A' }, { block: 3, notCollected: true }, { block: null }, { block: '' }] };
  assert.equal(WC.blocksMade(nec), 2, 'organs in the same block count once; uncollected or unblocked organs do not count');
  assert.equal(WC.blocksMade({ ...nec, status: 'DRAFT' }), null, 'a necropsy not yet approved falls back to the estimate');
  const items = priceList.items;
  const est = [{ section: 'MICROTOMY', code: 'HP004001', units: 36 }, { section: 'MICROTOMY', code: 'HP004002', units: 24 }];
  const lines = WC.workLines({ section: 'MICROTOMY', estimateLines: est, count: 12, index: 0, items, blocks: 9 });
  assert.deepEqual(lines.map((l) => [l.code, l.units, l.from]), [['HP004001', 9, 'blocks'], ['HP004002', 2, 'estimate']]);
  assert.equal(WC.workNote({ areaName: 'Microtomy', line: lines[0], count: 12 }), 'Moved on from Microtomy; one per block the necropsy made (9)');
  assert.deepEqual(WC.workLines({ section: 'MICROTOMY', estimateLines: est, count: 12, index: 0, items }).map((l) => l.units), [3, 2], 'no necropsy: the estimate\'s share');
  assert.deepEqual(WC.WORK_SECTIONS, { EMBED: 'TRIM_EMBED', MICRO: 'MICROTOMY', STAIN: 'STAIN' }, 'trim/embed is charged on leaving Embed, not Trim');
});

// ---------- from the review of batch 2 ----------
test('a left-out MHL number is not charged as samples move on; the stained ones share the lowered estimate', () => {
  const t = fresh();
  const r = t.req('270104');
  const w = t.state.ihcRequests.find((x) => x.id === r.webRequestId);
  const [first, second] = t.linesOf(r);
  t.call('PUT', `/api/ihc/requests/${w.id}/left-out`, { leftOut: [0] });
  for (const to of ['MICRO', 'STAIN', 'IMAGE']) t.call('POST', `/api/requests/${r.id}/move`, { to, subjectIds: [first.id, second.id] });
  const work = t.state.charges.filter((c) => c.requestId === r.id && c.workSection && c.status !== 'VOID');
  assert.ok(work.length > 0);
  assert.ok(work.every((c) => c.subjectId === second.id), 'only the stained MHL number is charged');
  // Leaving out one that has been charged says so.
  const res = t.call('PUT', `/api/ihc/requests/${w.id}/left-out`, { leftOut: [1] });
  assert.match(res.warning, new RegExp(`Work is already charged for ${second.phl}`));
});

test('a follow-on that trims and embeds is charged its estimate\'s share, not the first request\'s necropsy blocks again', () => {
  const t = fresh();
  const root = t.req('270097');
  const line = t.linesOf(root)[0];
  const nas = t.state.nas.find((n) => !n.closed && !n.requestId);
  const fo = t.call('POST', '/api/requests', { nasId: nas.id, type: 'TRM-HSTAIN', followOf: root.id, subjectIds: [line.id], areas: ['TRIMM', 'EMBED', 'MICRO', 'STAIN'],
    lines: [{ section: 'TRIM_EMBED', code: 'HP003003', units: 1 }, { section: 'MICROTOMY', code: 'HP004001', units: 1 }] });
  const foLine = t.state.subjects.find((s) => s.requestId === fo.id);
  for (const to of ['TRIMM', 'EMBED', 'MICRO', 'STAIN']) t.call('POST', `/api/requests/${fo.id}/move`, { to, subjectIds: [foLine.id] });
  const work = t.state.charges.filter((c) => c.requestId === fo.id && c.workSection);
  assert.deepEqual(work.map((c) => [c.code, c.units]).sort(), [['HP003003', 1], ['HP004001', 1]]);
});

test('a later animal list changes only what it has columns for; a group of one sex does not fill in a locked animal\'s sex', () => {
  const t = fresh();
  const r = t.req('270100');
  const [a, b] = t.linesOf(r);
  t.call('PUT', `/api/requests/${r.id}/groups`, { groups: [{ code: 'G1' }, { code: 'G2', sex: 'F' }], animals: t.linesOf(r).map((s, i) => ({ id: s.id, groupCode: i < 3 ? 'G1' : 'G2', sex: 'M' })) });
  t.call('PUT', `/api/requests/${r.id}/animal-list`, { animals: t.linesOf(r).map((s, i) => ({ label: `X${i + 1}` })), columns: ['label'] });
  const after = t.linesOf(t.req('270100'));
  assert.deepEqual(after.map((s) => [s.label, s.groupCode, s.sex]), after.map((s, i) => [`X${i + 1}`, i < 3 ? 'G1' : 'G2', 'M']), 'labels change; groups and sex stay');
  // A locked animal (necropsy started) with no sex is not given its group's sex by a staff save, and its group's case is no change.
  const s = t.linesOf(t.req('270100'))[3];
  s.sex = null;
  t.state.necropsies[s.id] = { status: 'DRAFT', organs: [] };
  t.call('PUT', `/api/requests/${r.id}/groups`, { groups: [{ code: 'G1' }, { code: 'G2', sex: 'F' }], animals: [{ id: s.id, groupCode: 'g2' }] });
  assert.equal(t.state.subjects.find((x) => x.id === s.id).sex, null);
  assert.ok(a && b);
});

test('the same investigator with or without a first name or middle initial is not warned about', () => {
  const t = fresh();
  const hn = t.req('270100');
  const nas = t.state.nas.find((n) => n.requester.last === 'Abernathy');
  nas.requester = { ...nas.requester, last: hn.pi.last, first: `${hn.pi.first} Q.` };
  const res = t.call('POST', '/api/requests', { nasId: nas.id, type: 'PATH-ONLY', followOf: hn.id, subjectIds: [t.linesOf(hn)[0].id], areas: ['PATHO'], lines: [{ section: 'PATH', code: 'PA001002', units: 1 }] });
  assert.equal(res.warning, '');
});
