// Tests for version 13 of the pilot (December 2026, the lab's three requests): necropsy protocols say what else is
// collected at necropsy (bloodwork with its tubes, tail snip, cytology, biohazard disposal); the protocol can be
// downloaded as a PDF for the investigator (with no libraries: core/pdfwrite.mjs); and MHL request numbers lose the
// "HP" in front, MHL numbers the letter after the digits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createCore, upgradeToV13 } from '../core/core.mjs';
import { seedState } from '../core/seed.mjs';
import * as PROT from '../core/protocols.mjs';
import { PdfDoc, winAnsi, wrapText, textWidth, pdfFileName } from '../core/pdfwrite.mjs';
import { bundleModules, LOADER } from '../build-standalone.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const lims = path.resolve(here, '..', '..');
const priceList = JSON.parse(readFileSync(path.join(lims, 'src', 'SeedData', 'price-list-CY2027.json'), 'utf8'));
const ihcCatalog = JSON.parse(readFileSync(path.join(lims, 'src', 'SeedData', 'ihc-assays.json'), 'utf8'));
const TODAY = '2026-12-10';
const seeded = seedState({ priceList, ihcCatalog, today: TODAY });

function fresh(state = structuredClone(seeded)) {
  state.settings.initials = 'FE';
  const core = createCore({ state, priceList, ihcCatalog, clock: { today: () => TODAY, now: () => `${TODAY}T10:00:00` } });
  const call = (method, p, body = null, query = {}) => { const r = core.handle(method, p, query, body); if (r.status !== 200) throw new Error(`${method} ${p}: ${r.json?.error}`); return r.file || r.json; };
  const fails = (method, p, body = null, query = {}) => { const r = core.handle(method, p, query, body); assert.notEqual(r.status, 200, `${p} should fail`); return r.json.error; };
  return { state, core, call, fails };
}

// The text a PDF shows: every string drawn with Tj, unescaped (octal escapes are WinAnsi, the same as Latin-1 here).
function pdfText(pdf) {
  return [...pdf.matchAll(/\(((?:\\.|[^\\)])*)\) Tj/g)].map((m) => m[1].replace(/\\([0-7]{3}|.)/g, (_, e) => (e.length === 3 ? String.fromCharCode(parseInt(e, 8)) : e))).join('\n');
}
// A PDF's structure: ASCII only, every object where the cross-reference table says, and its page count.
function checkPdf(pdf) {
  assert.ok(pdf.startsWith('%PDF-1.4\n') && pdf.endsWith('%%EOF\n'));
  assert.ok(!/[^\x00-\x7f]/.test(pdf), 'the file is plain ASCII');
  const xrefAt = Number(pdf.match(/startxref\n(\d+)\n%%EOF\n$/)[1]);
  assert.ok(pdf.slice(xrefAt).startsWith('xref\n'));
  const offsets = [...pdf.slice(xrefAt).matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
  offsets.forEach((o, i) => assert.ok(pdf.slice(o).startsWith(`${i + 1} 0 obj\n`), `object ${i + 1} is where the table says`));
  for (const m of pdf.matchAll(/<< \/Length (\d+) >>\nstream\n/g)) assert.equal(pdf.slice(m.index + m[0].length + Number(m[1]), m.index + m[0].length + Number(m[1]) + 10), '\nendstream');
  return Number(pdf.match(/\/Type \/Pages \/Kids \[[^\]]*\] \/Count (\d+)/)[1]);
}

