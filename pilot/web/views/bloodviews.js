// Bloodwork: importing results from the Genesis (Hemavet DMS export), VS2 and Piccolo (PuTTY logs, or listening to the
// analyzer's serial port directly), reviewing and releasing them, cytology, reference ranges, and the printable report.
import { $, $$, api, esc, fmtDate, fmtDateTime, getMeta, act, pageTop, options, navigate, toast, download } from '../ui.js';
import { readSheet, sniff } from '../lib/sheets.mjs';
import { decodeInstrumentText, showControls, cleanPrintout } from '../lib/bloodwork.mjs';

const KIND = { HEMATOLOGY: 'Hematology', CHEMISTRY: 'Chemistry' };
const STATUS = { TO_REVIEW: ['warn', 'To review'], UNMATCHED: ['warn', 'Unmatched'], RELEASED: ['complete', 'Released'], REJECTED: ['muted', 'Rejected'] };
const badge = (s) => `<span class="badge ${STATUS[s]?.[0] || ''}">${STATUS[s]?.[1] || s}</span>`;
const fmtVal = (a) => (a.value != null ? `${a.prefix || ''}${a.value}` : esc(a.text || '—'));
const flagCell = (f) => (f === 'H' ? '<b class="hi">H</b>' : f === 'L' ? '<b class="lo">L</b>' : esc(f || ''));
const rangeText = (r) => (r ? `${r.low ?? ''}–${r.high ?? ''}${r.source === 'lab' ? '' : ' *'}` : '');

function resultsTable(rows, { assign = false } = {}) {
  if (!rows.length) return '<p class="empty">None.</p>';
  return `<table class="t"><thead><tr><th>${assign ? 'Sample ID on the analyzer' : 'MHL#'}</th><th>${assign ? 'File' : 'Animal'}</th><th>Kind</th><th>Instrument</th><th>Tested</th><th class="n">Flags</th><th>Status</th><th></th></tr></thead><tbody>
    ${rows.map((r) => `<tr class="click" data-href="#/bloodwork/result/${r.id}">
      <td class="code">${assign ? `${esc(r.sampleId || '(blank)')}${r.suggestion ? `<br><span class="small" style="font-family:var(--body)">Did you mean <b>${esc(r.suggestion.phl)}</b>? <span class="muted">${esc(r.suggestion.reason)}</span></span>` : ''}` : `${esc(r.phl || '')}${r.zap ? `<br><span class="small muted">${esc(r.zap)}</span>` : ''}`}</td>
      <td class="small">${assign ? esc(r.fileName) : `${esc(r.label)}${r.groupCode ? `, ${esc(r.groupCode)}` : ''}${r.requestNumber ? `<br><span class="muted">${esc(r.requestNumber)}</span>` : ''}`}</td>
      <td>${KIND[r.kind]}${r.panel ? `<br><span class="small muted">${esc(r.panel)}</span>` : ''}</td><td class="small">${esc(r.instrumentName)}</td>
      <td class="small">${fmtDate(r.testedOn)} ${esc(r.testedAt)}</td><td class="n">${r.flagged ? `<span class="badge warn">${r.flagged}</span>` : ''}</td><td>${badge(r.status)}</td>
      <td><a class="btn small quiet" href="#/bloodwork/result/${r.id}">${r.status === 'UNMATCHED' ? 'Assign' : r.status === 'TO_REVIEW' ? 'Review' : 'Open'}</a></td></tr>`).join('')}
  </tbody></table>`;
}

export async function renderBloodwork(app, tab = 'review') {
  const [home, meta] = await Promise.all([api('GET', '/api/bloodwork'), getMeta()]);
  const tabs = [['review', `To review (${home.toReview.length + home.unmatched.length})`], ['waiting', `Waiting (${home.waiting.length})`], ['import', 'Import results'], ['captures', `Analyzer captures${home.captures.notRead ? ` (${home.captures.notRead} not read)` : ''}`],
    ['cytology', `Cytology (${home.cytology.length})`], ['ranges', 'Reference ranges'], ['recent', 'Released']];
  app.innerHTML = `
    <h1>Bloodwork</h1>
    <p class="muted">Hematology from the Genesis analyzer, chemistry from the VetScan VS2 and Piccolo, and cytology. Results are matched to animals by the MHL number typed on the analyzer, reviewed, then released, which creates the charge.</p>
    <nav class="subtabs" aria-label="Bloodwork sections">${tabs.map(([k, l]) => `<a href="#/bloodwork/${k}" ${k === tab ? 'aria-current="page"' : ''}>${l}</a>`).join('')}</nav>
    <div id="bw" class="section"></div>`;
  pageTop(app);
  const box = $('#bw');
  if (tab === 'import') importTab(box, home);
  else if (tab === 'captures') capturesTab(box, (await api('GET', '/api/bloodwork/captures')).captures);
  else if (tab === 'cytology') cytologyTab(box, home, meta);
  else if (tab === 'waiting') waitingTab(box, home, () => renderBloodwork(app, 'waiting'));
  else if (tab === 'ranges') await rangesTab(box, meta);
  else if (tab === 'recent') {
    box.innerHTML = `<h2>Released and rejected</h2>${resultsTable(home.recent)}
      <h2 class="section">Imports</h2><table class="t"><thead><tr><th>File</th><th>When</th><th>By</th><th class="n">Results</th></tr></thead><tbody>
      ${home.runs.map((r) => `<tr><td>${esc(r.fileName)}${r.layout ? ` <span class="small muted">(${esc(r.layout)} layout)</span>` : ''}</td><td class="small">${fmtDateTime(r.importedAt)}</td><td>${esc(r.importedBy)}</td><td class="n">${r.count}</td></tr>`).join('')}</tbody></table>`;
  } else {
    box.innerHTML = `
      <h2>Results to review</h2>
      <p class="small muted">Check each result against the printout and the animal, then release it. Flags are the instrument's (H or L on the printout) and the lab's, from the reference ranges.</p>
      ${resultsTable(home.toReview)}
      <h2 class="section">Sample IDs that are not MHL numbers</h2>
      <p class="small muted">Usually a typing slip on the analyzer. Open the result and assign it to the right MHL number.</p>
      ${resultsTable(home.unmatched, { assign: true })}`;
  }
  $$('tr.click', box).forEach((tr) => tr.addEventListener('click', (e) => { if (!e.target.closest('a,button')) location.hash = tr.dataset.href; }));
}

// ---------- waiting ----------
// Bloodwork and cytology the necropsy protocol says were collected, with nothing received yet (open question 87).
function waitingTab(box, home, reload) {
  box.innerHTML = `
    <h2>Waiting for results</h2>
    <p class="small muted" style="max-width:860px">Animals whose necropsy protocol ticks CBC, plasma chemistry or cytology, with no result (or cytology record) for them yet. Each line goes when its result is matched to the MHL number. If a sample is not coming (not enough blood, clotted), say so and it leaves the list. A tail snip is only a reminder on the necropsy page.</p>
    ${home.waiting.length ? `<table class="t"><thead><tr><th>MHL#</th><th>Animal</th><th>Request</th><th>Necropsy</th><th>Waiting for</th></tr></thead><tbody>
      ${home.waiting.map((w) => `<tr><td class="code">${esc(w.phl)}</td><td>${esc(w.label)}</td><td><a class="idtxt" href="#/request/${w.requestId}">${esc(w.requestNumber)}</a></td>
        <td>${fmtDate(w.necropsyDate)}${w.necropsyStatus === 'DRAFT' ? ' <span class="small muted">(draft)</span>' : ''}</td>
        <td>${w.waitingFor.map((x) => `<span class="badge warn">${esc(x.label)}</span> <button class="btn small quiet" type="button" data-nx="${w.subjectId}" data-k="${x.key}" data-l="${esc(x.label)}" data-p="${esc(w.phl)}">Not coming</button>`).join(' ')}</td></tr>`).join('')}</tbody></table>`
      : '<p class="empty">Nothing is waiting.</p>'}`;
  $$('[data-nx]', box).forEach((b) => b.addEventListener('click', () => {
    const reason = window.prompt(`${b.dataset.p}: why is the ${b.dataset.l.toLowerCase()} not coming?`, 'Not enough blood');
    if (!reason) return;
    act(b, async () => { await api('POST', '/api/bloodwork/not-expected', { subjectId: Number(b.dataset.nx), key: b.dataset.k, reason }); await reload(); }, `${b.dataset.l} for ${b.dataset.p} taken off the list`);
  }));
}

