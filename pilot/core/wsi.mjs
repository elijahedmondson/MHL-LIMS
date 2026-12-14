// Whole-slide imaging for the pilot: the four scanners, reading what they write (image file headers, never the
// pixels), finding the MHL number and block or slide in a file's barcode or name, the price-list scan code, and a
// header report of sample files for working out where each scanner puts the slide label's barcode.
//
// The scanners do not take orders from a LIMS. What they share is that each reads the slide's barcode label and saves
// an image file to an output folder: Aperio AT2 and GT 450 write .svs (TIFF with an "Aperio" ImageDescription:
// AppMag, MPP, ScanScope ID, Date, Time, sometimes Barcode), the Aperio FL writes an .afi (XML listing one .svs per
// channel), and the Akoya PhenoImager HT writes .qptiff (BigTIFF with a PerkinElmer/Akoya XML description per
// channel). Reading a few kilobytes from the start of each file is enough to import its data; the image itself is
// never copied, moved or uploaded.
// Used by the core, the server (folder reading) and the browser (/lib/wsi.mjs).

export const SCANNERS = [
  { id: 'AT2', name: 'Aperio AT2', vendor: 'Leica Biosystems', modes: ['Brightfield'], mags: [20, 40], formats: ['.svs'],
    about: 'Brightfield, 400-slide capacity. Writes .svs files.' },
  { id: 'GT450', name: 'Aperio GT 450', vendor: 'Leica Biosystems', modes: ['Brightfield'], mags: [40], formats: ['.svs'],
    about: 'High-throughput brightfield, scans at 40x. Writes .svs files.' },
  { id: 'FL', name: 'Aperio FL', vendor: 'Leica Biosystems', modes: ['Fluorescence'], mags: [20, 40], formats: ['.afi', '.svs'],
    about: 'Fluorescence. Writes an .afi file that lists one .svs file per channel.' },
  { id: 'PHENOHT', name: 'Akoya PhenoImager HT', vendor: 'Akoya Biosciences', modes: ['Multispectral fluorescence', 'Brightfield'], mags: [10, 20, 40], formats: ['.qptiff'],
    about: 'Opal multiplex and brightfield whole-slide scans. Writes .qptiff files (multispectral fields as .im3, not read here).' },
];
export const IMAGE_EXTENSIONS = ['.svs', '.afi', '.qptiff', '.tif', '.tiff'];
// Folders are read for the scanners' own formats only: exported TIFFs (thumbnails, analysis output) are left alone.
export const FOLDER_EXTENSIONS = ['.svs', '.afi', '.qptiff'];
// The channel files an Aperio FL .afi lists (file names only); they are part of that image, not images of their own.
export const afiChannelFiles = (xml) => [...String(xml || '').matchAll(/<Path>([^<]*)<\/Path>/gi)].map((m) => m[1].trim().split(/[\\/]/).pop()).filter(Boolean);

// ---------- TIFF and BigTIFF, read through readAt(offset, length) -> Uint8Array ----------
const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4, 16: 8, 17: 8, 18: 8 };
const WANT = new Set([256, 257, 259, 262, 270, 277, 282, 283, 296, 305, 306, 322, 323]);
const MAX_TEXT = 512 * 1024;

function decodeText(bytes) {
  let end = bytes.indexOf(0);
  // UTF-16 text has a zero in every other byte.
  if (end === 1 && bytes.length > 3 && bytes[3] === 0) return new TextDecoder('utf-16le').decode(bytes).replace(/\0+$/, '');
  if (end < 0) end = bytes.length;
  return new TextDecoder('utf-8').decode(bytes.subarray(0, end));
}