// ---------- collections ----------
test('a necropsy protocol saves its collections: bloodwork tests with their tubes, tail snip, cytology and biohazard disposal', () => {
  const { state, call, fails } = fresh();
  const p0 = call('GET', '/api/protocols/necropsy/2').protocol;
  assert.deepEqual(p0.collections, PROT.collectionsOf({}), 'nothing ticked by default, with the default tubes');
  assert.deepEqual([p0.collections.cbcTube, p0.collections.chemistryTube], ['EDTA (purple top)', 'Heparin (green top)']);
  const d = call('PUT', '/api/protocols/necropsy/2', { collections: { cbc: true, chemistry: true, chemistryTube: '  Lithium heparin (green top) ', otherBlood: true, otherBloodTest: 'Plasma for PK',
    otherBloodTube: 'K2EDTA', tailSnip: true, cytology: 1, biohazard: 'yes', junk: 'x' } });
  assert.deepEqual(d.protocol.collections, { cbc: true, cbcTube: 'EDTA (purple top)', chemistry: true, chemistryTube: 'Lithium heparin (green top)', otherBlood: true,
    otherBloodTest: 'Plasma for PK', otherBloodTube: 'K2EDTA', tailSnip: true, cytology: true, biohazard: true });
  assert.equal(d.protocol.approved, false, 'a change takes the approval away');
  assert.equal(PROT.collectionsText(d.protocol.collections), 'CBC: EDTA (purple top); Plasma chemistry: Lithium heparin (green top); Plasma for PK: K2EDTA; Tail snip (for genotyping); Cytology; Biohazard disposal');
  // Other bloodwork needs a test name before the protocol can be approved.
  call('PUT', '/api/protocols/necropsy/2', { collections: { ...d.protocol.collections, otherBloodTest: '' } });
  assert.match(fails('POST', '/api/protocols/necropsy/2/approve', {}), /Name the other bloodwork test/);
  // A copy keeps them; a new protocol starts with none.
  call('PUT', '/api/protocols/necropsy/2', { collections: d.protocol.collections });
  const copy = call('POST', '/api/protocols/necropsy', { copyFrom: 2, name: 'Copy with collections' });
  assert.equal(state.protocols.necropsy.find((p) => p.id === copy.id).collections.tailSnip, true);
  const blank = call('POST', '/api/protocols/necropsy', { name: 'Blank one' });
  assert.equal(state.protocols.necropsy.find((p) => p.id === blank.id).collections.cbc, false);
  // The seed ticks Brennan's protocol (Lung perfusion); the full necropsy, which requests with no study fall back to, has none.
  const lung = state.protocols.necropsy.find((p) => p.name === 'Lung perfusion');
  assert.deepEqual(['cbc', 'chemistry', 'tailSnip', 'biohazard'].map((k) => lung.collections[k]), [true, true, true, false]);
  assert.equal(lung.approved, true);
  assert.ok(Object.entries(state.protocols.necropsy.find((p) => p.id === 1).collections).every(([k, v]) => typeof v !== 'boolean' || v === false));
  // A partial change keeps the rest; "false" and "0" are not ticked.
  const merged = call('PUT', `/api/protocols/necropsy/${lung.id}`, { collections: { biohazard: true, cytology: 'false', tailSnip: '0' } }).protocol.collections;
  assert.deepEqual([merged.cbc, merged.chemistry, merged.biohazard, merged.cytology, merged.tailSnip], [true, true, true, false, false]);
});

test('a necropsy started from the protocol shows what to collect and starts with Blood collection and Biohazard disposal ticked', () => {
  const { state, call } = fresh();
  const study = state.studies.find((s) => s.zap === 'ZAP2231');
  call('PUT', `/api/protocols/necropsy/${study.necropsyProtocolId}`, { collections: { cbc: false, chemistry: true, tailSnip: true, biohazard: true } });
  const subject = state.subjects.find((s) => s.studyId === study.id && !state.necropsies[s.id]);
  const d = call('GET', `/api/necropsy/${subject.id}`);
  assert.deepEqual([d.necropsy.extras.bloodCollection, d.necropsy.extras.biohazard, d.necropsy.extras.terminalBleed], [true, true, false]);
  assert.deepEqual([d.protocol.collections.chemistry, d.protocol.collections.tailSnip, d.protocol.collections.cbc], [true, true, false]);
  // Staff can untick them: what is saved wins.
  const saved = call('PUT', `/api/necropsy/${subject.id}`, { ...d.necropsy, extras: { ...d.necropsy.extras, biohazard: false } }).necropsy;
  assert.equal(saved.extras.biohazard, false);
  assert.equal(call('GET', `/api/necropsy/${subject.id}`).necropsy.extras.biohazard, false);
  // The study page lists them.
  assert.equal(PROT.collectionsText(call('GET', `/api/studies/${study.id}`).protocol.collections), 'Plasma chemistry: Heparin (green top); Tail snip (for genotyping); Biohazard disposal');
});

test('a Zaphod import that replaces a protocol keeps the collections ticked in the LIMS', () => {
  const { state, call } = fresh();
  const text = readFileSync(path.join(here, '..', 'samples', 'zaphod', 'zaphod-export-sample.json'), 'utf8');
  call('POST', '/api/protocols/import', { format: 'zaphod', text });
  const p = state.protocols.necropsy.find((x) => x.source === 'zaphod');
  assert.deepEqual(p.collections, PROT.collectionsOf({}));
  call('PUT', `/api/protocols/necropsy/${p.id}`, { collections: { cbc: true, tailSnip: true } });
  call('POST', '/api/protocols/import', { format: 'zaphod', text });
  assert.deepEqual([p.collections.cbc, p.collections.tailSnip], [true, true]);
});

