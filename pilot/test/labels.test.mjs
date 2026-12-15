// Tests for reading MHL's real slide labels (December 2026). The lab makes slide labels with an Excel barcode template
// (PHL Barcode Template FNLCR): the label's 2D barcode holds twenty fields joined by semicolons. The Aperio AT2 saves
// to P:\Static and names each file with its own 8-digit image number (17244495.svs), which must never be taken for an
// MHL number. Values here are fictional; the layout follows the lab's template and a real label.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createCore } from '../core/core.mjs';
import { seedState } from '../core/seed.mjs';
import * as W from '../core/wsi.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const lims = path.resolve(here, '..', '..');
const scans = path.join(here, '..', 'samples', 'scanners');
const priceList = JSON.parse(readFileSync(path.join(lims, 'src', 'SeedData', 'price-list-CY2027.json'), 'utf8'));
const ihcCatalog = JSON.parse(readFileSync(path.join(lims, 'src', 'SeedData', 'ihc-assays.json'), 'utf8'));
const TODAY = '2026-12-10';
const seeded = seedState({ priceList, ihcCatalog, today: TODAY });

function fresh(state = structuredClone(seeded)) {
  state.settings.initials = 'FE';
  const core = createCore({ state, priceList, ihcCatalog, clock: { today: () => TODAY, now: () => `${TODAY}T10:00:00` } });
  const call = (method, p, body = null, query = {}) => { const r = core.handle(method, p, query, body); if (r.status !== 200) throw new Error(`${method} ${p}: ${r.json?.error}`); return r.file || r.json; };
  const fails = (method, p, body = null) => { const r = core.handle(method, p, {}, body); assert.notEqual(r.status, 200, `${p} should fail`); return r.json.error; };
  return { state, core, call, fails };
}
const reader = (name) => { const b = readFileSync(path.join(scans, name)); return { size: b.length, readAt: async (o, l) => new Uint8Array(b.buffer, b.byteOffset + Math.min(o, b.length), Math.max(0, Math.min(l, b.length - o))) }; };
const readSample = async (name) => { const r = reader(name); return { ...(await W.readSlideFile({ name, size: r.size, readAt: r.readAt })), path: `P:\\Static\\${name}` }; };
// A label laid out like a real one (GUID, request, block-slide ... Femur Nasal NBF 10 Hematox), with made-up numbers.
const LABEL = 'FNLCR;270999;Recut;25009999;F4.80;M03;Compound X;PK 5;1;007;NBF 10;Hematox;;;;;Mouse;Femur;Nasal;N/A;';

