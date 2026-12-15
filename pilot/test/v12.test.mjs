// Tests for version 12 of the pilot (December 2026): whole-slide imaging imports image data and nothing more. Pointing
// the LIMS at a scanner's folder reads each file's header and stores what it says (barcode, scanner, magnification,
// scan date, channels) and where the file is, on the MHL number the barcode or file name gives. There is no review
// step (pass, rescan) and no automatic scan charge; records can be reassigned, or removed from the LIMS and restored.
// A header report of sample files shows everything a scanner writes, for finding where it puts the label's barcode.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createCore, upgradeToV12 } from '../core/core.mjs';
import { seedState } from '../core/seed.mjs';
import * as W from '../core/wsi.mjs';
import { bundleModules, LOADER } from '../build-standalone.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const lims = path.resolve(here, '..', '..');
const scans = path.join(here, '..', 'samples', 'scanners');
const priceList = JSON.parse(readFileSync(path.join(lims, 'src', 'SeedData', 'price-list-CY2027.json'), 'utf8'));
const ihcCatalog = JSON.parse(readFileSync(path.join(lims, 'src', 'SeedData', 'ihc-assays.json'), 'utf8'));
const TODAY = '2026-12-10';
const seeded = seedState({ priceList, ihcCatalog, today: TODAY });
const clock = { today: () => TODAY, now: () => `${TODAY}T10:00:00` };

function fresh(state = structuredClone(seeded)) {
  state.settings.initials = 'FE';
  const core = createCore({ state, priceList, ihcCatalog, clock });
  const call = (method, p, body = null, query = {}) => { const r = core.handle(method, p, query, body); if (r.status !== 200) throw new Error(`${method} ${p}: ${r.json?.error}`); return r.file || r.json; };
  const fails = (method, p, body = null) => { const r = core.handle(method, p, {}, body); assert.notEqual(r.status, 200, `${p} should fail`); return r.json.error; };
  return { state, core, call, fails };
}
const reader = (name) => { const b = readFileSync(path.join(scans, name)); return { size: b.length, readAt: async (o, l) => new Uint8Array(b.buffer, b.byteOffset + Math.min(o, b.length), Math.max(0, Math.min(l, b.length - o))) }; };
const readText = (name) => async () => readFileSync(path.join(scans, name), 'utf8');
const resolve = async (n) => { try { return reader(String(n).split(/[\\/]/).pop()); } catch { return null; } };

test('the seed imports image data with no review: every image is on its MHL number or Not matched, and none is charged by import', () => {
  const { state, call } = fresh();
  assert.equal(state.version, 16);
  assert.deepEqual([...new Set(state.wsi.images.map((x) => x.status))].sort(), ['MATCHED', 'UNMATCHED']);
  assert.ok(state.wsi.images.every((x) => !('qc' in x)));
  const home = call('GET', '/api/wsi');
  assert.equal(home.images.length + home.unmatched.length, state.wsi.images.length);
  assert.equal(home.matchedCount, home.images.length);
  assert.deepEqual(home.images.map((x) => `${x.scannedOn} ${x.scannedAt}`), home.images.map((x) => `${x.scannedOn} ${x.scannedAt}`).sort().reverse(), 'newest scans first');
  assert.equal(state.charges.filter((c) => c.wsiImageId).length, 0, 'importing creates no charges');
  assert.equal(call('GET', '/api/meta').wsi.unmatched, 1);
  assert.equal(call('GET', '/api/meta').wsi.rescanReasons, undefined);
});

