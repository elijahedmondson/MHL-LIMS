// Tests for version 16 of the pilot (December 2026): numbers by contract year, one lab for requests, and PHL.exe's own
// code lists (request types, fixatives, species, tissue disposition), from the lab's answers and the FASDATA lookups.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createCore, emptyState, upgradeToV16 } from '../core/core.mjs';
import { seedState } from '../core/seed.mjs';
import { REQUEST_TYPES, DEFAULT_TYPE, OLD_TYPE_CODES, REQUEST_FIXATIVES, TISSUE_DISPOSITIONS, SPECIES, AREA_ORDER } from '../core/defs.mjs';
import * as N from '../core/nasimport.mjs';
import * as R from '../../tools/rules-reference/rules.mjs';
import { bundleModules } from '../build-standalone.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const lims = path.resolve(here, '..', '..');
const priceList = JSON.parse(readFileSync(path.join(lims, 'src', 'SeedData', 'price-list-CY2027.json'), 'utf8'));
const ihcCatalog = JSON.parse(readFileSync(path.join(lims, 'src', 'SeedData', 'ihc-assays.json'), 'utf8'));
const TODAY = '2026-12-15';
const seeded = seedState({ priceList, ihcCatalog, today: TODAY });

function fresh(state = structuredClone(seeded), clock = { day: TODAY }) {
  state.settings.initials = 'FE';
  const core = createCore({ state, priceList, ihcCatalog, clock: { today: () => clock.day, now: () => `${clock.day}T10:00:00` } });
  const call = (method, p, body = null, query = {}) => { const r = core.handle(method, p, query, body); if (r.status !== 200) throw new Error(`${method} ${p}: ${r.json?.error}`); return r.file || r.json; };
  const fails = (method, p, body = null, query = {}) => { const r = core.handle(method, p, query, body); assert.notEqual(r.status, 200, `${method} ${p} should fail`); return r.json.error; };
  return { state, core, call, fails, clock };
}
const freeNas = (state) => state.nas.find((n) => !n.closed && !n.requestId);
const make = (t, extra = {}) => t.call('POST', '/api/requests', { nasId: freeNas(t.state).id, type: 'TRM-HSTAIN', n: 2, species: 'MOUSE', study: { mode: 'none' },
  lines: [{ section: 'MICROTOMY', code: 'HP004001', units: 2 }], ...extra });

// ---------- contract year ----------
test('the contract year starts on 31 August, with PHL.exe\'s own dates where they differ (CY2024 ran to 27 September 2024)', () => {
  const cy = (d) => R.contractYear(d);
  assert.deepEqual(['2026-08-30', '2026-08-31', '2026-12-15', '2027-08-30', '2027-08-31'].map(cy), [2026, 2027, 2027, 2027, 2028]);
  assert.deepEqual(['2024-09-27', '2024-09-28', '2005-09-30', '2005-10-01', '1993-04-22'].map(cy), [2024, 2025, 2005, 2006, 1993]);
  assert.equal(R.contractYY('2026-12-15'), '27');
  assert.equal(R.contractYY('2099-09-01'), '00');
  assert.throws(() => R.contractYear('15/12/2026'), /Not a date/);
  assert.equal(R.formatRequestNumber('HP', '2026-08-30', 7), '260007');
  assert.equal(R.formatRequestNumber('HP', '2026-08-31', 7), '270007');
  assert.deepEqual(R.formatPhlNumbers(1, 2, 'YearPrefixed', '2026-09-01'), ['27000001', '27000002']);
  assert.deepEqual(R.formatPhlNumbers(1, 1, 'Sequential', '2026-09-01'), ['00000001']);
  // Every year in the table follows the one before it, with no gap.
  for (let i = 1; i < R.CONTRACT_YEARS.length; i++) {
    const [a, b] = [R.CONTRACT_YEARS[i - 1], R.CONTRACT_YEARS[i]];
    assert.equal(b.year, a.year + 1);
    const next = new Date(`${a.end}T12:00:00Z`); next.setUTCDate(next.getUTCDate() + 1);
    assert.equal(next.toISOString().slice(0, 10), b.start, `${b.year} starts the day after ${a.year} ends`);
  }
});

test('requests made on 30 and 31 August 2026 take contract years 26 and 27, each with its own counters', () => {
  const t = fresh(seedState({ priceList, ihcCatalog, today: '2026-08-30' }), { day: '2026-08-30' });
  const before = make(t);
  assert.match(before.number, /^26\d{4}$/);
  t.clock.day = '2026-08-31';
  const after = make(t);
  assert.equal(after.number, '270001', 'contract year 27 has nothing yet, so it starts at one');
  assert.deepEqual(after.phls, ['27000001', '27000002']);
  assert.equal(t.call('GET', '/api/requests/next-number', null, { type: 'TRM-HSTAIN' }).number, '270002');
  assert.equal(t.call('GET', '/api/meta').contractYear, 2027);
});

