// Tests for version 10 of the pilot (December 2026): groups for animals with no necropsy and no ZAP study, edited from
// the Pathology tab; IHC requests only from New request (the investigator web form is gone); and the lab calendar
// (staff birthdays, lab events, federal holidays).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createCore } from '../core/core.mjs';
import { seedState } from '../core/seed.mjs';
import * as CAL from '../core/calendar.mjs';
import { bundleModules, LOADER } from '../build-standalone.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const lims = path.resolve(here, '..', '..');
const priceList = JSON.parse(readFileSync(path.join(lims, 'src', 'SeedData', 'price-list-CY2027.json'), 'utf8'));
const ihcCatalog = JSON.parse(readFileSync(path.join(lims, 'src', 'SeedData', 'ihc-assays.json'), 'utf8'));
const TODAY = '2026-12-09';
const seeded = seedState({ priceList, ihcCatalog, today: TODAY });

function fresh() {
  const state = structuredClone(seeded);
  state.settings.initials = 'PS';
  const core = createCore({ state, priceList, ihcCatalog, clock: { today: () => TODAY, now: () => `${TODAY}T11:00:00` } });
  const call = (method, p, body = null, query = {}) => { const r = core.handle(method, p, query, body); if (r.status !== 200) throw new Error(`${method} ${p}: ${r.json?.error}`); return r.file || r.json; };
  const fails = (method, p, body = null, query = {}) => { const r = core.handle(method, p, query, body); assert.notEqual(r.status, 200, `${method} ${p} should fail`); return r.json.error; };
  return { state, core, call, fails };
}
const haddad = (t) => t.state.requests.find((r) => r.pi.last === 'Haddad');
const animalsOf = (t, r) => t.state.subjects.filter((s) => s.requestId === r.id).sort((a, b) => a.phl.localeCompare(b.phl));

// ---------- 1. groups for a request without a study ----------
test('a request with no study (slides submitted for pathology) gets groups and puts its animals in them in one save', () => {
  const t = fresh();
  const r = haddad(t);
  let g = t.call('GET', `/api/requests/${r.id}/groups`);
  assert.deepEqual([g.editable, g.study, g.groups, g.animals.length], [true, null, [], 6]);
  assert.deepEqual(g.animals.map((a) => a.pathology), ['SIGNED', 'SIGNED', 'DRAFT', 'NOT_STARTED', 'NOT_STARTED', 'NOT_STARTED']);
  const ids = animalsOf(t, r).map((s) => s.id);
  const res = t.call('PUT', `/api/requests/${r.id}/groups`, {
    groups: [{ code: 'C', name: 'Control', sex: 'F', treatment: 'Vehicle' }, { code: 'T', name: 'Treated', treatment: 'Compound A' }, { code: '', name: '', treatment: '' }],
    animals: ids.map((id, i) => ({ id, groupCode: i < 3 ? 'c' : 'T', sex: i === 5 ? 'M' : '' })),
  });
  assert.deepEqual([res.groups.map((x) => x.code), res.changed], [['C', 'T'], 6], 'a blank row is ignored; a code typed in another case is the group\'s own');
  const subjects = animalsOf(t, r);
  assert.deepEqual(subjects.map((s) => s.groupCode), ['C', 'C', 'C', 'T', 'T', 'T']);
  assert.deepEqual(subjects.map((s) => s.sex), ['F', 'F', 'F', null, null, 'M'], 'a group of one sex fills in a missing sex; a mixed group leaves it');
  assert.match(t.state.audit.at(-1).detail, /groups C, T \(were none\); 6 animals changed/);
  g = t.call('GET', `/api/requests/${r.id}/groups`);
  assert.deepEqual(g.groups.map((x) => x.name), ['Control', 'Treated']);
  // The request's pathology summary is now by group, and the reports and case page show the group.
  const sum = t.call('GET', `/api/requests/${r.id}/pathology`);
  assert.deepEqual(sum.groupKeys, ['C', 'T']);
  assert.deepEqual(sum.cases.map((c) => c.group), ['C', 'C', 'C', 'T', 'T', 'T']);
  assert.equal(t.call('GET', `/api/reports/${ids[0]}`).group.name, 'Control');
  const c = t.call('GET', `/api/pathology/${ids[4]}`);
  assert.deepEqual([c.groupsEditable, c.groups.map((x) => x.code)], [true, ['C', 'T']]);
  const wl = t.call('GET', '/api/pathology/worklist').requests.find((x) => x.requestId === r.id);
  assert.deepEqual([wl.groupsEditable, wl.groups], [true, 2]);
  assert.match(t.call('GET', `/api/requests/${r.id}/pathology.csv`).content.split('\r\n')[1], /^\d{8},1,C,F,/);
});

