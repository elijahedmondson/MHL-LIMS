// Tests for the bloodwork import changes (December 2026): printer control codes are removed before a printout is read,
// every printout text is kept as a capture (and can be looked at, read again or removed), a printout that arrives in
// two parts from the listener is read as one, unmatched sample IDs get suggestions, and the listener's port settings
// are saved.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createCore, readSerialSettings, SERIAL_DEFAULTS } from '../core/core.mjs';
import { seedState } from '../core/seed.mjs';
import * as BW from '../core/bloodwork.mjs';
import { bundleModules } from '../build-standalone.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const lims = path.resolve(here, '..', '..');
const priceList = JSON.parse(readFileSync(path.join(lims, 'src', 'SeedData', 'price-list-CY2027.json'), 'utf8'));
const ihcCatalog = JSON.parse(readFileSync(path.join(lims, 'src', 'SeedData', 'ihc-assays.json'), 'utf8'));
const TODAY = '2026-12-14';
const seeded = seedState({ priceList, ihcCatalog, today: TODAY });
const vs2 = readFileSync(path.join(here, '..', 'samples', 'instruments', 'VS2-26000327A.txt'), 'latin1').replace(/^=~=.*\r?\n/, '');

function fresh() {
  const state = structuredClone(seeded);
  state.settings.initials = 'BW';
  let now = new Date('2026-12-14T10:00:00');
  const clock = { today: () => TODAY, now: () => { const d = now; return `${TODAY}T${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`; } };
  const core = createCore({ state, priceList, ihcCatalog, clock });
  const call = (method, p, body = null, query = {}) => { const r = core.handle(method, p, query, body); if (r.status !== 200) throw new Error(`${method} ${p}: ${r.json?.error}`); return r.file || r.json; };
  const fails = (method, p, body = null) => { const r = core.handle(method, p, {}, body); assert.notEqual(r.status, 200, `${p} should fail`); return r.json.error; };
  const wait = (seconds) => { now = new Date(now.getTime() + seconds * 1000); };
  return { state, core, call, fails, wait };
}
// A printout for an animal of the seed, with this MHL number in place of the sample's.
const printout = (phl) => vs2.replace('26000327A', phl);
const listen = (t, text, session = 'listen-1') => t.call('POST', '/api/bloodwork/import', { fileName: 'Analyzer capture', text, source: 'serial', session });

// ---------- reading what the analyzer sends ----------
test('printer commands, padding and overstrike are removed before reading; µ survives either code page', () => {
  const variants = {
    'ESC bold': vs2.replace('Patient ID', '\x1bEPatient ID\x1bF').replace(/^ALB/m, '\x1bEALB'),
    'ESC @ on every line': vs2.split('\r\n').map((l) => `\x1b@${l}`).join('\r\n'),
    'NUL padding': vs2.replace(/\r\n/g, '\r\n\x00\x00\x00'),
    'ESC/POS print mode with a binary parameter': vs2.replace(/^ALB/m, '\x1b!\x08ALB'),
    'ANSI colour': vs2.replace('Patient ID', '\x1b[1;31mPatient ID\x1b[0m'),
    'overstrike bold': vs2.replace('Patient ID', 'P\bPa\bat\bti\bie\ben\bnt\bt ID'),
    'CR only, form feed': `${vs2.replace(/\r\n/g, '\r')}\f`,
    'XON/XOFF in the stream': vs2.replace(/\r\n/g, '\x11\r\n\x13'),
  };
  for (const [name, text] of Object.entries(variants)) {
    const p = BW.splitPrintouts(text).map(BW.parseAbaxis);
    assert.equal(p.length, 1, name);
    assert.deepEqual([p[0].sampleId, p[0].analytes.length, p[0].instrument, p[0].testedOn], ['26000327A', 14, 'VS2', '2026-11-05'], name);
  }
  // µ as byte 0xB5 (Windows-1252) and as 0xE6 (code page 437) both read as µmol/L; valid UTF-8 is read as UTF-8.
  assert.equal(BW.decodeInstrumentText(new Uint8Array([0xb5, 0x6d])), 'µm');
  assert.equal(BW.decodeInstrumentText(new TextEncoder().encode('µm')), 'µm');
  assert.equal(BW.decodeInstrumentText(new Uint8Array([0x80, 0x81])), '€\u0081', 'every byte keeps a character');
  const tba = BW.parseAbaxis('Patient ID: 26000327\nBA  12  æmol/L  0-35\n').analytes[0];
  assert.deepEqual([tba.code, tba.unit], ['TBA', 'µmol/L']);
  assert.equal(BW.showControls('\x1bEA\r\nB\x00'), '<ESC>EA<CR>\nB<NUL>');
  const garbage = Array.from({ length: 200 }, (_, i) => String.fromCharCode(0xc0 + (i % 60))).join('');
  assert.equal(BW.captureStats(garbage).garbled, true, 'a wrong speed gives mostly unreadable characters');
  assert.equal(BW.captureStats(vs2).garbled, false);
  assert.equal(BW.captureStats(vs2).lineEnds, 'CR LF');
});

