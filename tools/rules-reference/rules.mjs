// MHL LIMS business rules: JavaScript reference implementation.
//
// Mirrors src/MhlLims.Domain (C#) rule for rule, so the rules can be executed and tested
// anywhere Node.js runs, and so the browser pilot prices things exactly like the real
// application will. Money is computed in integer cents (half away from zero), matching
// C# Math.Round(..., MidpointRounding.AwayFromZero) and SQL Server ROUND().
//
// Keep this file free of DOM and Node APIs; the standalone pilot inlines it unchanged.

export class DomainError extends Error {}

// ---------- money ----------
const toHundredths = (x) => Math.round(Number(x) * 100);
export function amount(units, unitPrice) {
  const product = toHundredths(units) * toHundredths(unitPrice); // scaled by 10^4
  const sign = product < 0 ? -1 : 1;
  const cents = Math.floor((Math.abs(product) + 50) / 100);
  return (sign * cents) / 100;
}
export const sumMoney = (values) => values.reduce((a, v) => Math.round((a + v) * 100) / 100, 0);
const hasAtMostTwoDecimals = (x) => Math.abs(Math.round(x * 100) - x * 100) < 1e-9;

// ---------- price catalog ----------
export function loadCatalog(json, { status = 'APPROVED', id = 27, effectiveFrom } = {}) {
  const codes = new Map(json.items.map((i) => [i.code, { ...i, isActive: true }]));
  const list = {
    id, name: json.name, status,
    effectiveFrom: effectiveFrom ?? json.effectiveFrom, effectiveTo: null,
    items: new Map(json.items.map((i) => [i.code, i.price])),
  };
  return { codes, lists: [list] };
}

const isEffective = (list, date) => date >= list.effectiveFrom && (list.effectiveTo == null || date < list.effectiveTo);

export function quote(catalog, code, date) {
  const c = catalog.codes.get(code);
  if (!c) throw new DomainError(`Unknown charge code ${code}.`);
  if (!c.isActive) throw new DomainError(`Charge code ${code} is inactive.`);
  const list = catalog.lists.find((l) => l.status === 'APPROVED' && isEffective(l, date));
  if (!list) throw new DomainError(`No approved price list is in effect on ${date}.`);
  if (!list.items.has(code)) throw new DomainError(`Charge code ${code} is not on price list ${list.name}.`);
  const price = list.items.get(code);
  if (price == null) throw new DomainError(`Charge code ${code} (${c.description}) has no price on price list ${list.name}.`);
  return { priceListId: list.id, priceListName: list.name, code: c, unitPrice: price };
}

export const unpricedCodes = (json) => json.items.filter((i) => i.price == null).map((i) => i.code).sort();

// ---------- charges ----------
export function validateUnits(units) {
  if (!(units > 0)) throw new DomainError('Units must be greater than zero.');
  if (!hasAtMostTwoDecimals(units)) throw new DomainError('Units can have at most two decimal places.');
}

export function createCharge(catalog, { requestId = 1, chargeType = 'C', projectActive = true, projectAllowsCharges = true },
                             { section, code, date, units, description = null, subjectId = null }) {
  if (chargeType === 'N') throw new DomainError('This request is marked no charge; charges cannot be added.');
  if (chargeType === 'L') throw new DomainError('This request is cancelled; charges cannot be added.');
  if (!projectActive || !projectAllowsCharges) throw new DomainError("The request's project is inactive or closed to charges.");
  validateUnits(units);
  const q = quote(catalog, code, date);
  if (q.code.sections.length && !q.code.sections.includes(section.toUpperCase()))
    throw new DomainError(`Charge code ${code} is not part of the ${section} section of the price list.`);
  if (q.code.requiresDescription && !(description && description.trim()))
    throw new DomainError(`Charge code ${code} (${q.code.description}) needs a description of the work.`);
  return {
    requestId, subjectId, section: section.toUpperCase(), code, priceListId: q.priceListId, date, units,
    unitPrice: q.unitPrice, amount: amount(units, q.unitPrice), description, status: 'PENDING', sourceType: 'MANUAL',
  };
}

