// Tests for version 15 of the pilot (December 2026, the lab's request): NAS budgets brought up to date from the
// spreadsheet NAS exports of a service area's open work ("YourOpenWork.xlsx", sheet "Your Work"), and a NAS budgets page
// under Billing. Everything here uses the made-up sample (pilot/samples/nas-open-work, written by
// tools/nas-samples/make_nas_sample.py) or grids written in the tests; no real NAS data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createCore, upgradeToV15 } from '../core/core.mjs';
import { seedState } from '../core/seed.mjs';
import { readSheets } from '../core/sheets.mjs';
import * as N from '../core/nasimport.mjs';
import { bundleModules } from '../build-standalone.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const lims = path.resolve(here, '..', '..');
const priceList = JSON.parse(readFileSync(path.join(lims, 'src', 'SeedData', 'price-list-CY2027.json'), 'utf8'));
const ihcCatalog = JSON.parse(readFileSync(path.join(lims, 'src', 'SeedData', 'ihc-assays.json'), 'utf8'));
const TODAY = '2026-12-14';
const seeded = seedState({ priceList, ihcCatalog, today: TODAY });
const SAMPLE = path.join(here, '..', 'samples', 'nas-open-work', 'NAS-open-work-sample.xlsx');
const sampleSheets = (await readSheets(new Uint8Array(readFileSync(SAMPLE)), 'NAS-open-work-sample.xlsx')).sheets;

function fresh(state = structuredClone(seeded)) {
  state.settings.initials = 'FE';
  const core = createCore({ state, priceList, ihcCatalog, clock: { today: () => TODAY, now: () => `${TODAY}T10:00:00` } });
  const call = (method, p, body = null, query = {}) => { const r = core.handle(method, p, query, body); if (r.status !== 200) throw new Error(`${method} ${p}: ${r.json?.error}`); return r.file || r.json; };
  const fails = (method, p, body = null, query = {}) => { const r = core.handle(method, p, query, body); assert.notEqual(r.status, 200, `${method} ${p} should fail`); return r.json.error; };
  const nas = (number) => state.nas.find((n) => n.number === number);
  const req = (number) => state.requests.find((r) => r.number === number);
  return { state, core, call, fails, nas, req };
}
const HEAD = ['Request ID', 'Submitted', 'Requester', 'Supervisor', 'Lead Service Area', 'Status', 'Estimate', 'Tags', 'Total Billed Amount', 'Institute/Division',
  'Study or Project Name. Helps groups with more than one NCI-F PID funding source keep track', 'Annual FY Budget.  Enter value. e.g. 10,000  Omit the dollar sign.  ',
  'Approval Expiry Date (Select. Click header to change year.', 'Colleagues / Authorized Users: List staff', 'Additional Comments', 'Financial account, NCI-F Project ID (e.g., 602.001.001.00#)',
  'Preferred Annual Approval Billing Start Date'];
const MHL = 'Molecular Histopathology Laboratory (MHL)';
// A row in the export's column order, from a few fields.
const row = ({ id, status = 'Work In Progress', estimate = '$1,000.00', billed = '$0.00', requester = 'Pat Example', supervisor = 'Example, Pat', area = MHL, project = 'Test project', expires = 'N/A', account = 'N/A', fy = 'N/A' }) =>
  [id, '46360.5', requester, supervisor, area, status, estimate, 'ODRS/OSTR (-)', billed, 'NCI-Center for Cancer Research - Bethesda', project, fy, expires, 'N/A', 'N/A', account, 'N/A'];
const sheet = (rows, extra = {}) => [{ name: 'Your Work', hidden: false, date1904: false, grid: [HEAD, ...rows.map(row)], ...extra }];