export async function readTiff(readAt, size, { maxIfds = 200, stop = null } = {}) {
  const head = await readAt(0, 16);
  if (head.length < 8) return null;
  const le = head[0] === 0x49 && head[1] === 0x49;
  if (!le && !(head[0] === 0x4D && head[1] === 0x4D)) return null;
  const hv = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const magic = hv.getUint16(2, le);
  let big = false; let off;
  if (magic === 42) off = hv.getUint32(4, le);
  else if (magic === 43 && head.length >= 16) { big = true; off = Number(hv.getBigUint64(8, le)); }
  else return null;
  const ifds = []; const seen = new Set();
  while (off > 0 && (!size || off < size) && ifds.length < maxIfds && !seen.has(off)) {
    seen.add(off);
    const cb = await readAt(off, big ? 8 : 2);
    if (cb.length < (big ? 8 : 2)) break;
    const cv = new DataView(cb.buffer, cb.byteOffset, cb.byteLength);
    const n = big ? Number(cv.getBigUint64(0, le)) : cv.getUint16(0, le);
    if (n === 0 || n > 2000) break;
    const es = big ? 20 : 12;
    const block = await readAt(off + (big ? 8 : 2), n * es + (big ? 8 : 4));
    if (block.length < n * es) break;
    const bv = new DataView(block.buffer, block.byteOffset, block.byteLength);
    const tags = {};
    for (let i = 0; i < n; i++) {
      const p = i * es;
      const tag = bv.getUint16(p, le); const type = bv.getUint16(p + 2, le);
      if (!WANT.has(tag) || !TYPE_SIZE[type]) continue;
      const count = big ? Number(bv.getBigUint64(p + 4, le)) : bv.getUint32(p + 4, le);
      const bytes = count * TYPE_SIZE[type];
      const inline = bytes <= (big ? 8 : 4);
      const vpos = p + (big ? 12 : 8);
      let data;
      if (inline) data = block.subarray(vpos, vpos + bytes);
      else {
        const at = big ? Number(bv.getBigUint64(vpos, le)) : bv.getUint32(vpos, le);
        data = await readAt(at, Math.min(bytes, type === 2 ? MAX_TEXT : 64));
      }
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      if (type === 2) tags[tag] = decodeText(data);
      else if (type === 3 || type === 8) tags[tag] = data.length >= 2 ? dv.getUint16(0, le) : null;
      else if (type === 4 || type === 9 || type === 13) tags[tag] = data.length >= 4 ? dv.getUint32(0, le) : null;
      else if (type === 16 || type === 17 || type === 18) tags[tag] = data.length >= 8 ? Number(dv.getBigUint64(0, le)) : null;
      else if (type === 5 || type === 10) tags[tag] = data.length >= 8 && dv.getUint32(4, le) ? dv.getUint32(0, le) / dv.getUint32(4, le) : null;
      else if (type === 1 || type === 7) tags[tag] = data[0];
    }
    const ifd = { width: tags[256] ?? null, height: tags[257] ?? null, compression: tags[259] ?? null, photometric: tags[262] ?? null, samples: tags[277] ?? null,
      description: tags[270] || '', xres: tags[282] ?? null, yres: tags[283] ?? null, resUnit: tags[296] ?? null, software: tags[305] || '', dateTime: tags[306] || '',
      tiled: tags[322] != null };
    ifds.push(ifd);
    if (stop && stop(ifd, ifds.length - 1)) break;
    const np = n * es;
    off = big ? (block.length >= np + 8 ? Number(bv.getBigUint64(np, le)) : 0) : (block.length >= np + 4 ? bv.getUint32(np, le) : 0);
  }
  return { big, littleEndian: le, ifds };
}

// ---------- what the descriptions say ----------
export function parseAperio(desc) {
  const parts = String(desc || '').split('|');
  const props = {};
  for (const p of parts.slice(1)) { const i = p.indexOf('='); if (i > 0) props[p.slice(0, i).trim()] = p.slice(i + 1).trim(); }
  return { header: parts[0].trim(), props };
}

const pad = (n) => String(n).padStart(2, '0');
function isoDate(s) {
  const t = String(s || '').trim();
  let m = t.match(/^(\d{4})-(\d{2})-(\d{2})/); if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/); if (m) return `${m[3].length === 2 ? `20${m[3]}` : m[3]}-${pad(m[1])}-${pad(m[2])}`;
  m = t.match(/^(\d{4}):(\d{2}):(\d{2})/); if (m) return `${m[1]}-${m[2]}-${m[3]}`;   // TIFF DateTime
  return '';
}
const hhmm = (s) => (String(s || '').match(/\b(\d{1,2}):(\d{2})/) || []).slice(1, 3).map(pad).join(':');
const xmlTag = (xml, name) => { const m = String(xml || '').match(new RegExp(`<${name}>([^<]*)</${name}>`, 'i')); return m ? m[1].trim() : ''; };
export const magFromMpp = (mpp) => (!mpp ? null : mpp < 0.35 ? 40 : mpp < 0.7 ? 20 : mpp < 1.4 ? 10 : 5);
function mppFromRes(ifd) {
  if (!ifd?.xres) return null;
  if (ifd.resUnit === 3) return 10000 / ifd.xres;   // pixels per centimetre
  if (ifd.resUnit === 2) return 25400 / ifd.xres;   // pixels per inch
  return null;
}