// ---------- captures ----------
test('every printout text is kept as a capture; one that cannot be read is kept, explained, and not an error', () => {
  const t = fresh();
  const ok = t.call('POST', '/api/bloodwork/import', { fileName: 'log.txt', text: printout('26000301'), source: 'file' });
  assert.equal(ok.imported, 1);
  const c = t.state.bloodwork.captures.find((x) => x.id === ok.captureId);
  assert.deepEqual([c.status, c.source, c.text, c.imported], ['READ', 'file', printout('26000301'), 1], 'kept exactly as it arrived');
  // Text the reader does not recognize: kept (status 200, with the reason), so nothing the analyzer sent is lost.
  const bad = t.call('POST', '/api/bloodwork/import', { fileName: 'Pasted', text: 'Hello\r\nThis is not a printout\r\n', source: 'paste' });
  assert.deepEqual([bad.imported, bad.error.startsWith('No results were found')], [0, true]);
  const kept = t.state.bloodwork.captures.find((x) => x.id === bad.captureId);
  assert.equal(kept.status, 'NOT_READ');
  const garbage = Array.from({ length: 200 }, (_, i) => String.fromCharCode(0xc0 + (i % 60))).join('');
  assert.match(t.call('POST', '/api/bloodwork/import', { fileName: 'x', text: garbage, source: 'serial', session: 's9' }).error, /speed, data bits, parity and stop bits/);
  // The list and the detail; GETs change nothing.
  const before = JSON.stringify(t.state);
  const list = t.call('GET', '/api/bloodwork/captures').captures;
  assert.deepEqual(list.slice(0, 3).map((x) => x.status), ['NOT_READ', 'NOT_READ', 'READ']);
  assert.ok(!('text' in list[0]));
  const d = t.call('GET', `/api/bloodwork/captures/${ok.captureId}`);
  assert.ok(d.visible.includes('<CR>\n') && d.readable.includes('Patient ID: 26000301') && !d.readable.includes('\r'));
  assert.equal(d.results.length, 1);
  assert.equal(t.call('GET', `/api/bloodwork/captures/${ok.captureId}/file`).content, printout('26000301'));
  assert.equal(t.call('GET', '/api/bloodwork').captures.notRead, 2);
  assert.equal(JSON.stringify(t.state), before);
  // Hemavet sheets are not captures, and an unreadable sheet is still refused as before.
  assert.match(t.fails('POST', '/api/bloodwork/import', { fileName: 'x.xls', grid: [['a']] }), /No results were found/);
});

