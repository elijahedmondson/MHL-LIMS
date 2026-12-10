// Tests for the IHC module: reading the export, the converted catalog, pricing rules, IHC requests ordered with a new
// request (the investigator web form was taken out in version 10) and the catalog.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createCore, emptyState, upgradeToV10 } from '../core/core.mjs';
import { seedState } from '../core/seed.mjs';
import * as IHC from '../core/ihc.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const seedDir = path.join(here, '..', '..', 'src', 'SeedData');
const priceList = JSON.parse(readFileSync(path.join(seedDir, 'price-list-CY2027.json'), 'utf8'));
const ihcCatalog = JSON.parse(readFileSync(path.join(seedDir, 'ihc-assays.json'), 'utf8'));
const TODAY = '2026-11-04';

function setup() {
  const state = seedState({ priceList, ihcCatalog, today: TODAY });
  const clock = { day: TODAY, today: () => clock.day, now: () => `${clock.day}T10:00:00` };
  const core = createCore({ state, priceList, ihcCatalog, clock });
  state.settings.initials = 'TE';
  const call = (method, p, body = null, query = {}) => core.handle(method, p, query, body);
  const ok = (method, p, body, query) => { const r = call(method, p, body, query); assert.equal(r.status, 200, `${method} ${p}: ${r.json?.error}`); return r.json ?? r.file; };
  const err = (method, p, body, query) => { const r = call(method, p, body, query); assert.notEqual(r.status, 200, `${method} ${p} should fail`); return r.json.error; };
  const find = (pred) => state.assays.find((a) => a.status === 'Active' && pred(a));
  return { state, core, clock, call, ok, err, find };
}

test('Excel repairs: dilutions stored as times, names stored as dates', () => {
  assert.deepEqual(IHC.decodeExcelDilution('0.111111111'), { value: '1:100', recovered: true, stored: '0.111111111' });
  assert.equal(IHC.decodeExcelDilution('0.736111111').value, '1:1000');
  assert.equal(IHC.decodeExcelDilution('2.819444444').value, '1:4000');
  assert.deepEqual(IHC.decodeExcelDilution('1:50 ON4C'), { value: '1:50 ON4C', recovered: false });
  assert.equal(IHC.decodeExcelDilution('N/A').recovered, false);
  assert.equal(IHC.fixExcelDateName('4-Oct').value, 'Oct-4');
  assert.equal(IHC.fixExcelDateName('Bcl-2').recovered, false);
});

test('CSV parsing handles quotes, doubled quotes and CRLF', () => {
  assert.deepEqual(IHC.parseCsv('a,"b, c","say ""hi"""\r\nd,,e\r\n'), [['a', 'b, c', 'say "hi"'], ['d', '', 'e']]);
});

test('species, fixative and kind are read from free text', () => {
  assert.deepEqual(IHC.speciesTags('Human, Hu Xg in Mice').tags, ['Human', 'Human xenograft']);
  assert.deepEqual(IHC.speciesTags('Mouse; Hu Xg in mice').tags, ['Mouse', 'Human xenograft']);
  assert.deepEqual(IHC.speciesTags('Hu in Rabbit'), { tags: [], other: ['hu in rabbit'] });
  assert.deepEqual(IHC.fixativeTags('FRESH/ FROZEN/ ACETONE'), ['Frozen']);
  assert.deepEqual(IHC.fixativeTags('4% PFA to Sucrose to OCT'), ['PFA', 'Frozen']);
  assert.deepEqual(IHC.fixativeTags('Methanol'), ['Methanol']);
  assert.deepEqual(IHC.fixativeTags('10% NBF, ETOH'), ['NBF', 'Ethanol']);
  assert.equal(IHC.classify({ name: 'Triplex CK19 + CD8 + CD4', kit: 'Bond Polymer Refine, OPALs 690, 520, 570' }).plex, 3);
  assert.deepEqual(IHC.classify({ name: '6-plex CD4+CD8+FOXP3+PDL1+PD1+CD45', kit: 'Bond Polymer Refine Detection Kit' }).kind, 'Opal');
  assert.equal(IHC.classify({ name: 'GFAP', kit: 'NGS/ 2Ab Goat a/Rabbit Alexa 488' }).kind, 'IF');
  assert.equal(IHC.classify({ name: 'ApopTag (Tunel)', kit: 'ApopTag Kit' }).kind, 'TUNEL');
  assert.deepEqual(IHC.classify({ name: 'CD8', kit: 'Bond Polymer Refine Kit' }), { kind: 'IHC', plex: 1, chromogen: 'DAB', platform: 'Leica Bond' });
});

