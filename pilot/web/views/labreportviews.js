// Reports tab: staff productivity and services by investigator, for a period (pilot version 17). The numbers are
// worked out by the core (core/labreports.mjs); this page picks the period, shows the tables, prints and downloads CSV.
import { $, $$, api, esc, money, fmtDate, act, pageTop, download, options, navigate } from '../ui.js';

const SUBTABS = [['staff', 'Staff productivity'], ['investigators', 'Services by investigator']];

// The period in the page address: ?preset=cy, or ?from=2026-11-01&to=2026-11-30 for a custom one.
function periodQuery(params) {
  const q = new URLSearchParams();
  for (const k of ['preset', 'from', 'to', 'status']) if (params.get(k)) q.set(k, params.get(k));
  return q.toString();
}

export async function renderLabReports(app, sub, params) {
  const tab = SUBTABS.some(([k]) => k === sub) ? sub : 'staff';
  const qs = periodQuery(params);
  app.innerHTML = `
    <div class="row noprint"><h1>Reports</h1></div>
    <nav class="subtabs" aria-label="Reports">
      ${SUBTABS.map(([k, label]) => `<a href="#/reports/${k}${qs ? `?${qs}` : ''}" ${k === tab ? 'aria-current="page"' : ''}>${label}</a>`).join('')}
    </nav>
    <div id="tab"><p class="muted">Working out the report…</p></div>`;
  const box = $('#tab');
  try {
    if (tab === 'investigators') await investigators(box, params);
    else await staff(box, params);
  } catch (e) {
    box.innerHTML = `<p class="note">${esc(e.message)}</p><p><a href="#/reports/${tab}">Show the default period</a></p>`;
  }
  pageTop(app);
}

// The period chooser: presets, or two dates. Changing it re-opens the page with the new period in its address.
function periodForm(rep, tab, extra = '') {
  const custom = rep.period.key === 'custom';
  return `
    <form class="report-period noprint" id="period">
      <div class="field"><label for="preset">Period</label>
        <select id="preset">${options([...rep.presets.map((p) => [p.key, p.label]), ['custom', 'Choose dates']], rep.period.key)}</select></div>
      <div class="field"><label for="from">From</label><input id="from" type="date" value="${esc(rep.period.from)}" ${custom ? '' : 'disabled'}></div>
      <div class="field"><label for="to">To</label><input id="to" type="date" value="${esc(rep.period.to)}" ${custom ? '' : 'disabled'}></div>
      ${extra}
      <div class="field"><span class="lbl">&nbsp;</span><div class="row"><button class="btn" type="submit">Show</button>
        <button class="btn quiet" type="button" id="csv">Download CSV</button><button class="btn quiet" type="button" id="print">Print</button></div></div>
    </form>
    <p class="print-only small">Printed from the MHL LIMS pilot (test data). ${tab === 'staff' ? 'Staff productivity' : 'Services by investigator'}, ${esc(rep.period.label)}: ${fmtDate(rep.period.from)} to ${fmtDate(rep.period.to)}.</p>`;
}

function wirePeriod(box, rep, tab, csvPath, extraQuery = () => ({})) {
  const presetSel = $('#preset', box);
  presetSel.addEventListener('change', () => {
    const custom = presetSel.value === 'custom';
    $('#from', box).disabled = !custom; $('#to', box).disabled = !custom;
    const p = rep.presets.find((x) => x.key === presetSel.value);
    if (p) { $('#from', box).value = p.from; $('#to', box).value = p.to; }
  });
  const query = () => {
    const q = new URLSearchParams();
    if (presetSel.value === 'custom') { q.set('from', $('#from', box).value); q.set('to', $('#to', box).value); } else q.set('preset', presetSel.value);
    for (const [k, v] of Object.entries(extraQuery())) if (v) q.set(k, v);
    return q.toString();
  };
  $('#period', box).addEventListener('submit', (e) => { e.preventDefault(); navigate(`#/reports/${tab}?${query()}`); });
  $('#csv', box).addEventListener('click', (e) => act(e.currentTarget, () => download(`${csvPath}?${query()}`), (f) => `Downloaded ${f.name}`));
  $('#print', box).addEventListener('click', () => window.print());
}