test('the seed numbers by contract year: in December 2026 its requests are 27xxxx and its MHL numbers 27000xxx', () => {
  assert.ok(seeded.requests.every((r) => /^27\d{4}[A-Z]?$/.test(r.number)));
  assert.ok(seeded.subjects.every((s) => /^27\d{6}$/.test(s.phl)));
  // Its slide images still land on the MHL numbers they were made for, whatever the year.
  assert.ok(seeded.wsi.images.some((i) => i.fileName === '27000325-S01.svs' && i.status === 'MATCHED'));
  assert.ok(seeded.wsi.images.some((i) => i.fileName === '27000312_Scan1.qptiff' && i.status === 'MATCHED'));
});

test('the seed works on any day, even when its 60 days cross 31 August', () => {
  for (const today of ['2026-09-15', '2027-09-05', '2027-09-15', '2027-10-24', '2028-01-10']) {
    const s = seedState({ priceList, ihcCatalog, today });
    assert.ok(s.requests.length > 10, today);
    assert.equal(s.wsi.images.filter((i) => i.status === 'UNMATCHED').length, 1, `${today}: only Slide_0017 waits to be matched`);
  }
});

// ---------- one lab for requests ----------
test('every request is the MHL lab\'s; pathology charges go in the HP batch and a PA batch is refused', () => {
  const t = fresh();
  assert.ok(Object.values(REQUEST_TYPES).every((d) => d.lab === 'HP'));
  assert.ok(t.state.requests.every((r) => r.lab === 'HP'));
  const had = t.state.requests.find((r) => r.type === 'PATH-ONLY');
  const c = t.call('POST', `/api/requests/${had.id}/charges`, { section: 'PATH', code: 'PA001002', units: 4 }).charge;
  t.call('POST', `/api/charges/${c.id}/approve`, {});
  const p = t.call('GET', '/api/billing/preview', null, { lab: 'HP', start: '2026-12-01', end: TODAY });
  assert.ok(p.lines.some((l) => l.id === c.id), 'the PA001002 line is in the HP preview');
  assert.match(p.file, new RegExp(`^${R.transId('HP', had.number)},.*PA001002`, 'm'), 'and in the HP extract, under the HP letter');
  assert.match(t.fails('GET', '/api/billing/preview', null, { lab: 'PA', start: '2026-12-01', end: TODAY }), /pathology charges go in the HP batch/);
  // The rules: a line goes by its request's lab when it has one, by its code otherwise.
  const batch = { lab: 'HP', periodStart: '2026-12-01', periodEnd: '2026-12-31' };
  const line = { status: 'APPROVED', date: '2026-12-10', code: 'PA001002' };
  assert.equal(R.isEligible(batch, { ...line, lab: 'HP' }), true);
  assert.equal(R.isEligible(batch, line), false);
  assert.equal(R.isEligible({ ...batch, lab: 'PA' }, line), true);
});

// ---------- PHL.exe's code lists ----------
test('the request types are PHL.exe\'s 22 active ones plus Xenium, each with real areas and priced plan codes', () => {
  const phlTypes = ['BLOOD', 'IMAGE-WSI', 'LABOR', 'MCRT-MOLEC', 'MCRT-ONLY', 'MCRT-PATH', 'MCRT-STAIN', 'NEC-BLOCK', 'NEC-HSTAIN', 'NEC-MCRT', 'NEC-MOLEC',
    'NEC-PATH', 'NEC-TISSUE', 'PATH-ONLY', 'STAIN-ONLY', 'STAIN-PATH', 'TECH-DEV', 'TRM-BLOCK', 'TRM-HSTAIN', 'TRM-MCRT', 'TRM-MOLEC', 'TRM-PATH'];
  assert.deepEqual(Object.keys(REQUEST_TYPES).filter((k) => REQUEST_TYPES[k].phl).sort(), phlTypes);
  assert.equal(REQUEST_TYPES.XENIUM.phl, null);
  const codes = new Set(priceList.items.filter((i) => i.price != null).map((i) => i.code));
  for (const [k, d] of Object.entries(REQUEST_TYPES)) {
    assert.ok(d.areas.every((a) => AREA_ORDER.includes(a) && a !== 'ENTRY' && a !== 'QC-PA'), k);
    assert.deepEqual(d.areas, AREA_ORDER.filter((a) => d.areas.includes(a)), `${k}: areas in the order work moves`);
    assert.ok(d.plan.every(([, code]) => codes.has(code)), `${k}: every plan code is priced`);
    assert.ok(d.days > 0, k);
    if (d.ihc) assert.ok(['BLOCK', 'SLIDES', 'FIXED'].includes(d.sample), k);
  }
  assert.ok(REQUEST_TYPES[DEFAULT_TYPE].areas.includes('NECRO'));
  assert.ok(Object.values(OLD_TYPE_CODES).every((k) => REQUEST_TYPES[k]));
  assert.deepEqual([N.guessType('Necropsy of 12 GEMM mice'), N.guessType('IHC on FFPE blocks'), N.guessType('Whole-slide scanning'), N.guessType('H&E histology'), N.guessType('CBC on 10 rats')],
    ['NEC-PATH', 'MCRT-STAIN', 'IMAGE-WSI', 'TRM-HSTAIN', 'BLOOD']);
});