test('the converted catalog keeps every protocol and records what was repaired', () => {
  const a = ihcCatalog.assays;
  assert.equal(ihcCatalog.counts.protocols, 756);
  assert.equal(a.filter((x) => !x.components).length, 756);
  assert.equal(a.filter((x) => x.components).length, ihcCatalog.counts.doubleStainEntries);
  // The saved request form shows CD8, Abcam ab101500, at 1:100; the export had stored 0.111111111.
  const cd8 = a.find((x) => x.name === 'CD8' && x.catalog.startsWith('ab101500') && x.kind === 'IHC' && x.fixative === '10% NBF');
  assert.equal(cd8.dilution, '1:100');
  assert.equal(cd8.repairs.dilution, '0.111111111');
  assert.ok(a.some((x) => x.name === 'Oct-4' && x.flags.includes('name-recovered')));
  assert.equal(a.filter((x) => x.status === 'Duplicate').length, ihcCatalog.counts.duplicates);
  const pair = a.find((x) => x.name === 'Double stain: CD3 + CD45R/B220');
  assert.ok(pair, 'the CD3 / CD45R double stain becomes one entry');
  assert.equal(pair.components.length, 2);
  assert.ok(a.every((x) => typeof x.id === 'number' && x.name));
  assert.equal(new Set(a.map((x) => x.id)).size, a.length);
});

test('pricing an IHC request', () => {
  const ihc = { kind: 'IHC', plex: 1 }; const opal3 = { kind: 'Opal', plex: 3 };
  const lookup = (id) => ({ 1: ihc, 2: opal3 }[id]);
  const est = IHC.estimateIhc({
    samples: [{ type: 'FIXED' }, { type: 'BLOCK' }, { type: 'SLIDES' }], he: { on: true, perBlock: 1 }, unstained: { on: true, perBlock: 2 },
    stains: [{ assayId: 1 }, { assayId: 2 }], scan: { x20: true },
  }, lookup);
  const units = Object.fromEntries(est.lines.map((l) => [l.code, l.units]));
  // FIXED and BLOCK: 1 H&E + 2 unstained + 2 stains = 5 slides each; SLIDES: 3 slides (no unstained), no cutting.
  assert.deepEqual(units, { HP003003: 1, HP004001: 2, HP004002: 8, HP005003: 3, HP006004: 3, HP006011: 3, HP001006: 6, HP001009: 3 });
  assert.ok(est.assumptions.some((a) => /Unstained slides cannot be cut/.test(a)));
  const neu = IHC.estimateIhc({ samples: [{ type: 'FROZEN' }], stains: [{ newAntibody: { name: 'X', supplied: true } }] }, lookup);
  assert.deepEqual(Object.fromEntries(neu.lines.map((l) => [l.code, l.units])), { HP003005: 1, HP004001: 1, HP006005: 1, HP009002: 8 });
  assert.deepEqual(IHC.ihcAreas({ samples: [{ type: 'BLOCK' }], scan: {} }), ['MICRO', 'STAIN']);
});

test('the IHC web form is gone: an IHC request is ordered with a new request, priced and checked the same way', () => {
  const { ok, err, find, state, call } = setup();
  const any = state.ihcRequests[0].id;
  for (const [m, p] of [['POST', '/api/ihc/requests'], ['POST', '/api/ihc/estimate'], ['POST', `/api/ihc/requests/${any}/accept`], ['POST', `/api/ihc/requests/${any}/decline`]]) {
    assert.equal(call(m, p, {}).status, 404, `${m} ${p} is gone`);
  }
  assert.ok(state.ihcRequests.length >= 3);
  assert.ok(state.ihcRequests.every((w) => w.status === 'Accepted' && w.source === 'NEW_REQUEST' && w.requestId), 'every seeded IHC request was ordered with a new request');
  assert.equal(ok('GET', '/api/meta').ihc.waiting, undefined, 'nothing waits for review');
  const cd8 = find((a) => a.name === 'CD8' && a.kind === 'IHC' && a.catalog.startsWith('ab101500'));
  const ihc = { tissue: 'Liver', sampleType: 'FIXED', addOn: false, he: { on: false, perBlock: 1 }, unstained: { on: false, perBlock: 1 }, scan: { x20: false, x40: false }, stains: [{ assayId: cd8.id }] };
  const est = ok('POST', '/api/requests/ihc-estimate', { n: 2, species: 'MOUSE', fixative: '10%NBF', ihc });
  assert.ok(est.estimate.total > 0);
  assert.ok(est.warnings.some((w) => /listed for Human, not mouse/.test(w)));
  const nas = state.nas.find((n) => n.requester.last === 'Abernathy');
  const before = state.ihcRequests.length;
  const body = (extra) => ({ nasId: nas.id, type: 'MOLEC', n: 2, species: 'MOUSE', fixative: '10%NBF', study: { mode: 'none' }, areas: est.estimate.areas, lines: est.estimate.lines, ihc, ...extra });
  const res = ok('POST', '/api/requests', body());
  assert.match(res.ihcNumber, /^MH26-\d{4}$/);
  assert.equal(state.ihcRequests.length, before + 1);
  const w = state.ihcRequests.at(-1);
  assert.deepEqual([w.status, w.source, w.requestId, w.number], ['Accepted', 'NEW_REQUEST', res.id, res.ihcNumber]);
  assert.equal(w.stains[0].snapshot.dilution, cd8.dilution, 'the protocol is kept as ordered');
  assert.equal(ok('GET', `/api/requests/${res.id}`).ihcOrder.number, res.ihcNumber);
  // A retired protocol, or a new antibody with no manufacturer, is refused and nothing is created.
  const dup = find((a) => a.status === 'Active' && a.id !== cd8.id);
  ok('POST', `/api/ihc/assays/${dup.id}/retire`, { reason: 'test' });
  const count = state.requests.length;
  assert.match(err('POST', '/api/requests', body({ ihc: { ...ihc, stains: [{ assayId: dup.id }] } })), /retired/);
  assert.match(err('POST', '/api/requests', body({ ihc: { ...ihc, stains: [{ newAntibody: { name: 'XYZ' } }] } })), /manufacturer of XYZ/);
  assert.equal(state.requests.length, count);
});