test('a label barcode is read field by field in the template\'s order', () => {
  const l = W.parseLabelBarcode(LABEL);
  assert.deepEqual([l.requester, l.requestNumber, l.studyId, l.phl, l.extId, l.group, l.treatment, l.groupComment, l.block, l.slide, l.fixative, l.stain, l.species, l.tissue, l.tissueComment, l.mag],
    ['FNLCR', '270999', 'Recut', '25009999', 'F4.80', 'M03', 'Compound X', 'PK 5', '1', '007', 'NBF 10', 'Hematox', 'Mouse', 'Femur', 'Nasal', 'N/A']);
  assert.deepEqual(l.targets, []);
  assert.deepEqual(W.parseLabelBarcode('FNLCR;270999A;;25009999;;;;;B2;002;Z-fix;Unstained;CD8;N/A;Ki-67;;Mouse;Spleen;;20x;').targets, ['CD8', 'Ki-67']);
  assert.equal(W.labelFacts(l).target1, undefined, 'empty fields are left out');
  // A trailing line end, a dropped final semicolon and a GUID with a letter are fine.
  for (const t of [`${LABEL}\r\n`, LABEL.slice(0, -1)]) assert.deepEqual([W.parseLabelBarcode(t).phl, W.parseLabelBarcode(t).tissue, W.parseLabelBarcode(t).problems], ['25009999', 'Femur', []]);
  assert.equal(W.parseLabelBarcode(LABEL.replace('25009999', '25009999a')).phl, '25009999A');
  // Not label barcodes: no semicolons, or fewer than ten fields.
  for (const t of ['25009999', '27000325-S01', 'a;b;c', 'FNLCR;270999;;25009999;;;;;1']) assert.equal(W.parseLabelBarcode(t), null, t);
  // Still label barcodes (never searched for loose numbers), with each problem said: a bad GUID, request, block or slide.
  const bad = W.parseLabelBarcode('FNLCR;0;;2500999;12345678;M03;VEH;;B-12;000;NBF 10;HE;;;;;Mouse;Lung;;20x;');
  assert.deepEqual([bad.phl, bad.block, bad.slide, bad.tissue], ['', '', '', 'Lung']);
  assert.deepEqual(bad.problems.map((p) => p.split(' ').slice(0, 3).join(' ')), ['the GUID "2500999"', 'the request "0"', 'the block "B-12"', 'the slide is']);
  assert.equal(W.slideIdOf({ barcode: 'FNLCR;270999;;;12345678;M03;VEH;;2;003;NBF 10;HE;;;;;Mouse;Lung;;20x;' }), null, 'an 8-digit external ID is not taken for an MHL number');
  // A semicolon typed inside a field shifts the rest: the GUID is kept, block, slide, stain and tissue are not used.
  const shifted = W.parseLabelBarcode('FNLCR;270999;;25009999;F4;M03;VEH;PK;5;2;003;NBF 10;HE;;;;;Mouse;Lung;;20x;');
  assert.deepEqual([shifted.phl, shifted.block, shifted.slide, shifted.stain, shifted.tissue, shifted.shifted], ['25009999', '', '', '', '', true]);
  assert.match(shifted.problems[0], /22 fields, not 20/);
  // Cut short: the fields that are there are used.
  const short = W.parseLabelBarcode('FNLCR;270999;;25009999;;M03;;;2;003;NBF 10');
  assert.deepEqual([short.block, short.slide, short.fixative], ['2', '003', 'NBF 10']);
  assert.match(short.problems[0], /ends after 11 of the 20 fields/);
});

test('the slide comes from the label\'s GUID, block, slide and stain, and an AT2 image number is never an MHL number', () => {
  const hit = W.slideIdOf({ barcode: LABEL, fileName: '17244495.svs', internalName: '17244495' }, null, { numberNames: true });
  assert.deepEqual([hit.phl, hit.block, hit.slide, hit.stain, hit.from], ['25009999', '1', '7', 'Hematox', 'slide label barcode']);
  assert.equal(W.slideIdOf({ fileName: '17244495.svs', internalName: '17244495' }, null, { numberNames: true }), null);
  assert.equal(W.slideIdOf({ fileName: '17244495.svs' }).phl, '17244495', 'without the setting, an 8-digit name looks like an MHL number');
  assert.equal(W.slideIdOf({ fileName: '27000307-B4-HE.svs' }, null, { numberNames: true }).phl, '27000307', 'a file renamed by hand is still read');
  assert.equal(W.imageNumberOf({ fileName: '17244495.svs' }), '17244495');
  assert.equal(W.imageNumberOf({ fileName: '27000307-B4-HE.svs', internalName: '27000307-B4-HE' }), '');
  // The image number is never an MHL number from any source: a copy's name, a barcode or slide ID holding just the number.
  for (const info of [{ fileName: '17244495_1.svs' }, { fileName: '17244495 - Copy.svs' }, { fileName: '17244495.svs', barcode: '17244495' }, { fileName: '17244495.svs', slideId: '17244495A' }]) {
    assert.equal(W.imageNumberOf(info), '17244495');
    assert.equal(W.slideIdOf(info, null, { numberNames: true }), null, JSON.stringify(info));
  }
  // A label naming an unknown GUID does not stop a known one in the file name (for scanners whose names are slide IDs).
  const known = (id) => id.phl === '27000307';
  assert.equal(W.slideIdOf({ barcode: LABEL, fileName: '27000307-B4-HE.svs' }, known).from, 'file name');
});