// ---------- the PDF ----------
test('the protocol PDF is a valid file with the protocol, its collections as boxes, the trim protocol and the review box', () => {
  const { state, call, fails } = fresh();
  call('PUT', '/api/protocols/necropsy/1', { instructions: 'Weigh mouse. Freeze plasma for the investigator (µL noted). Femur ≥ 2 cm.', collections: { cbc: true, chemistry: true, tailSnip: true } });
  const f = call('GET', '/api/protocols/necropsy/1/pdf');
  assert.deepEqual([f.name, f.type], ['Necropsy protocol Mouse full necropsy standard.pdf', 'application/pdf']);
  const pages = checkPdf(f.content);
  assert.ok(pages >= 2);
  const t = pdfText(f.content);
  for (const s of ['Molecular Histopathology Laboratory (MHL)', 'Necropsy protocol', 'Draft, not yet approved', 'Collected at necropsy', 'Weigh the animal', 'CBC', 'Tube: EDTA (purple top)',
    'Plasma chemistry', 'Tube: Heparin (green top)', 'Tail snip (for genotyping)', 'Cytology', 'Biohazard disposal', 'Trim protocol: Mouse full necropsy (standard)', 'Investigator review',
    'Approved as written', `Page 1 of ${pages}`, 'Made 10 December 2026 by FE', 'Freeze plasma for the investigator (µL noted). Femur >= 2 cm.', 'Femur and bone marrow', 'Brain']) {
    assert.ok(t.includes(s), s);
  }
  // Ticked boxes are drawn with a cross: CBC, chemistry, tail snip and weigh the animal ticked, the rest of the collections empty.
  assert.ok(/\/F2 [\d.]+ Tf [^\n]*\(CBC\) Tj/.test(f.content), 'a ticked item is in bold');
  assert.ok(/\/F1 [\d.]+ Tf [^\n]*\(Cytology\) Tj/.test(f.content), 'an empty one is not');
  // Without a trim protocol, or with another one; an approved protocol is not a draft.
  assert.ok(!pdfText(call('GET', '/api/protocols/necropsy/1/pdf', null, { trim: 'none' }).content).includes('Trim protocol:'));
  call('POST', '/api/protocols/necropsy/1/approve', {});
  const approved = pdfText(call('GET', '/api/protocols/necropsy/1/pdf', null, { trim: '2' }).content);
  assert.ok(approved.includes(`Trim protocol: ${state.protocols.trim.find((x) => x.id === 2).name}`) && approved.includes('Approved 10 December 2026') && !approved.includes('Draft'));
  assert.match(fails('GET', '/api/protocols/necropsy/999/pdf'), /not found/);
  assert.match(fails('GET', '/api/protocols/necropsy/1/pdf', null, { trim: '999' }), /not found/);
  // The protocol page offers the trim protocol of the same name.
  assert.equal(call('GET', '/api/protocols/necropsy/1').suggestedTrimId, 1);
});

test('a study\'s protocol PDF adds the study, its investigator, requests and groups', () => {
  const { state, call } = fresh();
  const s = state.studies.find((x) => x.zap === 'ZAP2215');
  const f = call('GET', `/api/studies/${s.id}/protocol.pdf`);
  assert.equal(f.name, 'ZAP2215 necropsy protocol.pdf');
  checkPdf(f.content);
  const t = pdfText(f.content);
  const reqs = state.requests.filter((r) => r.studyId === s.id).map((r) => r.number);
  for (const x of [`ZAP2215: ${s.title}`, 'Okafor, Adaeze', s.acuc, reqs.join(', '), 'Groups', ...s.groups.map((g) => g.code), ...s.groups.map((g) => g.treatment)]) assert.ok(t.includes(x), x);
  assert.ok(reqs.every((n) => /^\d{6}[A-Z]?$/.test(n)), 'request numbers without HP (a follow-on with its letter)');
});