// ---------- import ----------
const SPEEDS = [1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200];
const CAPTURE_STATUS = { READ: ['complete', 'Read'], PARTIAL: ['warn', 'Partly read'], NOT_READ: ['warn', 'Not read'], JOINED: ['muted', 'Joined to the next'] };
const captureBadge = (s) => `<span class="badge ${CAPTURE_STATUS[s]?.[0] || ''}">${CAPTURE_STATUS[s]?.[1] || esc(s)}</span>`;
const SOURCE = { serial: 'Listener', paste: 'Pasted', file: 'File', folder: 'Instrument folder' };

function importTab(box, home) {
  const server = !window.MHL_LOCAL;
  box.innerHTML = `
    <div class="split even">
      <div class="panel">
        <h2>Import files</h2>
        <p class="small">Choose the PuTTY logs from the VS2 or Piccolo (.txt or .log) and the Hemavet DMS export (.xls, .xlsx or .csv). You can choose several at once. The files are read on this computer; a file imported twice is skipped. Printout text is kept under <a href="#/bloodwork/captures">Analyzer captures</a> as it arrived, so one that cannot be read is not lost.</p>
        <div class="field"><label for="inst">Chemistry analyzer</label><select id="inst">${options([['', 'Work it out from the printout'], ['VS2', 'VetScan VS2'], ['PICCOLO', 'Piccolo Xpress']], '')}</select></div>
        <div class="field"><label for="layout">Hemavet sheet layout</label><select id="layout">${options([['', 'Work it out from the sheet'], ['original', 'Original layout (Zaphod: Read files)'], ['extended', 'Newer layout with RDW-SD, PDW and PCT (Zaphod: Read new file format)']], '')}</select></div>
        <input type="file" id="bf" multiple accept=".txt,.log,.xls,.xlsx,.csv,.tsv,.htm,.html" aria-label="Instrument files">
        <div id="bres" class="section" aria-live="polite"></div>
        <p class="small muted">Sample files to try are in the pilot's <code>samples/instruments</code> folder.</p>
      </div>
      <div>
        <div class="panel" id="listenpanel"></div>
        <div class="panel section">
          <h2>Paste a printout</h2>
          <p class="small">Paste what PuTTY captured for one or more VS2 or Piccolo printouts.</p>
          <textarea id="paste" style="min-height:110px;font-family:var(--mono, monospace)" aria-label="Printout text"></textarea>
          <div class="actions"><button class="btn quiet" type="button" id="pastego">Import text</button></div>
        </div>
        ${server ? `<div class="panel section">
          <h2>Read the instrument folders</h2>
          <p class="small">Like Zaphod's Read Files buttons: imports every file in the folders below and moves each one it read into a Processed folder next to it. A file that cannot be read stays in the folder.</p>
          <p class="small">Chemistry: <code>${esc(home.folders.chemistry || 'not set')}</code><br>Hematology: <code>${esc(home.folders.hematology || 'not set')}</code> <a href="#/settings">Change</a></p>
          <div class="actions"><button class="btn quiet" type="button" id="readdir" ${home.folders.chemistry || home.folders.hematology ? '' : 'disabled'}>Read new files</button></div>
        </div>` : ''}
      </div>
    </div>`;
  const out = $('#bres');
  const report = (name, res) => {
    out.insertAdjacentHTML('beforeend', `<p class="small"><strong>${esc(name)}</strong>: ${res.error && !res.imported && !res.duplicates
      ? `<span class="fitnote">${esc(res.error)}</span>${res.captureId ? ` <a href="#/bloodwork/capture/${res.captureId}">See what it holds</a>` : ''}`
      : `${res.imported} imported (${res.matched} matched${res.unmatched ? `, <a href="#/bloodwork/review">${res.unmatched} unmatched</a>` : ''})${res.duplicates ? `, ${res.duplicates} already imported` : ''}${res.replaced ? `, ${res.replaced} earlier replaced` : ''}${res.layout ? `; ${esc(res.layout)} layout` : ''}${res.truncated ? '; <span class="fitnote">only part of the file was read</span>' : ''}${res.error ? ` <span class="fitnote">${esc(res.error)}</span>` : ''}`}</p>`);
  };
  const importFile = async (f) => {
    try {
      const bytes = new Uint8Array(await f.arrayBuffer());
      const kind = sniff(bytes, f.name);
      const textLike = /\.(txt|log)$/i.test(f.name) || (kind === 'csv' && !/\.csv$/i.test(f.name) && /VETSCAN|VS2|PICCOLO|Patient ID/i.test(decodeInstrumentText(bytes.slice(0, 4000))));
      if (textLike) return await api('POST', '/api/bloodwork/import', { fileName: f.name, text: decodeInstrumentText(bytes), instrument: $('#inst').value, source: 'file' });
      const { grid } = await readSheet(bytes, f.name);
      return await api('POST', '/api/bloodwork/import', { fileName: f.name, grid, layout: $('#layout').value });
    } catch (e) { return { error: e.message }; }
  };
  $('#bf').addEventListener('change', async (e) => {
    out.innerHTML = '';
    for (const f of e.target.files) report(f.name, await importFile(f));
    await getMeta(true);
    e.target.value = '';
  });
  $('#pastego').addEventListener('click', (e) => act(e.currentTarget, async () => {
    const res = await api('POST', '/api/bloodwork/import', { fileName: `Pasted ${new Date().toLocaleString()}`, text: $('#paste').value, instrument: $('#inst').value, source: 'paste' });
    report('Pasted text', res); if (!res.error) $('#paste').value = '';
    return res;
  }));
  $('#readdir')?.addEventListener('click', (e) => act(e.currentTarget, async () => {
    const res = await api('POST', '/api/bloodwork/read-folder', {});
    out.innerHTML = '';
    for (const f of res.files) report(f.name, f);
    if (!res.files.length) out.innerHTML = '<p class="small muted">No new files in the folders.</p>';
    return res;
  }));
  drawListener(home);
}

