// Request page. Every request has the same tabs in the same order: Overview (journey, MHL numbers, moves), Labels,
// Estimate, Necropsy, Bloodwork, Pathology, Slide images, Charges and History; a tab that does not apply says so. An IHC
// order's bench worksheet is under Molecular.
import { $, $$, api, esc, money, fmtDate, fmtDateTime, getMeta, getPriceList, areaName, sectionName, statusBadge, act, toast, pageTop, options, code128Svg, subjectLabel, animalDetails } from '../ui.js';
import { amount } from '../lib/rules.mjs';
import { pathologySummaryHtml, wireSummary, casesTable } from './reports.js';
import { requestImagesHtml } from './wsiviews.js';
import * as ANIMALS from '../lib/animallist.mjs';
import { readSheets } from '../lib/sheets.mjs';

const chargeFilter = {};
const R_sum = (xs) => Math.round(xs.reduce((a, x) => a + x, 0) * 100) / 100;
const TABS = [['overview', 'Overview'], ['labels', 'Labels'], ['estimate', 'Estimate'], ['necropsy', 'Necropsy'], ['bloodwork', 'Bloodwork'], ['pathology', 'Pathology'],
  ['images', 'Slide images'], ['charges', 'Charges'], ['history', 'History']];

export async function renderRequest(app, id, tab) {
  const [d, meta] = await Promise.all([api('GET', `/api/requests/${id}`), getMeta()]);
  const r = d.request;
  const restricted = d.subjects.some((s) => s.restricted);
  const pending = d.charges.filter((c) => c.status === 'PENDING').length;
  // The old "IHC worksheet" tab moved to Molecular.
  if (tab === 'ihc') { location.replace(d.ihcOrder ? `#/molecular/request/${d.ihcOrder.id}` : `#/request/${r.id}`); return; }
  const tabs = TABS;
  // Tabs that do not apply to this request are dimmed (they still open, and say why they are empty).
  const applies = { necropsy: r.areas.includes('NECRO'), bloodwork: r.areas.includes('BLOOD') || d.bloodwork.results.length > 0 || d.bloodwork.cytology.length > 0,
    pathology: r.areas.includes('PATHO'), images: r.areas.includes('IMAGE') || d.images.length > 0 };
  app.innerHTML = `
    <div class="crumb"><a href="#/">Look up</a></div>
    <div class="head">
      <h1>${esc(r.number)}</h1>
      ${statusBadge(r.status)}
      ${restricted ? '<span class="restricted" title="Visible only to staff with the human tissue role">Restricted</span>' : ''}
    </div>
    <div class="facts">
      <span><b>${esc(r.typeName)}</b></span>
      <span>${esc(r.piName)}</span>
      <span>Received <b>${fmtDate(r.received)}</b></span>
      <span>${r.completed ? `Completed <b>${fmtDate(r.completed)}</b>` : `Due <b class="${r.due < meta.today ? 'overdue' : ''}">${fmtDate(r.due)}${r.due < meta.today ? ' (overdue)' : ''}</b>`}</span>
      <span>${d.subjects.length} MHL numbers</span>
      ${d.family.isFollowOn ? `<span>Follow-on to <a class="idtxt" href="#/request/${d.family.root.id}">${esc(d.family.root.number)}</a></span>`
        : d.family.followOns.length ? `<span>Follow-ons ${d.family.followOns.map((x) => `<a class="idtxt" href="#/request/${x.id}">${esc(x.number)}</a>`).join(', ')}</span>` : ''}
    </div>
    <nav class="subtabs" aria-label="Request sections">
      ${tabs.map(([k, label]) => `<a href="#/request/${r.id}/${k}" ${k === tab ? 'aria-current="page"' : ''} class="${applies[k] === false ? 'na' : ''}" ${applies[k] === false ? 'title="Not part of this request"' : ''}>${label}${k === 'charges' && pending ? `<span class="count" title="Charges waiting for billing QC">${pending}</span>` : ''}</a>`).join('')}
    </nav>
    <div id="tab"></div>`;
  const box = $('#tab');
  const reload = () => renderRequest(app, id, tab);
  if (tab === 'charges') await chargesTab(box, d, meta, reload);
  else if (tab === 'estimate') estimateTab(box, d, meta);
  else if (tab === 'labels') labelsTab(box, d);
  else if (tab === 'history') historyTab(box, d, meta);
  else if (tab === 'necropsy') await necropsyTab(box, d, meta);
  else if (tab === 'bloodwork') bloodworkTab(box, d, applies.bloodwork);
  else if (tab === 'images') {
    box.innerHTML = applies.images ? requestImagesHtml(d) : notPart('slide scanning', 'Scan', r, meta);
    const picks = () => $$('.scanpick:checked', box);
    $$('.scanpick', box).forEach((c) => c.addEventListener('change', () => { $('#scanadd').disabled = !picks().length; }));
    $('#scanadd')?.addEventListener('click', (e) => act(e.currentTarget, async () => {
      // The units shown: images imported since the page was shown are not charged unseen.
      const res = await api('POST', `/api/requests/${r.id}/scan-charges`, { codes: picks().map((c) => ({ code: c.value, units: Number(c.dataset.units) })) });
      await reload();
      return res;
    }, (res) => `Scan charges added: ${res.charges.map((c) => `${c.code} x ${c.units}`).join(', ')}`));
  }
  else if (tab === 'pathology') await pathologyTab(box, r, d, meta, reload);
  else overviewTab(box, d, meta, reload);
  pageTop(app);
}

function journey(d, meta) {
  const track = d.track;
  const pos = (code) => { const i = track.findIndex((a) => a.code === code); return i < 0 ? 0 : ((i + 0.5) / track.length) * 100; };
  return `
    <section class="journey pre" aria-label="Where each MHL number is">
      <div class="journey-grid" style="grid-template-columns: 124px repeat(${track.length}, minmax(60px, 1fr));">
        <div></div>${track.map((a) => `<div class="j-head">${esc(a.name)}</div>`).join('')}
        ${d.subjects.map((s) => `
          <div class="j-phl">${esc(s.phl)}${s.priority === 'S' ? '<span class="badge stat">STAT</span>' : ''}</div>
          <div class="j-track" style="grid-column: span ${track.length}; --to: ${pos(s.area)}%" title="${esc(s.phl)}: ${esc(areaName(meta, s.area))} since ${fmtDate(s.since)}">
            <div class="j-done"></div><div class="j-dot ${meta.terminalAreas.includes(s.area) ? 'done' : ''}"></div>
          </div>`).join('')}
      </div>
    </section>`;
}