test('the request\'s Slide images tab compares images by scan code with the scan charges entered on the request', () => {
  const { state, call } = fresh();
  // The AT2 request was charged 20 scans in one line (as PHL.exe staff do); three images are imported so far.
  const at2req = state.subjects.find((s) => s.phl === '27000306').requestId;
  const at2 = call('GET', `/api/requests/${at2req}`).scanSummary.find((r) => r.code === 'HP001006');
  assert.deepEqual([at2.images, at2.charged], [3, 20]);
  // The GT 450 request: three 40x images, beside whatever HP001007 the request has been charged so far.
  const gt = state.subjects.find((s) => s.phl === '27000325');
  const d = call('GET', `/api/requests/${gt.requestId}`);
  const base = state.charges.filter((c) => c.requestId === gt.requestId && c.code === 'HP001007' && c.status !== 'VOID').reduce((n, c) => n + c.units, 0);
  assert.deepEqual(d.scanSummary.map((r) => [r.code, r.images, r.charged]), [['HP001007', 3, base]]);
  assert.equal(d.images.filter((i) => i.scanCode === 'HP001007').length, 3);
  // A charge entered by hand counts; a voided one does not.
  const c = call('POST', `/api/requests/${gt.requestId}/charges`, { section: 'IMAGE', code: 'HP001007', units: 3, note: 'scans', subjectId: gt.id }).charge;
  assert.equal(call('GET', `/api/requests/${gt.requestId}`).scanSummary[0].charged, base + 3);
  call('POST', `/api/charges/${c.id}/void`, { reason: 'wrong units' });
  assert.equal(call('GET', `/api/requests/${gt.requestId}`).scanSummary[0].charged, base);
});

test('an image can be reassigned to another MHL number at any time, and its history says what it was', () => {
  const { state, call, fails } = fresh();
  const x = state.wsi.images.find((i) => i.fileName === '27000325-S02.svs');
  const d = call('POST', `/api/wsi/images/${x.id}/assign`, { phl: '27000326-S01' });
  assert.deepEqual([d.image.status, d.subject.phl, d.image.slide, d.image.block], ['MATCHED', '27000326', '1', '']);
  assert.match(d.image.history.at(-1).action, /Assigned to 27000326 slide 1 \(was 27000325\)/);
  assert.match(fails('POST', `/api/wsi/images/${x.id}/assign`, { phl: '99999999Z' }), /not an MHL number/);
});

test('remove takes a record out of the lists (a reason is needed), reading the folder again does not bring it back, and restore puts it back', () => {
  const { state, call, fails } = fresh();
  const x = state.wsi.images.find((i) => i.fileName === '27000325-S03.svs');
  const subjectId = x.subjectId;
  assert.match(fails('POST', `/api/wsi/images/${x.id}/remove`, { reason: '' }), /why/);
  const d = call('POST', `/api/wsi/images/${x.id}/remove`, { reason: 'Test scan' });
  assert.deepEqual([d.image.status, d.image.removed.reason, d.image.subjectId], ['REMOVED', 'Test scan', subjectId]);
  const home = call('GET', '/api/wsi');
  assert.ok(!home.images.some((i) => i.id === x.id) && home.removed.some((i) => i.id === x.id));
  assert.ok(!call('GET', `/api/requests/${state.subjects.find((s) => s.id === subjectId).requestId}`).images.some((i) => i.id === x.id));
  assert.match(fails('POST', `/api/wsi/images/${x.id}/assign`, { phl: '27000325' }), /Restore it first/);
  assert.match(fails('POST', `/api/wsi/images/${x.id}/scanner`, { scannerId: 'AT2' }), /Restore it first/);
  const again = call('POST', '/api/wsi/import', { files: [{ fileName: x.fileName, path: x.path, sizeBytes: x.sizeBytes, format: 'SVS' }] });
  assert.deepEqual([again.imported, again.duplicates], [0, 1]);
  assert.equal(call('POST', `/api/wsi/images/${x.id}/restore`, {}).image.status, 'MATCHED');
  assert.match(fails('POST', `/api/wsi/images/${x.id}/restore`, {}), /not removed/);
  const lost = state.wsi.images.find((i) => i.status === 'UNMATCHED');
  call('POST', `/api/wsi/images/${lost.id}/remove`, { reason: 'Calibration slide' });
  assert.equal(call('POST', `/api/wsi/images/${lost.id}/restore`, {}).image.status, 'UNMATCHED');
});

test('scanning done checks every MHL number before moving any; a file without a scan date keeps it blank', () => {
  const { state, call, fails } = fresh();
  const subject = (phl) => state.subjects.find((s) => s.phl === phl);
  const withImage = subject('27000306'); const without = subject('27000326');
  assert.match(fails('POST', '/api/wsi/complete', { subjectIds: [withImage.id, without.id] }), /27000326 has no slide image in the LIMS/);
  assert.equal(subject('27000306').area, 'IMAGE', 'nothing moved');
  const res = call('POST', '/api/wsi/import', { files: [{ fileName: '27000326-S01.svs', path: 'S:\\x\\27000326-S01.svs', sizeBytes: 99, format: 'SVS' }] });
  const x = state.wsi.images.find((i) => i.id === res.results[0].id);
  assert.deepEqual([x.status, x.scannedOn, x.scannedAt], ['MATCHED', '', '']);
  call('POST', '/api/wsi/complete', { subjectIds: [subject('27000306').id, subject('27000326').id] });
  assert.deepEqual([subject('27000306').area, subject('27000326').area], ['PATHO', 'QC-PA']);
});

