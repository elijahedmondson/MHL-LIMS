// Tests for the lab's sixth batch of answers to the open questions (16 December 2026): the antibody diluent recorded on
// each protocol (39), how an estimate was accepted (50), and the antibodies used, with RRIDs, on the reports
// investigators get (60). Questions 25, 75, 77, 79, 83 and 89 needed no change; 101 (the HPA normal tissue file) is the last test.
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

test('the antibody diluent is recorded on the protocol and printed on the bench worksheet', () => {
  const t = fresh();
  const r = t.req('270104');
  const w = t.state.ihcRequests.find((x) => x.id === r.webRequestId);
  const st = w.stains.find((s) => s.assayId);
  t.call('PATCH', `/api/ihc/assays/${st.assayId}`, { diluent: 'Bond Primary Antibody Diluent' });
  assert.equal(t.state.assays.find((a) => a.id === st.assayId).diluent, 'Bond Primary Antibody Diluent');
  assert.match(t.state.audit.filter((a) => a.action === 'ASSAY_EDITED').pop().detail, /Antibody diluent: \(blank\) → Bond Primary Antibody Diluent/);
  // A stain added now carries it in its snapshot (stains already ordered keep the protocol as it was).
  const other = t.state.assays.find((a) => a.status === 'Active' && a.plex === 1 && !a.components && a.kind === 'IHC' && a.id !== st.assayId);
  t.call('PATCH', `/api/ihc/assays/${other.id}`, { diluent: 'Antibody diluent (Dako S0809)' });
  t.call('PUT', `/api/ihc/requests/${w.id}/stains`, { stains: [...w.stains.map((s) => (s.assayId ? { assayId: s.assayId, chromogen: s.chromogen } : { newAntibody: s.newAntibody, chromogen: s.chromogen })), { assayId: other.id }], reason: 'Add a stain' });
  const ws = t.call('GET', `/api/requests/${r.id}/ihc`);
  assert.equal(ws.stains.find((s) => s.assayId === other.id).protocol.diluent, 'Antibody diluent (Dako S0809)');
});

test('accepting an estimate records how, when and from whom (until investigators accept in the portal)', () => {
  const t = fresh();
  const draft = { investigator: { last: 'Okoro', first: 'Femi', inst: 'NCI', email: 'femi.okoro@example.org' }, title: 'Pilot', species: 'MOUSE', type: 'TRM-HSTAIN', n: 2,
    phases: [{ name: 'Work', lines: [{ section: 'TRIM_EMBED', code: 'HP003003', units: 2 }] }] };
  const { id } = t.call('POST', '/api/estimates', draft);
  t.call('POST', `/api/estimates/${id}/send`);
  assert.match(t.fails('POST', `/api/estimates/${id}/accept`, { via: 'Fax' }), /How it was accepted/);
  assert.match(t.fails('POST', `/api/estimates/${id}/accept`, { on: '2027-01-01' }), /not valid/);
  t.call('POST', `/api/estimates/${id}/accept`, { via: 'Email reply', on: TODAY, from: 'Femi Okoro', note: 'Phase 1 only' });
  const e = t.state.estimates.find((x) => x.id === id);
  assert.deepEqual(e.acceptance, { via: 'Email reply', on: TODAY, from: 'Femi Okoro', note: 'Phase 1 only' });
  assert.match(t.state.audit.filter((a) => a.action === 'ESTIMATE_ACCEPTED').pop().detail, /email reply on 2026-12-16 from Femi Okoro\. Phase 1 only$/);
  // With no details, an email reply today.
  const second = t.call('POST', '/api/estimates', draft).id;
  t.call('POST', `/api/estimates/${second}/send`);
  t.call('POST', `/api/estimates/${second}/accept`, {});
  assert.deepEqual(t.state.estimates.find((x) => x.id === second).acceptance, { via: 'Email reply', on: TODAY, from: '', note: '' });
});

test('the pathology reports list the antibodies used, with clone, source and RRID, ready for a methods section', () => {
  const t = fresh();
  const fo = t.req('270097A');   // Ki-67 on six of Okafor's mice
  const w = t.state.ihcRequests.find((x) => x.id === fo.webRequestId);
  const st = w.stains.find((s) => s.assayId);
  const a = t.state.assays.find((x) => x.id === st.assayId);
  a.rrid = 'AB_2890610';
  const animal = t.state.subjects.find((s) => s.id === t.linesOf(fo)[0].originId);
  assert.ok(!t.call('GET', `/api/reports/${animal.id}`).pathology.antibodies.length, 'not listed until the IHC work is done');
  w.workStatus = 'Done';
  const rep = t.call('GET', `/api/reports/${animal.id}`).pathology;
  const ab = rep.antibodies.find((x) => x.name === a.name);
  assert.ok(ab, 'the antibody on the animal\'s follow-on IHC order');
  assert.deepEqual([ab.manufacturer, ab.catalog, ab.rrid], [a.manufacturer, a.catalog, 'AB_2890610']);
  const study = t.state.studies.find((s) => s.zap === 'ZAP2215');
  assert.ok(t.call('GET', `/api/studies/${study.id}/report/pathology`).antibodies.some((x) => x.name === a.name && x.rrid === 'AB_2890610'));
  // As ordered: a later change to the catalog's dilution does not change the report.
  const dil = ab.dilution;
  a.dilution = '1:999';
  assert.equal(t.call('GET', `/api/reports/${animal.id}`).pathology.antibodies.find((x) => x.name === a.name).dilution, dil);
  // An animal left out on the worksheet is not listed.
  const line = t.linesOf(fo)[0];
  const idx = w.samples.findIndex((_, i) => (t.linesOf(fo).find((x) => x.sampleIndex === i) || t.linesOf(fo)[i])?.id === line.id);
  w.samples[idx].leftOut = true;
  assert.ok(!t.call('GET', `/api/reports/${animal.id}`).pathology.antibodies.some((x) => x.name === a.name));
  // An animal with no IHC order lists none.
  const plain = t.linesOf(t.req('270100'))[0];
  assert.deepEqual(t.call('GET', `/api/reports/${plain.id}`).pathology?.antibodies || [], []);
});

