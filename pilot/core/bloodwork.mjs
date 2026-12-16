// Bloodwork for the pilot: hematology from the Genesis analyzer (exported by the Hemavet DMS program as an Excel
// sheet), chemistry from the Abaxis VetScan VS2 and Piccolo (printouts captured as text by PuTTY), and cytology
// entered by hand.
//
// The file layouts follow Zaphod's importers (ReadChemistryFiles.vb, ReadHematologyFiles.vb), which MHL has used
// for years, but the chemistry parser reads analytes by name rather than by line position, so it also reads
// Piccolo panels and VetScan rotors other than the Comprehensive Diagnostic Profile.
// Used by the core and by the browser (/lib/bloodwork.mjs).

// [code, name, unit, aliases]. Units are as the analyzers print them for mice.
const A = (code, name, unit, aliases = []) => ({ code, name, unit, aliases });
export const CHEMISTRY = [
  A('ALB', 'Albumin', 'g/dL'), A('ALP', 'Alkaline phosphatase', 'U/L'), A('ALT', 'Alanine aminotransferase', 'U/L', ['GPT']), A('AST', 'Aspartate aminotransferase', 'U/L', ['GOT']),
  A('AMY', 'Amylase', 'U/L', ['AMYL']), A('TBIL', 'Total bilirubin', 'mg/dL', ['T-BIL', 'TBILI', 'BILI']), A('BUN', 'Urea nitrogen', 'mg/dL', ['UREA']),
  A('CA', 'Calcium', 'mg/dL', ['CA++', 'CA2+']), A('PHOS', 'Phosphorus', 'mg/dL', ['PHO', 'IP']), A('CRE', 'Creatinine', 'mg/dL', ['CREA', 'CREAT']),
  A('GLU', 'Glucose', 'mg/dL', ['GLUC']), A('NA+', 'Sodium', 'mmol/L', ['NA']), A('K+', 'Potassium', 'mmol/L', ['K']), A('CL-', 'Chloride', 'mmol/L', ['CL']),
  A('TCO2', 'Total CO2', 'mmol/L', ['CO2']), A('TP', 'Total protein', 'g/dL'), A('GLOB', 'Globulin', 'g/dL', ['GLO']), A('CHOL', 'Cholesterol', 'mg/dL'),
  A('TRIG', 'Triglycerides', 'mg/dL'), A('GGT', 'Gamma-glutamyltransferase', 'U/L'), A('CK', 'Creatine kinase', 'U/L', ['CPK']), A('MG', 'Magnesium', 'mg/dL'),
  A('UA', 'Uric acid', 'mg/dL'), A('HDL', 'HDL cholesterol', 'mg/dL'), A('LDL', 'LDL cholesterol', 'mg/dL'), A('VLDL', 'VLDL cholesterol', 'mg/dL'),
  A('CRP', 'C-reactive protein', 'mg/L'), A('LD', 'Lactate dehydrogenase', 'U/L', ['LDH']), A('EGFR', 'Estimated GFR', 'mL/min'),
  A('TBA', 'Bile acids', 'µmol/L', ['BA']),
];
export const HEMATOLOGY = [
  A('WBC', 'White blood cells', 'K/µL'), A('NE', 'Neutrophils', 'K/µL', ['NE#', 'NEUT']), A('LY', 'Lymphocytes', 'K/µL', ['LY#', 'LYM']),
  A('MO', 'Monocytes', 'K/µL', ['MO#', 'MONO']), A('EO', 'Eosinophils', 'K/µL', ['EO#', 'EOS']), A('BA', 'Basophils', 'K/µL', ['BA#', 'BASO']),
  A('NE%', 'Neutrophils', '%'), A('LY%', 'Lymphocytes', '%'), A('MO%', 'Monocytes', '%'), A('EO%', 'Eosinophils', '%'), A('BA%', 'Basophils', '%'),
  A('RBC', 'Red blood cells', 'M/µL'), A('HB', 'Hemoglobin', 'g/dL', ['HGB']), A('HCT', 'Hematocrit', '%'), A('MCV', 'Mean cell volume', 'fL'),
  A('MCH', 'Mean cell hemoglobin', 'pg'), A('MCHC', 'Mean cell hemoglobin concentration', 'g/dL'), A('RDW', 'Red cell distribution width', '%', ['RDW-CV']),
  A('RSD', 'Red cell distribution width (SD)', 'fL', ['RDW-SD']), A('RET', 'Reticulocytes', 'K/µL', ['RETIC', 'RETICS', 'RET#']),
  A('RET%', 'Reticulocytes', '%', ['RETIC%', 'RETICS%']), A('PLT', 'Platelets', 'K/µL'), A('MPV', 'Mean platelet volume', 'fL'),
  A('PDW', 'Platelet distribution width', '%'), A('PCT', 'Plateletcrit', '%'),
];
// Chemistry and hematology labels are looked up separately: "BA" is bile acids on a VetScan liver profile but
// basophils on a hematology sheet.
const aliasMap = (list) => { const m = new Map(); for (const a of list) for (const k of [a.code, ...a.aliases]) m.set(k.toUpperCase(), a.code); return m; };
const CHEM_ALIAS = aliasMap(CHEMISTRY); const HEME_ALIAS = aliasMap(HEMATOLOGY);
const clean = (label) => String(label || '').toUpperCase().replace(/:$/, '').replace(/\s+/g, '');
export const chemCode = (label) => CHEM_ALIAS.get(clean(label)) || null;
export const hemeCode = (label) => HEME_ALIAS.get(clean(label)) || null;
export const analyteCode = (label) => chemCode(label) || hemeCode(label);
// Whether two unit spellings mean the same unit (µ, u and mc are the same; case and spaces do not matter).
export const sameUnit = (a, b) => { const n = (u) => String(u || '').toLowerCase().replace(/\s+/g, '').replace(/^mc|µ|μ/g, 'u'); return n(a) === n(b); };
export const analyteInfo = (code) => CHEMISTRY.find((a) => a.code === code) || HEMATOLOGY.find((a) => a.code === code) || null;

