// NAS budgets (Billing > NAS budgets): every NAS request the LIMS knows, with what its authorization has left, and the
// import of NAS's open-work spreadsheet that brings their status, estimate and billed amount up to date. The file is
// read in the browser (sheets.mjs), checked by the core (POST /api/nas/import/check) and shown; nothing changes until
// "Update NAS budgets" sends the same sheets again (POST /api/nas/import).
import { $, $$, api, esc, money, fmtDate, fmtDateTime, act, pageTop, statusBadge } from '../ui.js';
import { readSheets } from '../lib/sheets.mjs';
import { statusKind } from '../lib/nasimport.mjs';

let filter = 'all';
let search = '';
let showClosed = false;
let pending = null;   // { fileName, sheets, check } between reading a file and applying it

const KIND_BADGE = { AUTHORIZED: 'complete', PENDING: 'warn', ENDED: 'muted', UNKNOWN: 'warn' };
export const nasStatusBadge = (s) => (s ? `<span class="badge ${KIND_BADGE[statusKind(s)]}">${esc(s)}</span>` : '<span class="badge muted">Not from NAS yet</span>');
const who = (p) => (p ? `${esc(p.last)}${p.first ? `, ${esc(p.first)}` : ''}` : '');
const addDaysIso = (iso, d) => { const t = new Date(iso + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + d); return t.toISOString().slice(0, 10); };

// What needs a look on a NAS request: over its authorization, a new estimate not yet authorized, an approval that has
// expired or soon will, missing from the last export, or NAS's billing well behind or ahead of the LIMS's.
export function nasFlags(n, today) {
  const u = n.usage; const f = [];
  if (u.over) f.push({ key: 'over', level: 'warn', text: `${money(-u.remaining)} over${u.outside > 0 ? ' (with what NAS billed outside the LIMS)' : ''}` });
  if (n.pendingEstimate != null) f.push({ key: 'pending', level: 'warn', text: `New estimate ${money(n.pendingEstimate)} not authorized yet` });
  // The status is in its own column; it still counts as needing a look.
  if (n.nasStatus && statusKind(n.nasStatus) !== 'AUTHORIZED') f.push({ key: 'status', level: 'warn', text: n.nasStatus, quiet: true });
  const exp = n.nasInfo?.expires;
  if (exp && exp < today) f.push({ key: 'expired', level: 'warn', text: `Approval expired ${fmtDate(exp)}` });
  else if (exp && exp <= addDaysIso(today, 30)) f.push({ key: 'expired', level: 'info', text: `Approval expires ${fmtDate(exp)}` });
  if (n.inOpenWork === false && !n.closed) {
    // Closed by hand (open question 97): those missing for more than 30 days are pointed out for closing.
    const days = n.missingSince ? Math.round((Date.parse(`${today}T12:00:00Z`) - Date.parse(`${n.missingSince}T12:00:00Z`)) / 86400000) : null;
    f.push(days != null && days > 30 ? { key: 'gone', level: 'warn', text: `Missing from NAS exports for ${days} days since ${fmtDate(n.missingSince)}: close it if the work is done` }
      : { key: 'gone', level: 'warn', text: `Not in the last NAS export${n.missingSince ? ` (since ${fmtDate(n.missingSince)})` : ''}` });
  }
  if (n.billed != null && u.released > n.billed + 1) f.push({ key: 'lag', level: 'info', text: `NAS has billed ${money(u.released - n.billed)} less than the LIMS released` });
  return f;
}