// ---------- estimates ----------
export function estimateLine(catalog, { section, code, units, date }) {
  validateUnits(units);
  const q = quote(catalog, code, date);
  if (q.code.sections.length && !q.code.sections.includes(section.toUpperCase()))
    throw new DomainError(`Charge code ${code} is not part of the ${section} section of the price list.`);
  return { section: section.toUpperCase(), code, units, unitPrice: q.unitPrice, amount: amount(units, q.unitPrice), description: q.code.description };
}

export function summarizeEstimate(lines, authorized, charges = []) {
  const bySection = new Map();
  for (const l of lines) bySection.set(l.section, sumMoney([bySection.get(l.section) ?? 0, amount(l.units, l.unitPrice)]));
  const sections = [...bySection].map(([section, amt]) => ({ section, amount: amt }));
  const total = sumMoney(sections.map((s) => s.amount));
  const charged = sumMoney(charges.filter((c) => c.status !== 'VOID').map((c) => amount(c.units, c.unitPrice)));
  const remaining = authorized == null ? null : Math.round((authorized - charged) * 100) / 100;
  return {
    sections, total, authorized, charged, remaining,
    estimateExceeds: authorized != null && total > authorized,
    chargesExceed: authorized != null && charged > authorized,
  };
}

// ---------- billing batches ----------
// A batch takes the approved lines of requests in its lab (as PHL.exe does): since the pathology lab stopped making
// requests in July 2022, pathology codes (PA001002, PA001004) are charged on MHL requests and go in the HP batch.
// A line without a request lab (older callers) is placed by its code's first two letters.
export const isEligible = (batch, line) =>
  line.status === 'APPROVED' && line.date >= batch.periodStart && line.date <= batch.periodEnd
  && (line.lab || String(line.code).slice(0, 2)) === batch.lab;

export function releaseBatch(batch, lines) {
  if (batch.status !== 'OPEN') throw new DomainError('This billing batch has already been released.');
  if (!lines.length) throw new DomainError('There are no approved charge lines in this lab and period to release.');
  const bad = lines.find((l) => !isEligible(batch, l));
  if (bad) throw new DomainError(`Charge line ${bad.id} does not belong in this batch.`);
  for (const l of lines) { l.status = 'RELEASED'; l.batchId = batch.id; }
  return { ...batch, status: 'RELEASED', lineCount: lines.length, total: sumMoney(lines.map((l) => amount(l.units, l.unitPrice))) };
}

// ---------- automatic rules ----------
export function laborUnits(images, { laborUnitsPerBlock = 4, imagesPerBlock = 6, rounding = 'ProportionalRoundUp' } = {}) {
  if (images < 0) throw new DomainError('The image count cannot be negative.');
  if (images === 0) return 0;
  const exact = (images * laborUnitsPerBlock) / imagesPerBlock;
  if (rounding === 'ProportionalRoundUp') return Math.ceil(exact - 1e-12);
  if (rounding === 'WholeBlocksRoundUp') return Math.ceil(images / imagesPerBlock - 1e-12) * laborUnitsPerBlock;
  if (rounding === 'ProportionalExact') return Math.round(exact * 100) / 100;
  throw new DomainError(`Unknown rounding ${rounding}`);
}
export const countImages = (groups) => groups.reduce((n, g) => n + g.slides * Math.max(1, g.targets ?? 1), 0);

export function statSurcharges({ enabled, code, section, unitsPerSubject = 1 }, subjects, lines, date) {
  if (!enabled) return [];
  if (!code) throw new DomainError('The STAT surcharge rule is enabled but has no charge code.');
  const live = lines.filter((l) => l.status !== 'VOID');
  return subjects
    .filter((s) => s.priority === 'S')
    .filter((s) => live.some((l) => l.subjectId === s.id && l.ruleCode !== 'STAT_SURCHARGE'))
    .filter((s) => !live.some((l) => l.subjectId === s.id && l.ruleCode === 'STAT_SURCHARGE'))
    .map((s) => ({ section, code, date, units: unitsPerSubject, description: `STAT surcharge for ${s.phl}`, subjectId: s.id }));
}