test('one animal\'s group changes from the case page; a code the request does not have is refused', () => {
  const t = fresh();
  const r = haddad(t);
  const [a, b] = animalsOf(t, r);
  for (const x of [a, b]) if (t.state.pathology[x.id]) t.state.pathology[x.id].status = 'DRAFT';   // a signed report's group or sex changes only in an amendment (question 65)
  assert.match(t.fails('PATCH', `/api/subjects/${a.id}`, { groupCode: 'G1' }), /Group G1 is not defined for this request/);
  t.call('PUT', `/api/requests/${r.id}/groups`, { groups: [{ code: 'G1', sex: 'M' }, { code: 'G2' }] });
  t.call('PATCH', `/api/subjects/${b.id}`, { groupCode: 'G1' });
  const s = t.state.subjects.find((x) => x.id === b.id);
  assert.deepEqual([s.groupCode, s.sex], ['G1', 'M']);
  t.call('PATCH', `/api/subjects/${b.id}`, { groupCode: '' });
  assert.equal(t.state.subjects.find((x) => x.id === b.id).groupCode, null);
});

test('groups are checked: codes needed and unique, the summary words kept, animals on the request, a group in use not dropped', () => {
  const t = fresh();
  const r = haddad(t);
  const [a, b] = animalsOf(t, r);
  for (const x of [a, b]) if (t.state.pathology[x.id]) t.state.pathology[x.id].status = 'DRAFT';   // a signed report's group or sex changes only in an amendment (question 65)
  const put = (body) => t.fails('PUT', `/api/requests/${r.id}/groups`, body);
  assert.match(put({ groups: [{ code: '', name: 'Vehicle' }] }), /needs a code/);
  assert.match(put({ groups: [{ code: 'G1' }, { code: 'g1' }] }), /its own code/);
  assert.match(put({ groups: [{ code: 'All' }] }), /choose another group code/);
  assert.match(put({ groups: [{ code: 'G1' }], animals: [{ id: a.id, groupCode: 'G9' }] }), /group G9 is not one of the request's groups/);
  const other = t.state.subjects.find((s) => s.requestId !== r.id);
  assert.match(put({ groups: [{ code: 'G1' }], animals: [{ id: other.id, groupCode: 'G1' }] }), /not on this request/);
  t.call('PUT', `/api/requests/${r.id}/groups`, { groups: [{ code: 'G1' }, { code: 'G2' }], animals: [{ id: a.id, groupCode: 'G1' }, { id: b.id, groupCode: 'G2' }] });
  // Removing G2 while an animal not in the list is still in it is refused, and nothing changes.
  const before = JSON.stringify(t.state.requests.find((x) => x.id === r.id).groups);
  assert.match(put({ groups: [{ code: 'G1' }], animals: [{ id: a.id, groupCode: 'G1' }] }), /still in group G2/);
  assert.equal(JSON.stringify(t.state.requests.find((x) => x.id === r.id).groups), before);
  // Moving it out in the same save is fine.
  t.call('PUT', `/api/requests/${r.id}/groups`, { groups: [{ code: 'G1' }], animals: [{ id: b.id, groupCode: '' }] });
  assert.deepEqual(animalsOf(t, r).slice(0, 2).map((s) => s.groupCode), ['G1', null]);
  // Renaming a code: the animals listed under the new code follow it; one left out of the list would still be in G1, and is refused.
  assert.match(put({ groups: [{ code: 'C1' }] }), /still in group G1/);
  t.call('PUT', `/api/requests/${r.id}/groups`, { groups: [{ code: 'C1' }], animals: [{ id: a.id, groupCode: 'C1' }] });
  assert.equal(animalsOf(t, r)[0].groupCode, 'C1');
});

test('putting an animal in a group keeps the sex already recorded, from the case page as from the groups page; codes in any case', () => {
  const t = fresh();
  const r = haddad(t);
  const [a, b] = animalsOf(t, r);
  for (const x of [a, b]) if (t.state.pathology[x.id]) t.state.pathology[x.id].status = 'DRAFT';   // a signed report's group or sex changes only in an amendment (question 65)
  t.call('PUT', `/api/requests/${r.id}/groups`, { groups: [{ code: 'F1', sex: 'F' }, { code: 'U1', sex: 'U' }], animals: [{ id: a.id, groupCode: '', sex: 'M' }] });
  t.call('PATCH', `/api/subjects/${a.id}`, { groupCode: 'f1' });
  t.call('PATCH', `/api/subjects/${b.id}`, { groupCode: 'U1' });
  const s = (id) => t.state.subjects.find((x) => x.id === id);
  assert.deepEqual([s(a.id).groupCode, s(a.id).sex], ['F1', 'M'], 'a male stays male in a group marked F');
  assert.deepEqual([s(b.id).groupCode, s(b.id).sex], ['U1', null], 'a mixed group fills in nothing');
  t.call('PATCH', `/api/subjects/${b.id}`, { groupCode: 'F1' });
  assert.equal(s(b.id).sex, 'F', 'a missing sex is filled in from a group of one sex');
});

test('saved data from version 9: groups kept as "Group: X" in the notes of a request with no study come back as its groups', () => {
  const old = structuredClone(seeded);
  const r = old.requests.find((x) => x.pi.last === 'Haddad');
  const subs = old.subjects.filter((s) => s.requestId === r.id).sort((a, b) => a.phl.localeCompare(b.phl));
  const notes = ['Group: G1', 'thin section. Group: g1', 'Group: G2. Treatment: Compound A', 'ok. Group: G2. Treatment: Compound B', '', 'Group 3 in the investigator\'s words'];
  subs.forEach((s, i) => { s.notes = notes[i]; s.sex = i < 2 ? 'F' : null; });
  delete old.calendar; old.version = 9;
  createCore({ state: old, priceList, ihcCatalog, clock: { today: () => TODAY, now: () => `${TODAY}T11:00:00` } });
  assert.deepEqual(r.groups, [{ code: 'G1', name: '', sex: 'F', genotype: '', treatment: '' }, { code: 'G2', name: '', sex: '', genotype: '', treatment: '' }]);
  assert.deepEqual(subs.map((s) => s.groupCode), ['G1', 'G1', 'G2', 'G2', null, null]);
  assert.deepEqual(subs.map((s) => s.notes), ['', 'thin section', 'Treatment: Compound A', 'ok. Treatment: Compound B', '', 'Group 3 in the investigator\'s words']);
  const study = old.requests.find((x) => x.number === '270097');
  assert.equal(study.groups, undefined, 'a study\'s requests keep using the study\'s groups');
});

test('a study\'s requests keep the study\'s groups: the request groups page shows them read-only and refuses changes', () => {
  const t = fresh();
  const oka = t.state.requests.find((r) => r.number === '270097');
  const g = t.call('GET', `/api/requests/${oka.id}/groups`);
  assert.deepEqual([g.editable, g.study.zap, g.groups.map((x) => x.code)], [false, 'ZAP2215', ['G1', 'G2', 'G3']]);
  assert.match(t.fails('PUT', `/api/requests/${oka.id}/groups`, { groups: [{ code: 'X' }] }), /belongs to study ZAP2215; its groups are set on the study page/);
  assert.deepEqual(t.call('GET', `/api/requests/${oka.id}/pathology`).groupKeys, ['G1', 'G2', 'G3'], 'study requests summarize as before');
  assert.deepEqual(t.call('GET', `/api/requests/${haddad(t).id}/pathology`).groupKeys, ['All'], 'with no groups, all animals together as before');
  assert.equal(t.call('GET', `/api/pathology/${animalsOf(t, oka)[0].id}`).groupsEditable, false);
});

// ---------- 2. IHC only from New request ----------
test('IHC requests come only from New request: no review queue, no accept or decline, and Molecular lists the orders', () => {
  const t = fresh();
  for (const p of ['/api/ihc/requests', '/api/ihc/estimate']) assert.equal(t.core.handle('POST', p, {}, {}).status, 404, p);
  const list = t.call('GET', '/api/ihc/requests').requests;
  assert.deepEqual(list.map((w) => w.investigator.split(',')[0]).sort(), ['Ferreira', 'Okafor', 'Varga', 'Whitcombe']);   // Okafor's: on the follow-on 270097A
  assert.ok(list.every((w) => w.status === 'Accepted' && w.source === 'NEW_REQUEST' && w.requestId));
  const v = list.find((w) => w.investigator.startsWith('Varga'));
  const d = t.call('GET', `/api/requests/${v.requestId}`);
  assert.deepEqual([d.ihcOrder.number, d.ihcOrder.fromWebForm, d.webRequest], [v.number, false, undefined]);
  assert.equal(t.call('GET', `/api/requests/${v.requestId}/tracking-sheet`).header.ihcNumber, v.number);
  assert.equal(t.call('GET', `/api/ihc/requests/${v.id}`).openNas, undefined, 'no NAS choice: an order already has its request');
  // The New request step that prices the stains is unchanged.
  assert.ok(t.call('POST', '/api/requests/ihc-estimate', { n: 2, species: 'MOUSE', fixative: '10%NBF', ihc: { stains: [], he: { on: true, perBlock: 1 } } }).estimate.total > 0);
});

// ---------- 3. calendar: the rules ----------
test('repeating events: weekly, every other week, monthly (short months), nth weekday (5th = last), yearly (29 Feb), until and skipped days', () => {
  const ev = (o) => ({ date: '2026-01-06', repeat: 'none', ...o });
  assert.deepEqual(CAL.occurrences(ev({ repeat: 'weekly' }), '2026-01-01', '2026-01-31'), ['2026-01-06', '2026-01-13', '2026-01-20', '2026-01-27']);
  assert.deepEqual(CAL.occurrences(ev({ repeat: 'biweekly' }), '2026-01-15', '2026-02-28'), ['2026-01-20', '2026-02-03', '2026-02-17']);
  assert.deepEqual(CAL.occurrences(ev({ repeat: 'weekly', skip: ['2026-01-13'], until: '2026-01-21' }), '2026-01-01', '2026-01-31'), ['2026-01-06', '2026-01-20']);
  assert.deepEqual(CAL.occurrences(ev({ date: '2026-01-31', repeat: 'monthly' }), '2026-01-01', '2026-05-31'), ['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30', '2026-05-31']);
  // 2026-01-08 is the 2nd Thursday; 2026-01-29 the 5th (and last) Thursday, so the event falls on the last Thursday.
  assert.deepEqual(CAL.occurrences(ev({ date: '2026-01-08', repeat: 'monthlyNth' }), '2026-01-01', '2026-03-31'), ['2026-01-08', '2026-02-12', '2026-03-12']);
  assert.deepEqual(CAL.occurrences(ev({ date: '2026-01-29', repeat: 'monthlyNth' }), '2026-01-01', '2026-03-31'), ['2026-01-29', '2026-02-26', '2026-03-26']);
  assert.deepEqual(CAL.occurrences(ev({ date: '2024-02-29', repeat: 'yearly' }), '2024-01-01', '2028-12-31'), ['2024-02-29', '2025-02-28', '2026-02-28', '2027-02-28', '2028-02-29']);
  // A several-day event that starts before the range still shows; one that starts after it does not.
  assert.deepEqual(CAL.occurrences(ev({ date: '2026-01-30', endDate: '2026-02-02' }), '2026-02-01', '2026-02-28'), ['2026-01-30']);
  assert.deepEqual(CAL.occurrences(ev({ date: '2026-03-01' }), '2026-02-01', '2026-02-28'), []);
  assert.deepEqual(CAL.occurrences(ev({ repeat: 'weekly' }), '2025-12-01', '2025-12-31'), [], 'nothing before the first day');
  assert.equal(CAL.repeatLabel(ev({ date: '2026-01-29', repeat: 'monthlyNth' })), 'Every month on the last Thursday');
  assert.equal(CAL.repeatLabel(ev({ date: '2026-01-31', repeat: 'monthly', until: '2026-06-30' })), 'Every month on the 31st (or the last day of a shorter month), until 30 Jun 2026');
});

test('federal holidays and the days they are observed; birthdays keep no year', () => {
  const h26 = CAL.federalHolidays(2026);
  assert.equal(h26.length, 11);
  const on = (list, name) => list.find((h) => h.name.startsWith(name));
  assert.deepEqual([on(h26, 'Birthday of Martin').date, on(h26, 'Washington').date, on(h26, 'Memorial').date, on(h26, 'Labor').date, on(h26, 'Columbus').date, on(h26, 'Thanksgiving').date],
    ['2026-01-19', '2026-02-16', '2026-05-25', '2026-09-07', '2026-10-12', '2026-11-26']);
  assert.deepEqual([on(h26, 'Independence').date, on(h26, 'Independence').observed], ['2026-07-04', '2026-07-03'], 'Saturday: the Friday before');
  const h27 = CAL.federalHolidays(2027);
  assert.deepEqual([on(h27, 'Juneteenth').observed, on(h27, 'Christmas').observed], ['2027-06-18', '2027-12-24']);
  assert.equal(on(CAL.federalHolidays(2026), 'Veterans').observed, '2026-11-11');
  // New Year's Day 2028 is a Saturday, observed on Friday 31 December 2027.
  const items = CAL.calendarItems({ events: [], people: [] }, '2027-12-20', '2027-12-31');
  assert.deepEqual(items.map((i) => [i.date, i.title]), [['2027-12-24', 'Christmas Day (observed)'], ['2027-12-31', 'New Year\'s Day (observed)']]);
  assert.equal(CAL.calendarItems({ events: [], people: [] }, '2027-12-20', '2027-12-31', { holidays: false }).length, 0);
  assert.equal(CAL.federalHolidays(2020).some((h) => h.name.startsWith('Juneteenth')), false);
  // Birthdays: 29 February falls on the 28th outside leap years; someone who chose not to show theirs is left out.
  const cal = { events: [], people: [{ id: 1, name: 'A', month: 2, day: 29, show: true }, { id: 2, name: 'B', month: 2, day: 10, show: false }, { id: 3, name: 'C', month: null, day: null, show: true }] };
  assert.deepEqual(CAL.calendarItems(cal, '2027-02-01', '2027-02-28', { holidays: false }).map((i) => [i.date, i.title]), [['2027-02-28', 'A\'s birthday']]);
  assert.deepEqual(CAL.readPerson({ name: '  Kai   Thompson ', initials: 'kt', month: '2', day: '29' }).person, { name: 'Kai Thompson', initials: 'KT', month: 2, day: 29, show: true });
  assert.match(CAL.readPerson({ name: 'X', month: '4', day: '31' }).problems.join(' '), /April has no day 31/);
  assert.match(CAL.readPerson({ name: '', initials: 'K1', month: '13', day: '1' }).problems.join(' '), /name.*Initials.*month/);
  assert.deepEqual(CAL.readPerson({ name: 'No birthday' }).person.month, null);
});

test('events are checked as typed: title, days, times, how long a repeating event may last', () => {
  const read = (o) => CAL.readEvent({ title: 'X', date: '2026-12-10', ...o }).problems.join(' ');
  assert.equal(read({}), '');
  assert.match(read({ title: '', date: '2026-02-30' }), /title.*day it starts/);
  assert.match(read({ endDate: '2026-12-01' }), /last day is before the first/);
  assert.match(read({ allDay: false }), /start time/);
  assert.match(read({ allDay: false, start: '14:00', end: '13:00' }), /end time is before/);
  assert.equal(read({ allDay: false, start: '14:00', end: '13:00', endDate: '2026-12-11' }), '', 'an overnight event ends the next day');
  assert.match(read({ repeat: 'weekly', endDate: '2026-12-20' }), /must end before the next one starts \(at most 7 days\)/);
  assert.match(read({ endDate: '2027-03-01' }), /at most 62 days/);
  assert.match(read({ repeat: 'weekly', until: '2026-12-01' }), /"Repeat until" is before the first day/);
  const e = CAL.readEvent({ title: ' Lab meeting ', date: '2026-12-10', endDate: '2026-12-10', allDay: true, start: '10:00', repeat: 'none', until: '2027-01-01', category: 'nope' }).event;
  assert.deepEqual([e.title, e.endDate, e.start, e.until, e.category], ['Lab meeting', '', '', '', 'other'], 'tidied: same-day end, no times when all day, no until without a repeat');
  assert.deepEqual(CAL.monthWeeks(2026, 12).map((w) => w[0]), ['2026-11-29', '2026-12-06', '2026-12-13', '2026-12-20', '2026-12-27']);
  assert.equal(CAL.fmtTime('13:05'), '1:05 PM');
  assert.equal(CAL.fmtTime('00:30'), '12:30 AM');
});

// ---------- 3. calendar: through the core ----------
test('the calendar adds, edits, skips and deletes events, and keeps a history of it', () => {
  const t = fresh();
  const meeting = t.state.calendar.events.find((e) => e.title === 'Lab meeting');
  const week = t.call('GET', '/api/calendar', null, { from: '2026-12-13', to: '2026-12-19' });
  const tuesday = week.items.find((i) => i.title === 'Lab meeting').date;
  assert.equal(new Date(`${tuesday}T12:00:00Z`).getUTCDay(), 2);
  t.call('POST', `/api/calendar/events/${meeting.id}/skip`, { date: tuesday });
  assert.ok(!t.call('GET', '/api/calendar', null, { from: '2026-12-13', to: '2026-12-19' }).items.some((i) => i.title === 'Lab meeting'));
  assert.match(t.fails('POST', `/api/calendar/events/${meeting.id}/skip`, { date: tuesday }), /already skipped/);
  assert.match(t.fails('POST', `/api/calendar/events/${meeting.id}/skip`, { date: '2026-12-17' }), /does not fall on 2026-12-17/);
  t.call('POST', `/api/calendar/events/${meeting.id}/skip`, { date: tuesday, undo: true });
  assert.ok(t.call('GET', '/api/calendar', null, { from: '2026-12-13', to: '2026-12-19' }).items.some((i) => i.title === 'Lab meeting'));

  const { event } = t.call('POST', '/api/calendar/events', { title: 'Necropsy room deep clean', date: '2026-12-30', allDay: true, category: 'closure', location: 'Necropsy suite' });
  assert.deepEqual([event.categoryLabel, event.createdBy], ['Lab closed', 'PS']);
  assert.match(t.fails('POST', '/api/calendar/events', { title: 'Bad', date: '2026-12-30', allDay: false }), /start time/);
  t.call('PUT', `/api/calendar/events/${event.id}`, { title: 'Necropsy room deep clean', date: '2026-12-31', allDay: false, start: '13:00', end: '16:00', category: 'closure' });
  const dec = t.call('GET', '/api/calendar', null, { from: '2026-12-01', to: '2026-12-31' });
  const clean = dec.items.find((i) => i.id === event.id);
  assert.deepEqual([clean.date, clean.start, clean.end, clean.allDay], ['2026-12-31', '13:00', '16:00', false]);
  assert.match(t.fails('POST', `/api/calendar/events/${event.id}/skip`, { date: '2026-12-31' }), /Only a repeating event/);
  // A skipped day the new schedule does not have is dropped when the event is edited, so it cannot hide a real one.
  const { event: wk } = t.call('POST', '/api/calendar/events', { title: 'Cryostat check', date: '2027-01-05', allDay: true, repeat: 'weekly', category: 'maintenance' });
  t.call('POST', `/api/calendar/events/${wk.id}/skip`, { date: '2027-02-02' });
  t.call('PUT', `/api/calendar/events/${wk.id}`, { title: 'Cryostat check', date: '2027-01-02', allDay: true, repeat: 'monthly', category: 'maintenance' });
  assert.deepEqual(t.state.calendar.events.find((e) => e.id === wk.id).skip, []);
  assert.deepEqual(t.call('GET', '/api/calendar', null, { from: '2027-02-01', to: '2027-02-28' }).items.filter((i) => i.id === wk.id).map((i) => i.date), ['2027-02-02']);
  t.call('POST', `/api/calendar/events/${wk.id}/skip`, { date: '2027-03-02' });
  t.call('PUT', `/api/calendar/events/${wk.id}`, { title: 'Cryostat check and clean', date: '2027-01-02', allDay: true, repeat: 'monthly', until: '2027-12-31', category: 'maintenance' });
  assert.deepEqual(t.state.calendar.events.find((e) => e.id === wk.id).skip, ['2027-03-02'], 'a new title or end of the series keeps the skipped days');
  t.call('POST', `/api/calendar/events/${wk.id}/delete`, {});
  t.call('POST', `/api/calendar/events/${event.id}/delete`, {});
  assert.equal(t.state.calendar.events.some((e) => e.id === event.id), false);
  assert.equal(t.core.handle('PUT', `/api/calendar/events/${event.id}`, {}, { title: 'x', date: '2026-12-31' }).status, 404);
  assert.deepEqual(t.state.audit.filter((a) => a.entity === 'calendar' && a.entityId !== wk.id).slice(-5).map((a) => a.action),
    ['CALENDAR_EVENT_SKIPPED', 'CALENDAR_EVENT_SKIPPED', 'CALENDAR_EVENT_ADDED', 'CALENDAR_EVENT_EDITED', 'CALENDAR_EVENT_DELETED'], 'refused changes leave no history');
  // Christmas Day is on the calendar, after the holidays come birthdays, then events by time.
  assert.ok(dec.items.some((i) => i.kind === 'holiday' && i.date === '2026-12-25'));
  assert.equal(t.call('GET', '/api/calendar', null, { from: '2026-12-01', to: '2026-12-31', holidays: '0' }).items.some((i) => i.kind === 'holiday'), false);
  assert.match(t.fails('GET', '/api/calendar', null, { from: '2026-01-01', to: '2027-12-31' }), /at most 400 days/);
});

test('birthdays: added with month and day only, names not repeated, hidden on request, removed', () => {
  const t = fresh();
  const { person } = t.call('POST', '/api/calendar/people', { name: 'Ana Tester', initials: 'at', month: 12, day: 30 });
  assert.deepEqual([person.month, person.day, person.initials, person.show, 'year' in person], [12, 30, 'AT', true, false]);
  assert.match(t.fails('POST', '/api/calendar/people', { name: 'ana tester', month: 1, day: 1 }), /already on the calendar/);
  const items = () => t.call('GET', '/api/calendar', null, { from: '2026-12-28', to: '2027-01-03' }).items.filter((i) => i.kind === 'birthday').map((i) => i.title);
  assert.ok(items().includes('Ana Tester\'s birthday'));
  t.call('PUT', `/api/calendar/people/${person.id}`, { name: 'Ana Tester', initials: 'AT', month: 12, day: 30, show: false });
  assert.ok(!items().includes('Ana Tester\'s birthday'));
  const list = t.call('GET', '/api/calendar').people;
  assert.ok(list.some((p) => p.name === 'Ana Tester' && p.show === false), 'still listed, not shown');
  assert.ok(list.findIndex((p) => !p.month) > list.findIndex((p) => p.month === 12), 'people without a birthday come last');
  t.call('POST', `/api/calendar/people/${person.id}/delete`, {});
  assert.ok(!t.state.calendar.people.some((p) => p.id === person.id));
  assert.match(t.fails('POST', '/api/calendar/people', { name: 'X', month: 2, day: 30 }), /February has no day 30/);
});

test('the seed has a calendar; sample entries go only into an empty one; reading a missing calendar changes nothing', () => {
  const t = fresh();
  assert.equal(t.state.calendar.people.length, 10);
  assert.equal(t.state.calendar.events.length, 8);
  assert.ok(t.state.calendar.people.some((p) => p.show === false && p.month === null));
  const soon = t.call('GET', '/api/calendar', null, { from: TODAY, to: CAL.addDaysIso(TODAY, 30) });
  assert.ok(soon.items.some((i) => i.kind === 'birthday') && soon.items.some((i) => i.kind === 'event'));
  assert.match(t.fails('POST', '/api/calendar/sample', {}), /already has entries/);
  t.state.calendar = { people: [], events: [] };
  assert.deepEqual(t.call('POST', '/api/calendar/sample', {}), { people: 10, events: 8 });
  // Every sample event passes the same checks as one typed in.
  for (const e of CAL.sampleCalendar('2027-03-31').events) assert.deepEqual(CAL.readEvent(e).problems, [], e.title);
  for (const e of CAL.sampleCalendar('2028-02-29').events) assert.deepEqual(CAL.readEvent(e).problems, [], e.title);
  delete t.state.calendar;
  assert.equal(t.call('GET', '/api/calendar').events.length, 0);
  assert.equal(t.state.calendar, undefined, 'a GET writes nothing');
});

// ---------- the standalone bundle and the screens ----------
test('the standalone bundle has the calendar and the groups page, and no IHC review page', () => {
  const src = bundleModules();
  for (const m of ['calendar', 'calendarviews']) assert.ok(src.includes(`__define('${m}'`), m);
  for (const s of ['renderPathGroups', '/api/requests/${r.id}/groups', 'Add sample entries (pilot)', 'Skip ']) assert.ok(src.includes(s), s);
  for (const s of ['renderIhcReview', 'Accept and create request', '/accept`', 'ihc/requests/${w.id}/decline']) assert.ok(!src.includes(s), s);
  const require = new Function(`${LOADER}\n${src}\nreturn __require;`)();
  assert.equal(require('calendar').federalHolidays(2026).find((h) => h.name === 'Independence Day').observed, '2026-07-03');
  const nav = readFileSync(path.join(here, '..', 'web', 'index.html'), 'utf8');
  assert.match(nav, /data-tab="calendar"[^>]*>Calendar</);
  const app = readFileSync(path.join(here, '..', 'web', 'app.js'), 'utf8');
  assert.match(app, /parts\[0\] === 'calendar'/);
  assert.match(app, /parts\[1\] === 'groups'/);
});