test('reading a capture again replaces results nobody has touched, keeps ones that were reviewed, and can be told the analyzer', () => {
  const t = fresh();
  const text = printout('26000302').replace(/^.*VETSCAN VS2.*\r\n/m, '');   // no header: the analyzer is unknown
  const first = t.call('POST', '/api/bloodwork/import', { fileName: 'cap', text, source: 'paste' });
  const r1 = t.state.bloodwork.results.find((x) => x.id === first.results[0].id);
  assert.equal(r1.instrument, 'ABAXIS');
  const again = t.call('POST', `/api/bloodwork/captures/${first.captureId}/read`, { instrument: 'VS2' });
  assert.deepEqual([again.imported, again.replaced], [1, 1]);
  assert.ok(!t.state.bloodwork.results.some((x) => x.id === r1.id), 'the untouched result was replaced');
  const r2 = t.state.bloodwork.results.find((x) => x.id === again.results[0].id);
  assert.equal(r2.instrument, 'VS2');
  assert.match(r2.history[0].action, /read again, 1 earlier result replaced/);
  // Once released, a result stays; reading again finds it already imported.
  t.call('POST', `/api/bloodwork/results/${r2.id}/release`, {});
  const third = t.call('POST', `/api/bloodwork/captures/${first.captureId}/read`, { instrument: 'VS2' });
  assert.deepEqual([third.imported, third.duplicates, third.replaced], [0, 1, 0]);
  assert.equal(t.state.bloodwork.results.find((x) => x.id === r2.id).status, 'RELEASED');
  // Removing the capture leaves its results.
  t.call('POST', `/api/bloodwork/captures/${first.captureId}/remove`, {});
  assert.ok(t.state.bloodwork.results.some((x) => x.id === r2.id));
  assert.equal(t.core.handle('GET', `/api/bloodwork/captures/${first.captureId}`).status, 404);
});

test('a printout that reaches the listener in two parts is read as one; the half-printout\'s untouched result is replaced', () => {
  const t = fresh();
  const whole = printout('26000303');
  const cut = whole.indexOf('BUN');
  const a = listen(t, whole.slice(0, cut));
  assert.equal(t.state.bloodwork.results.find((x) => x.id === a.results[0].id).analytes.length, 5);
  t.wait(15);
  const b = listen(t, whole.slice(cut));
  assert.deepEqual([b.imported, b.replaced, b.joinedTo], [1, 1, a.captureId]);
  const r = t.state.bloodwork.results.find((x) => x.id === b.results[0].id);
  assert.deepEqual([r.analytes.length, r.sampleId, r.instrument, r.testedOn, r.status], [14, '26000303', 'VS2', '2026-11-05', 'TO_REVIEW']);
  assert.ok(!t.state.bloodwork.results.some((x) => x.id === a.results[0].id));
  const caps = t.state.bloodwork.captures;
  assert.deepEqual([caps.find((x) => x.id === a.captureId).status, caps.find((x) => x.id === a.captureId).joinedInto], ['JOINED', b.captureId]);
  assert.match(t.fails('POST', `/api/bloodwork/captures/${a.captureId}/read`, {}), /read together with capture/);
  assert.equal(t.call('POST', `/api/bloodwork/captures/${b.captureId}/read`, {}).imported, 1, 'reading the second again reads both parts');
  assert.equal(t.call('GET', `/api/bloodwork/captures/${a.captureId}`).results.length, 1);
  // Not joined: another listening session, too long after, a complete printout, or a first part already reviewed.
  const c = listen(t, whole.replace('26000303', '26000304').slice(0, cut), 'listen-2');
  t.wait(15);
  assert.equal(listen(t, whole.slice(cut), 'listen-3').joinedTo, null, 'another session');
  t.wait(300);
  assert.equal(listen(t, whole.slice(cut), 'listen-2').joinedTo, null, 'more than two minutes later');
  const d = listen(t, whole.replace('26000303', '26000305').slice(0, cut), 'listen-4');
  t.call('POST', `/api/bloodwork/results/${d.results[0].id}/assign`, { phl: '26000305' });
  t.wait(10);
  assert.equal(listen(t, whole.slice(cut), 'listen-4').joinedTo, null, 'its first part was touched');
  t.wait(10);
  assert.equal(listen(t, printout('26000306'), 'listen-4').joinedTo, null, 'a whole printout stands alone');
  assert.ok(c.captureId);
});