function meter(f) {
  if (f.authorized == null) return '<p class="muted">No NAS authorization on file.</p>';
  const pct = (v) => Math.min(100, (v / f.authorized) * 100);
  const shared = f.nasRequests > 1;
  const billed = f.billedInNas != null;
  const pendingNote = f.pendingEstimate != null ? `<p class="small warn-text">NAS has a new estimate of ${money(f.pendingEstimate)} that is not authorized yet.</p>` : '';
  if (shared || billed) {
    // A NAS request funding several requests, or one whose billed amount has come from NAS: the bar is everything spent
    // on it (charged in the LIMS, plus what NAS billed beyond the LIMS's billing files); this request's share is in the
    // key. "Not spent yet" is of the authorization; the NAS budget page's "left" also holds back what estimates expect.
    const over = f.overAuthorized;
    return `
    <div class="meter">
      <div class="meter-bar ${over ? 'over' : ''}" role="img" aria-label="Spent ${money(f.nasSpent)} of ${money(f.authorized)} authorized${shared ? `, across ${f.nasRequests} requests` : ''}">
        <div class="meter-fill" style="width:${pct(f.nasSpent)}%"></div>
        <div class="meter-est" style="left:calc(${pct(f.nasEstimated)}% - 1px)" title="Estimates of ${shared ? `all ${f.nasRequests} requests` : 'the request'} ${money(f.nasEstimated)}"></div>
      </div>
      <div class="meter-key">
        <div><b>${money(f.charged)}</b>charged to this request (estimate ${money(f.estimate)})</div>
        ${shared ? `<div><b>${money(f.nasCharged)}</b>charged across the ${f.nasRequests} requests on the NAS request</div>` : ''}
        ${billed ? `<div><b>${money(f.billedInNas)}</b>billed in NAS${f.billedOn ? ` (import of ${fmtDate(f.billedOn)})` : ''}</div>` : ''}
        <div><b style="color:${over ? 'var(--amber)' : 'inherit'}">${money(over ? -f.remaining : Math.max(0, f.remaining))}</b>${over ? 'over' : 'not spent yet of'} ${money(f.authorized)}</div>
      </div>
    </div>${pendingNote}`;
  }
  const over = f.overAuthorized;
  return `
    <div class="meter">
      <div class="meter-bar ${over ? 'over' : ''}" role="img" aria-label="Charged ${money(f.charged)} of ${money(f.authorized)} authorized">
        <div class="meter-fill" style="width:${pct(f.charged)}%"></div>
        ${f.estimate ? `<div class="meter-est" style="left:calc(${pct(f.estimate)}% - 1px)" title="Estimate ${money(f.estimate)}"></div>` : ''}
      </div>
      <div class="meter-key">
        <div><b>${money(f.charged)}</b>charged so far</div>
        <div><b>${money(f.estimate)}</b>estimate</div>
        <div><b style="color:${over ? 'var(--amber)' : 'inherit'}">${money(over ? -f.remaining : Math.max(0, f.remaining))}</b>${over ? 'over' : 'not spent yet of'} ${money(f.authorized)}</div>
      </div>
    </div>${pendingNote}`;
}