export const INSTRUMENTS = {
  GENESIS: { name: 'Genesis hematology analyzer (Hemavet DMS export)', kind: 'HEMATOLOGY', charge: 'HP002101' },
  VS2: { name: 'Abaxis VetScan VS2', kind: 'CHEMISTRY', charge: 'HP002204' },
  PICCOLO: { name: 'Abaxis Piccolo Xpress', kind: 'CHEMISTRY', charge: 'HP002205' },
  ABAXIS: { name: 'Abaxis analyzer (the printout does not say VS2 or Piccolo)', kind: 'CHEMISTRY', charge: null },
};

const MONTHS = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 };
const pad = (n) => String(n).padStart(2, '0');
function findDate(line) {
  let m = line.match(/\b(\d{1,2})[\s-]+([A-Za-z]{3})[a-z]*[\s-]+(\d{4})\b/);
  if (m && MONTHS[m[2].toUpperCase()]) return `${m[3]}-${pad(MONTHS[m[2].toUpperCase()])}-${pad(m[1])}`;
  m = line.match(/\b([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})\b/);
  if (m && MONTHS[m[1].toUpperCase()]) return `${m[3]}-${pad(MONTHS[m[1].toUpperCase()])}-${pad(m[2])}`;
  m = line.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})\b/);
  if (m) return `${m[3].length === 2 ? `20${m[3]}` : m[3]}-${pad(m[1])}-${pad(m[2])}`;
  m = line.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : '';
}
function findTime(line) {
  const m = line.match(/\b(\d{1,2}):(\d{2})(?::\d{2})?\s*([AaPp][Mm])?/);
  if (!m) return '';
  let h = Number(m[1]);
  if (m[3]) { const pm = /p/i.test(m[3]); if (pm && h < 12) h += 12; if (!pm && h === 12) h = 0; }
  return `${pad(h)}:${m[2]}`;
}

// ---------- text as the analyzer sent it ----------
// Bytes from a serial port or a PuTTY log: UTF-8 if they are valid UTF-8, otherwise Windows-1252 (which maps every byte
// to a character, so nothing is lost and µ, 0xB5, reads as µ). The same in the browser and on the server.
const CP1252 = { 0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x192, 0x84: 0x201e, 0x85: 0x2026, 0x86: 0x2020, 0x87: 0x2021, 0x88: 0x2c6, 0x89: 0x2030, 0x8a: 0x160, 0x8b: 0x2039,
  0x8c: 0x152, 0x8e: 0x17d, 0x91: 0x2018, 0x92: 0x2019, 0x93: 0x201c, 0x94: 0x201d, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014, 0x98: 0x2dc, 0x99: 0x2122, 0x9a: 0x161,
  0x9b: 0x203a, 0x9c: 0x153, 0x9e: 0x17e, 0x9f: 0x178 };
export function decodeInstrumentText(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(b); } catch { /* not UTF-8 */ }
  let out = '';
  for (let i = 0; i < b.length; i += 8192) out += String.fromCharCode(...Array.from(b.subarray(i, i + 8192), (x) => CP1252[x] || x));
  return out;
}