// The "Listen to an analyzer" panel: drawn again on its own when listening starts or stops, so the rest of the import
// page (the analyzer and layout chosen, the paste box, the import report) is left as it is.
function listenerHtml(home) {
  if (!('serial' in navigator)) return '<h2>Listen to an analyzer</h2><p class="small">This browser cannot talk to serial ports. Open the pilot in Microsoft Edge or Google Chrome to listen to an analyzer directly, or keep capturing with PuTTY and import the log.</p>';
  const st = serial?.settings || home.serialListener;
  const on = !!serial;
  const dis = on ? 'disabled' : '';
  return `
          <h2>Listen to an analyzer</h2>
          <p class="small">Instead of PuTTY: connect the VS2 or Piccolo serial cable to this computer, set the port as PuTTY has it (PuTTY: Connection &gt; Serial), choose the port, and print or resend results on the analyzer. Each printout is read when the analyzer stops sending.</p>
          <p class="small"><strong>Close PuTTY first.</strong> Windows lets one program at a time use a serial port, so this page and PuTTY cannot listen together. To compare them, capture a printout with PuTTY, close PuTTY, then resend the same result with this page listening.</p>
          <form class="form" id="sform" style="grid-template-columns:1fr 1fr 1fr" onsubmit="return false">
            <div class="field"><label for="baud">Speed (baud)</label><select id="baud" ${dis}>${options(SPEEDS.map(String), String(st.baudRate))}</select></div>
            <div class="field"><label for="dbits">Data bits</label><select id="dbits" ${dis}>${options(['8', '7'], String(st.dataBits))}</select></div>
            <div class="field"><label for="parity">Parity</label><select id="parity" ${dis}>${options([['none', 'None'], ['even', 'Even'], ['odd', 'Odd']], st.parity)}</select></div>
            <div class="field"><label for="sbits">Stop bits</label><select id="sbits" ${dis}>${options(['1', '2'], String(st.stopBits))}</select></div>
            <div class="field"><label for="flow">Flow control</label><select id="flow" ${dis}>${options([['none', 'None (also for PuTTY\'s XON/XOFF)'], ['hardware', 'Hardware (RTS/CTS)']], st.flowControl)}</select></div>
            <div class="field"><label for="gap">Quiet time before a printout is read (seconds)</label><input id="gap" type="number" min="3" max="60" value="${st.gapSeconds}" ${dis}></div>
            <div class="field"><label for="linst">Analyzer on this port</label><select id="linst" ${dis}>${options([['', 'Work it out from the printout'], ['VS2', 'VetScan VS2'], ['PICCOLO', 'Piccolo Xpress']], st.instrument || '')}</select></div>
            <div class="field full"><label><input type="checkbox" id="sig" ${st.signals ? 'checked' : ''} ${dis}> Turn on DTR and RTS (many analyzers send only when these are on, as PuTTY has them; untick to turn them off)</label></div>
          </form>
          <div class="actions"><button class="btn" type="button" id="listen">${on ? 'Stop listening' : 'Choose port and listen'}</button></div>
          <p class="small ${serial?.state === 'lost' ? 'fitnote' : 'muted'}" id="sstat" aria-live="polite">${esc(serialStatusText(serial))}</p>
          <pre class="code" id="slog" style="max-height:160px;overflow:auto" ${serial?.lastText ? '' : 'hidden'}>${esc(serial?.lastText ? showControls(serial.lastText) : '')}</pre>
          <p class="small muted">Listening goes on while you use other pages of the pilot, but stops if this browser tab is closed or reloaded. A form feed or end-of-text from the analyzer sends the printout at once. If a printout arrives in two parts (the analyzer paused for longer than the quiet time), the second part is read together with the first.</p>`;
}
function drawListener(home) {
  const panel = document.querySelector('#listenpanel');
  if (!panel) return;
  panel.innerHTML = listenerHtml(home);
  document.querySelector('#listen')?.addEventListener('click', async (e) => {
    e.currentTarget.disabled = true;
    try {
      if (serial) { await stopSerial(); toast('Stopped listening'); } else {
        const settings = { baudRate: Number($('#baud').value), dataBits: Number($('#dbits').value), parity: $('#parity').value, stopBits: Number($('#sbits').value),
          flowControl: $('#flow').value, signals: $('#sig').checked, gapSeconds: Number($('#gap').value), instrument: $('#linst').value };
        const saved = (await api('PUT', '/api/settings', { serialListener: settings })).settings.serialListener;
        home.serialListener = saved;   // what is drawn next time, whether or not a port opens
        await startSerial(saved);
      }
    } catch (err) { if (err.name !== 'NotFoundError') toast(err.message, 'error'); }   // NotFoundError: no port was chosen
    drawListener(home);
  });
}

// ---------- the serial listener ----------
// Lives in this browser tab (Web Serial): it keeps listening while other pages of the pilot are open, and says so in a
// badge at the top. Text is decoded as Windows-1252, which keeps every byte; the LIMS keeps each capture as it arrived.
let serial = null;
const PRINTOUT_END = /[\f\x03\x04]/;   // form feed, end of text, end of transmission
const hhmm = (d) => (d ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '');

function serialStatusText(sv) {
  if (!sv) return 'Not listening.';
  if (sv.state === 'reopening') return 'Opening the analyzer\'s port again…';
  if (sv.state === 'lost') return `Not listening: the analyzer's port was disconnected at ${hhmm(sv.lostAt)}. Listening starts again by itself when the cable or adapter is back (keep this tab open), or press Stop listening.${sv.note ? ` ${sv.note}` : ''}`;
  const now = sv.buf ? `Receiving: ${sv.buf.length} characters so far, read ${sv.settings.gapSeconds} seconds after the analyzer stops.`
    : `Listening since ${hhmm(sv.since)}${sv.imported ? `; ${sv.imported} result${sv.imported === 1 ? '' : 's'} imported` : ''}${sv.last ? `; last data at ${hhmm(sv.last)}` : '; nothing received yet'}.`;
  const errs = sv.errors ? ` ${sv.errors} data error${sv.errors === 1 ? '' : 's'} (last: ${sv.lastError}). If this keeps happening, check that the speed, data bits, parity and stop bits match the analyzer.` : '';
  return now + errs;
}
function showSerial() {
  const el = document.querySelector('#sstat');
  if (el) { el.textContent = serialStatusText(serial); el.className = `small ${serial?.state === 'lost' ? 'fitnote' : 'muted'}`; }
  const log = document.querySelector('#slog');
  if (log && serial?.lastText) { log.hidden = false; log.textContent = showControls(serial.lastText); }
  // A badge at the top of every page while listening (red when the port was lost).
  let pill = document.querySelector('#serialpill');
  if (!serial) { pill?.remove(); return; }
  if (!pill) { pill = Object.assign(document.createElement('a'), { id: 'serialpill', href: '#/bloodwork/import' }); document.body.appendChild(pill); }
  const lost = serial.state === 'lost' || serial.state === 'reopening';
  pill.className = lost ? 'lost' : serial.buf ? 'busy' : '';
  pill.textContent = lost ? 'Analyzer port lost' : serial.buf ? 'Receiving from analyzer…' : 'Listening to analyzer';
  pill.title = serialStatusText(serial);
}

async function openPort(port, st) {
  try {
    await port.open({ baudRate: st.baudRate, dataBits: st.dataBits, stopBits: st.stopBits, parity: st.parity, flowControl: st.flowControl, bufferSize: 65536 });
  } catch (e) {
    if (e.name === 'InvalidStateError') throw new Error('That port is already open, perhaps in another tab of the pilot. Stop listening there first.');
    if (e.name === 'NetworkError') throw new Error('Windows would not open that port: another program is probably using it. Close PuTTY (or anything else connected to the analyzer) and try again.');
    throw e;
  }
  // The browser turns DTR and RTS on when it opens a port; set them as asked (some analyzers need them off).
  if (port.setSignals) { try { await port.setSignals({ dataTerminalReady: !!st.signals, requestToSend: !!st.signals }); } catch { /* the adapter does not support it */ } }
}

async function startSerial(settings) {
  const port = await navigator.serial.requestPort();
  await openPort(port, settings);
  serial = { port, info: port.getInfo ? port.getInfo() : {}, settings, instrument: settings.instrument || '', session: `listen-${Date.now()}`, reader: null, buf: '', timer: null,
    state: 'listening', since: new Date(), last: null, lostAt: null, errors: 0, lastError: '', imported: 0, lastText: '', queue: Promise.resolve(), retry: null };
  watchPorts();
  readLoop(serial);
  showSerial();
}

function readLoop(sv) {
  const decoder = new TextDecoder('windows-1252');
  (async () => {
    while (serial === sv && sv.state === 'listening' && sv.port.readable) {
      sv.reader = sv.port.readable.getReader();
      try {
        for (;;) {
          const { value, done } = await sv.reader.read();
          if (done) break;
          const chunk = decoder.decode(value, { stream: true });
          sv.buf += chunk; sv.last = new Date();
          clearTimeout(sv.timer);
          sv.timer = setTimeout(() => flushSerial(sv), PRINTOUT_END.test(chunk) ? 500 : sv.settings.gapSeconds * 1000);
          showSerial();
        }
      } catch (e) {
        // Framing, parity, break and overrun errors: the browser gives a new stream and listening goes on.
        // (A lost device, NetworkError, is not a data error: the loop ends below and says the port was disconnected.)
        if (e.name !== 'NetworkError') { sv.errors++; sv.lastError = e.name && e.name !== 'Error' ? e.name : e.message; }
        showSerial();
      } finally { try { sv.reader.releaseLock(); } catch { /* already released */ } }
    }
    // The port is gone (unplugged, the computer slept, or the stream ended): read what arrived, say so, and try again.
    if (serial === sv && sv.state === 'listening') {
      sv.state = 'lost'; sv.lostAt = new Date();
      try { await sv.port.close(); } catch { /* already closed */ }
      await flushSerial(sv);
      toast('The analyzer\'s port was disconnected. The pilot listens again when it is back.', 'error');
      showSerial();
      sv.retry = setInterval(() => reopen(sv, null), 10_000);
    }
  })();
}