// ---------- reading the export ----------
test('the sample export is read: every column found by its heading, 18 MHL rows, one of another service area', () => {
  const read = N.readNasExport(sampleSheets, { today: TODAY });
  assert.equal(read.ok, true);
  assert.equal(read.sheetName, 'Your Work');
  assert.equal(read.headerRow, 1);
  assert.deepEqual(read.columns.map((c) => c.key), N.NAS_COLUMNS.map((c) => c.key));
  assert.equal(read.rows.length, 18);
  assert.deepEqual(read.other.map((r) => r.id), ['CS900506']);
  const sato = read.rows.find((r) => r.id === 'CS900474');
  assert.deepEqual([sato.status, sato.kind, sato.estimate, sato.billed, sato.submitted], ['Work In Progress', 'AUTHORIZED', 4800, 1200, '2026-12-10']);
  const cruz = read.rows.find((r) => r.id === 'CS900503');
  assert.deepEqual([cruz.requester.last, cruz.requester.first], ['de la Cruz', 'Rosa']);   // from the supervisor column, the same person
  assert.equal(cruz.institute, 'WGMCC');   // "WGMCC\r\n-N/A": the line break and the empty division gone
  assert.deepEqual([cruz.fyBudget, cruz.expires, cruz.billingStart], [10000, '2027-09-30', '2026-10-01']);
  const ortiz = read.rows.find((r) => r.id === 'CS900507');
  assert.equal(ortiz.estimate, null);   // "TBD"
  assert.deepEqual(ortiz.notes, ['Total Billed Amount: “see invoice” is not an amount.', 'Approval Expiry Date: “next September” is not a date.']);
});

test('cells: amounts, dates, Excel escapes, names and statuses as NAS writes them', () => {
  for (const [v, want] of [['$4,250.00', 4250], ['4,250.37 ', 4250.37], ['$0.00', 0], ['(250.00)', -250], ['$ (250.00)', -250], ['-$1,000.5', -1000.5], ['1,000.00 USD', 1000], ['1.005', 1.01],
    ['1200', 1200], ['N/A', null], ['', null], ['n/a', null], ['-', null]]) {
    assert.deepEqual(N.parseMoney(v), { value: want }, v);
  }
  for (const bad of ['$1,2O0.00', 'see invoice', '12,34', '$']) assert.ok(N.parseMoney(bad).error, bad);
  assert.deepEqual(N.parseNasDate('46366.6879347222', TODAY), { value: '2026-12-10' });   // Submitted, with its time of day
  assert.deepEqual(N.parseNasDate('08/27/2027', TODAY), { value: '2027-08-27' });
  assert.deepEqual(N.parseNasDate('N/A', TODAY), { value: '' });
  assert.ok(N.parseNasDate('13/45/2027', TODAY).error);
  assert.equal(N.cleanText('WGMCC_x000D_\n-N/A'), 'WGMCC -N/A');
  assert.equal(N.cleanInstitute('WGMCC_x000D_\n-N/A'), 'WGMCC');
  assert.equal(N.cleanInstitute('NCI-Center for Cancer Research - Bethesda'), 'NCI-Center for Cancer Research - Bethesda');
  assert.equal(N.cleanText('  N/A '), '');
  const names = (s) => { const n = N.splitName(s); return `${n.first}|${n.last}`; };
  assert.equal(names('Lindgren, Tove'), 'Tove|Lindgren');
  assert.equal(names('Ronan St Clair'), 'Ronan|St Clair');
  assert.equal(names('Yasmin El Amrani'), 'Yasmin|El Amrani');
  assert.equal(names('Pieter van der Berg'), 'Pieter|van der Berg');
  assert.equal(names('Pat Example Jr.'), 'Pat|Example Jr.');
  assert.equal(names('Cher'), '|Cher');
  assert.deepEqual(['Work In Progress', 'Fully Reviewed and Authorized', 'Pending Requester Acceptance', 'Pending Fiscal Authority Review', 'Cancelled', 'Work Completed', 'On the moon',
    'Fully Reviewed & Authorized', 'Pending Completion', 'Under review', 'Not Yet Authorized', 'Unauthorized', 'Unapproved', 'Pending Cancellation'].map(N.statusKind),
    ['AUTHORIZED', 'AUTHORIZED', 'PENDING', 'PENDING', 'ENDED', 'ENDED', 'UNKNOWN', 'AUTHORIZED', 'PENDING', 'PENDING', 'PENDING', 'PENDING', 'PENDING', 'PENDING']);
  assert.ok(N.parseMoney('--5').error);
  assert.equal(N.projectFrom('600.999.99.01.024.001.0001.001.0001'), '');   // too long for a project number
  assert.equal(N.guessType('Histology if needed'), 'TRM-HSTAIN');
  assert.equal(N.nasKey(' cs-012345 '), 'CS012345');
  assert.equal(N.projectFrom('# 600.999.99.01.024.001.0001.001'), '600.999.99.01.024.001.0001.001');
  assert.equal(N.projectFrom('600.999.99'), '');   // only part of one
  assert.equal(N.projectFrom('25X0012345.01'), '25X0012345.01');
  assert.equal(N.projectFrom('ABCD CAN 1234567'), '');
  assert.equal(N.projectFrom('4,250.37'), '');
});