test('read captures give up their text to keep within the budget; ones not read keep it', () => {
  const t = fresh();
  const big = `${printout('26000307')}\r\n${'Instrument note\r\n'.repeat(11_000)}`;   // about 200,000 characters
  const notRead = t.call('POST', '/api/bloodwork/import', { fileName: 'junk', text: 'nothing useful\r\n'.repeat(12_000), source: 'paste' });
  const ids = [];
  for (let i = 0; i < 7; i++) ids.push(t.call('POST', '/api/bloodwork/import', { fileName: `big${i}`, text: big.replace('Instrument note', `Note ${i}`), source: 'paste' }).captureId);
  const caps = t.state.bloodwork.captures;
  const total = caps.reduce((n, c) => n + c.text.length, 0);
  assert.ok(total <= 1_000_000 + 200_000, `kept ${total} characters`);
  assert.equal(caps.find((c) => c.id === ids[0]).textDropped, true, 'the oldest read capture gave up its text');
  assert.equal(caps.find((c) => c.id === ids.at(-1)).textDropped, false, 'the newest keeps it');
  assert.equal(caps.find((c) => c.id === notRead.captureId).textDropped, false, 'a capture not read is kept');
  assert.match(t.fails('POST', `/api/bloodwork/captures/${ids[0]}/read`, {}), /removed to save space/);
  // The same unreadable file read again (it stays in the instrument folder) does not make another capture.
  const n = caps.length;
  t.call('POST', '/api/bloodwork/import', { fileName: 'junk', text: 'nothing useful\r\n'.repeat(12_000), source: 'paste' });
  assert.equal(t.state.bloodwork.captures.length, n);
});

// ---------- matching ----------
test('an unmatched sample ID suggests MHL numbers close to it on open requests (requests with Bloodwork first)', () => {
  const near = BW.nearIds('26000337', [{ phl: '26000327', label: '1' }, { phl: '26000372', label: '2' }, { phl: '26000330', label: 'M-17' }]);
  assert.deepEqual(near.map((x) => [x.phl, x.reason]), [['26000327', 'one digit different'], ['26000330', 'one digit different']]);
  assert.deepEqual(BW.nearIds('26000723', [{ phl: '26000273' }, { phl: '26000732' }, { phl: '26070023' }]).map((x) => x.reason), ['two digits swapped', 'two digits swapped']);
  assert.deepEqual(BW.nearIds('2600327', [{ phl: '26000327' }]).map((x) => x.reason), ['a digit missing']);
  assert.deepEqual(BW.nearIds('260003270', [{ phl: '26000327' }]).map((x) => x.reason), ['an extra digit']);
  assert.deepEqual(BW.nearIds('m-17', [{ phl: '26000330', label: 'M-17' }]).map((x) => x.reason), ['the animal ID, not the MHL number']);
  assert.deepEqual(BW.nearIds('12', [{ phl: '26000330', label: '12' }]), [], 'too short to guess');
  const t = fresh();
  const bre = t.state.requests.find((r) => r.number === '260102');
  const phl = t.state.subjects.find((s) => s.requestId === bre.id).phl;
  const typo = phl.slice(0, 6) + phl[7] + phl[6];
  const res = t.call('POST', '/api/bloodwork/import', { fileName: 't', text: printout(typo), source: 'paste' });
  assert.equal(res.unmatched, 1);
  const d = t.call('GET', `/api/bloodwork/results/${res.results[0].id}`);
  const hit = d.suggestions.find((x) => x.phl === phl);
  assert.deepEqual([hit.requestNumber, hit.reason, hit.blood], ['260102', 'two digits swapped', true]);
  assert.equal(d.captureId, res.captureId);
  assert.equal(t.call('GET', '/api/bloodwork').unmatched.find((r) => r.id === res.results[0].id).suggestion.phl, d.suggestions[0].phl);
  // Assigning a suggestion matches the result.
  assert.equal(t.call('POST', `/api/bloodwork/results/${res.results[0].id}/assign`, { phl }).result?.status ?? t.state.bloodwork.results.find((x) => x.id === res.results[0].id).status, 'TO_REVIEW');
});