// Opens the port again after it was lost: the same port, or (when the USB adapter came back as a new port) the one
// granted port with the same USB IDs. With two alike (say a VS2 and a Piccolo on identical adapters) it does not guess.
async function reopen(sv, candidate) {
  if (serial !== sv || sv.state !== 'lost') return;
  let port = candidate;
  if (port && port !== sv.port) {
    const info = port.getInfo ? port.getInfo() : {};
    if (!(info.usbVendorId && info.usbVendorId === sv.info.usbVendorId && info.usbProductId === sv.info.usbProductId)) return;
    const alike = (await navigator.serial.getPorts()).filter((p) => { const i = p.getInfo ? p.getInfo() : {}; return i.usbVendorId === sv.info.usbVendorId && i.usbProductId === sv.info.usbProductId; });
    if (alike.length > 1) { sv.note = 'More than one adapter like it is connected, so it is not opened by itself: press Stop listening, then listen again and choose the port.'; showSerial(); return; }
  }
  port ||= sv.port;
  sv.state = 'reopening';
  try {
    await openPort(port, sv.settings);
    clearInterval(sv.retry); sv.retry = null;
    Object.assign(sv, { port, state: 'listening', lostAt: null, note: '' });
    readLoop(sv);
    toast('The analyzer\'s port is back: listening again.');
  } catch { sv.state = 'lost'; }
  showSerial();
}

// Sends what arrived to the LIMS, which keeps it as a capture and reads it, one after another (so a printout's second
// part never overtakes its first). Blank text (a stray line end) is not sent. If the LIMS cannot be reached, the text
// is kept and sent with the next printout, or, once listening has stopped, put in the Paste box.
function flushSerial(sv) {
  clearTimeout(sv.timer); sv.timer = null;
  const text = sv.buf; sv.buf = '';
  if (!text || !cleanPrintout(text).trim()) { showSerial(); return sv.queue; }
  sv.lastText = text.slice(-1500);
  sv.queue = sv.queue.then(async () => {
    try {
      const res = await api('POST', '/api/bloodwork/import', { fileName: `Analyzer capture ${new Date().toLocaleString()}`, text, source: 'serial', session: sv.session, instrument: sv.instrument || '' });
      if (res.waiting) toast('The start of a printout arrived; it is read when the rest comes.');
      else if (res.error && !res.imported && !res.duplicates) toast(`Analyzer capture kept but not read: ${res.error}`, 'error');
      else {
        sv.imported += Math.max(0, res.imported - (res.replaced || 0));   // a printout read again with its second part counts once
        toast(`From the analyzer: ${res.imported} result${res.imported === 1 ? '' : 's'} imported${res.unmatched ? `, ${res.unmatched} unmatched` : ''}${res.duplicates ? `, ${res.duplicates} already imported` : ''}${res.joinedTo ? ', read together with the part before it' : ''}${res.truncated ? '. Only part of it could be read: it is under Analyzer captures' : ''}`, res.truncated ? 'error' : 'ok');
      }
      getMeta(true).catch(() => {});
    } catch (e) {
      if (serial === sv && sv.state !== 'stopped') {
        sv.buf = text + sv.buf;
        toast(`The analyzer capture could not be saved (${e.message}). It is kept and sent again with the next printout.`, 'error');
      } else {
        const box = document.querySelector('#paste');
        if (box) box.value = `${box.value}${box.value ? '\n' : ''}${cleanPrintout(text)}`;
        toast(`The last analyzer capture could not be saved (${e.message}). ${box ? 'It is in the Paste a printout box: import it from there.' : 'Open Bloodwork > Import results; it could not be kept.'}`, 'error');
      }
    }
    showSerial();
  });
  return sv.queue;
}

async function stopSerial() {
  const sv = serial;
  if (!sv) return;
  sv.state = 'stopped';
  clearTimeout(sv.timer); clearInterval(sv.retry);
  try { await sv.reader?.cancel(); } catch { /* already closed */ }
  try { await sv.port.close(); } catch { /* already closed */ }
  await flushSerial(sv);   // what arrived before Stop is read, not lost
  serial = null;
  showSerial();
}

// A USB serial adapter that comes back (after being unplugged, or the computer waking) is opened again; closing or
// reloading the tab while listening asks first.
let watching = false;
function watchPorts() {
  if (watching || !navigator.serial) return;
  watching = true;
  navigator.serial.addEventListener('connect', (e) => { if (serial?.state === 'lost') reopen(serial, e.target); });
  window.addEventListener('beforeunload', (e) => { if (serial) { e.preventDefault(); e.returnValue = ''; } });
}

// ---------- analyzer captures ----------
function capturesTab(box, list) {
  box.innerHTML = `
    <h2>Analyzer captures</h2>
    <p class="small muted" style="max-width:900px">Every printout text that reaches the LIMS, from the listener, pasted, or from a PuTTY log, kept as it arrived before it was read. Open one to see exactly what the analyzer sent, with its invisible characters shown, and read it again (for example after choosing the analyzer, or after the reader is improved): results of the earlier read that nobody has touched are replaced. Read captures give up their text after a while to save space; ones not read are kept until removed.</p>
    ${list.length ? `<table class="t"><thead><tr><th>When</th><th>From</th><th>Name</th><th class="n">Characters</th><th>Status</th><th class="n">Results</th><th></th></tr></thead><tbody>
      ${list.map((c) => `<tr class="click" data-href="#/bloodwork/capture/${c.id}"><td class="small">${fmtDateTime(c.at)}</td><td class="small">${esc(SOURCE[c.source] || c.source)}</td>
        <td class="small">${esc(c.fileName)}${c.joinedTo ? `<br><span class="muted">with capture ${c.joinedTo}</span>` : ''}</td><td class="n small">${c.length.toLocaleString()}${c.textDropped ? '<br><span class="muted">text removed</span>' : ''}</td>
        <td>${captureBadge(c.status)}${c.error ? `<br><span class="small fitnote">${esc(c.error)}</span>` : ''}</td><td class="n">${c.status === 'JOINED' ? '' : c.imported || ''}</td>
        <td><a class="btn small quiet" href="#/bloodwork/capture/${c.id}">Open</a></td></tr>`).join('')}</tbody></table>`
      : '<p class="empty">No captures yet. Listen to an analyzer, paste a printout or import a PuTTY log under Import results.</p>'}`;
}