const num = (n) => (n == null ? '' : Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 }));

// ---------- staff productivity ----------
async function staff(box, params) {
  let rep;
  try { rep = await api('GET', `/api/reports/productivity?${periodQuery(params)}`); }
  catch (e) { box.innerHTML = `<div class="note info" style="max-width:720px">${esc(e.message)} <a href="#/settings">Settings</a></div>`; return; }
  const acts = rep.used.map((k) => rep.activities.find((a) => a.key === k));
  const cell = (x, a) => (x?.count ? `${num(x.count)}${a.units && x.units ? `<br><span class="small muted">${num(x.units)} ${esc(x.unitLabel || a.units)}</span>` : ''}` : '<span class="muted">·</span>');
  const moved = ['TRIMM', 'EMBED', 'MICRO', 'STAIN', 'SPATL', 'IMAGE'].reduce((n, k) => n + (rep.totals[k]?.count || 0), 0);
  box.innerHTML = `
    ${periodForm(rep, 'staff')}
    <h2 class="section" style="margin-top:18px">Staff productivity <span class="muted small">${esc(rep.period.label)}: ${fmtDate(rep.period.from)} to ${fmtDate(rep.period.to)}</span></h2>
    <div class="kpis">
      <div><b>${rep.people.length}</b>staff recorded work</div>
      <div><b>${num(moved)}</b>times an MHL number was moved on from a work area</div>
      <div><b>${num(rep.totals.necropsy?.count || 0)}</b>necropsies</div>
      <div><b>${num(rep.totals.pathology?.count || 0)}</b>pathology reports signed out</div>
      <div><b>${money(rep.value)}</b>work charged</div>
    </div>
    ${rep.people.length ? `
    <div class="scroll-x"><table class="t rep-matrix">
      <thead><tr><th>Staff</th>${acts.map((a) => `<th class="n" title="${esc(a.what)}">${esc(a.short)}</th>`).join('')}<th class="n" title="Charges made by the person's own work: necropsies approved, reports signed out, results released, samples moved on">Work charged</th></tr></thead>
      <tbody>${rep.people.map((p) => `<tr><td class="code"><a href="#person-${esc(p.who)}" data-person="${esc(p.who)}">${esc(p.who)}</a></td>${acts.map((a) => `<td class="n">${cell(p.activities[a.key], a)}</td>`).join('')}<td class="n">${p.value ? money(p.value) : '<span class="muted">·</span>'}</td></tr>`).join('')}
        <tr class="total"><td>All staff</td>${acts.map((a) => `<td class="n">${cell({ ...rep.totals[a.key], unitLabel: rep.people.map((p) => p.activities[a.key]?.unitLabel).find(Boolean) }, a)}</td>`).join('')}<td class="n">${money(rep.value)}</td></tr>
      </tbody></table></div>

    <h2 class="section">Each person, week by week</h2>
    <p class="small muted">Counts for the weeks (Monday to Sunday) with any work in the period.</p>
    ${rep.people.map((p) => {
      const keys = acts.filter((a) => p.activities[a.key]?.count);
      return `<details class="person" id="person-${esc(p.who)}"><summary><span class="code">${esc(p.who)}</span> <span class="muted small">${keys.map((a) => `${esc(a.short)} ${num(p.activities[a.key].count)}`).join(' · ')}${p.value ? ` · ${money(p.value)} charged` : ''}</span></summary>
        <table class="t"><thead><tr><th>Week of</th>${keys.map((a) => `<th class="n">${esc(a.short)}</th>`).join('')}</tr></thead>
        <tbody>${p.weeks.map((w) => `<tr><td>${fmtDate(w.week)}</td>${keys.map((a) => `<td class="n">${w.counts[a.key] ? num(w.counts[a.key]) : '<span class="muted">·</span>'}</td>`).join('')}</tr>`).join('')}</tbody></table></details>`;
    }).join('')}

    <h2 class="section">What is counted</h2>
    <dl class="dl small">${acts.map((a) => `<dt>${esc(a.short)}</dt><dd>${esc(a.what)}${a.units ? `; ${esc(a.units)} from the charges made as the samples moved on` : ''}.</dd>`).join('')}
      <dt>Work charged</dt><dd>charges made by the person's own work (a necropsy approved, a report signed out, a result released, samples moved on), by charge date, void charges left out.</dd></dl>
    <p class="small muted">Work is credited to the initials of whoever recorded it in the LIMS. In the pilot that is the initials set at the top of the page; once staff sign in with their PIV cards, it is the person signed in. A sample moved on twice from the same area (a recut) counts twice, its blocks or slides once. Moves made by a pathology sign-out or a slide image import are not counted as anyone's work in the areas they skipped.</p>`
    : '<p class="empty">No work was recorded in this period. Choose a longer period.</p>'}`;
  wirePeriod(box, rep, 'staff', '/api/reports/productivity.csv');
  $$('[data-person]', box).forEach((a) => a.addEventListener('click', (e) => {
    e.preventDefault();
    const d = $(`#person-${CSS.escape(a.dataset.person)}`, box);
    if (d) { d.open = true; d.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
  }));
}