test('the headings are found below title rows, in any order, and a longer heading does not take a column it only starts like', () => {
  const grid = [['Your open work'], ['Exported 12/14/2026'], [], ['Status', 'Requester email', 'Request ID', 'Estimate', 'Requester'], ['Work In Progress', 'x@nih.gov', 'CS000001', '$5.00', 'Ann Lee']];
  const read = N.readNasExport([{ name: 'Hidden', hidden: true, grid: [HEAD, row({ id: 'CS999999' })] }, { name: 'Open', hidden: false, grid }], { today: TODAY });
  assert.equal(read.sheetName, 'Open');   // a visible sheet first
  assert.equal(read.headerRow, 4);
  assert.equal(read.columns.find((c) => c.key === 'requester').col, 4);
  assert.deepEqual([read.rows[0].id, read.rows[0].requester.last, read.rows[0].estimate], ['CS000001', 'Lee', 5]);
  const noEstimate = N.readNasExport([{ name: 'S', grid: [['Request ID', 'Status', 'Requester'], ['CS000001', 'Work In Progress', 'A B']] }], { today: TODAY });
  assert.equal(noEstimate.ok, false);
  assert.match(noEstimate.error, /no Estimate column/);
  assert.match(N.readNasExport([{ name: 'S', grid: [['Animal ID', 'Group']] }], { today: TODAY }).error, /does not look like the NAS open-work export/);
});

test('lines without a Request ID and repeated Request IDs are left out and reported', () => {
  const grid = [HEAD, row({ id: 'CS000001' }), row({ id: '' }), row({ id: 'cs000001' }), [], row({ id: 'X12' }), row({ id: '#' })];
  const read = N.readNasExport([{ name: 'S', grid }], { today: TODAY });
  assert.deepEqual(read.rows.map((r) => r.id), ['CS000001', 'X12']);
  assert.deepEqual(read.problems.map((p) => [p.line, p.text]), [[3, 'No Request ID, so the line was left out.'], [4, 'CS000001 is on line 2 too, so this line was left out.'], [7, '“#” is not a Request ID, so the line was left out.']]);
  assert.match(read.rows[1].notes[0], /does not look like a NAS request ID/);
});

