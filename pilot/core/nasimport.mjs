// NAS open work: the spreadsheet NAS gives a service area of its open requests (NAS website, Account > Work, Open tab,
// exported to Excel as "YourOpenWork.xlsx", one sheet "Your Work"), read so the LIMS can bring its NAS budgets up to
// date: each request's status, its estimate (what the fiscal authority authorizes) and what NAS has billed so far.
// Pure, shared by the browser (reading the file and showing what will change) and the core (which reads the same
// cells again and makes the changes).
//
// The header row is found by its wording in the first rows of any sheet, so the columns may be in any order and NAS's
// long instructions after a heading ("Annual FY Budget.  Enter value. ...") do not matter. Amounts come as text
// ("$4,250.00"), dates as Excel day numbers or US month/day/year, and "N/A" means blank.

import { parseDate } from './animallist.mjs';

export const MAX_ROWS = 5000;

// Columns of the export, with other wordings that mean the same. Only Request ID, Status and Estimate are needed.
export const NAS_COLUMNS = [
  { key: 'id', title: 'Request ID', aliases: ['request id', 'request display id', 'requestdisplayid', 'nas request id', 'nas id', 'nas #', 'nas no', 'nas number', 'request #', 'request number'] },
  { key: 'submitted', title: 'Submitted', aliases: ['submitted', 'date submitted', 'date request submitted', 'submitted on'] },
  { key: 'requester', title: 'Requester', aliases: ['requester', 'requestor', 'requester name', 'requestor name'] },
  { key: 'supervisor', title: 'Supervisor', aliases: ['supervisor', 'supervisor name', 'principal investigator'] },
  { key: 'serviceArea', title: 'Lead Service Area', aliases: ['lead service area', 'service area', 'service area name'] },
  { key: 'status', title: 'Status', aliases: ['status', 'request status'] },
  { key: 'estimate', title: 'Estimate', aliases: ['estimate', 'estimated cost', 'total estimated cost', 'service area estimated cost', 'estimate amount'] },
  { key: 'tags', title: 'Tags', aliases: ['tags', 'tag'] },
  { key: 'billed', title: 'Total Billed Amount', aliases: ['total billed amount', 'total billed', 'billed amount', 'billed', 'amount billed'] },
  { key: 'institute', title: 'Institute/Division', aliases: ['institute/division', 'institute / division', 'institute', 'division'] },
  { key: 'projectName', title: 'Study or Project Name', aliases: ['study or project name', 'project name', 'study name', 'project title'] },
  { key: 'fyBudget', title: 'Annual FY Budget', aliases: ['annual fy budget', 'fy budget', 'annual budget'] },
  { key: 'expires', title: 'Approval Expiry Date', aliases: ['approval expiry date', 'approval expiration date', 'expiry date', 'expiration date'] },
  { key: 'colleagues', title: 'Colleagues / Authorized Users', aliases: ['colleagues / authorized users', 'colleagues/authorized users', 'colleagues', 'authorized users'] },
  { key: 'comments', title: 'Additional Comments', aliases: ['additional comments', 'comments'] },
  { key: 'account', title: 'Financial account, NCI-F Project ID', aliases: ['financial account', 'nci-f project id', 'project id', 'projectid'] },
  { key: 'billingStart', title: 'Preferred Annual Approval Billing Start Date', aliases: ['preferred annual approval billing start date', 'annual approval billing start date', 'billing start date'] },
];
export const REQUIRED = ['id', 'status', 'estimate'];
const TITLE = Object.fromEntries(NAS_COLUMNS.map((c) => [c.key, c.title]));

// NAS statuses seen in the open-work export. The estimate counts as authorized once the fiscal authority has approved
// it; until then (a new request, or a revised estimate waiting for the requester or the fiscal authority) it does not.
export const KNOWN_STATUSES = {
  'fully reviewed and authorized': 'AUTHORIZED',
  'work in progress': 'AUTHORIZED',
  'pending requester acceptance': 'PENDING',
  'pending fiscal authority review': 'PENDING',
};
export function statusKind(status) {
  const t = String(status || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!t) return 'UNKNOWN';
  if (KNOWN_STATUSES[t]) return KNOWN_STATUSES[t];
  // Others by their words, most telling first: "Not Yet Authorized" and "Pending Cancellation" are pending, "Fully
  // Reviewed & Authorized" authorized. Anything that might mean "not authorized" is never read as authorized.
  if (/pending|awaiting|waiting|\bnot\b|\bunauthori|\bunapprov|\bnon-?authori/.test(t)) return 'PENDING';
  if (/cancel|declin|reject|withdr[ae]w|denied/.test(t)) return 'ENDED';
  if (/authori[sz]ed|approved|in progress/.test(t)) return 'AUTHORIZED';
  if (/complet|closed|finished/.test(t)) return 'ENDED';
  if (/review|draft|submitted/.test(t)) return 'PENDING';
  return 'UNKNOWN';
}
export const STATUS_KIND_TEXT = { AUTHORIZED: 'authorized', PENDING: 'not authorized yet', ENDED: 'finished or cancelled', UNKNOWN: 'a status the LIMS does not know' };

