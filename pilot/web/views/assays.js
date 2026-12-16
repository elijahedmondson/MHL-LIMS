// IHC assay catalog: browse and filter the protocols, see one in full, edit, check, retire or add, and download the
// catalog as an Excel workbook.
import { $, $$, api, esc, fmtDate, fmtDateTime, getMeta, act, pageTop, options, navigate, kindBadge, saveFile } from '../ui.js';
import { ihcTabs } from './ihcviews.js';
import { assayOutsideHtml, wireAssayOutside } from './outsideviews.js';
import { classify, applyDetection, speciesTags as readSpecies, fixativeTags as readFixatives, catalogSheets } from '../lib/ihc.mjs';
import { writeXlsx, XLSX_TYPE } from '../lib/xlsxwrite.mjs';
import { readSheets } from '../lib/sheets.mjs';
import { readStockWorkbook, fmtPerUl } from '../lib/antibodystock.mjs';
import { multiplexBuilder } from './multiplex.js';

const KINDS = [['', 'All'], ['ihc', 'IHC'], ['rnascope', 'RNAscope'], ['multiplex', 'Multiplex and double stains'], ['fluorescent', 'Fluorescent (Opal, IF)'], ['other', 'TUNEL and β-gal']];
const money4 = fmtPerUl;
// Cost per µL and location for a list row: one antibody, or a panel's antibodies counted.
const stockCell = (st) => (!st || !st.antibodies || (st.antibodies === 1 && !st.found) ? '<span class="muted small" title="Not on the antibody price sheets">—</span>' : st.antibodies === 1
  ? `${st.costPerUl != null ? `<strong>${money4(st.costPerUl)}</strong>/µL` : '<span class="muted small">no cost</span>'}${st.location ? `<br><span class="small">${esc(st.location)}</span>` : ''}`
  : `<span class="small">${st.located} of ${st.antibodies} antibodies located</span>`);
let timer = null;
// Long multiplex protocols would make rows very tall; show the start and keep the rest for the detail page.
const clip = (v, n) => { const t = String(v ?? ''); return t.length > n ? `<span title="${esc(t)}">${esc(t.slice(0, n - 1).trimEnd())}…</span>` : esc(t); };

// The coding the IHC team gives each protocol, as badges: preferred, not public, and whether it works.
const RESULT_BADGE = { Works: 'complete', Optimizing: 'warn', Failed: 'stat' };
export function codingBadges(a, { showWorks = true } = {}) {
  return [a.preferred ? '<span class="badge complete" title="Preferred protocol">★ Preferred</span>' : '',
    a.visibility === 'Internal' ? '<span class="badge muted" title="Not shown to investigators">Not public</span>' : '',
    a.result && (showWorks || a.result !== 'Works') ? `<span class="badge ${RESULT_BADGE[a.result] || ''}">${esc(a.resultLabel || a.result)}</span>` : ''].filter(Boolean).join(' ');
}