test('the PDF writer: WinAnsi text, word wrap, tables that repeat their header on a new page, and safe file names', () => {
  assert.deepEqual(winAnsi('µ° – é'), [181, 176, 32, 150, 32, 233]);
  assert.deepEqual(String.fromCharCode(...winAnsi('≥ → ✓ α ğ 中')), '>= -> x alpha g ?');
  assert.equal(textWidth('Hello', 10), 22.78);
  assert.equal(textWidth('Hello', 10, true), 24.45);   // H 722 + e 556 + l 278 + l 278 + o 611
  const lines = wrapText('Weigh liver; freeze a portion of the upper right liver lobe; fix remaining liver in NBF.', 120, 10);
  assert.ok(lines.length > 1 && lines.every((l) => textWidth(l, 10) <= 120));
  assert.deepEqual(wrapText('a\n\nb', 100, 10), ['a', '', 'b']);
  assert.ok(wrapText('x'.repeat(200), 50, 10).every((l) => textWidth(l, 10) <= 50), 'a word longer than the line is cut');
  const doc = new PdfDoc({ title: 'T', createdAt: '2026-12-10T10:00:00', footer: (d, i, n) => d.drawText(`p${i}/${n}`, 50, 770) });
  doc.table([{ title: 'Organ' }, { title: 'Weigh', align: 'center' }], Array.from({ length: 120 }, (_, i) => [`Organ ${i} (a) \\ b`, { check: i % 2 === 0 }]));
  const pdf = doc.toString();
  const pages = checkPdf(pdf);
  assert.ok(pages >= 3);
  assert.equal(pdfText(pdf).split('\n').filter((x) => x === 'Organ').length, pages, 'the header row on every page');
  assert.ok(pdfText(pdf).includes('Organ 7 (a) \\ b') && pdfText(pdf).includes(`p${pages}/${pages}`));
  assert.match(pdf, /\/CreationDate \(D:20261210100000\)/);
  assert.equal(pdfFileName('ZAP2215: Brennan/Ødegård "x" protocol'), 'ZAP2215 Brennan degard x protocol.pdf');
  assert.equal(pdfFileName(''), 'document.pdf');
});

// ---------- numbers ----------
test('new MHL requests are numbered without HP, MHL numbers without a letter; HP typed by hand is dropped', () => {
  const { state, call } = fresh();
  const free = () => state.nas.find((n) => !n.requestId && n.status !== 'Declined' && !n.closed);
  const body = (nas, extra = {}) => ({ nasId: nas.id, type: 'TRM-HSTAIN', n: 2, species: 'MOUSE', priority: 'R', lines: [{ section: 'PATH', code: 'PA001002', units: 2 }], ...extra });
  const a = call('POST', '/api/requests', body(free()));
  assert.match(a.number, /^27\d{4}$/);
  assert.ok(a.phls.every((p) => /^27\d{6}$/.test(p)));
  assert.match(call('GET', '/api/requests/next-number', null, { type: 'PATH-ONLY' }).number, /^27\d{4}$/, 'since version 14 the PA lab has no prefix either');
  const b = call('POST', '/api/requests', body(free(), { requestNumber: 'hp270400' }));
  assert.equal(b.number, '270400');
  assert.equal(call('GET', '/api/requests/check-number', null, { type: 'TRM-HSTAIN', number: 'HP270400' }).problem, 'Request 270400 already exists.');
});

