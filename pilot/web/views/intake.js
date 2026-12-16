// New request: approved NAS request -> request details and study -> stains and IHC -> estimate -> create, MHL numbers and labels.
// Every new request starts in this tab, and every IHC request is ordered here (step 3, Stains, IHC and RNAscope); there is no
// investigator web form. A NAS request can fund several requests (a pilot and then the main study) until it is closed.
import { $, $$, api, esc, money, fmtDate, addDays, getMeta, getPriceList, sectionName, act, pageTop, options, code128Svg, zplJar, subjectLabel, kindBadge, saveFile, toast } from '../ui.js';
import { loadCatalog, estimateLine, summarizeEstimate } from '../lib/rules.mjs';
import { requestStartLines } from '../lib/estimates.mjs';
import * as ANIMALS from '../lib/animallist.mjs';
import { writeXlsx, XLSX_TYPE } from '../lib/xlsxwrite.mjs';
import { readSheets } from '../lib/sheets.mjs';
import { codingBadges } from './assays.js';
import { multiplexBuilder } from './multiplex.js';
import { guessType, guessSpecies, statusKind } from '../lib/nasimport.mjs';

const STEPS = ['Choose NAS request', 'Request details', 'Stains, IHC and RNAscope', 'Estimate', 'Create and label'];
let wiz = null;
let showClosed = false;
// The request types (from meta), for the helpers below that are not handed meta.
let TYPES = {};
// A request for stains on material sent in (blocks, fixed tissue or slides): the stains step is where its work is chosen.
const isIhcType = (t) => !!TYPES[t]?.ihc;
const dispOptions = (meta) => [['', 'Not given'], ...meta.tissueDispositions.map(([c, n]) => [c, `${c}: ${n}`])];

// A new wizard for a NAS request (n is the NAS request with its usage, from /api/nas). fo: a follow-on being made (the
// plan from /api/requests/:id/follow-on, with the MHL numbers ticked so far).
function startWizard(n, meta, fo = null) {
  // A NAS request imported from NAS's open work does not say the kind of request, the species or how many MHL numbers:
  // start from a guess made from its project name (or histology on one mouse) and say so on step 2.
  const about = [n.nasInfo?.projectName, n.description].filter(Boolean).join(' ');
  TYPES = meta.requestTypes;
  const typeCode = meta.requestTypes[n.type] ? n.type : guessType(about) || 'TRM-HSTAIN';
  const def = meta.requestTypes[typeCode];
  const firstOk = (list) => (list.find((p) => p.approved && !p.obsolete) || list[0])?.id || '';
  // From an estimate in phases, start from the first phase no request has used yet.
  const usedPhases = new Set(n.usage.requests.map((r) => r.estimatePhase).filter(Boolean));
  // A follow-on starts from a phase nobody has used, or else from the usual lines for its type (not the whole estimate
  // again, which its first request already used).
  const unused = (n.estimatePhases || []).find((p) => !usedPhases.has(p.name))?.name;
  const phase = unused || (fo ? '(type)' : n.estimatePhases?.[0]?.name || '');
  const ph = (n.estimatePhases || []).find((p) => p.name === phase) || null;
  // From an estimate: its number of animals for the phase sets the MHL numbers, and the stains it priced with "Add IHC and
  // stains" fill in step 3 (they then replace that IHC order's lines rather than being counted twice).
  wiz = { step: 1, nas: n, type: typeCode, n: ph?.n || n.n || 1, species: meta.species[n.species] ? n.species : guessSpecies(about) || 'MOUSE', priority: 'R',
    nasGuess: !meta.requestTypes[n.type] || !n.n || !meta.species[n.species], fixative: n.fixative || '10%NBF', areas: [...def.areas], lines: null, fromScope: false, phase,
    study: { mode: def.areas.includes('NECRO') && !n.usage.requests.length ? 'new' : 'none', studyId: '', zap: '', title: '', acuc: '', necropsyProtocolId: firstOk(meta.protocols.necropsy), trimProtocolId: firstOk(meta.protocols.trim) },
    ihc: null, ihcLines: [], ihcKey: '', ihcSource: null, nAuto: true };   // nAuto: the MHL numbers follow the phase until typed
  if (fo) {
    // The follow-on keeps its first request's MHL numbers, species, fixative and study; only the work is new.
    Object.assign(wiz, { followOf: fo.plan, pick: [...fo.pick], n: fo.pick.length, nAuto: false, species: fo.plan.base.species, fixative: fo.plan.base.fixative || '10%NBF',
      tissueDisp: meta.tissueDispositions.some(([c]) => c === fo.plan.base.tissueDisp) ? fo.plan.base.tissueDisp : '', study: { ...wiz.study, mode: 'none' } });
    // An animal is necropsied once: from a necropsy NAS request, a follow-on starts as IHC and stains (change it on step 2).
    if (def.areas.includes('NECRO')) { wiz.type = 'MCRT-STAIN'; wiz.areas = [...meta.requestTypes['MCRT-STAIN'].areas]; }
  }
  fillFromEstimate(orderChoices()[0] || null);
}
// On a follow-on, stains go on blocks that already exist unless the follow-on trims and embeds tissue itself.
const onExistingBlocks = () => !!wiz?.followOf && !wiz.areas.some((a) => a === 'TRIMM' || a === 'EMBED');

// The IHC orders of the estimate behind the NAS request that this request can start from: those of the phase it starts
// from, or of every linked phase when it starts from them all (or there is only one). Each comes with the lines the
// estimate priced for it, which its stains replace on the estimate step.
function orderChoices(phaseName = wiz.phase) {
  const n = wiz.nas;
  if (!n.scopeFromEstimate) return [];
  const phases = n.estimatePhases || [];
  const pick = phases.length > 1 && phaseName && phaseName !== '(type)' ? phases.filter((p) => p.name === phaseName) : phaseName === '(type)' ? [] : phases;
  return pick.flatMap((p) => (p.ihc || []).map((o, k) => ({ phase: p.name, order: o,
    lines: p.ihcByOrder ? p.ihcByOrder[o.id] || [] : k === 0 ? p.ihcScope || [] : [] })));   // ihcByOrder is missing on links made before it was kept
}
const sameChoice = (a, b) => !!a && !!b && a.phase === b.phase && a.order.id === b.order.id;

// Fill step 3 from one of those orders (or with nothing, if null), and remember it. A tissue or note typed on step 3
// stays when the order has none.
function fillFromEstimate(choice, type = wiz.type) {
  const was = wiz.ihc;
  if (choice) {
    wiz.ihc = ihcFromOrder(choice.order, type);
    wiz.ihcSource = { ...choice, key: stainsKey(wiz.ihc) };
  } else {
    wiz.ihc = wiz.nas.scopeFromEstimate ? { ...blankIhc(type), he: { on: false, perBlock: 1 } } : blankIhc(type);
    wiz.ihcSource = null;
  }
  if (was) { wiz.ihc.tissue ||= was.tissue || ''; wiz.ihc.notes ||= was.notes || ''; }
  wiz.ihcLines = [];
  wiz.ihcKey = '';
}
// Whether the stains on step 3 are still the ones filled in (from an order, or none). Only the stains count: typing the
// tissue or a note does not make them "chosen by hand".
const stainsKey = (ihc) => JSON.stringify(ihc.stains.map((x) => [x.assayId || null, x.chromogen || '', x.newAntibody?.name || '']));
const ihcUntouched = () => (wiz.ihcSource ? stainsKey(wiz.ihc) === wiz.ihcSource.key : !wiz.ihc.stains.length);
// An estimate order in a sentence: its tissue, or else its stains.
const orderLabel = (o) => (o.tissue ? o.tissue : o.names?.length ? o.names.join(', ') : `${(o.stains || []).length} stain${(o.stains || []).length === 1 ? '' : 's'}`);

// One IHC order of an estimate, as step 3 of New request holds it: the material, add-on or not, H&E, unstained slides
// and scans as the estimate priced them.
function ihcFromOrder(o, type) {
  return { ...blankIhc(type), sampleType: o.sampleType || 'BLOCK', addOn: !!o.addOn,
    he: { ...o.he }, unstained: { ...o.unstained }, scan: { ...o.scan }, stains: structuredClone(o.stains || []),
    reagentAtCost: o.reagentAtCost !== false, tissue: o.tissue || '' };
}

// The number of MHL numbers a start implies: a phase's animals; for every phase, their animals together (when each
// phase gives them); otherwise the NAS request's number. '(type)' implies nothing.
function impliedN(phaseName = wiz.phase) {
  const phases = wiz.nas.estimatePhases || [];
  if (phaseName === '(type)') return null;
  const one = phaseName ? phases.find((p) => p.name === phaseName) : null;
  if (one) return one.n || wiz.nas.n;
  if (phases.length > 1 && phases.every((p) => p.n > 0)) return phases.reduce((k, p) => k + p.n, 0);
  return phases.length === 1 && phases[0].n ? phases[0].n : wiz.nas.n;
}
const startN = () => impliedN() || wiz.nas.n || 1;   // a NAS request from NAS's open work has no number of its own

// What the stains on step 3 cost, for the estimate step.
async function computeIhcLines() {
  if (!ihcChosen(wiz.ihc)) { wiz.ihcLines = []; return null; }
  const res = await api('POST', '/api/requests/ihc-estimate', { n: wiz.n, species: wiz.species, fixative: wiz.fixative, priority: wiz.priority, ihc: ihcPayload(wiz.ihc) });
  wiz.ihcLines = res.estimate.lines.filter((l) => l.amount != null).map((l) => ({ section: l.section, code: l.code, units: l.units }));
  if (res.problems?.length) toast(res.problems.join(' '), 'warn');   // e.g. a multiplex not yet approved for ordering
  return res;
}