test('the AT2 sample on P:\\Static: the label barcode puts it on its slide with the label\'s fields; one without a barcode waits, with a reason', async () => {
  const { state, call } = fresh();
  const at2 = state.wsi.scanners.find((s) => s.id === 'AT2');
  assert.deepEqual([at2.folder, at2.fileNames], ['P:\\Static', 'number']);
  const files = [await readSample('17244495.svs'), await readSample('17244496.svs')];
  assert.equal(files[0].barcode, 'FNLCR;270097;ZAP2215;27000307;8;G2;Vehicle;;4;001;NBF 10;HE;;;;;Mouse;Liver;;20x;');
  const res = call('POST', '/api/wsi/import', { source: 'folder', label: 'P:\\Static', files });
  assert.deepEqual([res.imported, res.matched, res.unmatched], [2, 1, 1]);
  const [a, b] = res.results.map((r) => state.wsi.images.find((x) => x.id === r.id));
  assert.deepEqual([a.scannerId, a.status, state.subjects.find((s) => s.id === a.subjectId).phl, a.block, a.slide, a.stain, a.tissue, a.imageNumber],
    ['AT2', 'MATCHED', '27000307', '4', '1', 'H&E', 'Liver', '17244495']);
  assert.deepEqual([a.labelFields.requestNumber, a.labelFields.studyId, a.labelFields.group, a.labelFields.treatment, a.labelFields.fixative], ['270097', 'ZAP2215', 'G2', 'Vehicle', 'NBF 10']);
  assert.deepEqual(a.warnings, []);
  assert.deepEqual([b.status, b.imageNumber, b.labelFields], ['UNMATCHED', '17244496', null]);
  assert.match(b.warnings.join(' '), /names its files with its own image numbers/);
  const home = call('GET', '/api/wsi');
  assert.equal(home.images.find((x) => x.id === a.id).tissue, 'Liver');
  assert.equal(home.scanners.find((s) => s.id === 'AT2').fileNames, 'number');
});

test('label checks: a request that differs is flagged only when both are PHL.exe-style numbers; label problems and unknown GUIDs are said', () => {
  const old = structuredClone(seeded);
  const sub = old.subjects.find((x) => x.phl === '27000307');
  old.requests.find((r) => r.id === sub.requestId).number = '270100';   // a request numbered by hand, as PHL.exe did
  const { state, call } = fresh(old);
  const label = (req, guid = '27000307') => `FNLCR;${req};;${guid};;;;;2;003;NBF 10;HE;;;;;Mouse;Lung;;20x;`;
  const f = (n, barcode, extra = {}) => ({ fileName: `${n}.svs`, path: `P:\\Static\\${n}.svs`, sizeBytes: 1000 + Number(n.slice(-3)), format: 'SVS', model: 'AT2', barcode, ...extra });
  const res = call('POST', '/api/wsi/import', { files: [f('17250001', label('270111')), f('17250002', label('000000')), f('17250003', label('270100A')), f('17250004', label('270097')),
    f('17250005', 'FNLCR;270100;;;;;;;2;003;NBF 10;HE;;;;;Mouse;Lung;;20x;'), f('17250006', label('270100', '25009999')),
    { ...f('27000307-B9', label('270100', '25009999')), model: 'GT450', modelStated: true }] });
  const imgs = res.results.map((r) => state.wsi.images.find((x) => x.id === r.id));
  const w = imgs.map((x) => x.warnings.join(' '));
  assert.match(w[0], /label says request 270111, but 27000307 is on request 270100/);
  assert.deepEqual([w[1], w[2]], ['', ''], '000000 and a daughter letter are not flagged');
  assert.match(w[3], /label says request 270097/);
  // The seed's AT2 labels carry their requests' own numbers, so they have no warning.
  assert.ok(state.wsi.images.filter((x) => x.imageNumber && x.subjectId && x.id < imgs[0].id).every((x) => !x.warnings.length));
  assert.match(w[4], /has no GUID/);
  assert.equal(imgs[4].status, 'UNMATCHED');
  assert.match(w[5], /names 25009999, which is not an MHL number in the LIMS/);
  // Matched from the file name instead: said, and the label's tissue is not given to this slide.
  assert.deepEqual([imgs[6].status, imgs[6].tissue, imgs[6].block], ['MATCHED', '', '9']);
  assert.match(w[6], /names 25009999.*matched from the file name instead/);
  // A long label barcode is kept whole.
  assert.equal(imgs[0].barcode, label('270111'));
});