test('saved data from version 12 upgrades: HP and the letter are dropped unless the shorter number is taken; old forms still find and match', () => {
  const old = structuredClone(seeded);
  old.version = 12;
  // Data from version 12 has no follow-on requests (and the PA lab's numbers had "PA").
  const followOn = old.requests.find((r) => r.followOf);
  old.requests = old.requests.filter((r) => r !== followOn);
  old.subjects = old.subjects.filter((s) => s.requestId !== followOn.id);
  old.ihcRequests = old.ihcRequests.filter((w) => w.requestId !== followOn.id);
  old.charges = old.charges.filter((c) => c.requestId !== followOn.id);
  for (const r of old.requests) delete r.followOf;
  for (const p of old.protocols.necropsy) delete p.collections;
  // Before version 16 the pathology lab had requests of its own (Haddad's slides).
  const pa = old.requests.find((r) => r.pi.last === 'Haddad'); pa.lab = 'PA';
  const hp = old.requests.filter((r) => r.lab === 'HP');
  hp.forEach((r) => { r.number = `HP${r.number}`; });
  pa.number = `PA${pa.number}`;
  old.subjects.forEach((s) => { s.phl = `${s.phl}A`; });
  // One request typed by hand as 270101 already: HP270101 must keep its prefix.
  const taken = hp.find((r) => r.number === 'HP270101');
  const typed = structuredClone(taken); typed.id = 999001; typed.number = '270101'; old.requests.push(typed);
  const { state, call } = fresh(old);
  assert.equal(state.version, 16);
  assert.ok(state.protocols.necropsy.every((p) => p.collections && p.collections.cbc === false));
  assert.ok(hp.filter((r) => r !== taken).every((r) => /^27\d{4}$/.test(r.number)));
  assert.equal(taken.number, 'HP270101', 'version 14 leaves it too: 270101 is still taken');
  assert.equal(pa.number, '270100', 'version 14 drops "PA"');
  assert.ok(state.subjects.every((s) => /^27\d{6}$/.test(s.phl)));
  const notes = state.audit.filter((a) => a.action === 'NUMBERS_SHORTENED' && a.by === 'UPGRADE');
  assert.equal(notes.length, 2);
  assert.match(notes[0].detail, /request numbers without "HP".*kept as they were because the shorter number was taken: HP270101/);
  assert.match(notes[1].detail, /PA270100 is now 270100.*kept as they were because the six digits were taken: HP270101/);
  // Searching with the old forms still finds them; a label with the old letter still matches its MHL number.
  const oka = state.requests.find((r) => r.pi.last === 'Okafor');
  assert.ok(call('GET', '/api/search', null, { q: `HP${oka.number}` }).hits.some((h) => h.id === oka.id));
  const s = state.subjects.find((x) => x.requestId === oka.id);
  assert.ok(call('GET', '/api/search', null, { q: `${s.phl}A` }).hits.some((h) => h.id === oka.id));
  const lost = state.wsi.images.find((x) => x.status === 'UNMATCHED');
  assert.equal(call('POST', `/api/wsi/images/${lost.id}/assign`, { phl: `${s.phl}A-B2-S01` }).subject.phl, s.phl);
  assert.equal(upgradeToV13(state), false);
});

test('the standalone bundle has the PDF writer and the protocol PDF, and they work there', () => {
  const src = bundleModules();
  for (const m of ['pdfwrite', 'protocolpdf']) assert.ok(src.includes(`__define('${m}'`), m);
  const require = new Function(`${LOADER}\n${src}\nreturn __require;`)();
  const nec = seeded.protocols.necropsy[0];
  const f = require('protocolpdf').necropsyProtocolPdf({ nec, madeAt: `${TODAY}T10:00:00` });
  assert.ok(checkPdf(f.content) >= 1);
  const views = readFileSync(path.join(here, '..', 'web', 'views', 'protocolviews.js'), 'utf8');
  assert.ok(views.includes('/pdf?trim=') && views.includes('collections: c'));
});

test('review fixes: a request number searched whole does not list requests by MHL numbers that start with it; a row taller than a page is split', () => {
  const { state, call } = fresh();
  // Request 270003 (numbered by hand here) and MHL numbers 27000300 to 27000399 on other requests.
  const r = state.requests.find((x) => x.lab === 'HP' && x.pi.last === 'Haddad') || state.requests.find((x) => x.lab === 'HP' && !state.subjects.some((s) => s.requestId === x.id && s.phl.startsWith('270003')));
  r.number = '270003';
  assert.ok(state.subjects.some((s) => s.phl.startsWith('270003') && s.requestId !== r.id));
  assert.deepEqual(call('GET', '/api/search', null, { q: '270003' }).hits.map((h) => h.id), [r.id]);
  assert.ok(call('GET', '/api/search', null, { q: '2700030' }).hits.length >= 1, 'a longer start still finds MHL numbers');
  const doc = new PdfDoc({ footer: (d, i, n) => d.drawText(`p${i}/${n}`, 50, 770) });
  doc.table([{ title: 'Organ' }, { title: 'Description', width: 4 }], [['Liver', 'long text '.repeat(900)], ['Spleen', { check: true }]]);
  const pdf = doc.toString();
  assert.equal(doc.toString(), pdf, 'the footers are added once');
  const pages = checkPdf(pdf);
  assert.ok(pages >= 2);
  assert.ok(!/ -\d[\d.]* Tm/.test(pdf), 'nothing is drawn below the page');
  assert.equal(pdfText(pdf).split('\n').filter((x) => x === 'Description').length, pages);
});