// ---------- listener settings ----------
test('the listener\'s port settings are checked and saved with the data', () => {
  assert.deepEqual(readSerialSettings({}), SERIAL_DEFAULTS);
  assert.deepEqual(readSerialSettings({ baudRate: '19200', dataBits: 7, parity: 'even', stopBits: '2', flowControl: 'hardware', signals: false, gapSeconds: 200 }),
    { baudRate: 19200, dataBits: 7, parity: 'even', stopBits: 2, flowControl: 'hardware', signals: false, gapSeconds: 60, instrument: '' });
  assert.equal(readSerialSettings({ instrument: 'PICCOLO' }).instrument, 'PICCOLO');
  assert.deepEqual(readSerialSettings({ baudRate: 1234, parity: 'mark', flowControl: 'xon', gapSeconds: 1 }), { ...SERIAL_DEFAULTS, gapSeconds: 3 });
  const t = fresh();
  assert.deepEqual(t.call('GET', '/api/bloodwork').serialListener, SERIAL_DEFAULTS);
  t.call('PUT', '/api/settings', { serialListener: { baudRate: 4800, gapSeconds: 20 } });
  assert.deepEqual(t.call('GET', '/api/bloodwork').serialListener, { ...SERIAL_DEFAULTS, baudRate: 4800, gapSeconds: 20 });
});

test('the standalone bundle has the listener settings, the captures pages and the cleaner', () => {
  const src = bundleModules();
  for (const s of ['Close PuTTY first', 'bufferSize: 65536', 'setSignals', 'windows-1252', 'Analyzer captures', 'renderCapture', 'serialpill', 'beforeunload', 'Did you mean', 'cleanPrintout', 'decodeInstrumentText']) assert.ok(src.includes(s), s);
});

// ---------- regressions found in review ----------
test('a long log is read whole on its first import though only 200,000 characters are kept; importing it again finds it already imported', () => {
  const t = fresh();
  const many = Array.from({ length: 400 }, (_, i) => printout(String(27000000 + i))).join('\r\n');   // about 290,000 characters
  assert.ok(many.length > 200_000);
  const first = t.call('POST', '/api/bloodwork/import', { fileName: 'day.log', text: many, source: 'folder' });
  assert.equal(first.imported, 400, 'every printout is read');
  const cap = t.state.bloodwork.captures.find((c) => c.id === first.captureId);
  assert.deepEqual([cap.cut, cap.status, cap.text.length], [true, 'READ', 200_000]);
  assert.match(cap.error, /first 200,000 characters/);
  const n = t.state.bloodwork.captures.length;
  const again = t.call('POST', '/api/bloodwork/import', { fileName: 'day.log', text: many, source: 'folder' });
  assert.deepEqual([again.imported, again.duplicates, again.captureId, t.state.bloodwork.captures.length], [0, 400, first.captureId, n], 'no second capture');
});

test('the listener joins across a stray blank capture, a pause before the sample ID, and a printout sent line by line', () => {
  const t = fresh();
  const whole = printout('26000308');
  const cut = whole.indexOf('BUN');
  listen(t, whole.slice(0, cut), 'L1');
  t.wait(5); listen(t, '\r\n\x11', 'L1');   // a stray line end (the listener no longer sends these, but the LIMS steps past them)
  t.wait(5);
  const b = listen(t, whole.slice(cut), 'L1');
  assert.equal(t.state.bloodwork.results.find((x) => x.id === b.results[0].id).analytes.length, 14);
  // Cut just before "Patient ID": the start alone waits; the rest, starting with the ID, is read with it.
  const id = whole.indexOf('Patient ID');
  const head = listen(t, whole.slice(0, id).replace('26000308', '26000309'), 'L2');
  assert.deepEqual([head.imported, head.waiting], [0, true]);
  assert.match(head.error, /Only the start of a printout so far/);
  t.wait(5);
  const rest = listen(t, whole.slice(id).replace('26000308', '26000309'), 'L2');
  const r = t.state.bloodwork.results.find((x) => x.id === rest.results[0].id);
  assert.deepEqual([rest.joinedTo, r.instrument, r.testedOn, r.analytes.length], [head.captureId, 'VS2', '2026-11-05', 14]);
  // Header, then the date, then the ID and results: three parts, one printout.
  const lines = whole.replace('26000308', '26000310').split('\r\n');
  const p1 = listen(t, `${lines.slice(0, 3).join('\r\n')}\r\n`, 'L3'); t.wait(4);
  const p2 = listen(t, `${lines.slice(3, 5).join('\r\n')}\r\n`, 'L3'); t.wait(4);
  const p3 = listen(t, lines.slice(5).join('\r\n'), 'L3');
  assert.deepEqual([p1.waiting, p2.joinedTo, p3.joinedTo, p3.imported], [true, p1.captureId, p2.captureId, 1]);
  assert.equal(t.state.bloodwork.results.find((x) => x.id === p3.results[0].id).sampleId, '26000310');
});

