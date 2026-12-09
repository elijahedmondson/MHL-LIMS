// MHL LIMS pilot: the lab calendar (staff birthdays and lab events). Pure functions shared by the core and the
// browser: dates without time zones, repeating events, birthdays (month and day only, never the year), US federal
// holidays with their observed days, and the weeks of a month view.

export const CATEGORIES = [
  { key: 'meeting', label: 'Lab meeting' },
  { key: 'training', label: 'Training' },
  { key: 'maintenance', label: 'Instrument service' },
  { key: 'deadline', label: 'Deadline' },
  { key: 'away', label: 'Out of office' },
  { key: 'closure', label: 'Lab closed' },
  { key: 'social', label: 'Social' },
  { key: 'other', label: 'Other' },
];
export const REPEATS = [
  ['none', 'Does not repeat'], ['weekly', 'Every week'], ['biweekly', 'Every 2 weeks'],
  ['monthly', 'Every month, same date'], ['monthlyNth', 'Every month, same weekday (such as the 2nd Tuesday)'], ['yearly', 'Every year'],
];
// Longest an event of each repeat may last, in days, so one occurrence ends before the next starts.
const MAX_SPAN = { none: 61, weekly: 6, biweekly: 13, monthly: 27, monthlyNth: 27, yearly: 61 };
export const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const ORDINAL = ['first', 'second', 'third', 'fourth', 'fifth'];

export const newCalendar = () => ({ people: [], events: [] });