export async function renderNasBudgets(box, meta, reload) {
  const { nas, closed, lastImport, yearEnd } = await api('GET', `/api/nas${showClosed ? '?all=1' : ''}`);
  const today = meta.today;
  const rows = nas.map((n) => ({ n, flags: nasFlags(n, today) }));
  const open = rows.filter((x) => !x.n.closed);   // the filters other than "All" show open NAS requests only
  const counts = {
    all: open.length,
    attention: open.filter((x) => x.flags.some((f) => f.level === 'warn')).length,
    over: open.filter((x) => x.flags.some((f) => f.key === 'over')).length,
    expired: open.filter((x) => x.flags.some((f) => f.key === 'expired')).length,
    gone: open.filter((x) => x.flags.some((f) => f.key === 'gone')).length,
    never: open.filter((x) => !x.n.syncedOn).length,
  };
  const FILTERS = [['all', 'All open'], ['attention', 'Needs a look'], ['over', 'Over'], ['expired', 'Approval expiring or expired'], ['gone', 'Not in last export'], ['never', 'Not from NAS yet']];
  box.innerHTML = `
    <div class="row"><h2 style="margin:0">NAS budgets</h2><span class="spacer"></span>
      <label class="btn" for="nasfile" style="cursor:pointer">Import NAS open work</label><input type="file" id="nasfile" accept=".xlsx,.xls,.csv,.txt" hidden></div>
    <p class="muted" style="max-width:980px">Each NAS request's authorization, what the LIMS's requests have estimated and been charged, what NAS has billed, and what is left.
      To bring them up to date, export your open work from NAS (Account › Work, <em>Open</em> tab, export to Excel) and choose the file with <strong>Import NAS open work</strong>.
      The LIMS reads each request's status, estimate and Total Billed Amount, shows what would change, and changes nothing until you press <strong>Update NAS budgets</strong>.</p>
    ${lastImport ? `<p class="small">Last import ${fmtDateTime(lastImport.at)} by ${esc(lastImport.by)}, from ${esc(lastImport.fileName)}: ${lastImport.rows} NAS requests read, ${lastImport.updated} updated, ${lastImport.added} added${lastImport.closed ? `, ${lastImport.closed} closed` : ''}.</p>`
      : '<p class="small muted">No NAS export has been imported yet.</p>'}
    ${yearEnd?.due ? `<p class="note info">NAS requests close at the end of each contract year (a new one starts on 31 August). ${yearEnd.due} open NAS request${yearEnd.due === 1 ? ' was' : 's were'} made in the LIMS in an earlier contract year and never came from NAS (${yearEnd.numbers.map(esc).join(', ')}${yearEnd.due > yearEnd.numbers.length ? ' …' : ''}).
      <button class="btn small" type="button" id="yearend">Close ${yearEnd.due === 1 ? 'it' : 'them'}</button></p>` : ''}
    <div id="nasplan"></div>
    <div class="toolbar">
      <input class="inp" id="nasfind" type="search" placeholder="Find NAS#, requester or project" value="${esc(search)}" style="max-width:280px" aria-label="Find a NAS request">
      <div class="filters" role="group" aria-label="Show">${FILTERS.map(([k, l]) => `<button type="button" data-f="${k}" aria-pressed="${filter === k}">${l} (${counts[k]})</button>`).join('')}</div>
      <span class="spacer"></span>
      ${closed ? `<label class="small"><input type="checkbox" id="nasclosed" ${showClosed ? 'checked' : ''}> Show ${closed} closed</label>` : ''}
    </div>
    <div id="naslist"></div>`;

  $('#yearend', box)?.addEventListener('click', (e) => act(e.currentTarget, async () => { const r = await api('POST', '/api/nas/close-year-end', {}); await reload(); return r; },
    (r) => `${r.closed} NAS request${r.closed === 1 ? '' : 's'} closed`));
  const list = $('#naslist', box);
  const draw = () => {
    const q = search.trim().toLowerCase();
    const shown = rows.filter(({ n, flags }) => {
      if (n.closed && !showClosed) return false;
      if (filter === 'attention' && !flags.some((f) => f.level === 'warn')) return false;
      if (['over', 'expired', 'gone'].includes(filter) && !flags.some((f) => f.key === filter)) return false;
      if (filter === 'never' && n.syncedOn) return false;
      if (filter !== 'all' && n.closed) return false;
      if (!q) return true;
      return [n.number, n.requester.last, n.requester.first, n.project, n.description, n.nasInfo?.supervisor, n.nasInfo?.projectName, n.nasInfo?.account]
        .some((v) => String(v || '').toLowerCase().includes(q));
    });
    shown.sort((a, b) => Number(a.n.closed) - Number(b.n.closed) || b.flags.filter((f) => f.level === 'warn').length - a.flags.filter((f) => f.level === 'warn').length || String(b.n.number).localeCompare(String(a.n.number)));
    list.innerHTML = shown.length ? `
      <div class="scroll-x"><table class="t">
        <thead><tr><th>NAS#</th><th>Investigator and project</th><th>NAS status</th><th class="n">Authorized</th><th class="n">In the LIMS</th><th class="n">Billed in NAS</th><th class="n">Left</th><th style="min-width:180px">Needs a look</th></tr></thead>
        <tbody>${shown.slice(0, 400).map(({ n, flags }) => `
          <tr${n.closed ? ' class="muted"' : ''}>
            <td><a class="idtxt" href="#/billing/nas/${n.id}">${esc(n.number)}</a>${n.closed ? '<br><span class="small muted">closed</span>' : ''}</td>
            <td><strong>${who(n.requester)}</strong>${n.contact && `${n.contact.last}|${n.contact.first}`.toLowerCase() !== `${n.requester.last}|${n.requester.first}`.toLowerCase() ? ` <span class="small muted">(submitted by ${who(n.contact)})</span>` : ''}
              <div class="small">${esc(n.nasInfo?.projectName || n.description || '')}</div>
              ${n.usage.requests.length ? `<div class="small">${n.usage.requests.map((r) => `<a class="idtxt" href="#/request/${r.id}">${esc(r.number)}</a>`).join(', ')}</div>` : ''}</td>
            <td>${nasStatusBadge(n.nasStatus)}</td>
            <td class="n">${money(n.authorized)}${n.pendingEstimate != null ? `<div class="small warn-text">new ${money(n.pendingEstimate)}</div>` : ''}</td>
            <td class="n">${n.usage.requests.length ? `${money(n.usage.estimated)} <span class="small muted">estimated</span><div>${money(n.usage.charged)} <span class="small muted">charged</span></div>${n.usage.released ? `<div class="small muted">${money(n.usage.released)} released</div>` : ''}` : '<span class="muted">no requests</span>'}</td>
            <td class="n">${n.billed == null ? '<span class="muted">not imported</span>' : money(n.billed)}</td>
            <td class="n"><strong${n.usage.over ? ' class="warn-text"' : ''}>${money(n.usage.remaining)}</strong></td>
            <td class="small">${flags.filter((f) => !f.quiet).map((f) => `<div style="margin-bottom:3px"><span class="badge ${f.level === 'warn' ? 'warn' : 'info'}" style="white-space:normal">${esc(f.text)}</span></div>`).join('')}</td>
          </tr>`).join('')}</tbody></table></div>
      ${shown.length > 400 ? `<p class="small muted">The first 400 of ${shown.length} are shown; narrow them with the search box.</p>` : ''}
      <p class="small muted">Left = authorized less what the LIMS's requests have taken (each request's estimate, or its charges if more) and less what NAS has billed beyond the LIMS's billing files (work billed before the LIMS). NAS catches up with a billing file some time after it is released; until then the LIMS counts the file itself, so while NAS is behind <em>and</em> holds older billing, Left can be too high by the part of the file NAS has not billed yet.</p>`
      : '<p class="empty">No NAS requests here.</p>';
  };
  draw();
  $('#nasfind', box).addEventListener('input', (e) => { search = e.target.value; draw(); });
  $$('[data-f]', box).forEach((b) => b.addEventListener('click', () => { filter = b.dataset.f; $$('[data-f]', box).forEach((x) => x.setAttribute('aria-pressed', String(x === b))); draw(); }));
  $('#nasclosed', box)?.addEventListener('change', (e) => { showClosed = e.target.checked; reload(); });
  $('#nasfile', box).addEventListener('change', async (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    try {
      const { sheets } = await readSheets(new Uint8Array(await f.arrayBuffer()), f.name);
      const check = await api('POST', '/api/nas/import/check', { fileName: f.name, sheets });
      pending = { fileName: f.name, sheets, check };
      showPlan(box, reload);
    } catch (err) { pending = null; $('#nasplan', box).innerHTML = `<p class="note">${esc(f.name)}: ${esc(err.message)}</p>`; }
  });
  if (pending) showPlan(box, reload);
}