test('two headerless printouts close together are not merged: both have results for the same analytes', () => {
  const t = fresh();
  const headless = (phl) => printout(phl).replace(/^.*VETSCAN VS2.*\r\n/m, '').replace('Patient ID:', 'Patient:').replace(/Printed by VS2.*$/m, '');
  const a = listen(t, headless('26000311'), 'L9');
  t.wait(40);
  const b = listen(t, headless('26000312').replace('ALT      41', 'ALT      44'), 'L9');
  assert.equal(b.joinedTo, null);
  assert.equal(b.imported, 1);
  assert.ok(t.state.bloodwork.results.some((x) => x.id === a.results[0].id), 'the first one stays');
});

test('reading again never brings back a rejected result, and the analyzer chosen is kept (work it out clears it)', () => {
  const t = fresh();
  const res = t.call('POST', '/api/bloodwork/import', { fileName: 'p', text: printout('26000313'), source: 'paste' });
  t.call('POST', `/api/bloodwork/results/${res.results[0].id}/reject`, { reason: 'QC failed, rerun' });
  const again = t.call('POST', `/api/bloodwork/captures/${res.captureId}/read`, {});
  assert.deepEqual([again.imported, again.duplicates], [0, 1]);
  // A printout that names its analyzer is taken at its word; a choice only fills in for one that does not.
  const pic = readFileSync(path.join(here, '..', 'samples', 'instruments', 'Piccolo-session-2026-11-05.txt'), 'utf8');
  const p = t.call('POST', '/api/bloodwork/import', { fileName: 'pic', text: pic, source: 'paste', instrument: 'VS2' });
  assert.ok(p.results.every((x) => t.state.bloodwork.results.find((y) => y.id === x.id).instrument === 'PICCOLO'));
  const headless = printout('26000314').replace(/^.*VETSCAN VS2.*\r\n/m, '').replace(/Printed by VS2.*$/m, '');
  const h = t.call('POST', '/api/bloodwork/import', { fileName: 'h', text: headless, source: 'paste', instrument: 'PICCOLO' });
  assert.equal(t.state.bloodwork.results.find((x) => x.id === h.results[0].id).instrument, 'PICCOLO');
  const h2 = t.call('POST', `/api/bloodwork/captures/${h.captureId}/read`, { instrument: '' });
  assert.equal(t.state.bloodwork.results.find((x) => x.id === h2.results[0].id).instrument, 'ABAXIS');
  assert.equal(t.state.bloodwork.captures.find((c) => c.id === h.captureId).instrument, '');
});