// ---------- the plan ----------
test('checking the sample against the seed: updates, NAS requests to add, ones waiting for authorization, and one missing', () => {
  const t = fresh();
  const before = structuredClone(t.state.nas);
  const { plan, closable, file } = t.call('POST', '/api/nas/import/check', { fileName: 'NAS-open-work-sample.xlsx', sheets: sampleSheets });
  assert.deepEqual(t.state.nas, before);   // checking changes nothing
  assert.equal(file.rows, 18);
  assert.equal(plan.updates.length, 12);
  const upd = (number) => plan.updates.find((u) => u.number === number);
  // Authorized in NAS at a new estimate: the LIMS's authorization follows.
  assert.deepEqual(upd('CS900430').changes.find((c) => c.field === 'authorized'), { field: 'authorized', label: 'Authorized', from: 3000, to: 3500, kind: 'budget' });
  // A revised estimate waiting for the requester: the authorization stays, the new estimate is kept beside it.
  const pet = upd('CS900441');
  assert.ok(!pet.changes.some((c) => c.field === 'authorized'));
  assert.equal(pet.changes.find((c) => c.field === 'pendingEstimate').to, 3100);
  assert.match(pet.warnings.join(' '), /new estimate of \$3,100\.00 that is not authorized yet; the LIMS keeps the \$2,400\.00/);
  assert.match(upd('CS900446').warnings.join(' '), /approval expired on 30 Nov 2026/);
  // Billing in NAS from before the LIMS counts against what is left.
  assert.equal(upd('CS900474').budget.remaining, 3600);
  assert.deepEqual(plan.add.map((a) => a.id), ['CS900501', 'CS900502', 'CS900503']);
  assert.match(plan.add[0].warnings.join(' '), /billed \$6,512\.75, \$112\.75 more than its \$6,400\.00 estimate/);
  assert.equal(plan.add[1].project, '600.616.15.01.024.001.0099.001');
  assert.deepEqual(plan.waiting.map((w) => [w.id, w.kind]), [['CS900504', 'PENDING'], ['CS900505', 'PENDING'], ['CS900507', 'AUTHORIZED']]);
  assert.deepEqual(plan.missing.map((m) => [m.number, m.neverImported]), [['CS900477', true]]);   // the closed CS900389 is not listed
  assert.deepEqual(closable, [t.nas('CS900477').id]);
  assert.deepEqual(plan.other.map((r) => r.id), ['CS900506']);
});

test('NAS shows estimates to the dollar: a whole-dollar estimate within a dollar of the authorization keeps the cents', () => {
  assert.equal(N.sameEstimate(4250, 4250.37), true);
  assert.equal(N.sameEstimate(4251, 4250.37), false);
  assert.equal(N.sameEstimate(4250.5, 4250.37), false);   // not a whole-dollar figure: it is what NAS says
  assert.equal(N.sameEstimate(4776, 4776.99), true);   // cut to the dollar
  assert.equal(N.sameEstimate(4777, 4776.5), true);    // rounded
  const t = fresh();
  t.nas('CS900471').authorized = 4999.6;
  const { plan } = t.call('POST', '/api/nas/import/check', { sheets: sheet([{ id: 'CS900471', estimate: '$5,000.00' }]) });
  assert.ok(!plan.updates[0].changes.some((c) => c.field === 'authorized'));
  // And billing less than a dollar over the estimate is not worth a warning.
  assert.deepEqual(N.rowWarnings({ estimate: 2894, billed: 2894.12 }, TODAY), []);
});