// Reads one image file. resolve(name) may return { readAt, size } for files an .afi refers to.
export async function readSlideFile({ name, size, readAt, readText = null, resolve = null }) {
  const ext = (String(name).match(/\.[^.]+$/) || [''])[0].toLowerCase();
  const out = { fileName: name, sizeBytes: size || 0, format: '', model: null, modelStated: false, barcode: '', slideId: '', internalName: '', mag: null, mpp: null,
    width: null, height: null, channels: [], scannedOn: '', scannedAt: '', serial: '', operator: '', hasLabel: false, hasMacro: false, description: '', warnings: [], refers: [] };
  if (ext === '.afi') {
    const xml = readText ? await readText() : decodeText(await readAt(0, Math.min(size || MAX_TEXT, MAX_TEXT)));
    out.format = 'AFI'; out.model = 'FL'; out.modelStated = true; out.description = xml.slice(0, 1200);
    for (const m of xml.matchAll(/<Image>([\s\S]*?)<\/Image>/gi)) {
      const path = xmlTag(m[1], 'Path'); const ch = xmlTag(m[1], 'ChannelName');
      out.channels.push({ name: ch || path, file: path.split(/[\\/]/).pop() });
      if (path) out.refers.push(path.split(/[\\/]/).pop());
    }
    if (!out.channels.length) out.warnings.push('The .afi file lists no channel images.');
    const first = resolve && out.refers[0] ? await resolve(out.refers[0]) : null;
    if (first) {
      const inner = await readSlideFile({ name: out.refers[0], size: first.size, readAt: first.readAt });
      // The channel file's own name is channel-specific, so the .afi's name identifies the slide.
      Object.assign(out, { mag: inner.mag, mpp: inner.mpp, width: inner.width, height: inner.height, scannedOn: inner.scannedOn, scannedAt: inner.scannedAt,
        serial: inner.serial, operator: inner.operator, barcode: inner.barcode, hasLabel: inner.hasLabel, hasMacro: inner.hasMacro });
    } else if (out.refers.length) out.warnings.push('The channel .svs files were not found next to the .afi, so magnification and scan date are not known.');
    return out;
  }
  const qptiff = ext === '.qptiff';
  const tiff = await readTiff(readAt, size, {
    // A .qptiff holds every channel at every resolution; the full-resolution channels come first.
    stop: qptiff ? (ifd, i) => i > 0 && /<ImageType>\s*(Reduced|Thumbnail|Overview|Label)/i.test(ifd.description) : null,
  });
  if (!tiff || !tiff.ifds.length) { out.format = 'UNREADABLE'; out.warnings.push('This is not a TIFF-based slide image, or its header could not be read.'); return out; }
  const first = tiff.ifds[0];
  Object.assign(out, { width: first.width, height: first.height, description: first.description.slice(0, 1200) });
  if (/^Aperio/i.test(first.description)) {
    const { header, props } = parseAperio(first.description);
    out.format = 'SVS';
    const gt = /GT ?450/i.test(header) || /GT ?450/i.test(props.ScannerType || '');
    out.model = gt ? 'GT450' : 'AT2'; out.modelStated = gt;
    out.mag = Number(props.AppMag) || null; out.mpp = Number(props.MPP) || null;
    out.scannedOn = isoDate(props.Date); out.scannedAt = hhmm(props.Time);
    out.serial = props['ScanScope ID'] || props.ScannerID || ''; out.operator = props.User || '';
    out.barcode = props.Barcode || props['Barcode Value'] || props.BarcodeValue || '';
    out.internalName = props.Filename || '';
    out.hasLabel = tiff.ifds.some((d) => /\blabel\b/i.test(d.description)); out.hasMacro = tiff.ifds.some((d) => /\bmacro\b/i.test(d.description));
    if (props.ScannerType && !gt) out.warnings.push(`Scanner type ${props.ScannerType}.`);
  } else if (/QPI-ImageDescription/i.test(first.description) || qptiff) {
    out.format = 'QPTIFF'; out.model = 'PHENOHT'; out.modelStated = /QPI-ImageDescription/i.test(first.description);
    const full = tiff.ifds.filter((d) => /<ImageType>\s*FullResolution/i.test(d.description));
    for (const d of (full.length ? full : [first])) {
      const nm = xmlTag(d.description, 'Name'); const bm = xmlTag(d.description, 'Biomarker');
      if (nm || bm) out.channels.push({ name: nm || bm, biomarker: bm && bm !== nm ? bm : '', exposure: xmlTag(d.description, 'ExposureTime') });
    }
    out.slideId = xmlTag(first.description, 'SlideID'); out.barcode = xmlTag(first.description, 'Barcode');
    out.serial = xmlTag(first.description, 'InstrumentSerial') || xmlTag(first.description, 'ComputerName');
    out.mpp = mppFromRes(first) || null;
    const objective = xmlTag(first.description, 'Objective') || xmlTag(first.description, 'ObjectiveName');
    out.mag = Number((objective.match(/(\d+)\s*x/i) || [])[1]) || magFromMpp(out.mpp);
    out.scannedOn = isoDate(first.dateTime) || isoDate(xmlTag(first.description, 'AcquisitionDate')); out.scannedAt = hhmm(first.dateTime.slice(10));
    out.hasLabel = /<ImageType>\s*Label/i.test(first.description);
    if (!out.channels.length) out.warnings.push('No channel names were found in the .qptiff descriptions.');
  } else {
    out.format = 'TIFF'; out.mpp = mppFromRes(first); out.mag = magFromMpp(out.mpp);
    out.scannedOn = isoDate(first.dateTime); out.scannedAt = hhmm(first.dateTime.slice(10));
    out.warnings.push('A plain TIFF: the scanner is not recorded in the file.');
  }
  if (out.mpp && !out.mag) out.mag = magFromMpp(out.mpp);
  return out;
}

// ---------- which slide is it ----------
// Slide IDs as the LIMS prints them: MHL# then optional block and slide, e.g. 26000305-B2-S01, 26000305_B2,
// 26000305-S03 (older labels have a letter after the eight digits: 26000305A-B2-S01). Anything left after them (HE, CD8, Scan1) is kept as a hint of the stain.
const NOISE = /^(scan\d*|fl|qptiff|svs|copy|\d{4,}|\d{1,2}x|x\d{1,2}|ht|at2|gt450)$/i;
const DATE8 = /^(19|20)\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/;
export function parseSlideId(text) {
  const t = String(text || '').toUpperCase().replace(/\.(SVS|AFI|QPTIFF|TIFF?)$/i, '');
  // Every 8-digit run: one with the MHL-number letter wins, and a date (20261105) loses to anything else.
  const found = [...t.matchAll(/(?:^|[^0-9])(\d{8})([A-Z])?(?=$|[^0-9])/g)];
  if (!found.length) return null;
  const m = found.find((x) => x[2]) || found.find((x) => !DATE8.test(x[1])) || found[0];
  const rest = t.slice(m.index + m[0].length).split(/[-_ .]+/).filter(Boolean);
  let block = ''; let slide = ''; const hint = [];
  // Block and slide are at most two digits (or three with a leading zero), so markers like S100 and B220 stay as stains.
  for (const tok of rest) {
    let x;
    if (!block && (x = tok.match(/^B(?:LK|LOCK)?(0\d{2}|\d{1,2})([A-Z]?)$/))) block = `${Number(x[1])}${x[2]}`;
    else if (!slide && (x = tok.match(/^S(?:L|LIDE)?(0\d{2}|\d{1,2})$/))) slide = String(Number(x[1]));
    else if (!NOISE.test(tok)) hint.push(tok);
  }
  return { phl: `${m[1]}${m[2] || ''}`, digits: m[1], hasLetter: !!m[2], block, slide, stain: hint.join(' ').replace(/^H ?& ?E$|^HE$/, 'H&E').slice(0, 40) };
}