// The changes the file would make, for the person to check before anything changes.
function showPlan(box, reload) {
  const { fileName, sheets, check } = pending;
  const { plan, file } = check;
  const out = $('#nasplan', box);
  const change = (c) => {
    const v = (x) => (x == null || x === '' ? '<span class="muted">none</span>' : typeof x === 'number' ? money(x) : /^\d{4}-\d{2}-\d{2}$/.test(x) ? fmtDate(x) : esc(x));
    return `${esc(c.label)}: ${v(c.from)} → <strong>${v(c.to)}</strong>`;
  };
  const warn = (ws) => ws.map((w) => `<div class="small warn-text">${esc(w)}</div>`).join('');
  const ended = [...plan.updates, ...plan.unchanged].filter((u) => u.kind === 'ENDED' && !u.closed);
  const toCheck = plan.unchanged.filter((u) => u.warnings.length && !(u.kind === 'ENDED' && !u.closed));
  const sec = (title, n, body, open = true) => (n ? `<details class="section" ${open ? 'open' : ''}><summary><strong>${title} (${n})</strong></summary>${body}</details>` : '');
  out.innerHTML = `
    <section class="panel section">
      <div class="row"><h3 style="margin:0">${esc(fileName)}</h3><span class="small muted">${file.rows} NAS requests on sheet “${esc(file.sheetName)}”, headings on row ${file.headerRow}</span><span class="spacer"></span>
        <button class="btn small quiet" type="button" id="plancancel">Cancel</button></div>
      <p class="small">${[
        [plan.updates.length, 'to update'], [plan.unchanged.length, `already up to date${toCheck.length ? ` (${toCheck.length} with something to check)` : ''}`], [plan.add.length, 'to add'], [plan.waiting.length, 'not authorized yet'],
        [plan.missing.length, 'open in the LIMS but not in the file'], [plan.other.length, 'for another service area'], [plan.problems.length, 'problems'],
      ].filter(([k]) => k).map(([k, l]) => `<strong>${k}</strong> ${l}`).join(' · ') || 'Nothing to do.'}</p>
      ${sec('NAS requests the LIMS has, with changes', plan.updates.length, `
        <table class="t"><thead><tr><th>NAS#</th><th>Requester</th><th>What changes</th><th class="n">Left after</th></tr></thead><tbody>
          ${plan.updates.map((u) => `<tr><td><a class="idtxt" href="#/billing/nas/${u.nasId}">${esc(u.number)}</a>${u.closed ? '<br><span class="small muted">closed</span>' : ''}</td><td>${who(u.requester)}</td>
            <td>${u.changes.filter((c) => c.kind === 'budget').map((c) => `<div>${change(c)}</div>`).join('')}
              ${u.changes.some((c) => c.kind === 'info') ? `<div class="small muted">Also from NAS: ${u.changes.filter((c) => c.kind === 'info').map((c) => esc(c.label[0].toLowerCase() + c.label.slice(1))).join(', ')}</div>` : ''}${warn(u.warnings)}</td>
            <td class="n">${u.budget ? `<span${u.budget.over ? ' class="warn-text"' : ''}>${money(u.budget.remaining)}</span>` : ''}</td></tr>`).join('')}
        </tbody></table>`)}
      ${sec('Already up to date, with something to check', toCheck.length, `
        <table class="t"><thead><tr><th>NAS#</th><th>Requester</th><th>To check</th><th class="n">Left</th></tr></thead><tbody>
          ${toCheck.map((u) => `<tr><td><a class="idtxt" href="#/billing/nas/${u.nasId}">${esc(u.number)}</a></td><td>${who(u.requester)}</td><td>${warn(u.warnings)}</td>
            <td class="n">${u.budget ? `<span${u.budget.over ? ' class="warn-text"' : ''}>${money(u.budget.remaining)}</span>` : ''}</td></tr>`).join('')}
        </tbody></table>`, false)}
      ${sec('Authorized in NAS, not in the LIMS yet: tick those to add', plan.add.length, `
        <p class="small muted">Added as NAS requests you can start requests from under New request. NAS does not say what kind of request, how many MHL numbers or what species: New request asks.
          <button class="btn small quiet" type="button" id="addall">Tick all</button> <button class="btn small quiet" type="button" id="addnone">Tick none</button></p>
        <table class="t"><thead><tr><th></th><th>NAS#</th><th>Requester</th><th>Study or project</th><th>NAS status</th><th class="n">Authorized</th><th class="n">Billed in NAS</th></tr></thead><tbody>
          ${plan.add.map((a) => `<tr><td><input type="checkbox" class="addpick" value="${esc(a.key)}" checked aria-label="Add ${esc(a.id)}"></td><td class="idtxt">${esc(a.id)}</td>
            <td>${who(a.requester)}<div class="small muted">${esc(a.row.institute || '')}</div></td><td class="small">${esc(a.projectName)}${a.project ? `<div class="muted">project ${esc(a.project)}</div>` : ''}${warn(a.warnings)}</td>
            <td>${nasStatusBadge(a.status)}</td><td class="n">${money(a.authorized)}</td><td class="n">${money(a.billed)}</td></tr>`).join('')}
        </tbody></table>`)}
      ${sec('Finished or cancelled in NAS: tick those to close', ended.length, `
        <p class="small muted">Closing one stops new requests from being started from it; its requests carry on, and it can be reopened.</p>
        <table class="t"><thead><tr><th></th><th>NAS#</th><th>Requester</th><th>NAS status</th><th class="n">Left</th></tr></thead><tbody>
          ${ended.map((u) => `<tr><td><input type="checkbox" class="closepick" value="${u.nasId}" checked aria-label="Close ${esc(u.number)}"></td><td><a class="idtxt" href="#/billing/nas/${u.nasId}">${esc(u.number)}</a></td>
            <td>${who(u.requester)}</td><td>${nasStatusBadge(u.status)}</td><td class="n">${u.budget ? money(u.budget.remaining) : ''}</td></tr>`).join('')}
        </tbody></table>`)}
      ${sec('Not added: not authorized yet in NAS, finished, or with no estimate (a later import adds them once they are authorized)', plan.waiting.length, `
        <table class="t"><thead><tr><th>NAS#</th><th>Requester</th><th>Study or project</th><th>NAS status</th><th class="n">Estimate</th></tr></thead><tbody>
          ${plan.waiting.map((w) => `<tr><td class="idtxt">${esc(w.id)}</td><td>${who(w.requester)}</td><td class="small">${esc(w.projectName)}</td><td>${nasStatusBadge(w.status)}<div class="small muted">${esc(w.why)}</div></td><td class="n">${money(w.estimate)}</td></tr>`).join('')}
        </tbody></table>`, false)}
      ${sec('Open in the LIMS but not in this file: tick those to close', plan.missing.length, `
        <p class="small muted">NAS's open work leaves out requests that are finished or cancelled. Close one here if no more requests will be made from it (its requests carry on; it can be reopened). Nothing is closed unless you tick it.</p>
        <table class="t"><thead><tr><th></th><th>NAS#</th><th>Requester</th><th class="n">Authorized</th><th>Why it may be missing</th></tr></thead><tbody>
          ${plan.missing.map((m) => `<tr><td><input type="checkbox" class="closepick" value="${m.nasId}" aria-label="Close ${esc(m.number)}"></td><td><a class="idtxt" href="#/billing/nas/${m.nasId}">${esc(m.number)}</a></td>
            <td>${who(m.requester)}</td><td class="n">${money(m.authorized)}</td><td class="small">${esc(m.why)}${m.lastSeen ? ` (last in an export ${fmtDate(m.lastSeen)})` : ''}</td></tr>`).join('')}
        </tbody></table>`, plan.missing.some((m) => !m.neverImported))}
      ${sec('For another service area (left out)', plan.other.length, `<p class="small">${plan.other.map((r) => `${esc(r.id)} (${esc(r.serviceArea)})${r.nasId ? ` <span class="warn-text">in the LIMS as <a href="#/billing/nas/${r.nasId}">${esc(r.number)}</a>, not updated</span>` : ''}`).join(', ')}</p>`, plan.other.some((r) => r.nasId))}
      ${sec('Problems', plan.problems.length, `<ul class="small">${plan.problems.slice(0, 100).map((p) => `<li>${p.line ? `Line ${p.line}${p.id ? ` (${esc(p.id)})` : ''}: ` : ''}${esc(p.text)}</li>`).join('')}</ul>${plan.problems.length > 100 ? `<p class="small muted">and ${plan.problems.length - 100} more.</p>` : ''}`, plan.problems.length <= 10)}
      <div class="actions"><button class="btn" type="button" id="planapply">Update NAS budgets</button></div>
    </section>`;
  $('#plancancel', out).addEventListener('click', () => { pending = null; out.innerHTML = ''; });
  $('#addall', out)?.addEventListener('click', () => $$('.addpick', out).forEach((c) => { c.checked = true; }));
  $('#addnone', out)?.addEventListener('click', () => $$('.addpick', out).forEach((c) => { c.checked = false; }));
  $('#planapply', out).addEventListener('click', (e) => {
    const add = $$('.addpick:checked', out).map((c) => c.value);
    const close = $$('.closepick:checked', out).map((c) => Number(c.value));
    if (close.length && !window.confirm(`Close ${close.length} NAS request${close.length === 1 ? '' : 's'} in the LIMS? No more requests can be started from ${close.length === 1 ? 'it' : 'them'} until reopened.`)) return;
    act(e.currentTarget, async () => {
      const res = await api('POST', '/api/nas/import', { fileName, sheets, add, close });
      pending = null;
      await reload();
      return res;
    }, (res) => `NAS budgets updated: ${res.import.updated} changed, ${res.import.added} added${res.import.closed ? `, ${res.import.closed} closed` : ''}`);
  });
}