// ---------- applying it ----------
test('importing the sample updates the seed\'s NAS requests, adds the authorized new ones, logs it, and a second import changes nothing', () => {
  const t = fresh();
  const res = t.call('POST', '/api/nas/import', { fileName: 'NAS-open-work-sample.xlsx', sheets: sampleSheets, add: 'all', close: [] });
  assert.deepEqual([res.import.rows, res.import.updated, res.import.added, res.import.waiting, res.import.missing, res.import.closed], [18, 12, 3, 3, 1, 0]);
  assert.equal(t.nas('CS900430').authorized, 3500);
  assert.deepEqual([t.nas('CS900441').authorized, t.nas('CS900441').pendingEstimate, t.nas('CS900441').nasStatus], [2400, 3100, 'Pending Requester Acceptance']);
  assert.deepEqual([t.nas('CS900474').billed, t.nas('CS900474').billedOn, t.nas('CS900474').nasInfo.projectName], [1200, TODAY, 'RNAscope on glioma blocks (first 6 blocks done before the LIMS)']);
  const added = t.nas('CS900502');
  assert.deepEqual([added.requester.last, added.requester.first, added.authorized, added.project, added.type, added.n, added.source, added.closed],
    ['Brandt', 'Helena', 1850, '600.616.15.01.024.001.0099.001', '', null, 'NAS', false]);   // the Supervisor is the investigator (question 93)
  assert.deepEqual([added.contact.last, added.contact.first], ['Oyelaran', 'Quinn'], 'the requester is the contact');
  assert.equal(added.nasInfo.supervisor, 'Brandt, Helena');
  assert.ok(!t.nas('CS900504'));   // not authorized yet
  assert.equal(t.nas('CS900477').inOpenWork, undefined);   // never in an export: not marked
  assert.equal(t.state.nasImports.length, 1);
  assert.ok(t.state.audit.some((a) => a.action === 'NAS_UPDATED' && /CS900430 from NAS-open-work-sample\.xlsx: .*Authorized \$3000\.00 to \$3500\.00/.test(a.detail)));
  assert.ok(t.state.audit.some((a) => a.action === 'NAS_IMPORT'));
  const again = t.call('POST', '/api/nas/import/check', { sheets: sampleSheets }).plan;
  assert.deepEqual([again.updates.length, again.unchanged.length, again.add.length], [0, 15, 0]);
  assert.ok(again.unchanged.find((u) => u.number === 'CS900441').warnings.length);   // still something to check
  assert.equal(t.call('GET', '/api/nas').lastImport.id, res.import.id);
  const d = t.call('GET', `/api/nas/${t.nas('CS900430').id}`);
  assert.match(d.history[0].detail, /Authorized/);
});

test('only the ticked new NAS requests are added, and only missing or finished ones can be closed', () => {
  const t = fresh();
  const res = t.call('POST', '/api/nas/import', { sheets: sampleSheets, add: ['cs900503'], close: [t.nas('CS900477').id] });
  assert.deepEqual([res.import.added, res.import.closed], [1, 1]);
  assert.ok(t.nas('CS900503') && !t.nas('CS900501'));
  assert.deepEqual([t.nas('CS900477').closed, t.nas('CS900477').closedBy], [true, 'FE']);
  assert.match(t.nas('CS900477').closedReason, /Not in NAS open work/);
  const t2 = fresh();
  assert.match(t2.fails('POST', '/api/nas/import', { sheets: sampleSheets, add: [], close: [t2.nas('CS900430').id] }), /cannot be closed by this import/);
  assert.equal(t2.state.nasImports.length, 0);   // refused as a whole
  assert.match(t2.fails('POST', '/api/nas/import', { sheets: [] }), /Choose the spreadsheet/);
  assert.match(t2.fails('POST', '/api/nas/import/check', { sheets: [{ name: 'x', grid: [['a', 'b']] }] }), /does not look like/);
});

test('a NAS request that leaves the open work after an import is marked; one shown as cancelled can be closed; a closed one open in NAS is pointed out', () => {
  const t = fresh();
  t.call('POST', '/api/nas/import', { sheets: sheet([{ id: 'CS900471' }, { id: 'CS900474' }, { id: 'CS900477' }]), add: [] });
  const { plan, closable } = t.call('POST', '/api/nas/import/check', { sheets: sheet([{ id: 'CS900471', status: 'Cancelled' }, { id: 'CS900477' }]) });
  assert.equal(plan.missing.find((m) => m.number === 'CS900474').neverImported, false);
  assert.match(plan.updates.find((u) => u.number === 'CS900471').warnings.join(' '), /NAS shows it as Cancelled; close it in the LIMS/);
  assert.ok(closable.includes(t.nas('CS900471').id) && closable.includes(t.nas('CS900474').id));
  t.call('POST', '/api/nas/import', { sheets: sheet([{ id: 'CS900471', status: 'Cancelled' }, { id: 'CS900477' }]), add: [], close: [t.nas('CS900471').id] });
  assert.equal(t.nas('CS900474').inOpenWork, false);
  assert.deepEqual([t.nas('CS900471').closed, t.nas('CS900471').closedReason], [true, 'NAS status Cancelled']);
  const back = t.call('POST', '/api/nas/import/check', { sheets: sheet([{ id: 'CS900474' }, { id: 'CS900389' }]) }).plan;
  assert.match([...back.updates, ...back.unchanged].find((u) => u.number === 'CS900474').warnings.join(' '), /Back in NAS open work/);
  assert.match([...back.updates, ...back.unchanged].find((u) => u.number === 'CS900389').warnings.join(' '), /Closed in the LIMS on .* but open in NAS/);
});

