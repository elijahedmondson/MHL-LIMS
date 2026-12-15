// The Reports tab (pilot version 17, December 2026): staff productivity and services by investigator, for a period.
// Pure functions: the core gathers the facts (who did what, when) and the charges; these turn them into report rows,
// so the rules can be tested on their own and ported to the production reports (SSRS or the web app) as they are.

import { CONTRACT_YEARS, CONTRACT_YEAR_STARTS, contractYear } from '../../tools/rules-reference/rules.mjs';

const isDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T12:00:00Z`)) && new Date(`${v}T12:00:00Z`).toISOString().slice(0, 10) === v;
const addDays = (iso, d) => { const t = new Date(`${iso}T12:00:00Z`); t.setUTCDate(t.getUTCDate() + d); return t.toISOString().slice(0, 10); };
const round2 = (x) => Math.round(x * 100) / 100;
const sum2 = (xs) => xs.reduce((a, v) => Math.round((a + v) * 100) / 100, 0);

// ---------- periods ----------
// A contract year's first and last day: PHL.exe's own dates where it has them, otherwise 31 August to 30 August.
export function contractYearBounds(year) {
  const hit = CONTRACT_YEARS.find((y) => y.year === year);
  if (hit) return { from: hit.start, to: hit.end };
  const prev = CONTRACT_YEARS.find((y) => y.year === year - 1);
  const from = prev ? addDays(prev.end, 1) : `${year - 1}-${CONTRACT_YEAR_STARTS}`;
  return { from, to: addDays(`${year}-${CONTRACT_YEAR_STARTS}`, -1) };
}
// The federal fiscal year (1 October to 30 September) a date falls in: FY2027 began on 1 October 2026.
export const fiscalYear = (iso) => Number(iso.slice(0, 4)) + (iso.slice(5, 7) >= '10' ? 1 : 0);
const monthStart = (iso, back = 0) => { const d = new Date(`${iso.slice(0, 7)}-01T12:00:00Z`); d.setUTCMonth(d.getUTCMonth() - back); return d.toISOString().slice(0, 10); };

// The periods offered above the reports, worked out for `today`. A period that has not ended stops at today.
export function periodPresets(today) {
  const cy = contractYear(today); const fy = fiscalYear(today);
  const cyNow = contractYearBounds(cy); const cyLast = contractYearBounds(cy - 1);
  return [
    { key: 'month', label: 'This month', from: monthStart(today), to: today },
    { key: 'lastmonth', label: 'Last month', from: monthStart(today, 1), to: addDays(monthStart(today), -1) },
    { key: 'last90', label: 'Last 90 days', from: addDays(today, -89), to: today },
    { key: 'cy', label: `Contract year ${cy} so far`, from: cyNow.from, to: today },
    { key: 'lastcy', label: `Contract year ${cy - 1}`, from: cyLast.from, to: cyLast.to },
    { key: 'fy', label: `Fiscal year ${fy} so far`, from: `${fy - 1}-10-01`, to: today },
    { key: 'lastfy', label: `Fiscal year ${fy - 1}`, from: `${fy - 2}-10-01`, to: `${fy - 1}-09-30` },
  ];
}
export const DEFAULT_PERIOD = 'cy';

// The period a report asks for: a preset, or from and to dates (custom). Problems are returned, not thrown, so the
// core can word them as it words its other refusals.
export function readPeriod({ preset = '', from = '', to = '' } = {}, today) {
  const presets = periodPresets(today);
  const hit = presets.find((p) => p.key === preset);
  if (hit) return { ...hit, presets };
  if (from || to) {
    if (!isDate(from) || !isDate(to)) return { problem: 'Enter the period as two dates.' };
    if (to < from) return { problem: 'The period ends before it starts.' };
    return { key: 'custom', label: 'Custom period', from, to, presets };
  }
  return { ...presets.find((p) => p.key === DEFAULT_PERIOD), presets };
}
const inPeriod = (date, p) => !!date && date >= p.from && date <= p.to;

// ---------- staff productivity ----------
// What counts, in the order of the work. units: the plural noun of the units counted with it, when it has them
// (charged blocks and slides come from the work charges of the MHL numbers moved on; see core/workcharges.mjs).
export const ACTIVITIES = [
  { key: 'requests', label: 'Requests accessioned', short: 'Accessioned', what: 'requests made under New request', units: 'MHL numbers' },
  { key: 'necropsy', label: 'Necropsies', short: 'Necropsy', what: 'approved necropsies, credited to the prosector on the necropsy' },
  { key: 'TRIMM', label: 'Trim', short: 'Trim', what: 'MHL numbers moved on from Trim', units: 'blocks' },
  { key: 'EMBED', label: 'Embed', short: 'Embed', what: 'MHL numbers moved on from Embed (the same blocks as Trim: one trim/embed charge covers both areas)', units: 'blocks' },
  { key: 'MICRO', label: 'Microtomy', short: 'Microtomy', what: 'MHL numbers moved on from Microtomy', units: 'slides' },
  { key: 'STAIN', label: 'Stain', short: 'Stain', what: 'MHL numbers moved on from Stain', units: 'slides' },
  { key: 'SPATL', label: 'Xenium', short: 'Xenium', what: 'MHL numbers moved on from Xenium (a run delivered)' },
  { key: 'IMAGE', label: 'Scan', short: 'Scan', what: 'MHL numbers moved on from Scan (scanning marked done)' },
  { key: 'images', label: 'Slide images imported', short: 'Images', what: 'slide images imported from the scanners\' folders' },
  { key: 'ihc', label: 'IHC orders finished', short: 'IHC', what: 'IHC orders marked done, credited to the person assigned', units: 'slides' },
  { key: 'pathology', label: 'Pathology reports', short: 'Pathology', what: 'pathology reports signed out (each amended version counts again)', units: 'slides read' },
  { key: 'bloodwork', label: 'Bloodwork results', short: 'Bloodwork', what: 'analyzer results reviewed and released' },
  { key: 'cytology', label: 'Cytology reports', short: 'Cytology', what: 'cytology reports signed' },
  { key: 'estimates', label: 'Estimates sent', short: 'Estimates', what: 'cost estimates sent to investigators (each revision counts)' },
  { key: 'qc', label: 'Billing QC', short: 'Billing QC', what: 'charges approved in billing QC' },
];
export const ACTIVITY_KEYS = ACTIVITIES.map((a) => a.key);
// Names the pilot records for things no person did, and the name for work whose person was not recorded (the pilot
// records ME when no initials are set).
export const SYSTEM_NAMES = new Set(['WEB', 'UPGRADE', 'CATALOG', 'LEGACY', 'SYSTEM']);
export const NOT_RECORDED = '(not recorded)';
const personOf = (who) => { const w = String(who || '').trim().toUpperCase(); return !w || w === 'ME' ? NOT_RECORDED : w; };

// "slide" -> "slides", "pair of slides" -> "pairs of slides", "each" -> "units".
export function unitPlural(unit) {
  const u = String(unit || '').trim();
  if (!u || /^(each|dollar unit)$/i.test(u)) return 'units';
  const m = u.match(/^(\w+)( of .*)$/);
  if (m) return `${m[1]}s${m[2]}`;
  return /s$/.test(u) ? u : `${u}s`;
}

// The Monday of the week a date falls in.
export const weekOf = (iso) => { const d = new Date(`${iso}T12:00:00Z`); return addDays(iso, -((d.getUTCDay() + 6) % 7)); };

// facts: [{ who, key, date, count = 1, units = 0, unit = '' }]; value: [{ who, date, amount }] (work charged).
// Returns one row per person with a count (and units) per activity, the week-by-week counts, and the column totals.
export function productivity(facts, value, period) {
  const people = new Map();
  const person = (who) => {
    if (!people.has(who)) people.set(who, { who, activities: {}, value: 0, weeks: new Map() });
    return people.get(who);
  };
  const keep = (who) => !SYSTEM_NAMES.has(who);
  for (const f of facts) {
    if (!ACTIVITY_KEYS.includes(f.key) || !inPeriod(f.date, period)) continue;
    const who = personOf(f.who);
    if (!keep(who)) continue;
    const p = person(who);
    const a = (p.activities[f.key] ||= { count: 0, units: 0, unitSet: new Set() });
    a.count += f.count ?? 1;
    if (f.units) { a.units = round2(a.units + f.units); if (f.unit) a.unitSet.add(f.unit); }
    const w = weekOf(f.date);
    const wk = p.weeks.get(w) || {};
    wk[f.key] = (wk[f.key] || 0) + (f.count ?? 1);
    p.weeks.set(w, wk);
  }
  for (const v of value) {
    if (!inPeriod(v.date, period)) continue;
    const who = personOf(v.who);
    if (!keep(who)) continue;
    person(who).value = round2(person(who).value + v.amount);
  }
  const rows = [...people.values()].sort((a, b) => (a.who === NOT_RECORDED) - (b.who === NOT_RECORDED) || a.who.localeCompare(b.who)).map((p) => ({
    who: p.who,
    activities: Object.fromEntries(Object.entries(p.activities).map(([k, a]) => [k, { count: a.count, units: a.units, unitLabel: a.unitSet.size === 1 ? unitPlural([...a.unitSet][0]) : a.units ? 'units' : '' }])),
    value: p.value,
    weeks: [...p.weeks].sort(([a], [b]) => a.localeCompare(b)).map(([week, counts]) => ({ week, counts })),
  }));
  const used = ACTIVITY_KEYS.filter((k) => rows.some((r) => r.activities[k]?.count));
  const totals = Object.fromEntries(used.map((k) => [k, { count: rows.reduce((n, r) => n + (r.activities[k]?.count || 0), 0), units: sum2(rows.map((r) => r.activities[k]?.units || 0)) }]));
  return { people: rows, used, totals, value: sum2(rows.map((r) => r.value)) };
}

// ---------- services by investigator ----------
export const INVESTIGATOR_STATUSES = [['all', 'All charges (not void)'], ['unbilled', 'Not billed yet (pending or approved)'], ['released', 'Billed (released)']];
const statusFits = (status, which) => status !== 'VOID' && (which === 'all' || (which === 'released' ? status === 'RELEASED' : status === 'PENDING' || status === 'APPROVED'));
// One investigator, however the name was typed on each request: last and first name, case and spaces ignored.
export const investigatorKey = (pi) => `${String(pi?.last || '').trim().toLowerCase().replace(/\s+/g, ' ')}|${String(pi?.first || '').trim().toLowerCase().replace(/\s+/g, ' ')}`;
const nameOf = (pi) => (pi?.first ? `${pi.last}, ${pi.first}` : pi?.last || '(no name)');

// charges: [{ requestId, section, code, units, amount, status, date }]; requests: [{ id, number, type, status, received,
// pi, nasNumber, mhl }] (mhl: how many MHL numbers it has); items and sections: the price list's.
// Charges dated in the period are counted; a request received in the period is listed even before it has charges.
export function investigatorServices({ charges, requests, items = [], sections = [], period, status = 'all' }) {
  const byId = new Map(requests.map((r) => [r.id, r]));
  const groups = new Map();
  const group = (r) => {
    const k = investigatorKey(r.pi);
    if (!groups.has(k)) groups.set(k, { key: k, name: nameOf(r.pi), inst: r.pi?.inst || '', requests: new Map(), services: new Map(), sections: {}, total: 0, released: 0, unbilled: 0, lines: 0, received: 0 });
    return groups.get(k);
  };
  const addRequest = (g, r) => {
    if (!g.requests.has(r.id)) g.requests.set(r.id, { id: r.id, number: r.number, type: r.type, status: r.status, received: r.received, nasNumber: r.nasNumber || '', mhl: r.mhl || 0, amount: 0 });
    if (r.pi?.inst) g.inst = g.inst || r.pi.inst;
    return g.requests.get(r.id);
  };
  for (const r of requests) {
    if (!inPeriod(r.received, period)) continue;
    const g = group(r); addRequest(g, r); g.received++;
  }
  for (const c of charges) {
    if (!inPeriod(c.date, period) || !statusFits(c.status, status)) continue;
    const r = byId.get(c.requestId);
    if (!r) continue;
    const g = group(r);
    const req = addRequest(g, r);
    req.amount = round2(req.amount + c.amount);
    const item = items.find((i) => i.code === c.code);
    const k = `${c.section}|${c.code}`;
    const s = g.services.get(k) || { section: c.section, code: c.code, description: item?.description || c.code, unit: item?.unit || '', units: 0, amount: 0, lines: 0 };
    s.units = round2(s.units + c.units); s.amount = round2(s.amount + c.amount); s.lines++;
    g.services.set(k, s);
    g.sections[c.section] = round2((g.sections[c.section] || 0) + c.amount);
    g.total = round2(g.total + c.amount);
    if (c.status === 'RELEASED') g.released = round2(g.released + c.amount); else g.unbilled = round2(g.unbilled + c.amount);
    g.lines++;
  }
  const order = (sec) => { const i = sections.findIndex((s) => s.code === sec); return i < 0 ? 99 : i; };
  const rows = [...groups.values()].map((g) => ({
    key: g.key, name: g.name, inst: g.inst, total: g.total, released: g.released, unbilled: g.unbilled, lines: g.lines, received: g.received,
    requests: [...g.requests.values()].sort((a, b) => a.number.localeCompare(b.number)),
    mhl: [...g.requests.values()].reduce((n, r) => n + r.mhl, 0),
    sections: g.sections,
    services: [...g.services.values()].sort((a, b) => order(a.section) - order(b.section) || a.code.localeCompare(b.code)),
  })).sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
  const usedSections = sections.map((s) => s.code).filter((code) => rows.some((r) => r.sections[code]));
  for (const code of new Set(rows.flatMap((r) => Object.keys(r.sections)))) if (!usedSections.includes(code)) usedSections.push(code);
  return {
    investigators: rows, sections: usedSections,
    totals: { total: sum2(rows.map((r) => r.total)), released: sum2(rows.map((r) => r.released)), unbilled: sum2(rows.map((r) => r.unbilled)), lines: rows.reduce((n, r) => n + r.lines, 0),
      requests: rows.reduce((n, r) => n + r.requests.length, 0), mhl: rows.reduce((n, r) => n + r.mhl, 0), received: rows.reduce((n, r) => n + r.received, 0),
      sections: Object.fromEntries(usedSections.map((code) => [code, sum2(rows.map((r) => r.sections[code] || 0))])) },
  };
}