test('an AT2 file chosen under another scanner still keeps its image number out; a plain TIFF exported by hand is read by its name', () => {
  const { state, call } = fresh();
  state.subjects.push({ ...structuredClone(state.subjects.find((x) => x.phl === '27000307')), id: 990001, phl: '17244495A' });   // a legacy MHL number from 2017
  const res = call('POST', '/api/wsi/import', { scannerId: 'GT450', files: [
    { fileName: '17244495.svs', path: 'P:\\Static\\17244495.svs', sizeBytes: 5000, format: 'SVS', model: 'AT2', modelStated: false, internalName: '17244495' },
    { fileName: '17244495.tif', path: 'C:\\Export\\17244495.tif', sizeBytes: 5001, format: 'TIFF', model: null }] });
  const [a, b] = res.results.map((r) => state.wsi.images.find((x) => x.id === r.id));
  assert.deepEqual([a.scannerId, a.status, a.imageNumber], ['GT450', 'UNMATCHED', '17244495']);
  assert.deepEqual([b.status, b.imageNumber], ['MATCHED', '']);
  // Imported files are known by path and size, and by name and size for another route (not for an .afi).
  const known = call('GET', '/api/wsi/known');
  assert.ok(known.nameKeys.includes('17244495.svs|5000') && known.keys.includes('p:\\static\\17244495.svs|5000'));
});

test('scanner settings: what the file names are, and the date files are read from, with checks; old saved scanners get the defaults', () => {
  const old = structuredClone(seeded);
  for (const s of old.wsi.scanners) { delete s.fileNames; delete s.since; }
  const { call, fails } = fresh(old);
  assert.deepEqual(call('GET', '/api/wsi').scanners.map((s) => s.fileNames), ['number', 'slide', 'slide', 'slide']);
  assert.match(fails('PUT', '/api/wsi/scanners/GT450', { fileNames: 'guess' }), /file names/);
  assert.match(fails('PUT', '/api/wsi/scanners/GT450', { since: '2026-13-40' }), /not a valid date/);
  const s = call('PUT', '/api/wsi/scanners/GT450', { fileNames: 'number', since: '2026-12-01' }).scanner;
  assert.deepEqual([s.fileNames, s.since], ['number', '2026-12-01']);
  assert.equal(call('PUT', '/api/wsi/scanners/GT450', { since: '' }).scanner.since, '');
});

test('the header report says when a barcode is an MHL label and when a file name is only an image number', async () => {
  const r = reader('17244495.svs');
  const rep = await W.headerReport({ name: '17244495.svs', size: r.size, readAt: r.readAt });
  const text = W.headerReportText([rep]);
  assert.match(text, /Read as an MHL slide label: PI or requester FNLCR; Request 270097; Study ID ZAP2215; MHL number \(GUID\) 27000307; External ID 8; Group G2; Treatment Vehicle; Block 4; Slide 001/);
  assert.match(text, /The file name starts with a number \(17244495\)\. On a scanner set to name files with its own image numbers \(the AT2\), that number is never read as an MHL number; there the MHL number found would be: 27000307, from the slide label barcode\./);
  const r3 = reader('17244496.svs');
  const t3 = W.headerReportText([await W.headerReport({ name: '17244496.svs', size: r3.size, readAt: r3.readAt })]);
  assert.match(t3, /there the MHL number found would be: none\./);
  const r2 = reader('27000326-S01.svs');
  assert.match(W.headerReportText([await W.headerReport({ name: '27000326-S01.svs', size: r2.size, readAt: r2.readAt })]), /not in the MHL label format/);
});