test('past 300 captures whole read chains go together, so no part is left behind', () => {
  const t = fresh();
  const whole = printout('26000315');
  const cut = whole.indexOf('BUN');
  const a = listen(t, whole.slice(0, cut), 'J'); t.wait(5);
  const b = listen(t, whole.slice(cut), 'J');
  assert.equal(b.joinedTo, a.captureId);
  for (let i = 0; i < 305; i++) t.call('POST', '/api/bloodwork/import', { fileName: `p${i}`, text: `nothing ${i}`, source: 'paste' });
  for (let i = 0; i < 305; i++) t.call('POST', '/api/bloodwork/import', { fileName: `r${i}`, text: printout(String(28000000 + i)), source: 'paste' });
  const ids = new Set(t.state.bloodwork.captures.map((c) => c.id));
  assert.ok(t.state.bloodwork.captures.length <= 610);
  assert.equal(ids.has(a.captureId), ids.has(b.captureId), 'the two parts stay or go together');
  for (const c of t.state.bloodwork.captures.filter((x) => x.joinedInto)) assert.ok(ids.has(c.joinedInto), 'no part points at a removed capture');
  // The saved size is what counts: control characters take six characters each.
  const kept = t.state.bloodwork.captures.reduce((n, c) => n + JSON.stringify(c.text).length, 0);
  assert.ok(kept <= 600_000 + 210_000, `kept ${kept}`);
});

test('the cleaner reads parameters that look like text, keeps µ after a command, reads underlining both ways, and is fast', () => {
  const read = (text) => BW.parseAbaxis(text);
  const base = 'VETSCAN VS2\r\nPatient ID: 26000316\r\nALB 3.1 g/dL 2.5-4.8\r\nTBA 12 µmol/L 0-35\r\n';
  const cases = {
    'ESC ! "0"': base.replace('Patient', '\x1b!0Patient'),
    'ESC ! 0x80': base.replace('Patient', '\x1b!€Patient'),
    'ESC - "1" (underline on)': base.replace('ALB', '\x1b-1ALB'),
    'ESC ( B': base.replace('Patient', '\x1b(BPatient'),
    'GS V "B" 0 (cut)': `${base}\x1dVB\x00`,
    'ESC E then µ': base.replace('µmol', '\x1bEµmol'),
    'underline _<BS>x': base.replace('Patient', [...'Patient'].map((c) => `_\b${c}`).join('')),
    'underline x<BS>_': base.replace('Patient', [...'Patient'].map((c) => `${c}\b_`).join('')),
    'ESC * bit image': base.replace('Patient', '\x1b*\x00\x03\x00\x41\x42\x43Patient'),
    'ESC E 1 (POS bold with a binary flag)': base.replace('Patient', '\x1bE\x01Patient'),
  };
  for (const [name, text] of Object.entries(cases)) {
    const p = read(text);
    assert.deepEqual([p.sampleId, p.analytes.map((a) => a.code).join(','), p.analytes.find((a) => a.code === 'TBA')?.unit], ['26000316', 'ALB,TBA', 'µmol/L'], name);
  }
  assert.equal(BW.cleanPrintout('\x1bE105 mg/dL'), '105 mg/dL', 'bold (ESC/P) followed by digits keeps them');
  assert.equal(BW.showControls('a\rb\rc'), 'a<CR>\nb<CR>\nc', 'CR-only line ends are shown one per line');
  const started = Date.now();
  BW.cleanPrintout('A\b'.repeat(100_000));
  assert.ok(Date.now() - started < 300, 'one pass, not a loop per backspace');
});

test('the list shows a suggestion only when one MHL number is closest; an unreadable folder file is noted once', () => {
  const cands = [{ phl: '26000321' }, { phl: '26000322' }, { phl: '26000312' }];
  assert.equal(BW.bestNearId('26000320', cands), null, 'one digit off fits several animals');
  assert.equal(BW.bestNearId('26000921', [...cands, { phl: '26000912' }]).phl, '26000912', 'a swap beats a single different digit');
  const t = fresh();
  const before = t.state.audit.filter((a) => a.action === 'BLOODWORK_NOT_READ').length;
  for (let i = 0; i < 3; i++) t.call('POST', '/api/bloodwork/import', { fileName: 'odd.txt', text: 'Not a printout\r\n', source: 'folder' });
  assert.equal(t.state.audit.filter((a) => a.action === 'BLOODWORK_NOT_READ').length, before + 1);
});