// Analyzers drive a printer, and what they send can carry printer commands and padding that a person never sees:
// ESC sequences (bold, initialise, line feed), NUL fill, backspace overstrike for bold, form feeds, XON/XOFF. Removed
// before reading, so "Patient ID" and analyte names are found wherever they start. The capture keeps the original.
const NAMES = { 0: 'NUL', 1: 'SOH', 2: 'STX', 3: 'ETX', 4: 'EOT', 5: 'ENQ', 6: 'ACK', 7: 'BEL', 8: 'BS', 9: 'TAB', 10: 'LF', 11: 'VT', 12: 'FF', 13: 'CR', 14: 'SO', 15: 'SI',
  16: 'DLE', 17: 'XON', 18: 'DC2', 19: 'XOFF', 20: 'DC4', 21: 'NAK', 22: 'SYN', 23: 'ETB', 24: 'CAN', 25: 'EM', 26: 'SUB', 27: 'ESC', 28: 'FS', 29: 'GS', 30: 'RS', 31: 'US', 127: 'DEL' };
export function cleanPrintout(text) {
  const t = stripPrinterCommands(String(text || ''));
  return t.replace(/\r\n?/g, '\n').replace(/[\f\v]/g, '\n')
    .replace(/[\x00-\x08\x0e-\x1f\x7f\x80-\x9f\ufffd]/g, '').replace(/\u00a0/g, ' ');
}

// Printer commands and how many parameter characters follow each (ESC/P for dot-matrix printers, ESC/POS for receipt
// printers, which analyzers drive), so a parameter that happens to be a printable character ("1", "B") is removed too.
// "E", "G" and "M" mean different things in the two languages: their parameter is removed only when it is 0 or 1 as a
// byte, so "<ESC>E105" (bold, then 105) keeps its digits.
const ESC_PARAMS = { '-': 1, '!': 1, W: 1, w: 1, a: 1, d: 1, J: 1, j: 1, 3: 1, A: 1, x: 1, k: 1, t: 1, R: 1, r: 1, U: 1, S: 1, ' ': 1, '{': 1, V: 1, '=': 1, c: 2,
  $: 2, '\\': 2, p: 3, Q: 1, l: 1, N: 1, C: 1, e: 2, f: 2, '%': 1, '&': 0, '?': 2, '@': 0, 2: 0, 0: 0, 1: 0, 4: 0, 5: 0, F: 0, H: 0, P: 0, g: 0, T: 0, '<': 0, '>': 0 };