// ---------- budgets ----------
test('what is left: with no billed amount exactly as before; NAS billing beyond the LIMS\'s billing files is added to what the requests take', () => {
  const reqs = [{ estimate: 1000, charged: 400, released: 300 }, { estimate: 200, charged: 250, released: 0 }];
  assert.deepEqual(N.nasBudget(2000, null, reqs), { estimated: 1200, charged: 650, released: 300, billed: null, outside: 0, spent: 650, committed: 1250, remaining: 750 });
  // NAS billed 900: the 300 the LIMS released and 600 from before the LIMS, which the requests' estimates do not hold.
  assert.deepEqual(N.nasBudget(2000, 900, reqs), { estimated: 1200, charged: 650, released: 300, billed: 900, outside: 600, spent: 1250, committed: 1850, remaining: 150 });
  // NAS has billed less than the LIMS released (it has not caught up with a billing file yet): nothing outside.
  assert.deepEqual([N.nasBudget(2000, 100, reqs).outside, N.nasBudget(2000, 100, reqs).remaining], [0, 750]);
  // $10,000 authorized, $3,000 billed before the LIMS, a $7,000 request not started: nothing is left.
  assert.equal(N.nasBudget(10000, 3000, [{ estimate: 7000, charged: 0, released: 0 }]).remaining, 0);
  assert.equal(N.nasBudget(500, 0, []).remaining, 500);
  // An authorization from NAS's whole-dollar estimate is over only from a dollar over; one held to the cent from a cent.
  assert.deepEqual([N.isOver(-0.12, { syncedOn: TODAY, authorized: 2894 }), N.isOver(-1, { syncedOn: TODAY, authorized: 2894 }), N.isOver(-0.12, { authorized: 2894 }), N.isOver(-0.12, { syncedOn: TODAY, authorized: 2894.5 })],
    [false, true, true, true]);
});

test('the request page, lists and New request see what NAS billed', () => {
  const t = fresh();
  const r = t.req('270101');
  const before = t.call('GET', `/api/requests/${r.id}`).financials;
  assert.deepEqual([before.billedInNas, before.nasSpent, before.remaining], [null, before.charged, Math.round((650 - before.charged) * 100) / 100]);
  t.call('POST', '/api/nas/import', { sheets: sheet([{ id: 'CS900452', estimate: '$650.00', billed: '$600.00' }]), add: [] });
  const after = t.call('GET', `/api/requests/${r.id}`).financials;
  assert.deepEqual([after.billedInNas, after.nasSpent, after.remaining], [600, Math.round((600 + before.charged) * 100) / 100, Math.round((650 - 600 - before.charged) * 100) / 100]);
  assert.equal(after.overAuthorized, after.remaining <= -1);
  const n = t.call('GET', '/api/nas').nas.find((x) => x.number === 'CS900452');
  // The request page's "left" is of what has been spent; the NAS budget's also holds back what the estimates still expect.
  assert.deepEqual([n.usage.spent, n.usage.outside, n.usage.remaining], [after.nasSpent, 600, Math.round((650 - 600 - Math.max(before.charged, before.estimate)) * 100) / 100]);
  const listed = t.call('GET', '/api/requests').requests.find((x) => x.number === '270101');
  assert.deepEqual([listed.billing.billedInNas, listed.billing.nasSpent, listed.billing.state], [600, after.nasSpent, after.remaining < 0 ? 'OVER_AUTHORIZED' : 'OK']);
});