export async function renderCapture(app, id) {
  const d = await api('GET', `/api/bloodwork/captures/${id}`);
  const c = d.capture; const st = d.stats;
  const controls = Object.entries(st.controls).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n} ${k}`).join(', ');
  app.innerHTML = `
    <p class="crumb"><a href="#/bloodwork/captures">Analyzer captures</a></p>
    <div class="head"><h1>Capture ${c.id}</h1>${captureBadge(c.status)}</div>
    <div class="facts"><span>${esc(SOURCE[c.source] || c.source)}: ${esc(c.fileName)}</span><span>${fmtDateTime(c.at)} by ${esc(c.by)}</span><span>${c.length.toLocaleString()} characters${c.cut ? ' (the first 200,000 kept)' : ''}</span>
      <span>Line ends: ${esc(st.lineEnds)}</span><span>Invisible characters: ${esc(controls || 'none')}</span></div>
    ${c.error ? `<p class="note">${esc(c.error)}</p>` : ''}
    ${st.garbled ? '<p class="note">Most of the characters are unreadable. That is what a wrong speed, data bits, parity or stop bits setting looks like: compare them with PuTTY\'s (Connection &gt; Serial) and the analyzer\'s.</p>' : ''}
    ${c.joinedInto ? `<p class="note info">The next part of this printout arrived later and was read together with it in <a href="#/bloodwork/capture/${c.joinedInto}">capture ${c.joinedInto}</a>.</p>` : ''}
    ${d.chain.length > 1 ? `<p class="note info">Read together with the part before it: ${d.chain.slice(0, -1).map((x) => `<a href="#/bloodwork/capture/${x.id}">capture ${x.id}</a>`).join(', ')}.</p>` : ''}
    ${c.textDropped ? '<p class="note">Its text was removed to save space, after it had been read.</p>' : `
    <div class="row section">
      ${c.joinedInto ? '' : `<label for="rinst" class="small muted">Analyzer</label><select id="rinst" class="inp" style="width:auto">${options([['', 'Work it out from the printout'], ['VS2', 'VetScan VS2'], ['PICCOLO', 'Piccolo Xpress']], c.instrument || '')}</select>
      <button class="btn" type="button" id="reread">Read again</button>`}
      <button class="btn quiet" type="button" id="dl">Download as text</button>
      ${c.joinedInto ? '' : '<button class="btn quiet" type="button" id="rm">Remove capture</button>'}
    </div>
    <div class="split even section">
      <div><h2>As it arrived</h2><p class="small muted">Invisible characters shown in angle brackets, such as &lt;ESC&gt; or &lt;CR&gt;.</p><pre class="code" style="max-height:520px;overflow:auto">${esc(d.visible)}</pre></div>
      <div><h2>As the LIMS reads it</h2><p class="small muted">After removing printer commands and padding.</p><pre class="code" style="max-height:520px;overflow:auto">${esc(d.readable)}</pre></div>
    </div>`}
    <h2 class="section">Results from it</h2>${resultsTable(d.results)}`;
  pageTop(app);
  $$('tr.click', app).forEach((tr) => tr.addEventListener('click', () => { location.hash = tr.dataset.href; }));
  $('#reread')?.addEventListener('click', (e) => act(e.currentTarget, async () => {
    const res = await api('POST', `/api/bloodwork/captures/${id}/read`, { instrument: $('#rinst').value });
    await getMeta(true); await renderCapture(app, id);
    return res;
  }, (res) => (res ? (res.error ? `Not read: ${res.error}` : `${res.imported} imported${res.duplicates ? `, ${res.duplicates} already imported` : ''}${res.replaced ? `, ${res.replaced} earlier replaced` : ''}`) : '')));
  $('#dl')?.addEventListener('click', (e) => act(e.currentTarget, () => download(`/api/bloodwork/captures/${id}/file`), (f) => `Downloaded ${f.name}`));
  $('#rm')?.addEventListener('click', (e) => {
    if (!window.confirm('Remove this capture? Results already read from it stay.')) return;
    act(e.currentTarget, async () => { await api('POST', `/api/bloodwork/captures/${id}/remove`, {}); location.hash = '#/bloodwork/captures'; }, 'Capture removed');
  });
}

// ---------- one result ----------
export async function renderBloodResult(app, id) {
  const d = await api('GET', `/api/bloodwork/results/${id}`);
  const r = d.result;
  const locked = r.status === 'RELEASED' || r.status === 'REJECTED';
  app.innerHTML = `
    <p class="crumb"><a href="#/bloodwork">Bloodwork</a></p>
    <div class="head"><h1>${KIND[r.kind]}${d.subject ? `: ${esc(d.subject.phl)}` : ''}</h1>${badge(r.status)}</div>
    <div class="facts"><span>${esc(r.instrumentName)}${r.panel ? `, ${esc(r.panel)}` : ''}</span><span>Tested ${fmtDate(r.testedOn)} ${esc(r.testedAt)}</span>
      <span>Sample ID on the analyzer: <b class="code">${esc(r.sampleId || '(blank)')}</b></span>${r.rotorLot ? `<span>Rotor lot ${esc(r.rotorLot)}</span>` : ''}${r.testNumber ? `<span>Test ${esc(r.testNumber)}</span>` : ''}
      ${r.qc ? `<span>QC <b>${esc(r.qc)}</b></span>` : ''}${r.indices ? `<span>HEM ${esc(r.indices.hem)} LIP ${esc(r.indices.lip)} ICT ${esc(r.indices.ict)}</span>` : ''}
      <span>File: ${esc(r.fileName)}</span></div>
    ${d.subject ? `<p class="small">Animal ${esc(d.subject.label)}${d.subject.groupCode ? `, group ${esc(d.subject.groupCode)}` : ''}${d.subject.sex ? `, ${d.subject.sex === 'F' ? 'female' : d.subject.sex === 'M' ? 'male' : 'sex unknown'}` : ''}.
      <a href="#/request/${d.request.id}">${esc(d.request.number)}</a> ${esc(d.request.piName)}${d.study ? `, <a href="#/study/${d.study.id}?view=bloodwork">${esc(d.study.zap)}</a>` : ''}.
      <a href="#/report/${d.subject.id}/bloodwork">Bloodwork report</a></p>` : ''}
    ${r.status === 'REJECTED' ? `<p class="note">Rejected by ${esc(r.reviewedBy)}: ${esc(r.rejectReason)}</p>` : ''}
    ${r.status === 'RELEASED' ? `<div class="locked">Released by ${esc(r.reviewedBy)} on ${fmtDateTime(r.reviewedAt)}.${d.charge ? ` Charge ${esc(d.charge.code)} ${esc(d.charge.codeDescription)} (${d.charge.status.toLowerCase()}).` : ' No charge (no-charge request).'}${r.comment ? `<br>${esc(r.comment)}` : ''}</div>` : ''}
    <div class="split wide-left section">
      <div>
        <table class="t"><thead><tr><th>Analyte</th><th class="n">Result</th><th>Unit</th><th class="n">Range</th><th>Instrument flag</th><th>Flag</th></tr></thead><tbody>
          ${d.analytes.map((a) => `<tr class="${a.labFlag ? 'flag' : ''}"><td>${esc(a.name)} <span class="small muted">${esc(a.code)}</span></td><td class="n"><b>${fmtVal(a)}</b></td><td class="small">${esc(a.unit)}</td>
            <td class="n small">${rangeText(a.range)}</td><td>${flagCell(a.flag)}</td><td>${flagCell(a.labFlag)}${a.unitNote ? ` <span class="small fitnote">${esc(a.unitNote)}</span>` : ''}</td></tr>`).join('')}
        </tbody></table>
        <p class="small muted">Range: the lab's reference range for the species if one is set under Reference ranges; otherwise the range printed by the analyzer (*). Flag compares the result with that range.</p>
        ${r.raw ? `<details class="section"><summary>What the analyzer sent</summary><pre class="code">${esc(r.raw)}</pre>${d.captureId ? `<p class="small"><a href="#/bloodwork/capture/${d.captureId}">The whole capture, as it arrived</a></p>` : ''}</details>` : ''}
      </div>
      <div>
        ${r.status === 'UNMATCHED' || r.status === 'TO_REVIEW' ? `
          <h2>${r.status === 'UNMATCHED' ? 'Assign to an MHL number' : 'Wrong animal?'}</h2>
          ${d.suggestions?.length ? `<p class="small" style="margin:0 0 6px">Close to <span class="code">${esc(r.sampleId)}</span> on open requests:</p><div class="actions" style="margin:0 0 10px;flex-wrap:wrap">${d.suggestions.map((x) => `<button class="btn small ${x.blood ? '' : 'quiet'}" type="button" data-sug="${esc(x.phl)}" title="${esc(x.reason)}">${esc(x.phl)} <span class="small">(${esc(x.label)}, ${esc(x.requestNumber)}; ${esc(x.reason)})</span></button>`).join('')}</div>` : ''}
          <form class="form" id="assign" style="grid-template-columns:2fr 1fr"><div class="field"><label for="aphl">MHL#</label><input id="aphl" value="${esc(r.status === 'UNMATCHED' ? r.sampleId : d.subject?.phl || '')}" maxlength="20" style="text-transform:uppercase"></div>
            <div class="field"><span class="lbl">&nbsp;</span><div><button class="btn ${r.status === 'UNMATCHED' ? '' : 'quiet'}" type="submit">Assign</button></div></div></form>` : ''}
        ${r.status === 'TO_REVIEW' ? `
          <h2 class="section">Review</h2>
          <div class="field"><label for="cmt">Comment (optional; shown on the report)</label><textarea id="cmt" maxlength="1000"></textarea></div>
          <div class="actions"><button class="btn" type="button" id="release">Release result</button><button class="btn quiet" type="button" id="reject">Reject</button></div>
          ${r.instrument === 'ABAXIS' ? `<div class="field section"><label for="inst">Which analyzer printed this? (the printout does not say)</label><select id="inst">${options([['', 'Choose'], ['VS2', 'VetScan VS2'], ['PICCOLO', 'Piccolo Xpress']], '')}</select></div>` : ''}
          <p class="small muted">Releasing locks the result and creates the ${r.kind === 'HEMATOLOGY' ? 'CBC (HP002101)' : r.instrument === 'PICCOLO' ? 'Piccolo panel (HP002205)' : r.instrument === 'VS2' ? 'VetScan panel (HP002204)' : 'chemistry'} charge for billing QC.</p>` : ''}
        ${r.status === 'UNMATCHED' ? '<div class="actions section"><button class="btn quiet" type="button" id="reject">Reject (not ours, or a test run)</button></div>' : ''}
        ${locked ? '<div class="actions"><button class="btn quiet" type="button" id="reopen">Reopen</button></div>' : ''}
        ${d.others.length ? `<h2 class="section">Other results for this animal</h2>${resultsTable(d.others)}` : ''}
        <h2 class="section">History</h2><ul class="small muted">${r.history.slice().reverse().map((h) => `<li>${fmtDateTime(h.at)} ${esc(h.by)}: ${esc(h.action)}</li>`).join('')}</ul>
      </div>
    </div>`;
  pageTop(app);
  const reload = () => renderBloodResult(app, id);
  $('#assign')?.addEventListener('submit', (e) => { e.preventDefault(); act(e.submitter, async () => { await api('POST', `/api/bloodwork/results/${id}/assign`, { phl: $('#aphl').value }); await reload(); }, 'Assigned'); });
  $$('[data-sug]', app).forEach((b) => b.addEventListener('click', () => act(b, async () => { await api('POST', `/api/bloodwork/results/${id}/assign`, { phl: b.dataset.sug }); await getMeta(true); await reload(); }, `Assigned to ${b.dataset.sug}`)));
  $('#inst')?.addEventListener('change', (e) => act(null, async () => { if (!e.target.value) return; await api('POST', `/api/bloodwork/results/${id}/instrument`, { instrument: e.target.value }); await reload(); }, 'Analyzer set'));
  $('#release')?.addEventListener('click', (e) => act(e.currentTarget, async () => { await api('POST', `/api/bloodwork/results/${id}/release`, { comment: $('#cmt').value }); await getMeta(true); await reload(); }, 'Released'));
  $('#reject')?.addEventListener('click', (e) => act(e.currentTarget, async () => { const reason = prompt('Why reject this result? For example: QC failed, rerun; duplicate run; not an MHL sample.'); if (!reason) return; await api('POST', `/api/bloodwork/results/${id}/reject`, { reason }); await getMeta(true); await reload(); }, 'Rejected'));
  $('#reopen')?.addEventListener('click', (e) => act(e.currentTarget, async () => { const reason = prompt('Why reopen it?'); if (!reason) return; await api('POST', `/api/bloodwork/results/${id}/reopen`, { reason }); await getMeta(true); await reload(); }, 'Reopened'));
}

// ---------- cytology ----------
function cytologyTab(box, home, meta) {
  box.innerHTML = `
    <div class="split wide-left">
      <div><h2>Cytology</h2>
        ${home.cytology.length ? `<table class="t"><thead><tr><th>MHL#</th><th>Specimen</th><th>Collected</th><th>Pathologist</th><th>Status</th></tr></thead><tbody>
          ${home.cytology.map((c) => `<tr class="click" data-href="#/bloodwork/cytology/${c.id}"><td class="code"><a href="#/bloodwork/cytology/${c.id}">${esc(c.phl)}</a><br><span class="small muted">${esc(c.requestNumber)}</span></td>
            <td>${esc(c.specimen)}</td><td class="small">${fmtDate(c.collectedOn)}</td><td>${esc(c.pathologist)}</td><td>${c.status === 'SIGNED' ? `<span class="badge complete">Signed${c.version > 1 ? ` v${c.version}` : ''}</span>` : '<span class="badge warn">Draft</span>'}</td></tr>`).join('')}
        </tbody></table>` : '<p class="empty">No cytology yet.</p>'}</div>
      <div class="panel"><h2>New cytology</h2>
        <form class="form" id="newcyto"><div class="field"><label for="cphl">MHL#</label><input id="cphl" maxlength="20" required style="text-transform:uppercase"></div>
          <div class="field"><label for="cspec">Specimen</label><select id="cspec">${options(meta.bloodwork.specimens, 'Blood smear')}</select></div>
          <div><button class="btn" type="submit">Start</button></div></form>
        <p class="small muted">Blood and marrow smears get a differential count; marrow also an M:E ratio. Fluids and aspirates get a cell count and description.</p></div>
    </div>`;
  $$('tr.click', box).forEach((tr) => tr.addEventListener('click', (e) => { if (!e.target.closest('a')) location.hash = tr.dataset.href; }));
  $('#newcyto').addEventListener('submit', (e) => {
    e.preventDefault();
    act(e.submitter, async () => { const res = await api('POST', '/api/bloodwork/cytology', { phl: $('#cphl').value, specimen: $('#cspec').value }); navigate(`#/bloodwork/cytology/${res.id}`); return res; });
  });
}