// ---------- Rpt080 extract ----------
export const transId = (lab, req) => lab.slice(0, 1).toUpperCase() + (req.length <= 5 ? req : req.slice(-5));
export const centerNo = (p) => (!p || p.length <= 2 ? '' : p.slice(2, 12));
const clean = (s) => s.replace(/,/g, ' ').replace(/[\r\n]/g, ' ').trim();
const yymmdd = (iso) => iso.slice(2, 4) + iso.slice(5, 7) + iso.slice(8, 10);

export function rpt080Records(lines, transDate) {
  const groups = new Map();
  for (const l of lines) {
    const key = `${l.requestNumber}\u0000${l.code}`;
    const g = groups.get(key);
    if (g) g.units = Math.round((g.units + l.units) * 100) / 100; else groups.set(key, { ...l });
  }
  return [...groups.values()]
    .filter((g) => g.units !== 0)
    .sort((a, b) => (a.requestNumber < b.requestNumber ? -1 : a.requestNumber > b.requestNumber ? 1 : a.code < b.code ? -1 : a.code > b.code ? 1 : 0))
    .map((g) => ({
      transId: transId(g.lab, g.requestNumber), transDate: yymmdd(transDate), centerNo: centerNo(g.project),
      requestor: clean(g.investigator), units: g.units, code: g.code, csasNo: g.nas ? `CS-${g.nas.trim()}` : '',
    }));
}
export const rpt080Write = (records) =>
  records.map((r) => [r.transId, r.transDate, r.centerNo, r.requestor, String(r.units), r.code, r.csasNo].join(',') + '\r\n').join('');