// ---------- dates (ISO yyyy-mm-dd, no time zone) ----------
const DAY = 86400000;
const utc = (iso) => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10));
const fromUtc = (t) => new Date(t).toISOString().slice(0, 10);
export const isoDate = (y, m, d) => `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
export const addDaysIso = (iso, n) => fromUtc(utc(iso) + n * DAY);
export const daysBetween = (a, b) => Math.round((utc(b) - utc(a)) / DAY);
export const weekday = (iso) => new Date(utc(iso)).getUTCDay();
export const isLeap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
export const daysInMonth = (y, m) => [31, isLeap(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
export function validDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  return y >= 1900 && y <= 2200 && m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth(y, m);
}
export const validTime = (s) => typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
export const ordinalDay = (d) => `${d}${d % 10 === 1 && d !== 11 ? 'st' : d % 10 === 2 && d !== 12 ? 'nd' : d % 10 === 3 && d !== 13 ? 'rd' : 'th'}`;
// "13:30" -> "1:30 PM".
export function fmtTime(t) {
  if (!validTime(t)) return '';
  const h = +t.slice(0, 2);
  return `${h % 12 || 12}:${t.slice(3)} ${h < 12 ? 'AM' : 'PM'}`;
}

// Which weekday of its month a date is: n 1 to 5, and whether it is the last one.
export function nthOfMonth(iso) {
  const y = +iso.slice(0, 4); const m = +iso.slice(5, 7); const d = +iso.slice(8, 10);
  return { n: Math.ceil(d / 7), last: d + 7 > daysInMonth(y, m), weekday: weekday(iso) };
}
// The nth weekday wd (0 = Sunday) of a month; n = -1 for the last one. Null if the month has no such day.
export function nthWeekday(y, m, wd, n) {
  if (n === -1) {
    const last = daysInMonth(y, m);
    return isoDate(y, m, last - ((weekday(isoDate(y, m, last)) - wd + 7) % 7));
  }
  const d = 1 + ((wd - weekday(isoDate(y, m, 1)) + 7) % 7) + (n - 1) * 7;
  return d <= daysInMonth(y, m) ? isoDate(y, m, d) : null;
}

// ---------- repeating events ----------
// How an event repeats, in words.
export function repeatLabel(ev) {
  const wd = WEEKDAYS[weekday(ev.date)];
  const d = +ev.date.slice(8, 10);
  const until = ev.until ? `, until ${+ev.until.slice(8, 10)} ${MONTH_NAMES[+ev.until.slice(5, 7) - 1].slice(0, 3)} ${ev.until.slice(0, 4)}` : '';
  switch (ev.repeat) {
    case 'weekly': return `Every ${wd}${until}`;
    case 'biweekly': return `Every other ${wd}${until}`;
    case 'monthly': return `Every month on the ${ordinalDay(d)}${d > 28 ? ' (or the last day of a shorter month)' : ''}${until}`;
    case 'monthlyNth': { const x = nthOfMonth(ev.date); return `Every month on the ${x.n >= 5 ? 'last' : ORDINAL[x.n - 1]} ${wd}${until}`; }
    case 'yearly': return `Every year on ${d} ${MONTH_NAMES[+ev.date.slice(5, 7) - 1]}${until}`;
    default: return '';
  }
}

// The days an event starts on that touch [from, to] (both inclusive): a several-day event that starts before `from` and
// runs into it counts. Skipped dates (one meeting cancelled) are left out. A monthly event on the 29th to 31st falls on
// the last day of a shorter month; the 5th weekday of a month means the last one; 29 February falls on the 28th.
export function occurrences(ev, from, to, { max = 500 } = {}) {
  const span = ev.endDate && ev.endDate > ev.date ? daysBetween(ev.date, ev.endDate) : 0;
  const start = addDaysIso(from, -span);
  const until = ev.until && ev.until < to ? ev.until : to;
  if (ev.date > until) return [];
  const skip = new Set(ev.skip || []);
  const out = [];
  const push = (d) => { if (d && d >= start && d >= ev.date && d <= until && !skip.has(d)) out.push(d); };
  switch (ev.repeat) {
    case 'weekly': case 'biweekly': {
      const step = ev.repeat === 'weekly' ? 7 : 14;
      const k = Math.max(0, Math.ceil(daysBetween(ev.date, start) / step));
      for (let d = addDaysIso(ev.date, k * step); d <= until && out.length < max; d = addDaysIso(d, step)) push(d);
      break;
    }
    case 'monthly': case 'monthlyNth': {
      const day = +ev.date.slice(8, 10); const nth = nthOfMonth(ev.date);
      let y = +start.slice(0, 4); let m = +start.slice(5, 7);
      if (start < ev.date) { y = +ev.date.slice(0, 4); m = +ev.date.slice(5, 7); }
      while (isoDate(y, m, 1) <= until && out.length < max) {
        push(ev.repeat === 'monthly' ? isoDate(y, m, Math.min(day, daysInMonth(y, m))) : nthWeekday(y, m, nth.weekday, nth.n >= 5 ? -1 : nth.n));
        m += 1; if (m > 12) { m = 1; y += 1; }
      }
      break;
    }
    case 'yearly': {
      const md = ev.date.slice(5);
      for (let y = Math.max(+ev.date.slice(0, 4), +start.slice(0, 4)); y <= +until.slice(0, 4) && out.length < max; y++) push(md === '02-29' && !isLeap(y) ? `${y}-02-28` : `${y}-${md}`);
      break;
    }
    default: push(ev.date);
  }
  return out;
}

// Checks an event as typed; returns { event, problems }. old: the saved event, whose skipped dates are kept.
export function readEvent(b, old = null) {
  const problems = [];
  const s = (v, n) => (v == null ? '' : String(v).trim().slice(0, n));
  const ev = {
    title: s(b.title, 120), date: s(b.date, 10), endDate: s(b.endDate, 10), allDay: b.allDay !== false && b.allDay !== 'false',
    start: s(b.start, 5), end: s(b.end, 5), location: s(b.location, 120),
    category: CATEGORIES.some((c) => c.key === b.category) ? b.category : 'other',
    repeat: REPEATS.some(([k]) => k === b.repeat) ? b.repeat : 'none', until: s(b.until, 10), notes: s(b.notes, 1000),
    skip: Array.isArray(old?.skip) ? [...old.skip] : [],
  };
  if (!ev.title) problems.push('Give the event a title.');
  if (!validDate(ev.date)) problems.push('Choose the day it starts.');
  if (ev.endDate && !validDate(ev.endDate)) problems.push('The last day is not a date.');
  if (ev.endDate === ev.date) ev.endDate = '';
  if (validDate(ev.date) && validDate(ev.endDate) && ev.endDate < ev.date) problems.push('The last day is before the first.');
  if (ev.allDay) { ev.start = ''; ev.end = ''; } else {
    if (!validTime(ev.start)) problems.push('Give the start time (such as 10:00), or tick All day.');
    if (ev.end && !validTime(ev.end)) problems.push('The end time is not a time.');
    if (validTime(ev.start) && validTime(ev.end) && !ev.endDate && ev.end <= ev.start) problems.push('The end time is before the start time.');
  }
  if (ev.repeat === 'none') ev.until = '';
  if (ev.until && !validDate(ev.until)) problems.push('"Repeat until" is not a date.');
  if (validDate(ev.date) && validDate(ev.until) && ev.until < ev.date) problems.push('"Repeat until" is before the first day.');
  if (validDate(ev.date) && validDate(ev.endDate) && ev.endDate > ev.date) {
    const span = daysBetween(ev.date, ev.endDate);
    if (span > MAX_SPAN[ev.repeat]) problems.push(ev.repeat === 'none' ? 'An event can last at most 62 days.' : `An event that repeats ${REPEATS.find(([k]) => k === ev.repeat)[1].toLowerCase()} must end before the next one starts (at most ${MAX_SPAN[ev.repeat] + 1} days).`);
  }
  return { event: ev, problems };
}

// Checks a person as typed: name, initials, birthday month and day (no year is kept). Returns { person, problems }.
export function readPerson(b) {
  const problems = [];
  const name = (b.name == null ? '' : String(b.name)).trim().replace(/\s+/g, ' ').slice(0, 80);
  const initials = (b.initials == null ? '' : String(b.initials)).trim().toUpperCase().slice(0, 4);
  const month = parseInt(b.month, 10); const day = parseInt(b.day, 10);
  if (!name) problems.push('Give the person\'s name.');
  if (initials && !/^[A-Z]{2,4}$/.test(initials)) problems.push('Initials are two to four letters.');
  const noBirthday = !b.month && !b.day;
  if (!noBirthday) {
    if (!(month >= 1 && month <= 12)) problems.push('Choose the month of the birthday.');
    else if (!(day >= 1 && day <= daysInMonth(2024, month))) problems.push(`${MONTH_NAMES[month - 1]} has no day ${Number.isFinite(day) ? day : '(blank)'}.`);
  }
  return { person: { name, initials, month: noBirthday ? null : month, day: noBirthday ? null : day, show: b.show !== false && b.show !== 'false' }, problems };
}

// ---------- birthdays and holidays ----------
// The day a birthday falls on in a year (29 February on the 28th outside leap years); null if none is recorded.
export function birthdayIn(p, year) {
  if (!p.month || !p.day) return null;
  return p.month === 2 && p.day === 29 && !isLeap(year) ? isoDate(year, 2, 28) : isoDate(year, p.month, p.day);
}

// US federal holidays (5 U.S.C. 6103) and the day each is observed by full-time staff: a Saturday holiday on the Friday
// before, a Sunday one on the Monday after. Extra days given by executive order (such as Christmas Eve) are not here.
export function federalHolidays(year) {
  const on = (m, d) => isoDate(year, m, d);
  const list = [
    [on(1, 1), 'New Year\'s Day'],
    [nthWeekday(year, 1, 1, 3), 'Birthday of Martin Luther King, Jr.'],
    [nthWeekday(year, 2, 1, 3), 'Washington\'s Birthday (Presidents Day)'],
    [nthWeekday(year, 5, 1, -1), 'Memorial Day'],
    ...(year >= 2021 ? [[on(6, 19), 'Juneteenth National Independence Day']] : []),
    [on(7, 4), 'Independence Day'],
    [nthWeekday(year, 9, 1, 1), 'Labor Day'],
    [nthWeekday(year, 10, 1, 2), 'Columbus Day'],
    [on(11, 11), 'Veterans Day'],
    [nthWeekday(year, 11, 4, 4), 'Thanksgiving Day'],
    [on(12, 25), 'Christmas Day'],
  ];
  return list.map(([date, name]) => {
    const wd = weekday(date);
    return { date, name, observed: wd === 6 ? addDaysIso(date, -1) : wd === 0 ? addDaysIso(date, 1) : date };
  });
}

// ---------- what the calendar shows ----------
// Everything between from and to (inclusive): each occurrence of each event, the birthdays of people who want theirs
// shown, and (unless holidays is false) federal holidays on the day they are observed. Sorted by day, then holidays,
// birthdays, all-day events and timed events by start time.
export function calendarItems(cal, from, to, { holidays = true } = {}) {
  const items = [];
  for (const ev of cal?.events || []) {
    const span = ev.endDate && ev.endDate > ev.date ? daysBetween(ev.date, ev.endDate) : 0;
    for (const d of occurrences(ev, from, to)) {
      items.push({ kind: 'event', id: ev.id, date: d, endDate: addDaysIso(d, span), title: ev.title, category: ev.category, allDay: ev.allDay,
        start: ev.start || '', end: ev.end || '', location: ev.location || '', repeat: ev.repeat, notes: ev.notes || '', first: ev.date });
    }
  }
  const y0 = +from.slice(0, 4); const y1 = +to.slice(0, 4);
  for (const p of cal?.people || []) {
    if (p.show === false) continue;
    for (let y = y0; y <= y1; y++) {
      const d = birthdayIn(p, y);
      if (d && d >= from && d <= to) items.push({ kind: 'birthday', id: p.id, date: d, endDate: d, title: `${p.name}'s birthday`, name: p.name, initials: p.initials || '' });
    }
  }
  if (holidays) {
    for (let y = y0; y <= y1 + 1; y++) {
      for (const h of federalHolidays(y)) {
        if (h.observed >= from && h.observed <= to) items.push({ kind: 'holiday', date: h.observed, endDate: h.observed, title: h.observed === h.date ? h.name : `${h.name} (observed)`, actual: h.date });
      }
    }
  }
  const rank = { holiday: 0, birthday: 1, event: 2 };
  items.sort((a, b) => a.date.localeCompare(b.date) || rank[a.kind] - rank[b.kind] || Number(!a.allDay) - Number(!b.allDay)
    || (a.start || '').localeCompare(b.start || '') || a.title.localeCompare(b.title));
  return items;
}