test('saved data from version 11 upgrades: reviewed and waiting images become MATCHED, ones sent for rescanning are removed (restorable), charges from a pass stay', () => {
  const old = structuredClone(seeded);
  old.version = 11;
  const [a, b, c, e] = old.wsi.images.filter((x) => x.subjectId);
  a.status = 'PASSED'; a.qc = { result: 'PASS', reasons: [], note: '', by: 'JM', at: '2026-12-01T10:00:00' }; a.chargeId = old.charges[0].id;
  b.status = 'RESCAN'; b.qc = { result: 'RESCAN', reasons: ['Out of focus'], note: '', by: 'JM', at: '2026-12-01T10:05:00' };
  c.status = 'TO_REVIEW'; c.qc = null; delete c.removed;
  e.status = 'PASSED'; e.subjectId = 999999;   // its MHL number is gone from the data
  const lost = old.wsi.images.find((x) => !x.subjectId); lost.status = 'UNMATCHED';
  const { state, call } = fresh(old);
  assert.equal(state.version, 16);
  assert.deepEqual([a.status, b.status, c.status, e.status, lost.status], ['MATCHED', 'REMOVED', 'MATCHED', 'UNMATCHED', 'UNMATCHED']);
  assert.equal(e.subjectId, null);
  assert.ok([a, b, c].every((x) => !('qc' in x)) && c.removed === null);
  assert.deepEqual([b.removed.by, b.removed.at, b.removed.reason], ['JM', '2026-12-01T10:05:00', 'Sent for rescanning before version 12 (Out of focus)']);
  assert.match(b.history.at(-1).action, /sent for rescanning/);
  assert.ok(call('GET', '/api/wsi').removed.some((x) => x.id === b.id));
  assert.equal(call('POST', `/api/wsi/images/${b.id}/restore`, {}).image.status, 'MATCHED');
  assert.equal(state.wsi.images.find((x) => x.id === b.id).removed, null);
  assert.equal(call('GET', `/api/wsi/images/${a.id}`).charge.id, old.charges[0].id);
  assert.equal(upgradeToV12(state), false);
});

test('an image passed before version 12 keeps its scan charge: it cannot be moved or removed until that charge is voided', () => {
  const old = structuredClone(seeded);
  old.version = 11;
  const x = old.wsi.images.find((i) => i.fileName === '27000325-S01.svs');
  const subject = old.subjects.find((s) => s.id === x.subjectId);
  const charge = { id: 999001, requestId: subject.requestId, subjectId: subject.id, section: 'IMAGE', code: 'HP001007', codeDescription: '', note: x.fileName, date: TODAY, units: 1, unitPrice: 10, amount: 10,
    status: 'PENDING', sourceType: 'EVENT', adjustsId: null, batchId: null, enteredBy: 'JM', enteredAt: `${TODAY}T09:00:00`, approvedBy: null, approvedAt: null, wsiImageId: x.id };
  old.charges.push(charge); x.status = 'PASSED'; x.chargeId = charge.id;
  const { call, fails } = fresh(old);
  assert.match(fails('POST', `/api/wsi/images/${x.id}/assign`, { phl: '27000326-S01' }), /scan charge \(HP001007, pending\).*Void or adjust it/);
  assert.match(fails('POST', `/api/wsi/images/${x.id}/remove`, { reason: 'duplicate' }), /before removing the image/);
  // The same MHL number (a new block or slide) is fine.
  assert.equal(call('POST', `/api/wsi/images/${x.id}/assign`, { phl: '27000325-S05' }).image.slide, '5');
  call('POST', `/api/charges/${charge.id}/void`, { reason: 'wrong slide' });
  assert.equal(call('POST', `/api/wsi/images/${x.id}/assign`, { phl: '27000326-S01' }).subject.phl, '27000326');
});