// ---------- services by investigator ----------
async function investigators(box, params) {
  const rep = await api('GET', `/api/reports/investigators?${periodQuery(params)}`);
  const secs = rep.sections;
  const t = rep.totals;
  const statusField = `<div class="field"><label for="status">Charges</label><select id="status">${options(rep.statuses, rep.status)}</select></div>`;
  box.innerHTML = `
    ${periodForm(rep, 'investigators', statusField)}
    <h2 class="section" style="margin-top:18px">Services by investigator <span class="muted small">${esc(rep.period.label)}: ${fmtDate(rep.period.from)} to ${fmtDate(rep.period.to)}; ${esc(rep.statuses.find(([k]) => k === rep.status)[1].toLowerCase())}</span></h2>
    <div class="kpis">
      <div><b>${rep.investigators.length}</b>investigators</div>
      <div><b>${num(t.requests)}</b>requests (${num(t.received)} received in the period)</div>
      <div><b>${num(t.mhl)}</b>MHL numbers on them</div>
      <div><b>${money(t.total)}</b>charged</div>
      <div><b>${money(t.released)}</b>billed</div>
      <div><b>${money(t.unbilled)}</b>not billed yet</div>
    </div>
    ${rep.investigators.length ? `
    <div class="row noprint" style="margin:6px 0"><button class="btn small quiet" type="button" id="expand">Show every investigator's services</button><button class="btn small quiet" type="button" id="collapse">Hide them</button></div>
    <div class="scroll-x"><table class="t rep-inv">
      <thead><tr><th>Investigator</th><th class="n">Requests</th><th class="n">MHL numbers</th>${secs.map((s) => `<th class="n">${esc(rep.sectionNames[s] || s)}</th>`).join('')}<th class="n">Total</th><th class="n">Billed</th><th class="n">Not billed</th></tr></thead>
      <tbody>${rep.investigators.map((g, i) => `
        <tr class="click" data-row="${i}"><td><button class="link" type="button" aria-expanded="false" data-toggle="${i}">${esc(g.name)}</button>${g.inst ? `<br><span class="small muted">${esc(g.inst)}</span>` : ''}</td>
          <td class="n">${g.requests.length}</td><td class="n">${num(g.mhl)}</td>
          ${secs.map((s) => `<td class="n">${g.sections[s] ? money(g.sections[s]) : '<span class="muted">·</span>'}</td>`).join('')}
          <td class="n"><strong>${money(g.total)}</strong></td><td class="n">${g.released ? money(g.released) : '<span class="muted">·</span>'}</td><td class="n">${g.unbilled ? money(g.unbilled) : '<span class="muted">·</span>'}</td></tr>
        <tr class="inv-detail" data-detail="${i}" hidden><td colspan="${secs.length + 6}">${detail(g, rep)}</td></tr>`).join('')}
        <tr class="total"><td>All investigators</td><td class="n">${num(t.requests)}</td><td class="n">${num(t.mhl)}</td>${secs.map((s) => `<td class="n">${money(t.sections[s] || 0)}</td>`).join('')}<td class="n">${money(t.total)}</td><td class="n">${money(t.released)}</td><td class="n">${money(t.unbilled)}</td></tr>
      </tbody></table></div>
    <p class="small muted">Charges dated in the period, by the investigator on each request (the NAS requester). Adjustments to billed charges count on their own date. A request received in the period is listed even before it has charges.</p>`
    : '<p class="empty">No requests or charges in this period. Choose a longer period.</p>'}`;
  wirePeriod(box, rep, 'investigators', '/api/reports/investigators.csv', () => ({ status: $('#status', box).value }));
  const show = (i, on) => {
    const row = $(`[data-detail="${i}"]`, box); if (!row) return;
    row.hidden = !on;
    $(`[data-toggle="${i}"]`, box)?.setAttribute('aria-expanded', String(on));
  };
  $$('[data-toggle]', box).forEach((b) => b.addEventListener('click', (e) => { e.stopPropagation(); show(b.dataset.toggle, $(`[data-detail="${b.dataset.toggle}"]`, box).hidden); }));
  $$('tr[data-row]', box).forEach((tr) => tr.addEventListener('click', (e) => { if (e.target.closest('a')) return; show(tr.dataset.row, $(`[data-detail="${tr.dataset.row}"]`, box).hidden); }));
  $('#expand', box)?.addEventListener('click', () => rep.investigators.forEach((_, i) => show(i, true)));
  $('#collapse', box)?.addEventListener('click', () => rep.investigators.forEach((_, i) => show(i, false)));
}