// A row is MHL's if its lead service area names MHL (or the old PHL), or says nothing.
export const isMhlArea = (s) => !s || /\bMHL\b|molecular histopathology|\bPHL\b|pathology\s*\/?\s*histotechnology/i.test(s);

// ---------- cells ----------
// Text as the export writes it: Excel's _x000D_ escapes decoded, line breaks and runs of spaces made one space,
// "N/A" and the like made blank.
const BLANK = /^(n\/?a|none|null|-+|—|tbd)$/i;
export function cleanText(v, max = 1000) {
  const s = String(v ?? '').replace(/_x([0-9a-f]{4})_/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return BLANK.test(s) ? '' : s.slice(0, max);
}
// "NIDDK-N/A" (an institute with no division) is shown as "NIDDK".
export const cleanInstitute = (v) => cleanText(cleanText(v, 300).replace(/\s*-\s*N\/?A$/i, ''), 200);

// An amount: "$4,250.00", "4,250.37", "1,000.00 USD", "(250.00)", "$ (250.00)" or "-250" (negative), a plain number,
// or blank / N/A (null).
export function parseMoney(v) {
  const raw = cleanText(v, 100);
  if (!raw) return { value: null };
  let s = raw.replace(/\s+/g, '').replace(/^USD|USD$/i, '');
  let signs = 0;
  for (let k = 0; k < 3; k++) {
    if (s.startsWith('$')) s = s.slice(1);
    if (/^\(.*\)$/.test(s)) { signs++; s = s.slice(1, -1); }
    if (s.startsWith('-')) { signs++; s = s.slice(1); }
  }
  if (signs > 1) return { error: `“${raw}” is not an amount.` };
  const neg = signs === 1;
  if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) s = s.replace(/,/g, '');
  if (!/^(\d+(\.\d*)?|\.\d+)$/.test(s)) return { error: `“${raw}” is not an amount.` };
  const n = Math.round(Number(`${s}e2`)) / 100;   // in cents from the text, so 1.005 is 1.01
  if (!Number.isFinite(n) || n > 1e9) return { error: `“${raw}” is not an amount.` };
  return { value: neg && n ? -n : n };
}

// A date: an Excel day number (NAS writes Submitted that way, with the time), or month/day/year as NAS shows it.
export function parseNasDate(v, today, date1904 = false) {
  const s = cleanText(v, 60);
  if (!s) return { value: '' };
  const d = parseDate(s, today, { order: 'MDY', date1904 });
  return d.error ? { error: `“${s}” is not a date.` } : { value: d.value };
}

// A person as NAS writes them: "Last, First" (supervisors) or "First Last" (requesters), where a last name may start
// with a particle (St Clair, El Amrani, van der Berg) or end with Jr., III and the like.
const PARTICLES = new Set(['st', 'st.', 'ste', 'saint', 'de', 'del', 'della', 'dela', 'der', 'den', 'da', 'das', 'do', 'dos', 'di', 'du', 'van', 'von', 'le', 'la', 'el', 'al', 'bin', 'ibn', 'ter', 'ten', 'mac', 'y']);
const SUFFIX = /^(jr|sr|ii|iii|iv|v|md|phd|dvm)\.?$/i;
export function splitName(v) {
  const t = cleanText(v, 200);
  if (!t) return { display: '', last: '', first: '' };
  if (t.includes(',')) {
    const [last, ...rest] = t.split(',').map((x) => x.trim());
    const first = rest.filter((x) => !SUFFIX.test(x)).join(' ');
    return { display: t, last: last || first, first: last ? first : '' };
  }
  const w = t.split(' ');
  let end = w.length;
  if (end > 2 && SUFFIX.test(w[end - 1])) end--;
  if (end === 1) return { display: t, last: w.join(' '), first: '' };
  let i = end - 1;
  while (i > 1 && PARTICLES.has(w[i - 1].toLowerCase())) i--;
  return { display: t, last: w.slice(i).join(' '), first: w.slice(0, i).join(' ') };
}

