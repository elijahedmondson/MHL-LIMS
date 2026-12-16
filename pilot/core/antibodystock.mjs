// Antibody stock: what each antibody costs per µL and where it is kept (4 °C or −20 °C, and the rack), read from the
// lab's antibody price sheets ("MHL Antibodies + 2025 Price Sheet" with its "Unlisted Abs" tab, and the "PHL Antibody
// Price Sheet"). Pure functions shared by the core (matching the catalog, reagent charges), the browser (importing a
// sheet) and the converter (tools/antibody-import), so all three read a sheet the same way.
import { catalogRaw, catalogKey, vendorKey, vendorsMatch } from './outside.mjs';
import { parseCatalogDilution } from './dilution.mjs';

export const REAGENT_CODE = 'HP009003';   // "Reagent & Kit x units, (DEFINE)": $1.00 a unit, so the units are the dollars
export const MAX_ROWS = 2000;

// ---------- reading a sheet ----------
const COLS = [
  ['antibody', /^antibody$/i], ['manufacturer', /^manufacturer$/i], ['catalog', /^cat(alog)?\.?\s*(#|no\.?|number)?$/i],
  ['size', /^size\b/i], ['price', /^price$/i], ['shipping', /^s\s*\/\s*h\b/i], ['total', /^total\s*price/i], ['costPerUl', /^cost\s*per\s*(µ|μ|u)l/i],
  ['storage', /4\s*°?\s*c\s*\/\s*-\s*20/i], ['rack', /^location(\s*\(rack\))?$/i], ['location2', /^2nd\s*location/i],
];
const clean = (v, n = 200) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const numberOf = (v) => { const t = String(v ?? '').replace(/[$,\s]/g, ''); return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : null; };
const round = (x, d) => Math.round(x * 10 ** d) / 10 ** d;
// "-20°C", "-20 C", "4 °C", "4C" read the same; anything else is not a temperature.
export function storageOf(v) {
  const m = String(v ?? '').trim().match(/^(-?\s*\d+)\s*°?\s*C$/i);
  return m ? `${m[1].replace(/\s/g, '')}°C` : '';
}

// The header row: the first row in the top ten with an antibody column and a catalog number column.
export function findStockHeader(grid) {
  for (let r = 0; r < Math.min(10, grid.length); r++) {
    const map = {};
    (grid[r] || []).forEach((cell, c) => { const t = clean(cell); const hit = COLS.find(([k, re]) => map[k] == null && re.test(t)); if (hit) map[hit[0]] = c; });
    if (map.antibody != null && map.catalog != null) return { row: r, map };
  }
  return null;
}

// Every antibody on one sheet. Price columns may be empty (the "Unlisted Abs" tab), and location columns may be missing
// (the PHL sheet). The column after "2nd Location" holds the rack when "2nd Location" holds a temperature.
export function readStockSheet(sheet) {
  const grid = sheet.grid || [];
  const h = findStockHeader(grid);
  if (!h) return { sheet: sheet.name, rows: [], problem: 'No header row with Antibody and Catalog# columns.' };
  const m = h.map;
  const rows = [];
  for (let r = h.row + 1; r < grid.length && rows.length < MAX_ROWS; r++) {
    const g = grid[r] || [];
    const at = (k) => (m[k] == null ? '' : g[m[k]]);
    const antibody = clean(at('antibody'), 120);
    if (!antibody || /^total cost/i.test(antibody)) continue;
    const catalog = clean(at('catalog'), 60);
    const sizeText = clean(at('size'), 30);
    const sizeUl = numberOf(sizeText);
    const total = numberOf(at('total'));
    let costPerUl = numberOf(at('costPerUl'));
    if (costPerUl == null && total != null && sizeUl > 0) costPerUl = total / sizeUl;
    let storage = storageOf(at('storage')); let rack = clean(at('rack'), 60);
    let location2 = ''; let note = '';
    const second = clean(at('location2'), 120);
    const after = m.location2 != null ? clean(g[m.location2 + 1], 60) : '';
    if (storageOf(second) && after) location2 = `${storageOf(second)}, ${after}`;
    else if (second && !/^\d[\d-]*$/.test(second)) note = second;   // a bare number in that column is a stray entry
    if (!storage && !rack && location2) { [storage, rack] = location2.split(', '); location2 = ''; }   // only a second location given
    rows.push({
      antibody, manufacturer: clean(at('manufacturer'), 120), catalog, sizeText, sizeUl: sizeUl > 0 ? sizeUl : null,
      price: numberOf(at('price')), shipping: numberOf(at('shipping')), total, costPerUl: costPerUl > 0 ? round(costPerUl, 6) : null,
      storage, rack, location2, note, sheet: sheet.name, line: r + 1,
    });
  }
  return { sheet: sheet.name, rows, problem: rows.length ? '' : 'The sheet has a header row but no antibodies under it.' };
}

// Every sheet of a workbook that looks like a price sheet.
export function readStockWorkbook(sheets) {
  const read = sheets.map(readStockSheet).filter((s) => !s.problem || s.rows.length);
  return { sheets: read.map((s) => ({ name: s.sheet, rows: s.rows.length })), rows: read.flatMap((s) => s.rows) };
}

// Checks rows as the browser sends them (the same shape readStockSheet makes), so the core never trusts the page.
export function checkRows(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, MAX_ROWS).map((r) => {
    const x = r && typeof r === 'object' ? r : {};
    const n = (v) => { const k = Number(v); return v === '' || v == null || !Number.isFinite(k) || k < 0 || k > 1e7 ? null : k; };
    const cost = n(x.costPerUl) || (n(x.total) && n(x.sizeUl) ? n(x.total) / n(x.sizeUl) : null);
    return { antibody: clean(x.antibody, 120), manufacturer: clean(x.manufacturer, 120), catalog: clean(x.catalog, 60), sizeText: clean(x.sizeText, 30),
      sizeUl: n(x.sizeUl), price: n(x.price), shipping: n(x.shipping), total: n(x.total), costPerUl: cost ? round(cost, 6) : null,
      storage: storageOf(x.storage), rack: clean(x.rack, 60), location2: clean(x.location2, 80), note: clean(x.note, 120), sheet: clean(x.sheet, 60), line: Number.isInteger(x.line) ? x.line : null };
  }).filter((r) => r.antibody && catalogKey(r.catalog));
}

// ---------- one list from several files ----------
// One entry per antibody product (maker, catalog number and size). Where files disagree, the file imported later wins
// for the price, and the later file that gives a location wins for the location.
export function mergeStock(files) {
  const byKey = new Map();
  for (const f of files || []) {
    for (const r of f.rows || []) {
      const key = `${vendorKey(r.manufacturer)}|${catalogKey(r.catalog)}|${r.sizeUl ?? r.sizeText}`;
      const e = byKey.get(key) || { key, antibody: r.antibody, manufacturer: r.manufacturer, catalog: r.catalog, sizeUl: r.sizeUl, sizeText: r.sizeText,
        price: null, shipping: null, total: null, costPerUl: null, storage: '', rack: '', location2: '', note: '', files: [] };
      if (r.costPerUl != null) Object.assign(e, { costPerUl: r.costPerUl, price: r.price, shipping: r.shipping, total: r.total, antibody: r.antibody, costFrom: f.name });
      if (r.storage || r.rack) Object.assign(e, { storage: r.storage, rack: r.rack, location2: r.location2, locationFrom: f.name });
      if (r.note) e.note = r.note;
      if (!e.files.includes(f.name)) e.files.push(f.name);
      byKey.set(key, e);
    }
  }
  return [...byKey.values()];
}

// ---------- finding an antibody's entry ----------
// The same product is written several ways: with or without a size suffix (CST 13917 and 13917S, Biocare CME324 and
// CME324B, Thermo/eBioscience 14-4801 and 14-4801-85, Dako M0876 and Agilent M087601-2). The first key is exact; the
// others are size variants, which only count when the makers agree.
export function catalogVariants(raw) {
  const r = catalogRaw(raw);
  const k = r.replace(/-/g, '');
  if (!k) return [];
  const out = [k];
  const add = (v) => { if (v && v !== k && !out.includes(v)) out.push(v); };
  if (/^\d{4,}[A-Z]{1,2}$/.test(k)) add(k.replace(/[A-Z]+$/, ''));
  if (/^[A-Z]{2,}\d{3,}[A-Z]$/.test(k)) add(k.slice(0, -1));
  const thermo = r.match(/^(\d{2}-\d{4})-\d{2}$/); if (thermo) add(thermo[1].replace(/-/g, ''));
  const dako = r.match(/^([A-Z]\d{4})\d{2}-\d$/); if (dako) add(dako[1]);
  return out;
}
const distinctive = (k) => (/[A-Z]/.test(k) && k.length >= 5) || k.length >= 7;

export function stockIndex(entries) {
  const idx = new Map();
  for (const e of entries) {
    for (const k of catalogVariants(e.catalog)) { if (!idx.has(k)) idx.set(k, []); if (!idx.get(k).includes(e)) idx.get(k).push(e); }
  }
  return idx;
}

// The entry for one antibody (catalog number and maker as the catalog writes them), or null. A plain number such as
// 9027 is in several makers' catalogs, so it needs the maker to agree, as does a size variant. Of several sizes, the
// one in stock (with a location) and with a price is preferred.
export function findStock(idx, catalog, manufacturer) {
  const keys = catalogVariants(catalog);
  if (!keys.length) return null;
  const sameMaker = (e) => !!manufacturer && !!e.manufacturer && vendorsMatch(manufacturer, e.manufacturer);
  const notOther = (e) => !manufacturer || !e.manufacturer || vendorsMatch(manufacturer, e.manufacturer);
  let hits = [];
  for (const [i, k] of keys.entries()) {
    const exact = (idx.get(k) || []).filter((e) => catalogVariants(e.catalog)[0] === k);
    const loose = idx.get(k) || [];
    hits = i === 0 && distinctive(k) ? exact.filter(notOther) : (i === 0 ? exact : loose).filter(sameMaker);
    if (!hits.length && i === 0) hits = loose.filter(sameMaker);   // the sheet writes the size, the catalog does not
    if (hits.length) break;
  }
  if (!hits.length) return null;
  const rank = (e) => (e.storage || e.rack ? 2 : 0) + (e.costPerUl != null ? 1 : 0);
  const best = [...hits].sort((a, b) => rank(b) - rank(a))[0];
  return { ...best, alternatives: hits.length - 1 };
}

// ---------- the antibodies in a protocol ----------
// A single-antibody protocol has one; a double stain names its two protocols (components); a panel lists its antibodies
// in the catalog number, maker and dilution columns, separated by commas or semicolons, in the same order.
const splitList = (v) => String(v || '').replace(/\([^()]*\)/g, ' ').split(/\s*[;,|]\s*/).map((x) => x.replace(/^\d+(?:st|nd|rd|th)\s*:\s*/i, '').trim()).filter(Boolean);
export function antibodiesOf(a, assayById = () => null) {
  if (!a) return [];
  if (Array.isArray(a.components) && a.components.length) {
    // A multiplex or double stain: its own dilution column ("1st: … | 2nd: …") wins where it gives one per component,
    // since a multiplex is often run at other dilutions than each antibody alone.
    const own = parseCatalogDilution(a.dilution);
    return a.components.map((id, i) => { const c = assayById(id); return c ? { label: `${i + 1}`, name: c.name, catalog: c.catalog, manufacturer: c.manufacturer, dilution: c.dilution,
      factorFromPanel: own.find((p) => parseInt(p.label, 10) === i + 1 && /\d(st|nd|rd|th)$/i.test(p.label || '')) || (own.length === a.components.length ? own[i] : null), assayId: c.id, kind: c.kind } : null; }).filter(Boolean);
  }
  const cats = splitList(a.catalog);
  if (cats.length <= 1) return [{ label: '', name: a.name, catalog: a.catalog, manufacturer: a.manufacturer, dilution: a.dilution, assayId: a.id, kind: a.kind }];
  const makers = splitList(a.manufacturer);
  const dils = parseCatalogDilution(a.dilution);
  const names = String(a.name || '').replace(/^(double stain|multiplex|duplex|triplex|\d-plex)\s*:?\s*/i, '').split(/\s*\+\s*/);
  return cats.map((c, i) => ({
    label: `${i + 1}`, name: names.length === cats.length ? names[i] : `Antibody ${i + 1}`, catalog: c,
    manufacturer: makers.length === cats.length ? makers[i] : '', factorFromPanel: dils.length === cats.length ? dils[i] : null, assayId: a.id, kind: a.kind,
  }));
}

// µL of antibody stock per slide at a dilution: 1:X means one part in X, so 150 µL at 1:200 takes 0.75 µL.
// Ready-to-use antibodies take the whole volume; a µg/mL working concentration needs the stock concentration, which
// the catalog does not give, so it cannot be worked out.
export function stockUlPerSlide(dilution, perSlideUl) {
  const d = dilution && typeof dilution === 'object' ? dilution : parseCatalogDilution(dilution)[0];
  if (!d) return null;
  if (d.rtu) return perSlideUl;
  if (d.factor >= 1) return perSlideUl / d.factor;
  return null;
}

export const fmtLocation = (s) => [s?.storage, s?.rack].filter(Boolean).join(', ');

// What a stain uses of each antibody for a number of slides, and what it costs at the price sheet's cost per µL.
// RNAscope probes, TUNEL and β-gal kits are not antibodies and are left out.
// stockFor(antibody) gives the stock entry (or null). Each use: µL per slide, µL in all, cost per µL, cost; or why not.
export const NOT_ANTIBODY = new Set(['RNAscope', 'TUNEL', 'β-gal']);
export const isAntibody = (ab) => !NOT_ANTIBODY.has(ab.kind);
// What each stain uses beyond the slides of the blocks (the lab, December 2026: open question 73): one control slide per
// stain per run, and 10 per cent dead volume on the platform.
export const CONTROL_SLIDES_PER_STAIN = 1;
export const DEAD_VOLUME_PCT = 10;
export function reagentUses(assay, { slides, perSlideUl = 150, assayById = () => null, stockFor = () => null, controlSlides = CONTROL_SLIDES_PER_STAIN, deadPct = DEAD_VOLUME_PCT }) {
  const runSlides = slides > 0 ? slides + controlSlides : 0;
  return antibodiesOf(assay, assayById).filter(isAntibody).map((ab) => {
    const stock = stockFor(ab);
    const per = stockUlPerSlide(ab.factorFromPanel || ab.dilution, perSlideUl);
    const ul = per == null ? null : round(per * runSlides * (1 + deadPct / 100), 2);
    const cost = ul != null && stock?.costPerUl != null ? round(ul * stock.costPerUl, 2) : null;
    const why = !stock ? 'not on the antibody price sheet' : stock.costPerUl == null ? 'no cost per µL on the price sheet' : per == null ? 'the dilution does not give the µL needed' : '';
    return { ...ab, stock, ulPerSlide: per == null ? null : round(per, 4), slides, controlSlides: slides > 0 ? controlSlides : 0, deadPct, ul, costPerUl: stock?.costPerUl ?? null, cost, why, location: fmtLocation(stock) };
  });
}

// A cost per µL as the price sheet works it out, to 4 decimals with at least 2 ($4.15, $4.149, $0.0625), so a line's
// note can be checked by hand.
export function fmtPerUl(v) {
  if (v == null || !Number.isFinite(Number(v))) return '';
  return `$${Number(v).toFixed(4).replace(/0{1,2}$/, '')}`;
}

// The HP009003 line for a set of uses: the dollars, with a note naming each antibody, its µL and its cost per µL.
export function reagentLine(uses, section = 'STAIN') {
  const priced = uses.filter((u) => u.cost > 0);
  if (!priced.length) return null;
  const units = round(priced.reduce((k, u) => k + u.cost, 0), 2);
  const note = `Antibodies at cost: ${priced.map((u) => `${u.name} ${u.ul} µL × ${fmtPerUl(u.costPerUl)}/µL`).join('; ')}`.slice(0, 200);
  return { section, code: REAGENT_CODE, units, note };
}