// ---------- identifiers ----------
// MHL numbers and request numbers start with the two-digit CONTRACT year, as PHL.exe's do: contract year 2027 runs
// from 31 August 2026 to 30 August 2027, so a request received in December 2026 is 27xxxx. PHL.exe keeps each year's
// dates in fas_sys_table (system FAS, set CYDTS); CONTRACT_YEARS copies them (December 2026, 1992 to 2026). A date
// outside the table falls in the year that starts on the 31 August before it.
export const CONTRACT_YEAR_STARTS = '08-31';
export const CONTRACT_YEARS = [
  [1992, '1991-09-28', '1992-09-25'], [1993, '1992-09-26', '1993-09-24'], [1994, '1993-09-25', '1994-09-25'],
  [1995, '1994-09-26', '1995-09-22'], [1996, '1995-09-23', '1996-09-27'], [1997, '1996-09-28', '1997-09-26'],
  [1998, '1997-09-27', '1998-09-25'], [1999, '1998-09-26', '1999-09-24'], [2000, '1999-09-25', '2000-09-29'],
  [2001, '2000-09-30', '2001-09-25'], [2002, '2001-09-26', '2002-09-27'], [2003, '2002-09-28', '2003-09-26'],
  [2004, '2003-09-27', '2004-09-24'], [2005, '2004-09-25', '2005-09-30'], [2006, '2005-10-01', '2006-09-29'],
  [2007, '2006-09-30', '2007-09-28'], [2008, '2007-09-29', '2008-09-25'], [2009, '2008-09-26', '2009-09-25'],
  [2010, '2009-09-26', '2010-09-24'], [2011, '2010-09-25', '2011-09-23'], [2012, '2011-09-24', '2012-09-28'],
  [2013, '2012-09-29', '2013-09-27'], [2014, '2013-09-28', '2014-09-26'], [2015, '2014-09-27', '2015-09-25'],
  [2016, '2015-09-26', '2016-09-30'], [2017, '2016-10-01', '2017-09-29'], [2018, '2017-09-30', '2018-09-28'],
  [2019, '2018-09-29', '2019-08-30'], [2020, '2019-08-31', '2020-08-30'], [2021, '2020-08-31', '2021-08-30'],
  [2022, '2021-08-31', '2022-08-30'], [2023, '2022-08-31', '2023-08-30'], [2024, '2023-08-31', '2024-09-27'],
  [2025, '2024-09-28', '2025-08-30'], [2026, '2025-08-31', '2026-08-30'],
].map(([year, start, end]) => ({ year, start, end }));
export function contractYear(iso, years = CONTRACT_YEARS) {
  const d = String(iso ?? '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new DomainError(`Not a date: ${iso}`);
  const hit = years.find((y) => d >= y.start && d <= y.end);
  if (hit) return hit.year;
  const y = Number(d.slice(0, 4));
  return d.slice(5) >= CONTRACT_YEAR_STARTS ? y + 1 : y;
}
// The two digits that start MHL and request numbers for a date: '27' for 2026-12-15.
export const contractYY = (iso, years) => String(contractYear(iso, years) % 100).padStart(2, '0');

// An MHL number is eight digits (26000404), as PHL.exe's GUIDs always were. Numbers with a letter after the digits
// (26000404A, given out by the pilot before December 2026) and legacy six-digit PM numbers (123456B) still parse.
export function parsePhl(text) {
  const t = String(text ?? '').trim().toUpperCase();
  return /^\d{8}$|^\d{8}[A-Z]$|^\d{6}[A-Z]$/.test(t) ? t : null;
}
export function formatPhlNumbers(firstValue, count, format, receivedIso, suffix = '') {
  if (suffix && !/^[A-Z]$/.test(suffix)) throw new DomainError('The MHL number suffix must be a letter A-Z, or none.');
  const yy = format === 'Sequential' ? '' : contractYY(receivedIso);
  return Array.from({ length: count }, (_, i) => {
    const n = firstValue + i;
    if (format === 'Sequential') {
      if (n > 99_999_999) throw new DomainError('The MHL number counter has exceeded eight digits.');
      return String(n).padStart(8, '0') + suffix;
    }
    if (n > 999_999) throw new DomainError('More than 999,999 MHL numbers were requested in one year.');
    return yy + String(n).padStart(6, '0') + suffix;
  });
}
// A request number is six digits: two-digit contract year and a four-digit counter (270107), like PHL.exe request IDs.
// Since December 2026 there is one lab for requests (the pathology lab no longer makes its own) and no lab code goes in
// front. A follow-on request on the same MHL numbers (the same animals, blocks or tissues) is its first request's
// number with a letter: 270107A, 270107B ... (PHL.exe's "daughter letter").
export const UNPREFIXED_LABS = ['HP', 'PA'];
export function formatRequestNumber(lab, receivedIso, n) {
  if (!(n >= 1 && n <= 9999)) throw new DomainError('More than 9,999 requests in one year: a request number has six digits.');
  return contractYY(receivedIso) + String(n).padStart(4, '0');
}
export const parseRequestNumber = (text) => {
  const m = String(text ?? '').trim().toUpperCase().match(/^(\d{6})([A-Z]?)$/);
  return m ? { number: m[0], base: m[1], letter: m[2] } : null;
};
// The next follow-on letter after those already used (A when there are none); null after Z.
export function nextFollowOnLetter(usedLetters) {
  const top = [...usedLetters].filter((l) => /^[A-Z]$/.test(l)).sort().at(-1);
  if (!top) return 'A';
  return top === 'Z' ? null : String.fromCharCode(top.charCodeAt(0) + 1);
}
export const blockBarcode = (phl, b) => `${phl}-B${b}`;
export const slideBarcode = (phl, b, s) => `${phl}-B${b}-S${String(s).padStart(2, '0')}`;
export const zplSmall = (barcode, l1, l2, l3) => {
  const c = (s) => String(s).replace(/[\^~]/g, ' ');
  return `^XA^CI28^FO15,15^BXN,4,200^FD${c(barcode)}^FS^FO110,12^A0N,24,24^FD${c(l1)}^FS^FO110,42^A0N,20,20^FD${c(l2)}^FS^FO110,68^A0N,20,20^FD${c(l3)}^FS^XZ`;
};