function overviewTab(box, d, meta, reload) {
  const r = d.request;
  const hasNecro = r.areas.includes('NECRO');
  // An animal list that arrives after the request was made updates its MHL numbers until necropsy starts (open question 58).
  const canList = !r.followOf && r.status !== 'Cancelled' && d.subjects.length > 0 && !d.ihcOrder;
  const necDone = d.subjects.filter((s) => s.necropsy === 'APPROVED').length;
  const allComplete = d.subjects.every((s) => meta.terminalAreas.includes(s.area));
  const groups = d.subjects.some((s) => s.groupCode);
  box.innerHTML = `
    ${journey(d, meta)}
    <div class="split section">
      <div>
        <h2>Funding</h2>
        <dl class="dl">
          <dt>NAS#</dt><dd>${d.nas ? `<a class="idtxt" href="#/billing/nas/${d.nas.id}">${esc(d.nas.number)}</a>${d.nas.nasStatus ? ` <span class="small muted">${esc(d.nas.nasStatus)}</span>` : ''}<span class="src">from NAS</span>` : '<span class="badge warn">Not linked yet</span>'}</dd>
          <dt>Project</dt><dd>${esc(r.project || 'None')}<span class="src">${d.ihcOrder?.fromWebForm && !d.nas ? 'from the old IHC web form' : 'Costpoint'}</span></dd>
          ${d.nas && d.financials.otherRequests.length ? `<dt>Shared with</dt><dd>${d.financials.otherRequests.map((x) => `<a class="idtxt" href="#/request/${x.id}">${esc(x.number)}</a>`).join(', ')} <span class="muted small">also funded by NAS# ${esc(d.nas.number)}</span></dd>` : ''}
          ${d.ihcOrder ? `<dt>IHC request</dt><dd><a class="idtxt" href="#/molecular/request/${d.ihcOrder.id}">${esc(d.ihcOrder.number)}</a> <span class="muted small">${d.ihcOrder.fromWebForm ? 'from the old web form' : 'ordered with this request'} ${fmtDate(d.ihcOrder.orderedOn)}; worksheet and assignment under Molecular</span></dd>` : ''}
          ${d.xeniumRuns.length ? `<dt>Xenium</dt><dd>${d.xeniumRuns.map((x) => `<a class="idtxt" href="#/molecular/xenium/run/${x.id}">${esc(x.number)}</a> <span class="muted small">${esc(x.statusLabel)}</span>`).join('<br>')}</dd>` : ''}
        </dl>
        ${!d.nas && d.openNas.length ? `<div class="row" style="margin-top:10px"><select id="linknas" class="inp" style="width:auto" aria-label="NAS request to link">${options(d.openNas.map((n) => [n.id, `${n.number}, ${n.requester.last}, ${money(n.authorized)}`]), d.openNas.find((n) => n.requester.last === r.pi.last)?.id || '', { blank: 'Choose a NAS request' })}</select>
          <button class="btn small" type="button" id="dolink">Link NAS request</button></div>` : ''}
        ${!d.nas && !d.openNas.length ? '<p class="small muted">No open NAS request to link. Add one under New request (pilot only).</p>' : ''}
        ${meter(d.financials)}
        <h2 class="section">Investigator and study</h2>
        <dl class="dl">
          <dt>Investigator</dt><dd>${esc(r.piName)}<br><span class="muted">${esc(r.pi.inst)}</span></dd>
          ${d.study ? `<dt>Study</dt><dd><a href="#/study/${d.study.id}">${esc(d.study.zap)}</a><br><span class="muted">${esc(d.study.title)}</span></dd>
            <dt>ACUC protocol</dt><dd>${esc(d.study.acuc || 'Not recorded')}</dd>` : ''}
          ${hasNecro ? `<dt>Necropsy</dt><dd>${necDone} of ${d.subjects.length} approved <a href="#/necropsy">Open necropsy worklist</a></dd>` : ''}
          <dt>Description</dt><dd>${esc(r.description || '')}</dd>
          <dt>Assigned to</dt><dd><span class="row" style="gap:6px"><input id="assignto" class="inp" style="width:6em" list="assignstaff" maxlength="4" value="${esc(r.assignedTo || '')}" aria-label="Team member assigned (initials)" placeholder="Initials"><datalist id="assignstaff">${(d.staff || []).map((x) => `<option value="${esc(x)}">`).join('')}</datalist><button class="btn small quiet" type="button" id="doassign">Save</button></span><span class="src">the contact on the tracking sheet</span></dd>
          ${r.status === 'Open' ? `<dt>Due</dt><dd><span class="row" style="gap:6px"><input id="duedate" type="date" class="inp" style="width:auto" value="${esc(r.due)}" min="${esc(r.received)}" aria-label="Due date"><input id="duewhy" class="inp" maxlength="200" style="width:14em" placeholder="Reason (optional)" aria-label="Reason for the new due date"><button class="btn small quiet" type="button" id="dodue">Save</button></span>${r.priority === 'S' ? '<span class="src">STAT requests start at half the usual turnaround</span>' : ''}</dd>` : ''}
          ${r.tissueDisp ? `<dt>Tissue disposition</dt><dd>${esc(r.tissueDisp)}</dd>` : ''}
          ${r.numberEnteredByHand ? `<dt>Request number</dt><dd>${esc(r.number)} <span class="muted small">entered by hand at intake</span></dd>` : ''}
          ${r.animalList || canList ? `<dt>Animal list</dt><dd>${r.animalList ? `${r.animalList.animals} animals${r.animalList.fileName ? ` from ${esc(r.animalList.fileName)}` : ''} <span class="muted small">read by ${esc(r.animalList.by)}, ${fmtDateTime(r.animalList.at)}</span>` : '<span class="muted">None yet</span>'}
            ${canList ? `<br><label class="btn small quiet" style="margin-top:4px">${r.animalList ? 'Read a new animal list' : 'Read the animal list'}<input type="file" id="alupd" accept=".xlsx,.xls,.csv,.txt" hidden></label>` : ''}</dd>` : ''}
        </dl>
        <div id="alupdbox"></div>
        ${followOnPanel(d)}
        ${r.status === 'Open' ? `<div class="actions"><button class="btn quiet" id="complete" type="button" ${allComplete ? '' : 'disabled title="Every MHL number must reach Complete first"'}>Complete request</button>
          ${r.areas.includes('PATHO') ? '' : '<button class="btn quiet" id="addpath" type="button" title="Adds the Pathology work area so a pathologist can read and report these samples">Add pathology review</button>'}</div>` : ''}
      </div>
      <div>
        <h2>MHL numbers</h2>
        <div class="row" style="margin-bottom:8px">
          <label class="small muted" for="to">Move selected to</label>
          <select id="to" class="inp" style="width:auto">${options(d.track.map((a) => [a.code, a.name]), '')}</select>
          <label class="small muted" for="doneby">done by</label>
          <input id="doneby" class="inp" style="width:5em" maxlength="4" list="assignstaff" value="${esc(meta.settings.initials || '')}" aria-label="Who did the work (initials)" title="Who did the work: credited in staff productivity">
          <button class="btn small" type="button" id="move">Move</button>
          <span class="small muted" id="selcount">0 selected</span>
        </div>
        <div class="row small" id="recutrow" style="margin:-2px 0 8px" hidden>
          <label><input type="checkbox" id="recut"> Investigator's recut</label>
          <label class="muted" for="recutn">extra slides each</label><input id="recutn" class="inp" type="number" min="1" max="50" value="1" style="width:4.5em" disabled>
          <span class="muted">charged as HP004002 when they move on from Microtomy again; a recut for the lab's own reasons is not charged.</span>
        </div>
        ${r.status === 'Open' && r.chargeType === 'C' && r.areas.some((a) => ['TRIMM', 'EMBED', 'MICRO', 'STAIN'].includes(a)) ? '<p class="small muted" style="margin:0 0 8px">Moving MHL numbers on from Trim, Embed, Microtomy or Stain charges that work, once per MHL number: its share of the estimate\'s lines for the section.</p>' : ''}
        <table class="t" id="subjects">
          <thead><tr><th><input type="checkbox" id="all" aria-label="Select all"></th><th>MHL#</th><th>${d.study ? 'Animal' : d.ihcOrder ? 'Sample' : 'ID'}</th>${groups ? '<th>Group</th>' : ''}<th>Where</th><th>Since</th>${hasNecro ? '<th>Necropsy</th>' : ''}${r.areas.includes('PATHO') ? '<th>Pathology</th>' : ''}</tr></thead>
          <tbody>${d.subjects.map((s) => `
            <tr>
              <td class="mid"><input type="checkbox" class="sel" value="${s.id}" aria-label="Select ${esc(s.phl)}"></td>
              <td class="code">${esc(s.phl)} ${s.priority === 'S' ? '<span class="badge stat">STAT</span>' : ''}</td>
              <td>${esc(s.label)}${animalDetails(s) ? `<br><span class="small muted">${esc(animalDetails(s))}</span>` : ''}${s.notes ? `<br><span class="small">${esc(s.notes)}</span>` : ''}${s.alsoOn?.length ? `<br><span class="small muted">Also on ${s.alsoOn.map(esc).join(', ')}</span>` : ''}</td>${groups ? `<td>${esc(s.groupCode || '')}${s.sex ? ` (${esc(s.sex)})` : ''}</td>` : ''}
              <td>${esc(areaName(meta, s.area))}</td><td>${fmtDate(s.since)}</td>
              ${hasNecro ? `<td>${s.necropsy === 'APPROVED' ? `<a class="badge complete" href="#/report/${s.id}/necropsy" title="Necropsy report">Approved</a>` : `<a href="#/necropsy/${s.id}">${s.necropsy === 'DRAFT' ? 'Draft' : 'Start'}</a>`}</td>` : ''}
              ${r.areas.includes('PATHO') ? `<td>${s.pathology === 'SIGNED' ? `<a class="badge complete" href="#/report/${s.id}/pathology" title="Pathology report">Signed out</a>` : hasNecro && s.necropsy !== 'APPROVED' ? '<span class="small muted">After necropsy</span>' : `<a href="#/pathology/${s.id}">${s.pathology === 'DRAFT' ? 'Draft' : 'Start'}</a>`}</td>` : ''}
            </tr>`).join('')}</tbody>
        </table>
      </div>
    </div>`;
  requestAnimationFrame(() => requestAnimationFrame(() => $('.journey', box)?.classList.remove('pre')));
  const sel = () => $$('.sel:checked', box).map((c) => Number(c.value));
  const count = () => { $('#selcount').textContent = `${sel().length} selected`; };
  $$('.sel', box).forEach((c) => c.addEventListener('change', count));
  $('#all').addEventListener('change', (e) => { $$('.sel', box).forEach((c) => { c.checked = e.target.checked; }); count(); });
  // An investigator's recut is charged, so it is offered only on an open, charged request.
  const recutShown = () => { $('#recutrow').hidden = $('#to').value !== 'MICRO' || r.status !== 'Open' || r.chargeType !== 'C'; };
  $('#to').addEventListener('change', recutShown); recutShown();
  $('#recut').addEventListener('change', (e) => { $('#recutn').disabled = !e.target.checked; });
  $('#move').addEventListener('click', (e) => {
    const to = $('#to').value;
    const recut = to === 'MICRO' && $('#recut').checked ? { slides: Number($('#recutn').value) } : null;
    act(e.currentTarget, async () => {
      const res = await api('POST', `/api/requests/${r.id}/move`, { to, subjectIds: sel(), doneBy: $('#doneby').value.trim().toUpperCase(), ...(recut ? { recut } : {}) });
      await reload();
      // Moving on from Trim, Embed, Microtomy or Stain charges that work (core/workcharges.mjs); say what was charged or skipped.
      for (const msg of res.work?.skipped || []) toast(msg, 'warn');
      return res;
    }, (res) => `${res.moved} moved to ${areaName(meta, to) || 'the new area'}${workMessage(res.work)}`);
  });
  $('#complete')?.addEventListener('click', (e) => act(e.currentTarget, async () => { await api('POST', `/api/requests/${r.id}/complete`, {}); await reload(); }, 'Request completed'));
  $('#addpath')?.addEventListener('click', (e) => act(e.currentTarget, async () => { await api('POST', `/api/requests/${r.id}/add-pathology`, {}); location.hash = `#/request/${r.id}/pathology`; }, 'Pathology review added'));
  $('#alupd')?.addEventListener('change', async (e) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    const out = $('#alupdbox');
    if (!f) return;
    try {
      if (f.size > 10 * 1024 * 1024) throw new Error('That file is larger than 10 MB; an animal list should be much smaller.');
      const { sheets } = await readSheets(new Uint8Array(await f.arrayBuffer()), f.name, { fillMerged: true });
      const pick = ANIMALS.sheetCandidates(sheets)[0] || { sheet: sheets[0], header: null };
      const p = ANIMALS.parseAnimalList(pick.sheet.grid, { header: pick.header, phi: ANIMALS.phiSpecies(r.species), study: !!d.study, today: meta.today, necropsy: hasNecro, date1904: !!pick.sheet.date1904 });
      const n = d.subjects.length;
      const started = d.subjects.filter((s) => s.necropsy);
      const special = ['LAB_MANAGER', 'PATHOLOGIST'].includes(meta.settings.role);
      const problems = [...p.problems, ...(p.animals.length && p.animals.length !== n ? [`The list has ${p.animals.length} animals and this request has ${n} MHL numbers. They are matched in order, so the counts must agree.`] : [])];
      out.innerHTML = `<div class="panel section" style="padding:10px 12px">
        <p style="margin:0 0 6px"><strong>${esc(f.name)}</strong>: ${p.animals.length} animal${p.animals.length === 1 ? '' : 's'}, matched to the MHL numbers in order (${esc(d.subjects[0].phl)} gets the first).</p>
        ${problems.length ? `<div class="note"><strong>Put these right in the spreadsheet and read it again:</strong><ul class="assume" style="color:inherit">${problems.slice(0, 10).map((x) => `<li>${esc(x)}</li>`).join('')}${problems.length > 10 ? `<li>and ${problems.length - 10} more</li>` : ''}</ul></div>` : ''}
        ${p.warnings.length ? `<ul class="assume">${p.warnings.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
        <p class="small muted" style="margin:0 0 6px">Updates ${ANIMALS.COLUMNS.filter((c) => p.columns.includes(c.key)).map((c) => esc(c.title)).join(', ')}; what the list has no column for stays as it is.</p>
        ${started.length ? `<p class="small note">Necropsy has started on ${started.map((s) => esc(s.phl)).join(', ')}. ${special ? `As ${esc(meta.roles[meta.settings.role].toLowerCase())}, the list updates ${started.length === 1 ? 'it' : 'them'} too.` : `${started.length === 1 ? 'It keeps its' : 'They keep their'} details; only the lab manager or a pathologist may change them.`}</p>` : ''}
        <div class="actions"><button class="btn" type="button" id="alapply" ${problems.length || !p.animals.length ? 'disabled' : ''}>Update ${special ? n : n - started.length} MHL numbers from this list</button><button class="btn quiet" type="button" id="alcancel">Cancel</button></div></div>`;
      $('#alcancel').addEventListener('click', () => { out.innerHTML = ''; });
      $('#alapply')?.addEventListener('click', (ev) => act(ev.currentTarget, async () => {
        const res = await api('PUT', `/api/requests/${r.id}/animal-list`, { animals: ANIMALS.forRequest(p.animals), animalFile: f.name, columns: p.columns });
        if (res.warning) toast(res.warning, 'warn');
        await reload();
        return res;
      }, (res) => `${res.changed} MHL numbers updated from ${f.name}`));
    } catch (err) { toast(err.message, 'error'); }
  });
  $('#dodue')?.addEventListener('click', (e) => act(e.currentTarget, async () => { await api('PUT', `/api/requests/${r.id}/due`, { due: $('#duedate').value, reason: $('#duewhy').value }); await reload(); }, 'Due date saved'));
  $('#doassign')?.addEventListener('click', (e) => act(e.currentTarget, async () => { const to = $('#assignto').value.trim().toUpperCase(); await api('PUT', `/api/requests/${r.id}/assign`, { to }); await reload(); return to; }, (to) => (to ? `Assigned to ${to}` : 'Unassigned')));
  $('#dolink')?.addEventListener('click', (e) => act(e.currentTarget, async () => { await api('POST', `/api/requests/${r.id}/nas`, { nasId: Number($('#linknas').value) }); await reload(); }, 'NAS request linked'));
}

// Follow-on requests: more work on these MHL numbers, as a request of its own numbered after the first one (260097A).
function followOnPanel(d) {
  const f = d.family;
  const list = f.followOns;
  return `
        <h2 class="section">Follow-on requests</h2>
        <p class="small muted" style="margin-top:0">More work on these MHL numbers later (IHC or stains on the blocks, recuts, more pathology) is a request of its own, with its own NAS request, estimate and charges, numbered after the first request with a letter (${esc(f.root.number)}A, ${esc(f.root.number)}B ...). It keeps the same MHL numbers, and shares their necropsy, blocks and pathology.</p>
        ${f.isFollowOn || list.length ? `<dl class="dl">
          <dt>First request</dt><dd>${f.isFollowOn ? `<a class="idtxt" href="#/request/${f.root.id}">${esc(f.root.number)}</a> <span class="muted small">${esc(f.root.status)}</span>` : 'This one'}</dd>
          <dt>Follow-ons</dt><dd>${list.length ? list.map((x) => `${x.id === d.request.id ? `<strong class="idtxt">${esc(x.number)}</strong>` : `<a class="idtxt" href="#/request/${x.id}">${esc(x.number)}</a>`} <span class="muted small">${esc(x.type)}, ${x.subjects} MHL number${x.subjects === 1 ? '' : 's'}, ${esc(x.status)}</span>`).join('<br>') : 'None yet'}</dd></dl>` : ''}
        ${f.canFollowOn ? `<div class="actions" style="margin-top:8px"><a class="btn quiet" id="followon" href="#/new?followon=${d.request.id}">Make follow-on request ${esc(f.next)}</a></div>`
          : '<p class="small muted">No follow-on can be made from this request.</p>'}`;
}

// What a move charged, for its message: "; 12 charges made: HP004001 x 36 ($487.80)".
function workMessage(w) {
  if (!w?.charges) return '';
  return `; ${w.charges} charge${w.charges === 1 ? '' : 's'} made for the work: ${w.byCode.map((c) => `${c.code} × ${c.units}`).join(', ')} (${money(w.amount)}), pending billing QC`;
}

// Where a charge came from, beside its description.
function chargeSource(c, meta) {
  if (c.sourceType === 'ADJUSTMENT') return '<span class="src">adjustment</span>';
  if (c.workSection) return `<span class="src" title="Made when the MHL number moved on from ${esc(areaName(meta, c.workArea))}">auto: ${esc(areaName(meta, c.workArea))} done</span>`;
  if (c.necropsySubjectId) return '<span class="src">from necropsy</span>';
  if (c.pathologySubjectId) return '<span class="src">from pathology sign-out</span>';
  if (c.bloodworkResultId) return '<span class="src">from bloodwork</span>';
  if (c.sourceType === 'IHC_REAGENT') return '<span class="src">IHC reagent at cost</span>';
  if (c.sourceType === 'EVENT') return '<span class="src">from the work</span>';
  return '';
}

async function chargesTab(box, d, meta, reload) {
  const r = d.request;
  const pl = await getPriceList();
  const f = d.financials;
  const today = meta.today;
  const priced = (code) => pl.items.find((i) => i.code === code);
  const pending = d.charges.filter((c) => c.status === 'PENDING');
  const FILTERS = [['open', 'To bill'], ['PENDING', 'Pending'], ['APPROVED', 'Approved'], ['RELEASED', 'Released'], ['VOID', 'Void'], ['all', 'All']];
  const inFilter = (c, k) => k === 'all' || (k === 'open' ? ['PENDING', 'APPROVED'].includes(c.status) : c.status === k);
  const countOf = (k) => d.charges.filter((c) => inFilter(c, k)).length;
  const filter = chargeFilter[r.id] && countOf(chargeFilter[r.id]) ? chargeFilter[r.id] : countOf('open') ? 'open' : 'all';
  const rows = (k) => {
    const list = d.charges.filter((c) => inFilter(c, k));
    const shown = R_sum(list.filter((c) => c.status !== 'VOID').map((c) => c.amount));
    return `<table class="t" id="charges">
          <thead><tr><th>Date</th><th>Code</th><th>Description</th><th class="n">Units</th><th class="n">Amount</th><th>Status</th><th><span hidden>Actions</span></th></tr></thead>
          <tbody>${list.map((c) => `
            <tr class="${c.status === 'VOID' ? 'void' : ''}">
              <td>${fmtDate(c.date)}</td>
              <td class="code">${esc(c.code)}</td>
              <td>${esc(c.codeDescription)}${c.note ? `<br><span class="muted">${esc(c.note)}</span>` : ''}
                ${c.phl ? `<br><span class="small muted">${esc(c.phl)}</span>` : ''}
                ${chargeSource(c, meta)}
                ${c.status === 'VOID' && c.voidReason ? `<br><span class="small muted keep">Void: ${esc(c.voidReason)}</span>` : ''}</td>
              <td class="n">${c.units}</td>
              <td class="n">${money(c.amount)}</td>
              <td class="keep"><span class="status-${c.status}">${esc(c.status[0] + c.status.slice(1).toLowerCase())}</span>${c.batch ? `<br><span class="small muted">${esc(c.batch)}</span>` : ''}
                ${c.approvedBy && c.status !== 'VOID' ? `<br><span class="small muted">QC ${esc(c.approvedBy)}</span>` : ''}</td>
              <td class="keep"><div class="rowbtns">
                ${c.status === 'PENDING' ? `<button class="btn small quiet" data-act="edit" data-id="${c.id}">Edit</button><button class="btn small" data-act="approve" data-id="${c.id}">Approve</button><button class="btn small quiet" data-act="void" data-id="${c.id}">Void</button>` : ''}
                ${c.status === 'APPROVED' ? `<button class="btn small quiet" data-act="return" data-id="${c.id}">Return</button><button class="btn small quiet" data-act="void" data-id="${c.id}">Void</button>` : ''}
                ${c.status === 'RELEASED' && c.sourceType !== 'ADJUSTMENT' ? `<button class="btn small quiet" data-act="adjust" data-id="${c.id}">Adjust</button>` : ''}
              </div></td>
            </tr>`).join('')}
            <tr class="total"><td colspan="4">${k === 'all' ? 'Total (excluding void)' : `Shown (${list.length} lines)`}</td><td class="n">${money(shown)}</td><td colspan="2" class="small muted">All charges: ${money(f.charged)}</td></tr>
          </tbody></table>`;
  };
  box.innerHTML = `
    <div class="split wide-left">
      <div>
        <h2>Charges</h2>
        ${d.charges.length ? `<div class="filters" role="group" aria-label="Show charges">${FILTERS.map(([k, label]) => `<button type="button" data-filter="${k}" aria-pressed="${k === filter}">${label} (${countOf(k)})</button>`).join('')}</div>
        <div id="chargelist"></div>`
        : '<p class="empty">No charges yet. Charges are made as the work is recorded (a necropsy approved, MHL numbers moved on from Trim, Embed, Microtomy or Stain, a pathology report signed out); add any others below.</p>'}
        ${pending.length ? `<div class="actions"><button class="btn" id="approve-all" type="button">Approve all ${pending.length} pending</button></div>` : ''}

        <h2 class="section">Add a charge</h2>
        <form class="form three" id="add">
          <div class="field"><label for="sec">Section</label><select id="sec">${options(meta.sections.map((s) => [s.code, s.name]), meta.sections[0].code)}</select></div>
          <div class="field" style="grid-column: span 2"><label for="code">Charge code</label><select id="code"></select></div>
          <div class="field"><label for="units">Units</label><input id="units" type="number" min="0.25" step="0.25" value="1"></div>
          <div class="field"><label for="date">Charge date</label><input id="date" type="date" value="${today}"></div>
          <div class="field"><label for="subj">MHL# (optional)</label><select id="subj">${options(d.subjects.map((s) => [s.id, s.phl]), '', { blank: 'Whole request' })}</select></div>
          <div class="field full"><label for="note">Description of the work <span id="needs" class="small"></span></label><input id="note" maxlength="300" placeholder="Required for labor, reagent and custom stain codes"></div>
          <div class="full row"><button class="btn" type="submit">Add charge</button><span id="preview" class="muted"></span></div>
        </form>
      </div>
      <div>
        <h2>Against the NAS authorization</h2>
        ${meter(f)}
        <h2 class="section">Billing QC</h2>
        <p class="small muted">Record that someone has checked this request's charges, like the Billing QC row of the worksheet.</p>
        <div class="field"><label for="rc">Comment (optional)</label><input id="rc" class="inp" maxlength="500"></div>
        <div class="actions" style="margin-top:10px">
          <button class="btn quiet" type="button" data-review="OK">Charges look right</button>
          <button class="btn quiet" type="button" data-review="CORRECTIONS_NEEDED">Corrections needed</button>
        </div>
        ${d.reviews.length ? `<table class="t section"><thead><tr><th>When</th><th>Who</th><th>Outcome</th></tr></thead><tbody>
          ${d.reviews.slice().reverse().map((v) => `<tr><td>${fmtDateTime(v.at)}</td><td>${esc(v.by)}</td><td>${v.outcome === 'OK' ? 'OK' : 'Corrections needed'}${v.comment ? `<br><span class="muted small">${esc(v.comment)}</span>` : ''}</td></tr>`).join('')}
        </tbody></table>` : '<p class="small muted section">Not reviewed yet.</p>'}
      </div>
    </div>`;

  const list = $('#chargelist');
  if (list) list.innerHTML = rows(filter);
  $$('[data-filter]', box).forEach((b) => b.addEventListener('click', () => { chargeFilter[r.id] = b.dataset.filter; reload(); }));
  const codeSel = $('#code');
  const fillCodes = () => {
    const sec = $('#sec').value;
    const items = pl.items.filter((i) => i.sections.includes(sec));
    codeSel.innerHTML = items.map((i) => `<option value="${i.code}">${esc(i.code)}  ${esc(i.description)}  ${i.price == null ? '(not priced)' : money(i.price)}</option>`).join('');
    update();
  };
  const update = () => {
    const item = priced(codeSel.value);
    const units = Number($('#units').value);
    $('#needs').textContent = item?.requiresDescription ? '(required for this code)' : '';
    $('#preview').textContent = item && item.price != null && units > 0 ? `${units} × ${money(item.price)} = ${money(amount(units, item.price))}` : item && item.price == null ? 'This code has no price and cannot be charged.' : '';
  };
  $('#sec').addEventListener('change', fillCodes);
  codeSel.addEventListener('change', update);
  $('#units').addEventListener('input', update);
  fillCodes();

  $('#add').addEventListener('submit', (e) => {
    e.preventDefault();
    act(e.submitter, async () => {
      const res = await api('POST', `/api/requests/${r.id}/charges`, { section: $('#sec').value, code: codeSel.value, units: Number($('#units').value), date: $('#date').value, subjectId: $('#subj').value ? Number($('#subj').value) : null, note: $('#note').value });
      await reload();
      if (res.warning) toast(res.warning, 'warn');
      return res;
    }, (res) => `Added ${res.charge.code}, ${money(res.charge.amount)}`);
  });
  $('#approve-all')?.addEventListener('click', (e) => act(e.currentTarget, async () => { const res = await api('POST', `/api/requests/${r.id}/approve-pending`, {}); await reload(); return res; }, (res) => `${res.approved} charges approved`));
  $$('[data-review]', box).forEach((b) => b.addEventListener('click', () => act(b, async () => { await api('POST', `/api/requests/${r.id}/review`, { outcome: b.dataset.review, comment: $('#rc').value }); await reload(); }, 'Billing QC recorded')));

  $$('[data-act]', box).forEach((b) => b.addEventListener('click', () => {
    const c = d.charges.find((x) => x.id === Number(b.dataset.id));
    const kind = b.dataset.act;
    if (kind === 'approve') return act(b, async () => { await api('POST', `/api/charges/${c.id}/approve`, {}); await reload(); }, `${c.code} approved`);
    if (kind === 'return') return act(b, async () => { await api('POST', `/api/charges/${c.id}/return`, {}); await reload(); }, `${c.code} returned to pending`);
    if (kind === 'void') {
      const reason = prompt(`Void ${c.code} (${money(c.amount)})? Reason (optional):`, '');
      if (reason === null) return undefined;
      return act(b, async () => { await api('POST', `/api/charges/${c.id}/void`, { reason }); await reload(); }, `${c.code} voided`);
    }
    if (kind === 'edit') {
      const units = prompt(`Units for ${c.code}:`, String(c.units));
      if (units === null) return undefined;
      const note = prompt('Description of the work:', c.note || '');
      if (note === null) return undefined;
      return act(b, async () => { await api('PATCH', `/api/charges/${c.id}`, { units: Number(units), note }); await reload(); }, `${c.code} updated`);
    }
    if (kind === 'adjust') {
      const delta = prompt(`Released charges are locked. Change in units for ${c.code} (for example -2 to credit two units):`, '');
      if (delta === null) return undefined;
      const reason = prompt('Reason for the adjustment:', '');
      if (reason === null) return undefined;
      return act(b, async () => { await api('POST', `/api/charges/${c.id}/adjust`, { unitsDelta: Number(delta), reason }); await reload(); }, 'Adjustment added as a pending charge');
    }
    return undefined;
  }));
}

function estimateTab(box, d, meta) {
  const r = d.request;
  const auth = d.financials.authorized;
  const bySection = new Map();
  for (const l of r.estimateLines) { const list = bySection.get(l.section) || []; list.push(l); bySection.set(l.section, list); }
  box.innerHTML = `
    <div class="split wide-left">
      <div>
        <h2>Initial cost estimate</h2>
        <p class="muted">Planned units entered at intake, priced from the ${esc(meta.priceList.name)} list on ${fmtDate(r.received)}. This is the "planned" side of the billing worksheet.</p>
        <table class="t"><thead><tr><th>Code</th><th>Description</th><th class="n">Units</th><th class="n">Price</th><th class="n">Amount</th></tr></thead>
          <tbody>${[...bySection].map(([s, lines]) => `<tr class="sec"><td colspan="5">${esc(sectionName(meta, s))}</td></tr>` + lines.map((l) => `
            <tr><td class="code">${esc(l.code)}</td><td>${esc(l.description)}${l.note ? `<br><span class="small muted">${esc(l.note)}</span>` : ''}</td><td class="n">${l.units}</td><td class="n">${money(l.unitPrice)}</td><td class="n">${money(l.amount)}</td></tr>`).join('')).join('')}
            <tr class="total"><td colspan="4">Estimate</td><td class="n">${money(r.estimateTotal)}</td></tr>
          </tbody></table>
      </div>
      <div>
        <h2>Compared with</h2>
        <dl class="dl"><dt>NAS authorized</dt><dd>${auth == null ? 'None' : money(auth)}</dd><dt>Charged so far</dt><dd>${money(d.financials.charged)}</dd>
          <dt>Estimate</dt><dd>${money(r.estimateTotal)}</dd>
          ${d.financials.nasRequests > 1 ? `<dt>All requests on the NAS</dt><dd>${money(d.financials.nasEstimated)} estimated, ${money(d.financials.nasCharged)} charged (${d.financials.nasRequests} requests)</dd>` : ''}
          ${r.estimatePhase ? `<dt>From estimate</dt><dd>Phase “${esc(r.estimatePhase)}”${d.nas?.estimateLabel ? ` of ${esc(d.nas.estimateLabel)}` : ''}</dd>` : ''}</dl>
        ${auth != null && d.financials.nasEstimated > auth ? `<p class="note">The estimate${d.financials.nasRequests > 1 ? 's of the requests on this NAS request come' : ' is'} to more than NAS authorized.</p>` : ''}
      </div>
    </div>`;
}

function labelsTab(box, d) {
  const r = d.request;
  box.innerHTML = `
    <div class="row"><p class="muted" style="margin:0">One request label and one jar label per MHL number, and the paper tracking sheet staff fill in as the samples move through the lab.</p><span class="spacer"></span><a class="btn" href="#/labels/${r.id}">Open printable labels</a><a class="btn quiet" href="#/tracking/${r.id}">Tracking sheet</a></div>
    <div class="labels">${[{ v: r.number, l2: r.piName, l3: d.nas ? `NAS# ${d.nas.number}` : '' }, ...d.subjects.slice(0, 11).map((s) => ({ v: s.phl, l2: `${r.number}, ${r.pi.last}`, l3: subjectLabel(s) }))].map((l) => `
      <div class="label">${code128Svg(l.v)}<div class="l1">${esc(l.v)}</div><div class="l2">${esc(l.l2)}</div><div class="l2">${esc(l.l3)}</div></div>`).join('')}</div>
    ${d.subjects.length > 11 ? `<p class="muted">and ${d.subjects.length - 11} more.</p>` : ''}`;
}

// A tab for work this request does not include.
function notPart(what, areaWord, r, meta) {
  return `<p class="empty">This request does not include ${what}. Its work areas are ${r.areas.map((a) => esc(meta.areas.find((x) => x.code === a)?.name || a)).join(', ') || 'none'}.</p>`;
}

// Image analysis by a pathologist (open question 5): PA001004, one unit per 6 slides analyzed unless the units are changed.
function imageAnalysisHtml(r, d, meta) {
  if (r.status === 'Cancelled' || r.chargeType !== 'C') return '';
  return `<section class="section panel" style="max-width:860px">
      <h2 style="margin-top:0">Image analysis by a pathologist</h2>
      <p class="small muted">Charged as pathologist labor (PA001004), one unit per 6 slides analyzed (7 slides is 2). Change the units if the work took more or less. Not for extra time on a case, which is entered on the case.</p>
      <div class="row"><label class="small" for="ia-n">Slides analyzed</label><input id="ia-n" class="inp" type="number" min="1" max="2000" style="width:6em">
        <label class="small" for="ia-u">Units</label><input id="ia-u" class="inp" type="number" min="1" max="400" style="width:5em" placeholder="auto">
        <label class="small" for="ia-p">Pathologist</label><input id="ia-p" class="inp" maxlength="4" style="width:5em;text-transform:uppercase" value="${esc(meta.settings.initials || '')}">
        <input id="ia-note" class="inp" maxlength="200" style="flex:1;min-width:200px" placeholder="What was analyzed (e.g. Ki-67 percent positive, HALO)">
        <button class="btn small" type="button" id="ia-go">Charge image analysis</button></div>
      ${d.charges.filter((c) => c.review === 'IMAGE_ANALYSIS' && c.status !== 'VOID').map((c) => `<p class="small" style="margin:4px 0">${fmtDate(c.date)}: ${esc(c.note)} · PA001004 x ${c.units}${c.doneBy ? ` by ${esc(c.doneBy)}` : ''} (${esc(c.status.toLowerCase())})</p>`).join('')}
    </section>`;
}
function wireImageAnalysis(box, r, reload) {
  const iaUnits = () => { const n = Number($('#ia-n', box)?.value); $('#ia-u', box).placeholder = n > 0 ? String(Math.ceil(n / 6)) : 'auto'; };
  $('#ia-n', box)?.addEventListener('input', iaUnits);
  $('#ia-go', box)?.addEventListener('click', (e) => act(e.currentTarget, async () => {
    const res = await api('POST', `/api/requests/${r.id}/image-analysis`, { slides: Number($('#ia-n', box).value), units: $('#ia-u', box).value === '' ? undefined : Number($('#ia-u', box).value), pathologist: $('#ia-p', box).value, note: $('#ia-note', box).value });
    await reload();
    return res;
  }, (res) => `Image analysis charged: PA001004 x ${res.charge.units}`));
}

async function pathologyTab(box, r, d, meta, reload) {
  if (!r.areas.includes('PATHO')) {
    box.innerHTML = `${notPart('pathology', 'Pathology', r, meta)}
      ${r.status === 'Open' ? '<div class="actions"><button class="btn quiet" id="addpath2" type="button">Add pathology review</button></div><p class="small muted">Adds the Pathology work area so a pathologist can read and report these samples.</p>' : ''}
      ${imageAnalysisHtml(r, d, meta)}`;
    $('#addpath2')?.addEventListener('click', (e) => act(e.currentTarget, async () => { await api('POST', `/api/requests/${r.id}/add-pathology`, {}); await reload(); }, 'Pathology review added'));
    wireImageAnalysis(box, r, reload);
    return;
  }
  const sum = await api('GET', `/api/requests/${r.id}/pathology`);
  box.innerHTML = `
    ${d.study ? `<div class="actions" style="margin-top:0"><a class="btn small" href="#/studyreport/${d.study.id}/pathology">Study pathology report (${esc(d.study.zap)})</a></div>` : ''}
    <div class="row"><p class="muted" style="margin:0">One pathology case per MHL number. ${r.areas.includes('NECRO') ? 'Cases open when the necropsy is approved.' : 'Tissues are added from the submitted material.'}</p>
      <span class="spacer"></span>${d.study ? `<a class="btn small quiet" href="#/study/${d.study.id}">Groups (study ${esc(d.study.zap)})</a>` : `<a class="btn small quiet" href="#/pathology/groups/${r.id}">${d.groups.length ? `Groups (${d.groups.length})` : 'Add groups'}</a>`}<a class="btn small quiet" href="#/pathology">Pathology worklist</a></div>
    ${!d.study && !d.groups.length && d.subjects.length > 1 ? '<p class="small muted" style="margin:6px 0 0">This request has no study. Add groups (for example treated and control) to summarize the findings by group.</p>' : ''}
    <div class="section">${casesTable(sum)}</div>
    <section class="section" id="pathsum">${pathologySummaryHtml(sum, { csvPath: `/api/requests/${r.id}/pathology.csv`, scope: 'request', id: r.id, necropsy: r.areas.includes('NECRO') })}</section>
    ${imageAnalysisHtml(r, d, meta)}`;
  wireSummary(box);
  wireImageAnalysis(box, r, reload);
}

// Necropsy: every MHL number's necropsy, with the reports for the request and its study.
async function necropsyTab(box, d, meta) {
  const r = d.request;
  if (!r.areas.includes('NECRO')) { box.innerHTML = `${notPart('necropsy', 'Necropsy', r, meta)}${d.study ? `<p class="small"><a href="#/study/${d.study.id}">Study ${esc(d.study.zap)}</a></p>` : ''}`; return; }
  const n = await api('GET', `/api/requests/${r.id}/necropsy`);
  const label = { APPROVED: 'Approved', DRAFT: 'Draft', null: 'Not started' };
  box.innerHTML = `
    <div class="row"><p class="muted" style="margin:0">${n.approved} of ${n.animals.length} necropsies approved${n.drafts ? `, ${n.drafts} in draft` : ''}. ${n.protocol ? `Protocol: ${esc(n.protocol)}.` : ''}</p><span class="spacer"></span>
      <a class="btn small quiet" href="#/necropsy">Necropsy worklist</a>
      ${n.approved ? `<a class="btn small quiet" href="#/reports/request/${r.id}/necropsy">Print approved necropsy reports</a>` : ''}
      ${d.study ? `<a class="btn small" href="#/studyreport/${d.study.id}/necropsy">Study necropsy report (${esc(d.study.zap)})</a><a class="btn small quiet" href="#/study/${d.study.id}">Study page</a>` : ''}</div>
    <table class="t section"><thead><tr><th>MHL#</th><th>Animal</th>${n.groups ? '<th>Group</th>' : ''}<th>Necropsy</th><th>Date</th><th>Prosector</th><th>Fate</th><th class="n">Body weight (g)</th><th class="n">Organs collected</th><th class="n">Gross findings</th><th></th></tr></thead>
      <tbody>${n.animals.map((a) => `<tr>
        <td class="code">${esc(a.phl)}${a.priority === 'S' ? ' <span class="badge stat">STAT</span>' : ''}</td><td>${esc(a.label)}</td>${n.groups ? `<td>${esc(a.groupCode || '')}${a.sex ? ` (${esc(a.sex)})` : ''}</td>` : ''}
        <td><span class="badge ${a.status === 'APPROVED' ? 'complete' : a.status === 'DRAFT' ? 'warn' : 'muted'}">${label[a.status]}</span></td>
        <td>${fmtDate(a.date)}</td><td>${esc(a.prosector || '')}</td><td class="small">${esc(a.fate || '')}</td><td class="n">${a.bodyWeight ?? ''}</td>
        <td class="n">${a.organsTotal ? `${a.organsCollected} / ${a.organsTotal}` : ''}</td><td class="n">${a.status ? a.findings : ''}</td>
        <td><div class="rowbtns">${a.status === 'APPROVED' ? `<a class="btn small quiet" href="#/report/${a.id}/necropsy">Report</a>` : `<a class="btn small quiet" href="#/necropsy/${a.id}">${a.status === 'DRAFT' ? 'Continue' : 'Start'}</a>`}</div></td></tr>`).join('')}</tbody></table>`;
}

function bloodworkTab(box, d, applies = true) {
  const KIND = { HEMATOLOGY: 'Hematology', CHEMISTRY: 'Chemistry' };
  if (!applies) { box.innerHTML = '<p class="empty">This request does not include bloodwork, and no results have been matched to its MHL numbers.</p>'; return KIND; }
  const byPhl = d.subjects.map((s) => ({ s, results: d.bloodwork.results.filter((x) => x.subjectId === s.id), cyto: d.bloodwork.cytology.filter((x) => x.subjectId === s.id) }));
  box.innerHTML = `
    <div class="row"><p class="muted" style="margin:0">Hematology, chemistry and cytology for each MHL number. Results arrive under Bloodwork, are matched by MHL number, and count here once released.</p>
      <span class="spacer"></span><a class="btn small quiet" href="#/bloodwork">Bloodwork</a></div>
    <table class="t section"><thead><tr><th>MHL#</th><th>Animal</th><th>Hematology</th><th>Chemistry</th><th>Cytology</th><th></th></tr></thead><tbody>
      ${byPhl.map(({ s, results, cyto }) => {
        const cell = (kind) => results.filter((x) => x.kind === kind).map((x) => `<a href="#/bloodwork/result/${x.id}">${fmtDate(x.testedOn)}</a> <span class="small muted">${x.status === 'RELEASED' ? 'released' : x.status.toLowerCase().replace('_', ' ')}${x.flagged ? `, ${x.flagged} flagged` : ''}</span>`).join('<br>') || '<span class="muted">—</span>';
        return `<tr><td class="code">${esc(s.phl)}</td><td>${esc(s.label)}</td><td>${cell('HEMATOLOGY')}</td><td>${cell('CHEMISTRY')}</td>
          <td>${cyto.map((c) => `<a href="#/bloodwork/cytology/${c.id}">${esc(c.specimen)}</a> <span class="small muted">${c.status === 'SIGNED' ? 'signed' : 'draft'}</span>`).join('<br>') || '<span class="muted">—</span>'}</td>
          <td>${results.some((x) => x.status === 'RELEASED') || cyto.some((c) => c.status === 'SIGNED') ? `<a class="small" href="#/report/${s.id}/bloodwork">Report</a>` : ''}</td></tr>`;
      }).join('')}
    </tbody></table>`;
  return KIND;
}

function historyTab(box, d, meta) {
  box.innerHTML = `
    <div class="split even">
      <div>
        <h2>Tracking</h2>
        <table class="t"><thead><tr><th>When</th><th>MHL#</th><th>Move</th><th>Who</th></tr></thead><tbody>
          ${d.events.map((e) => `<tr><td>${fmtDateTime(e.at)}</td><td class="code">${esc(e.phl)}</td><td>${e.from ? `${esc(areaName(meta, e.from))} to ` : ''}${esc(areaName(meta, e.to))}${e.note ? `<br><span class="small muted">${esc(e.note)}</span>` : ''}</td><td>${esc(e.by)}</td></tr>`).join('')}
        </tbody></table>
        ${d.events.length >= 60 ? '<p class="small muted">Showing the latest 60 moves.</p>' : ''}
      </div>
      <div>
        <h2>Audit trail</h2>
        <table class="t"><thead><tr><th>When</th><th>Who</th><th>What</th></tr></thead><tbody>
          ${d.audit.map((a) => `<tr><td>${fmtDateTime(a.at)}</td><td>${esc(a.by)}</td><td>${esc(a.action.replace(/_/g, ' ').toLowerCase())}<br><span class="small muted">${esc(a.detail)}</span></td></tr>`).join('')}
        </tbody></table>
      </div>
    </div>`;
}
