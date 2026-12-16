// Whole-slide imaging: the scan queue (MHL numbers in the Scan area, with the scanner and magnification to use), the
// slide images whose data is in the LIMS, importing that data from the scanners' output folders, images without an MHL
// number, the four scanners, and one image's page. File headers are read in the browser by /lib/wsi.mjs (or by the
// server from the scanner folders); the images themselves are never copied, moved, renamed or uploaded, and there is
// no review step. A header report of sample files can be saved for working out where each scanner puts the barcode.
import { $, $$, api, esc, fmtDate, fmtDateTime, getMeta, act, pageTop, options, toast, saveFile } from '../ui.js';
import { readSlideFile, headerReport, headerReportText, IMAGE_EXTENSIONS, FOLDER_EXTENSIONS, LABEL_FIELDS, afiChannelFiles, showBytes } from '../lib/wsi.mjs';

const STATUS = { MATCHED: ['complete', 'On an MHL number'], UNMATCHED: ['warn', 'Not matched'], REMOVED: ['', 'Removed from the LIMS'] };
const badge = (s) => `<span class="badge ${STATUS[s]?.[0] || ''}">${STATUS[s]?.[1] || esc(s)}</span>`;
const slideText = (x) => [x.block && `block ${x.block}`, x.slide && `slide ${x.slide}`, x.stain, x.tissue].filter(Boolean).join(', ');
const TABS = [['queue', 'Scan queue'], ['images', 'Slide images'], ['import', 'Import image data'], ['unmatched', 'Not matched'], ['scanners', 'Scanners']];
// Addresses from before version 12 still open the nearest tab.
const OLD_TABS = { review: 'unmatched', recent: 'images' };
const scannerCell = (x) => `${esc(x.scannerName)}${x.scannerStated ? '' : ' <span class="badge" title="The file did not say which scanner; check it on the image page">?</span>'}<br><span class="muted">${esc(x.format)}${x.mag ? `, ${x.mag}x` : ''}${x.channels ? `, ${x.channels} channels` : ''}</span>`;

function imagesTable(rows) {
  if (!rows.length) return '<p class="empty">None.</p>';
  return `<table class="t"><thead><tr><th>MHL#</th><th>Slide</th><th>Scanner</th><th>Scanned</th><th>File</th><th></th></tr></thead><tbody>
    ${rows.map((x) => `<tr class="click" data-href="#/wsi/image/${x.id}">
      <td class="code">${esc(x.phl || '')}${x.requestNumber ? `<br><span class="small muted">${esc(x.requestNumber)}${x.zap ? ` · ${esc(x.zap)}` : ''}</span>` : ''}</td>
      <td class="small">${esc(slideText(x) || x.label || '')}${x.barcode ? `<br><span class="muted" style="word-break:break-all">barcode ${esc(x.barcode)}</span>` : ''}</td>
      <td class="small">${scannerCell(x)}</td>
      <td class="small">${fmtDate(x.scannedOn)} ${esc(x.scannedAt)}</td>
      <td class="small"><span title="${esc(x.path || x.fileName)}">${esc(x.fileName)}</span>${x.sizeBytes ? `<br><span class="muted">${showBytes(x.sizeBytes)}</span>` : ''}</td>
      <td><a class="btn small quiet" href="#/wsi/image/${x.id}">Open</a></td></tr>`).join('')}
  </tbody></table>`;
}

function unmatchedTable(rows) {
  if (!rows.length) return '<p class="empty">None: every imported image is on an MHL number.</p>';
  return `<table class="t"><thead><tr><th>File</th><th>Barcode in the file</th><th>Scanner</th><th>Scanned</th><th></th></tr></thead><tbody>
    ${rows.map((x) => `<tr class="click" data-href="#/wsi/image/${x.id}"><td class="small">${esc(x.fileName)}${x.path ? `<br><span class="muted">${esc(x.path)}</span>` : ''}</td>
      <td class="small" style="word-break:break-all">${x.barcode ? esc(x.barcode) : '<span class="muted">none</span>'}</td><td class="small">${scannerCell(x)}</td>
      <td class="small">${fmtDate(x.scannedOn)} ${esc(x.scannedAt)}</td><td><a class="btn small" href="#/wsi/image/${x.id}">Assign</a></td></tr>`).join('')}
  </tbody></table>`;
}

export async function renderWsi(app, tab = 'queue') {
  tab = OLD_TABS[tab] || (TABS.some(([k]) => k === tab) ? tab : 'queue');
  const [home, meta] = await Promise.all([api('GET', '/api/wsi'), getMeta()]);
  const counts = { unmatched: home.unmatched.length, queue: home.queue.reduce((n, q) => n + q.subjects.length, 0), images: home.matchedCount };
  app.innerHTML = `
    <h1>Whole-slide imaging</h1>
    <p class="muted">Slides are scanned on the Aperio AT2, Aperio GT 450, Aperio FL and Akoya PhenoImager HT. Each scanner reads the slide label's barcode and saves an image file to its folder. Point the LIMS at that folder and it imports each image's data (barcode, scanner, magnification, scan date, channels, and where the file is) onto its MHL number. The images stay where the scanner saved them: nothing is copied, moved or uploaded.</p>
    <nav class="subtabs" aria-label="WSI sections">${TABS.map(([k, l]) => `<a href="#/wsi/${k}" ${k === tab ? 'aria-current="page"' : ''}>${l}${counts[k] ? ` <span class="count">${counts[k]}</span>` : ''}</a>`).join('')}</nav>
    <div id="wsi" class="section"></div>`;
  pageTop(app);
  const box = $('#wsi');
  if (tab === 'images') imagesTab(box, home);
  else if (tab === 'unmatched') {
    box.innerHTML = `<h2>Images without an MHL number</h2><p class="small muted">No MHL number was found in the barcode or the file name: usually an unreadable or missing barcode, or a file named by hand. Open the image and assign it, or remove a test scan from the LIMS.</p>${unmatchedTable(home.unmatched)}
      ${home.removedCount ? `<details class="section"><summary>Removed from the LIMS (${home.removedCount})</summary><p class="small muted">Their records are kept so that reading the folder again does not bring them back. The files were not touched.</p>
        <table class="t"><thead><tr><th>File</th><th>Removed</th><th>Why</th></tr></thead><tbody>${home.removed.map((x) => `<tr class="click" data-href="#/wsi/image/${x.id}"><td class="small"><a href="#/wsi/image/${x.id}">${esc(x.fileName)}</a>${x.phl ? `<br><span class="muted">${esc(x.phl)}</span>` : ''}</td>
          <td class="small">${fmtDateTime(x.removed?.at)} ${esc(x.removed?.by || '')}</td><td class="small">${esc(x.removed?.reason || '')}</td></tr>`).join('')}</tbody></table></details>` : ''}`;
  } else if (tab === 'import') importTab(box, home);
  else if (tab === 'scanners') scannersTab(box, home);
  else queueTab(box, home, meta);
  // The Slide images tab binds its own rows each time it filters.
  if (tab !== 'images') $$('tr.click', box).forEach((tr) => tr.addEventListener('click', (e) => { if (!e.target.closest('a,button,input,label,select')) location.hash = tr.dataset.href; }));
}

