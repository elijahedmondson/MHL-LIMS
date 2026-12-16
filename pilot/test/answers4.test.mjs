// Tests for the lab's fourth batch of answers to the open questions (16 December 2026): STAT without a surcharge but
// with an earlier due date (4), image analysis and cytology review as PA001004 at one per 6 slides (5, 32), IHC scores
// on pathology reports (26), Dunnett's test against a chosen control group (55), and scan charges proposed from the
// slide images (78). Question 18 needed no change (Opal panels already use HP006009 to HP006014 by marker count).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createCore } from '../core/core.mjs';
import { seedState } from '../core/seed.mjs';
import * as S from '../core/stats.mjs';
import * as IHC from '../core/ihc.mjs';
import * as PATH from '../core/pathology.mjs';
import { REQUEST_TYPES } from '../core/defs.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const lims = path.resolve(here, '..', '..');
const priceList = JSON.parse(readFileSync(path.join(lims, 'src', 'SeedData', 'price-list-CY2027.json'), 'utf8'));
const ihcCatalog = JSON.parse(readFileSync(path.join(lims, 'src', 'SeedData', 'ihc-assays.json'), 'utf8'));
const TODAY = '2026-12-16';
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
const L = (section, code, units) => ({ section, code, units });
const freeNas = (t) => t.state.nas.find((n) => !n.closed && !n.requestId);

// ---------- 4 ----------
test('STAT has no surcharge: it halves the turnaround for the due date, and the due date can be changed with a reason', () => {
  const t = fresh();
  const make = (priority) => t.call('POST', '/api/requests', { nasId: freeNas(t).id, type: 'TRM-HSTAIN', n: 1, species: 'MOUSE', study: { mode: 'none' }, priority, lines: [L('TRIM_EMBED', 'HP003003', 1)] });
  const days = REQUEST_TYPES['TRM-HSTAIN'].days;
  const made = make('S');
  const stat = t.state.requests.find((r) => r.id === made.id);
  const addDays = (d, n) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
  assert.equal(stat.due, addDays(TODAY, Math.max(1, Math.ceil(days / 2))));
  assert.ok(!t.state.charges.some((c) => c.requestId === stat.id), 'no surcharge');
  assert.match(t.fails('PUT', `/api/requests/${stat.id}/due`, { due: '2026-12-01' }), /before the request was received/);
  t.call('PUT', `/api/requests/${stat.id}/due`, { due: '2026-12-18', reason: 'Agreed with the investigator' });
  assert.equal(t.state.requests.find((r) => r.id === stat.id).due, '2026-12-18');
  assert.match(t.state.audit.filter((a) => a.action === 'REQUEST_DUE_CHANGED').pop().detail, /→ 2026-12-18\. Agreed with the investigator/);
  const est = IHC.estimateIhc({ samples: [{ type: 'FIXED' }], stains: [], he: { on: true, perBlock: 1 }, unstained: { on: false }, scan: {}, importance: 'STAT' }, () => null);
  assert.ok(est.assumptions.some((a) => /no STAT surcharge/.test(a)));
});

// ---------- 5 ----------
test('image analysis by a pathologist is PA001004, one per 6 slides by default (7 slides is 2), or the units charged', () => {
  const t = fresh();
  const r = t.req('270097');
  assert.deepEqual([PATH.reviewUnits(1), PATH.reviewUnits(6), PATH.reviewUnits(7), PATH.reviewUnits(12)], [1, 1, 2, 2]);
  const a = t.call('POST', `/api/requests/${r.id}/image-analysis`, { slides: 7, note: 'Ki-67 percent positive' });
  assert.deepEqual([a.charge.code, a.charge.units, a.charge.review], ['PA001004', 2, 'IMAGE_ANALYSIS']);
  assert.match(a.charge.note, /^Image analysis, 7 slides: Ki-67 percent positive$/);
  const b = t.call('POST', `/api/requests/${r.id}/image-analysis`, { slides: 3, units: 2, note: 'Two stains on each' });
  assert.match(b.charge.note, /2 units charged, not the usual 1/);
  assert.match(t.fails('POST', `/api/requests/${r.id}/image-analysis`, { slides: 0 }), /slides analyzed/);
  t.state.requests.find((x) => x.id === r.id).chargeType = 'N';
  assert.match(t.fails('POST', `/api/requests/${r.id}/image-analysis`, { slides: 6 }), /not charged/);
});