test('the IHC worksheet lists every block and stain; a request saved without a NAS request can have one linked later', () => {
  const { ok, err, state } = setup();
  const w = state.ihcRequests.find((x) => x.requester.last === 'Varga');
  const r = state.requests.find((x) => x.id === w.requestId);
  const sheet = ok('GET', `/api/requests/${r.id}/ihc`);
  assert.deepEqual(sheet.blocks.map((b) => b.phl), state.subjects.filter((s) => s.requestId === r.id).map((s) => s.phl).sort());
  assert.deepEqual(sheet.stains.map((s) => s.assayId), w.stains.map((s) => s.assayId));
  const plain = state.requests.find((x) => !x.webRequestId);
  assert.match(err('GET', `/api/requests/${plain.id}/ihc`), /has no IHC order/);
  // Requests accepted from the old web form could be made before their NAS request; one can still be linked.
  r.nasId = null;
  const nas = state.nas.find((n) => !n.requestId);
  ok('POST', `/api/requests/${r.id}/nas`, { nasId: nas.id });
  assert.equal(state.requests.find((x) => x.id === r.id).nasId, nas.id);
  assert.match(err('POST', `/api/requests/${r.id}/nas`, { nasId: nas.id }), /already has a NAS request/);
});

test('catalog: search with fit, edit, check, retire and add', () => {
  const { ok, err, state, find } = setup();
  const res = ok('GET', '/api/ihc/assays', null, { q: 'cd8', fitSpecies: 'Mouse', fitFixative: '10% NBF', fitTypes: 'FIXED' });
  assert.ok(res.total > 5);
  assert.deepEqual(res.assays[0].fit, [], 'assays that fit a mouse NBF sample come first');
  assert.notEqual(res.assays[0].name, 'CD86');
  assert.ok(res.assays.some((a) => a.fit.length));

  const flagged = find((a) => a.flags.includes('dilution-recovered'));
  ok('PATCH', `/api/ihc/assays/${flagged.id}`, { dilution: `${flagged.dilution} 60'` });
  const a1 = state.assays.find((a) => a.id === flagged.id);
  assert.ok(!a1.flags.includes('dilution-recovered'), 'editing the dilution counts as checking it');
  assert.match(state.audit.at(-1).detail, /Dilution and time: .* → .*60'/);

  const other = find((a) => a.flags.includes('dilution-recovered'));
  ok('POST', `/api/ihc/assays/${other.id}/check`, {});
  assert.deepEqual(state.assays.find((a) => a.id === other.id).flags, []);
  assert.match(err('POST', `/api/ihc/assays/${other.id}/check`, {}), /Nothing/);

  assert.match(err('POST', `/api/ihc/assays/${other.id}/retire`, {}), /reason/);
  ok('POST', `/api/ihc/assays/${other.id}/retire`, { reason: 'Replaced by a new clone' });
  assert.equal(ok('GET', '/api/ihc/assays', null, { q: `#${other.id}` }).total, 0, 'retired assays are hidden by default');
  ok('POST', `/api/ihc/assays/${other.id}/restore`, {});

  const added = ok('POST', '/api/ihc/assays', { name: 'Duplex FOO + BAR', kit: 'Bond Polymer Refine, OPAL 520; OPAL 690', species: 'Mouse', fixative: '10% NBF' });
  const a2 = state.assays.find((a) => a.id === added.id);
  assert.equal(a2.kind, 'Opal');
  assert.equal(a2.plex, 2);
  assert.deepEqual(a2.speciesTags, ['Mouse']);
  assert.match(err('POST', '/api/ihc/assays', { name: '' }), /antibody name/);
  const detail = ok('GET', `/api/ihc/assays/${a1.id}`);
  assert.ok(detail.history.length >= 1);
});

test('search finds an IHC request by its number, and antibodies', () => {
  const { ok, state } = setup();
  const w = state.ihcRequests.find((x) => x.requester.last === 'Ferreira');
  const hits = ok('GET', '/api/search', null, { q: w.number }).hits;
  assert.ok(hits.some((h) => h.id === w.requestId && h.href === `#/request/${w.requestId}` && h.matched === `IHC request ${w.number}`));
  assert.ok(hits.every((h) => h.href.startsWith('#/request/')), 'IHC requests are found through their LIMS request');
  const s = ok('GET', '/api/search', null, { q: 'ab101500' });
  assert.ok(s.assays.count >= 2);
});

test('data saved before the IHC module gets the catalog on start-up', () => {
  const old = emptyState(TODAY);
  delete old.assays; delete old.ihcRequests; delete old.pathology; delete old.pathAssign; old.version = 1;
  let saved = 0;
  const core = createCore({ state: old, priceList, ihcCatalog, clock: { today: () => TODAY, now: () => `${TODAY}T09:00:00` }, save: () => { saved++; } });
  assert.equal(old.assays.length, ihcCatalog.assays.length);
  assert.deepEqual(old.ihcRequests, []);
  assert.equal(old.version, 12);   // every later upgrade runs too
  assert.deepEqual(old.pathology, {});
  assert.equal(saved, 10);   // the catalog, the pathology module, and the version-5, 6, 7, 8, 9, 10, 11 and 12 stamps
  assert.equal(core.handle('GET', '/api/meta').json.ihc.catalog.entries, ihcCatalog.assays.length);
});

test('saved data from version 9 upgrades: web-form requests waiting for review or declined are removed; accepted ones stay', () => {
  const { state } = setup();
  const old = structuredClone(state);
  delete old.calendar; old.version = 9;
  const accepted = old.ihcRequests[0];
  delete accepted.source;   // as if accepted from the web form
  old.ihcRequests.push({ ...structuredClone(accepted), id: 99001, number: 'MH26-0901', status: 'Submitted', requestId: null },
    { ...structuredClone(accepted), id: 99002, number: 'MH26-0902', status: 'Declined', requestId: null, declineReason: 'Send fixed tissue.' });
  const core = createCore({ state: old, priceList, ihcCatalog, clock: { today: () => TODAY, now: () => `${TODAY}T09:00:00` } });
  assert.equal(old.version, 12);
  assert.deepEqual(old.calendar, { people: [], events: [] });
  assert.deepEqual(old.ihcRequests.map((w) => w.number), state.ihcRequests.map((w) => w.number));
  const note = old.audit.at(-1);
  assert.deepEqual([note.action, note.by, note.at], ['IHC_WEB_REMOVED', 'UPGRADE', `${TODAY}T09:00:00`]);
  assert.match(note.detail, /removed MH26-0901 \(submitted, Varga, Eszter\), MH26-0902 \(declined, Varga, Eszter\)$/);
  // They are kept, read-only, and listed under Molecular so nobody loses track of them.
  assert.deepEqual(old.ihcRequestsRemoved.map((w) => w.number), ['MH26-0901', 'MH26-0902']);
  assert.deepEqual(core.handle('GET', '/api/ihc/requests').json.removed.map((w) => [w.number, w.status, w.investigator]), [['MH26-0901', 'Submitted', 'Varga, Eszter'], ['MH26-0902', 'Declined', 'Varga, Eszter']]);
  assert.equal(upgradeToV10(old), false);
  // The accepted one is still worked under Molecular and says where it came from.
  assert.equal(core.handle('GET', '/api/ihc/requests').json.requests.find((r) => r.id === accepted.id).source, 'WEB');
  assert.equal(core.handle('GET', `/api/requests/${accepted.requestId}`).json.ihcOrder.fromWebForm, true);
  // Data with nothing to remove upgrades without a note.
  const clean = structuredClone(state);
  delete clean.calendar; clean.version = 9;
  const notes = clean.audit.length;
  createCore({ state: clean, priceList, ihcCatalog, clock: { today: () => TODAY, now: () => `${TODAY}T09:00:00` } });
  assert.deepEqual([clean.version, clean.audit.length], [12, notes]);
});