// ---------- slide images ----------
const imagesFilter = { q: '', scanner: '' };
function imagesTab(box, home) {
  box.innerHTML = `
    <div class="toolbar" style="margin-top:0"><input id="wq" type="search" class="inp" style="flex:1 1 320px" placeholder="MHL#, request, ZAP, stain, tissue, barcode or file name" aria-label="Find slide images" value="${esc(imagesFilter.q)}">
      <select id="wsf" class="inp" aria-label="Scanner">${options([['', 'All scanners'], ...home.scanners.map((s) => [s.id, s.name])], imagesFilter.scanner)}</select></div>
    <p class="small muted" id="wcount"></p><div id="wlist"></div>`;
  const draw = () => {
    const q = imagesFilter.q.trim().toLowerCase();
    const rows = home.images.filter((x) => (!imagesFilter.scanner || x.scannerId === imagesFilter.scanner)
      && (!q || [x.phl, x.requestNumber, x.zap, x.barcode, x.fileName, x.label, x.stain, x.tissue, x.imageNumber].some((v) => String(v || '').toLowerCase().includes(q))));
    const shown = rows.slice(0, 300);
    $('#wcount').textContent = `${rows.length} image${rows.length === 1 ? '' : 's'}${rows.length > shown.length ? `, the newest ${shown.length} shown` : ''}${home.matchedCount > home.images.length ? ` (searching the newest ${home.images.length} of ${home.matchedCount})` : ''}. Newest scans first.`;
    $('#wlist').innerHTML = imagesTable(shown);
    $$('tr.click', $('#wlist')).forEach((tr) => tr.addEventListener('click', (e) => { if (!e.target.closest('a,button')) location.hash = tr.dataset.href; }));
  };
  $('#wq').addEventListener('input', (e) => { imagesFilter.q = e.target.value; draw(); });
  $('#wsf').addEventListener('change', (e) => { imagesFilter.scanner = e.target.value; draw(); });
  draw();
}

// ---------- queue ----------
function queueTab(box, home, meta) {
  const name = (id) => home.scanners.find((s) => s.id === id)?.name || id;
  const sel = new Set();
  box.innerHTML = home.queue.length ? `
    <p class="small muted">MHL numbers waiting in the Scan area, by request. The scanner and magnification come from the request: fluorescent stains go to the PhenoImager HT (Opal) or the Aperio FL, brightfield at 40x to the GT 450 and at 20x to the AT2. Images counts the images imported for each MHL number so far.</p>
    ${home.queue.map((q) => `
      <div class="panel section">
        <div class="row"><h3 style="margin:0"><a href="#/request/${q.requestId}">${esc(q.number)}</a> <span class="muted small">${esc(q.pi)}, ${esc(q.type)}${q.zap ? `, ${esc(q.zap)}` : ''}</span></h3><span class="spacer"></span>
          <span class="badge info">${esc(name(q.scanner))}</span> <span class="badge">${q.mag}x</span>${q.fluorescent ? ' <span class="badge k-opal">fluorescent</span>' : ''} <span class="small muted">Due ${fmtDate(q.due)}</span></div>
        ${q.stains.length ? `<p class="small muted">Stains: ${esc(q.stains.join(', '))}${q.ihcNumber ? ` (${esc(q.ihcNumber)})` : ''}</p>` : ''}
        <table class="t"><thead><tr><th><span hidden>Select</span></th><th>MHL#</th><th>Animal or sample</th><th>In Scan since</th><th class="n">Images</th>${q.expectedPer ? '<th class="n">Expected</th>' : ''}</tr></thead><tbody>
          ${q.subjects.map((s) => `<tr><td><input type="checkbox" data-sel="${s.id}" aria-label="Select ${esc(s.phl)}"></td><td class="code">${esc(s.phl)}${s.priority === 'S' ? ' <span class="badge stat">STAT</span>' : ''}</td><td>${esc(s.label)}</td>
            <td class="small">${fmtDate(s.since)}</td><td class="n">${s.images || ''}</td>
            ${q.expectedPer ? `<td class="n small muted">about ${q.expectedPer}</td>` : ''}</tr>`).join('')}
        </tbody></table>
      </div>`).join('')}
    <div class="actions noprint"><button class="btn quiet" type="button" id="print">Print scan list</button><button class="btn" type="button" id="done">Scanning done: move on</button></div>
    <p class="small muted noprint">Expected is the number of scans in the estimate divided by the MHL numbers on the request. Scanning done moves the selected MHL numbers to the next work area.</p>
    <div id="scanlist" class="print-only"></div>`
    : '<p class="empty">Nothing is waiting for scanning. MHL numbers appear here when they are moved to the Scan area.</p>';
  $$('[data-sel]', box).forEach((c) => c.addEventListener('change', () => { if (c.checked) sel.add(Number(c.dataset.sel)); else sel.delete(Number(c.dataset.sel)); }));
  const picked = () => (sel.size ? [...sel] : home.queue.flatMap((q) => q.subjects.map((s) => s.id)));
  $('#print')?.addEventListener('click', () => {
    const ids = new Set(picked());
    $('#scanlist').innerHTML = `<h2>Scan list ${fmtDate(meta.today)}</h2>${home.queue.map((q) => {
      const subs = q.subjects.filter((s) => ids.has(s.id));
      return subs.length ? `<h3>${esc(q.number)}: ${esc(name(q.scanner))}, ${q.mag}x${q.fluorescent ? ', fluorescent' : ''}</h3><table class="t"><thead><tr><th>Done</th><th>MHL#</th><th>Animal or sample</th><th>Slides</th><th>Notes</th></tr></thead><tbody>
        ${subs.map((s) => `<tr><td class="tick"><span class="box"></span></td><td class="code">${esc(s.phl)}</td><td>${esc(s.label)}</td><td>${q.expectedPer ? `about ${q.expectedPer}` : ''}</td><td></td></tr>`).join('')}</tbody></table>` : '';
    }).join('')}`;
    window.print();
  });
  $('#done')?.addEventListener('click', (e) => act(e.currentTarget, async () => {
    if (!sel.size) { toast('Select the MHL numbers that are finished.', 'error'); return; }
    try { await api('POST', '/api/wsi/complete', { subjectIds: [...sel] }); }
    catch (err) {
      if (!/no slide image in the LIMS/.test(err.message) || !confirm(`${err.message}\n\nMove on anyway?`)) throw err;
      await api('POST', '/api/wsi/complete', { subjectIds: [...sel], force: true, note: 'Confirmed on the scan queue' });
    }
    await getMeta(true); await renderWsi(document.querySelector('#app'), 'queue');
    toast('Moved on to the next work area');
  }));
}