// The key two NAS numbers are compared by: "CS012345", "cs012345" and "CS-012345" are the same request.
export const nasKey = (v) => String(v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
// What a NAS request ID looks like (two letters and six digits, e.g. CS012345); other forms are read but noted.
export const looksLikeNasId = (v) => /^[A-Z]{2}\d{6}$/.test(nasKey(v));
// A project number the LIMS bills to: the Costpoint form 25X0012345.01, or NCI-F's dotted form of eight groups
// (600.999.99.01.024.001.0001.001; six or more groups are taken).
export const looksLikeProject = (v) => /^\d{2}[A-Z]\d{7}\.\d{2}$/i.test(v) || (/^\d{3}(\.\d{2,4}){5,7}$/.test(v) && v.length <= 30);
// The project number in what a requester typed as the financial account ("# 600.999.99.01..."), or ''.
export const projectFrom = (account) => { const v = String(account || '').replace(/^(#|no\.?|project( id)?:?)\s*/i, '').trim(); return looksLikeProject(v) ? v : ''; };

// ---------- the header ----------
const normHead = (v) => cleanText(v, 400).toLowerCase().replace(/\s*\/\s*/g, '/').replace(/\s+/g, ' ').trim();
const normAlias = (a) => a.toLowerCase().replace(/\s*\/\s*/g, '/');
// The column for each heading: an exact match beats a heading that starts with the words (NAS adds instructions after
// some headings), and a longer match beats a shorter one, so "Requester email" does not take Requester's place.
export function matchColumns(row) {
  const cands = [];
  row.forEach((cell, col) => {
    const h = normHead(cell);
    if (!h) return;
    for (const c of NAS_COLUMNS) {
      for (const alias of c.aliases.map(normAlias)) {
        const exact = h === alias;
        const starts = !exact && h.startsWith(alias) && /[^a-z0-9]/.test(h[alias.length]);
        if (exact || starts) cands.push({ key: c.key, col, header: cleanText(cell, 400), exact, len: alias.length });
      }
    }
  });
  cands.sort((a, b) => Number(b.exact) - Number(a.exact) || b.len - a.len || a.col - b.col);
  const byKey = {}; const usedCols = new Set();
  for (const x of cands) {
    if (byKey[x.key] || usedCols.has(x.col)) continue;
    byKey[x.key] = x; usedCols.add(x.col);
  }
  return byKey;
}

// The sheet and row with the headings: the first row, in the first 25 of a visible sheet, that has Request ID and at
// least two of Status, Estimate, Requester and Total Billed Amount.
export function findNasHeader(sheets) {
  const list = (sheets || []).filter((s) => s && Array.isArray(s.grid));
  const order = [...list.filter((s) => !s.hidden), ...list.filter((s) => s.hidden)];
  for (const s of order) {
    for (let r = 0; r < Math.min(25, s.grid.length); r++) {
      const cols = matchColumns(s.grid[r] || []);
      const others = ['status', 'estimate', 'requester', 'billed'].filter((k) => cols[k]).length;
      if (cols.id && others >= 2) return { sheet: s, row: r, cols };
    }
  }
  return null;
}

// ---------- reading ----------
// Reads the export. sheets: from sheets.mjs readSheets ([{ name, hidden, grid, date1904 }]). Returns
// { ok, error, sheetName, headerRow, columns, missing, rows, problems, other } where rows are the requests read, problems
// the lines that could not be used (or cells that could not be read) and other the rows of another service area.
export function readNasExport(sheets, { today }) {
  const found = findNasHeader(sheets);
  if (!found) {
    return { ok: false, error: 'This does not look like the NAS open-work export: no sheet has a Request ID column beside Status, Estimate, Requester or Total Billed Amount in its first rows.', rows: [], problems: [], other: [] };
  }
  const { sheet, row: headerRow, cols } = found;
  const missing = REQUIRED.filter((k) => !cols[k]).map((k) => TITLE[k]);
  const columns = NAS_COLUMNS.filter((c) => cols[c.key]).map((c) => ({ key: c.key, title: c.title, header: cols[c.key].header, col: cols[c.key].col }));
  const base = { sheetName: sheet.name, headerRow: headerRow + 1, columns, missing };
  if (missing.length) return { ok: false, ...base, error: `The export has no ${missing.join(' or ')} column, which the LIMS needs.`, rows: [], problems: [], other: [] };

  const rows = []; const problems = []; const other = []; const seen = new Map();
  const body = sheet.grid.slice(headerRow + 1);
  if (body.length > MAX_ROWS) problems.push({ line: null, text: `Only the first ${MAX_ROWS} lines below the headings were read.` });
  body.slice(0, MAX_ROWS).forEach((cells, i) => {
    const line = headerRow + 2 + i;
    const cell = (k) => (cols[k] ? cells[cols[k].col] ?? '' : '');
    if (!cells.some((c) => cleanText(c, 50))) return;   // a blank line
    const id = cleanText(cell('id'), 30).toUpperCase();
    const key = nasKey(id);
    if (!key) { problems.push({ line, text: id ? `“${id}” is not a Request ID, so the line was left out.` : 'No Request ID, so the line was left out.' }); return; }
    if (seen.has(key)) { problems.push({ line, id, text: `${id} is on line ${seen.get(key)} too, so this line was left out.` }); return; }
    seen.set(key, line);
    const notes = [];
    const money = (k) => { const m = parseMoney(cell(k)); if (m.error) notes.push(`${TITLE[k]}: ${m.error}`); return m.value ?? null; };
    const date = (k) => { const d = parseNasDate(cell(k), today, !!sheet.date1904); if (d.error) notes.push(`${TITLE[k]}: ${d.error}`); return d.value || ''; };
    const status = cleanText(cell('status'), 50);
    const supervisor = splitName(cell('supervisor'));
    let requester = splitName(cell('requester'));
    // A requester who is their own supervisor: the supervisor column ("Last, First") says which part is the last name.
    if (supervisor.first && `${supervisor.first} ${supervisor.last}`.toLowerCase() === requester.display.toLowerCase()) requester = { ...supervisor, display: requester.display };
    const r = {
      line, id, key, status, kind: statusKind(status),
      estimate: money('estimate'), billed: money('billed'), fyBudget: money('fyBudget'),
      submitted: date('submitted'), expires: date('expires'), billingStart: date('billingStart'),
      requester, supervisor,
      serviceArea: cleanText(cell('serviceArea'), 200), institute: cleanInstitute(cell('institute')),
      projectName: cleanText(cell('projectName'), 300), colleagues: cleanText(cell('colleagues'), 500),
      comments: cleanText(cell('comments'), 1000), account: cleanText(cell('account'), 60), tags: cleanText(cell('tags'), 100),
      notes,
    };
    if (!looksLikeNasId(id)) notes.push(`${id} does not look like a NAS request ID (two letters and six digits, such as CS012345).`);
    if (r.estimate != null && r.estimate < 0) notes.push(`The estimate (${r.estimate}) is below zero.`);
    if (!isMhlArea(r.serviceArea)) { other.push(r); return; }
    rows.push(r);
  });
  return { ok: true, ...base, rows, problems, other };
}

// ---------- budgets ----------
const cents = (x) => Math.round(x * 100);
const sum = (xs) => xs.reduce((a, x) => a + cents(x || 0), 0) / 100;
const r2 = (x) => Math.round(x * 100) / 100;

// What a NAS request's authorization has left. reqs: each LIMS request it funds, with its estimate, what has been
// charged to it (not void) and how much of that is released (sent in a billing file). billed: NAS's Total Billed
// Amount from the last import, or null if never imported.
//   taken by the requests: each request's estimate, or what has been charged to it if that is more.
//   outside: what NAS has billed beyond what the LIMS has released, i.e. billing the LIMS's requests do not hold
//            (work done before the LIMS, in PHL.exe). When NAS has billed less than the LIMS released (NAS catches up
//            with billing files later) it is nothing. While NAS lags a billing file AND holds older billing, this
//            undercounts by the part of the file not yet billed, until the next import.
//   committed = taken by the requests + outside;  spent = charged + outside;  remaining = authorized - committed.
// With no billed amount, outside is nothing and this is exactly how the LIMS counted before NAS imports.
export function nasBudget(authorized, billed, reqs) {
  const estimated = sum(reqs.map((r) => r.estimate));
  const charged = sum(reqs.map((r) => r.charged));
  const released = sum(reqs.map((r) => r.released));
  const byRequests = sum(reqs.map((r) => Math.max(r.estimate || 0, r.charged || 0)));
  const outside = billed == null ? 0 : r2(Math.max(0, billed - released));
  const spent = r2(charged + outside);
  const committed = r2(byRequests + outside);
  return { estimated, charged, released, billed: billed ?? null, outside, spent, committed, remaining: r2((authorized || 0) - committed) };
}

// NAS shows estimates to the dollar, so an authorization taken from NAS's whole-dollar estimate may be up to 99 cents
// short: such a NAS request counts as over only from a dollar over. One the LIMS holds to the cent counts from a cent.
export const overTolerance = (nas) => (nas?.syncedOn && Number.isInteger(nas.authorized) ? 1 : 0.005);
export const isOver = (remaining, nas) => remaining <= -overTolerance(nas);

// ---------- the plan ----------
// What the LIMS keeps from NAS on each NAS request (nas.nasInfo), and how each is named when it changes.
export const INFO_FIELDS = [
  ['supervisor', 'Supervisor'], ['institute', 'Institute'], ['projectName', 'Study or project name'], ['account', 'Financial account'],
  ['fyBudget', 'Annual FY budget'], ['expires', 'Approval expires'], ['billingStart', 'Billing start'], ['colleagues', 'Authorized users'],
  ['comments', 'Comments'], ['submitted', 'Submitted in NAS'], ['serviceArea', 'Service area'], ['tags', 'Tags'],
];
export const infoOf = (r) => ({
  supervisor: r.supervisor.display, institute: r.institute, projectName: r.projectName, account: r.account, fyBudget: r.fyBudget,
  expires: r.expires, billingStart: r.billingStart, colleagues: r.colleagues, comments: r.comments, submitted: r.submitted,
  serviceArea: r.serviceArea, tags: r.tags,
});

// The budget fields a row sets on a NAS request the LIMS has: the status and estimate always, what NAS has billed, and
// the authorized amount when the estimate is authorized. A revised estimate that is not authorized yet is kept beside
// the old authorization (pendingEstimate) until it is.
// NAS shows the estimate to the dollar ($4,250.00 for $4,250.37), so a whole-dollar estimate that is the amount the
// LIMS already has, rounded or cut to the dollar, is the same estimate, and the LIMS keeps its cents.
export const sameEstimate = (estimate, authorized) => authorized != null && estimate != null && Number.isInteger(estimate)
  && (Math.floor(authorized + 1e-9) === estimate || Math.round(authorized) === estimate);
export function budgetFrom(r, nas) {
  // A status the LIMS does not know leaves a waiting estimate as it was; any other status says whether one is waiting.
  const out = { nasStatus: r.status, nasEstimate: r.estimate, billed: r.billed ?? nas?.billed ?? null, authorized: nas?.authorized ?? null,
    pendingEstimate: r.kind === 'UNKNOWN' ? nas?.pendingEstimate ?? null : null };
  if (r.estimate != null && r.estimate > 0 && !sameEstimate(r.estimate, out.authorized)) {
    if (r.kind === 'AUTHORIZED') out.authorized = r.estimate;
    else if (r.kind === 'PENDING') out.pendingEstimate = r.estimate;
  }
  return out;
}

const same = (a, b) => (a ?? '') === (b ?? '') || (typeof a === 'number' && typeof b === 'number' && cents(a) === cents(b));

// Compares the rows read with the LIMS's NAS requests. nasList: state.nas. budgetOf(nas, changes): the LIMS's budget for
// a NAS request with the changes applied (core supplies it; see nasBudget). Returns
//   updates:  NAS requests the LIMS has, with what changes (those with no change are in unchanged, with any warnings)
//   add:      authorized requests the LIMS does not have yet, which the import can add
//   waiting:  requests the LIMS does not have that are not authorized yet (or finished, or with an unknown status)
//   missing:  open NAS requests in the LIMS that are not in the export (finished or cancelled in NAS, most likely)
//   other:    rows of another service area; problems: lines left out or cells that could not be read
export function planNasImport(read, nasList, { today, budgetOf = null } = {}) {
  const byKey = new Map(nasList.map((n) => [nasKey(n.number), n]));
  const plan = { updates: [], unchanged: [], add: [], waiting: [], missing: [], other: read.other || [], problems: [...(read.problems || [])] };
  // Rows of another service area are in the file too: a LIMS NAS request with one of their IDs is not "missing".
  const inFile = new Set((read.other || []).map((r) => r.key));
  plan.other = plan.other.map((r) => ({ ...r, nasId: byKey.get(r.key)?.id ?? null, number: byKey.get(r.key)?.number ?? null }));
  for (const r of read.rows) {
    for (const t of r.notes) plan.problems.push({ line: r.line, id: r.id, text: t });
    inFile.add(r.key);
    const nas = byKey.get(r.key);
    const warnings = rowWarnings(r, today);
    if (!nas) {
      if (r.kind === 'AUTHORIZED' && r.estimate > 0) {
        plan.add.push({ id: r.id, key: r.key, line: r.line, row: r, requester: r.supervisor.last ? r.supervisor : r.requester, authorized: r.estimate, billed: r.billed, status: r.status,
          projectName: r.projectName, project: projectFrom(r.account), warnings });
      } else {
        plan.waiting.push({ id: r.id, key: r.key, line: r.line, row: r, requester: r.supervisor.last ? r.supervisor : r.requester, status: r.status, kind: r.kind, estimate: r.estimate, projectName: r.projectName,
          why: r.kind === 'AUTHORIZED' ? 'NAS gives no estimate for it' : `its NAS status is ${STATUS_KIND_TEXT[r.kind]}` });
      }
      continue;
    }
    const next = budgetFrom(r, nas);
    const info = infoOf(r);
    const changes = [];
    const push = (field, label, from, to, kind = 'budget') => { if (!same(from, to)) changes.push({ field, label, from: from ?? null, to: to ?? null, kind }); };
    push('nasStatus', 'NAS status', nas.nasStatus, next.nasStatus);
    push('authorized', 'Authorized', nas.authorized, next.authorized);
    push('pendingEstimate', 'New estimate waiting for authorization', nas.pendingEstimate ?? null, next.pendingEstimate);
    push('billed', 'Billed in NAS', nas.billed ?? null, next.billed);
    for (const [k, label] of INFO_FIELDS) push(`info.${k}`, label, nas.nasInfo?.[k] ?? (nas.nasInfo ? '' : null), info[k], k === 'expires' || k === 'fyBudget' ? 'budget' : 'info');
    if (nas.inOpenWork === false) warnings.push('Back in NAS open work: it was missing from the last export.');
    if (nas.closed && r.kind !== 'ENDED') warnings.push(`Closed in the LIMS${nas.closedOn ? ` on ${day(nas.closedOn)}` : ''} but open in NAS. Reopen it under New request if more work will be done on it.`);
    if (r.kind === 'PENDING' && next.pendingEstimate != null) warnings.push(`NAS has a new estimate of ${fmt(next.pendingEstimate)} that is not authorized yet; the LIMS keeps the ${fmt(next.authorized)} authorized until it is.`);
    if (r.kind === 'ENDED') warnings.push(`NAS shows it as ${r.status}${nas.closed ? '' : '; close it in the LIMS if no more work will be done'}.`);
    if (r.kind === 'UNKNOWN') warnings.push(`The LIMS does not know the NAS status “${r.status}”, so its authorized amount is left as it was.`);
    if ((r.kind === 'AUTHORIZED' || r.kind === 'PENDING') && !(r.estimate > 0)) warnings.push('NAS gives no estimate for it, so its authorized amount is left as it was.');
    let budget = null;
    if (budgetOf) {
      budget = budgetOf(nas, next);
      if (budget.over) warnings.push(`Its requests' estimates and charges${budget.outside > 0 ? ', with what NAS has billed beyond the LIMS\'s billing files,' : ''} now come to ${fmt(budget.committed)}, ${fmt(-budget.remaining)} more than the ${fmt(next.authorized)} authorized.`);
    }
    const entry = { nasId: nas.id, number: nas.number, id: r.id, line: r.line, requester: nas.requester, status: r.status, kind: r.kind, closed: !!nas.closed, changes, warnings, budget, row: r };
    (changes.length ? plan.updates : plan.unchanged).push(entry);   // unchanged ones may still have warnings to show
  }
  // A file with no MHL rows at all (the wrong export, or a filtered one) says nothing about what is missing.
  for (const n of read.rows.length ? nasList : []) {
    if (n.closed || inFile.has(nasKey(n.number))) continue;
    plan.missing.push({ nasId: n.id, number: n.number, requester: n.requester, authorized: n.authorized, lastSeen: n.syncedOn || null, nasStatus: n.nasStatus || null,
      neverImported: !n.syncedOn, why: n.syncedOn ? 'finished or cancelled in NAS since the last export, most likely' : 'never in a NAS export (added in the LIMS)' });
  }
  plan.updates.sort((a, b) => b.warnings.length - a.warnings.length || a.number.localeCompare(b.number));
  plan.add.sort((a, b) => a.id.localeCompare(b.id));
  plan.waiting.sort((a, b) => a.id.localeCompare(b.id));
  plan.missing.sort((a, b) => Number(a.neverImported) - Number(b.neverImported) || String(a.number).localeCompare(String(b.number)));
  return plan;
}

const fmt = (v) => (v == null ? 'nothing' : `$${Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const day = (iso) => (iso ? `${+iso.slice(8, 10)} ${MONTHS[+iso.slice(5, 7) - 1]} ${iso.slice(0, 4)}` : '');

// Warnings about a row on its own: billed more than its estimate, approval expired or about to.
// NAS shows estimates to the dollar, so billing less than a dollar over is not worth a warning.
export function rowWarnings(r, today) {
  const w = [];
  if (r.billed != null && r.estimate != null && r.estimate > 0 && r.billed >= r.estimate + 1) w.push(`NAS has billed ${fmt(r.billed)}, ${fmt(r2(r.billed - r.estimate))} more than its ${fmt(r.estimate)} estimate.`);
  if (r.expires && today) {
    if (r.expires < today) w.push(`Its NAS approval expired on ${day(r.expires)}.`);
    else if (r.expires <= addDaysIso(today, 30)) w.push(`Its NAS approval expires on ${day(r.expires)}.`);
  }
  return w;
}
const addDaysIso = (iso, d) => { const t = new Date(iso + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + d); return t.toISOString().slice(0, 10); };

// ---------- for New request ----------
// NAS does not say what kind of request, how many MHL numbers or what species; New request starts from a guess made
// from the study or project name, which staff check on step 2. '' when nothing in the name says. The codes are PHL.exe's
// request types (pilot version 16).
export function guessType(text) {
  const t = String(text || '').toLowerCase();
  if (/xenium/.test(t)) return 'XENIUM';
  if (/necrops/.test(t)) return 'NEC-PATH';
  if (/\bihc\b|immunohisto|rnascope|multiplex|\bmif\b|\bif (stain|panel)|immunofluor|\bopal\b|\bish\b|in situ/.test(t)) return 'MCRT-STAIN';
  if (/\bscan(s|ning)?\b|whole[- ]slide|digiti[sz]/.test(t) && !/stain|section|h&e|histolog/.test(t)) return 'IMAGE-WSI';
  if (/patholog(y|ist)? review|path review|second opinion/.test(t)) return 'PATH-ONLY';
  if (/histolog|\bh&e\b|section|paraffin|embed|\bffpe\b/.test(t)) return 'TRM-HSTAIN';
  if (/\bcbc\b|hematology|clinical chem/.test(t)) return 'BLOOD';
  return '';
}
export function guessSpecies(text) {
  const t = String(text || '').toLowerCase();
  if (/\bpdx\b|xenograft/.test(t)) return 'PDX';
  if (/organoid/.test(t)) return 'ORGANOID';
  if (/\bhuman\b|patient|clinical|biopsy/.test(t)) return 'HUMAN';
  if (/\brats?\b/.test(t)) return 'RAT';
  if (/\bmouse\b|\bmice\b|murine|\bgemm\b/.test(t)) return 'MOUSE';
  if (/canine|\bdogs?\b/.test(t)) return 'DOG';
  if (/feline|\bcats?\b/.test(t)) return 'CAT';
  if (/porcine|\bpigs?\b|swine/.test(t)) return 'PIG';
  if (/rhesus/.test(t)) return 'RHESUS';
  if (/zebrafish/.test(t)) return 'ZEBRAFISH';
  if (/rabbit/.test(t)) return 'RABBIT';
  if (/primate|macaque/.test(t)) return 'MACAQUE';
  return '';
}