// ---------- the MHL slide label ----------
// Slide labels are made with the lab's barcode template (PHL Barcode Template FNLCR, an Excel template): one row per
// slide, and the label's 2D barcode holds columns B to U joined by semicolons, each followed by one (column V,
// =CONCATENATE(B2,";",C2,";",...,U2,";")). The text on the label shows the same fields: GUID, request and block-slide
// on the first line (for example 25009999 270999 1-007), then requester, group and treatment, external ID, group comment, tissue,
// fixative and stain. See docs/slide-label-barcode.md.
export const LABEL_FIELDS = [
  ['requester', 'PI or requester'], ['requestNumber', 'Request'], ['studyId', 'Study ID'], ['phl', 'MHL number (GUID)'], ['extId', 'External ID'],
  ['group', 'Group'], ['treatment', 'Treatment'], ['groupComment', 'Group comment'], ['block', 'Block'], ['slide', 'Slide'], ['fixative', 'Fixative'],
  ['stain', 'Stain'], ['target1', 'Target 1'], ['target2', 'Target 2'], ['target3', 'Target 3'], ['target4', 'Target 4'], ['species', 'Species'],
  ['tissue', 'Tissue'], ['tissueComment', 'Tissue comment'], ['mag', 'Magnification'],
];
const NOTHING = /^(n\/?a|none|unknown|-+)$/i;
const isGuid = (v) => /^\d{8}[A-Z]?$/.test(v);
// Reads a label barcode: any barcode of ten or more fields separated by semicolons is taken for one (it is never
// searched for loose numbers). A correct one has twenty fields, each followed by a semicolon (so 21 parts, the last
// empty, or 20 if the scanner dropped the final semicolon). Fewer means the barcode was cut short: the fields there are
// still in place. More means a semicolon inside a field (a treatment typed with one) has shifted everything after it,
// so block, slide, stain and tissue are not used. Each problem is listed in problems.
export function parseLabelBarcode(text) {
  const t = String(text || '').replace(/^\uFEFF/, '').replace(/[\r\n]+/g, '').trim();
  if (!t.includes(';')) return null;
  const parts = t.split(';').map((x) => x.trim());
  if (parts.length < 10) return null;   // at least up to block and slide
  const n = parts.length === 21 && parts[20] === '' ? 20 : parts.length;
  const v = Object.fromEntries(LABEL_FIELDS.map(([k], i) => [k, (parts[i] || '').slice(0, 80)]));
  v.problems = [];
  v.shifted = n > 20;
  if (v.shifted) v.problems.push(`it has ${n} fields, not 20: a semicolon typed inside a field has probably shifted the fields after it, so block, slide, stain and tissue were not used`);
  else if (n < 20) v.problems.push(`it ends after ${n} of the 20 fields (cut short?)`);
  v.phl = v.phl.toUpperCase();
  if (v.phl && !isGuid(v.phl)) { v.problems.push(`the GUID "${v.phl}" is not an 8-digit MHL number`); v.phl = ''; }
  // Requests: 6 digits and, for a follow-on, a letter (270333A, PHL.exe's daughter letter); labels printed before
  // December 2026 may carry a lab code in front (PA260008).
  if (v.requestNumber && !/^\d{6}[A-Z]?$/i.test(v.requestNumber) && !/^[A-Z]{2}\d{6}$/i.test(v.requestNumber)) v.problems.push(`the request "${v.requestNumber}" is not a 6-digit request number`);
  if (v.shifted) for (const k of ['block', 'slide', 'fixative', 'stain', 'target1', 'target2', 'target3', 'target4', 'species', 'tissue', 'tissueComment', 'mag']) v[k] = '';
  v.block = v.block.toUpperCase();
  if (v.block && !/^[A-Z0-9]{1,3}$/.test(v.block)) { v.problems.push(`the block "${v.block}" is not 1 to 3 letters or digits`); v.block = ''; }
  if (v.slide && !/^\d{3}$/.test(v.slide)) { v.problems.push(`the slide "${v.slide}" is not a 3-digit number`); v.slide = ''; }
  else if (v.slide === '000') { v.problems.push('the slide is 000'); v.slide = ''; }
  v.targets = [v.target1, v.target2, v.target3, v.target4].filter((x) => x && !NOTHING.test(x));
  return v;
}
// What the label says about the slide, for the image record (empty fields left out).
export const labelFacts = (label) => (label ? Object.fromEntries([...LABEL_FIELDS.map(([k]) => k), 'targets'].filter((k) => (Array.isArray(label[k]) ? label[k].length : label[k])).map((k) => [k, label[k]])) : null);
export const labelTissue = (label) => (label ? [label.tissue, label.tissueComment].filter((x) => x && !NOTHING.test(x)).join(' ').slice(0, 60) : '');
const slideNumber = (s) => (/^\d+$/.test(String(s || '')) ? String(Number(s)) : String(s || '').toUpperCase()).slice(0, 6);
const labelStain = (label) => [/^(h ?& ?e|he)$/i.test(label.stain) ? 'H&E' : label.stain, ...label.targets].filter((x) => x && !NOTHING.test(x)).join(' ').slice(0, 40);