export async function renderAssays(app, params) {
  const meta = await getMeta(true);
  const f = { q: params.get('q') || '', kind: params.get('kind') || '', species: params.get('species') || '', fix: params.get('fix') || '', status: params.get('status') || 'Active',
    issues: params.get('issues') || '', vis: params.get('vis') || '', pref: params.get('pref') || '', result: params.get('result') || '', limit: params.get('limit') || '100' };
  const c = meta.ihc.catalog;
  app.innerHTML = `
    ${ihcTabs('catalog', meta)}
    <div class="row"><p class="muted" style="margin:0">${c.active} active assays from <strong>${esc(c.source || c.name)}</strong>${c.convertedOn ? `, converted ${fmtDate(c.convertedOn)}` : ''}. ${c.flagged ? `${c.flagged} have something to check (see the catalog review).` : ''}</p>
      <span class="spacer"></span><button class="btn quiet" type="button" id="xlsx">Download Excel</button><a class="btn quiet" href="#/molecular/multiplex">Build a multiplex</a><a class="btn quiet" href="#/molecular/assay/new?kind=rnascope">Add RNAscope probe</a><a class="btn quiet" href="#/molecular/assay/new">Add assay</a></div>
    <details class="section" id="stockbox" style="margin-top:10px"><summary><strong>Antibody price sheets</strong> <span class="small muted">cost per µL and where each antibody is kept</span></summary><div id="stockpanel"></div></details>
    <form class="toolbar" id="filters" role="search">
      <input id="q" class="inp" value="${esc(f.q)}" placeholder="Antibody, clone, catalog number or manufacturer" aria-label="Search the catalog" autocomplete="off">
      <select id="species" class="inp" aria-label="Species">${options(meta.ihc.speciesTags.map((t) => [t, t]), f.species, { blank: 'Any species' })}</select>
      <select id="fix" class="inp" aria-label="Fixative">${options(meta.ihc.fixTags.map((t) => [t, t === 'Frozen' ? 'Frozen sections' : t]), f.fix, { blank: 'Any fixative' })}</select>
      <select id="status" class="inp" aria-label="Status">${options([['Active', 'Active'], ['Duplicate', 'Duplicates'], ['Retired', 'Retired'], ['all', 'All statuses']], f.status)}</select>
      <select id="vis" class="inp" aria-label="Public or not">${options([['Public', 'Public'], ['Internal', 'Not public']], f.vis, { blank: 'Public or not' })}</select>
      <select id="result" class="inp" aria-label="Result">${options([['Works', 'Works'], ['Optimizing', 'Being optimized'], ['Failed', 'Did not work'], ['none', 'Result not recorded']], f.result, { blank: 'Any result' })}</select>
      <label class="small"><input type="checkbox" id="pref" ${f.pref ? 'checked' : ''}> Preferred only</label>
      <label class="small"><input type="checkbox" id="issues" ${f.issues ? 'checked' : ''}> Needs checking</label>
    </form>
    <div class="filters" role="group" aria-label="Kind of assay">${KINDS.map(([k, label]) => `<button type="button" data-kind="${k}" aria-pressed="${k === f.kind}">${esc(label)}</button>`).join('')}</div>
    <div id="list" aria-live="polite"></div>`;
  pageTop(app);

  const read = () => ({ ...f, q: $('#q').value.trim(), species: $('#species').value, fix: $('#fix').value, status: $('#status').value, vis: $('#vis').value, result: $('#result').value,
    pref: $('#pref').checked ? '1' : '', issues: $('#issues').checked ? '1' : '' });
  const filtered = () => Object.entries(f).some(([k, v]) => v && !['limit', 'status'].includes(k)) || f.status !== 'Active';
  const draw = async (state) => {
    Object.assign(f, state);
    const qs = new URLSearchParams(Object.entries(f).filter(([k, v]) => v && !(k === 'status' && v === 'Active') && !(k === 'limit' && v === '100')));
    history.replaceState(null, '', `#/molecular/assays${qs.toString() ? `?${qs}` : ''}`);
    const res = await api('GET', `/api/ihc/assays?${new URLSearchParams(Object.entries(f).filter(([, v]) => v))}`);
    const box = $('#list');
    if (!box) return;
    $('#xlsx').textContent = filtered() ? `Download these ${res.total} (Excel)` : 'Download the whole catalog (Excel)';
    box.innerHTML = res.total ? `
      <p class="small muted">${res.assays.length < res.total ? `Showing ${res.assays.length} of ${res.total}. <button class="link" type="button" id="all">Show all</button>` : `${res.total} protocol${res.total === 1 ? '' : 's'}`}</p>
      <table class="t assays">
        <thead><tr><th class="n">#</th><th>Antibody</th><th>Species</th><th>Fixative</th><th>Dilution</th><th>Antigen retrieval</th><th>Detection</th><th>Source</th><th>Cost per µL<br>and location</th></tr></thead>
        <tbody>${res.assays.map((a) => `
          <tr class="click ${a.status !== 'Active' || a.result === 'Failed' ? 'dim' : ''}" data-href="#/molecular/assay/${a.id}">
            <td class="n muted">${a.id}</td>
            <td><a href="#/molecular/assay/${a.id}"><strong>${esc(a.name)}</strong></a>${abText(a.antibody) ? `<br><span class="small muted">${esc(abText(a.antibody))}</span>` : ''}<br>${kindBadge(a)} ${codingBadges(a, { showWorks: false })}${a.status !== 'Active' ? ` <span class="badge muted">${esc(a.status)}</span>` : ''}${a.flags.filter((x) => x !== 'duplicate').length ? ' <span class="badge warn" title="Something to check">check</span>' : ''}</td>
            <td>${clip(a.species, 40)}</td><td>${clip(a.fixative, 30)}</td><td>${clip(a.dilution, 30)}</td><td>${clip(a.retrieval, 50)}</td>
            <td class="small">${clip(a.kit, 60)}<br><span class="muted">${esc(a.platform)} · ${esc(a.chromogen)}</span></td>
            <td>${clip(a.manufacturer, 30)}<br><span class="muted small">${clip(a.catalog, 34)}</span></td>
            <td class="small">${stockCell(a.stock)}</td>
          </tr>`).join('')}</tbody></table>`
      : '<p class="empty">No protocol matches. Clear a filter, or add the assay if it is new.</p>';
    $('#all')?.addEventListener('click', () => draw({ limit: 'all' }));
    $$('tr.click', box).forEach((tr) => tr.addEventListener('click', (e) => { if (!e.target.closest('a')) location.hash = tr.dataset.href; }));
  };
  $('#q').addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => draw({ ...read(), limit: '100' }), 180); });
  $('#filters').addEventListener('submit', (e) => { e.preventDefault(); draw(read()); });
  ['#species', '#fix', '#status', '#vis', '#result', '#pref', '#issues'].forEach((s) => $(s).addEventListener('change', () => draw({ ...read(), limit: '100' })));
  $$('[data-kind]', app).forEach((b) => b.addEventListener('click', () => {
    $$('[data-kind]', app).forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    draw({ ...read(), kind: b.dataset.kind, limit: '100' });
  }));
  $('#xlsx').addEventListener('click', (e) => act(e.currentTarget, async () => {
    const all = filtered() ? f : { status: 'all' };
    const res = await api('GET', `/api/ihc/assays?${new URLSearchParams(Object.entries({ ...all, limit: 'all', full: '1' }).filter(([, v]) => v))}`);
    const name = `MHL-IHC-assay-catalog${filtered() ? '-selection' : ''}-${meta.today}.xlsx`;
    saveFile(name, XLSX_TYPE, writeXlsx(catalogSheets(res.assays, { filtered: filtered(), today: meta.today, source: c.source || c.name })));
    return res.assays.length;
  }, (n) => `${n} assays downloaded`));
  $('#stockbox').addEventListener('toggle', () => { if ($('#stockbox').open) stockPanel($('#stockpanel'), () => draw({})); });
  await draw({});
  if (!f.q) $('#q').focus();
}