// ---------- importing image data ----------
let folderHandle = null;
let lastScanner = '';
let lastSince = '';
const fileReaderOf = (f) => ({ size: f.size, readAt: async (o, l) => new Uint8Array(await f.slice(o, Math.min(f.size, o + l)).arrayBuffer()) });
const extOf = (n) => (String(n).match(/\.[^.]+$/) || [''])[0].toLowerCase();
// An .afi is a short XML list; a stray huge file with that extension is not read whole.
const afiText = (f) => f.slice(0, 512 * 1024).text();
const RECENT_MS = 120_000;

// Reads the headers of the image files in a list of { file, path }. Channel .svs files listed by an .afi are part of
// that image and are not imported on their own. From a folder, only the scanners' own formats are read (exported
// TIFFs are left alone), and files changed in the last two minutes are left until the next read, in case the scanner
// is still writing them. since (yyyy-mm-dd) leaves older files alone; a share like P:\Static holds years of scans, so
// one read takes at most MAX_READ new files, newest first.
const MAX_READ = 2000;
async function readHeaders(entries, known, progress, { folder = false, since = '', knownNames = new Set() } = {}) {
  const exts = folder ? FOLDER_EXTENSIONS : IMAGE_EXTENSIONS;
  const byName = new Map(entries.map((e) => [e.file.name.toLowerCase(), e]));
  const referenced = new Set(); const out = []; let skipped = 0; let recent = 0; let older = 0;
  for (const e of entries.filter((x) => /\.afi$/i.test(x.file.name))) for (const n of afiChannelFiles(await afiText(e.file))) referenced.add(n.toLowerCase());
  const images = entries.filter((e) => exts.includes(extOf(e.file.name)) && !referenced.has(e.file.name.toLowerCase()));
  const from = /^\d{4}-\d{2}-\d{2}$/.test(since) ? new Date(`${since}T00:00:00`).getTime() : 0;
  const todo = images.filter((e) => {
    if (known.has(`${(e.path || e.file.name).toLowerCase()}|${e.file.size}`)) { skipped++; return false; }
    // Imported by another route (the server reading the share, another folder pick): known by name and size.
    if (!/\.afi$/i.test(e.file.name) && knownNames.has(`${e.file.name.toLowerCase()}|${e.file.size}`)) { skipped++; return false; }
    if (from && e.file.lastModified && e.file.lastModified < from) { older++; return false; }
    if (folder && e.file.lastModified && Date.now() - e.file.lastModified < RECENT_MS) { recent++; return false; }
    return true;
  }).sort((x, y) => (y.file.lastModified || 0) - (x.file.lastModified || 0));
  const more = Math.max(0, todo.length - MAX_READ);
  let done = 0;
  for (const e of todo.slice(0, MAX_READ)) {
    progress(++done, Math.min(todo.length, MAX_READ));
    if (referenced.has(e.file.name.toLowerCase())) continue;
    try {
      const info = await readSlideFile({ name: e.file.name, size: e.file.size, readAt: fileReaderOf(e.file).readAt, readText: () => afiText(e.file),
        resolve: async (n) => { const g = byName.get(String(n).split(/[\\/]/).pop().toLowerCase()); if (!g) return null; referenced.add(g.file.name.toLowerCase()); return fileReaderOf(g.file); } });
      for (const n of info.refers || []) referenced.add(String(n).split(/[\\/]/).pop().toLowerCase());
      out.push({ ...info, path: e.path || '' });
    } catch (err) { out.push({ fileName: e.file.name, format: 'UNREADABLE', sizeBytes: e.file.size }); }
  }
  return { files: out.filter((f) => !referenced.has(f.fileName.toLowerCase())), skipped, recent, older, more, ignored: entries.length - images.length };
}