export async function renderIntake(app, { followOn = null, nasId = null } = {}) {
  const meta = await getMeta();
  // "Start a request from it" on a NAS request's page (Billing > NAS budgets).
  if (nasId && !followOn) {
    history.replaceState(null, '', '#/new');
    const { nas: n } = await api('GET', `/api/nas/${Number(nasId)}`);
    if (n.closed) throw new Error(`NAS# ${n.number} is closed. Reopen it first.`);
    // A request already being made (from another NAS request, or a follow-on) is kept unless the person says otherwise.
    const busy = wiz && (wiz.step > 0 || wiz.followOf) && wiz.nas?.id !== n.id;
    const discard = !busy || window.confirm(`A ${wiz.followOf ? 'follow-on ' : ''}request${wiz.nas ? ` from NAS# ${wiz.nas.number}` : ''} is being made. Leave it and start one from NAS# ${n.number}?`);
    if (discard && (wiz?.nas?.id !== n.id) && okToStart(n, meta)) startWizard(n, meta);
  }
  // "Make follow-on request" on a request page: start one (unless that follow-on is already in progress here).
  if (followOn) {
    history.replaceState(null, '', '#/new');
    if (wiz?.followOf?.from.id !== Number(followOn)) {
      const plan = await api('GET', `/api/requests/${Number(followOn)}/follow-on`);
      if (plan.problem) throw new Error(plan.problem);
      wiz = { step: 0, followOf: plan, pick: plan.subjects.filter((s) => s.onFrom).map((s) => s.id) };
    }
  }

  const step = wiz?.step ?? 0;
  const fo = wiz?.followOf;
  app.innerHTML = `
    <h1>${fo ? `Follow-on request to ${esc(fo.base.number)}` : 'New request'}</h1>
    <ol class="steps">${STEPS.map((s, i) => `<li class="${i === step ? 'on' : i < step ? 'done' : ''}">${s}</li>`).join('')}</ol>
    <div id="step"></div>`;
  const box = $('#step');
  if (step === 0) await stepNas(app, box, meta);
  else if (step === 1 && fo) await stepFollowOn(app, box, meta);
  else if (step === 1) await stepDetails(app, box, meta);
  else if (step === 2) await stepIhc(app, box, meta);
  else if (step === 3) await stepEstimate(app, box, meta);
  else await stepReview(app, box, meta);
  pageTop(app);
  return undefined;
}

// The same investigator: the same last name, and the same first name when both have one (as the core decides).
const samePerson = (a, b) => {
  const n = (v) => String(v || '').trim().toLowerCase();
  const first = (v) => n(v).split(/[\s.]+/)[0] || '';
  return n(a?.last) === n(b?.last) && (!first(a?.first) || !first(b?.first) || first(a.first) === first(b.first));
};

// The due date a new request gets: STAT halves the turnaround (there is no STAT surcharge: open question 4).
function dueText(meta, def, priority) {
  const days = priority === 'S' ? Math.max(1, Math.ceil(def.days / 2)) : def.days;
  return `${fmtDate(addDays(meta.today, days))} <span class="muted" style="font-weight:400">(${days}-day turnaround${priority === 'S' ? ', STAT' : ''})</span>`;
}
// Keeps the due date shown in step with the priority chosen.
function wireDuePreview(meta, def) {
  const p = $('#priority'); const out = $('#duepreview');
  if (p && out) p.addEventListener('change', () => { out.innerHTML = dueText(meta, def, p.value); });
}

// Starting from a NAS request whose estimate NAS has not authorized, or whose approval has expired, is allowed (work
// sometimes starts while a revised estimate is reviewed) but asked about first.
function okToStart(n, meta) {
  const why = [];
  if (n.nasStatus && statusKind(n.nasStatus) !== 'AUTHORIZED') why.push(`NAS shows it as “${n.nasStatus}”`);
  if (n.pendingEstimate != null) why.push(`its new estimate of ${money(n.pendingEstimate)} is not authorized yet`);
  if (n.nasInfo?.expires && n.nasInfo.expires < meta.today) why.push(`its NAS approval expired on ${fmtDate(n.nasInfo.expires)}`);
  return !why.length || window.confirm(`NAS# ${n.number}: ${why.join('; ')}. Start a request from it anyway?`);
}
// What NAS says about a NAS request, on its card: its status if not authorized, what NAS has billed, a new estimate
// waiting, an approval expiring.
function nasFacts(n, meta) {
  const bits = [];
  if (n.nasStatus && statusKind(n.nasStatus) !== 'AUTHORIZED') bits.push(`<span class="badge warn">${esc(n.nasStatus)}</span>`);
  if (n.pendingEstimate != null) bits.push(`<span class="badge warn">New estimate ${money(n.pendingEstimate)} not authorized yet</span>`);
  const exp = n.nasInfo?.expires;
  if (exp) bits.push(exp < meta.today ? `<span class="badge warn">Approval expired ${fmtDate(exp)}</span>` : `<span class="small muted">Approval to ${fmtDate(exp)}</span>`);
  if (n.inOpenWork === false) bits.push('<span class="badge warn">Not in the last NAS export</span>');
  return bits.length ? `<div style="margin-top:4px">${bits.join(' ')}</div>` : '';
}

async function stepNas(app, box, meta) {
  const { nas, closed } = await api('GET', `/api/nas${showClosed ? '?all=1' : ''}`);
  const types = Object.entries(meta.requestTypes).map(([k, v]) => [k, v.name]);
  const used = (n) => n.usage.requests;
  const following = !!wiz?.followOf;
  const otherPi = (n) => !samePerson(n.requester, wiz.followOf.base.pi);
  // NAS requests not used yet come first; those that already fund a request are folded away until wanted.
  const findText = (n) => [n.number, n.requester.last, n.requester.first, n.project, n.description, n.nasInfo?.supervisor].join(' ').toLowerCase();
  const card = (n) => `
      <div class="qitem${n.closed ? ' dim' : ''}" data-q="${esc(findText(n))}">
        <div><div class="nas"><a href="#/billing/nas/${n.id}" title="NAS budget">${esc(n.number)}</a></div><div class="muted small">${n.syncedOn ? 'Submitted' : 'Approved'} ${fmtDate(n.nasInfo?.submitted || n.submitted)}</div>${n.estimateId ? `<div class="small"><a href="#/estimates/${n.estimateId}">Estimate ${esc(n.estimateLabel)}</a></div>` : ''}</div>
        <div><strong>${esc(n.requester.last)}${n.requester.first ? `, ${esc(n.requester.first)}` : ''}</strong>${following && otherPi(n) ? ` <span class="badge warn" title="Any NAS request may pay for a follow-on">Not ${esc(wiz.followOf.base.piName)}'s</span>` : ''}${n.contact && !samePerson(n.contact, n.requester) ? `<div class="small muted">Submitted by ${esc([n.contact.first, n.contact.last].filter(Boolean).join(' '))} (contact)</div>` : ''}<div class="desc">${esc(n.description)}</div>${nasFacts(n, meta)}
          ${used(n).length ? `<div class="small" style="margin-top:4px">${used(n).length === 1 ? 'Request' : `${used(n).length} requests`} made from it: ${used(n).map((r) => `<a class="idtxt" href="#/request/${r.id}">${esc(r.number)}</a>${r.estimatePhase ? ` <span class="muted">(${esc(r.estimatePhase)})</span>` : ''}`).join(', ')}
            <span class="muted">· ${money(n.usage.estimated)} estimated, ${money(n.usage.remaining)} left${n.usage.outside > 0 ? ' after NAS billing outside the LIMS' : ''}</span></div>` : ''}
          ${n.closed ? `<div class="small muted">Closed ${fmtDate(n.closedOn)} by ${esc(n.closedBy || '')}</div>` : ''}</div>
        <div class="amt">${money(n.authorized)}<div class="muted small" style="font-family:var(--body)">authorized${n.billed != null ? `<br>${money(n.billed)} billed in NAS` : ''}</div></div>
        <div class="rowbtns" style="flex-direction:column;align-items:stretch">${n.closed ? `<button class="btn small quiet" type="button" data-reopen="${n.id}">Reopen</button>`
          : `<button class="btn" type="button" data-nas="${n.id}">${following ? 'Pay for the follow-on from this' : used(n).length ? 'Start another request' : 'Start request'}</button>${used(n).length ? `<button class="btn small quiet" type="button" data-close="${n.id}" title="No more requests will be made from this NAS request">Close NAS request</button>` : ''}`}</div>
      </div>`;
  const fo = wiz?.followOf || null;
  // A follow-on: its first request's NAS request (if still open) is offered first.
  const own = fo ? nas.find((n) => n.id === fo.base.nasId && !n.closed) : null;
  const fresh = nas.filter((n) => !n.closed && !used(n).length && n !== own);
  const inUse = nas.filter((n) => !n.closed && used(n).length && n !== own);
  const shut = nas.filter((n) => n.closed);
  box.innerHTML = `
    ${fo ? `<div class="note info" style="max-width:900px"><strong>Follow-on request to <a class="idtxt" href="#/request/${fo.base.id}">${esc(fo.base.number)}</a></strong> (${esc(fo.base.piName)}, ${esc(fo.base.typeName)}${fo.base.study ? `, ${esc(fo.base.study.zap)}` : ''}).
      It will be numbered <strong class="code">${esc(fo.number)}</strong> and keep ${esc(fo.base.number)}'s MHL numbers (you choose which on the next step). Choose the NAS request that pays for the new work${own ? `: ${esc(fo.base.number)}'s own is first` : fo.base.nasNumber ? `; ${esc(fo.base.number)}'s (NAS# ${esc(fo.base.nasNumber)}) is closed` : ''}.
      <button class="btn small quiet" type="button" id="nofollow">Not a follow-on</button></div>
      ${own ? `<h2 class="section">NAS request of ${esc(fo.base.number)}</h2><div class="queue">${card(own)}</div>` : ''}` : ''}
    <h2${fo ? ' class="section"' : ''}>${own ? 'Other approved NAS requests' : 'Approved NAS requests'}</h2>
    <p class="muted" style="max-width:900px">Approved NAS requests for MHL. They come from NAS's open-work spreadsheet, imported under <a href="#/billing/nas">Billing › NAS budgets</a>; in the pilot you can also add one yourself. A NAS request can fund more than one request, for example a pilot and then the main study: it stays here until you close it, and each new request is checked against what is left of its authorization.</p>
    ${nas.length > 6 ? `<p><input class="inp" id="nasq" type="search" placeholder="Find NAS#, requester or project" style="max-width:320px" aria-label="Find a NAS request"></p>` : ''}
    ${fresh.length ? `<div class="queue">${fresh.map(card).join('')}</div>` : '<p class="empty">Every open NAS request already funds a request. Start another request from one below, or add a NAS request.</p>'}
    ${inUse.length ? `<details class="section" ${fresh.length ? '' : 'open'}><summary><strong>NAS requests that already fund a request (${inUse.length})</strong> <span class="small muted">start another request from one, or close it</span></summary>
      <div class="queue section">${inUse.map(card).join('')}</div></details>` : ''}
    ${shut.length ? `<div class="queue section">${shut.map(card).join('')}</div>` : ''}
    ${closed ? `<p class="small"><button class="btn small quiet" type="button" id="showclosed">${showClosed ? 'Hide' : 'Show'} ${closed} closed NAS request${closed === 1 ? '' : 's'}</button></p>` : ''}
    <p class="note info section" style="max-width:900px">IHC, RNAscope and multiplex IF are ordered here too: start the request from its NAS request and choose the antibodies or RNAscope probes on step 3, <strong>Stains, IHC and RNAscope</strong>. The IHC request is then assigned and worked under <a href="#/molecular">Molecular</a>.</p>
    <details class="section" ${nas.length ? '' : 'open'}>
      <summary><strong>Add an approved NAS request (pilot only)</strong></summary>
      <form class="form section" id="addnas">
        <div class="field"><label for="nl">Requester last name</label><input id="nl" required maxlength="100"></div>
        <div class="field"><label for="nf">Requester first name</label><input id="nf" maxlength="100"></div>
        <div class="field"><label for="ni">Institute, lab or branch</label><input id="ni" maxlength="200"></div>
        <div class="field"><label for="nn">NAS# (leave blank to number it)</label><input id="nn" maxlength="30"></div>
        <div class="field"><label for="np">Project number</label><input id="np" maxlength="30" placeholder="e.g. 25X0012345.01"></div>
        <div class="field"><label for="na">Authorized amount ($)</label><input id="na" type="number" min="1" step="0.01" required></div>
        <div class="field"><label for="nt">Request type</label><select id="nt">${options(types, meta.defaultType)}</select></div>
        <div class="field"><label for="nc">MHL numbers needed (animals, cases or samples)</label><input id="nc" type="number" min="1" max="500" value="10" required></div>
        <div class="field"><label for="ns">Species or material</label><select id="ns">${options(Object.entries(meta.species).map(([k, v]) => [k, v.name]), 'MOUSE')}</select></div>
        <div class="field full"><label for="nd">Description of the work</label><textarea id="nd" maxlength="1000"></textarea></div>
        <div class="full"><button class="btn quiet" type="submit">Add NAS request</button></div>
      </form>
    </details>`;
  $$('[data-nas]', box).forEach((b) => b.addEventListener('click', () => {
    const follow = wiz?.followOf ? { plan: wiz.followOf, pick: wiz.pick || [] } : null;
    const chosen = nas.find((x) => x.id === Number(b.dataset.nas));
    if (!okToStart(chosen, meta)) return;
    startWizard(chosen, meta, follow);
    renderIntake(app);
  }));
  $('#nofollow')?.addEventListener('click', () => { wiz = null; renderIntake(app); });
  $('#nasq')?.addEventListener('input', (e) => {
    const q = e.target.value.trim().toLowerCase();
    $$('.qitem[data-q]', box).forEach((el) => { el.hidden = !!q && !el.dataset.q.includes(q); });
    if (q) $$('details', box).forEach((d) => { if (d.querySelector('.qitem[data-q]')) d.open = true; });
  });
  $$('[data-close]', box).forEach((b) => b.addEventListener('click', () => {
    const n = nas.find((x) => x.id === Number(b.dataset.close));
    if (!window.confirm(`Close NAS# ${n.number}? No more requests can be started from it until it is reopened. Its ${used(n).length} request${used(n).length === 1 ? '' : 's'} carry on as before.`)) return;
    act(b, async () => { await api('POST', `/api/nas/${n.id}/close`, {}); await renderIntake(app); }, `NAS# ${n.number} closed`);
  }));
  $$('[data-reopen]', box).forEach((b) => b.addEventListener('click', () => act(b, async () => { await api('POST', `/api/nas/${b.dataset.reopen}/close`, { closed: false }); await renderIntake(app); }, 'NAS request reopened')));
  $('#showclosed')?.addEventListener('click', () => { showClosed = !showClosed; renderIntake(app); });
  $('#addnas').addEventListener('submit', (e) => {
    e.preventDefault();
    act(e.submitter, async () => {
      await api('POST', '/api/nas', { requesterLast: $('#nl').value, requesterFirst: $('#nf').value, inst: $('#ni').value, number: $('#nn').value, project: $('#np').value,
        authorized: Number($('#na').value), type: $('#nt').value, n: Number($('#nc').value), species: $('#ns').value, description: $('#nd').value });
      await renderIntake(app);
    }, 'NAS request added');
  });
}

async function stepDetails(app, box, meta) {
  const def = meta.requestTypes[wiz.type];
  const { studies } = await api('GET', '/api/studies');
  const allAreas = meta.areas.filter((a) => a.code !== 'ENTRY' && a.code !== 'QC-PA');
  box.innerHTML = `
    ${wiz.nasGuess ? `<p class="note info" style="max-width:900px">NAS# ${esc(wiz.nas.number)} came from NAS's open work, which does not say the kind of request, the species or how many MHL numbers. They are filled in below${wiz.nas.nasInfo?.projectName || wiz.nas.description ? ` from its project name (“${esc(wiz.nas.nasInfo?.projectName || wiz.nas.description)}”)` : ''} as a first guess: check each one.</p>` : ''}
    <form class="form" id="details">
      <div class="field"><span class="lbl">Investigator</span><div class="ro">${esc(wiz.nas.requester.last)}${wiz.nas.requester.first ? `, ${esc(wiz.nas.requester.first)}` : ''}<span class="src">from NAS</span></div></div>
      <div class="field"><span class="lbl">NAS# and project</span><div class="ro">${esc(wiz.nas.number)}, ${esc(wiz.nas.project || 'no project')}<span class="src">from NAS</span></div></div>
      <div class="field full"><span class="lbl">Description</span><div class="ro" style="font-weight:400">${esc(wiz.nas.description)}</div></div>
      <div class="field"><label for="type">Request type</label><select id="type">${options(Object.entries(meta.requestTypes).map(([k, v]) => [k, v.name]), wiz.type)}</select></div>
      <div class="field"><label for="n">Number of MHL numbers (one per animal, case or sample)</label><input id="n" type="number" min="1" max="500" value="${wiz.animals ? wiz.animals.length : wiz.n}" ${wiz.animals ? 'disabled title="Set by the animal list"' : ''}>${wiz.animals ? '<span class="small muted">From the animal list below</span>' : ''}</div>
      <div class="field"><label for="species">Species or material</label><select id="species">${options(Object.entries(meta.species).map(([k, v]) => [k, v.name]), wiz.species)}</select></div>
      <div class="field"><label for="priority">Priority</label><select id="priority">${options([['R', 'Routine'], ['P', 'Priority'], ['S', 'STAT']], wiz.priority)}</select></div>
      <div class="field"><label for="fixative">Fixative</label><select id="fixative">${options(meta.requestFixatives.map(([c, n]) => [c, n]), wiz.fixative)}</select></div>
      <div class="field"><label for="tdisp">Tissue disposition (for the tracking sheet)</label><select id="tdisp">${options(dispOptions(meta), wiz.tissueDisp || '')}</select></div>
      <div class="field"><span class="lbl">Due date</span><div class="ro" id="duepreview">${dueText(meta, def, wiz.priority)}</div></div>
      <div class="field full"><span class="lbl">Work areas</span>
        <div class="checks" id="areas">${allAreas.map((a) => `<label><input type="checkbox" value="${a.code}" ${wiz.areas.includes(a.code) ? 'checked' : ''}> ${esc(a.name)}</label>`).join('')}</div></div>
      <div class="field full"><span class="lbl">Study (needed for necropsy data)</span>
        <div class="checks" id="smode">
          <label><input type="radio" name="smode" value="none" ${wiz.study.mode === 'none' ? 'checked' : ''}> No study</label>
          <label><input type="radio" name="smode" value="existing" ${wiz.study.mode === 'existing' ? 'checked' : ''} ${studies.length ? '' : 'disabled'}> Existing study</label>
          <label><input type="radio" name="smode" value="new" ${wiz.study.mode === 'new' ? 'checked' : ''}> New study</label>
        </div></div>
      <div class="field" data-smode="existing"><label for="sid">Study</label><select id="sid">${options(studies.map((s) => [s.id, `${s.zap}  ${s.title}`]), wiz.study.studyId, { blank: 'Choose a study' })}</select></div>
      <div class="field" data-smode="new"><label for="szap">ZAP# (leave blank to number it)</label><input id="szap" value="${esc(wiz.study.zap)}" placeholder="e.g. ZAP2240"></div>
      <div class="field" data-smode="new"><label for="stitle">Study title</label><input id="stitle" value="${esc(wiz.study.title)}" maxlength="300"></div>
      <div class="field" data-smode="new"><label for="sacuc">ACUC protocol</label><input id="sacuc" value="${esc(wiz.study.acuc)}" maxlength="50"></div>
      <div class="field" data-smode="new"><label for="sprot">Necropsy protocol</label><select id="sprot">${options(meta.protocols.necropsy.filter((p) => !p.obsolete).map((p) => [p.id, `${p.name}${p.approved ? '' : ' (not approved)'}`]), wiz.study.necropsyProtocolId)}</select></div>
      <div class="field" data-smode="new"><label for="strim">Trim protocol (blocks)</label><select id="strim">${options(meta.protocols.trim.filter((p) => !p.obsolete).map((p) => [p.id, `${p.name}${p.approved ? '' : ' (not approved)'}`]), wiz.study.trimProtocolId, { blank: 'None' })}</select></div>
    </form>
    ${meta.species[wiz.species]?.restricted ? '<p class="note info">Human, PDX and organoid material: only coded IDs are stored, and these records are marked restricted.</p>' : ''}
    <section class="panel section" id="animalsbox">
      <div class="row"><h2 style="margin:0">Animal list</h2><span class="small muted">optional</span><span class="spacer"></span>
        <button class="btn small quiet" type="button" id="altemplate">Download the template (.xlsx)</button>
        <label class="btn small" for="alfile" style="cursor:pointer">Read the investigator's spreadsheet</label><input type="file" id="alfile" accept=".xlsx,.xls,.csv,.txt" hidden></div>
      <p class="small muted" style="margin:6px 0 0">One line per animal: ID, group, sex, strain, genotype, date of birth, cage, treatment, priority and notes. Excel (.xlsx or .xls) or CSV; the investigator's own layout is fine if it has an animal ID column. The request then has one MHL number per animal, in the list's order, each with its details; the groups become the study's groups.</p>
      <div id="alpreview"></div>
    </section>
    <div class="actions"><button class="btn quiet" type="button" id="back">Back</button><button class="btn" type="button" id="next">Continue to stains</button></div>`;
  wireDuePreview(meta, def);
  const showStudy = () => {
    const mode = $('input[name="smode"]:checked', box)?.value || 'none';
    $$('[data-smode]', box).forEach((el) => { el.hidden = el.dataset.smode !== mode; });
  };
  $$('input[name="smode"]', box).forEach((r) => r.addEventListener('change', showStudy));
  showStudy();
  const read = () => {
    const newType = $('#type').value;
    const typeChanged = newType !== wiz.type;
    const n = wiz.animals ? wiz.animals.length : Math.max(1, Math.min(500, parseInt($('#n').value, 10) || 1));
    if (typeChanged || n !== wiz.n) wiz.lines = null;
    if (wiz.animals || n !== wiz.n) wiz.nAuto = false;   // set by an animal list or typed: no longer follows the phase
    wiz.areas = typeChanged ? [...meta.requestTypes[newType].areas] : $$('#areas input:checked', box).map((i) => i.value);
    Object.assign(wiz, { type: newType, n, species: $('#species').value, priority: $('#priority').value, fixative: $('#fixative').value, tissueDisp: $('#tdisp').value });
    wiz.study = { mode: $('input[name="smode"]:checked', box)?.value || 'none', studyId: $('#sid').value, zap: $('#szap').value.trim(), title: $('#stitle').value.trim(), acuc: $('#sacuc').value.trim(),
      necropsyProtocolId: Number($('#sprot').value), trimProtocolId: $('#strim').value ? Number($('#strim').value) : '' };
    // A new type: stains filled in from the estimate are filled in again as it priced them; stains chosen by hand stay,
    // with where they are done (material, add-on, H&E) reset for the new type.
    if (typeChanged) {
      if (wiz.ihcSource && ihcUntouched()) fillFromEstimate(wiz.ihcSource, newType);
      else { const d = blankIhc(newType); wiz.ihc = { ...wiz.ihc, sampleType: d.sampleType, addOn: d.addOn, he: d.he }; wiz.ihcLines = []; }
    }
  };
  $('#type').addEventListener('change', () => { read(); renderIntake(app); });
  $('#species').addEventListener('change', () => { read(); renderIntake(app); });
  wireAnimalList(app, box, meta, read);
  $('#back').addEventListener('click', () => { wiz = null; renderIntake(app); });
  $('#next').addEventListener('click', () => {
    read();
    if (wiz.study.mode === 'existing' && !wiz.study.studyId) return alert('Choose the study, or pick "No study".');
    if (wiz.animalParse && !wiz.animals) return alert(wiz.animalParse.problems.length ? 'The animal list has problems to put right first, or remove it.' : 'Use the animal list (or remove it) before going on.');
    wiz.step = 2; renderIntake(app);
    return undefined;
  });
}

// Step 2 of a follow-on: the work, and which of the first request's MHL numbers it is on. Species, fixative and study
// are the first request's; there is no animal list (no new MHL numbers).
async function stepFollowOn(app, box, meta) {
  const fo = wiz.followOf;
  const def = meta.requestTypes[wiz.type];
  const allAreas = meta.areas.filter((a) => a.code !== 'ENTRY' && a.code !== 'QC-PA');
  const picked = new Set(wiz.pick);
  box.innerHTML = `
    <form class="form" id="details">
      <div class="field"><span class="lbl">Investigator</span><div class="ro">${esc(wiz.nas.requester.last)}${wiz.nas.requester.first ? `, ${esc(wiz.nas.requester.first)}` : ''}<span class="src">from NAS</span></div></div>
      <div class="field"><span class="lbl">NAS# and project</span><div class="ro">${esc(wiz.nas.number)}, ${esc(wiz.nas.project || 'no project')}<span class="src">from NAS</span></div></div>
      <div class="field"><span class="lbl">Follow-on to</span><div class="ro"><a class="idtxt" href="#/request/${fo.base.id}">${esc(fo.base.number)}</a> ${esc(fo.base.typeName)}${fo.followOns.length ? `<span class="src">follow-ons so far: ${fo.followOns.map((x) => esc(x.number)).join(', ')}</span>` : ''}</div></div>
      <div class="field"><span class="lbl">Request number</span><div class="ro code">${esc(fo.number)}<span class="src">the next letter</span></div></div>
      <div class="field"><label for="type">Request type</label><select id="type">${options(Object.entries(meta.requestTypes).map(([k, v]) => [k, v.name]), wiz.type)}</select></div>
      <div class="field"><label for="priority">Priority</label><select id="priority">${options([['R', 'Routine'], ['P', 'Priority'], ['S', 'STAT']], wiz.priority)}</select></div>
      <div class="field"><span class="lbl">Species or material</span><div class="ro">${esc(meta.species[wiz.species]?.name || wiz.species)}<span class="src">from ${esc(fo.base.number)}</span></div></div>
      <div class="field"><span class="lbl">Study</span><div class="ro">${fo.base.study ? `<a href="#/study/${fo.base.study.id}">${esc(fo.base.study.zap)}</a> ${esc(fo.base.study.title)}` : 'None'}<span class="src">from ${esc(fo.base.number)}</span></div></div>
      <div class="field"><label for="tdisp">Tissue disposition (for the tracking sheet)</label><select id="tdisp">${options(dispOptions(meta), wiz.tissueDisp || '')}</select></div>
      <div class="field"><span class="lbl">Due date</span><div class="ro" id="duepreview">${dueText(meta, def, wiz.priority)}</div></div>
      <div class="field full"><span class="lbl">Work areas</span>
        <div class="checks" id="areas">${allAreas.map((a) => `<label><input type="checkbox" value="${a.code}" ${wiz.areas.includes(a.code) ? 'checked' : ''}> ${esc(a.name)}</label>`).join('')}</div>
        <span class="small muted">The material is already at MHL: untick Necropsy, Trimming and Embedding unless this request does them (say, blocks from tissue kept in formalin).</span></div>
    </form>
    <section class="panel section">
      <div class="row"><h2 style="margin:0">MHL numbers</h2><span class="small muted" id="fopicked"></span><span class="spacer"></span>
        <button class="btn small quiet" type="button" id="foall">All</button><button class="btn small quiet" type="button" id="fonone">None</button></div>
      <p class="small muted" style="margin:6px 0 8px">The follow-on is on these MHL numbers of ${esc(fo.base.number)}: each keeps its number, animal, group, necropsy and blocks, and is tracked and charged on ${esc(fo.number)} for the new work.</p>
      <div class="scroll-x" style="max-height:420px;overflow:auto"><table class="t"><thead><tr><th></th><th>MHL#</th><th>ID</th><th>Group</th><th>Necropsy</th><th>Where on ${esc(fo.base.number)}</th></tr></thead>
        <tbody>${fo.subjects.map((x) => `<tr><td class="mid"><input type="checkbox" class="fopick" value="${x.id}" ${picked.has(x.id) ? 'checked' : ''} aria-label="Include ${esc(x.phl)}"></td>
          <td class="code">${esc(x.phl)}</td><td>${esc(x.label)}</td><td>${esc(x.groupCode)}${x.sex ? ` (${esc(x.sex)})` : ''}</td>
          <td class="small">${x.necropsy === 'APPROVED' ? 'Approved' : x.necropsy === 'DRAFT' ? 'Draft' : ''}</td><td class="small">${esc(meta.areas.find((a) => a.code === x.area)?.name || x.area || '')}</td></tr>`).join('')}</tbody></table></div>
    </section>
    <div class="actions"><button class="btn quiet" type="button" id="back">Back</button><button class="btn" type="button" id="next">Continue to stains</button></div>`;
  wireDuePreview(meta, def);
  const count = () => { const k = $$('.fopick:checked', box).length; $('#fopicked').textContent = `${k} of ${fo.subjects.length} chosen`; };
  $$('.fopick', box).forEach((c) => c.addEventListener('change', count));
  $('#foall').addEventListener('click', () => { $$('.fopick', box).forEach((c) => { c.checked = true; }); count(); });
  $('#fonone').addEventListener('click', () => { $$('.fopick', box).forEach((c) => { c.checked = false; }); count(); });
  count();
  const read = () => {
    const newType = $('#type').value;
    const typeChanged = newType !== wiz.type;
    const pick = $$('.fopick:checked', box).map((c) => Number(c.value));
    if (typeChanged || pick.length !== wiz.n) wiz.lines = null;
    wiz.areas = typeChanged ? [...meta.requestTypes[newType].areas] : $$('#areas input:checked', box).map((i) => i.value);
    Object.assign(wiz, { type: newType, pick, n: Math.max(1, pick.length), priority: $('#priority').value, tissueDisp: $('#tdisp').value });
    if (typeChanged) {
      wiz.foIhcMode = '';
      if (wiz.ihcSource && ihcUntouched()) fillFromEstimate(wiz.ihcSource, newType);
      else { const d = blankIhc(newType); wiz.ihc = { ...wiz.ihc, sampleType: d.sampleType, addOn: d.addOn, he: d.he }; wiz.ihcLines = []; }
    }
  };
  $('#type').addEventListener('change', () => { read(); renderIntake(app); });
  $('#back').addEventListener('click', () => { read(); wiz = { step: 0, followOf: fo, pick: wiz.pick }; renderIntake(app); });
  $('#next').addEventListener('click', () => {
    read();
    if (!wiz.pick.length) return alert(`Choose at least one MHL number of ${fo.base.number}.`);
    wiz.step = 2; renderIntake(app);
    return undefined;
  });
}

// ---------- animal list ----------
// The investigator's spreadsheet: read in the browser, checked with the same rules the core applies, shown, and used
// only when the person says so. Changing the species or the study checks it again.
function wireAnimalList(app, box, meta, readForm) {
  const necropsy = () => wiz.areas.includes('NECRO');
  const formSpecies = () => $('#species').value;
  const studyMode = () => $('input[name="smode"]:checked', box)?.value || 'none';
  const studyGroups = async () => {
    const sid = $('#sid').value;
    if (studyMode() !== 'existing' || !sid) return null;
    return (await api('GET', `/api/studies/${sid}`)).study.groups.map((g) => ({ code: g.code, sex: g.sex }));
  };
  const parse = async () => {
    const src = wiz?.animalSource;
    if (!src) return;
    const pick = src.candidates[src.pick] || { sheet: src.sheets[0], header: null };
    wiz.animalParse = ANIMALS.parseAnimalList(pick.sheet.grid, { header: pick.header, phi: ANIMALS.phiSpecies(formSpecies()), groups: await studyGroups(), study: studyMode() !== 'none',
      expected: startN(), today: meta.today, necropsy: necropsy(), date1904: !!pick.sheet.date1904 });
    // A list already in use follows its new check; one that now has problems is taken out of use.
    if (wiz.animals) wiz.animals = wiz.animalParse.problems.length ? null : ANIMALS.forRequest(wiz.animalParse.animals);
  };
  const draw = () => {
    const out = $('#alpreview');
    if (!wiz || !out) return;   // the page has moved on
    const p = wiz.animalParse; const src = wiz.animalSource;
    if (!p) { out.innerHTML = ''; return; }
    const sheetName = src.candidates[src.pick]?.sheet.name || src.sheets[0]?.name || '';
    const shown = p.animals.slice(0, ANIMALS.MAX_ANIMALS);
    const s = p.summary;
    const cols = ANIMALS.COLUMNS.filter((c) => p.columns.includes(c.key));
    const sexText = [s.female && `${s.female} F`, s.male && `${s.male} M`, s.noSex && `${s.noSex} no sex`].filter(Boolean).join(', ');
    out.innerHTML = `
      ${src.candidates.length > 1 ? `<div class="row section" style="margin-bottom:0"><label class="small muted" for="alsheet">Sheet</label><select id="alsheet" class="inp" style="width:auto">${options(src.candidates.map((c, i) => [i, `${c.sheet.name} (${c.header.score} columns recognized)`]), src.pick)}</select><span class="small muted">More than one sheet looks like an animal list.</span></div>` : ''}
      <p class="section" style="margin-bottom:6px"><strong>${esc(src.fileName)}</strong>${src.sheets.length > 1 ? `, sheet “${esc(sheetName)}”` : ''}${p.header ? `, headings on line ${p.header.row}` : ''}:
        <strong>${s.count} animal${s.count === 1 ? '' : 's'}</strong>${sexText ? ` (${sexText})` : ''}${s.groups.length ? `; ${s.groups.map((g) => `${esc(g.code)} ${g.n}`).join(', ')}` : ''}${s.stat ? `; ${s.stat} STAT` : ''}.</p>
      ${p.problems.length ? `<div class="note"><strong>Put these right in the spreadsheet and read it again:</strong><ul class="assume" style="color:inherit">${p.problems.slice(0, 15).map((x) => `<li>${esc(x)}</li>`).join('')}${p.problems.length > 15 ? `<li>and ${p.problems.length - 15} more</li>` : ''}</ul></div>` : ''}
      ${p.used.length ? `<p class="small muted" style="margin:0 0 4px">Read: ${p.used.map((u) => `${esc(u.title)}${u.header.toLowerCase() !== u.title.toLowerCase() ? ` from “${esc(u.header)}”` : ''}`).join(', ')}.</p>` : ''}
      ${p.warnings.length ? `<ul class="assume">${p.warnings.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
      ${wiz.study.mode !== 'none' && s.groups.length ? `<p class="small muted">${wiz.study.mode === 'new' ? 'The new study gets these groups' : 'Groups the study does not have are added to it'}, with the treatment given for each.</p>` : ''}
      ${p.animals.length ? `<div class="scroll-x" style="max-height:420px;overflow:auto;margin-top:8px"><table class="t">
        <thead><tr><th class="n">Line</th>${cols.map((c) => `<th>${esc(c.title)}</th>`).join('')}<th></th></tr></thead>
        <tbody>${shown.map((a) => `<tr class="${a.problems.length ? 'bad-row' : ''}"><td class="n small muted">${a.row}</td>
          ${cols.map((c) => `<td class="${c.key === 'label' ? 'code' : 'small'}">${esc(c.key === 'priority' ? (a.priority === 'S' ? 'STAT' : a.priority === 'P' ? 'Priority' : '') : c.key === 'dob' && /^\d{4}-\d\d-\d\d$/.test(a.dob) ? fmtDate(a.dob) : a[c.key])}</td>`).join('')}
          <td class="small">${a.problems.map((x) => `<span class="fitnote">${esc(x)}</span>`).join('<br>')}</td></tr>`).join('')}</tbody></table></div>` : ''}
      <div class="actions">
        ${wiz.animals ? `<span class="badge complete">In use: ${wiz.animals.length} MHL numbers from this list</span>` : `<button class="btn" type="button" id="aluse" ${p.problems.length || !p.animals.length ? 'disabled' : ''}>Use these ${s.count} animals</button>`}
        <button class="btn quiet" type="button" id="alclear">Remove the list</button></div>`;
    $('#aluse')?.addEventListener('click', () => {
      readForm();
      wiz.animals = ANIMALS.forRequest(wiz.animalParse.animals);
      wiz.animalFile = wiz.animalSource.fileName;
      if (wiz.n !== wiz.animals.length) wiz.lines = null;
      wiz.n = wiz.animals.length;
      toast(`${wiz.n} animals from ${wiz.animalFile}: the request will have ${wiz.n} MHL numbers`);
      renderIntake(app);
    });
    $('#alclear').addEventListener('click', () => {
      readForm();
      const hadList = !!wiz.animals;
      Object.assign(wiz, { animalSource: null, animalParse: null, animals: null, animalFile: '' });
      if (hadList) { wiz.n = startN(); wiz.nAuto = true; wiz.lines = null; }   // back to the phase's (or NAS request's) number
      renderIntake(app);
    });
    $('#alsheet')?.addEventListener('change', async (e) => { wiz.animalSource.pick = Number(e.target.value); wiz.animals = null; await parse(); draw(); });
  };
  $('#alfile').addEventListener('change', async (e) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    try {
      if (f.size > 10 * 1024 * 1024) throw new Error('That file is larger than 10 MB; an animal list should be much smaller.');
      const { sheets } = await readSheets(new Uint8Array(await f.arrayBuffer()), f.name, { fillMerged: true });
      readForm();
      if (wiz.animals) { wiz.n = startN(); wiz.nAuto = true; wiz.lines = null; }
      Object.assign(wiz, { animals: null, animalFile: '' });
      wiz.animalSource = { fileName: f.name, sheets, candidates: ANIMALS.sheetCandidates(sheets), pick: 0 };
      await parse();
      draw();
    } catch (err) { toast(`Could not read ${f.name}: ${err.message}`, 'error'); }
  });
  $('#altemplate').addEventListener('click', async (e) => act(e.currentTarget, async () => {
    readForm();
    const groups = ((await studyGroups()) || []).map((g) => g.code);
    const study = wiz.study.mode === 'existing' && wiz.study.studyId ? (await api('GET', `/api/studies/${wiz.study.studyId}`)).study.zap : wiz.study.mode === 'new' ? (wiz.study.zap || 'New study') : '';
    const bytes = writeXlsx(ANIMALS.templateSheets({ investigator: [wiz.nas.requester.last, wiz.nas.requester.first].filter(Boolean).join(', '), nasNumber: wiz.nas.number, study,
      speciesName: meta.species[wiz.species]?.name || '', expected: wiz.n, groups, phi: ANIMALS.phiSpecies(wiz.species) }));
    const name = `MHL-animal-list-NAS-${wiz.nas.number}.xlsx`;
    saveFile(name, XLSX_TYPE, bytes);
    return name;
  }, (name) => `Downloaded ${name}`));
  // Checked again for the species and study now on the form.
  $$('input[name="smode"], #sid', box).forEach((el) => el.addEventListener('change', async () => { if (!wiz.animalSource) return; readForm(); await parse(); draw(); }));
  if (wiz.animalSource) parse().then(draw).catch(() => {});
}

// ---------- stains and IHC ----------
// For an IHC, RNAscope or multiplex request this is where the antibodies are chosen. For a necropsy or histology
// request it adds stains on the blocks the request makes (an "add-on", so no extra trimming or embedding is estimated).
function blankIhc(type) {
  const molec = isIhcType(type);
  return { tissue: '', sampleType: molec ? TYPES[type].sample || 'BLOCK' : 'BLOCK', addOn: !molec, he: { on: molec, perBlock: 1 }, unstained: { on: false, perBlock: 1 },
    scan: { x20: false, x40: false }, stains: [], notes: '', reagentAtCost: true };
}
const ihcChosen = (ihc) => ihc.stains.length > 0 || (ihc.addOn ? false : ihc.he.on) || ihc.unstained.on;
const ihcPayload = (ihc) => ({ ...ihc, he: ihc.addOn ? { on: false, perBlock: 1 } : ihc.he, stains: ihc.stains.map(({ view, ...s }) => s) });
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
function antibodyLine(a) {
  const ab = a.antibody || {};
  const na = (x) => (x && x !== 'Not applicable' ? x : '');
  const bits = [ab.clone ? `clone ${ab.clone}` : ab.cloneNotApplicable ? 'clone N/A' : '', [na(ab.host), na(ab.clonality)].filter(Boolean).join(' ').toLowerCase(), ab.isotype, ab.conjugate && `${ab.conjugate.toLowerCase()}-conjugated`].filter(Boolean);
  return bits.length ? bits.join(', ') : ab.several ? 'several antibodies; see the assay' : 'clone and host not recorded';
}

async function stepIhc(app, box, meta) {
  const ihc = wiz.ihc;
  // The estimate's IHC orders this request can start from; with more than one, staff choose which goes to the bench.
  const choices = orderChoices();
  const names = new Map();
  if (choices.length > 1) {
    await Promise.all([...new Set(choices.flatMap((c) => (c.order.stains || []).map((x) => x.assayId).filter(Boolean)))].map(async (id) => {
      try { names.set(id, (await api('GET', `/api/ihc/assays/${id}`)).assay.name); } catch { names.set(id, `#${id}`); }
    }));
  }
  const choiceLabel = (c) => `${c.order.tissue ? `${c.order.tissue}: ` : ''}${(c.order.stains || []).map((x) => (x.assayId ? names.get(x.assayId) : x.newAntibody?.name) || 'a stain').join(', ') || 'no stains'}${c.order.blocks ? ` on ${c.order.blocks} blocks` : ''}${(wiz.nas.estimatePhases || []).length > 1 ? ` (${c.phase})` : ''}`;
  const byType = wiz.phase === '(type)';
  const src = wiz.ihcSource;
  // Stains filled in from an estimate arrive without their catalog details; fetch them to show.
  await Promise.all(ihc.stains.filter((x) => x.assayId && !x.view).map(async (x) => { try { x.view = (await api('GET', `/api/ihc/assays/${x.assayId}`)).assay; } catch { x.view = { name: `#${x.assayId}`, kind: 'IHC' }; } }));
  // On the blocks of a follow-on (already made), or for an IHC request, the material and H&E are chosen here; otherwise the
  // stains are an add-on on the blocks this request makes.
  const existing = onExistingBlocks();
  // Set once each time a follow-on moves between the two (choices made on this step are then kept): existing blocks with
  // no H&E unless asked for (they have one), or an add-on on the blocks it makes.
  const mode = !wiz.followOf ? '' : existing ? 'existing' : isIhcType(wiz.type) ? 'molec' : 'addon';
  if (mode && wiz.foIhcMode !== mode) {
    if (mode === 'existing') { ihc.addOn = false; if (ihc.sampleType === 'FIXED') ihc.sampleType = 'BLOCK'; if (!wiz.ihcSource) ihc.he = { on: false, perBlock: ihc.he.perBlock || 1 }; }
    if (mode === 'addon') { ihc.addOn = true; ihc.sampleType = 'BLOCK'; }
    wiz.foIhcMode = mode;
  }
  const molec = isIhcType(wiz.type) || existing;
  const species = { MOUSE: 'Mouse', RAT: 'Rat', HUMAN: 'Human', PDX: 'PDX', ORGANOID: 'Organoid', DOG: 'Canine', MUSXDOG: 'Canine' }[wiz.species] || 'Other';
  const fixative = meta.requestFixatives.find(([c]) => c === wiz.fixative)?.[2] || 'Other';
  let pending = [];
  box.innerHTML = `
    <p class="muted">${existing ? `Stains on the blocks the ${wiz.n} MHL numbers of ${esc(wiz.followOf.base.number)} already have (chosen on the previous step); the first slide from each block is estimated as a new section.`
      : molec ? 'Choose the antibodies, probes or panels for this request from the MHL IHC catalog, with what is done on each block.'
      : 'Optional. Add IHC or special stains on the blocks this request makes; leave it empty if none are needed. These slides are estimated as extra sections from the same blocks.'}
      Each of the ${wiz.n} MHL numbers gets every stain chosen here; the IHC team can leave MHL numbers out on the worksheet.</p>
    ${src ? `<div class="note info">${ihcUntouched() ? 'Filled in from' : `In place of the IHC order (${esc(orderLabel(src.order))}) on`} estimate ${esc(wiz.nas.estimateLabel || '')}${(wiz.nas.estimatePhases || []).length > 1 ? ` (phase “${esc(src.phase)}”)` : ''}.
      ${byType ? 'The estimate step starts from the usual lines for the request type, so these stains are added to them.' : 'On the estimate step these stains take the place of the lines the estimate priced for that order, so nothing is counted twice; change them here if the work has changed.'}
      ${ihcUntouched() ? '' : ' <button class="btn small quiet" type="button" id="irefill">Use the estimate\'s stains again</button>'}${src.order.blocks && src.order.blocks !== wiz.n ? ` The estimate priced them on ${src.order.blocks} blocks; this request stains one block per MHL number (${wiz.n}).` : ''}
      ${choices.length > 1 ? `<div class="row" style="margin-top:6px"><label for="iorder" class="small">The estimate has ${choices.length} IHC orders; a request sends one to the bench:</label>
        <select id="iorder" class="inp" style="width:auto;max-width:100%">${options(choices.map((c, i) => [i, choiceLabel(c)]), Math.max(0, choices.findIndex((c) => sameChoice(c, src))))}</select></div>
        <p class="small" style="margin:4px 0 0">The others stay on the estimate step as the estimate priced them; choose one here instead if it is the one to stain.</p>` : ''}</div>` : ''}
    <div class="split wide-left">
      <div>
        <form class="form" id="ihcform" onsubmit="return false">
          <div class="field"><label for="itissue">Organ or tissue</label><input id="itissue" list="iorgans" value="${esc(ihc.tissue)}" maxlength="60" placeholder="e.g. Lungs, tumor"></div>
          ${molec ? `<div class="field"><label for="itype">Material received</label><select id="itype">${options(meta.ihc.sampleTypes, ihc.sampleType)}</select></div>
            <div class="field"><label><input type="checkbox" id="ihe" ${ihc.he.on ? 'checked' : ''}> H&E slides per block</label><input id="ihen" type="number" min="1" max="10" value="${ihc.he.perBlock}" aria-label="H&E slides per block"></div>` : ''}
          <div class="field"><label><input type="checkbox" id="iun" ${ihc.unstained.on ? 'checked' : ''}> Unstained slides per block</label><input id="iunn" type="number" min="1" max="20" value="${ihc.unstained.perBlock}" aria-label="Unstained slides per block"></div>
          <div class="field"><span class="lbl">Scan the stained slides</span><div class="checks"><label><input type="checkbox" id="ix20" ${ihc.scan.x20 ? 'checked' : ''}> 20x</label><label><input type="checkbox" id="ix40" ${ihc.scan.x40 ? 'checked' : ''}> 40x</label></div></div>
          <div class="field full"><label><input type="checkbox" id="ireag" ${ihc.reagentAtCost !== false ? 'checked' : ''}> Charge antibodies at cost (${esc(meta.ihc.reagentCode)}): ${meta.ihc.perSlideUl} µL a slide at the catalog dilution × the cost per µL on the price sheet</label></div>
        </form>
        <datalist id="iorgans">${meta.pathology.organs.map((o) => `<option value="${esc(o)}">`).join('')}</datalist>
        <h3 class="section">Find an antibody or RNAscope probe</h3>
        <div class="picker" style="max-width:none;margin-top:0"><input id="ifind" placeholder="Target, clone, probe or catalog number, e.g. CD8, F4/80, RAM34, ab101500, RNAscope Mm-Cd8a" autocomplete="off" aria-label="Search the IHC catalog"></div>
        <p class="small muted">Protocols validated for ${esc(species.toLowerCase())} tissue in ${esc(fixative)} come first. Clone and host come from the catalog text and may be missing; the assay page has the full protocol.</p>
        <div id="ifound" aria-live="polite"></div>
        <details class="section"><summary><strong>The antibody is not in the catalog</strong></summary>
          <form class="form section" id="inew" style="grid-template-columns:1fr 1fr">
            <div class="field"><label for="inn">Target</label><input id="inn" maxlength="120" required></div>
            <div class="field"><label for="inl">Clone</label><input id="inl" maxlength="40"></div>
            <div class="field"><label for="inm">Manufacturer</label><input id="inm" maxlength="120" required></div>
            <div class="field"><label for="inc">Catalog number</label><input id="inc" maxlength="60"></div>
            <div class="field"><label for="inh">Host and clonality</label><input id="inh" maxlength="60" placeholder="e.g. Rabbit monoclonal"></div>
            <div class="field"><label><input type="checkbox" id="ins"> The investigator supplies it</label></div>
            <div class="full"><button class="btn quiet" type="submit">Add new antibody</button></div>
          </form>
        </details>
      </div>
      <div>
        <h3>Stains on each block</h3>
        <div id="ichosen"></div>
        <p class="small" style="margin:6px 0 0"><button class="btn small quiet" type="button" id="imx">Build a multiplex…</button> <span class="muted">Combine the antibodies and RNAscope probes chosen into one stain on one slide.</span></p>
        <h3 class="section">What this adds to the estimate</h3>
        <div id="iest"><p class="small muted">Nothing yet.</p></div>
        <div class="field section"><label for="inotes">Notes for the IHC team</label><textarea id="inotes" maxlength="2000">${esc(ihc.notes)}</textarea></div>
      </div>
    </div>
    <div id="imxbox" class="section"></div>
    <div class="actions"><button class="btn quiet" type="button" id="back">Back</button>${ihcChosen(ihc) ? '' : '<button class="btn quiet" type="button" id="skip">No stains</button>'}<button class="btn" type="button" id="next">Continue to estimate</button></div>`;

  const read = () => {
    ihc.tissue = $('#itissue').value.trim();
    if (molec) { ihc.sampleType = $('#itype').value; ihc.he = { on: $('#ihe').checked, perBlock: Math.max(1, Math.min(10, parseInt($('#ihen').value, 10) || 1)) }; }
    ihc.unstained = { on: $('#iun').checked, perBlock: Math.max(1, Math.min(20, parseInt($('#iunn').value, 10) || 1)) };
    ihc.scan = { x20: $('#ix20').checked, x40: $('#ix40').checked };
    ihc.reagentAtCost = $('#ireag').checked;
    ihc.notes = $('#inotes').value.trim();
  };
  const refreshEstimate = async () => {
    read();
    const res = await computeIhcLines();
    if (!res) { $('#iest').innerHTML = '<p class="small muted">Nothing yet.</p>'; return; }
    $('#iest').innerHTML = `<table class="t"><tbody>${res.estimate.lines.map((l) => `<tr><td class="code">${esc(l.code)}</td><td>${esc(l.description)}${l.note ? `<br><span class="small muted">${esc(l.note)}</span>` : ''}</td><td class="n">${l.units}</td><td class="n">${l.amount == null ? '<span class="badge warn">not priced</span>' : money(l.amount)}</td></tr>`).join('')}
      <tr class="total"><td colspan="3">IHC and stains</td><td class="n">${money(res.estimate.total)}</td></tr></tbody></table>
      ${res.estimate.assumptions.map((x) => `<p class="small muted">${esc(x)}</p>`).join('')}
      ${res.warnings.map((x) => `<p class="note">${esc(x)}</p>`).join('')}`;
  };
  const drawChosen = () => {
    $('#ichosen').innerHTML = ihc.stains.length ? `<table class="t"><tbody>${ihc.stains.map((s, i) => {
      const v = s.view || {};
      const fluor = v.kind === 'Opal' || v.kind === 'IF' || v.chromogen === 'Fluorescent';
      return `<tr><td>${s.newAntibody ? `<strong>${esc(s.newAntibody.name)}</strong> <span class="badge warn">not in catalog</span><br><span class="small muted">${esc([s.newAntibody.host, s.newAntibody.manufacturer, s.newAntibody.catalog].filter(Boolean).join(', '))}</span>`
        : `<strong>${esc(v.name)}</strong> ${kindBadge(v)} <a class="small" href="#/molecular/assay/${s.assayId}" target="_blank" rel="noopener">#${s.assayId}</a><br><span class="small muted">${esc(antibodyLine(v))}</span>
          <br><span class="small muted">${esc(clip([`${v.manufacturer} ${v.catalog}`.trim(), v.dilution, v.platform].filter(Boolean).join(' · '), 120))}</span>${v.fit?.length ? `<br><span class="small fitnote">${esc(v.fit.join('; '))}</span>` : ''}`}</td>
        <td>${s.newAntibody || fluor ? '' : `<select data-chrom="${i}" aria-label="Chromogen">${options([['DAB', 'DAB'], ['Red', 'Red']], s.chromogen)}</select>`}</td>
        <td class="mid"><button class="btn small quiet" type="button" data-unpick="${i}">Remove</button></td></tr>`;
    }).join('')}</tbody></table>` : '<p class="empty" style="padding:10px 0">No stains chosen.</p>';
    $$('[data-unpick]', box).forEach((b) => b.addEventListener('click', () => { ihc.stains.splice(Number(b.dataset.unpick), 1); drawChosen(); search(); refreshEstimate(); }));
    $$('[data-chrom]', box).forEach((sel) => sel.addEventListener('change', () => { ihc.stains[Number(sel.dataset.chrom)].chromogen = sel.value; }));
  };
  const search = async () => {
    const q = $('#ifind').value.trim();
    if (!q) { $('#ifound').innerHTML = '<p class="small muted">Type to search, for example CD3, Ki-67, GFP, Opal or a clone such as MECA-32.</p>'; return; }
    const types = molec ? ihc.sampleType : 'BLOCK';
    const res = await api('GET', `/api/ihc/assays?q=${encodeURIComponent(q)}&limit=20&fitSpecies=${encodeURIComponent(species)}&fitFixative=${encodeURIComponent(fixative)}&fitTypes=${types}`);
    pending = res.assays;
    const picked = new Set(ihc.stains.map((s) => s.assayId));
    $('#ifound').innerHTML = res.assays.length ? `<ul class="found-list">${res.assays.map((a, i) => `<li class="${a.fit.length || a.result === 'Failed' ? 'misfit' : ''}">
        <div><strong>${esc(a.name)}</strong> ${kindBadge(a)} <span class="small muted">#${a.id}</span> ${codingBadges(a, { showWorks: false })}<br><span class="small">${esc(antibodyLine(a))}</span>
          <br><span class="small muted">${esc(clip([`${a.manufacturer} ${a.catalog}`.trim(), a.species || 'species not recorded', a.fixative, a.dilution].filter(Boolean).join(' · '), 150))}</span>
          ${a.fit.length ? `<br><span class="small fitnote">${esc(a.fit.join('; '))}</span>` : ''}</div>
        <div>${picked.has(a.id) ? '<span class="badge complete">Added</span>' : `<button class="btn small ${a.fit.length ? 'quiet' : ''}" type="button" data-pick="${i}">Add</button>`}</div></li>`).join('')}</ul>
      ${res.total > res.assays.length ? `<p class="small muted">${res.total - res.assays.length} more; type more to narrow it down.</p>` : ''}`
      : `<p class="small muted">Nothing in the catalog matches “${esc(q)}”.</p>`;
    $$('[data-pick]', box).forEach((b) => b.addEventListener('click', () => {
      const a = pending[Number(b.dataset.pick)];
      ihc.stains.push({ assayId: a.id, chromogen: a.chromogen === 'Red' ? 'Red' : 'DAB', view: a });
      drawChosen(); search(); refreshEstimate();
    }));
  };
  let t = null;
  $('#ifind').addEventListener('input', () => { clearTimeout(t); t = setTimeout(search, 150); });
  $$('#ihcform input, #ihcform select', box).forEach((el) => el.addEventListener('change', () => { refreshEstimate(); if (el.id === 'itype') search(); }));
  $('#imx').addEventListener('click', () => {
    const picked = ihc.stains.filter((x) => x.assayId && x.view && !(x.view.plex > 1) && !x.view.components).map((x) => x.view);
    multiplexBuilder($('#imxbox'), { meta, picked, fit: { species, fixative, types: molec ? ihc.sampleType : 'BLOCK' }, askReplace: true,
      onCancel: () => { $('#imxbox').innerHTML = ''; },
      onCreated: (a, { replace, componentIds }) => {
        if (replace) ihc.stains = ihc.stains.filter((x) => !componentIds.includes(x.assayId));
        if (!ihc.stains.some((x) => x.assayId === a.id)) ihc.stains.push({ assayId: a.id, chromogen: a.chromogen === 'Red' ? 'Red' : 'DAB', view: a });
        $('#imxbox').innerHTML = ''; drawChosen(); search(); refreshEstimate();
      } });
    $('#imxbox').scrollIntoView({ block: 'start' });
  });
  $('#inew').addEventListener('submit', (e) => {
    e.preventDefault();
    const clone = $('#inl').value.trim();
    ihc.stains.push({ chromogen: 'DAB', newAntibody: { name: `${$('#inn').value.trim()}${clone ? ` (clone ${clone})` : ''}`, manufacturer: $('#inm').value.trim(), catalog: $('#inc').value.trim(),
      host: $('#inh').value.trim(), supplied: $('#ins').checked, notes: '' } });
    e.target.reset(); drawChosen(); refreshEstimate();
  });
  const leave = (to) => { read(); const key = JSON.stringify(ihcPayload(ihc)); if (key !== wiz.ihcKey) { wiz.ihcKey = key; wiz.lines = null; } wiz.step = to; renderIntake(app); };
  $('#irefill')?.addEventListener('click', () => {
    if (!window.confirm('Replace the stains on this step with those the estimate priced?')) return;
    read(); fillFromEstimate(wiz.ihcSource); wiz.lines = null; renderIntake(app);
  });
  $('#iorder')?.addEventListener('change', (e) => {
    read();
    const c = choices[Number(e.target.value)];
    if (!ihcUntouched() && !window.confirm('Replace the stains on this step with that IHC order\'s?')) { e.target.value = String(Math.max(0, choices.findIndex((x) => sameChoice(x, wiz.ihcSource)))); return; }
    fillFromEstimate(c); wiz.lines = null; renderIntake(app);
  });
  $('#back').addEventListener('click', () => leave(1));
  $('#skip')?.addEventListener('click', () => {
    wiz.ihc = { ...blankIhc(wiz.type), he: { on: false, perBlock: 1 } }; wiz.ihcLines = [];
    wiz.ihcKey = JSON.stringify(ihcPayload(wiz.ihc)); wiz.lines = null; wiz.step = 3; renderIntake(app);
  });
  $('#next').addEventListener('click', async (e) => { e.currentTarget.disabled = true; await refreshEstimate(); leave(3); });
  drawChosen();
  search();
  refreshEstimate();
}

// The NAS request as it is now: another request may have been made from it since the wizard started.
async function refreshNas() {
  try { wiz.nas = (await api('GET', `/api/nas/${wiz.nas.id}`)).nas; } catch { /* keep what we have; creating the request checks again */ }
}

async function stepEstimate(app, box, meta) {
  await refreshNas();
  const pl = await getPriceList();
  const catalog = loadCatalog(pl, { effectiveFrom: meta.priceList.pricingFrom });
  const phases = wiz.nas.estimatePhases || [];
  if (!wiz.lines) {
    // Where the lines start from: a phase of the estimate behind the NAS request, the NAS request's scope (if the type and
    // number of MHL numbers match it), or the request type's usual lines.
    const phase = phases.length > 1 && wiz.phase !== '(type)' ? phases.find((p) => p.name === wiz.phase) || null : null;
    // An estimate whose work was all off the price list has labor but no coded scope; it still starts from the estimate.
    const useScope = !phase && wiz.phase !== '(type)' && (wiz.nas.scope?.length > 0 || wiz.nas.scopeLabor?.length > 0) && (phases.length > 0 || (wiz.type === wiz.nas.type && wiz.n === wiz.nas.n));
    wiz.fromScope = phase ? 'phase' : !!useScope;
    // From an estimate, its work not on the price list comes as labor lines (HP009002) with what each was for.
    const labor = (phase ? phase.labor : useScope ? wiz.nas.scopeLabor : null) || [];
    const base = [...(phase ? phase.scope.map(([section, code, units]) => ({ section, code, units }))
      : useScope ? (wiz.nas.scope || []).map(([section, code, units]) => ({ section, code, units }))
      : meta.requestTypes[wiz.type].plan.map(([section, code, per]) => ({ section, code, units: per * wiz.n }))),
      ...labor.map((l) => ({ section: l.section, code: l.code, units: l.units, note: l.note }))];
    // Stains chosen in the previous step. From an estimate, they take the place of the lines the estimate's "Add IHC and
    // stains" made (which step 3 started from), and every other estimate line stays. Otherwise, for an IHC request they
    // replace the suggested lines, and for other requests they are added.
    const ihcLines = ihcChosen(wiz.ihc) ? wiz.ihcLines : [];
    const fromEstimate = !!wiz.nas.scopeFromEstimate && (!!phase || !!useScope);
    // The estimate's IHC orders in the lines started from, and the one step 3 holds (filled from it, or chosen instead of
    // it): only that order's lines are replaced; the others stay as the estimate priced them.
    const covered = fromEstimate ? orderChoices(phase ? phase.name : '') : [];
    const src = covered.find((c) => sameChoice(c, wiz.ihcSource)) || null;
    const start = requestStartLines({ base, estimateIhc: src ? src.lines : [], stainLines: ihcLines, fromEstimate, ihcRequest: isIhcType(wiz.type) });
    wiz.replacedIhc = start.replacedIhc;
    wiz.replacedLike = start.replacedLike;
    wiz.keptOrders = covered.filter((c) => !sameChoice(c, src) && c.lines.length);
    wiz.replacedScope = start.replacedBase && useScope ? base : null;
    if (!start.usedBase) wiz.fromScope = false;   // the stains replace the suggested lines, so no phase or scope was used
    else if (wiz.fromScope === true && phases.length === 1 && wiz.nas.scopeFromEstimate) { wiz.fromScope = 'phase'; wiz.phase = phases[0].name; }
    wiz.lines = start.lines;
  }
  const draw = () => {
    const lines = []; const problems = [];
    wiz.lines.forEach((l, i) => {
      try { lines.push({ ...l, i, ...estimateLine(catalog, { section: l.section, code: l.code, units: l.units, date: meta.today }) }); }
      catch (e) { problems.push(`${l.code}: ${e.message}`); lines.push({ ...l, i, description: pl.items.find((x) => x.code === l.code)?.description || '', amount: null, unitPrice: null }); }
    });
    const ok = lines.filter((l) => l.amount != null);
    // What is left of the NAS authorization after the estimates of the requests already made from it.
    const room = wiz.nas.usage.remaining;
    const others = wiz.nas.usage.requests;
    const sum = summarizeEstimate(ok, room, []);
    const groups = meta.sections.map((s) => [s.code, lines.filter((l) => l.section === s.code)]).filter(([, ls]) => ls.length);
    wiz.priced = ok; wiz.total = sum.total; wiz.problems = problems;
    box.innerHTML = `
      ${phases.length > 1 || ((wiz.nas.scope?.length || wiz.nas.scopeLabor?.length) && phases.length) ? `<div class="row" style="margin-bottom:8px"><label for="phasepick" class="small muted">Start from</label>
        <select id="phasepick" class="inp" style="width:auto">${options([...(phases.length > 1 ? phases.map((p) => [p.name, `Estimate ${wiz.nas.estimateLabel}: ${p.name}${others.some((r) => r.estimatePhase === p.name) ? ' (already used)' : ''}`]) : []),
          ...(wiz.nas.scope?.length || wiz.nas.scopeLabor?.length ? [['(scope)', phases.length > 1 ? `All phases of estimate ${wiz.nas.estimateLabel}` : `Estimate ${wiz.nas.estimateLabel}`]] : []), ['(type)', 'The usual lines for the request type']],
          wiz.fromScope === 'phase' ? wiz.phase : wiz.fromScope ? '(scope)' : '(type)')}</select></div>` : ''}
      <p class="muted">Suggested from ${wiz.fromScope === 'phase' ? `phase “${esc(wiz.phase)}” of estimate ${esc(wiz.nas.estimateLabel)}` : wiz.fromScope ? (wiz.nas.scopeFromEstimate ? `estimate ${esc(wiz.nas.estimateLabel)} (the scope of the NAS request)` : 'the scope in the NAS request') : 'the request type'}${ihcChosen(wiz.ihc) ? ', the stains chosen,' : ''} and ${wiz.n} MHL numbers, priced from the ${esc(pl.name)} list. Change units, remove lines or add codes. The total goes back to NAS as the initial cost estimate.</p>
      <div class="split wide-left">
        <div>
          <table class="t">
            <thead><tr><th>Code</th><th>Description</th><th class="n">Units</th><th class="n">Price</th><th class="n">Amount</th><th><span hidden>Remove</span></th></tr></thead>
            <tbody>
            ${groups.map(([s, ls]) => `<tr class="sec"><td colspan="6">${esc(sectionName(meta, s))}</td></tr>` + ls.map((l) => `
              <tr><td class="code">${esc(l.code)}</td><td>${esc(l.description)}${pl.items.find((x) => x.code === l.code)?.requiresDescription || l.note
                  ? `<br><input class="inp" data-note="${l.i}" maxlength="200" value="${esc(l.note || '')}" placeholder="What it is for (work not on the price list)" aria-label="What ${esc(l.code)} is for">` : ''}</td>
                <td class="n"><input class="units" id="u${l.i}" data-i="${l.i}" type="number" min="0.25" step="0.25" value="${l.units}" aria-label="Units for ${esc(l.code)}"></td>
                <td class="n">${l.unitPrice == null ? '<span class="badge warn">not priced</span>' : money(l.unitPrice)}</td>
                <td class="n">${l.amount == null ? '' : money(l.amount)}</td>
                <td><button class="btn small quiet" type="button" data-rm="${l.i}" aria-label="Remove ${esc(l.code)}">Remove</button></td></tr>`).join('')).join('')}
            <tr class="total"><td colspan="4">Estimate</td><td class="n">${money(sum.total)}</td><td></td></tr>
            </tbody>
          </table>
          <div class="picker">
            <input id="add" placeholder="Add a charge code: type a code or words, e.g. RNAscope, Opal, perfusion" autocomplete="off" aria-label="Add a charge code">
            <ul id="matches" hidden></ul>
          </div>
          ${problems.length ? `<p class="note">${problems.map(esc).join('<br>')}</p>` : ''}
          ${(() => { const left = wiz.fromScope === 'phase' ? phases.find((p) => p.name === wiz.phase)?.leftOut || [] : wiz.nas.scopeLeftOut || []; return left.length ? `<p class="note">Estimate ${esc(wiz.nas.estimateLabel)} also had work that cannot be charged with a priced code, so it is not above: ${left.map(esc).join('; ')}. Add it as labor (HP009002, per quarter hour) with what it is for, if it is still wanted.</p>` : ''; })()}
          ${(() => { const opt = wiz.fromScope === 'phase' ? phases.find((p) => p.name === wiz.phase)?.optional || [] : wiz.fromScope ? wiz.nas.scopeOptional || [] : []; return opt.length ? `<p class="note info">Optional on estimate ${esc(wiz.nas.estimateLabel)}, so not included: ${opt.map(esc).join('; ')}. Add the code if the investigator wants it.</p>` : ''; })()}
          ${wiz.replacedIhc ? `<p class="small muted">The estimate's IHC lines for ${esc(wiz.ihcSource?.order ? orderLabel(wiz.ihcSource.order) : 'the stains')} (${wiz.replacedIhc.map(([, code, units]) => `${esc(code)} × ${units}`).join(', ')}) ${ihcChosen(wiz.ihc) ? 'are replaced by the stains chosen on step 3' : 'are left out: no stains were chosen on step 3'}.${ihcChosen(wiz.ihc) && wiz.ihcSource?.order?.blocks && wiz.ihcSource.order.blocks !== wiz.n ? ` The estimate priced them on ${wiz.ihcSource.order.blocks} blocks; this request stains one block per MHL number (${wiz.n}), so they come to ${wiz.ihcSource.order.blocks < wiz.n ? 'more' : 'less'} than the estimate. Change the units here, or leave MHL numbers out on the IHC worksheet (which lowers the estimate), if not every MHL number is stained.` : ''}</p>` : ''}
          ${wiz.replacedLike ? `<p class="note">The estimate did not record which of its lines were for stains, so the stains chosen on step 3 take the place of what it has of the same codes (${wiz.replacedLike.map(([, code, units]) => `${esc(code)} × ${units}`).join(', ')}). Add back any that was for other work.</p>` : ''}
          ${wiz.keptOrders?.length ? `<p class="note info">Kept as the estimate priced them: ${wiz.keptOrders.map((c) => `the IHC order ${esc(orderLabel(c.order))}${phases.length > 1 ? ` (phase “${esc(c.phase)}”)` : ''}`).join('; ')}. A request sends one IHC order to the bench, chosen on step 3, so ${wiz.keptOrders.length === 1 ? 'this one is' : 'these are'} not on this request's IHC worksheet. To stain ${wiz.keptOrders.length === 1 ? 'it' : 'them'} too, remove ${wiz.keptOrders.length === 1 ? 'its' : 'their'} lines here and order ${wiz.keptOrders.length === 1 ? 'it' : 'them'} as another request from this NAS request (type IHC, starting from the usual lines for the type), so ${wiz.keptOrders.length === 1 ? 'it is' : 'they are'} counted once.</p>` : ''}
          ${wiz.stepNotice ? `<p class="note info">${esc(wiz.stepNotice)}</p>` : ''}
          ${wiz.replacedScope ? `<p class="small muted">The NAS request's scope (${wiz.replacedScope.map((l) => `${esc(l.code)} × ${l.units}`).join(', ')}) is replaced by the lines for the stains chosen on step 3. Add back any that are still wanted.</p>` : ''}
          ${(() => { const p = wiz.fromScope === 'phase' ? phases.find((x) => x.name === wiz.phase) : null; return p?.n && p.n !== wiz.n ? `<p class="note">Phase “${esc(p.name)}” is for ${p.n} animals or samples; this request has ${wiz.n} MHL numbers (step 2).</p>` : ''; })()}
        </div>
        <div>
          <h2>Against the NAS authorization</h2>
          ${others.length || wiz.nas.usage.outside > 0 ? `<p class="small">NAS# ${esc(wiz.nas.number)} authorized ${money(wiz.nas.authorized)}; ${[...others.map((r) => `${esc(r.number)} is estimated at ${money(r.estimateTotal)}${r.charged > r.estimateTotal ? ` (charged ${money(r.charged)})` : ''}`), ...(wiz.nas.usage.outside > 0 ? [`NAS has billed ${money(wiz.nas.usage.outside)} beyond the LIMS's billing files`] : [])].join(', ')}, which leaves <strong>${money(room)}</strong> for this request.</p>` : ''}
          <div class="meter">
            <div class="meter-bar ${sum.estimateExceeds ? 'over' : ''}"><div class="meter-fill" style="width:${room > 0 ? Math.min(100, (sum.total / room) * 100) : 100}%"></div></div>
            <div class="meter-key">
              <div><b>${money(sum.total)}</b>this estimate</div>
              <div><b>${money(room)}</b>${others.length || wiz.nas.usage.outside > 0 ? 'left on the NAS request' : 'authorized'}</div>
              <div><b style="color:${sum.estimateExceeds ? 'var(--amber)' : 'inherit'}">${money(Math.abs(room - sum.total))}</b>${sum.estimateExceeds ? 'over' : 'headroom'}</div>
            </div>
          </div>
          ${sum.estimateExceeds ? `<p class="note">The estimate is more than ${others.length || wiz.nas.usage.outside > 0 ? `is left of what NAS authorized after ${others.length ? 'the other requests on this NAS request' : ''}${others.length && wiz.nas.usage.outside > 0 ? ' and ' : ''}${wiz.nas.usage.outside > 0 ? 'what NAS billed beyond the LIMS' : ''}` : 'NAS authorized'}. Ask the investigator to revise the NAS request, or reduce the planned work.</p>` : ''}
          <h3 class="section">By section</h3>
          <table class="t"><tbody>${sum.sections.map((s) => `<tr><td>${esc(sectionName(meta, s.section))}</td><td class="n">${money(s.amount)}</td></tr>`).join('')}</tbody></table>
        </div>
      </div>
      <div class="actions"><button class="btn quiet" type="button" id="back">Back</button><button class="btn" type="button" id="next" ${ok.length ? '' : 'disabled'}>Continue</button></div>`;
    $('#phasepick')?.addEventListener('change', async (e) => {
      const val = e.target.value;
      const next = val === '(scope)' ? '' : val;
      wiz.stepNotice = '';
      // The MHL numbers follow the phase (8 for a pilot, 32 for the main study) unless an animal list or a number typed
      // on step 2 set them.
      const notes = [];
      let recompute = false;
      const nNext = impliedN(next);
      if (!wiz.animals && wiz.nAuto && nNext && nNext !== wiz.n) {
        wiz.n = nNext; recompute = true;
        notes.push(`This request now has ${nNext} MHL numbers, as ${val === '(scope)' ? 'the estimate\'s phases together' : `phase “${val}”`} has (step 2).`);
      }
      // Starting from another phase (or all of them): step 3 follows, so its stains replace that phase's IHC order.
      if (val !== '(type)') {
        const choices = orderChoices(next);
        if (!choices.some((c) => sameChoice(c, wiz.ihcSource))) {
          const fresh = choices[0] || null;
          const where = val === '(scope)' ? 'the estimate' : `phase “${val}”`;
          if (fresh || wiz.ihcSource) {
            if (ihcUntouched() || window.confirm(`Step 3 has stains chosen by hand. Replace them with the stains ${where} priced${fresh ? '' : ' (none)'}?\n\nCancel keeps your stains${fresh ? `; they then take the place of the IHC lines ${where} priced` : ''}.`)) {
              fillFromEstimate(fresh);
              notes.push(fresh ? `Step 3 now has the stains ${where} priced (${orderLabel(fresh.order)}); go back to change them.` : `Step 3 now has no stains: ${where} priced none.`);
            } else wiz.ihcSource = fresh ? { ...fresh, key: '' } : null;
            recompute = true;
          }
        }
      }
      if (recompute) { await computeIhcLines(); wiz.ihcKey = JSON.stringify(ihcPayload(wiz.ihc)); }
      wiz.stepNotice = notes.join(' ');
      wiz.phase = next; wiz.lines = null; stepEstimate(app, box, meta);
    });
    $$('input.units', box).forEach((inp) => inp.addEventListener('change', () => {
      const v = Math.round(parseFloat(inp.value) * 100) / 100;
      if (v > 0) wiz.lines[Number(inp.dataset.i)].units = v;
      draw(); $(`#u${inp.dataset.i}`)?.focus();
    }));
    $$('[data-rm]', box).forEach((b) => b.addEventListener('click', () => { wiz.lines.splice(Number(b.dataset.rm), 1); draw(); }));
    // Labor and other "(DEFINE)" codes say what they are for; work not on the price list arrives this way from an estimate.
    $$('[data-note]', box).forEach((inp) => inp.addEventListener('change', () => {
      const i = Number(inp.dataset.note); const v = inp.value.trim();
      wiz.lines[i].note = v; const p = wiz.priced.find((x) => x.i === i); if (p) p.note = v;   // the request is sent from wiz.priced
    }));
    const add = $('#add'); const list = $('#matches');
    add.addEventListener('input', () => {
      const q = add.value.trim().toLowerCase();
      if (q.length < 2) { list.hidden = true; return; }
      const found = pl.items.filter((i) => i.code.toLowerCase().includes(q) || i.description.toLowerCase().includes(q)).slice(0, 12);
      list.innerHTML = found.length ? found.map((i) => `<li><button type="button" data-code="${i.code}"><span class="code">${esc(i.code)}</span><span>${esc(i.description)}</span><span style="text-align:right">${i.price == null ? 'not priced' : money(i.price)}</span></button></li>`).join('')
        : `<li style="padding:8px 12px" class="muted">No code matches “${esc(add.value)}”.</li>`;
      list.hidden = false;
      $$('button', list).forEach((b) => b.addEventListener('click', () => {
        const item = pl.items.find((i) => i.code === b.dataset.code);
        wiz.lines.push({ section: item.sections[0], code: item.code, units: wiz.n });
        draw(); $('#add').focus();
      }));
    });
    $('#back').addEventListener('click', () => { wiz.stepNotice = ''; wiz.step = 2; renderIntake(app); });
    $('#next').addEventListener('click', () => { wiz.stepNotice = ''; wiz.step = 4; renderIntake(app); });
  };
  draw();
}