// The lab's antibody price sheets: which are imported, how many antibodies matched the catalog, and importing a new one.
async function stockPanel(box, redrawList) {
  const s = await api('GET', '/api/ihc/stock');
  box.innerHTML = `
    <p class="small muted" style="max-width:900px">Each antibody's cost per µL and location (4 °C or −20 °C, and the rack) come from the lab's price sheets, matched to the catalog by catalog number and maker (CST 13917 and 13917S are the same antibody; a plain number such as 9027 also needs the maker to agree). The cost per µL prices antibodies at cost (HP009003) on IHC requests, and the location goes on the bench worksheet. A cost or location typed on an assay wins over the sheet.</p>
    ${s.files.length ? `<table class="t"><thead><tr><th>File</th><th class="n">Antibodies</th><th class="n">With a cost per µL</th><th class="n">With a location</th><th>Imported</th><th></th></tr></thead><tbody>
      ${s.files.map((f) => `<tr><td>${esc(f.name)}</td><td class="n">${f.rows}</td><td class="n">${f.priced}</td><td class="n">${f.located}</td><td class="small">${fmtDateTime(f.importedAt)} ${esc(f.importedBy)}</td><td class="mid"><button class="btn small quiet" type="button" data-unfile="${esc(f.name)}">Remove</button></td></tr>`).join('')}</tbody></table>
      <p class="small">${s.entries} antibodies in all (${s.priced} with a cost, ${s.located} with a location); <strong>${s.assaysWithStock}</strong> active protocols have at least one antibody on the sheets.
        ${s.unmatched.length ? `<button class="link" type="button" id="unm">${s.unmatched.length} antibodies on the sheets match no protocol</button>` : ''}</p>
      <div id="unmlist"></div>` : '<p class="empty">No price sheet imported.</p>'}
    <p><label class="btn small" for="stockfile" style="cursor:pointer">Import a price sheet (.xlsx)</label><input type="file" id="stockfile" accept=".xlsx,.xls,.csv" hidden>
      <span class="small muted">The same layout as the MHL and PHL sheets: Antibody, Manufacturer, Catalog#, Size (µl), Total Price, Cost per µl and, for locations, 4°C / -20°C and Location (Rack). A file with the same name replaces the earlier import.</span></p>`;
  $$('[data-unfile]', box).forEach((b) => b.addEventListener('click', () => {
    if (!window.confirm(`Remove ${b.dataset.unfile}? Its costs and locations go too.`)) return;
    act(b, async () => { await api('POST', '/api/ihc/stock/remove', { fileName: b.dataset.unfile }); await stockPanel(box, redrawList); redrawList(); }, 'Price sheet removed');
  }));
  $('#unm')?.addEventListener('click', () => {
    $('#unmlist').innerHTML = `<div class="scroll-x" style="max-height:320px;overflow:auto"><table class="t"><thead><tr><th>Antibody</th><th>Maker</th><th>Catalog#</th><th class="n">Cost per µL</th><th>Location</th></tr></thead><tbody>
      ${s.unmatched.map((u) => `<tr><td>${esc(u.antibody)}</td><td>${esc(u.manufacturer)}</td><td class="code">${esc(u.catalog)}</td><td class="n">${money4(u.costPerUl)}</td><td class="small">${esc(u.location)}</td></tr>`).join('')}</tbody></table></div>
      <p class="small muted">In stock or on the price list, but no protocol in the catalog uses that catalog number. Add the protocol, or correct the catalog number on it.</p>`;
  });
  $('#stockfile').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    await act(null, async () => {
      const { sheets } = await readSheets(new Uint8Array(await file.arrayBuffer()), file.name);
      const wb = readStockWorkbook(sheets);
      if (!wb.rows.length) throw new Error(`No antibodies found in ${file.name}: it needs a header row with Antibody and Catalog# columns.`);
      const res = await api('POST', '/api/ihc/stock', { fileName: file.name, rows: wb.rows });
      await stockPanel(box, redrawList); redrawList();
      return res;
    }, (res) => `${file.name}: ${res.rows} antibodies (${res.priced} with a cost, ${res.located} with a location); ${res.added} new, ${res.costChanged} with a new cost`);
  });
}

const HISTORY_WORDS = { ASSAY_IDS: 'identifiers', ASSAY_REF_ADDED: 'page saved', ASSAY_REF_REMOVED: 'page removed' };
// Clone, host and isotype as shown in lists (see antibodyInfo in core/ihc.mjs).
const abText = (ab) => (!ab ? '' : ab.several ? 'Several antibodies' : [ab.clone ? `Clone ${ab.clone}` : ab.cloneNotApplicable ? 'Clone N/A' : '',
  [ab.host && ab.host !== 'Not applicable' ? ab.host : '', ab.clonality && ab.clonality !== 'Not applicable' ? ab.clonality.toLowerCase() : ''].filter(Boolean).join(' '),
  ab.isotype, ab.conjugate && `${ab.conjugate}-conjugated`].filter(Boolean).join(', '));
const shortList = (list) => (list.length ? `<table class="t"><tbody>${list.map((a) => `<tr><td class="n muted">${a.id}</td><td><a href="#/molecular/assay/${a.id}">${esc(a.name)}</a> ${kindBadge(a)} ${codingBadges(a, { showWorks: false })}${a.status !== 'Active' ? ` <span class="badge muted">${esc(a.status)}</span>` : ''}</td><td>${esc(a.species)}</td><td>${esc(a.fixative)}</td><td>${esc(a.dilution)}</td><td>${esc(a.catalog)}</td></tr>`).join('')}</tbody></table>` : '');