export async function renderCytology(app, id) {
  const meta = await getMeta();
  let d = await api('GET', `/api/bloodwork/cytology/${id}`);
  const draw = () => {
    const c = d.cytology; const signed = c.status === 'SIGNED'; const dis = signed ? 'disabled' : '';
    const sum = d.summary;
    app.innerHTML = `
      <p class="crumb"><a href="#/bloodwork/cytology">Bloodwork › Cytology</a></p>
      <div class="head"><h1>Cytology: ${esc(d.subject.phl)}</h1>${signed ? `<span class="badge complete">Signed${c.version > 1 ? ` v${c.version}` : ''}</span>` : `<span class="badge warn">Draft${c.version > 1 ? ` v${c.version}` : ''}</span>`}</div>
      <p class="small">Animal ${esc(d.subject.label)}${d.subject.groupCode ? `, group ${esc(d.subject.groupCode)}` : ''}. <a href="#/request/${d.request.id}">${esc(d.request.number)}</a> ${esc(d.request.piName)}${d.study ? `, ${esc(d.study.zap)}` : ''}. <a href="#/report/${d.subject.id}/bloodwork">Bloodwork report</a></p>
      ${signed ? `<div class="locked">Signed out by ${esc(c.signedBy)} on ${fmtDateTime(c.signedAt)}. <button class="btn small quiet" type="button" id="amend">Amend</button></div>` : ''}
      <div class="form three section">
        <div class="field"><label for="c-spec">Specimen</label><select id="c-spec" ${dis}>${options(meta.bloodwork.specimens, c.specimen)}</select></div>
        <div class="field"><label for="c-stain">Stain</label><select id="c-stain" ${dis}>${options(meta.bloodwork.stains, c.stain)}</select></div>
        <div class="field"><label for="c-date">Collected</label><input type="date" id="c-date" value="${esc(c.collectedOn)}" ${dis}></div>
        <div class="field"><label for="c-slides">Slides reviewed</label><input type="number" id="c-slides" min="1" max="50" value="${c.slides || 1}" ${dis}>
          <span class="small muted">Cytology review is charged as PA001004, one unit per 6 slides signed out on the request.</span></div>
      </div>
      <div class="split section">
        <div>
          <h2>Differential count</h2>
          <table class="t"><thead><tr><th>Cell</th><th class="n">Count</th><th class="n">%</th></tr></thead><tbody>
            ${d.cells.map((cell) => `<tr><td>${esc(cell)}</td><td class="n"><input class="inp" type="number" min="0" max="10000" style="width:80px" data-cell="${esc(cell)}" value="${c.counts[cell] || ''}" ${dis} aria-label="${esc(cell)} count"></td><td class="n" data-pct="${esc(cell)}">${sum.pct[cell] || ''}</td></tr>`).join('')}
            <tr class="total"><td>Cells counted</td><td class="n" id="tot">${sum.total}</td><td></td></tr>
            ${sum.kind === 'marrow' ? `<tr><td>M:E ratio</td><td class="n" id="me">${sum.me ?? ''}</td><td></td></tr>` : ''}
          </tbody></table>
        </div>
        <div>
          ${sum.kind === 'blood' ? `<h2>Red cells and platelets</h2>
            <table class="t"><tbody>${meta.bloodwork.rbcMorphology.map((m) => `<tr><td>${esc(m)}</td><td><select data-rbc="${esc(m)}" ${dis} aria-label="${esc(m)}">${options(meta.bloodwork.grades.map((g) => [g, g || 'None seen']), c.rbc[m] || '')}</select></td></tr>`).join('')}
              <tr><td>Nucleated RBC per 100 WBC</td><td><input class="inp" type="number" min="0" id="c-nrbc" style="width:80px" value="${c.nrbc ?? ''}" ${dis}></td></tr>
              <tr><td>Platelet estimate</td><td><select id="c-plt" ${dis}>${options(meta.bloodwork.plateletEstimates.map((p) => [p, p || 'Not assessed']), c.platelets)}</select></td></tr></tbody></table>` : ''}
          ${d.bloodwork.length ? `<h3 class="section">Released bloodwork for this animal</h3><ul class="small">${d.bloodwork.map((b) => `<li><a href="#/bloodwork/result/${b.id}">${KIND[b.kind]}, ${fmtDate(b.testedOn)}</a>${b.flagged ? ` (${b.flagged} flagged)` : ''}</li>`).join('')}</ul>` : ''}
        </div>
      </div>
      <div class="field section"><label for="c-desc">Description</label><textarea id="c-desc" maxlength="4000" ${dis}>${esc(c.description)}</textarea></div>
      <div class="field"><label for="c-int">Interpretation</label><textarea id="c-int" maxlength="4000" ${dis}>${esc(c.interpretation)}</textarea></div>
      ${signed ? '' : '<div class="actions"><button class="btn quiet" type="button" id="save">Save draft</button><button class="btn" type="button" id="sign">Sign out</button></div>'}
      ${c.amendments.length ? `<h2 class="section">Amendments</h2><ul class="small">${c.amendments.map((a) => `<li>From version ${a.fromVersion}, ${fmtDateTime(a.at)} ${esc(a.by)}: ${esc(a.reason)}</li>`).join('')}</ul>` : ''}`;
    pageTop(app);
    const body = () => ({ specimen: $('#c-spec').value, stain: $('#c-stain').value, collectedOn: $('#c-date').value, slides: $('#c-slides').value,
      counts: Object.fromEntries($$('[data-cell]', app).map((i) => [i.dataset.cell, i.value])),
      rbc: Object.fromEntries($$('[data-rbc]', app).map((s) => [s.dataset.rbc, s.value])), nrbc: $('#c-nrbc')?.value ?? undefined, platelets: $('#c-plt')?.value ?? undefined,
      description: $('#c-desc').value, interpretation: $('#c-int').value });
    $$('[data-cell]', app).forEach((i) => i.addEventListener('input', () => {
      const counts = $$('[data-cell]', app).map((x) => [x.dataset.cell, Number(x.value) || 0]);
      const total = counts.reduce((n, [, v]) => n + v, 0);
      $('#tot').textContent = total;
      counts.forEach(([k, v]) => { const el = $(`[data-pct="${CSS.escape(k)}"]`, app); if (el) el.textContent = total ? (Math.round((v / total) * 1000) / 10) : ''; });
    }));
    $('#c-spec')?.addEventListener('change', async () => { d = await api('PUT', `/api/bloodwork/cytology/${id}`, body()); draw(); });
    $('#save')?.addEventListener('click', (e) => act(e.currentTarget, async () => { d = await api('PUT', `/api/bloodwork/cytology/${id}`, body()); draw(); }, 'Saved'));
    $('#sign')?.addEventListener('click', (e) => act(e.currentTarget, async () => { await api('PUT', `/api/bloodwork/cytology/${id}`, body()); d = await api('POST', `/api/bloodwork/cytology/${id}/sign`, {}); draw(); }, 'Signed out'));
    $('#amend')?.addEventListener('click', (e) => act(e.currentTarget, async () => { const reason = prompt('Reason for the amendment'); if (!reason) return; d = await api('POST', `/api/bloodwork/cytology/${id}/amend`, { reason }); draw(); }, 'Amendment started'));
  };
  draw();
}