async function walkDirectory(handle, prefix = '', depth = 0, out = []) {
  for await (const entry of handle.values()) {
    const p = `${prefix}${handle.name}\\`;
    if (entry.kind === 'file') out.push({ file: await entry.getFile(), path: `${p}${entry.name}` });
    else if (entry.kind === 'directory' && depth < 4) await walkDirectory(entry, p, depth + 1, out);
  }
  return out;
}

function importTab(box, home) {
  const server = !window.MHL_LOCAL;
  const canPick = typeof window.showDirectoryPicker === 'function';
  box.innerHTML = `
    <div class="split even">
      <div class="panel">
        <h2>Point it at a scanner's folder</h2>
        <p class="small">Choose the folder a scanner saves to (for example the AT2's <code>P:\\Static</code>). Every .svs, .afi and .qptiff in it and its subfolders is read, but only each file's header (the scanner's notes about the image), never the image itself, so large images are quick. The LIMS keeps what the header says and where the file is. Images already imported are skipped, and files changed in the last two minutes wait for the next read, so the same folder can be read again after each run.</p>
        <p class="small"><strong>Nothing is copied, moved, renamed or uploaded.</strong> The image files stay exactly where the scanner saved them.</p>
        <div class="field"><label for="wscan">Scanner</label><select id="wscan">${options([['', 'Work it out from each file'], ...home.scanners.map((s) => [s.id, s.name])], lastScanner)}</select></div>
        <div class="field"><label for="wsince">Only files saved on or after (optional)</label><input id="wsince" type="date" value="${esc(lastSince)}">
          <span class="small muted">A share like the AT2's <code>P:\\Static</code> holds years of scans. One read takes at most ${MAX_READ.toLocaleString('en-US')} new files, newest first; read again for the rest.</span></div>
        <div class="actions">${canPick ? `<button class="btn" type="button" id="pick">Choose a folder</button>${folderHandle ? `<button class="btn quiet" type="button" id="again">Read ${esc(folderHandle.name)} again</button>` : ''}`
          : '<label class="btn" for="wdir">Choose a folder</label><input id="wdir" type="file" webkitdirectory multiple hidden>'}</div>
        <h3 class="section">Or choose files</h3>
        <input type="file" id="wfiles" multiple accept="${IMAGE_EXTENSIONS.join(',')}" aria-label="Slide image files">
        <p class="small muted">For an Aperio FL image, choose the .afi together with its channel .svs files. Sample files are in the pilot's <code>samples/scanners</code> folder.</p>
        <div id="wres" class="section" aria-live="polite"></div>
      </div>
      <div>
        ${server ? `<div class="panel"><h2>Read the scanner folders</h2>
          <p class="small">The pilot server reads the output folder set for each scanner under Scanners and imports the data of new images. Files changed in the last two minutes are left until the next read, in case the scanner is still writing them.</p>
          <ul class="small">${home.scanners.map((s) => `<li>${esc(s.name)}: <code>${esc(s.folder || 'no folder set')}</code></li>`).join('')}</ul>
          <div class="actions"><button class="btn quiet" type="button" id="readsrv" ${home.scanners.some((s) => s.folder) ? '' : 'disabled'}>Read new images</button></div></div>` : ''}
        <div class="panel ${server ? 'section' : ''}"><h2>How images are matched</h2>
          <p class="small">From the barcode the scanner read on the slide label. MHL's labels are made with the lab's barcode template, whose 2D barcode holds about twenty fields separated by semicolons (requester; request; study; GUID; external ID; group; treatment; group comment; block; slide; fixative; stain; targets; species; tissue; …): the LIMS takes the MHL number from the GUID, with the block, slide, stain and tissue, and keeps the other fields with the image.</p>
          <p class="small">A barcode in any other form, the slide ID, the name stored in the file and the file name are searched for an MHL number such as <code>26000305-B2-S01</code> (MHL number, block 2, slide 1, with anything after kept as the stain). A file name that is only the scanner's image number, like the AT2's <code>17244495.svs</code>, is never read as an MHL number (set under Scanners). An image with no MHL number waits under Not matched until someone assigns it.</p>
          <p class="small">The scanner comes from the instrument ID in the file (set each scanner's IDs under Scanners), then the model the file states, then your choice here, then a guess from the file type. If your choice disagrees with the file, the image says so.</p></div>
        <div class="panel section"><h2>Sample headers for the LIMS team</h2>
          <p class="small">To check where each scanner puts the slide label's barcode, choose one or two image files from each scanner (an Aperio FL .afi with its channel .svs files). The LIMS reads their headers and saves a text report of everything in them, with no image pixels: usually well under a megabyte per file, so it can be emailed. Nothing is imported.</p>
          <input type="file" id="wsample" multiple accept="${IMAGE_EXTENSIONS.join(',')}" aria-label="Sample image files for the header report">
          <div id="wsres" class="small section" aria-live="polite"></div></div>
      </div>
    </div>
    ${home.runs.length ? `<h2 class="section">Recent imports</h2><table class="t"><thead><tr><th>From</th><th>When</th><th>By</th><th class="n">Images</th><th class="n">Already imported</th></tr></thead><tbody>
      ${home.runs.map((r) => `<tr><td>${esc(r.label)}</td><td class="small">${fmtDateTime(r.importedAt)}</td><td>${esc(r.importedBy)}</td><td class="n">${r.count}</td><td class="n">${r.skipped || ''}</td></tr>`).join('')}</tbody></table>` : ''}`;
  // The result box is looked up each time. After an import the tab is drawn again (fresh counts, Recent imports, and
  // "Read again" after choosing a folder) and the result is put back.
  const out = () => $('#wres');
  const redraw = async (html) => { await renderWsi(document.querySelector('#app'), 'import'); const box2 = $('#wres'); if (box2) box2.innerHTML = html; };
  const send = async (entries, label, source) => {
    const scannerId = lastScanner = $('#wscan')?.value || '';
    const folder = source === 'folder';
    lastSince = $('#wsince')?.value || '';
    const since = folder ? lastSince : '';   // the date is for folders; files chosen one by one are all read
    out().innerHTML = '<p class="small muted">Reading…</p>';
    const { keys, nameKeys } = await api('GET', '/api/wsi/known');
    const { files, skipped, recent, older, more, ignored } = await readHeaders(entries, new Set(keys), (i, n) => { const o = out(); if (o) o.innerHTML = `<p class="small muted">Reading ${i} of ${n}…</p>`; }, { folder, since, knownNames: new Set(nameKeys || []) });
    const extra = `${older ? `, ${older} saved before ${esc(since)} left alone` : ''}${recent ? `, ${recent} changed in the last two minutes (read again shortly)` : ''}${ignored ? `, ${ignored} other files ignored` : ''}${more ? `. <strong>${more} more new files</strong>: read again for the next ${MAX_READ.toLocaleString('en-US')}` : ''}`;
    if (!files.length) { await redraw(`<p class="small">No new images${skipped ? `: ${skipped} already imported` : ''}${extra}.</p>`); return; }
    const res = await api('POST', '/api/wsi/import', { source, label, scannerId, files });
    await getMeta(true);
    await redraw(`<p class="small"><strong>${res.imported} imported</strong> (${res.matched} on MHL numbers${res.unmatched ? `, <a href="#/wsi/unmatched">${res.unmatched} without an MHL number</a>` : ''})${res.duplicates + skipped ? `, ${res.duplicates + skipped} already imported` : ''}${res.unreadable ? `, ${res.unreadable} could not be read` : ''}${extra}.</p>
      ${res.notMoved?.length ? `<div class="note"><strong>Not moved to Scan (${res.notMoved.length}):</strong><ul class="small">${res.notMoved.slice(0, 10).map((m) => `<li>${esc(m)}</li>`).join('')}${res.notMoved.length > 10 ? `<li>and ${res.notMoved.length - 10} more</li>` : ''}</ul></div>` : ''}
      ${res.results.length ? `<ul class="small">${res.results.slice(0, 20).map((x) => `<li><a href="#/wsi/image/${x.id}">${esc(x.fileName)}</a>: ${x.phl ? `${esc(x.phl)}${slideText(x) ? `, ${esc(slideText(x))}` : ''}` : '<span class="fitnote">no MHL number</span>'} · ${esc(x.scannerName)}</li>`).join('')}${res.results.length > 20 ? `<li class="muted">and ${res.results.length - 20} more</li>` : ''}</ul>` : ''}`);
  };
  $('#wfiles').addEventListener('change', (e) => act(null, async () => {
    const chosen = [...e.target.files]; e.target.value = '';
    await send(chosen.map((file) => ({ file, path: '' })), `${chosen.length} chosen file${chosen.length === 1 ? '' : 's'}`, 'files');
  }));
  $('#pick')?.addEventListener('click', () => act(null, async () => {
    try { folderHandle = await window.showDirectoryPicker({ mode: 'read' }); } catch (err) { if (err.name === 'AbortError') return; throw err; }
    await send(await walkDirectory(folderHandle), `Folder ${folderHandle.name}`, 'folder');
  }));
  $('#again')?.addEventListener('click', () => act(null, async () => send(await walkDirectory(folderHandle), `Folder ${folderHandle.name}`, 'folder')));
  $('#wdir')?.addEventListener('change', (e) => act(null, async () => {
    const chosen = [...e.target.files]; e.target.value = '';
    await send(chosen.map((file) => ({ file, path: file.webkitRelativePath.replace(/\//g, '\\') })), 'Chosen folder', 'folder');
  }));
  $('#readsrv')?.addEventListener('click', (e) => act(e.currentTarget, async () => {
    const res = await api('POST', '/api/wsi/read-folders', {});
    await getMeta(true);
    await redraw(res.scanners.map((r) => `<p class="small"><strong>${esc(r.scanner)}</strong>: ${r.error ? `<span class="fitnote">${esc(r.error)}</span>` : `${r.imported || 0} imported${r.unmatched ? ` (${r.unmatched} without an MHL number)` : ''}${r.duplicates ? `, ${r.duplicates} already imported` : ''}${r.recent ? `, ${r.recent} still being written` : ''}${r.older ? `, ${r.older} older than the scanner's date left alone` : ''}${r.errors ? `, ${r.errors} could not be read` : ''}${r.more ? `. <strong>${r.more} more new files</strong>: read again for the next batch` : ''}`}</p>`).join('') || '<p class="small muted">No scanner has a folder set.</p>');
  }));
  $('#wsample').addEventListener('change', (e) => act(null, async () => {
    const chosen = [...e.target.files]; e.target.value = '';
    const res = $('#wsres');
    if (!chosen.length) return;
    const byName = new Map(chosen.map((f) => [f.name.toLowerCase(), f]));
    const reports = [];
    for (const [i, f] of chosen.entries()) {
      res.textContent = `Reading ${i + 1} of ${chosen.length}…`;
      reports.push(await headerReport({ name: f.name, size: f.size, readAt: fileReaderOf(f).readAt, readText: () => afiText(f),
        resolve: async (n) => { const g = byName.get(String(n).split(/[\\/]/).pop().toLowerCase()); return g ? fileReaderOf(g) : null; } }));
    }
    const meta = await getMeta();
    const now = new Date();
    const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`;
    const txt = headerReportText(reports, { at: now.toLocaleString('en-US'), by: meta.settings?.initials || '', app: 'the MHL LIMS pilot' });
    saveFile(`slide-image-headers-${stamp}.txt`, 'text/plain;charset=utf-8', txt);
    res.innerHTML = `Saved <strong>slide-image-headers-${stamp}.txt</strong> to your downloads (${reports.length} file${reports.length === 1 ? '' : 's'}, ${showBytes(new TextEncoder().encode(txt).length)}). ${reports.filter((r) => r.read?.barcode).length} of them have a barcode the LIMS already reads.`;
  }));
}

// ---------- scanners ----------
function scannersTab(box, home) {
  const server = !window.MHL_LOCAL;
  box.innerHTML = `<div class="scanners">${home.scanners.map((s) => `
    <form class="panel form" data-scanner="${s.id}" style="grid-template-columns:1fr 1fr">
      <div class="full row"><h3 style="margin:0">${esc(s.name)}</h3><span class="spacer"></span><span class="badge ${s.status === 'Available' ? 'complete' : s.status === 'In use' ? 'info' : 'warn'}">${esc(s.status)}</span></div>
      <p class="full small muted" style="margin:0">${esc(s.about)} ${esc(s.modes.join(', '))}; ${s.mags.map((m) => `${m}x`).join(', ')}.</p>
      <div class="field"><label for="st-${s.id}">Status</label><select id="st-${s.id}" data-f="status">${options(['Available', 'In use', 'Maintenance', 'Out of service'], s.status)}</select></div>
      <div class="field"><label for="se-${s.id}">Instrument IDs in its files</label><input id="se-${s.id}" data-f="serials" value="${esc(s.serials.join(', '))}" placeholder="ScanScope ID, serial or computer name"></div>
      <div class="field full"><label for="fo-${s.id}">Output folder${server ? '' : ' (used by the server version)'}</label><input id="fo-${s.id}" data-f="folder" value="${esc(s.folder)}" placeholder="e.g. S:\\Scans\\${esc(s.id)}"></div>
      <div class="field"><label for="fn-${s.id}">Its file names are</label><select id="fn-${s.id}" data-f="fileNames">${options([['number', 'Its own image numbers (e.g. 17244495.svs)'], ['slide', 'Named after the slide (may hold the MHL number)']], s.fileNames)}</select></div>
      <div class="field"><label for="si-${s.id}">Read files saved on or after${server ? '' : ' (server version)'}</label><input id="si-${s.id}" type="date" data-f="since" value="${esc(s.since)}"></div>
      <div class="field full"><label for="no-${s.id}">Notes</label><input id="no-${s.id}" data-f="notes" value="${esc(s.notes)}" maxlength="500"></div>
      <div class="full row"><span class="small muted">${s.images ? `${s.images} image${s.images === 1 ? '' : 's'} imported · ` : ''}${s.lastScan.trim() ? `last scan ${esc(s.lastScan)}` : 'no images imported yet'}</span><span class="spacer"></span><button class="btn small quiet" type="submit">Save</button></div>
    </form>`).join('')}</div>
    <p class="small muted section">Instrument IDs: the Aperio files carry a ScanScope ID, and PhenoImager HT files a computer name. With them set, each image is put on the right scanner even when files are read from a shared folder. The IDs shown in the pilot are examples that match the sample files.</p>
    <p class="small muted">File names: the AT2 saves to <code>P:\\Static</code> and names each file with its own 8-digit image number. Those look like MHL numbers but are not, so for a scanner set to "its own image numbers" a file name that is only a number is never read as an MHL number: its slides are found from the label barcode the scanner writes into the file.</p>`;
  $$('form[data-scanner]', box).forEach((f) => f.addEventListener('submit', (e) => {
    e.preventDefault();
    const body = Object.fromEntries($$('[data-f]', f).map((el) => [el.dataset.f, el.value]));
    act(e.submitter, async () => { await api('PUT', `/api/wsi/scanners/${f.dataset.scanner}`, body); await getMeta(true); await renderWsi(document.querySelector('#app'), 'scanners'); }, 'Scanner saved');
  }));
}

// ---------- one image ----------
export async function renderWsiImage(app, id) {
  const d = await api('GET', `/api/wsi/images/${id}`);
  const x = d.image;
  const removed = x.status === 'REMOVED';
  const found = x.idFrom === 'hand' ? `assigned by hand${x.idText ? ` from “${esc(x.idText)}”` : ''}` : x.idFrom ? `found in the ${esc(x.idFrom)} “${esc(x.idText)}”` : '';
  app.innerHTML = `
    <p class="crumb"><a href="#/wsi/${x.status === 'MATCHED' ? 'images' : 'unmatched'}">Whole-slide imaging</a></p>
    <div class="head"><h1 class="code">${esc(x.fileName)}</h1>${badge(x.status)}</div>
    <div class="facts"><span>${esc(x.scannerName)}${x.scannerStated ? '' : ' (not stated in the file)'}</span><span>${esc(x.format)}</span>${x.mag ? `<span>${x.mag}x</span>` : ''}${x.mpp ? `<span>${x.mpp} µm/pixel</span>` : ''}
      ${x.width && x.height ? `<span>${x.width.toLocaleString('en-US')} × ${x.height.toLocaleString('en-US')} px</span>` : ''}${x.sizeBytes ? `<span>${showBytes(x.sizeBytes)}</span>` : ''}<span>Scanned ${x.scannedOn ? `${fmtDate(x.scannedOn)} ${esc(x.scannedAt)}` : '(date not in the file)'}</span>
      ${x.serial ? `<span>Instrument ${esc(x.serial)}</span>` : ''}${x.operator ? `<span>Operator ${esc(x.operator)}</span>` : ''}</div>
    ${removed ? `<div class="note">Removed from the LIMS by ${esc(x.removed?.by || '')} on ${fmtDateTime(x.removed?.at)}: ${esc(x.removed?.reason || '')}. The file was not touched.</div>` : ''}
    ${d.subject ? `<p>Slide: <strong class="code">${esc(d.subject.phl)}</strong> ${esc(slideText(x))} · ${esc(d.subject.label)} · <a href="#/request/${d.request.id}/images">${esc(d.request.number)}</a> ${esc(d.request.piName)}
      ${found ? `<span class="small muted">(${found})</span>` : ''}</p>` : removed ? '' : '<p class="note">No MHL number was found in the barcode, slide ID or file name. Assign it below.</p>'}
    <div class="split wide-left section">
      <div>
        <dl class="dl wide">
          <dt>File</dt><dd>${x.path ? `<code>${esc(x.path)}</code> <button class="btn small quiet" type="button" id="copy">Copy path</button>` : esc(x.fileName)}</dd>
          ${x.imageNumber ? `<dt>Scanner image number</dt><dd class="code">${esc(x.imageNumber)}</dd>` : ''}
          <dt>Barcode</dt><dd>${x.barcode ? `<span class="code" style="word-break:break-all">${esc(x.barcode)}</span>` : '<span class="muted">not in the file</span>'}</dd>
          ${x.slideId ? `<dt>Slide ID</dt><dd>${esc(x.slideId)}</dd>` : ''}${x.internalName ? `<dt>Name in the file</dt><dd>${esc(x.internalName)}</dd>` : ''}
          <dt>Label and overview</dt><dd>${x.format === 'QPTIFF' || x.format === 'AFI' ? '<span class="muted">Not read for this file type</span>' : `${x.hasLabel ? 'Label image' : 'No label image'}${x.hasMacro ? ', slide overview' : ''}`}</dd>
          <dt>Scan code</dt><dd><span class="code">${esc(d.scanCode.code)}</span> ${esc(d.scanCode.description)}${d.scanCode.assumption ? ` <span class="small muted">${esc(d.scanCode.assumption)}</span>` : ''}
            <br><span class="small muted">${d.charge ? `Charged before version 12 (${esc(d.charge.code)}, ${esc(d.charge.status.toLowerCase())}).` : `Nothing is charged from here: scan charges are entered on the request's Charges tab${d.request ? `, and its <a href="#/request/${d.request.id}/images">Slide images</a> tab shows any scans not charged yet` : ''}.`}</span></dd>
          <dt>Viewer link</dt><dd><form id="lform" class="pair"><input id="link" value="${esc(x.link)}" placeholder="HALO Link or eSlide Manager address" aria-label="Viewer link"><button class="btn small quiet" type="submit">Save</button></form>
            ${x.link ? `<a href="${esc(x.link)}" target="_blank" rel="noopener noreferrer">Open in the viewer</a>` : '<span class="small muted">Open the file in ImageScope, Phenochart or HALO from its path.</span>'}</dd>
        </dl>
        ${x.labelFields ? `<h2 class="section">From the slide label</h2><p class="small muted">The fields of the label's barcode, as the lab's barcode template lays them out.</p>
          <dl class="dl wide">${LABEL_FIELDS.filter(([k]) => x.labelFields[k] && !/^target\d$/.test(k)).map(([k, name]) => `<dt>${esc(name)}</dt><dd>${esc(x.labelFields[k])}</dd>`).join('')}
            ${x.labelFields.targets?.length ? `<dt>Targets</dt><dd>${esc(x.labelFields.targets.join(', '))}</dd>` : ''}</dl>` : ''}
        ${x.channels.length ? (() => {
          const has = (k) => x.channels.some((c) => c[k]);
          return `<h2 class="section">Channels</h2><table class="t"><thead><tr><th>Channel</th>${has('biomarker') ? '<th>Marker</th>' : ''}${has('exposure') ? '<th>Exposure</th>' : ''}${has('file') ? '<th>File</th>' : ''}</tr></thead><tbody>
            ${x.channels.map((c) => `<tr><td>${esc(c.name)}</td>${has('biomarker') ? `<td>${esc(c.biomarker || '')}</td>` : ''}${has('exposure') ? `<td>${esc(c.exposure || '')}</td>` : ''}${has('file') ? `<td class="small">${esc(c.file || '')}</td>` : ''}</tr>`).join('')}</tbody></table>`;
        })() : ''}
        ${x.warnings.length ? x.warnings.map((w) => `<p class="note small">${esc(w)}</p>`).join('') : ''}
        ${x.description ? `<details class="section"><summary>What the scanner wrote in the file</summary><pre class="code">${esc(x.description)}</pre></details>` : ''}
      </div>
      <div>
        ${removed ? '<div class="actions"><button class="btn" type="button" id="restore">Restore to the LIMS</button></div>' : `
          <h2>${x.status === 'UNMATCHED' ? 'Assign to a slide' : 'Wrong slide?'}</h2>
          <form class="form" id="assign" style="grid-template-columns:2fr 1fr 1fr"><div class="field"><label for="aphl">MHL# or slide ID</label><input id="aphl" value="${esc(d.subject?.phl || '')}" placeholder="26000305-B2-S01" style="text-transform:uppercase"></div>
            <div class="field"><label for="ablk">Block</label><input id="ablk" value="${esc(x.block)}" maxlength="6"></div><div class="field"><label for="asl">Slide</label><input id="asl" value="${esc(x.slide)}" maxlength="6"></div>
            <div class="full"><button class="btn ${x.status === 'UNMATCHED' ? '' : 'quiet'} small" type="submit">Assign</button></div></form>
          <div class="field section"><label for="wsc">Scanner</label><select id="wsc">${options(d.scanners.map((s) => [s.id, s.name]), x.scannerId)}</select></div>
          <h3 class="section">Remove from the LIMS</h3>
          <p class="small muted">For a test scan, a duplicate or a file deleted from the share. The file itself is not touched, and reading the folder again will not bring the record back.</p>
          <div class="pair"><input id="rmwhy" maxlength="300" placeholder="Why" aria-label="Why the image is removed"><button class="btn small quiet" type="button" id="remove">Remove</button></div>`}
        ${d.others.length ? `<h2 class="section">Other images of ${esc(d.subject.phl)}</h2><ul class="small">${d.others.map((o) => `<li><a href="#/wsi/image/${o.id}">${esc(o.fileName)}</a> <span class="muted">${esc(slideText(o))}${o.scannedOn ? ` · ${fmtDate(o.scannedOn)}` : ''}</span></li>`).join('')}</ul>` : ''}
        <h2 class="section">History</h2><ul class="small muted">${x.history.slice().reverse().map((h) => `<li>${fmtDateTime(h.at)} ${esc(h.by)}: ${esc(h.action)}</li>`).join('')}</ul>
      </div>
    </div>`;
  pageTop(app);
  const reload = () => renderWsiImage(app, id);
  $('#copy')?.addEventListener('click', async () => { try { await navigator.clipboard.writeText(x.path); toast('Path copied'); } catch { toast('Copy the path from the box.', 'error'); } });
  $('#lform').addEventListener('submit', (e) => { e.preventDefault(); act(null, async () => { await api('POST', `/api/wsi/images/${id}/link`, { link: $('#link').value }); await reload(); }, 'Link saved'); });
  $('#assign')?.addEventListener('submit', (e) => { e.preventDefault(); act(e.submitter, async () => { const res = await api('POST', `/api/wsi/images/${id}/assign`, { phl: $('#aphl').value, block: $('#ablk').value, slide: $('#asl').value }); if (res.warning) toast(res.warning, 'warn'); await getMeta(true); await reload(); }, 'Assigned'); });
  $('#wsc')?.addEventListener('change', (e) => act(null, async () => { await api('POST', `/api/wsi/images/${id}/scanner`, { scannerId: e.target.value }); await reload(); }, 'Scanner set'));
  $('#remove')?.addEventListener('click', (e) => act(e.currentTarget, async () => { await api('POST', `/api/wsi/images/${id}/remove`, { reason: $('#rmwhy').value }); await getMeta(true); await reload(); }, 'Removed from the LIMS'));
  $('#restore')?.addEventListener('click', (e) => act(e.currentTarget, async () => { await api('POST', `/api/wsi/images/${id}/restore`, {}); await getMeta(true); await reload(); }, 'Restored'));
}

// The request page's Slide images tab: the images imported for each MHL number, and scans by price-list code beside the
// scan charges on the request.
export function requestImagesHtml(d) {
  const by = d.subjects.map((s) => ({ s, imgs: d.images.filter((x) => x.subjectId === s.id) }));
  const sum = d.scanSummary || [];
  return `<div class="row"><p class="muted" style="margin:0">Slide image data imported from the scanners' folders for each MHL number. The images stay where the scanner saved them.</p><span class="spacer"></span><a class="btn small quiet" href="#/wsi/images">Whole-slide imaging</a></div>
    ${sum.length ? `<table class="t section" style="max-width:820px"><thead><tr><th>Scan code</th><th class="n">Images</th><th class="n">Slides imaged</th><th class="n">Charged</th><th class="n">Proposed</th></tr></thead><tbody>
      ${sum.map((x) => `<tr><td><span class="code">${esc(x.code)}</span> <span class="small muted">${esc(x.description)}</span></td><td class="n">${x.images}</td><td class="n">${x.slides}</td><td class="n">${x.charged}${x.upgraded ? `<br><span class="small warn-text" title="Charged at this code for slides later scanned at a dearer one">${x.upgraded} for slides rescanned at 40x</span>` : ''}</td>
        <td class="n">${x.proposed ? `<label><input type="checkbox" class="scanpick" value="${esc(x.code)}" data-units="${x.proposed}" checked ${d.request.status !== 'Cancelled' && d.request.chargeType === 'C' ? '' : 'disabled'}> <span class="badge warn">${x.proposed}</span></label>` : ''}</td></tr>`).join('')}
      </tbody></table>
      ${sum.some((x) => x.proposed) && d.request.status !== 'Cancelled' && d.request.chargeType === 'C' ? '<div class="actions" style="margin-top:6px"><button class="btn small" type="button" id="scanadd">Add the proposed scan charges</button></div>' : ''}
      <p class="small muted">The LIMS proposes one scan charge per slide imaged, less what is charged already: a rescan of the same block and slide is not counted again, and a slide scanned at 20x and at 40x is charged once, at 40x (fluorescence scanning counts on its own). A slide charged at 20x and later scanned at 40x stays charged at 20x unless that charge is voided. Check them and add them here, or enter scan charges on the <a href="#/request/${d.request.id}/charges">Charges</a> tab.</p>` : ''}
    <table class="t section"><thead><tr><th>MHL#</th><th>Animal or sample</th><th>Images</th></tr></thead><tbody>
    ${by.map(({ s, imgs }) => `<tr><td class="code">${esc(s.phl)}</td><td>${esc(s.label)}</td><td>${imgs.length ? imgs.map((x) => `<a href="#/wsi/image/${x.id}">${esc(slideText(x) || x.fileName)}</a> <span class="small muted">${esc(x.scannerName)}${x.mag ? ` ${x.mag}x` : ''}${x.scannedOn ? ` · ${fmtDate(x.scannedOn)}` : ''}</span>`).join('<br>') : '<span class="muted">—</span>'}</td></tr>`).join('')}
    </tbody></table>`;
}