function detail(g, rep) {
  let last = '';
  const rows = g.services.map((s) => {
    const head = s.section !== last ? `<tr class="sec"><td colspan="5">${esc(rep.sectionNames[s.section] || s.section)}</td></tr>` : '';
    last = s.section;
    return `${head}<tr><td class="code">${esc(s.code)}</td><td>${esc(s.description)}</td><td class="n">${num(s.units)}</td><td class="small muted">${esc(s.unit)}</td><td class="n">${money(s.amount)}</td></tr>`;
  }).join('');
  return `<div class="split even inv-split">
    <div>${g.services.length ? `<table class="t"><thead><tr><th>Code</th><th>Service</th><th class="n">Units</th><th></th><th class="n">Amount</th></tr></thead><tbody>${rows}
      <tr class="total"><td colspan="4">Total</td><td class="n">${money(g.total)}</td></tr></tbody></table>` : '<p class="empty">No charges in this period yet.</p>'}</div>
    <div><table class="t"><thead><tr><th>Request</th><th>Type</th><th>NAS#</th><th class="n">MHL#s</th><th class="n">Charged</th></tr></thead><tbody>
      ${g.requests.map((r) => `<tr><td><a class="idtxt" href="#/request/${r.id}/charges">${esc(r.number)}</a><br><span class="small muted">${esc(r.status)}, received ${fmtDate(r.received)}</span></td><td class="small">${esc(r.type)}</td><td class="small">${esc(r.nasNumber)}</td><td class="n">${r.mhl}</td><td class="n">${r.amount ? money(r.amount) : '<span class="muted">·</span>'}</td></tr>`).join('')}
    </tbody></table></div></div>`;
}