// ---------- reference ranges ----------
let rangeSpecies = 'MOUSE';
let rangeSex = '';
async function rangesTab(box, meta) {
  const r = await api('GET', '/api/bloodwork/ranges');
  const key = rangeSex ? `${rangeSpecies}|${rangeSex}` : rangeSpecies;
  const cur = r.ranges[key] || {};
  const both = r.ranges[rangeSpecies] || {};
  const row = (a) => `<tr><td>${esc(a.name)} <span class="small muted">${esc(a.code)}</span></td><td class="small">${esc(a.unit)}</td>
    <td><input class="inp" type="number" step="any" style="width:90px" data-lo="${esc(a.code)}" value="${cur[a.code]?.low ?? ''}" placeholder="${rangeSex ? esc(both[a.code]?.low ?? '') : ''}" aria-label="${esc(a.code)} low"></td>
    <td><input class="inp" type="number" step="any" style="width:90px" data-hi="${esc(a.code)}" value="${cur[a.code]?.high ?? ''}" placeholder="${rangeSex ? esc(both[a.code]?.high ?? '') : ''}" aria-label="${esc(a.code)} high"></td></tr>`;
  box.innerHTML = `
    <p class="muted">The lab's own reference ranges, by species and sex. A result is flagged against the range for the animal's sex if there is one, else the range for both sexes, else the range the analyzer printed. Importing the Zaphod export fills the ranges for both sexes from Zaphod's range tables.</p>
    <div class="row"><label for="rsp">Species</label> <select id="rsp" style="width:auto">${options(r.species, rangeSpecies)}</select>
      <label for="rsx">Sex</label> <select id="rsx" style="width:auto">${options([['', 'Both sexes'], ['F', 'Females'], ['M', 'Males']], rangeSex)}</select>
      ${rangeSex ? '<span class="small muted">Leave an analyte blank to use the range for both sexes (shown in gray).</span>' : ''}<span class="spacer"></span><button class="btn" type="button" id="rsave">Save ranges</button></div>
    <div class="split section">
      <div><h2>Hematology</h2><table class="t"><thead><tr><th>Analyte</th><th>Unit</th><th>Low</th><th>High</th></tr></thead><tbody>${meta.bloodwork.hematology.map(row).join('')}</tbody></table></div>
      <div><h2>Chemistry</h2><table class="t"><thead><tr><th>Analyte</th><th>Unit</th><th>Low</th><th>High</th></tr></thead><tbody>${meta.bloodwork.chemistry.map(row).join('')}</tbody></table></div>
    </div>`;
  $('#rsp').addEventListener('change', () => { rangeSpecies = $('#rsp').value; rangesTab(box, meta); });
  $('#rsx').addEventListener('change', () => { rangeSex = $('#rsx').value; rangesTab(box, meta); });
  $('#rsave').addEventListener('click', (e) => act(e.currentTarget, async () => {
    const ranges = {};
    $$('[data-lo]', box).forEach((i) => { const hi = $(`[data-hi="${CSS.escape(i.dataset.lo)}"]`, box); if (i.value !== '' || hi.value !== '') ranges[i.dataset.lo] = { low: i.value, high: hi.value }; });
    await api('PUT', '/api/bloodwork/ranges', { species: rangeSpecies, sex: rangeSex, ranges });
  }, 'Ranges saved'));
}