// ---------- 32 ----------
test('cytology review is PA001004 at one per 6 cytology slides signed out on the request', () => {
  const t = fresh();
  const r = t.req('270102');
  const lines = t.linesOf(r);
  t.state.settings.role = 'PATHOLOGIST';   // a pathologist signs out cytology (question 32)
  const sign = (subjectId, slides = 1) => {
    const { id } = t.call('POST', '/api/bloodwork/cytology', { subjectId, specimen: 'Blood smear' });
    t.call('PUT', `/api/bloodwork/cytology/${id}`, { slides, interpretation: 'Within normal limits' });
    t.call('POST', `/api/bloodwork/cytology/${id}/sign`, {});
  };
  const review = () => t.state.charges.filter((c) => c.requestId === r.id && c.review === 'CYTOLOGY' && c.status !== 'VOID').reduce((a, c) => a + c.units, 0);
  sign(lines[0].id);
  assert.equal(review(), 1);
  for (let i = 1; i < 6; i++) sign(lines[i].id);
  assert.equal(review(), 1, 'six slides: still one unit');
  sign(lines[0].id, 2);
  assert.equal(review(), 2, 'eight slides: two');
  assert.match(t.fails('PUT', `/api/bloodwork/cytology/${t.state.bloodwork.cytology.at(-1).id}`, { slides: 0 }), /signed|whole number/);
});

// ---------- 26 ----------
test('IHC scores go on the pathology case beside the diagnoses, checked by method, and onto the report', () => {
  const t = fresh();
  const s = t.linesOf(t.req('270097')).find((x) => t.state.pathology[x.id]?.status === 'DRAFT');
  const c = t.call('GET', `/api/pathology/${s.id}`);
  assert.deepEqual(c.scoreMethods.map(([k]) => k), ['H_SCORE', 'PERCENT', 'INTENSITY']);
  const put = (stainScores) => t.call('PUT', `/api/pathology/${s.id}`, { ...c.case, stainScores });
  assert.match(t.fails('PUT', `/api/pathology/${s.id}`, { ...c.case, stainScores: [{ stain: 'Ki-67', method: 'H_SCORE', score: '310' }] }), /0 to 300/);
  assert.match(t.fails('PUT', `/api/pathology/${s.id}`, { ...c.case, stainScores: [{ stain: 'Ki-67', method: 'PERCENT', score: '120' }] }), /0 to 100/);
  assert.match(t.fails('PUT', `/api/pathology/${s.id}`, { ...c.case, stainScores: [{ stain: 'Ki-67', method: 'INTENSITY', score: '4+' }] }), /0, 1\+, 2\+ or 3\+/);
  assert.match(t.fails('PUT', `/api/pathology/${s.id}`, { ...c.case, stainScores: [{ stain: '', method: 'H_SCORE', score: '50' }] }), /needs the stain/);
  const saved = put([{ stain: 'Ki-67', method: 'PERCENT', score: '35%' }, { stain: 'CD3', tissue: 'Spleen', method: 'INTENSITY', score: '2' }, { stain: 'F4/80', method: 'H_SCORE', score: '' }]);
  assert.deepEqual(saved.case.stainScores.map((x) => [x.stain, x.method, x.score]), [['Ki-67', 'PERCENT', '35'], ['CD3', 'INTENSITY', '2+'], ['F4/80', 'H_SCORE', '']]);
  assert.ok(saved.problems.some((p) => /give the H-score for F4\/80/.test(p)), 'a row with no score must be scored or removed before sign-out');
  put(saved.case.stainScores.slice(0, 2));
  const rep = t.call('GET', `/api/reports/${s.id}`).pathology;
  assert.deepEqual(rep.stainScores.map((x) => x.text), ['35% (positive)', '2+ (Intensity)']);
  assert.equal(PATH.scoreText({ method: 'H_SCORE', score: '120' }), '120 (H-score)');
});