// ---------- requests from imported NAS requests ----------
test('a request can be made from a NAS request added by an import (New request supplies the type, number and species)', () => {
  const t = fresh();
  t.call('POST', '/api/nas/import', { sheets: sampleSheets, add: ['CS900502'] });
  const nas = t.nas('CS900502');
  const id = t.call('POST', '/api/requests', { nasId: nas.id, type: 'MCRT-STAIN', n: 2, species: 'OTHER', lines: [{ section: 'MICROTOMY', code: 'HP004001', units: 2 }] }).id;
  const r = t.state.requests.find((x) => x.id === id);
  assert.deepEqual([r.nasId, r.pi.last, r.project], [nas.id, 'Brandt', '600.616.15.01.024.001.0099.001']);
  // Its project is NCI-F's dotted form, which the billing file's center number is not cut for: the preview says so.
  const c = t.call('POST', `/api/requests/${id}/charges`, { section: 'MICROTOMY', code: 'HP004001', units: 1, date: TODAY }).charge;
  t.call('POST', `/api/charges/${c.id}/approve`, {});
  const p = t.call('GET', '/api/billing/preview', null, { lab: 'HP', start: '2026-12-01', end: TODAY });
  assert.ok(p.warnings.some((w) => w.startsWith(`${r.number}'s project number 600.616.15.01.024.001.0099.001 is not in the Costpoint form`)));
  assert.equal(N.guessType('IHC panel on canine lymphoma FFPE blocks'), 'MCRT-STAIN');
  assert.equal(N.guessSpecies('IHC panel on canine lymphoma FFPE blocks'), 'DOG', 'PHL.exe species since version 16');
  assert.deepEqual(['Spleen Xenium run 3', 'Necropsy of 12 GEMM mice', 'Histology for tumor-bearing nude mice', 'Whole-slide scanning of 40 slides', 'RNA extraction'].map(N.guessType), ['XENIUM', 'NEC-PATH', 'TRM-HSTAIN', 'IMAGE-WSI', '']);
});

test('pilot NAS numbers look like NAS\'s but start CS99 (clear of the sample export), and skip numbers already used', () => {
  const t = fresh();
  t.call('POST', '/api/nas', { requesterLast: 'Test', authorized: 100, type: 'TRM-HSTAIN', n: 1, species: 'MOUSE', number: 'CS990001' });
  const made = t.call('POST', '/api/nas', { requesterLast: 'Test', authorized: 100, type: 'TRM-HSTAIN', n: 1, species: 'MOUSE' }).nas;
  assert.equal(made.number, 'CS990002');
  assert.match(t.fails('POST', '/api/nas', { requesterLast: 'Test', authorized: 100, type: 'TRM-HSTAIN', n: 1, species: 'MOUSE', number: 'cs-990002' }), /already exists/);
  // A NAS request made in the pilot does not turn one of the sample's new NAS requests into an update.
  const plan = t.call('POST', '/api/nas/import/check', { sheets: sampleSheets }).plan;
  assert.deepEqual(plan.add.map((a) => a.id), ['CS900501', 'CS900502', 'CS900503']);
});

// ---------- upgrade, sheets, bundle ----------
test('saved data from version 14 upgrades: an empty import log, and every budget counted as before', () => {
  const old = structuredClone(seeded);
  old.version = 14; delete old.nasImports;
  const was = fresh(structuredClone(seeded)).call('GET', '/api/nas', null, { all: '1' }).nas.map((n) => [n.number, n.usage.remaining, n.usage.committed]);
  const t = fresh(old);
  assert.equal(t.state.version, 16);
  assert.deepEqual(t.state.nasImports, []);
  assert.deepEqual(t.call('GET', '/api/nas', null, { all: '1' }).nas.map((n) => [n.number, n.usage.remaining, n.usage.committed]), was);
  assert.equal(upgradeToV15(t.state), false);
});