test('a typed slide ID wins over the old block and slide; assigning by hand moves the MHL number to Scan like an import does', async () => {
  const { state, call } = fresh();
  const s306 = state.subjects.find((s) => s.phl === '27000306');
  const x = state.wsi.images.find((i) => i.subjectId === s306.id && i.block === '2');
  const d = call('POST', `/api/wsi/images/${x.id}/assign`, { phl: '27000306-B4-S02', block: '2', slide: '' });
  assert.deepEqual([d.image.block, d.image.slide], ['4', '2']);
  assert.deepEqual([call('POST', `/api/wsi/images/${x.id}/assign`, { phl: '27000306', block: '3', slide: '1' }).image.block, state.wsi.images.find((i) => i.id === x.id).slide], ['3', '1']);
  const s314 = state.subjects.find((s) => s.phl === '27000314');
  assert.equal(s314.area, 'STAIN');
  const lost = state.wsi.images.find((i) => i.status === 'UNMATCHED');
  call('POST', `/api/wsi/images/${lost.id}/assign`, { phl: '27000314' });
  assert.equal(state.subjects.find((s) => s.phl === '27000314').area, 'IMAGE');
});

test('small .afi files are told apart by path, not by name and size; repeated MHL numbers in scanning done count once; a removed image\'s link cannot change', () => {
  const { state, call, fails } = fresh();
  const afi = (dir) => ({ fileName: 'Slide.afi', path: `S:\\Scans\\FL\\${dir}\\Slide.afi`, sizeBytes: 377, format: 'AFI', model: 'FL', modelStated: true });
  const res = call('POST', '/api/wsi/import', { files: [afi('2026-12-01'), afi('2026-12-02')] });
  assert.deepEqual([res.imported, res.duplicates], [2, 0]);
  assert.equal(call('POST', '/api/wsi/import', { files: [afi('2026-12-01')] }).duplicates, 1);
  const s = state.subjects.find((x) => x.phl === '27000306');
  assert.deepEqual(call('POST', '/api/wsi/complete', { subjectIds: [s.id, s.id] }).moved, ['27000306']);
  const x = state.wsi.images.find((i) => i.id === res.results[0].id);
  call('POST', `/api/wsi/images/${x.id}/remove`, { reason: 'test' });
  assert.match(fails('POST', `/api/wsi/images/${x.id}/link`, { link: 'https://x.example.org' }), /Restore it first/);
  assert.equal(call('GET', '/api/wsi').removedCount, 1);
});

test('the header report lists every tag of every page, text in full, with no pixels; an .afi gives its XML', async () => {
  const one = async (name) => { const r = reader(name); return W.headerReport({ name, size: r.size, readAt: r.readAt, readText: readText(name), resolve }); };
  const gt = await one('27000326-S01.svs');
  assert.equal(gt.read.barcode, '27000326-S01');
  assert.equal(gt.slideId.phl, '27000326');
  assert.ok(gt.tiff.ifds.length >= 2);
  const desc = gt.tiff.ifds[0].tags.find((t) => t.tag === 270);
  assert.ok(desc.text && /Barcode = 27000326-S01/.test(desc.value));
  assert.ok(gt.tiff.ifds.some((d) => d.tags.some((t) => t.tag === 273 || t.tag === 324)), 'offsets are listed as a count only');
  const q = await one('27000313_Scan1.qptiff');
  assert.ok(q.tiff.big);
  assert.ok(q.tiff.ifds[0].tags.find((t) => t.tag === 270).value.includes('<SlideID>27000313</SlideID>'));
  const afi = await one('27000306-B2-IF.afi');
  assert.match(afi.xml, /<ChannelName>Ki-67<\/ChannelName>/);
  assert.equal(afi.tiff, null);
  const junk = await W.headerReport({ name: 'x.svs', size: 10, readAt: async () => new Uint8Array(10) });
  assert.match(junk.error, /Not a TIFF/);
  const text = W.headerReportText([gt, q, afi, junk], { at: '10 Dec 2026', by: 'FE' });
  assert.match(text, /No image pixels are in this report/);
  assert.match(text, /FILE 27000326-S01\.svs/);
  assert.match(text, /Barcode in the file: 27000326-S01/);
  assert.match(text, /270 ImageDescription \(text\)/);
  assert.match(text, /MHL number found: 27000313/);
  assert.ok(text.length < 200_000);
});