const ESC_BINARY_FLAG = new Set(['E', 'G', 'M']);
const GS_PARAMS = { '!': 1, B: 1, h: 1, w: 1, H: 1, f: 1, b: 1, L: 2, W: 2, P: 2, '$': 2, '\\': 2, a: 1, r: 1, I: 1 };
const FS_PARAMS = { p: 2, '!': 1, '-': 1, C: 1, S: 2, W: 1, '&': 0, '.': 0 };
export function stripPrinterCommands(t) {
  let out = '';
  const n = t.length;
  for (let i = 0; i < n; i++) {
    const ch = t[i];
    const c = t.charCodeAt(i);
    if (c === 0x1b) {
      const cmd = t[i + 1];
      if (cmd === undefined) break;
      if (cmd === '[') {   // ANSI (VT100): ESC [ parameters final-character
        let j = i + 2;
        while (j < n && /[0-9;?<=> ]/.test(t[j])) j++;
        i = j;   // the final character
        continue;
      }
      if (cmd === '(' || cmd === ')') {   // ESC/P "ESC ( x pL pH data", or a VT100 character set "ESC ( B"
        const pL = t.charCodeAt(i + 3); const pH = t.charCodeAt(i + 4);
        i += pL < 0x20 && pH < 0x20 ? 4 + pL + 256 * pH : 2;
        continue;
      }
      if (cmd === '*') { const m = t.charCodeAt(i + 2); i += 4 + ((t.charCodeAt(i + 3) || 0) + 256 * (t.charCodeAt(i + 4) || 0)) * (m >= 32 ? 3 : 1); continue; }   // bit image (skipped whole)
      if (ESC_BINARY_FLAG.has(cmd)) { const p = t.charCodeAt(i + 2); i += p === 0 || p === 1 ? 2 : 1; continue; }
      i += 1 + (ESC_PARAMS[cmd] || 0);
      continue;
    }
    if (c === 0x1d) {   // GS
      const cmd = t[i + 1];
      if (cmd === 'V') { const m = t.charCodeAt(i + 2); i += m === 65 || m === 66 ? 3 : 2; continue; }   // paper cut
      if (cmd === 'k') {   // barcode: m 0-6 then data ending in NUL; m 65-73 then a length and data
        const m = t.charCodeAt(i + 2);
        if (m <= 6) { const end = t.indexOf('\x00', i + 3); i = end < 0 ? n : end; } else i += 3 + (t.charCodeAt(i + 3) || 0);
        continue;
      }
      if (cmd === '(' || cmd === '8') { i += 4 + (t.charCodeAt(i + 3) || 0) + 256 * (t.charCodeAt(i + 4) || 0); continue; }
      i += 1 + (GS_PARAMS[cmd] || 0);
      continue;
    }
    if (c === 0x1c) { i += 1 + (FS_PARAMS[t[i + 1]] || 0); continue; }   // FS
    if (c === 0x08) {   // backspace: the next character is struck over the one before ("A<BS>A" bold, "_<BS>A" or "A<BS>_" underlined)
      const prev = out[out.length - 1]; const next = t[i + 1];
      if (prev !== undefined && prev !== '\n' && next !== undefined && next !== '\x08') {
        out = out.slice(0, -1) + (next === '_' ? prev : next);
        i += 1;
      }
      continue;
    }
    out += ch;
  }
  return out;
}
// Invisible characters made visible, for looking at a capture: <ESC>, <NUL> ... (tabs and line ends are kept).
export function showControls(text) {
  return String(text || '').replace(/\r\n|\r/g, '<CR>\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, (c) => `<${NAMES[c.charCodeAt(0)]}>`);
}
// What a capture holds, to tell a settings problem (wrong speed or parity gives mostly unreadable characters) from a
// format problem (readable text the LIMS does not recognize).
export function captureStats(text) {
  const t = String(text || '');
  const counts = {};
  let unreadable = 0; let printable = 0;
  for (const ch of t) {
    const c = ch.codePointAt(0);
    if (c === 10 || c === 13 || c === 9) continue;
    if (c < 32 || c === 127) { const n = NAMES[c]; counts[n] = (counts[n] || 0) + 1; continue; }
    if ((c >= 0x80 && c <= 0x9f) || c === 0xfffd || (c > 0x7e && !/[µ°±·²³×÷äöüéèàçñ€]/i.test(ch))) unreadable++;
    else printable++;
  }
  const crlf = (t.match(/\r\n/g) || []).length;
  const cr = (t.match(/\r(?!\n)/g) || []).length;
  const lf = (t.match(/(?<!\r)\n/g) || []).length;
  const lineEnds = crlf && !cr && !lf ? 'CR LF' : cr && !crlf && !lf ? 'CR only' : lf && !crlf && !cr ? 'LF only' : crlf + cr + lf ? 'mixed' : 'none';
  const share = printable + unreadable ? unreadable / (printable + unreadable) : 0;
  return { length: t.length, controls: counts, unreadable, lineEnds, garbled: t.length >= 40 && share > 0.2 };
}

// ---------- Abaxis chemistry printouts ----------
const PUTTY = /=~=~=~=~/;
const HEADER = /\b(VETSCAN|VS2|PICCOLO)\b/i;
const ID_LINE = /^(?:patient|sample|animal|pt\.?)\s*id\b/i;
// A capture that begins part way through a printout: before its first analyzer header (or in all of it) it has lines,
// but no sample ID. Sent by the listener when the analyzer paused for longer than it waits; joined to the capture before.
export function startsMidPrintout(text) {
  const lines = cleanPrintout(text).split('\n').map((l) => l.trim()).filter((l) => l && !PUTTY.test(l));
  if (!lines.length) return false;
  const h = lines.findIndex((l) => HEADER.test(l));
  const before = h < 0 ? lines : lines.slice(0, h);
  return before.length > 0 && !before.some((l) => ID_LINE.test(l));
}
// The start of a printout and nothing more: an analyzer header but no results yet (the analyzer paused after it). The
// part that follows is read together with it, even when that part begins with the sample ID.
export function printoutHeadOnly(text) {
  const lines = cleanPrintout(text).split('\n').map((l) => l.trim()).filter((l) => l && !PUTTY.test(l));
  return lines.some((l) => HEADER.test(l)) && !lines.some(analyteLine);
}
// Whether the text begins with an analyzer header (a printout of its own).
export function startsWithHeader(text) {
  const first = cleanPrintout(text).split('\n').map((l) => l.trim()).find((l) => l && !PUTTY.test(l));
  return !!first && HEADER.test(first);
}
// The part of a text before its first analyzer header (all of it if it has none), and the part from its last header on:
// where a printout cut in two continues, and where it was cut.
const usefulLines = (text) => cleanPrintout(text).split('\n').map((l) => l.trim()).filter((l) => l && !PUTTY.test(l));
export function leadingPart(text) { const l = usefulLines(text); const h = l.findIndex((x) => HEADER.test(x)); return (h < 0 ? l : l.slice(0, h)).join('\n'); }
export function trailingPart(text) { const l = usefulLines(text); let h = -1; l.forEach((x, i) => { if (HEADER.test(x)) h = i; }); return (h < 0 ? l : l.slice(h)).join('\n'); }
// The analytes a text has results for: two parts that both have one are two printouts, not one cut in two.
export function analyteCodes(text) {
  return new Set(cleanPrintout(text).split('\n').map((l) => l.trim()).filter(analyteLine).map((l) => chemCode(l.split(/\s+/)[0])));
}
const analyteLine = (l) => { const tok = l.trim().split(/\s+/)[0]; return !!chemCode(tok) && /\d|~|\*/.test(l.slice(l.indexOf(tok) + tok.length)); };

// A PuTTY log can hold several printouts. Splits on PuTTY's log header and on each analyzer header that follows results.
export function splitPrintouts(text) {
  const lines = cleanPrintout(text).split('\n');
  const out = []; let cur = [];
  const push = () => { if (cur.some(analyteLine)) out.push(cur.join('\n')); cur = []; };
  for (const l of lines) {
    if (PUTTY.test(l)) { push(); continue; }
    if (HEADER.test(l) && cur.some(analyteLine)) push();
    cur.push(l);
  }
  push();
  return out;
}

function parseValueTokens(rest) {
  const toks = rest.replace(/(\d)\s*-\s*(\d)/g, '$1-$2').trim().split(/\s+/).filter(Boolean);
  const r = { value: null, text: '', prefix: '', unit: '', flag: '', range: null };
  for (const tok of toks) {
    let m;
    if (/^[<>]$/.test(tok) && r.value == null) r.prefix = tok;
    else if (r.value == null && !r.text && (m = tok.match(/^([<>])?(-?\d+(?:\.\d+)?)([HL*])?$/))) { r.prefix = m[1] || r.prefix; r.value = Number(m[2]); r.flag = m[3] || ''; }
    else if (r.value == null && !r.text && /^(~+|\*+|-{2,}|HEM|LIP|ICT|RRR|HHH|LLL|N\/A|INS)$/i.test(tok)) r.text = tok;
    else if ((m = tok.match(/^(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)$/))) r.range = { low: Number(m[1]), high: Number(m[2]) };
    else if (/^[HL*]$/.test(tok) && (r.value != null || r.text) && !r.flag) r.flag = tok;
    // µ arrives as "u", or as "æ" from a printer using code page 437 (where µ is byte 0xE6).
    else if (!r.unit && /[A-Za-z%µæ/]/.test(tok) && (r.value != null || r.text)) r.unit = tok.replace(/^[uæ]/, 'µ');
  }
  return r;
}

export function parseAbaxis(text) {
  const lines = cleanPrintout(text).split('\n');
  const header = lines.find((l) => HEADER.test(l)) || '';
  const instrument = /PICCOLO/i.test(header) ? 'PICCOLO' : header ? 'VS2' : 'ABAXIS';
  const res = { instrument, instrumentStated: !!header, kind: 'CHEMISTRY', panel: '', sampleId: '', testedOn: '', testedAt: '', rotorLot: '', serial: '', qc: '', indices: null, analytes: [], raw: String(text || '').slice(0, 6000) };
  for (const l of lines) {
    const s = l.trim();
    if (!s) continue;
    let m;
    if (!res.sampleId && (m = s.match(/^(?:patient|sample|animal|pt\.?)\s*id\s*[:#]?\s*(.*)$/i))) res.sampleId = m[1].trim();
    else if (!res.rotorLot && (m = s.match(/rotor\s*lot(?:\s*(?:number|no\.?))?\s*[:#]?\s*(\S+)/i))) res.rotorLot = m[1];
    else if (!res.serial && (m = s.match(/serial\s*(?:number|no\.?)?\s*[:#]?\s*(\S+)/i))) res.serial = m[1];
    else if ((m = s.match(/^QC\s+(.+)$/i))) res.qc = m[1].trim();
    else if ((m = s.match(/HEM\s+(\S+)\s+LIP\s+(\S+)\s+ICT\s+(\S+)/i))) res.indices = { hem: m[1], lip: m[2], ict: m[3] };
    else if (analyteLine(s)) {
      const tok = s.split(/\s+/)[0];
      const code = chemCode(tok);
      if (!res.analytes.some((a) => a.code === code)) res.analytes.push({ code, ...parseValueTokens(s.slice(tok.length)) });
    } else {
      if (!res.testedOn) res.testedOn = findDate(s);
      if (!res.testedAt && res.testedOn) res.testedAt = findTime(s);
      if (!res.panel && !HEADER.test(s) && /(profile|panel|metlyte|lipid|chemistry|prep|plus|electrolyte)/i.test(s) && !/:/.test(s)) res.panel = s;
    }
  }
  return res;
}

// ---------- Hemavet DMS hematology sheet ----------
// One sample per pair of columns starting at C/D: value in the left column, flag in the right. Row 1 holds the sample
// ID (in the flag column), row 2 the test number, row 4 the date and row 5 the time. Two layouts, from Zaphod's
// two import buttons; rows are 1-based as in Excel.
export const HEMAVET_LAYOUTS = {
  original: { WBC: 6, NE: 7, LY: 8, MO: 9, EO: 10, BA: 11, 'NE%': 13, 'LY%': 14, 'MO%': 15, 'EO%': 16, 'BA%': 17, RBC: 19, HB: 20, HCT: 21, MCV: 22, MCH: 23, MCHC: 24, RDW: 25, RET: 26, 'RET%': 27, PLT: 28, MPV: 29 },
  extended: { WBC: 6, NE: 7, LY: 8, MO: 9, EO: 10, BA: 11, 'NE%': 13, 'LY%': 14, 'MO%': 15, 'EO%': 16, 'BA%': 17, HCT: 19, RBC: 20, HB: 21, MCV: 22, MCH: 23, MCHC: 24, RDW: 25, RSD: 26, RET: 27, 'RET%': 28, PLT: 29, MPV: 30, PDW: 31, PCT: 32 },
};

const cell = (grid, row, col) => { const v = grid[row - 1]?.[col - 1]; return v == null ? '' : String(v).trim(); };
const numOrNull = (v) => { const s = String(v ?? '').trim(); return s !== '' && Number.isFinite(Number(s)) ? Number(s) : null; };
function excelDate(v) {
  const n = numOrNull(v);
  if (n != null && n > 20000 && n < 80000) { const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(n) * 86400000); return d.toISOString().slice(0, 10); }
  return findDate(String(v || ''));
}
function excelTime(v) {
  const n = numOrNull(v);
  if (n != null && n >= 0 && n < 1) { const mins = Math.round(n * 1440); return `${pad(Math.floor(mins / 60) % 24)}:${pad(mins % 60)}`; }
  if (n != null && n > 20000) { const mins = Math.round((n % 1) * 1440); return `${pad(Math.floor(mins / 60) % 24)}:${pad(mins % 60)}`; }
  return findTime(String(v || ''));
}

// Labels in the first two columns, if the export has them, decide the rows; otherwise a layout does.
function rowMap(grid, layout) {
  const found = {};
  for (let r = 1; r <= Math.min(grid.length, 60); r++) {
    for (const c of [1, 2]) {
      const code = hemeCode(cell(grid, r, c));
      if (code && !found[code]) found[code] = r;
    }
  }
  if (Object.keys(found).length >= 6) return { rows: found, layout: 'labels' };
  if (layout && HEMAVET_LAYOUTS[layout]) return { rows: HEMAVET_LAYOUTS[layout], layout };
  const extended = [31, 32].some((r) => numOrNull(cell(grid, r, 3)) != null);
  return { rows: HEMAVET_LAYOUTS[extended ? 'extended' : 'original'], layout: extended ? 'extended' : 'original' };
}

// A CSV or sheet with one sample per row and a header row of labels.
function parseRowWise(grid) {
  const hi = grid.findIndex((r) => r.filter((c) => hemeCode(c)).length >= 6);
  if (hi < 0) return null;
  const head = grid[hi].map((c) => String(c || '').trim());
  const idCol = head.findIndex((h) => /^(sample|patient|animal)?\s*id$|^sample$|^id$/i.test(h));
  const dateCol = head.findIndex((h) => /date/i.test(h)); const timeCol = head.findIndex((h) => /time/i.test(h));
  const out = [];
  for (const r of grid.slice(hi + 1)) {
    const id = idCol >= 0 ? String(r[idCol] || '').trim() : '';
    if (!id) continue;
    const analytes = [];
    head.forEach((h, i) => {
      const code = hemeCode(h);
      if (!code || analytes.some((a) => a.code === code)) return;
      const raw = String(r[i] ?? '').trim();
      const m = raw.match(/^([<>])?(-?\d+(?:\.\d+)?)\s*([HL*])?$/);
      if (raw) analytes.push({ code, value: m ? Number(m[2]) : null, text: m ? '' : raw, prefix: m?.[1] || '', unit: '', flag: m?.[3] || '', range: null });
    });
    out.push({ instrument: 'GENESIS', kind: 'HEMATOLOGY', sampleId: id, testNumber: '', testedOn: dateCol >= 0 ? excelDate(r[dateCol]) : '', testedAt: timeCol >= 0 ? excelTime(r[timeCol]) : '', analytes });
  }
  return { layout: 'rows', results: out };
}

export function parseHemavetGrid(grid, layout = '') {
  const rowWise = parseRowWise(grid);
  if (rowWise && rowWise.results.length) return rowWise;
  const { rows, layout: used } = rowMap(grid, layout);
  const results = [];
  const width = Math.max(0, ...grid.map((r) => r.length));
  // Zaphod stopped at the first empty sample ID; a blank column here is skipped so later samples are not lost.
  for (let k = 0; 3 + 2 * k <= width; k++) {
    const valCol = 3 + 2 * k; const flagCol = valCol + 1;
    const id = cell(grid, 1, flagCol);
    if (!id) continue;
    const analytes = [];
    for (const [code, r] of Object.entries(rows)) {
      const raw = cell(grid, r, valCol);
      if (raw === '') continue;
      const value = numOrNull(raw);
      analytes.push({ code, value, text: value == null ? raw : '', prefix: '', unit: '', flag: cell(grid, r, flagCol).toUpperCase(), range: null });
    }
    results.push({ instrument: 'GENESIS', kind: 'HEMATOLOGY', sampleId: id, testNumber: cell(grid, 2, flagCol), testedOn: excelDate(cell(grid, 4, flagCol)),
      testedAt: excelTime(cell(grid, 5, flagCol)), analytes });
  }
  return { layout: used, results };
}

// ---------- flags and reference ranges ----------
export function parseRange(v) {
  if (v && typeof v === 'object') return Number.isFinite(v.low) || Number.isFinite(v.high) ? v : null;
  const m = String(v || '').match(/(-?\d+(?:\.\d+)?)\s*(?:-|–|to)\s*(-?\d+(?:\.\d+)?)/);
  return m ? { low: Number(m[1]), high: Number(m[2]) } : null;
}
export function flagFor(value, range) {
  if (value == null || !range) return '';
  if (Number.isFinite(range.low) && value < range.low) return 'L';
  if (Number.isFinite(range.high) && value > range.high) return 'H';
  return '';
}

// The range to judge a value by: the lab's own range for the species and the animal's sex if it has one (open question
// 31: ranges by species and sex; strain and age later), else for the species, else the range on the printout. Ranges
// for one sex are kept under "SPECIES|F" and "SPECIES|M".
export const rangeKey = (species, sex = '') => (sex === 'F' || sex === 'M' ? `${species}|${sex}` : species);
const usable = (r) => r && (Number.isFinite(r.low) || Number.isFinite(r.high));
export function rangeFor(code, species, ranges, printed, sex = '') {
  const bySex = sex === 'F' || sex === 'M' ? ranges?.[rangeKey(species, sex)]?.[code] : null;
  if (usable(bySex)) return { ...bySex, source: 'lab', sex };
  const lab = ranges?.[species]?.[code];
  if (usable(lab)) return { ...lab, source: 'lab' };
  return printed ? { ...printed, source: 'instrument' } : null;
}

// Normalizes an MHL number the way staff key it on the analyzer: upper case, no spaces.
// MHL numbers close to a sample ID that matched none: one digit different, two digits swapped, a digit missing or one
// too many, or the animal ID typed instead of the MHL number. candidates: [{ phl, label, ... }]; best first.
export function nearIds(sampleId, candidates, limit = 5) {
  const id = normalizeSampleId(sampleId);
  if (id.length < 4) return [];
  const why = (phl) => {
    if (phl.length === id.length) {
      const diff = [...phl].map((c, i) => (c === id[i] ? -1 : i)).filter((i) => i >= 0);
      if (diff.length === 1) return 'one digit different';
      if (diff.length === 2 && diff[1] === diff[0] + 1 && phl[diff[0]] === id[diff[1]] && phl[diff[1]] === id[diff[0]]) return 'two digits swapped';
      return '';
    }
    const [long, short] = phl.length > id.length ? [phl, id] : [id, phl];
    if (long.length - short.length !== 1) return '';
    for (let i = 0; i < long.length; i++) if (long.slice(0, i) + long.slice(i + 1) === short) return phl.length > id.length ? 'a digit missing' : 'an extra digit';
    return '';
  };
  // Swapped, missing or extra digits are likelier slips than a different digit, which with numbers in sequence fits
  // several animals at once; candidates keep their order otherwise (the caller lists requests with bloodwork first).
  const RANK = { 'the animal ID, not the MHL number': 0, 'two digits swapped': 1, 'a digit missing': 2, 'an extra digit': 2, 'one digit different': 3 };
  const out = [];
  candidates.forEach((c, i) => {
    const reason = c.label && c.label.length >= 2 && c.label.toUpperCase().replace(/\s+/g, '') === id ? 'the animal ID, not the MHL number' : why(String(c.phl).toUpperCase());
    if (reason) out.push({ ...c, reason, rank: RANK[reason], order: i });
  });
  return out.sort((a, b) => a.rank - b.rank || a.order - b.order).slice(0, limit).map(({ order, ...x }) => x);
}
// The one suggestion worth showing in a list: the best, if nothing else is as close.
export function bestNearId(sampleId, candidates) {
  const all = nearIds(sampleId, candidates, 50);
  return all.length && !(all[1] && all[1].rank === all[0].rank) ? all[0] : null;
}
export const normalizeSampleId = (s) => String(s || '').toUpperCase().replace(/\s+/g, '').replace(/^(?:PHL|MHL)#?/, '');   // labels may still carry the old PHL prefix

// ---------- cytology ----------
export const CYTOLOGY_SPECIMENS = ['Blood smear', 'Bone marrow smear', 'Bone marrow cytospin', 'Bronchoalveolar lavage', 'Pleural effusion', 'Peritoneal effusion',
  'Fine-needle aspirate', 'Impression smear', 'Urine sediment', 'Cerebrospinal fluid', 'Other'];
export const CYTOLOGY_STAINS = ['Wright-Giemsa', 'Modified Wright (Diff-Quik)', 'New methylene blue', 'Prussian blue', 'Other'];
export const DIFFERENTIALS = {
  blood: ['Segmented neutrophils', 'Band neutrophils', 'Lymphocytes', 'Monocytes', 'Eosinophils', 'Basophils', 'Other'],
  marrow: ['Myeloblasts', 'Promyelocytes', 'Myelocytes', 'Metamyelocytes', 'Band neutrophils', 'Segmented neutrophils', 'Eosinophils', 'Basophils',
    'Rubriblasts', 'Prorubricytes', 'Rubricytes', 'Metarubricytes', 'Lymphocytes', 'Plasma cells', 'Monocytes', 'Macrophages', 'Megakaryocytes', 'Mitotic figures', 'Other'],
  fluid: ['Macrophages', 'Neutrophils', 'Lymphocytes', 'Eosinophils', 'Mast cells', 'Epithelial cells', 'Other'],
};
export const MYELOID = ['Myeloblasts', 'Promyelocytes', 'Myelocytes', 'Metamyelocytes', 'Band neutrophils', 'Segmented neutrophils', 'Eosinophils', 'Basophils'];
export const ERYTHROID = ['Rubriblasts', 'Prorubricytes', 'Rubricytes', 'Metarubricytes'];
export const RBC_MORPHOLOGY = ['Anisocytosis', 'Polychromasia', 'Poikilocytosis', 'Spherocytes', 'Schistocytes', 'Target cells', 'Howell-Jolly bodies', 'Heinz bodies', 'Agglutination'];
export const GRADES = ['', '1+', '2+', '3+', '4+'];
export const PLATELET_ESTIMATES = ['', 'Adequate', 'Decreased', 'Increased', 'Clumped, cannot estimate'];
export const differentialKind = (specimen) => (/marrow/i.test(specimen) ? 'marrow' : /blood/i.test(specimen) ? 'blood' : 'fluid');

// Percentages from counts, and the M:E ratio for marrow.
export function differentialSummary(counts, specimen) {
  const kind = differentialKind(specimen);
  const cells = DIFFERENTIALS[kind];
  const total = cells.reduce((n, c) => n + (Number(counts?.[c]) || 0), 0);
  const pct = Object.fromEntries(cells.map((c) => [c, total ? Math.round(((Number(counts?.[c]) || 0) / total) * 1000) / 10 : 0]));
  let me = null;
  if (kind === 'marrow') {
    const m = MYELOID.reduce((n, c) => n + (Number(counts?.[c]) || 0), 0);
    const e = ERYTHROID.reduce((n, c) => n + (Number(counts?.[c]) || 0), 0);
    me = e ? Math.round((m / e) * 100) / 100 : null;
  }
  return { kind, total, pct, me };
}