test('spreadsheet cells written with character references (&#13;) are read as the characters', async () => {
  const read = N.readNasExport(sampleSheets, { today: TODAY });
  assert.ok(!read.rows.some((r) => /&#/.test(JSON.stringify(r))));
});

test('the standalone bundle has the NAS budgets page and its import', () => {
  const src = bundleModules();
  for (const s of ['Import NAS open work', 'renderNasBudgets', 'renderNasPage', '/api/nas/import/check', 'Update NAS budgets', '#/billing/nas', 'readNasExport', 'guessType']) assert.ok(src.includes(s), s);
});

test('a LIMS NAS request whose row is for another service area is in the file, not missing; one NAS ended stays closable on a later import', () => {
  const t = fresh();
  t.call('POST', '/api/nas/import', { sheets: sheet([{ id: 'CS900471' }, { id: 'CS900474', status: 'Cancelled' }]), add: [] });
  const { plan, closable } = t.call('POST', '/api/nas/import/check', { sheets: sheet([{ id: 'CS900471', area: 'Laboratory Animal Sciences Program (LASP)' }, { id: 'CS900474', status: 'Cancelled' }]) });
  assert.ok(!plan.missing.some((m) => m.number === 'CS900471'));
  assert.deepEqual(plan.other.map((r) => [r.id, r.number]), [['CS900471', 'CS900471']]);
  assert.ok(!closable.includes(t.nas('CS900471').id));
  // CS900474 was imported as Cancelled and left open: nothing changes now, but it can still be closed.
  assert.ok(plan.unchanged.some((u) => u.number === 'CS900474' && u.kind === 'ENDED'));
  assert.ok(closable.includes(t.nas('CS900474').id));
  t.call('POST', '/api/nas/import', { sheets: sheet([{ id: 'CS900474', status: 'Cancelled' }]), add: [], close: [t.nas('CS900474').id] });
  assert.equal(t.nas('CS900474').closed, true);
});

test('a row with no requester gives the added NAS request its supervisor; searching a bare number does not find an old dashed NAS number', () => {
  const t = fresh();
  t.call('POST', '/api/nas/import', { sheets: sheet([{ id: 'CS700001', requester: 'N/A', supervisor: 'Lindgren, Tove' }]), add: 'all' });
  assert.deepEqual([t.nas('CS700001').requester.last, t.nas('CS700001').requester.first], ['Lindgren', 'Tove']);
  t.nas('CS900412').number = '26-0412';   // a NAS number as earlier pilots made them
  const hits = (q) => t.call('GET', '/api/search', null, { q }).hits;
  assert.ok(!hits('260412').some((h) => /NAS#/.test(h.matched || '')));
  assert.ok(hits('26-0412').some((h) => h.number === '270097' && h.matched === 'NAS# 26-0412'));
  assert.ok(hits('cs-900486').some((h) => h.number === '270097A' && h.matched === 'NAS# CS900486'));
});

test('an import that would set a whole-dollar authorization is over only from a dollar over; a file with no MHL rows offers nothing to close', () => {
  const t = fresh();
  const est = t.req('270100').estimateTotal;   // Haddad's request, estimated to the cent
  assert.ok(!Number.isInteger(est));
  const plan = t.call('POST', '/api/nas/import/check', { sheets: sheet([{ id: 'CS900446', estimate: `$${Math.floor(est)}.00` }]) }).plan;
  const u = plan.updates[0];
  assert.ok(u.budget.remaining < 0 && u.budget.remaining > -1);
  assert.equal(u.budget.over, false);
  assert.ok(!u.warnings.some((w) => /more than the/.test(w)));
  const none = t.call('POST', '/api/nas/import/check', { sheets: sheet([{ id: 'CS900506', area: 'Laboratory Animal Sciences Program (LASP)' }]) });
  assert.deepEqual([none.plan.missing.length, none.closable.length], [0, 0]);
  // Reopening a NAS request the import closed forgets why it was closed.
  t.call('POST', '/api/nas/import', { sheets: sheet([{ id: 'CS900471' }]), add: [], close: [t.nas('CS900474').id] });
  assert.ok(t.nas('CS900474').closedReason);
  t.call('POST', `/api/nas/${t.nas('CS900474').id}/close`, { closed: false });
  assert.equal(t.nas('CS900474').closedReason, undefined);
});