test('fixatives, species and tissue disposition come from PHL.exe\'s lists; a request is checked against them', () => {
  assert.deepEqual(REQUEST_FIXATIVES.map(([c]) => c).sort(), ['10%NBF', '4%PFA', '70%ETOH', 'BOU', 'CAR', 'HISTOCHO', 'MULTI', 'NONE', 'OTHER', 'TEL', 'UNKNOWN', 'ZINCFORM']);
  assert.deepEqual(TISSUE_DISPOSITIONS.map(([c]) => c), ['RTRN', 'DISC']);
  const phlSpecies = Object.values(SPECIES).map((s) => s.phl).filter(Boolean).sort();
  assert.deepEqual(phlSpecies, ['AGM', 'BLT', 'CAT', 'DOG', 'FISH', 'FROG', 'HUMAN', 'LION', 'MUS', 'MUS X DOG', 'MUS X HUM', 'PIG', 'PM', 'PT', 'RAB', 'RAT', 'RM', 'SM', 'WOODCHUCK']);
  assert.equal(SPECIES.ORGANOID.restricted, true, 'organoid lines are kept like human material');
  const t = fresh();
  const r = make(t, { fixative: 'NONE', tissueDisp: 'disc', species: 'DOG' });
  const saved = t.state.requests.find((x) => x.number === r.number);
  assert.deepEqual([saved.fixative, saved.tissueDisp, saved.species, saved.lab], ['NONE', 'DISC', 'DOG', 'HP']);
  assert.match(t.fails('POST', '/api/requests', { nasId: freeNas(t.state).id, type: 'TRM-HSTAIN', n: 1, species: 'MOUSE', fixative: 'FRESH', lines: [{ section: 'MICROTOMY', code: 'HP004001', units: 1 }] }), /fixative from the list/);
  assert.match(t.fails('POST', '/api/requests', { nasId: freeNas(t.state).id, type: 'TRM-HSTAIN', n: 1, species: 'MOUSE', tissueDisp: 'KEEP', lines: [{ section: 'MICROTOMY', code: 'HP004001', units: 1 }] }), /RTRN.*DISC/);
  const m = t.call('GET', '/api/meta');
  assert.equal(m.defaultType, DEFAULT_TYPE);
  assert.equal(m.requestFixatives.length, 12);
  assert.equal(m.tissueDispositions.length, 2);
});

test('a type whose areas include necropsy starts a new study; an IHC type starts its stains step on the material it names', () => {
  const t = fresh();
  const r = t.call('POST', '/api/requests', { nasId: freeNas(t.state).id, type: 'NEC-BLOCK', n: 1, species: 'MOUSE',
    study: { mode: 'new', zap: 'ZAP9001', title: 'Blocks only' }, lines: [{ section: 'NECRO', code: 'HP002001', units: 1 }] });
  const saved = t.state.requests.find((x) => x.number === r.number);
  assert.deepEqual(saved.areas, ['NECRO', 'TRIMM', 'EMBED']);
  assert.equal(t.state.studies.find((s) => s.id === saved.studyId).necropsyProtocolId, 1, 'a necropsy type takes the first necropsy protocol');
  const views = readFileSync(path.join(here, '..', 'web', 'views', 'intake.js'), 'utf8');
  assert.ok(!/'MOLEC'|'NECRO-FULL'/.test(views), 'the wizard asks the type, not a code');
  assert.ok(views.includes('isIhcType(') && views.includes('meta.tissueDispositions'));
});