// The scanner's own number for an image, when its file names are numbers (the AT2's 17244495.svs): a file name, or the
// name stored in the file, that is only a number, or a copy of one (17244495_1.svs, "17244495 - Copy.svs"). MHL numbers
// are eight digits too, so a name with slide parts after the number (26000307-B4-HE.svs, renamed by hand) is a slide ID.
export function imageNumberOf(info) {
  for (const v of [info.fileName, info.internalName]) {
    const m = String(v || '').replace(/\.(svs|afi|qptiff|tiff?)$/i, '').trim().match(/^(\d{6,})(?:_\d{1,3}|\s*-\s*copy(?:\s*\(\d+\))?|\s*\(\d+\))?$/i);
    if (m) return m[1].slice(0, 20);
  }
  return '';
}

// The slide ID in the barcode, slide ID, internal file name or file name, in that order. A barcode in the lab's label
// format is read field by field (GUID, block, slide, stain) and never searched for loose numbers; anything else is
// searched for an MHL number. With exists(id), the first that names a known MHL number wins, so a stray number in a
// barcode does not hide a good file name. numberNames: the scanner names its files with its own image numbers (the
// Aperio AT2 on P:\Static writes 17244495.svs), so that number is never taken for an MHL number, from any source.
export function slideIdOf(info, exists = null, { numberNames = false } = {}) {
  let first = null;
  const label = parseLabelBarcode(info.barcode);
  const imageNumber = numberNames ? imageNumberOf(info) : '';
  const notImage = (hit) => !imageNumber || hit.digits !== imageNumber;
  if (label?.phl) {
    const hit = { phl: label.phl, digits: label.phl.slice(0, 8), hasLetter: label.phl.length > 8, block: label.block.slice(0, 6), slide: slideNumber(label.slide),
      stain: labelStain(label), from: 'slide label barcode', text: info.barcode };
    if (notImage(hit)) {
      if (!exists || exists(hit)) return hit;
      first = hit;
    }
  }
  for (const [from, v] of [['barcode', info.barcode], ['slide ID', info.slideId], ['internal name', info.internalName], ['file name', info.fileName]]) {
    if (from === 'barcode' && label) continue;   // read by its fields above, not searched for numbers
    const id = parseSlideId(v);
    if (!id) continue;
    const hit = { ...id, from, text: v };
    if (!notImage(hit)) continue;
    if (!exists || exists(hit)) return hit;
    first ||= hit;
  }
  return first;
}

// ---------- scan codes (CY2027 list) ----------
// HP001006 Aperio 20x, HP001007 Aperio 40x, HP001009 Akoya HT fluorescence 20x. Where the list has no code the rule
// says which it used (open question 35). Nothing is charged automatically: the code is shown beside each image, and the
// request's Slide images tab compares the images with the scan charges entered on the request.
export function scanCharge(scannerId, image) {
  const mag = Number(image.mag) || 20;
  const fluor = scannerId === 'FL' || (scannerId === 'PHENOHT' && (image.channels?.length || 0) > 1);
  if (scannerId === 'PHENOHT' && fluor) return { code: 'HP001009', assumption: mag > 20 ? 'The Akoya code is for 20x; a 40x multispectral scan is charged with it too.' : '' };
  if (scannerId === 'PHENOHT') return { code: mag >= 40 ? 'HP001007' : 'HP001006', assumption: 'A brightfield scan on the PhenoImager HT has no code of its own; it is charged as an Aperio scan at the same magnification.' };
  if (scannerId === 'FL') return { code: mag >= 40 ? 'HP001007' : 'HP001006', assumption: 'The Aperio FL has no fluorescence code; it is charged as an Aperio scan at the same magnification.' };
  return { code: mag >= 40 ? 'HP001007' : 'HP001006', assumption: '' };
}

// The scanner a slide should go to: fluorescent stains to the PhenoImager HT (Opal) or the Aperio FL, brightfield at 40x
// to the GT 450, otherwise the AT2.
export function suggestScanner({ fluorescent = false, opal = false, mag = 20 }) {
  if (fluorescent) return opal ? 'PHENOHT' : 'FL';
  return mag >= 40 ? 'GT450' : 'AT2';
}

export const showBytes = (n) => (!n ? '' : n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(0)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);