// One NAS request: its budget, what NAS says about it, the requests it funds, and its history.
export async function renderNasPage(app, id) {
  const [{ nas: n, history, estimate }, meta] = await Promise.all([api('GET', `/api/nas/${id}`), api('GET', '/api/meta')]);
  const u = n.usage; const info = n.nasInfo || {};
  const flags = nasFlags(n, meta.today);
  const pct = (v) => (n.authorized > 0 ? Math.max(0, Math.min(100, (v / n.authorized) * 100)) : 0);
  const over = u.over;
  const dd = (label, v) => (v == null || v === '' ? '' : `<dt>${label}</dt><dd>${v}</dd>`);
  app.innerHTML = `
    <p class="crumb"><a href="#/billing/nas">NAS budgets</a></p>
    <div class="row"><h1 style="margin:0">NAS# ${esc(n.number)}</h1>${nasStatusBadge(n.nasStatus)}${n.closed ? '<span class="badge muted">Closed in the LIMS</span>' : ''}<span class="spacer"></span>
      ${n.closed ? '<button class="btn quiet" type="button" id="reopen">Reopen</button>' : `<a class="btn" href="#/new?nas=${n.id}">Start a request from it</a><button class="btn quiet" type="button" id="close">Close</button>`}</div>
    ${flags.filter((f) => !f.quiet).length ? `<p>${flags.filter((f) => !f.quiet).map((f) => `<span class="badge ${f.level === 'warn' ? 'warn' : 'info'}">${esc(f.text)}</span>`).join(' ')}</p>` : ''}
    <div class="split even section">
      <section class="panel">
        <h2>Budget</h2>
        <div class="meter">
          <div class="meter-bar ${over ? 'over' : ''}" role="img" aria-label="${money(u.committed)} taken of ${money(n.authorized)} authorized">
            <div class="meter-fill" style="width:${pct(u.spent)}%"></div>
            <div class="meter-est" style="left:calc(${pct(u.committed)}% - 1px)" title="Taken by estimates and charges ${money(u.committed)}"></div>
          </div>
          <div class="meter-key">
            <div><b>${money(u.spent)}</b>spent</div>
            <div><b>${money(u.committed)}</b>taken by estimates and charges${u.outside > 0 ? ', and billing in NAS outside the LIMS' : ''}</div>
            <div><b${over ? ' style="color:var(--amber)"' : ''}>${money(over ? -u.remaining : Math.max(0, u.remaining))}</b>${over ? 'over' : 'left of'} ${money(n.authorized)}</div>
          </div>
        </div>
        <dl class="dl section">
          <dt>Authorized</dt><dd>${money(n.authorized)}${n.syncedOn ? '<span class="src">from NAS</span>' : ''}</dd>
          ${n.pendingEstimate != null ? `<dt>New estimate</dt><dd>${money(n.pendingEstimate)} <span class="small warn-text">not authorized yet</span></dd>` : ''}
          <dt>Estimated in the LIMS</dt><dd>${money(u.estimated)} <span class="small muted">${u.requests.length} request${u.requests.length === 1 ? '' : 's'}</span></dd>
          <dt>Charged in the LIMS</dt><dd>${money(u.charged)} <span class="small muted">${money(u.released)} released in billing files</span></dd>
          <dt>Billed in NAS</dt><dd>${n.billed == null ? '<span class="muted">not imported yet</span>' : `${money(n.billed)} <span class="small muted">as of the import of ${fmtDate(n.billedOn || n.syncedOn)}</span>`}</dd>
          ${u.outside > 0 ? `<dt>Outside the LIMS</dt><dd>${money(u.outside)} <span class="small muted">billed in NAS beyond the LIMS's billing files (work billed before the LIMS)</span></dd>` : ''}
        </dl>
      </section>
      <section class="panel">
        <h2>From NAS</h2>
        <dl class="dl">
          <dt>Investigator</dt><dd>${who(n.requester)}${n.requester.inst ? `<div class="small muted">${esc(n.requester.inst)}</div>` : ''}<div class="small muted">${n.source === 'NAS' ? 'NAS\'s Supervisor (the PI)' : ''}</div></dd>
          ${n.contact ? `<dt>Contact</dt><dd>${who(n.contact)} <span class="small muted">submitted it in NAS</span></dd>` : ''}
          ${dd('Supervisor in NAS', esc(info.supervisor))}
          ${dd('Study or project', esc(info.projectName || n.description))}
          <dt>Project number</dt><dd>${esc(n.project || 'None')}${info.account && info.account !== n.project ? `<div class="small muted">Financial account in NAS: ${esc(info.account)}</div>` : ''}</dd>
          ${dd('Annual FY budget', info.fyBudget != null ? money(info.fyBudget) : '')}
          ${dd('Approval expires', info.expires ? fmtDate(info.expires) : '')}
          ${dd('Billing start', info.billingStart ? fmtDate(info.billingStart) : '')}
          ${dd('Authorized users', esc(info.colleagues))}
          ${dd('Comments', esc(info.comments))}
          ${dd('Submitted', fmtDate(info.submitted || n.submitted))}
          ${dd('Tags', esc(info.tags))}
          ${dd('Estimate', estimate ? `<a href="#/estimates/${estimate.id}">${esc(estimate.label)}</a>` : '')}
          <dt>Last import</dt><dd>${n.syncedOn ? `${fmtDate(n.syncedOn)}${n.inOpenWork === false ? ' <span class="small warn-text">not in the last export</span>' : ''}` : '<span class="muted">never; added in the LIMS</span>'}</dd>
        </dl>
      </section>
    </div>
    <h2 class="section">Requests made from it</h2>
    ${u.requests.length ? `<table class="t"><thead><tr><th>Request</th><th>Type</th><th>Status</th><th class="n">Estimate</th><th class="n">Charged</th></tr></thead><tbody>
      ${u.requests.map((r) => `<tr><td><a class="idtxt" href="#/request/${r.id}">${esc(r.number)}</a>${r.estimatePhase ? ` <span class="small muted">(${esc(r.estimatePhase)})</span>` : ''}</td><td>${esc(meta.requestTypes[r.type]?.name || r.type)}</td>
        <td>${statusBadge(r.status)}</td><td class="n">${money(r.estimateTotal)}</td><td class="n">${money(r.charged)}</td></tr>`).join('')}</tbody></table>`
      : '<p class="empty">No requests yet.</p>'}
    <h2 class="section">History</h2>
    ${history.length ? `<ul class="small">${history.map((h) => `<li>${fmtDateTime(h.at)} ${esc(h.by)}: ${esc(h.detail || h.action)}</li>`).join('')}</ul>` : '<p class="empty">Nothing recorded yet.</p>'}`;
  $('#close')?.addEventListener('click', (e) => {
    if (!window.confirm(`Close NAS# ${n.number}? No more requests can be started from it until it is reopened.`)) return;
    act(e.currentTarget, async () => { await api('POST', `/api/nas/${n.id}/close`, {}); await renderNasPage(app, id); }, `NAS# ${n.number} closed`);
  });
  $('#reopen')?.addEventListener('click', (e) => act(e.currentTarget, async () => { await api('POST', `/api/nas/${n.id}/close`, { closed: false }); await renderNasPage(app, id); }, `NAS# ${n.number} reopened`));
  pageTop(app);
}