// ---------- upgrade ----------
test('saved data from version 15 upgrades: PHL.exe type codes, NONE for FRESH, and the PA lab\'s requests become MHL\'s', () => {
  const old = structuredClone(seeded);
  old.version = 15;
  const back = Object.fromEntries(Object.entries(OLD_TYPE_CODES).map(([a, b]) => [b, a]));
  for (const r of old.requests) r.type = back[r.type] || 'NECRO-FULL';
  for (const n of old.nas) if (n.type) n.type = back[n.type] || 'HISTO';
  for (const e of old.estimates) if (e.type) e.type = back[e.type] || 'MOLEC';
  const had = old.requests.find((r) => r.pi.last === 'Haddad'); had.lab = 'PA';
  const nak = old.requests.find((r) => r.pi.last === 'Nakamura'); nak.fixative = 'FRESH'; nak.tissueDisp = 'RETURN';
  const est = old.estimates.find((e) => e.type); est.fixative = 'FRESH';
  const nasFresh = old.nas.find((n) => !n.requestId); nasFresh.fixative = 'FRESH';
  // A PA request that kept "PA" because an HP request had its six digits now shares that request's billing trans ID.
  const twin = structuredClone(had); twin.id = 990101; const rivera = old.requests.find((r) => r.pi.last === 'Rivera'); twin.number = `PA${rivera.number}`; old.requests.push(twin);
  const t = fresh(old);
  assert.equal(old.version, 16);
  assert.ok(old.requests.every((r) => REQUEST_TYPES[r.type]));
  assert.ok(old.nas.every((n) => !n.type || REQUEST_TYPES[n.type]));
  assert.ok(old.estimates.every((e) => !e.type || REQUEST_TYPES[e.type]));
  assert.equal(old.requests.find((r) => r.pi.last === 'Okafor').type, 'NEC-PATH');
  assert.deepEqual([had.lab, had.type, had.number], ['HP', 'PATH-ONLY', seeded.requests.find((r) => r.id === had.id).number], 'it keeps its number');
  assert.deepEqual([nak.type, nak.fixative, nak.tissueDisp, est.fixative, nasFresh.fixative], ['TRM-HSTAIN', 'NONE', 'RTRN', 'NONE', 'NONE']);
  const note = old.audit.find((a) => a.action === 'LAB_MERGED').detail;
  assert.match(note, new RegExp(`${had.number}, PA${rivera.number} moved from the PA lab to MHL`));
  assert.match(note, new RegExp(`share a billing trans ID.*PA${rivera.number} and ${rivera.number} \\(both ${R.transId('HP', rivera.number)}\\)`));
  assert.equal(upgradeToV16(old), false);
  // It works afterwards: its pages open and a new request takes the contract year.
  assert.ok(t.call('GET', `/api/requests/${had.id}`).request.typeName);
  assert.match(make(t).number, /^27\d{4}$/);
  assert.equal(emptyState(TODAY).version, 16);
});

// ---------- Zaphod ----------
test('the Zaphod import flags Np, HN and Hx diagnoses as neoplasms (organ involvement stays a hematopoietic neoplasm)', () => {
  const t = fresh();
  const text = JSON.stringify({ exportedAt: TODAY, database: 'ZAPHOD', necropsyProtocols: [], trimProtocols: [], dictionaries: {
    organs: [{ OrganID: 1, Organ: 'Spleen' }, { OrganID: 2, Organ: 'Hematopoietic Neoplasm' }, { OrganID: 3, Organ: 'Liver' }],
    diagnoses: [
      { DiagnosisID: 1, OrganID: 2, Diagnosis: 'Lymphoma, lymphoblastic, T-cell', Code: 'HN' },
      { DiagnosisID: 2, OrganID: 1, Diagnosis: 'Hematopoietic neoplasm, test', Code: 'Hx' },
      { DiagnosisID: 3, OrganID: 3, Diagnosis: 'Hepatocellular adenoma, test', Code: 'Np' },
      { DiagnosisID: 4, OrganID: 3, Diagnosis: 'Hepatocellular vacuolation, test', Code: 'Gr' },
      { DiagnosisID: 5, OrganID: 3, Diagnosis: 'Pigment, test', Code: '  ' },
    ] } });
  t.call('POST', '/api/protocols/import', { format: 'zaphod', text, options: { dictionaries: true } });
  const flag = (term) => t.state.library.diagnoses.find((d) => d.term === term)?.neoplasm;
  assert.deepEqual(['Lymphoma, lymphoblastic, T-cell', 'Hematopoietic neoplasm, test', 'Hepatocellular adenoma, test', 'Hepatocellular vacuolation, test', 'Pigment, test'].map(flag),
    [true, true, true, false, false]);
});

// ---------- standalone ----------
test('the standalone bundle carries the contract year and the new lists', () => {
  const src = bundleModules();
  assert.ok(src.includes('CONTRACT_YEARS') && src.includes('TISSUE_DISPOSITIONS') && src.includes("'NEC-PATH'"));
});