export async function renderAssay(app, id) {
  const [meta, d] = await Promise.all([getMeta(), api('GET', `/api/ihc/assays/${id}`)]);
  const a = d.assay;
  const ab = a.antibody;
  const flags = a.flags.filter((x) => x !== 'duplicate');
  const repairNote = (flag) => (flag === 'dilution-recovered' && a.repairs.dilution ? ` The export had <code>${esc(a.repairs.dilution)}</code>; shown as <strong>${esc(a.dilution)}</strong>.`
    : flag === 'name-recovered' && a.repairs.name ? ` The export had <code>${esc(a.repairs.name)}</code>; shown as <strong>${esc(a.name)}</strong>.`
      : flag === 'species-unrecognized' ? ` The species text is “${esc(a.species)}”.` : '');
  const notRecorded = '<span class="muted">Not recorded; add it with Edit</span>';
  const readNote = (k) => (ab.from?.[k] === 'text' ? ' <span class="small muted">(read from the antibody name and catalog number)</span>' : '');
  const abRows = ab.several ? '<dt>Antibody clone</dt><dd><span class="muted">Several antibodies: see the protocols in the panel</span></dd>' : `
    <dt>Antibody clone</dt><dd>${ab.clone ? `${esc(ab.clone)}${readNote('clone')}` : ab.cloneNotApplicable ? 'N/A' : notRecorded}</dd>
    <dt>Antibody host</dt><dd>${ab.host ? `${esc(ab.host)}${readNote('host')}` : notRecorded}</dd>
    <dt>Clonality</dt><dd>${ab.clonality ? `${esc(ab.clonality)}${ab.from?.clonality === 'text' ? ` <span class="small muted">(${ab.from.clone === 'text' || a.clone ? 'worked out from the clone' : 'read from the catalog number'})</span>` : ''}` : notRecorded}</dd>
    ${ab.isotype || ab.conjugate ? `<dt>Isotype</dt><dd>${esc([ab.isotype, ab.conjugate && `${ab.conjugate}-conjugated`].filter(Boolean).join(', '))}</dd>` : ''}`;
  const detection = (label, value, set, auto) => `<dt>${label}</dt><dd>${esc(value)} <span class="small muted">${set ? '(set by hand)' : `(worked out from the detection kit${label === 'Platform' ? ' and dilution' : ''})`}</span>${set && auto !== value ? `<br><span class="small muted">The text alone would give ${esc(auto)}.</span>` : ''}</dd>`;
  app.innerHTML = `
    <div class="crumb"><a href="#/molecular/assays">Assay catalog</a></div>
    <div class="head"><h1 class="assay-name">${esc(a.name)}</h1>${kindBadge(a)}<span class="badge ${a.status === 'Active' ? 'complete' : 'muted'}">${esc(a.status)}</span> ${codingBadges(a)}</div>
    <div class="facts"><span>#${a.id}</span><span title="${a.platformSet ? 'Set by hand' : 'Worked out from the detection kit and dilution'}">${esc(a.platform)}</span><span title="${a.chromogenSet ? 'Set by hand' : 'Worked out from the detection kit'}">Chromogen: ${esc(a.chromogen)}</span>
      ${a.sourceLine ? `<span>Export line ${a.sourceLine}${a.list ? `, list ${a.list}` : ''}</span>` : '<span>Added in the LIMS</span>'}${a.updatedAt ? `<span>Last changed ${fmtDateTime(a.updatedAt)}</span>` : ''}</div>
    ${flags.length ? `<div class="section">${flags.map((x) => `<p class="note">${esc(meta.ihc.flagText[x] || x)}${repairNote(x)}</p>`).join('')}
      <div class="actions" style="margin-top:10px"><button class="btn quiet" type="button" id="check">Mark as checked</button></div></div>` : ''}
    ${a.result === 'Failed' ? '<p class="note section">Marked <strong>Did not work</strong>. It is listed last when staff search for a stain, and choosing it gives a warning.</p>' : ''}
    ${d.duplicateOf ? `<p class="note info section">An exact copy of <a href="#/molecular/assay/${d.duplicateOf.id}">#${d.duplicateOf.id} ${esc(d.duplicateOf.name)}</a>. It is hidden from the request form.</p>` : ''}
    <div class="split section">
      <div>
        <h2>Protocol</h2>
        <dl class="dl wide">
          ${meta.ihc.fields.map(([k, label]) => `<dt>${esc(label)}</dt><dd>${esc(a[k]) || '<span class="muted">Not recorded</span>'}</dd>`).join('')}
          ${abRows}
          <dt>Antibody diluent</dt><dd>${a.diluent ? esc(a.diluent) : '<span class="muted">Not recorded</span>'}</dd>
          ${detection('Platform', a.platform, a.platformSet, a.auto.platform)}
          ${detection('Chromogen', a.chromogen, a.chromogenSet, a.auto.chromogen)}
          <dt>Read as</dt><dd>${a.speciesTags.map((t) => `<span class="badge info">${esc(t)}</span>`).join(' ') || '<span class="muted">no species</span>'} ${a.fixTags.map((t) => `<span class="badge">${esc(t)}</span>`).join(' ')}</dd>
          ${a.notes ? `<dt>Notes</dt><dd>${esc(a.notes)}</dd>` : ''}
        </dl>
        ${stockHtml(a, d)}
        <h2 class="section">Coding</h2>
        <dl class="dl wide">
          <dt>Public</dt><dd>${a.visibility === 'Internal' ? 'Not public: MHL staff only' : 'Public: may be offered to investigators'}</dd>
          <dt>Preferred</dt><dd>${a.preferred ? 'Yes: offered first among protocols for this target' : 'No'}</dd>
          <dt>Result</dt><dd>${esc(a.resultLabel)}</dd>
          ${a.multiplexFormat ? `<dt>Ordering</dt><dd>${a.approvedForOrder ? `Approved by ${esc(a.approvedForOrder.by)}, ${fmtDateTime(a.approvedForOrder.at)}${a.approvedForOrder.note ? `: ${esc(a.approvedForOrder.note)}` : ''}` : '<span class="badge warn">Not approved yet</span> <span class="small muted">A new multiplex is ordered once the IHC lead approves it.</span>'}
            ${a.firstOrder ? `<br><span class="small muted">First ordered on ${esc(a.firstOrder.ihc)}, with optimization (HP009002 x 8)</span>` : '<br><span class="small muted">Its first order is estimated with optimization (HP009002 x 8).</span>'}
            <div class="row" style="margin-top:6px">${a.approvedForOrder ? '<button class="btn small quiet" type="button" id="mxunapprove">Withdraw approval</button>' : '<input id="mxnote" class="inp" maxlength="200" style="width:16em" placeholder="Note (optional)"><button class="btn small" type="button" id="mxapprove">Approve for ordering</button>'}</div></dd>` : ''}
        </dl>
        <div class="actions">
          <a class="btn quiet" href="#/molecular/assay/${a.id}/edit">Edit</a>
          ${a.status === 'Active' ? `<button class="btn quiet" type="button" id="retire">Retire</button><a class="btn quiet" href="#/molecular/calculator?assay=${a.id}&slides=1">Dilution calculator</a>${!a.components && !(a.plex > 1) ? `<a class="btn quiet" href="#/molecular/multiplex?with=${a.id}">Combine in a multiplex</a>` : ''}` : '<button class="btn quiet" type="button" id="restore">Make active</button>'}
        </div>
      </div>
      <div>
        ${d.components.length ? `<h2>${d.components.length === 2 && !a.multiplexFormat ? 'The two stains in this double stain' : `The ${d.components.length} assays in this multiplex`}</h2>${shortList(d.components)}${a.fluors ? `<p class="small">Dyes: ${a.fluors.map((f, i) => `${esc(d.components[i]?.name || `#${i + 1}`)} ${esc(f)}`).join(', ')}</p>` : ''}` : ''}
        ${d.partOf.length ? `<h2>Used in multiplex and double stains</h2>${shortList(d.partOf)}` : ''}
        ${d.sameName.length ? `<h2 class="${d.components.length || d.partOf.length ? 'section' : ''}">Other protocols for ${esc(a.name)}</h2>${shortList(d.sameName)}` : ''}
        <h2 class="section">Requested in</h2>
        ${d.usedIn.length ? `<table class="t"><tbody>${d.usedIn.map((u) => `<tr><td><a class="idtxt" href="#/molecular/request/${u.id}">${esc(u.number)}</a></td><td>${esc(u.investigator)}</td><td>${fmtDate(u.submittedOn)}</td><td>${esc(u.status)}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">Not requested in the pilot yet.</p>'}
        <h2 class="section">Changes</h2>
        ${d.history.length ? `<table class="t"><tbody>${d.history.map((h) => `<tr><td>${fmtDateTime(h.at)}</td><td>${esc(h.by)}</td><td>${esc(HISTORY_WORDS[h.action] || h.action.replace(/^ASSAY_/, '').toLowerCase())}<br><span class="small muted">${esc(h.detail)}</span></td></tr>`).join('')}</tbody></table>` : '<p class="muted">No changes since it was imported.</p>'}
      </div>
    </div>
    <div class="section" id="outside">${assayOutsideHtml(a, d.outside)}</div>`;
  pageTop(app);
  const reload = () => renderAssay(app, id);
  wireAssayOutside($('#outside'), a, async () => { const y = window.scrollY; await reload(); window.scrollTo(0, y); });
  $('#check')?.addEventListener('click', (e) => act(e.currentTarget, async () => { await api('POST', `/api/ihc/assays/${a.id}/check`, {}); await getMeta(true); await reload(); }, 'Marked as checked'));
  $('#mxapprove')?.addEventListener('click', (e) => act(e.currentTarget, async () => { await api('POST', `/api/ihc/assays/${a.id}/approve-multiplex`, { note: $('#mxnote').value }); await renderAssay(app, id); }, 'Approved for ordering'));
  $('#mxunapprove')?.addEventListener('click', (e) => act(e.currentTarget, async () => { await api('POST', `/api/ihc/assays/${a.id}/approve-multiplex`, { approve: false }); await renderAssay(app, id); }, 'Approval withdrawn'));
  $('#retire')?.addEventListener('click', (e) => {
    const reason = prompt(`Retire ${a.name} (#${a.id})? It stays in the catalog but can no longer be requested. Reason:`, '');
    if (!reason) return;
    act(e.currentTarget, async () => { await api('POST', `/api/ihc/assays/${a.id}/retire`, { reason }); await getMeta(true); await reload(); }, 'Assay retired');
  });
  $('#restore')?.addEventListener('click', (e) => act(e.currentTarget, async () => { await api('POST', `/api/ihc/assays/${a.id}/restore`, {}); await getMeta(true); await reload(); }, 'Assay is active again'));
}

// ---------- add or edit an assay ----------
// Labels for the fixative check boxes, in the words the catalog uses.
const FIX_LABEL = { NBF: '10% NBF', PFA: '4% PFA', Ethanol: '70% ethanol', Frozen: 'Frozen (OCT)' };
// Adds or removes one term in a list such as "Mouse, Human" or "4% PFA/ sucrose/ OCT", keeping the separators and
// anything else as written. Removing takes out only the parts that carry that term and nothing else the LIMS reads.
function toggleTerm(textValue, term, on, tagsOfPart, tag) {
  const tokens = String(textValue || '').split(/(\s*[,;\/]\s*)/);   // [part, sep, part, sep, ...]
  const parts = tokens.filter((_, i) => i % 2 === 0);
  const has = parts.some((p) => tagsOfPart(p).includes(tag));
  if (on) return has ? textValue : [String(textValue || '').trim(), term].filter(Boolean).join(', ');
  const out = [];
  for (let i = 0; i < tokens.length; i += 2) {
    const p = tokens[i]; const tags = tagsOfPart(p);
    if (tags.includes(tag) && tags.every((t) => t === tag)) continue;
    if (out.length) out.push(tokens[i - 1] || ', ');
    out.push(p);
  }
  return out.join('').trim();
}

export async function renderAssayEdit(app, id, params = new URLSearchParams()) {
  const [meta, choices] = await Promise.all([getMeta(), api('GET', '/api/ihc/choices')]);
  const detail = id ? await api('GET', `/api/ihc/assays/${id}`) : null;
  const a = detail ? detail.assay : null;
  // "Add RNAscope probe" starts with the usual ACD wording, so the probe is read as RNAscope.
  const probe = !a && params.get('kind') === 'rnascope' ? { name: 'RNAscope ', manufacturer: 'Advanced Cell Diagnostics (ACD)', kit: 'RNAscope 2.5 LS Reagent Kit - BROWN (Leica BOND RX)', dilution: 'Ready to use (C1)', clonality: 'Not applicable', host: 'Not applicable', clone: 'N/A' } : null;
  const v = (k) => esc(a?.[k] ?? probe?.[k] ?? '');
  const list = (k) => `<datalist id="dl-${k}">${(choices[k] || []).map((x) => `<option value="${esc(x)}">`).join('')}</datalist>`;
  const text = (k, label, { required = false, max = 600, hint = '', full = false, placeholder = '' } = {}) => `<div class="field ${full ? 'full' : ''}"><label for="f-${k}">${esc(label)}${required ? ' (required)' : ''}</label>
    <input id="f-${k}" value="${v(k)}" maxlength="${max}" ${required ? 'required' : ''} ${choices[k] ? `list="dl-${k}"` : ''} autocomplete="off" placeholder="${esc(placeholder)}">${choices[k] ? list(k) : ''}${hint ? `<span class="small muted">${hint}</span>` : ''}</div>`;
  const area = (k, label) => `<div class="field full"><label for="f-${k}">${esc(label)}</label>
    <div class="pair"><select id="pick-${k}" aria-label="Common ${esc(label.toLowerCase())}" style="max-width:46%">${options((choices[k] || []).map((x) => [x, x.length > 70 ? `${x.slice(0, 69)}…` : x]), '', { blank: 'Choose a common one…' })}</select></div>
    <textarea id="f-${k}" maxlength="600" style="margin-top:6px">${v(k)}</textarea></div>`;
  const select = (k, label, opts, value, { hint = '' } = {}) => `<div class="field"><label for="f-${k}">${esc(label)}</label><select id="f-${k}">${options(opts, value)}</select>${hint ? `<span class="small muted">${hint}</span>` : ''}</div>`;
  const keep = (opts, value) => (value && !opts.some(([k]) => k === value) ? [...opts, [value, value]] : opts);
  const hostOpts = keep([['', 'Not recorded'], ...choices.hosts.map((x) => [x, x])], a?.host);
  const checks = (k, tags, labelOf, have) => `<div class="field full"><span class="lbl">${k === 'species' ? 'Species' : 'Fixative'}</span>
    <div class="checks" id="chk-${k}">${tags.map((t) => `<label><input type="checkbox" value="${esc(t)}" ${have.includes(t) ? 'checked' : ''}> ${esc(labelOf(t))}</label>`).join('')}</div>
    <input id="f-${k}" value="${v(k)}" maxlength="200" style="margin-top:6px" aria-label="${k === 'species' ? 'Species' : 'Fixative'} as written" placeholder="Tick above, or type">
    <span class="small muted">Ticking a box adds it to the text; the text is what is saved, so anything else (such as "frozen only") can be typed.</span>
    <span class="small fitnote" id="note-${k}" aria-live="polite"></span></div>`;

  app.innerHTML = `
    <div class="crumb"><a href="#/molecular/assays">Assay catalog</a>${a ? ` / <a href="#/molecular/assay/${a.id}">#${a.id}</a>` : ''}</div>
    <h1 style="margin-top:8px">${a ? `Edit ${esc(a.name)}` : probe ? 'Add an RNAscope probe' : 'Add an assay'}</h1>
    ${probe ? '<p class="note info">Give the probe\'s name as ACD writes it (for example RNAscope Mm-Cd8a), its catalog number, the kit and the channel. Any name or kit that says RNAscope, BaseScope or miRNAscope is read as RNAscope and priced per slide by HP006017 (up to 3 probes on a slide).</p>' : ''}
    <p class="muted">The columns of the IHC database, plus the antibody details and coding the database has no columns for. Lists offer the values already in the catalog; you can still type a new one.</p>
    <form class="form" id="edit">
      <h2 class="full">Antibody</h2>
      ${text('name', 'Antibody (target)', { required: true, hint: 'The target as investigators search for it, e.g. CD8, Ki-67, F4/80.' })}
      ${text('clone', 'Antibody clone', { max: 60, placeholder: 'e.g. SP7, D8A8Y', hint: 'Type N/A for a polyclonal antibody or a kit.' })}
      ${text('diluent', 'Antibody diluent', { max: 120, placeholder: 'e.g. Bond Primary Antibody Diluent (AR9352)', hint: 'What the antibody is diluted in; printed on the bench worksheet.' })}
      ${select('host', 'Antibody host', hostOpts, a?.host || probe?.host || '')}
      ${select('clonality', 'Clonality', [['', 'Not recorded'], ...choices.clonalities.map((x) => [x, x === 'Not applicable' ? 'Not applicable (kit or reagent)' : x])], a?.clonality || probe?.clonality || '')}
      ${text('manufacturer', 'Manufacturer')}
      ${text('catalog', 'Catalog number')}
      <h2 class="full section">Protocol</h2>
      ${text('dilution', 'Dilution and time', { placeholder: 'e.g. 1:200 30\', 1:2000 ONRT' })}
      ${text('digestion', 'Proteolytic digestion')}
      ${area('retrieval', 'Antigen retrieval')}
      ${area('kit', 'Secondary antibody / detection kit')}
      ${select('platformSet', 'Platform', [['', 'Work out from the text'], ...choices.platforms.map((x) => [x, x])], a?.platformSet || '')}
      ${a?.components ? '<div class="field"><span class="lbl">Chromogen</span><div class="ro">From its two protocols</div><input type="hidden" id="f-chromogenSet" value=""></div>'
        : select('chromogenSet', 'Chromogen', [['', 'Work out from the text'], ...choices.chromogens.map((x) => [x, x])], a?.chromogenSet || '')}
      <p class="full small" id="readas" aria-live="polite"></p>
      ${checks('fixative', choices.fixTags, (t) => FIX_LABEL[t] || t, a?.fixTags || [])}
      ${checks('species', choices.speciesTags, (t) => t, a?.speciesTags || [])}
      ${text('control', 'Control tissue', { full: true, max: 600 })}
      <h2 class="full section">Cost and location</h2>
      ${a?.components || (a?.plex || 1) > 1 || (detail?.stock || []).length > 1 ? '<p class="full small muted" style="margin:0">A panel, double stain or multiplex takes the cost and location of each of its antibodies: from the price sheets, or typed on each antibody\'s own protocol.</p>'
        : ['RNAscope', 'TUNEL', 'β-gal'].includes(a?.kind) || probe ? '<p class="full small muted" style="margin:0">RNAscope probes and TUNEL or β-gal kits are not on the antibody price sheets and are not charged at cost.</p>' : `
      <p class="full small muted" style="margin:0">Normally read from the antibody price sheets (${d0(detail)}). Type them here only for an antibody the sheets do not have, or have wrong; leave blank to use the sheet.</p>
      <div class="field"><label for="f-costPerUl">Cost per µL ($)</label><input id="f-costPerUl" type="number" min="0" step="0.0001" value="${esc(a?.stockSet?.costPerUl ?? '')}" placeholder="from the price sheet"></div>
      <div class="field"><label for="f-storage">Stored at</label><select id="f-storage">${options([['4°C', '4 °C'], ['-20°C', '−20 °C'], ['-80°C', '−80 °C']], a?.stockSet?.storage || '', { blank: 'From the price sheet' })}</select></div>
      <div class="field full"><label for="f-rack">Location (rack)</label><input id="f-rack" list="dl-racks" maxlength="60" value="${esc(a?.stockSet?.rack || '')}" placeholder="from the price sheet, e.g. MHL Rabbit 1/2"><datalist id="dl-racks">${(choices.racks || []).map((x) => `<option value="${esc(x)}">`).join('')}</datalist></div>`}
      <h2 class="full section">Coding</h2>
      ${select('visibility', 'Public', choices.visibility, a?.visibility || 'Public')}
      ${select('preferred', 'Preferred', [['false', 'No'], ['true', 'Yes: offer it first for this target']], a?.preferred ? 'true' : 'false')}
      ${select('result', 'Result', choices.results, a?.result || '')}
      <div class="field full"><label for="f-notes">Notes (validation, lot, who to ask)</label><textarea id="f-notes" maxlength="1000">${v('notes')}</textarea></div>
      <div class="full actions" style="margin-top:6px"><button class="btn" type="submit">${a ? 'Save changes' : 'Add assay'}</button><a class="btn quiet" href="${a ? `#/molecular/assay/${a.id}` : '#/molecular/assays'}">Cancel</a></div>
    </form>`;
  pageTop(app);
  $('#f-name').focus();

  // Picking a common value fills the box; it can still be edited.
  for (const k of ['retrieval', 'kit']) $(`#pick-${k}`).addEventListener('change', (e) => { if (e.target.value) { $(`#f-${k}`).value = e.target.value; e.target.value = ''; preview(); } });
  // Check boxes for species and fixative edit the text; typing in the text updates the boxes.
  const wire = (k, labelOf, tagsOf) => {
    const box = $(`#chk-${k}`); const input = $(`#f-${k}`); const note = $(`#note-${k}`);
    const sync = () => { const have = tagsOf(input.value); $$('input', box).forEach((c) => { c.checked = have.includes(c.value); }); return have; };
    $$('input', box).forEach((c) => c.addEventListener('change', () => {
      const want = c.checked;
      input.value = toggleTerm(input.value, labelOf(c.value), want, tagsOf, c.value);
      const have = sync();
      note.textContent = want && !have.includes(c.value) ? `"${labelOf(c.value)}" was added, but the text as written is not read that way; edit the text.`
        : !want && have.includes(c.value) ? `"${labelOf(c.value)}" is part of a longer phrase; edit the text to remove it.` : '';
    }));
    input.addEventListener('input', () => { sync(); note.textContent = ''; });
  };
  wire('species', (t) => t, (s) => readSpecies(s).tags);
  wire('fixative', (t) => FIX_LABEL[t] || t, (s) => readFixatives(s));
  // What the LIMS will read the protocol as, so a wrong guess can be corrected with the two lists above it.
  const preview = () => {
    const f = { name: $('#f-name').value, kit: $('#f-kit').value, dilution: $('#f-dilution').value };
    const auto = classify(f);
    const d = applyDetection(auto, { platformSet: $('#f-platformSet').value, chromogenSet: $('#f-chromogenSet').value });
    $('#f-platformSet').options[0].textContent = a?.components ? `As built from its two protocols (${a.platformBuilt || a.platform})` : `Work out from the text (now ${auto.platform})`;
    if (!a?.components) $('#f-chromogenSet').options[0].textContent = `Work out from the text (now ${auto.chromogen})`;
    $('#readas').innerHTML = a?.components ? '<span class="muted">A double stain keeps the kind built from its two protocols; only a platform set by hand changes it.</span>'
      : `Read as: <strong>${esc(d.kind === 'TUNEL' && d.chromogen === 'Fluorescent' ? 'TUNEL (fluorescent)' : d.kind)}${d.plex > 1 ? ` ${d.plex}-plex` : ''}</strong>, ${esc(d.platform)}, ${esc(d.chromogen)}.`;
  };
  ['#f-name', '#f-kit', '#f-dilution'].forEach((s) => $(s).addEventListener('input', preview));
  ['#f-platformSet', '#f-chromogenSet'].forEach((s) => $(s).addEventListener('change', preview));
  preview();

  $('#edit').addEventListener('submit', (e) => {
    e.preventDefault();
    const body = Object.fromEntries([...meta.ihc.fields.map(([k]) => [k, $(`#f-${k}`).value]), ...['clone', 'diluent', 'host', 'clonality', 'platformSet', 'chromogenSet', 'visibility', 'result'].map((k) => [k, $(`#f-${k}`).value]),
      ['preferred', $('#f-preferred').value === 'true'], ['notes', $('#f-notes').value], ...($('#f-costPerUl') ? [['costPerUl', $('#f-costPerUl').value], ['storage', $('#f-storage').value], ['rack', $('#f-rack').value.trim()]] : [])]);
    act(e.submitter, async () => {
      const res = a ? await api('PATCH', `/api/ihc/assays/${a.id}`, body) : await api('POST', '/api/ihc/assays', body);
      await getMeta(true);
      navigate(`#/molecular/assay/${res.id}`);
      return res;
    }, a ? 'Saved' : 'Assay added');
  });
}


// The price sheet name (or names) behind an assay's cost and location, for the edit form's hint.
function d0(detail) { return (detail?.stock || []).some((x) => x.stock && !x.stock.byHand) ? 'matched on catalog number and maker' : 'none matched this assay yet'; }

// Cost per µL and location on the assay page: each antibody (a panel or double stain has several) as the price sheets
// give it, with what was typed on the assay.
function stockHtml(a, d) {
  const list = d.stock || [];
  if (a.kind === 'RNAscope' && !a.mix?.antibodies) return '<h2 class="section">Cost and location</h2><p class="small muted">RNAscope probes are not on the antibody price sheets.</p>';
  if (!list.length) return '';
  const row = (x) => {
    const st = x.stock;
    if (!st) return `<tr><td>${esc(x.name)}<br><span class="small muted">${esc([x.manufacturer, x.catalog].filter(Boolean).join(' '))}</span></td><td colspan="3" class="muted small">Not on the antibody price sheets</td></tr>`;
    return `<tr><td>${esc(x.name)}<br><span class="small muted">${esc([x.manufacturer, x.catalog].filter(Boolean).join(' '))}</span></td>
      <td class="n">${st.costPerUl != null ? `<strong>${money4(st.costPerUl)}</strong>/µL` : '<span class="muted small">no cost</span>'}${st.sizeUl ? `<br><span class="small muted">${st.sizeUl} µL${st.total != null && st.total > 0 ? ` for $${st.total.toFixed(2)}` : ', no price on the sheet'}</span>` : st.sizeText ? `<br><span class="small muted">${esc(st.sizeText)}</span>` : ''}</td>
      <td>${esc(fmtLoc(st)) || '<span class="muted small">no location</span>'}${st.location2 ? `<br><span class="small muted">Also ${esc(st.location2)}</span>` : ''}${st.note ? `<br><span class="small muted">${esc(st.note)}</span>` : ''}</td>
      <td class="small muted">${st.byHand ? 'Typed on the assay' : `Price sheet${st.alternatives ? ` (${st.alternatives + 1} sizes listed)` : ''}`}<br>${esc((st.files || []).join(', '))}</td></tr>`;
  };
  return `<h2 class="section">Cost and location</h2>
    <table class="t"><thead><tr><th>Antibody</th><th class="n">Cost per µL</th><th>Kept at</th><th>From</th></tr></thead><tbody>${list.map(row).join('')}</tbody></table>
    <p class="small muted">At ${150} µL a slide, ${a.dilution ? `the catalog dilution (${esc(a.dilution)})` : 'the dilution'} sets the µL of antibody per slide; the IHC request page works out each antibody's cost (HP009003).</p>`;
}
const fmtLoc = (st) => [st?.storage, st?.rack].filter(Boolean).join(', ');

// Molecular > Assay catalog > Build a multiplex: on its own, starting from ?with=ID,ID.
export async function renderMultiplexPage(app, params) {
  const meta = await getMeta();
  const ids = String(params.get('with') || '').split(',').map(Number).filter((x) => x > 0).slice(0, 12);
  const picked = [];
  for (const id of ids) { try { const d = await api('GET', `/api/ihc/assays/${id}`); picked.push({ ...d.assay, isDouble: !!d.assay.components }); } catch { /* skip */ } }
  app.innerHTML = `${ihcTabs('catalog', meta)}<div class="crumb"><a href="#/molecular/assays">Assay catalog</a></div><div id="mxbox" class="section" style="max-width:1000px"></div>`;
  multiplexBuilder($('#mxbox'), { meta, picked, onCreated: (a) => navigate(`#/molecular/assay/${a.id}`) });
  pageTop(app);
}