test('an acceptance that came before the estimate expired can be recorded after; impossible dates are refused', () => {
  const t = fresh();
  const draft = { investigator: { last: 'Okoro', first: 'Femi', inst: 'NCI', email: 'femi.okoro@example.org' }, title: 'Pilot', species: 'MOUSE', type: 'TRM-HSTAIN', n: 1,
    phases: [{ name: 'Work', lines: [{ section: 'TRIM_EMBED', code: 'HP003003', units: 1 }] }] };
  const { id } = t.call('POST', '/api/estimates', draft);
  t.call('POST', `/api/estimates/${id}/send`);
  const e = t.state.estimates.find((x) => x.id === id);
  Object.assign(e, { sentOn: '2026-08-01', validUntil: '2026-10-30' });   // sent in August, expired in October
  assert.match(t.fails('POST', `/api/estimates/${id}/accept`, { on: '2026-11-05' }), /expired on 2026-10-30/);
  assert.match(t.fails('POST', `/api/estimates/${id}/accept`, { on: '2026-09-31' }), /not valid/);
  t.call('POST', `/api/estimates/${id}/accept`, { on: '2026-10-20', from: 'Femi Okoro' });
  assert.equal(t.state.estimates.find((x) => x.id === id).acceptance.on, '2026-10-20');
});

// ---------- 101: the HPA normal tissue file ----------
test('the HPA 26 normal tissue file (normal_ihc_data.tsv, with an IHC tissue name column) is read, and older saved data takes the shipped one', async () => {
  const OUT = await import('../core/outside.mjs');
  const r = OUT.hpaReader({ wanted: ['CD38'], wantedTissue: ['CD38'] });
  for (const l of ['Gene\tGene name\tTissue\tIHC tissue name\tCell type\tLevel\tReliability',
    'ENSG00000004468\tCD38\tLymph node\tLymph node\tnon-germinal center cells\tHigh\tEnhanced',
    'ENSG00000004468\tCD38\tTonsil\tTonsil\tgerminal center cells\tMedium\tEnhanced',
    'ENSG00000004468\tCD38\tLiver\tLiver\thepatocytes\tNot detected\tEnhanced',
    'ENSG00000000003\tTSPAN6\tAdrenal gland\tAdrenal gland\tglandular cells\tLow\tApproved']) r.line(l);
  const res = r.result();
  assert.equal(res.kind, 'tissue');
  assert.deepEqual(res.tissue.map((x) => [x.gene, x.rows.map((y) => `${y.tissue}: ${y.level}`)]), [['CD38', ['Lymph node: High', 'Tonsil: Medium']]]);
  // Saved data that took the shipped gene summary before the tissue file shipped takes it on the next load.
  const shipped = JSON.parse(readFileSync(path.join(lims, 'src', 'SeedData', 'outside-sources.json'), 'utf8'));
  const catalog = { ...ihcCatalog, outsideData: shipped };
  const state = seedState({ priceList, ihcCatalog: catalog, today: TODAY });
  createCore({ state, priceList, ihcCatalog: catalog, clock: { today: () => TODAY, now: () => `${TODAY}T10:00:00` } });
  assert.equal(state.outside.hpa.tissue?.file, 'normal_ihc_data.tsv');
  const old = structuredClone(state);
  old.outside.hpa.tissue = null; old.outside.hpa.tissueByGene = {};
  createCore({ state: old, priceList, ihcCatalog: catalog, clock: { today: () => TODAY, now: () => `${TODAY}T10:00:00` } });
  assert.equal(Object.keys(old.outside.hpa.tissueByGene).length, shipped.tissue.length);
  // Cleared by staff: not brought back.
  const cleared = structuredClone(state);
  cleared.outside.hpa = { version: '', summary: null, tissue: null, genes: {}, tissueByGene: {} };
  createCore({ state: cleared, priceList, ihcCatalog: catalog, clock: { today: () => TODAY, now: () => `${TODAY}T10:00:00` } });
  assert.equal(cleared.outside.hpa.tissue, null);
});