// ---------- header report: what is in a scanner's files ----------
// For working out where each scanner puts the slide label's barcode (and anything else worth importing), a report of
// every TIFF tag on every page of the file, with the text tags in full (up to a limit). Only headers are read: no
// pixels are in it, so a report of a 2 GB image is a few kilobytes and can be emailed.
const TAG_NAMES = { 254: 'NewSubfileType', 256: 'ImageWidth', 257: 'ImageLength', 258: 'BitsPerSample', 259: 'Compression', 262: 'PhotometricInterpretation',
  269: 'DocumentName', 270: 'ImageDescription', 271: 'Make', 272: 'Model', 273: 'StripOffsets', 274: 'Orientation', 277: 'SamplesPerPixel', 278: 'RowsPerStrip',
  279: 'StripByteCounts', 282: 'XResolution', 283: 'YResolution', 284: 'PlanarConfiguration', 285: 'PageName', 296: 'ResolutionUnit', 305: 'Software',
  306: 'DateTime', 315: 'Artist', 316: 'HostComputer', 317: 'Predictor', 320: 'ColorMap', 322: 'TileWidth', 323: 'TileLength', 324: 'TileOffsets',
  325: 'TileByteCounts', 330: 'SubIFDs', 338: 'ExtraSamples', 339: 'SampleFormat', 347: 'JPEGTables', 530: 'YCbCrSubSampling', 532: 'ReferenceBlackWhite',
  700: 'XMP', 32997: 'ImageDepth', 33432: 'Copyright', 33723: 'IPTC', 34377: 'Photoshop', 34665: 'ExifIFD', 34675: 'ICCProfile', 42016: 'ImageUniqueID' };
const COMPRESSION = { 1: 'none', 5: 'LZW', 6: 'old JPEG', 7: 'JPEG', 8: 'Deflate', 32773: 'PackBits', 33003: 'Aperio JPEG 2000 YCbCr', 33005: 'Aperio JPEG 2000 RGB', 34712: 'JPEG 2000', 50001: 'WebP' };
const BULK = new Set([273, 279, 324, 325, 320, 347, 34675]);   // offsets, counts, tables: the number of values is enough
const MAX_TAG_TEXT = 64 * 1024;
// A file can have hundreds of pages (a .qptiff has every channel at every resolution) and a page thousands of tags, so the
// report lists the first 40 and the last 20 pages in full (label and overview pages are often last), the others in
// short, and stops showing text once a file's report holds 2 MB of it.
const FULL_FIRST = 40;
const FULL_LAST = 20;
const MAX_WALK_IFDS = 2000;
const MAX_FILE_TEXT = 2 * 1024 * 1024;
const SHORT_TEXT = 160;
const MAX_TAGS_LISTED = 400;
const printable = (u8) => u8.length > 0 && u8.every((b) => b === 9 || b === 10 || b === 13 || (b >= 32 && b < 127) || b >= 128 || b === 0);

async function tiffHead(readAt) {
  const head = await readAt(0, 16);
  if (head.length < 8) return null;
  const le = head[0] === 0x49 && head[1] === 0x49;
  if (!le && !(head[0] === 0x4D && head[1] === 0x4D)) return null;
  const hv = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const magic = hv.getUint16(2, le);
  if (magic === 42) return { le, big: false, first: hv.getUint32(4, le) };
  if (magic === 43 && head.length >= 16) return { le, big: true, first: Number(hv.getBigUint64(8, le)) };
  return null;
}

// One page's directory: its tag count and entries, and where the next page is.
async function readIfdBlock(readAt, size, off, { le, big }) {
  const cb = await readAt(off, big ? 8 : 2);
  if (cb.length < (big ? 8 : 2)) return null;
  const cv = new DataView(cb.buffer, cb.byteOffset, cb.byteLength);
  const n = big ? Number(cv.getBigUint64(0, le)) : cv.getUint16(0, le);
  if (n === 0 || n > 4000) return null;
  const es = big ? 20 : 12;
  const block = await readAt(off + (big ? 8 : 2), n * es + (big ? 8 : 4));
  if (block.length < n * es) return null;
  const bv = new DataView(block.buffer, block.byteOffset, block.byteLength);
  const np = n * es;
  const next = big ? (block.length >= np + 8 ? Number(bv.getBigUint64(np, le)) : 0) : (block.length >= np + 4 ? bv.getUint32(np, le) : 0);
  return { n, es, block, bv, next: Number.isSafeInteger(next) && (!size || next < size) ? next : 0 };
}