async function stepReview(app, box, meta) {
  await refreshNas();
  const def = meta.requestTypes[wiz.type];
  const s = wiz.study;
  const fo = wiz.followOf || null;
  // A follow-on's number is the next letter for its type's lab (shown as it will be given).
  const foNumber = fo ? (await api('GET', `/api/requests/${fo.base.id}/follow-on?type=${encodeURIComponent(wiz.type)}`)) : null;
  const pickedPhls = fo ? fo.subjects.filter((x) => wiz.pick.includes(x.id)).map((x) => x.phl) : [];
  box.innerHTML = `
    <div class="split">
      <div>
        <h2>Ready to create</h2>
        <dl class="dl">
          <dt>Investigator</dt><dd>${esc(wiz.nas.requester.last)}${wiz.nas.requester.first ? `, ${esc(wiz.nas.requester.first)}` : ''}</dd>
          <dt>NAS#</dt><dd>${esc(wiz.nas.number)}${fo && !samePerson(wiz.nas.requester, fo.base.pi) ? `<br><span class="badge warn">Not ${esc(fo.base.piName)}'s</span> <span class="small muted">${esc(fo.base.number)} is ${esc(fo.base.piName)}'s; this follow-on will be charged to ${esc(wiz.nas.requester.last)}'s NAS request and list ${esc(wiz.nas.requester.last)} as its investigator.</span>` : ''}</dd>
          <dt>Type</dt><dd>${esc(def.name)}${wiz.priority === 'S' ? ', STAT' : ''}</dd>
          ${fo ? `<dt>Follow-on to</dt><dd><a class="idtxt" href="#/request/${fo.base.id}">${esc(fo.base.number)}</a> ${esc(fo.base.typeName)}</dd>
          <dt>MHL numbers</dt><dd>${pickedPhls.length} of ${esc(fo.base.number)}'s ${fo.subjects.length}: <span class="code">${pickedPhls.map(esc).join(', ')}</span></dd>
          <dt>Study</dt><dd>${fo.base.study ? esc(fo.base.study.zap) : 'None'} <span class="muted">(from ${esc(fo.base.number)})</span></dd>`
          : `<dt>MHL numbers</dt><dd>${wiz.n}${wiz.animals ? ` <span class="muted">from the animal list ${esc(wiz.animalFile)}${(() => { const g = ANIMALS.groupsFromAnimals(wiz.animals); return g.length ? `: ${g.map((x) => esc(x.code)).join(', ')}` : ''; })()}</span>` : ''}</dd>
          <dt>Study</dt><dd>${s.mode === 'none' ? 'None' : s.mode === 'new' ? `New: ${esc(s.zap || 'next ZAP#')} ${esc(s.title)}` : 'Existing study'}</dd>`}
          <dt>Stains, IHC and RNAscope</dt><dd>${ihcChosen(wiz.ihc) ? esc([...wiz.ihc.stains.map((x) => (x.view ? `${x.view.name}${x.view.antibody?.clone ? ` (${x.view.antibody.clone})` : ''}` : x.newAntibody.name)),
    !wiz.ihc.addOn && wiz.ihc.he.on ? `H&E x${wiz.ihc.he.perBlock}` : '', wiz.ihc.unstained.on ? `unstained x${wiz.ihc.unstained.perBlock}` : ''].filter(Boolean).join(', ')) + ' on each block' : 'None'}</dd>
          <dt>Estimate</dt><dd>${money(wiz.total)} of ${money(wiz.nas.authorized)} authorized</dd>
        </dl>
        <h3 class="section">Request number</h3>
        ${fo ? `<p><strong class="code" id="rnnext">${esc(foNumber.number || '')}</strong> <span class="muted">follow-on to ${esc(fo.base.number)}: its number with the next letter</span></p>
        ${foNumber.problem ? `<p class="note">${esc(foNumber.problem)}</p>` : ''}
        <p class="note info">Creating the follow-on puts the ${pickedPhls.length} MHL numbers on it, at Accessioning, with no new MHL numbers. Their necropsy, blocks, pathology case and details stay shared with ${esc(fo.base.number)}.</p>` : `
        <div class="checks" style="flex-direction:column;align-items:flex-start;gap:6px" id="rnmode">
          <label><input type="radio" name="rnmode" value="auto" ${wiz.numberMode !== 'manual' ? 'checked' : ''}> Next number: <strong class="code" id="rnnext">…</strong></label>
          <label><input type="radio" name="rnmode" value="manual" ${wiz.numberMode === 'manual' ? 'checked' : ''}> Enter the number by hand: only to carry over a request ID from PHL.exe (the old tracking system) while both are in use. After go-live, numbers are always automatic.</label>
        </div>
        <div class="field" style="max-width:280px;margin-top:6px"><label for="rnum" class="small">Request number</label><input id="rnum" maxlength="12" value="${esc(wiz.manualNumber || '')}" placeholder="e.g. 270333" style="text-transform:uppercase" ${wiz.numberMode === 'manual' ? '' : 'disabled'}></div>
        <p class="small" id="rncheck" aria-live="polite"></p>
        <p class="note info">Creating the request issues the MHL numbers from a counter that never hands out the same number twice, and accessions every MHL number. An automatic request number comes from the same kind of counter; a number entered by hand is checked against every request first.</p>`}
      </div>
      <div>
        <h2>Estimate lines</h2>
        <table class="t"><tbody>${wiz.priced.map((l) => `<tr><td class="code">${esc(l.code)}</td><td>${esc(l.description)}</td><td class="n">${l.units}</td><td class="n">${money(l.amount)}</td></tr>`).join('')}
          <tr class="total"><td colspan="3">Estimate</td><td class="n">${money(wiz.total)}</td></tr></tbody></table>
      </div>
    </div>
    <div class="actions"><button class="btn quiet" type="button" id="back">Back</button><button class="btn" type="button" id="create" ${fo && !foNumber.number ? 'disabled' : ''}>${fo ? `Create follow-on ${esc(foNumber.number || '')}` : 'Create request and MHL numbers'}</button></div>`;
  $('#back').addEventListener('click', () => { wiz.step = 3; renderIntake(app); });
  if (fo) {
    $('#create').addEventListener('click', (e) => act(e.currentTarget, async () => {
      const res = await api('POST', '/api/requests', { nasId: wiz.nas.id, type: wiz.type, followOf: fo.base.id, subjectIds: wiz.pick, priority: wiz.priority, areas: wiz.areas,
        lines: wiz.priced.map((l) => ({ section: l.section, code: l.code, units: l.units, ...(l.note ? { note: l.note } : {}) })), ihc: ihcChosen(wiz.ihc) ? ihcPayload(wiz.ihc) : null,
        tissueDisp: wiz.tissueDisp || '', estimatePhase: wiz.fromScope === 'phase' ? wiz.phase : '' });
      const nasId = wiz.nas.id;
      wiz = null;
      if (res.warning) toast(res.warning, 'warn');
      location.hash = `#/new/created/${res.id}?nas=${nasId}`;
      return res;
    }, (res) => `Follow-on ${res.number} created`));
    return;
  }
  // Request number: the next automatic number, or one typed by hand and checked as it is typed.
  api('GET', `/api/requests/next-number?type=${encodeURIComponent(wiz.type)}`)
    .then((r) => { const el = $('#rnnext'); if (el) el.textContent = r.number; })
    .catch(() => { const el = $('#rnnext'); if (el) el.textContent = 'issued when the request is created'; });
  // Each check carries a sequence number; an answer is shown only if nothing has changed since it was asked.
  let chk = null, seq = 0;
  const typed = () => ($('#rnum')?.value || '').trim().toUpperCase();
  const check = async () => {
    const out = $('#rncheck');
    if (!out || !$('#rnum')) return;   // the page has moved on
    const v = typed(); wiz.manualNumber = v;
    const mine = ++seq, mode = wiz.numberMode, type = wiz.type;
    if (mode !== 'manual') { out.innerHTML = ''; return; }
    if (!v) { out.innerHTML = '<span class="muted">Type the request number.</span>'; return; }
    let r;
    try { r = await api('GET', `/api/requests/check-number?type=${encodeURIComponent(type)}&number=${encodeURIComponent(v)}`); } catch (err) { r = { ok: false, problem: err.message }; }
    if (mine !== seq || wiz.numberMode !== mode || wiz.type !== type || typed() !== v || !$('#rncheck')) return;
    $('#rncheck').innerHTML = r.ok ? `<span class="ok-text">${esc(r.number)} is free.</span> <span class="muted">It appears in the billing extract as ${esc(r.transId)}.</span>` : `<span class="fitnote">${esc(r.problem)}</span>`;
  };
  $$('input[name="rnmode"]', box).forEach((r) => r.addEventListener('change', () => {
    wiz.numberMode = r.value; $('#rnum').disabled = r.value !== 'manual';
    if (r.value === 'manual') $('#rnum').focus();
    clearTimeout(chk); check();
  }));
  $('#rnum').addEventListener('input', () => { wiz.manualNumber = typed(); clearTimeout(chk); chk = setTimeout(check, 200); });
  check();
  $('#create').addEventListener('click', (e) => act(e.currentTarget, async () => {
    // Read the box itself: the live check runs a moment after typing stops, so wiz may lag the last keystroke.
    clearTimeout(chk);
    if (wiz.numberMode === 'manual') wiz.manualNumber = typed();
    if (wiz.numberMode === 'manual' && !wiz.manualNumber) throw new Error('Type the request number, or choose the next automatic number.');
    const study = s.mode === 'existing' ? { mode: 'existing', studyId: Number(s.studyId) }
      : s.mode === 'new' ? { mode: 'new', zap: s.zap, title: s.title, acuc: s.acuc, necropsyProtocolId: s.necropsyProtocolId, trimProtocolId: s.trimProtocolId } : { mode: 'none' };
    const res = await api('POST', '/api/requests', { nasId: wiz.nas.id, type: wiz.type, n: wiz.n, species: wiz.species, priority: wiz.priority, fixative: wiz.fixative, areas: wiz.areas, study,
      lines: wiz.priced.map((l) => ({ section: l.section, code: l.code, units: l.units, ...(l.note ? { note: l.note } : {}) })), ihc: ihcChosen(wiz.ihc) ? ihcPayload(wiz.ihc) : null,
      requestNumber: wiz.numberMode === 'manual' ? wiz.manualNumber : '', tissueDisp: wiz.tissueDisp || '', estimatePhase: wiz.fromScope === 'phase' ? wiz.phase : '',
      animals: wiz.animals || null, animalFile: wiz.animals ? wiz.animalFile : '' });
    const nasId = wiz.nas.id;
    wiz = null;
    if (res.warning) toast(res.warning, 'warn');
    location.hash = `#/new/created/${res.id}?nas=${nasId}`;
    return res;
  }, (res) => `Request ${res.number} created`));
}