// The weeks of a month view, Sunday first: each week is seven ISO dates, with the days of the months either side.
export function monthWeeks(year, month) {
  const first = isoDate(year, month, 1);
  const lead = weekday(first);
  const start = addDaysIso(first, -lead);
  const weeks = Math.ceil((lead + daysInMonth(year, month)) / 7);
  return Array.from({ length: weeks }, (_, w) => Array.from({ length: 7 }, (_, d) => addDaysIso(start, w * 7 + d)));
}

// ---------- sample entries (pilot only) ----------
// Fictional staff birthdays and lab events placed around `today`, for trying the calendar. Names, rooms and events are
// invented. One person has chosen not to show a birthday.
export function sampleCalendar(today) {
  const md = (offset) => { const d = addDaysIso(today, offset); return { month: +d.slice(5, 7), day: +d.slice(8, 10) }; };
  const next = (from, wd) => addDaysIso(from, (wd - weekday(from) + 7) % 7);   // the first weekday wd on or after `from`
  const y = +today.slice(0, 4); const m = +today.slice(5, 7);
  const people = [
    ['Beatriz Alvarez', 'BA', 3], ['Kai Thompson', 'KT', 12], ['Josie Morgan', 'JM', -9], ['Kwame Mensah', 'KM', 26], ['Petra Szabo', 'PS', 47],
    ['Lena Wolfe', 'LW', 80], ['Nina Achterberg', 'NA', 140], ['Omar Haddou', 'OH', 200], ['Grace Liu', 'GL', 290],
  ].map(([name, initials, offset]) => ({ name, initials, ...md(offset), show: true }));
  people.push({ name: 'Sam Rowe', initials: 'SR', month: null, day: null, show: false });
  const xenium = next(addDaysIso(today, 13), 1);
  const away = next(addDaysIso(today, 16), 1);
  const events = [
    { title: 'Lab meeting', date: next(addDaysIso(today, -28), 2), allDay: false, start: '10:00', end: '11:00', location: 'Conference room B', category: 'meeting', repeat: 'weekly',
      notes: 'Work in progress and the week\'s STAT requests.' },
    { title: 'Pathology rounds', date: nthWeekday(y, m, 4, 2), allDay: false, start: '13:00', end: '14:00', location: 'Multiheaded microscope room', category: 'meeting', repeat: 'monthlyNth',
      notes: 'Interesting cases of the month; fellows welcome.' },
    { title: 'Billing extract (Rpt080) due', date: isoDate(y, m, 20), allDay: true, category: 'deadline', repeat: 'monthly', notes: 'Approve pending charges and run billing QC before the extract.' },
    { title: 'Aperio GT 450 preventive maintenance', date: next(addDaysIso(today, 6), 3), allDay: true, location: 'Scanning room', category: 'maintenance',
      notes: 'The GT 450 is out of use all day; send slides to the AT2.' },
    { title: 'Xenium Analyzer service visit', date: xenium, endDate: addDaysIso(xenium, 1), allDay: true, location: 'Spatial lab', category: 'maintenance', notes: 'No runs can start these two days.' },
    { title: 'Biosafety refresher training', date: next(addDaysIso(today, 3), 4), allDay: false, start: '09:00', end: '10:30', location: 'Training room', category: 'training' },
    { title: 'Kai Thompson at a conference', date: away, endDate: addDaysIso(away, 3), allDay: true, category: 'away' },
    { title: 'Lab lunch', date: next(addDaysIso(today, 8), 5), allDay: false, start: '12:00', end: '13:30', location: 'Break room', category: 'social', notes: 'Bring a dish to share.' },
  ];
  return { people, events };
}