async function dumpTiff(readAt, size) {
  const head = await tiffHead(readAt);
  if (!head) return null;
  const { le, big } = head;
  // First pass: where every page is (only each directory is read).
  const offsets = []; const seen = new Set(); let more = false;
  for (let off = head.first; off > 0 && (!size || off < size) && !seen.has(off);) {
    if (offsets.length >= MAX_WALK_IFDS) { more = true; break; }
    seen.add(off);
    const d = await readIfdBlock(readAt, size, off, head);
    if (!d) break;
    offsets.push(off);
    off = d.next;
  }
  const full = (i) => i < FULL_FIRST || i >= offsets.length - FULL_LAST;
  let budget = MAX_FILE_TEXT;
  const ifds = [];
  for (const [index, off] of offsets.entries()) {
    const d = await readIfdBlock(readAt, size, off, head);
    if (!d) break;
    const { n, es, block, bv } = d;
    const isFull = full(index);
    const tags = []; let unlisted = 0;
    for (let i = 0; i < n; i++) {
      const p = i * es;
      const tag = bv.getUint16(p, le); const type = bv.getUint16(p + 2, le);
      const count = big ? Number(bv.getBigUint64(p + 4, le)) : bv.getUint32(p + 4, le);
      // A short page keeps only what says what the page is; a full one lists at most MAX_TAGS_LISTED tags.
      if (!isFull && ![256, 257, 259, 270, 322, 323].includes(tag)) continue;
      if (tags.length >= MAX_TAGS_LISTED) { unlisted++; continue; }
      const t = { tag, name: TAG_NAMES[tag] || (tag >= 32768 ? 'private' : 'unknown'), type, count, value: '' };
      tags.push(t);
      if (!TYPE_SIZE[type] || !Number.isSafeInteger(count)) { t.value = `(type ${type})`; continue; }
      if (BULK.has(tag)) { t.value = `(${count} values)`; continue; }
      const bytes = count * TYPE_SIZE[type];
      const inline = bytes <= (big ? 8 : 4);
      const vpos = p + (big ? 12 : 8);
      const textLike = type === 2 || type === 1 || type === 7;
      const cap = isFull ? MAX_TAG_TEXT : SHORT_TEXT;
      if (textLike && !inline && budget <= 0) { t.value = `(${bytes} bytes, not shown: the report's limit for this file is reached)`; continue; }
      const want = textLike ? Math.min(bytes, cap, Math.max(budget, 0)) : Math.min(bytes, 8 * TYPE_SIZE[type]);
      let data;
      if (inline) data = block.subarray(vpos, vpos + bytes);
      else {
        const at = big ? Number(bv.getBigUint64(vpos, le)) : bv.getUint32(vpos, le);
        data = !Number.isSafeInteger(at) || (size && at >= size) ? new Uint8Array(0) : await readAt(at, want);
      }
      const clipped = bytes > data.length;
      if (type === 2 || ((type === 1 || type === 7) && (tag === 700 || printable(data.subarray(0, 256))))) {
        t.value = decodeText(data); t.text = true;
        budget -= t.value.length;
        if (clipped) t.value += `\n[... ${bytes - data.length} more bytes not shown]`;
        continue;
      }
      if (type === 1 || type === 7) { t.value = `(${count} bytes)`; continue; }
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      const vals = [];
      const sz = TYPE_SIZE[type];
      for (let k = 0; k < Math.min(count, 8) && (k + 1) * sz <= data.length; k++) {
        const o = k * sz;
        if (type === 3) vals.push(dv.getUint16(o, le));
        else if (type === 8) vals.push(dv.getInt16(o, le));
        else if (type === 4 || type === 13) vals.push(dv.getUint32(o, le));
        else if (type === 9) vals.push(dv.getInt32(o, le));
        else if (type === 16 || type === 18) vals.push(String(dv.getBigUint64(o, le)));
        else if (type === 17) vals.push(String(dv.getBigInt64(o, le)));
        else if (type === 5) vals.push(dv.getUint32(o + 4, le) ? +(dv.getUint32(o, le) / dv.getUint32(o + 4, le)).toPrecision(8) : 0);
        else if (type === 10) vals.push(dv.getInt32(o + 4, le) ? +(dv.getInt32(o, le) / dv.getInt32(o + 4, le)).toPrecision(8) : 0);
        else if (type === 11) vals.push(+dv.getFloat32(o, le).toPrecision(8));
        else if (type === 12) vals.push(dv.getFloat64(o, le));
        else if (type === 6) vals.push(dv.getInt8(o));
      }
      t.value = vals.join(', ') + (count > 8 ? `, ... (${count} values)` : '');
    }
    ifds.push({ index, offset: off, full: isFull, tags, unlisted });
  }
  return { big, littleEndian: le, ifds, pages: offsets.length, more };
}

// One file's report: what the LIMS made of it and, for a TIFF-based file, every tag. An .afi is XML and is given whole
// (up to the text limit).
export async function headerReport({ name, size, readAt, readText = null, resolve = null }) {
  const ext = (String(name).match(/\.[^.]+$/) || [''])[0].toLowerCase();
  const out = { fileName: name, sizeBytes: size || 0, read: null, slideId: null, tiff: null, xml: '', error: '' };
  try {
    out.read = await readSlideFile({ name, size, readAt, readText, resolve });
    out.slideId = slideIdOf(out.read);
    // What it would find on a scanner whose file names are its own image numbers (the AT2).
    out.slideIdIfNumbers = imageNumberOf(out.read) ? slideIdOf(out.read, null, { numberNames: true }) : out.slideId;
    if (ext === '.afi') {
      const xml = readText ? String(await readText()) : decodeText(await readAt(0, Math.min(size || MAX_TAG_TEXT, MAX_TAG_TEXT)));
      out.xml = xml.length > MAX_TAG_TEXT ? `${xml.slice(0, MAX_TAG_TEXT)}\n[... ${xml.length - MAX_TAG_TEXT} more characters not shown]` : xml;
    } else {
      out.tiff = await dumpTiff(readAt, size);
      if (!out.tiff) out.error = 'Not a TIFF-based file, or its header could not be read.';
    }
  } catch (err) { out.error = `Could not read the file: ${err?.message || err}`; }
  return out;
}