// ---------- 55 ----------
test('Dunnett\'s test matches published critical values, and compares groups with the control group chosen on the study', () => {
  const l = Math.SQRT1_2;   // equal group sizes
  assert.ok(Math.abs(S.dunnettProbability(2.54, [l, l, l], 20) - 0.95) < 0.001, '3 groups v control, 20 df: 2.54');
  assert.ok(Math.abs(S.dunnettProbability(3.62, [l, l, l, l, l], 5) - 0.95) < 0.001, '5 groups, 5 df: 3.62');
  assert.ok(Math.abs(S.dunnettProbability(2.228, [l], 10) - 0.95) < 0.001, 'one group is Student\'s t');
  const res = S.dunnett([[1, 2, 3, 2], [3, 4, 5, 4], [2, 3, 2, 3]], 0);
  assert.equal(res[0], null);
  assert.ok(res[1].p < 0.01 && res[2].p > 0.05);
  const t = fresh();
  const st = t.state.studies.find((x) => x.zap === 'ZAP2215');
  const d = t.call('GET', `/api/studies/${st.id}`);
  assert.equal(d.control, st.groups[0].code, 'the first group by default');
  const bw = d.absolute.find((x) => x.label === 'Body weight');
  assert.equal(bw.groups.find((g) => g.code === d.control).p, null);
  assert.ok(bw.groups.filter((g) => g.code !== d.control).every((g) => g.p == null || (g.p >= 0 && g.p <= 1)));
  const other = st.groups[1].code;
  assert.match(t.fails('PUT', `/api/studies/${st.id}/control`, { group: 'NOPE' }), /not one of the study's groups/);
  t.call('PUT', `/api/studies/${st.id}/control`, { group: other });
  const d2 = t.call('GET', `/api/studies/${st.id}`);
  assert.equal(d2.control, other);
  assert.equal(d2.absolute.find((x) => x.label === 'Body weight').groups.find((g) => g.code === other).p, null);
  assert.equal(t.call('GET', `/api/studies/${st.id}/report/pathology`).reference, other, 'incidence is compared with the control too');
});

// ---------- 78 ----------
test('scan charges are proposed from the slide images (a rescan counted once) and added when staff approve them', () => {
  const t = fresh();
  const { id } = t.call('POST', '/api/requests', { nasId: freeNas(t).id, type: 'IMAGE-WSI', n: 2, species: 'MOUSE', study: { mode: 'none' }, lines: [L('IMAGE', 'HP001007', 1)] });
  const [a, b] = t.linesOf({ id });
  const file = (name, phl, slide) => ({ fileName: name, path: `S:\\Scans\\${name}`, format: 'SVS', model: 'GT450', modelStated: true, sizeBytes: 1, scannedOn: TODAY, scannedAt: '10:00', mag: 40,
    serial: 'SS45001', barcode: `${phl}-B1-S${slide}`, internalName: name, hasLabel: true, hasMacro: true });
  t.call('POST', '/api/wsi/import', { source: 'folder', label: 'GT 450', files: [file('a1.svs', a.phl, '001'), file('a1-rescan.svs', a.phl, '001'), file('a2.svs', a.phl, '002'), file('b1.svs', b.phl, '001')] });
  const sum = t.call('GET', `/api/requests/${id}`).scanSummary;
  assert.deepEqual(sum.map((x) => [x.code, x.images, x.slides, x.charged, x.proposed]), [['HP001007', 4, 3, 0, 3]]);
  const res = t.call('POST', `/api/requests/${id}/scan-charges`, { codes: ['HP001007'] });
  assert.deepEqual(res.charges.map((c) => [c.code, c.units, c.subjectId, c.scanProposal]), [['HP001007', 3, null, true]]);
  assert.match(t.fails('POST', `/api/requests/${id}/scan-charges`, { codes: [] }), /Tick the scan charges/);
  assert.match(t.fails('POST', `/api/requests/${id}/scan-charges`, { codes: ['HP001007'] }), /every slide imaged is charged already/);
  assert.equal(t.state.charges.find((c) => c.scanProposal).sourceType, 'MANUAL', 'approved by staff, not anyone\'s work in productivity');
});

// ---------- from the review of batch 4 ----------
test('a voided cytology review stays void; image analysis is credited to the pathologist; the control group must have animals', () => {
  const t = fresh();
  const r = t.req('270102');
  const lines = t.linesOf(r);
  t.state.settings.role = 'PATHOLOGIST';   // a pathologist signs out cytology (question 32)
  const sign = (subjectId) => { const { id } = t.call('POST', '/api/bloodwork/cytology', { subjectId, specimen: 'Blood smear' }); t.call('PUT', `/api/bloodwork/cytology/${id}`, { interpretation: 'WNL' }); t.call('POST', `/api/bloodwork/cytology/${id}/sign`, {}); };
  sign(lines[0].id);
  const first = t.state.charges.find((c) => c.requestId === r.id && c.review === 'CYTOLOGY');
  t.call('POST', `/api/charges/${first.id}/void`, { reason: 'Not billed for this study' });
  sign(lines[1].id);
  assert.equal(t.state.charges.filter((c) => c.requestId === r.id && c.review === 'CYTOLOGY' && c.status !== 'VOID').length, 0, 'the void stands');
  const ia = t.call('POST', `/api/requests/${r.id}/image-analysis`, { slides: 6, pathologist: 'km' });
  assert.equal(ia.charge.doneBy, 'KM');
  const st = t.state.studies.find((x) => x.zap === 'ZAP2215');
  t.call('PUT', `/api/studies/${st.id}/groups`, { groups: [...st.groups, { code: 'G9', name: 'Spare' }] });
  assert.match(t.fails('PUT', `/api/studies/${st.id}/control`, { group: 'G9' }), /has no animals/);
});

test('Dunnett\'s test: accurate with one degree of freedom, and no test when nothing varies', () => {
  assert.ok(Math.abs(S.dunnettProbability(12.706, [Math.SQRT1_2], 1) - 0.95) < 0.001);
  assert.deepEqual(S.dunnett([[1, 1], [2, 2]], 0), [null, null]);
});