// ---------- printable report and study summary ----------
export async function renderBloodReport(app, subjectId) {
  const d = await api('GET', `/api/subjects/${subjectId}/bloodwork`);
  const s = d.subject;
  app.innerHTML = `
    <div class="toolbar no-print"><a href="#/request/${d.request.id}">Back to ${esc(d.request.number)}</a><span class="spacer"></span><button class="btn" type="button" onclick="window.print()">Print</button></div>
    <article class="report">
      <div class="rep-head"><div><div class="rep-lab">Molecular Histopathology Laboratory (MHL)</div><div class="small muted">Laboratory Animal Sciences Program, NCI at Frederick</div></div><div class="rep-title">Bloodwork report</div></div>
      <div class="rep-pilot">Pilot with test data: not a valid report</div>
      <table class="rep-facts"><tbody>
        <tr><th>MHL#</th><td class="code">${esc(s.phl)}</td><th>Animal</th><td>${esc(s.label)}</td><th>Sex</th><td>${s.sex === 'F' ? 'Female' : s.sex === 'M' ? 'Male' : 'Not recorded'}</td></tr>
        <tr><th>Study</th><td>${d.study ? `${esc(d.study.zap)}<br><span class="small">${esc(d.study.title)}</span>` : 'None'}</td><th>Group</th><td>${esc(s.groupCode || 'None')}</td><th>Request</th><td>${esc(d.request.number)}<br><span class="small">${esc(d.request.piName)}</span></td></tr>
      </tbody></table>
      ${d.results.length ? d.results.map((r) => `
        <h2 class="rep-h">${KIND[r.kind]}: ${esc(r.instrumentName)}${r.panel ? `, ${esc(r.panel)}` : ''}</h2>
        <p class="small">Tested ${fmtDate(r.testedOn)} ${esc(r.testedAt)}${r.qc ? `; QC ${esc(r.qc)}` : ''}${r.indices ? `; HEM ${esc(r.indices.hem)}, LIP ${esc(r.indices.lip)}, ICT ${esc(r.indices.ict)}` : ''}.</p>
        <table class="t rep-t"><thead><tr><th>Analyte</th><th class="n">Result</th><th>Unit</th><th class="n">Reference range</th><th>Flag</th></tr></thead><tbody>
          ${r.analytes.map((a) => `<tr><td>${esc(a.name)} (${esc(a.code)})</td><td class="n">${fmtVal(a)}</td><td>${esc(a.unit)}</td><td class="n">${rangeText(a.range)}</td><td>${flagCell(a.labFlag || a.flag)}</td></tr>`).join('')}
        </tbody></table>
        ${r.comment ? `<p><strong>Comment.</strong> ${esc(r.comment)}</p>` : ''}
        <p class="rep-sign">Released by ${esc(r.reviewedBy)} on ${fmtDateTime(r.reviewedAt)}.</p>`).join('') : '<p class="empty">No released hematology or chemistry.</p>'}
      ${d.cytology.map((c) => `
        <h2 class="rep-h">Cytology: ${esc(c.specimen)}</h2>
        <p class="small">Collected ${fmtDate(c.collectedOn)}; ${esc(c.stain)}.${c.summary.total ? ` ${c.summary.total} cells counted${c.summary.me != null ? `; M:E ratio ${c.summary.me}` : ''}.` : ''}</p>
        ${c.summary.total ? `<table class="t rep-t"><thead><tr><th>Cell</th><th class="n">Count</th><th class="n">%</th></tr></thead><tbody>${c.cells.filter((k) => c.counts[k]).map((k) => `<tr><td>${esc(k)}</td><td class="n">${c.counts[k]}</td><td class="n">${c.summary.pct[k]}</td></tr>`).join('')}</tbody></table>` : ''}
        ${Object.keys(c.rbc || {}).length ? `<p class="small"><strong>Red cells:</strong> ${Object.entries(c.rbc).map(([k, v]) => `${esc(k)} ${esc(v)}`).join(', ')}.${c.nrbc != null ? ` Nucleated RBC ${c.nrbc} per 100 WBC.` : ''}${c.platelets ? ` Platelets: ${esc(c.platelets.toLowerCase())}.` : ''}</p>` : ''}
        ${c.description ? `<p>${esc(c.description)}</p>` : ''}
        <p><strong>Interpretation.</strong> ${esc(c.interpretation)}</p>
        <p class="rep-sign">Signed out by ${esc(c.signedBy)} on ${fmtDateTime(c.signedAt)}${c.version > 1 ? ` (amended, version ${c.version})` : ''}.</p>`).join('')}
      <p class="small muted rep-foot">Reference ranges marked * are those printed by the analyzer; the others are the laboratory's.</p>
    </article>`;
  pageTop(app);
}

export function studyBloodworkHtml(sum, studyId) {
  if (!sum.tables.some((t) => t.animals) && !sum.cytology.length) return '<h2>Bloodwork</h2><p class="empty">No released bloodwork for this study yet.</p>';
  return `
    <div class="row"><h2 style="margin:0">Bloodwork</h2><span class="spacer"></span><button class="btn small quiet" type="button" id="bwcsv" data-study="${studyId}">Download bloodwork (CSV)</button></div>
    <p class="small muted">Group mean ± SD (n) of the latest released result for each animal.</p>
    ${sum.tables.filter((t) => t.animals).map((t) => `
      <h3>${KIND[t.kind]} <span class="small muted">${t.animals} animals</span></h3>
      <table class="t"><thead><tr><th>Analyte</th><th>Unit</th>${sum.groupKeys.map((g) => `<th class="n">${esc(g)}</th>`).join('')}</tr></thead><tbody>
        ${t.analytes.map((a) => `<tr><td>${esc(a.name)} <span class="small muted">${esc(a.code)}</span></td><td class="small">${esc(a.unit)}</td>
          ${a.groups.map((g) => `<td class="n">${g.n ? `${g.mean}${g.n > 1 ? ` ± ${g.sd}` : ''} <span class="small muted">(${g.n})</span>${g.p == null ? '' : g.p < 0.01 ? '<sup class="sig">**</sup>' : g.p < 0.05 ? '<sup class="sig">*</sup>' : ''}` : ''}</td>`).join('')}</tr>`).join('')}
      </tbody></table>`).join('')}
    ${sum.control && sum.groupKeys.filter((g) => g !== '(none)').length > 1 ? `<p class="small muted">* p &lt; 0.05, ** p &lt; 0.01 compared with the control group, ${esc(sum.control)}, Dunnett's test (two-sided, adjusted for the comparisons with the control).</p>` : ''}
    ${sum.cytology.length ? `<h3>Cytology</h3><ul class="small">${sum.cytology.map((c) => `<li><a href="#/bloodwork/cytology/${c.id}">${esc(c.phl)}: ${esc(c.specimen)}</a> (${c.status === 'SIGNED' ? 'signed' : 'draft'})</li>`).join('')}</ul>` : ''}`;
}
export function wireStudyBloodwork(box) {
  const b = box?.querySelector('#bwcsv');
  b?.addEventListener('click', (e) => act(e.currentTarget, () => download(`/api/studies/${b.dataset.study}/bloodwork.csv`), (f) => `Downloaded ${f.name}`));
}