test('the header report reads private and binary tags safely: a text-like private tag is shown, binary ones as a byte count', async () => {
  // A tiny classic TIFF: one IFD with ImageWidth, a private ASCII tag (65001) and a binary UNDEFINED tag (65002).
  const buf = new Uint8Array(200); const dv = new DataView(buf.buffer);
  buf.set([0x49, 0x49]); dv.setUint16(2, 42, true); dv.setUint32(4, 8, true);
  dv.setUint16(8, 3, true);
  const entry = (i, tag, type, count, value) => { const p = 10 + i * 12; dv.setUint16(p, tag, true); dv.setUint16(p + 2, type, true); dv.setUint32(p + 4, count, true); dv.setUint32(p + 8, value, true); };
  const label = new TextEncoder().encode('BARCODE=27000307-B4-S01\0');
  buf.set(label, 100);
  buf.set([0, 1, 2, 3, 250, 251, 252, 253], 150);
  entry(0, 256, 3, 1, 640); entry(1, 65001, 2, label.length, 100); entry(2, 65002, 7, 8, 150);
  dv.setUint32(10 + 3 * 12, 0, true);
  const r = await W.headerReport({ name: 'odd.tif', size: buf.length, readAt: async (o, l) => buf.subarray(o, Math.min(buf.length, o + l)) });
  const tags = r.tiff.ifds[0].tags;
  assert.equal(tags.find((t) => t.tag === 256).value, '640');
  assert.equal(tags.find((t) => t.tag === 65001).value, 'BARCODE=27000307-B4-S01');
  assert.equal(tags.find((t) => t.tag === 65002).value, '(8 bytes)');
  assert.match(W.headerReportText([r]), /65001 private \(text\) \[24\]: BARCODE=27000307-B4-S01/);
});

test('the standalone bundle has the header report, and the WSI screens no longer offer pass or rescan', () => {
  const src = bundleModules();
  const require = new Function(`${LOADER}\n${src}\nreturn __require;`)();
  assert.equal(typeof require('wsi').headerReport, 'function');
  assert.equal(require('wsi').RESCAN_REASONS, undefined);
  const views = readFileSync(path.join(here, '..', 'web', 'views', 'wsiviews.js'), 'utf8');
  for (const gone of ['/pass', '/rescan', '/reopen', '/api/wsi/register', 'rescanReasons']) assert.ok(!views.includes(gone), gone);
  for (const here2 of ['/api/wsi/import', '/remove', '/restore', 'headerReportText', 'Nothing is copied, moved, renamed or uploaded']) assert.ok(views.includes(here2), here2);
});

test('a hostile file cannot blow up the header report: text stops at the file\'s limit, long pages are cut, middle pages are short', async () => {
  const N = 90, T = 3000, TEXT = 65536;
  const ifdSize = 2 + T * 12 + 4; const textAt = 8; const firstIfd = textAt + TEXT; const total = firstIfd + N * ifdSize;
  const buf = new Uint8Array(total); const dv = new DataView(buf.buffer);
  buf.set([0x49, 0x49]); dv.setUint16(2, 42, true); dv.setUint32(4, firstIfd, true);
  buf.fill(65, textAt, textAt + TEXT - 1);
  for (let k = 0; k < N; k++) {
    const off = firstIfd + k * ifdSize; dv.setUint16(off, T, true);
    for (let i = 0; i < T; i++) { const p = off + 2 + i * 12; dv.setUint16(p, i % 2 ? 40000 + (i % 100) : 270, true); dv.setUint16(p + 2, 2, true); dv.setUint32(p + 4, TEXT, true); dv.setUint32(p + 8, textAt, true); }
    dv.setUint32(off + 2 + T * 12, k + 1 < N ? off + ifdSize : 0, true);
  }
  const r = await W.headerReport({ name: 'bad.tif', size: total, readAt: async (o, l) => buf.subarray(o, Math.min(total, o + l)) });
  assert.equal(r.tiff.pages, N);
  assert.deepEqual([r.tiff.ifds[39].full, r.tiff.ifds[40].full, r.tiff.ifds[69].full, r.tiff.ifds[70].full], [true, false, false, true]);
  const text = W.headerReportText([r]);
  assert.ok(text.length < 10_000_000, `${text.length} characters`);
  assert.match(text, /limit for this file is reached/);
  assert.match(text, /more tags on this page are not listed/);
  assert.match(text, /--- Page 50 \(short\)/);
});