// The page after a request is created: labels, the tracking sheet, the IHC worksheet if stains were ordered, and
// starting the next one. another: the NAS request it came from, to start another request from it.
export async function renderCreatedPage(app, requestId, { another = false } = {}) {
  const d = await api('GET', `/api/requests/${requestId}`);
  const r = d.request;
  const phls = d.subjects.map((s) => s.phl).sort();
  const nasOpen = d.nas && !d.nas.closed;
  const labels = [{ v: r.number, l2: `${r.piName}${d.nas ? `, NAS# ${d.nas.number}` : ''}`, l3: `${d.subjects.length} MHL numbers` },
    ...d.subjects.map((s) => ({ v: s.phl, l2: `${r.number}, ${r.pi.last}`, l3: subjectLabel(s) }))];
  let sel = Math.min(1, labels.length - 1);
  const draw = () => {
    app.innerHTML = `
      <div class="crumb"><a href="#/new">New request</a></div>
      <h1>Request ${esc(r.number)} created</h1>
      <p>${d.family.isFollowOn ? `A follow-on to <a class="idtxt" href="#/request/${d.family.root.id}">${esc(d.family.root.number)}</a>, on ${d.subjects.length} of its MHL numbers (${esc(phls.join(', '))}), now at Accessioning.`
        : `${d.subjects.length} MHL numbers, <strong>${esc(phls[0])}</strong> to <strong>${esc(phls.at(-1))}</strong>, are accessioned.`} ${d.nas ? `The estimate of ${money(r.estimateTotal)} is ready to send back to NAS# ${esc(d.nas.number)}${d.financials.nasRequests > 1 ? `, which now funds ${d.financials.nasRequests} requests` : ''}.` : 'Link a NAS request on the request page when the investigator has one.'}</p>
      <div class="actions" style="margin-top:12px">
        <a class="btn" href="#/labels/${r.id}">Print labels</a>
        <a class="btn" href="#/tracking/${r.id}">Print tracking sheet</a>
        <a class="btn quiet" href="#/request/${r.id}">Open ${esc(r.number)}</a>
        ${d.ihcOrder ? `<a class="btn quiet" href="#/molecular/request/${d.ihcOrder.id}">IHC worksheet (${esc(d.ihcOrder.number)})</a>` : ''}
        ${r.areas.includes('NECRO') ? '<a class="btn quiet" href="#/necropsy">Go to necropsy</a>' : ''}
        ${nasOpen && another ? `<button class="btn quiet" type="button" id="againnas">Another request from NAS# ${esc(d.nas.number)}</button>` : ''}
        <button class="btn quiet" type="button" id="another">${wiz ? 'Back to the request in progress' : 'Start a new request'}</button>
      </div>
      <h2 class="section">Labels</h2>
      <p class="muted small">Select a label to see the ZPL a thermal printer would receive.</p>
      <div class="labels">${labels.slice(0, 8).map((l, i) => `
        <button type="button" class="label" aria-pressed="${i === sel}" data-l="${i}">${code128Svg(l.v)}<div class="l1">${esc(l.v)}</div><div class="l2">${esc(l.l2)}</div><div class="l2">${esc(l.l3)}</div></button>`).join('')}</div>
      ${labels.length > 8 ? `<p class="muted">and ${labels.length - 8} more.</p>` : ''}
      <pre class="code">${esc(zplJar(labels[sel].v, labels[sel].v, labels[sel].l2, labels[sel].l3))}</pre>`;
    $$('[data-l]', app).forEach((b) => b.addEventListener('click', () => { sel = Number(b.dataset.l); draw(); $(`[data-l="${sel}"]`, app).focus(); }));
    $('#another').addEventListener('click', () => navigateNew(app));   // a wizard already in progress is kept
    $('#againnas')?.addEventListener('click', (e) => act(e.currentTarget, async () => {
      const meta = await getMeta();
      const { nas } = await api('GET', '/api/nas');
      const n = nas.find((x) => x.id === d.nas.id);
      if (!n) throw new Error(`NAS# ${d.nas.number} is closed.`);
      if (!okToStart(n, meta)) return;
      startWizard(n, meta);
      navigateNew(app);
    }));
    pageTop(app);
  };
  draw();
}
// Back to the wizard: through the router if the address changes, directly if it is already #/new.
function navigateNew(app) { if (location.hash === '#/new') renderIntake(app); else location.hash = '#/new'; }