const tagValue = (v) => String(v).replace(/\r\n?/g, '\n').split('\n').map((l, i) => (i ? `      ${l}` : l)).join('\n');
// The reports as one text file, for email. made: { at, by, app }.
export function headerReportText(reports, made = {}) {
  const lines = ['MHL LIMS: slide image header report', `Made${made.at ? ` ${made.at}` : ''}${made.by ? ` by ${made.by}` : ''} with ${made.app || 'the MHL LIMS pilot'}.`,
    'Only the file headers were read. No image pixels are in this report, and the image files were not changed, copied or moved.',
    'Each file: what the LIMS read from it, then every TIFF tag on every page (IFD). Look in ImageDescription and the text tags for the slide label\'s barcode.', ''];
  for (const r of reports) {
    lines.push('='.repeat(100), `FILE ${r.fileName}  (${showBytes(r.sizeBytes) || 'size unknown'}, ${r.sizeBytes || 0} bytes)`, '='.repeat(100));
    const x = r.read;
    if (x) {
      lines.push('What the LIMS read:',
        `  Format ${x.format || '?'}; scanner ${x.model || '?'}${x.modelStated ? ' (stated in the file)' : ' (guessed)'}; magnification ${x.mag ? `${x.mag}x` : '?'}; ${x.mpp ? `${Math.round(x.mpp * 10000) / 10000} µm/pixel` : 'µm/pixel ?'}; ${x.width && x.height ? `${x.width} x ${x.height} px` : 'size ?'}`,
        `  Scanned ${x.scannedOn || '?'} ${x.scannedAt || ''}; instrument ID ${x.serial || '-'}; operator ${x.operator || '-'}`,
        `  Barcode in the file: ${x.barcode || '(none found)'}${x.slideId ? `; slide ID ${x.slideId}` : ''}${x.internalName ? `; name in the file ${x.internalName}` : ''}`,
        ...(() => { const l = parseLabelBarcode(x.barcode); return l ? [`  Read as an MHL slide label: ${LABEL_FIELDS.filter(([k]) => l[k]).map(([k, name]) => `${name} ${l[k]}`).join('; ')}`] : x.barcode ? ['  The barcode is not in the MHL label format (fields separated by semicolons).'] : []; })(),
        ...(imageNumberOf(x) ? [`  The file name starts with a number (${imageNumberOf(x)}). On a scanner set to name files with its own image numbers (the AT2), that number is never read as an MHL number; there the MHL number found would be: ${r.slideIdIfNumbers ? `${r.slideIdIfNumbers.phl}, from the ${r.slideIdIfNumbers.from}` : 'none'}.`] : []),
        ...((parseLabelBarcode(x.barcode)?.problems || []).map((p) => `  Slide label problem: ${p}.`)),
        `  ${x.format === 'SVS' ? `Label image: ${x.hasLabel ? 'yes' : 'no'}; overview (macro) image: ${x.hasMacro ? 'yes' : 'no'}` : 'Label and overview images: not checked for this file type (see the pages below)'}${x.channels?.length ? `; channels ${x.channels.map((c) => c.biomarker ? `${c.name} (${c.biomarker})` : c.name).join(', ')}` : ''}`,
        `  MHL number found: ${r.slideId ? `${r.slideId.phl}${r.slideId.block ? ` block ${r.slideId.block}` : ''}${r.slideId.slide ? ` slide ${r.slideId.slide}` : ''}${r.slideId.stain ? ` (${r.slideId.stain})` : ''}, from the ${r.slideId.from} "${r.slideId.text}"` : 'none'}`);
      for (const w of x.warnings || []) lines.push(`  Note: ${w}`);
    }
    if (r.error) lines.push(`  ${r.error}`);
    if (r.xml) lines.push('', 'The .afi file (XML):', r.xml);
    if (r.tiff) {
      const shortPages = r.tiff.ifds.filter((d) => !d.full).length;
      lines.push('', `TIFF: ${r.tiff.big ? 'BigTIFF' : 'classic TIFF'}, ${r.tiff.littleEndian ? 'little' : 'big'}-endian, ${r.tiff.pages}${r.tiff.more ? '+' : ''} pages${shortPages ? ` (pages ${FULL_FIRST} to ${r.tiff.pages - FULL_LAST - 1} in short: size, compression and the start of the description)` : ''}`);
      for (const ifd of r.tiff.ifds) {
        const g = (t) => ifd.tags.find((x) => x.tag === t)?.value;
        const comp = g(259);
        lines.push(ifd.full ? '' : null, `--- Page ${ifd.index}${ifd.full ? '' : ' (short)'}: ${g(256) || '?'} x ${g(257) || '?'}${g(322) ? `, tiled ${g(322)} x ${g(323)}` : ', strips'}${comp ? `, ${COMPRESSION[Number(comp)] || `compression ${comp}`}` : ''}`);
        if (ifd.unlisted) lines.push(`  [${ifd.unlisted} more tags on this page are not listed]`);
        for (const t of ifd.tags) if (ifd.full || t.tag === 270) lines.push(`  ${t.tag} ${t.name}${t.text ? ' (text)' : ''} [${t.count}]: ${ifd.full ? tagValue(t.value) : String(t.value).replace(/\s+/g, ' ').slice(0, SHORT_TEXT)}`);
      }
      if (r.tiff.more) lines.push('', `[More than ${MAX_WALK_IFDS} pages: the rest are not listed.]`);
    }
    lines.push('');
  }
  return lines.filter((l) => l !== null).join('\n');
}
