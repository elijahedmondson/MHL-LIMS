// MHL LIMS pilot: application core.
//
// All state changes and business rules live here, behind a tiny HTTP-like interface
// (handle(method, path, query, body)). The Node server calls it for /api requests and saves
// the state to a JSON file; the standalone build calls it directly in the browser and saves
// to localStorage. Pricing and billing rules come from tools/rules-reference/rules.mjs, the
// same rules the C# Domain project implements.

import * as R from '../../tools/rules-reference/rules.mjs';
import * as IHC from './ihc.mjs';
import * as PATH from './pathology.mjs';
import * as NEC from './necrules.mjs';
import * as TERM from './terminology.mjs';
import * as PROT from './protocols.mjs';
import * as BW from './bloodwork.mjs';
import * as WSIX from './wsi.mjs';
import { necropsyProtocolPdf } from './protocolpdf.mjs';
import * as ESTX from './estimates.mjs';
import * as MAIL from './estimatemail.mjs';
import * as XEN from './xenium.mjs';
import * as ANIMALS from './animallist.mjs';
import * as OUT from './outside.mjs';
import * as CALX from './calendar.mjs';
import * as STOCK from './antibodystock.mjs';
import * as NASX from './nasimport.mjs';
import * as WC from './workcharges.mjs';
import * as LR from './labreports.mjs';
import { DEFAULT_PER_SLIDE_UL } from './dilution.mjs';
import { describe, sig, fisherExact, dunnett } from './stats.mjs';
import { AREAS, AREA_ORDER, TERMINAL_AREAS, REQUEST_TYPES, DEFAULT_TYPE, OLD_TYPE_CODES, REQUEST_FIXATIVES, TISSUE_DISPOSITIONS, ihcFixativeOf, SPECIES, DICTIONARIES, NECROPSY_EXTRAS, PERFUSION_CODES, PATHOLOGISTS } from './defs.mjs';

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function addDays(iso, days) {
  const t = new Date(iso + 'T12:00:00Z');
  t.setUTCDate(t.getUTCDate() + days);
  return t.toISOString().slice(0, 10);
}

export function emptyState(today) {
  return {
    version: 16,
    createdOn: today,
    settings: { initials: '', pricingFrom: '2026-01-01', instrumentFolders: { chemistry: '', hematology: '' } },
    counters: {},
    nas: [], nasImports: [], requests: [], subjects: [], events: [], studies: [], necropsies: {},
    charges: [], reviews: [], batches: [], audit: [],
    assays: [], ihcRequests: [],
    pathology: {}, pathAssign: {},
    library: { ...TERM.starterLibrary(), lists: structuredClone(DICTIONARIES) }, sendCt: null,
    protocols: PROT.starterProtocols(),
    bloodwork: { runs: [], results: [], cytology: [], ranges: {} },
    wsi: newWsi(today),
    estimates: [],
    xenium: { runs: [] },
    outside: newOutside(),
    calendar: CALX.newCalendar(),
    antibodyStock: null,
  };
}

// Data imported from outside IHC sources: the HPA download files and the Antibody Registry rows that match the catalog.
export const newOutside = () => ({ hpa: { version: '', summary: null, tissue: null, genes: {}, tissueByGene: {} }, registry: { import: null, rows: [] } });

// The AT2 saves to P:\Static and names each file with its own 8-digit image number (17244495.svs), so its file names
// are never read as MHL numbers; the other scanners' names may hold the slide ID until their files show otherwise.
// P:\Static holds years of scans, so the AT2 starts reading from the day the LIMS is set up (change it under Scanners).
const newWsi = (today = '') => ({ scanners: WSIX.SCANNERS.map((s) => ({ ...s, status: 'Available', folder: s.id === 'AT2' ? 'P:\\Static' : '', serials: [], notes: '',
  fileNames: s.id === 'AT2' ? 'number' : 'slide', since: s.id === 'AT2' ? today : '' })), images: [], runs: [] });

// Data saved before version 16 (December 2026):
// * Request types are PHL.exe's: NECRO-FULL becomes NEC-PATH, HISTO TRM-HSTAIN, MOLEC MCRT-STAIN and SCAN IMAGE-WSI
//   (PATH-ONLY and XENIUM keep their codes), on requests, NAS requests and estimates. A request keeps its own work areas.
// * The fixative FRESH is PHL.exe's NONE (fresh or frozen), and one typed with spaces ("10% NBF") gets its code.
// * There is one lab for requests: the pathology lab no longer makes its own, so a PA request becomes the MHL lab's (HP).
//   It keeps its number; billing files already written keep what they said, and its charges go in the HP batch.
// * Numbers already given out keep their year; new request and MHL numbers take the contract year (27 from 31 August 2026).
export function upgradeToV16(state, now = null) {
  if (state.version >= 16) return false;
  const mapType = (t) => (!t ? t : REQUEST_TYPES[t] ? t : OLD_TYPE_CODES[t] || DEFAULT_TYPE);
  const fixCode = (f) => {
    if (!f || REQUEST_FIXATIVES.some(([c]) => c === f)) return f;
    const k = String(f).replace(/\s+/g, '').toUpperCase();
    return k === 'FRESH' ? 'NONE' : REQUEST_FIXATIVES.find(([c]) => c === k)?.[0] || f;   // "10% NBF" typed with a space is 10%NBF
  };
  for (const r of state.requests || []) {
    r.type = mapType(r.type) || DEFAULT_TYPE;
    r.fixative = fixCode(r.fixative);
    if (r.tissueDisp && !TISSUE_DISPOSITIONS.some(([c]) => c === r.tissueDisp)) {
      if (/^RET|^RTN/.test(r.tissueDisp)) r.tissueDisp = 'RTRN'; else if (/^DIS/.test(r.tissueDisp)) r.tissueDisp = 'DISC';
    }
  }
  for (const n of state.nas || []) { n.type = mapType(n.type); n.fixative = fixCode(n.fixative); }   // a type of '' (imported from NAS, kind not known) stays ''
  for (const e of state.estimates || []) { e.type = mapType(e.type); e.fixative = fixCode(e.fixative); }
  const moved = (state.requests || []).filter((r) => r.lab === 'PA');
  for (const r of moved) r.lab = 'HP';
  // A PA request that kept "PA" because an HP request had its six digits (PA270101 beside 270101) now shares that
  // request's Rpt080 trans ID (H70101): say so, as the billing preview will.
  const trans = (r) => R.transId('HP', r.number);
  const clashes = moved.map((r) => [r, (state.requests || []).find((x) => x !== r && x.lab === 'HP' && trans(x) === trans(r))]).filter(([, x]) => x)
    .map(([r, x]) => `${r.number} and ${x.number} (both ${trans(r)})`);
  if (moved.length) {
    const ids = (state.audit || []).map((a) => a.id).filter(Number.isFinite);
    state.audit ||= [];
    state.audit.push({ id: Math.max(0, ...ids, state.counters?.id || 0) + 1, at: now ? now() : '', by: 'UPGRADE', action: 'LAB_MERGED', entity: 'system', entityId: 0,
      detail: `One lab for requests: ${moved.slice(0, 20).map((r) => r.number).join(', ')}${moved.length > 20 ? ` and ${moved.length - 20} more` : ''} moved from the PA lab to MHL (HP).${clashes.length ? ` These now share a billing trans ID, so release them in different periods: ${clashes.join('; ')}.` : ''}` });
    if (state.counters) state.counters.id = Math.max(state.counters.id || 0, state.audit.at(-1).id);
  }
  state.version = 16;
  return true;
}

// Data saved before version 15: NAS budgets can be brought up to date from NAS's open-work spreadsheet. Nothing saved
// changes: a NAS request that has never been in an import has no NAS status or billed amount, and its budget is counted
// exactly as before; the imports start with an empty log.
export function upgradeToV15(state) {
  if (state.version >= 15) return false;
  state.nasImports ||= [];
  state.version = 15;
  return true;
}

// Data saved before version 14: request numbers are six digits for every lab, so the PA lab's lose "PA" too
// (PA260008 becomes 260008), unless the six digits are already taken (then the number is left as it was); the labs
// share one counter from now on, carrying on from the higher of the two. Follow-on requests (260097A on 260097's MHL
// numbers) are new, so nothing else changes: every request and MHL number line saved before is a first one.
export function upgradeToV14(state, now = null) {
  if (state.version >= 14) return false;
  const numbers = new Set((state.requests || []).map((r) => r.number));
  const renamed = []; const kept = []; const movedBases = new Set();
  // Six-digit numbers first, then ones with a letter: PA260098A follows PA260098, so it is renamed only if PA260098 was
  // (or no request has the six digits); otherwise it would look like a follow-on of another lab's 260098.
  const prefixed = (state.requests || []).map((r) => ({ r, m: String(r.number).match(/^(?:HP|PA)((\d{6})([A-Z]?))$/) })).filter((x) => x.m)
    .sort((a, b) => a.m[3].localeCompare(b.m[3]));
  for (const { r, m } of prefixed) {
    const [, to, six, letter] = m;
    const blocked = numbers.has(to) || (letter && numbers.has(six) && !movedBases.has(six));
    if (blocked) { kept.push(r.number); continue; }
    numbers.delete(r.number); numbers.add(to); renamed.push(`${r.number} is now ${to}`); r.number = to;
    if (!letter) movedBases.add(six);
  }
  if (state.counters) {
    const shared = (state.counters.REQ ||= {});
    for (const k of ['REQ-HP', 'REQ-PA']) for (const [yy, n] of Object.entries(state.counters[k] || {})) shared[yy] = Math.max(shared[yy] || 0, n);
  }
  if (renamed.length || kept.length) {
    const ids = (state.audit || []).map((a) => a.id).filter(Number.isFinite);
    state.audit ||= [];
    state.audit.push({ id: Math.max(0, ...ids, state.counters?.id || 0) + 1, at: now ? now() : '', by: 'UPGRADE', action: 'NUMBERS_SHORTENED', entity: 'system', entityId: 0,
      detail: `Request numbers without the lab code: ${renamed.slice(0, 20).join(', ') || 'none'}${renamed.length > 20 ? ` and ${renamed.length - 20} more` : ''}${kept.length ? `; kept as they were because the six digits were taken: ${kept.slice(0, 20).join(', ')}` : ''}` });
    if (state.counters) state.counters.id = Math.max(state.counters.id || 0, state.audit.at(-1).id);
  }
  state.version = 14;
  return true;
}

// Data saved before version 13: necropsy protocols get collections (bloodwork with its tubes, tail snip, cytology,
// biohazard disposal), none ticked. MHL request numbers lose the "HP" in front (HP260097 becomes 260097) and MHL numbers
// the letter after the digits (26000305A becomes 26000305), as the lab writes them; a number is left as it was if the
// shorter one is already taken. Records link to each other by id, so only the numbers shown change; billing extracts
// already written keep the numbers they were written with. Searching for a number in the old form still finds it.
export function upgradeToV13(state, now = null) {
  if (state.version >= 13) return false;
  for (const p of state.protocols?.necropsy || []) p.collections = PROT.collectionsOf(p.collections);
  const renamed = { requests: 0, subjects: 0, kept: [] };
  const reqNumbers = new Set((state.requests || []).map((r) => r.number));
  for (const r of state.requests || []) {
    const m = r.lab === 'HP' && String(r.number).match(/^HP(\d{6,}[A-Z]?)$/);
    if (!m) continue;
    if (reqNumbers.has(m[1])) { renamed.kept.push(r.number); continue; }
    reqNumbers.delete(r.number); reqNumbers.add(m[1]); r.number = m[1]; renamed.requests++;
  }
  const phls = new Set((state.subjects || []).map((x) => x.phl));
  for (const x of state.subjects || []) {
    const m = String(x.phl).match(/^(\d{8})A$/);
    if (!m) continue;
    if (phls.has(m[1])) { renamed.kept.push(x.phl); continue; }
    phls.delete(x.phl); phls.add(m[1]); x.phl = m[1]; renamed.subjects++;
  }
  if (renamed.requests || renamed.subjects) {
    const ids = (state.audit || []).map((a) => a.id).filter(Number.isFinite);
    state.audit ||= [];
    state.audit.push({ id: Math.max(0, ...ids, state.counters?.id || 0) + 1, at: now ? now() : '', by: 'UPGRADE', action: 'NUMBERS_SHORTENED', entity: 'system', entityId: 0,
      detail: `${renamed.requests} request numbers without "HP" and ${renamed.subjects} MHL numbers without the letter${renamed.kept.length ? `; kept as they were because the shorter number was taken: ${renamed.kept.slice(0, 20).join(', ')}` : ''}` });
    if (state.counters) state.counters.id = Math.max(state.counters.id || 0, state.audit.at(-1).id);
  }
  state.version = 13;
  return true;
}

// Data saved before version 12: whole-slide images are imported, not registered and reviewed. The review step (pass,
// or send for rescanning) is gone, so every image on an MHL number is simply MATCHED; scan charges already created by
// a pass stay on the request (the image keeps chargeId), and the review is still in each image's history.
export function upgradeToV12(state, now = null) {
  if (state.version >= 12) return false;
  const subjects = new Set((state.subjects || []).map((s) => s.id));
  for (const x of state.wsi?.images || []) {
    x.removed ??= null;
    x.history ||= [];
    if (x.subjectId != null && !subjects.has(x.subjectId)) x.subjectId = null;
    // An image sent for rescanning was not a usable scan: it is taken out of the lists (and the scan counts), with
    // the reason, and can be restored.
    if (x.status === 'RESCAN') {
      const at = x.qc?.at || (now ? now() : '');
      x.removed = { by: x.qc?.by || 'UPGRADE', at, reason: `Sent for rescanning before version 12${x.qc?.reasons?.length ? ` (${x.qc.reasons.join(', ')})` : ''}`, was: x.subjectId ? 'MATCHED' : 'UNMATCHED' };
      x.status = 'REMOVED';
      x.history.push({ at, by: 'UPGRADE', action: 'Removed from the lists: it had been sent for rescanning, and the review step is gone. Restore it if it should count.' });
    } else if (x.status !== 'REMOVED') x.status = x.subjectId ? 'MATCHED' : 'UNMATCHED';
    delete x.qc;
  }
  state.version = 12;
  return true;
}

// Data saved before version 11: assays can carry a cost per µL and location typed by hand (stockSet), and the
// multiplex fields (components, dyes, probes and antibodies); antibody price sheets are imported into antibodyStock
// (from src/SeedData when the data has none). IHC requests made before this version were priced without antibodies
// at cost, so they keep that (reagentAtCost false); new ones charge antibodies at cost unless staff untick it.
export function upgradeToV11(state) {
  if (state.version >= 11) return false;
  // Kinds are worked out again with the current rules, so a probe added by hand before RNAscope was a kind becomes one.
  state.assays = loadAssays({ assays: state.assays || [] });
  for (const w of state.ihcRequests || []) w.reagentAtCost ??= false;
  if (state.antibodyStock === undefined) state.antibodyStock = null;
  // An estimate can now be linked to more than one NAS request, phase by phase: record the phases each link covers.
  for (const e of state.estimates || []) {
    if (!e.nasId || e.nasLinks) continue;
    const nas = (state.nas || []).find((x) => x.id === e.nasId);
    const names = new Set((nas?.estimatePhases || []).map((p) => p.name));
    // A phase with nothing on the price list never made it into estimatePhases, but the link covered it all the same.
    const phases = (e.phases || []).map((ph, i) => (names.size ? (names.has(ph.name) || !ESTX.scopeOf(e, [i]).length ? i : -1) : i)).filter((i) => i >= 0);
    e.nasLinks = [{ nasId: e.nasId, phases: phases.length ? phases : (e.phases || []).map((_, i) => i) }];
  }
  state.version = 11;
  return true;
}

// Data saved before version 10: IHC requests are no longer sent from a web form; every IHC request is ordered under
// New request. Web-form requests still waiting for review, or declined, leave the list of IHC requests: they are kept,
// read-only, in state.ihcRequestsRemoved (Molecular lists them) and the history names them. Ones already accepted keep
// their request, MHL numbers and estimate, and stay on Molecular as "from the old web form". There is room for the lab
// calendar. A request without a study whose animal list's groups were kept as "Group: X" in each animal's notes gets
// those groups back as its own.
export function upgradeToV10(state, now = null) {
  if (state.version >= 10 && state.calendar) return false;
  const gone = (state.ihcRequests || []).filter((w) => w.status !== 'Accepted' && !w.requestId);
  if (gone.length) {
    state.ihcRequests = state.ihcRequests.filter((w) => !gone.includes(w));
    state.ihcRequestsRemoved = [...(state.ihcRequestsRemoved || []), ...gone];
    state.counters ||= {};
    state.counters.id = (state.counters.id || 1000) + 1;
    const who = (w) => [w.requester?.last, w.requester?.first].filter(Boolean).join(', ');
    (state.audit ||= []).push({ id: state.counters.id, at: (now && now()) || `${state.createdOn || '2026-01-01'}T00:00:00`, by: 'UPGRADE', action: 'IHC_WEB_REMOVED', entity: 'ihc', entityId: 0,
      detail: `IHC requests from the web form are no longer used; removed ${gone.map((w) => `${w.number} (${String(w.status).toLowerCase()}${who(w) ? `, ${who(w)}` : ''})`).join(', ')}` });
  }
  for (const w of state.ihcRequests || []) w.source ||= 'WEB';
  for (const r of state.requests || []) {
    if (r.studyId || r.groups?.length) continue;
    const subjects = (state.subjects || []).filter((s) => s.requestId === r.id);
    const found = new Map();   // code (upper case) -> { code, sexes }
    for (const s of subjects) {
      const m = !s.groupCode && typeof s.notes === 'string' ? s.notes.match(/(?:^|\. )Group: (.{1,20}?)(?=\. |$)/) : null;
      if (!m) continue;
      const code = m[1].trim();
      const k = code.toUpperCase();
      if (!found.has(k)) found.set(k, { code, sexes: new Set() });
      found.get(k).sexes.add(s.sex || '');
      s.groupCode = found.get(k).code;
      s.notes = s.notes.replace(m[0], '').replace(/^\. /, '').trim();
    }
    if (found.size) {
      r.groups = [...found.values()].map(({ code, sexes }) => ({ code, name: '', sex: sexes.size === 1 && ['F', 'M'].includes([...sexes][0]) ? [...sexes][0] : '', genotype: '', treatment: '' }));
    }
  }
  state.calendar ||= CALX.newCalendar();
  state.version = 10;
  return true;
}

// Data saved before version 9: assays gain their links to outside sources (the target's gene symbol, UniProt accession
// and RRID, all empty, and no saved pages), and there is room for imported HPA and Antibody Registry data.
export function upgradeToV9(state) {
  if (state.version >= 9 && state.outside) return false;
  for (const a of state.assays || []) { a.target ??= ''; a.uniprot ??= ''; a.rrid ??= ''; a.refs ??= []; }
  state.outside ||= newOutside();
  state.version = 9;
  return true;
}

// Data saved before version 8: assays gain the fields the IHC team asked for (clone, host, clonality, platform and
// chromogen set by hand, public or not, preferred, whether it works), and their kind, platform and chromogen are worked
// out again with the current rules (fluorophores such as "anti-HRP 594", fluorescent TUNEL, BOND reagents used by hand
// with an overnight incubation). Nothing anyone typed is changed.
export function upgradeToV8(state) {
  if (state.version >= 8) return false;
  state.assays = loadAssays({ assays: state.assays || [] });
  state.version = 8;
  return true;
}

// Data saved before version 7: a NAS request may now fund several requests (it stays open until closed), Xenium runs
// are tracked, and studies keep the summary text of their study reports.
export function upgradeToV7(state) {
  if (state.version >= 7 && state.xenium) return false;
  state.xenium ||= { runs: [] };
  for (const n of state.nas) {
    if (n.closed != null) continue;
    // Saved before a NAS request could fund several requests: one whose requests are all complete has served its purpose.
    const reqs = state.requests.filter((r) => r.nasId === n.id);
    n.closed = reqs.length > 0 && reqs.every((r) => r.status === 'Complete');
    if (n.closed) { n.closedBy = 'UPGRADE'; n.closedOn = reqs.map((r) => r.completed).filter(Boolean).sort().at(-1) || null; }
  }
  for (const w of state.ihcRequests || []) {
    const r = w.status === 'Accepted' ? state.requests.find((x) => x.id === w.requestId) : null;
    if (r?.status === 'Complete' && !w.workStatus) Object.assign(w, { workStatus: 'Done', doneOn: r.completed || null });
  }
  for (const st of state.studies) st.reportNotes ||= { necropsy: '', pathology: '' };
  state.version = 7;
  return true;
}

// Data saved before version 6: add cost estimates for possible new projects.
export function upgradeToV6(state) {
  if (Array.isArray(state.estimates) && state.version >= 6) return false;
  if (!Array.isArray(state.estimates)) state.estimates = [];
  state.version = 6;
  return true;
}

// Data saved before version 5: add whole-slide imaging.
export function upgradeToV5(state) {
  if (state.wsi && state.version >= 5) return false;
  state.wsi ||= newWsi();
  state.version = 5;
  return true;
}

// Run on every load (not a version upgrade): fills in what the lab's December 2026 answers added, for data saved before
// them. Returns true if anything changed.
export function fillInAnswers(state) {
  let changed = false;
  // Cytology signed before cytology review was charged counts as charged, so it is not charged later.
  for (const c of state.bloodwork?.cytology || []) if (c.countedSlides == null && (c.status === 'SIGNED' || c.versions?.length)) { c.countedSlides = c.slides || 1; changed = true; }
  // Multiplexes built and ordered before ordering needed the IHC lead's approval count as approved, and as first ordered
  // on their earliest order, so they are neither blocked nor charged the optimization again.
  for (const a of state.assays || []) {
    if (!a.multiplexFormat || a.approvedForOrder) continue;
    const orders = (state.ihcRequests || []).filter((w) => (w.stains || []).some((st) => st.assayId === a.id)).sort((x, y) => x.id - y.id);
    if (!orders.length) continue;
    a.approvedForOrder = { by: 'UPGRADE', at: orders[0].submittedAt || '', note: 'ordered before new multiplexes needed approval' };
    a.firstOrder ||= { ihc: orders[0].number, at: orders[0].submittedAt || '' };
    changed = true;
  }
  // NAS requests already missing from the export before the date was kept: missing since they were last seen.
  for (const n of state.nas || []) if (n.inOpenWork === false && !n.missingSince && n.syncedOn) { n.missingSince = n.syncedOn; changed = true; }
  return changed;
}

// Data saved before version 4: add the terminology library, Zaphod-style protocols (studies and necropsies keep the
// protocol they had, now split into a necropsy protocol and a trim protocol with the same number) and bloodwork.
export function upgradeToV4(state) {
  if (state.library && state.protocols && state.bloodwork) return false;
  state.library ||= { ...TERM.starterLibrary(), lists: structuredClone(DICTIONARIES) };
  state.sendCt ??= null;
  state.protocols ||= PROT.starterProtocols();
  state.bloodwork ||= { runs: [], results: [], cytology: [], ranges: {} };
  state.settings.instrumentFolders ||= { chemistry: '', hematology: '' };
  for (const st of state.studies) {
    if (st.necropsyProtocolId == null) st.necropsyProtocolId = st.protocolId ?? 1;
    if (st.trimProtocolId == null) st.trimProtocolId = st.protocolId ?? 1;
  }
  for (const n of Object.values(state.necropsies)) {
    if (n.necropsyProtocolId == null) n.necropsyProtocolId = n.protocolId ?? 1;
    if (n.trimProtocolId == null) n.trimProtocolId = n.protocolId ?? 1;
  }
  state.version = 4;
  return true;
}

// The converted catalog leaves empty fields out; fill them in so every assay has the same shape. Kind, platform and
// chromogen are worked out again with the current rules (a double stain keeps what the converter built from its two
// protocols), so the catalog file never needs regenerating when a detection rule improves.
export function loadAssays(ihcCatalog) {
  return (ihcCatalog?.assays || []).map((a) => {
    const x = {
      name: '', dilution: '', retrieval: '', digestion: '', kit: '', fixative: '', species: '', control: '', manufacturer: '', catalog: '',
      kind: 'IHC', plex: 1, chromogen: 'DAB', platform: 'Manual', speciesTags: [], fixTags: [], status: 'Active', list: null, sourceLine: null,
      flags: [], repairs: {}, doubleStain: null, components: null, partOf: [], duplicateOf: null, notes: '', updatedAt: null,
      clone: '', host: '', clonality: '', platformSet: '', chromogenSet: '', visibility: 'Public', preferred: false, result: '',
      target: '', uniprot: '', rrid: '', refs: [], stockSet: null, fluors: null, mix: null, diluent: '', ...a,
    };
    if (!x.components) {
      const d = IHC.applyDetection(IHC.classify(x), x);
      Object.assign(x, { kind: d.kind, plex: d.plex, chromogen: d.chromogen, platform: d.platform });
    } else {
      x.platformBuilt ??= x.platform;
      x.platform = IHC.PLATFORMS.includes(x.platformSet) ? x.platformSet : x.platformBuilt;
      x.chromogenSet = '';
    }
    return x;
  });
}

const fail = (message) => { throw new R.DomainError(message); };
// A real calendar date (2026-11-31 is refused, not rolled over to 1 December).
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + 'T00:00:00Z')) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;
const text = (v, max = 500) => (v == null ? '' : String(v).trim().slice(0, max));
const num = (v) => (v === '' || v == null ? null : Number(v));
const round2 = (x) => Math.round(x * 100) / 100;

// The serial port settings the bloodwork listener opens a port with. Web Serial offers no XON/XOFF flow control, so a
// PuTTY session set to XON/XOFF is matched with "none" (the analyzer rarely pauses a printout that way).
export const SERIAL_DEFAULTS = { baudRate: 9600, dataBits: 8, parity: 'none', stopBits: 1, flowControl: 'none', signals: true, gapSeconds: 10, instrument: '' };
export const SERIAL_SPEEDS = [1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200];
export function readSerialSettings(b = {}) {
  const pick = (v, list, d) => (list.includes(v) ? v : d);
  const gap = Math.round(Number(b.gapSeconds));
  return {
    baudRate: pick(Number(b.baudRate), SERIAL_SPEEDS, SERIAL_DEFAULTS.baudRate), dataBits: pick(Number(b.dataBits), [7, 8], 8), parity: pick(b.parity, ['none', 'even', 'odd'], 'none'),
    stopBits: pick(Number(b.stopBits), [1, 2], 1), flowControl: pick(b.flowControl, ['none', 'hardware'], 'none'), signals: b.signals !== false,
    gapSeconds: Number.isFinite(gap) ? Math.max(3, Math.min(60, gap)) : SERIAL_DEFAULTS.gapSeconds,
    instrument: pick(b.instrument, ['VS2', 'PICCOLO'], ''),   // the analyzer on this port, for printouts that do not say
  };
}

export function createCore({ state, priceList, ihcCatalog = null, clock, save = () => {}, reseed = null }) {
  const catalog = () => R.loadCatalog(priceList, { effectiveFrom: state.settings.pricingFrom });
  const codeInfo = (code) => priceList.items.find((i) => i.code === code);
  const by = () => state.settings.initials || 'ME';
  const nextId = () => { state.counters.id = (state.counters.id || 1000) + 1; return state.counters.id; };
  const commit = () => save(state);

  // Data saved before the IHC module existed: add the assay catalog and an empty request list.
  if (!Array.isArray(state.assays)) {
    state.assays = loadAssays(ihcCatalog);
    state.ihcRequests = [];
    state.version = 2;
    commit();
  }
  // Data saved before the pathology module existed.
  if (!state.pathology || typeof state.pathology !== 'object') {
    state.pathology = {};
    state.pathAssign = {};
    state.version = 3;
    commit();
  }
  if (upgradeToV4(state)) commit();
  if (upgradeToV5(state)) commit();
  if (upgradeToV6(state)) commit();
  if (upgradeToV7(state)) commit();
  if (upgradeToV8(state)) commit();
  if (upgradeToV9(state)) commit();
  if (upgradeToV10(state, () => clock.now())) commit();
  if (upgradeToV11(state)) commit();
  if (upgradeToV12(state, () => clock.now())) commit();
  if (upgradeToV13(state, () => clock.now())) commit();
  if (upgradeToV14(state, () => clock.now())) commit();
  if (upgradeToV15(state)) commit();
  if (upgradeToV16(state, () => clock.now())) commit();
  if (fillInAnswers(state)) commit();

  function audit(action, entity, entityId, detail = '', who = null) {
    state.audit.push({ id: nextId(), at: clock.now(), by: who || by(), action, entity, entityId, detail });
    if (state.audit.length > 3000) state.audit.splice(0, state.audit.length - 3000);
  }

  function allocate(name, period, count) {
    const c = (state.counters[name] ||= {});
    const first = c[period] || 1;
    c[period] = first + count;
    return first;
  }

  // ---------- lookups ----------
  const getRequest = (id) => state.requests.find((r) => r.id === Number(id)) || (() => { throw new HttpError(404, 'Request not found.'); })();
  const getSubject = (id) => state.subjects.find((s) => s.id === Number(id)) || (() => { throw new HttpError(404, 'MHL number not found.'); })();
  const getStudy = (id) => state.studies.find((s) => s.id === Number(id)) || (() => { throw new HttpError(404, 'Study not found.'); })();
  const getCharge = (id) => state.charges.find((c) => c.id === Number(id)) || (() => { throw new HttpError(404, 'Charge not found.'); })();
  const nasOf = (r) => state.nas.find((n) => n.id === r.nasId) || null;
  const studyOf = (r) => (r.studyId ? state.studies.find((s) => s.id === r.studyId) : null);
  // A study's requests use the study's groups; a request without a study (slides submitted for pathology, say) keeps its
  // own, and a follow-on uses its first request's.
  const groupsOfRequest = (r) => studyOf(r)?.groups ?? ((r.followOf ? state.requests.find((x) => x.id === r.followOf) || r : r).groups || []);
  const subjectsOf = (r) => state.subjects.filter((s) => s.requestId === r.id).sort((a, b) => a.phl.localeCompare(b.phl));
  // A study's animals: one line per MHL number, its first (a follow-on's line for the same animal shares its records).
  const studyAnimals = (s) => state.subjects.filter((x) => x.studyId === s.id && !x.originId);
  // Of an animal's lines (its first request and its follow-ons), the one being worked: on the newest open request.
  function workRowOf(s) {
    const origin = s.originId ? state.subjects.find((x) => x.id === s.originId) || s : s;
    const rows = [origin, ...state.subjects.filter((x) => x.originId === origin.id)];
    const open = rows.filter((x) => state.requests.find((r) => r.id === x.requestId)?.status === 'Open');
    return (open.length ? open : [origin]).sort((a, b) => b.requestId - a.requestId)[0];
  }
  const chargesOf = (r) => state.charges.filter((c) => c.requestId === r.id);
  // A NAS request can fund several LIMS requests (say a pilot and then the main study); they share its authorization.
  const requestsOfNas = (nas) => state.requests.filter((r) => r.nasId === nas.id).sort((a, b) => a.id - b.id);
  // What each request has taken of the authorization is its estimate, or what has been charged to it if that is more;
  // once NAS's billed amount has been imported, what NAS has billed counts too (see NASX.nasBudget). overrides: the
  // authorized and billed amounts an import would set, to show what is left after it.
  function nasUsage(nas, { except = null, overrides = null } = {}) {
    const reqs = requestsOfNas(nas).filter((r) => r.id !== except);
    const ids = new Set(reqs.map((r) => r.id));
    const live = state.charges.filter((c) => ids.has(c.requestId) && c.status !== 'VOID');
    const chargedOn = (r) => R.sumMoney(live.filter((c) => c.requestId === r.id).map((c) => c.amount));
    const releasedOn = (r) => R.sumMoney(live.filter((c) => c.requestId === r.id && c.status === 'RELEASED').map((c) => c.amount));
    const authorized = overrides ? overrides.authorized : nas.authorized;
    const billed = overrides ? overrides.billed : nas.billed ?? null;
    const b = NASX.nasBudget(authorized, billed, reqs.map((r) => ({ estimate: r.estimateTotal, charged: chargedOn(r), released: releasedOn(r) })));
    return {
      requests: reqs.map((r) => ({ id: r.id, number: r.number, status: r.status, type: r.type, estimateTotal: r.estimateTotal, charged: chargedOn(r), estimatePhase: r.estimatePhase || '' })),
      estimated: b.estimated, charged: b.charged, released: b.released, billed: b.billed, billedOn: overrides ? clock.today() : nas.billedOn || null, outside: b.outside, spent: b.spent,
      // Over by the authorization the import would set (taken from NAS's whole-dollar estimate) when checking an import.
      committed: b.committed, remaining: b.remaining, over: NASX.isOver(b.remaining, overrides ? { ...nas, authorized, syncedOn: nas.syncedOn || 'import' } : nas),
    };
  }
  const nasView = (n) => ({ ...n, usage: nasUsage(n) });
  const mustBeOpenNas = (nas) => { if (nas.closed) fail(`NAS# ${nas.number} is closed. Reopen it under New request to start another request from it.`); };
  // Protocols: a study names a necropsy protocol and a trim protocol; an animal's organ list combines them for its sex.
  const necProtocol = (id) => state.protocols.necropsy.find((p) => p.id === Number(id)) || null;
  const trimProtocol = (id) => state.protocols.trim.find((p) => p.id === Number(id)) || null;
  const firstUsable = (list) => list.find((p) => p.approved && !p.obsolete) || list[0] || null;
  const organSex = (name) => state.library.organs.find((o) => o.name.toLowerCase() === String(name || '').toLowerCase())?.sex || 'N';
  const resolveFor = (necId, trimId, sex = '') => PROT.resolveProtocol(necProtocol(necId) || firstUsable(state.protocols.necropsy), trimId === null ? null : (trimProtocol(trimId) || null), sex, organSex);
  const studyProtocol = (study, sex = '') => (study ? resolveFor(study.necropsyProtocolId, study.trimProtocolId ?? null, sex) : resolveFor(null, firstUsable(state.protocols.trim)?.id ?? null, sex));
  const necropsyProtocolOf = (n, subject) => resolveFor(n.necropsyProtocolId ?? n.protocolId, 'trimProtocolId' in n ? n.trimProtocolId : n.protocolId, subject?.sex || '');
  const lists = () => state.library.lists || DICTIONARIES;
  const piName = (p) => (p ? (p.first ? `${p.last}, ${p.first}` : p.last) : '');
  const getAssay = (id) => state.assays.find((a) => a.id === Number(id)) || (() => { throw new HttpError(404, 'Assay not found.'); })();
  const assayById = (id) => state.assays.find((a) => a.id === Number(id)) || null;
  // A stain keeps the protocol as it was when it was requested, so later catalog edits do not change the bench worksheet.
  const assaySnapshot = (a) => ({ id: a.id, ...Object.fromEntries(IHC.ASSAY_FIELDS.map(([k]) => [k, a[k]])), kind: a.kind, plex: a.plex, chromogen: a.chromogen,
    platform: a.platform, clone: a.clone || '', host: a.host || '', clonality: a.clonality || '', diluent: a.diluent || '', speciesTags: a.speciesTags, fixTags: a.fixTags, status: a.status,
    components: a.components || null, mix: a.mix || null, fluors: a.fluors || null,
    ...(a.multiplexFormat ? { multiplexFormat: a.multiplexFormat, result: a.result || '', approvedForOrder: a.approvedForOrder || null, firstOrder: a.firstOrder || null } : {}) });
  const getWeb = (id) => state.ihcRequests.find((w) => w.id === Number(id)) || (() => { throw new HttpError(404, 'IHC request not found.'); })();

  // ---------- tracking ----------
  // opts.via: what made the move when it was not a person moving the MHL number on ('signout', 'amend', 'image'); the
  // Reports tab does not count those moves, or the charges they make, as the person's work in the areas. opts.through:
  // count the skipped areas as done even when the move goes straight to Complete (a sign-out: the slides read were cut
  // and stained). opts.areaLeftOnly: charge only the area the MHL number leaves, not those it skipped (a slide image
  // import, which may have matched the wrong MHL number or the wrong line of an animal on a follow-on).
  function move(subject, to, note = '', opts = {}) {
    if (!AREA_ORDER.includes(to)) fail(`Unknown work area ${to}.`);
    if (subject.area === to) return false;
    const from = subject.area;
    // Who did the work (open question 113): the person named on the move, else whoever recorded it.
    const doneBy = opts.doneBy && opts.doneBy !== by() ? opts.doneBy : '';
    state.events.push({ id: nextId(), subjectId: subject.id, requestId: subject.requestId, from, to, date: clock.today(), at: clock.now(), by: doneBy || by(), note,
      ...(doneBy ? { recordedBy: by() } : {}), ...(opts.via ? { via: opts.via } : {}), ...(opts.recut ? { recut: true } : {}) });
    subject.area = to;
    subject.since = clock.today();
    chargeWork(subject, from, to, opts);
    return true;
  }

  // ---------- charges for histology work ----------
  // Moving an MHL number on from Trim, Embed, Microtomy or Stain charges that work to its request, whatever moved it
  // (the request page, a slide image imported for it, and so on). The rules are in core/workcharges.mjs. workLog keeps
  // what the moves of the current call charged or skipped, for its answer and one audit line per request.
  let workLog = [];
  const RECUT_CODE = 'HP004002';   // an additional section from a block
  // The request's lines whose IHC block was left out on the worksheet (matched as the worksheet matches them).
  function ihcLeftOutIds(request) {
    const w = request.webRequestId ? state.ihcRequests.find((x) => x.id === request.webRequestId) : null;
    if (!w || !w.samples?.some((x) => x.leftOut)) return new Set();
    const subjects = subjectsOf(request);
    return new Set(w.samples.map((x, i) => (x.leftOut ? (subjects.find((s) => s.sampleIndex === i) || subjects[i])?.id : null)).filter((id) => id != null));
  }
  const areaLabel = (code) => AREAS.find((a) => a.code === code)?.name || code;
  function chargeWork(subject, from, to, opts = {}) {
    const request = state.requests.find((r) => r.id === subject.requestId);
    if (!request || request.status !== 'Open' || request.chargeType !== 'C') return;
    const all = WC.sectionsFinished(from, to, request.areas, AREA_ORDER, 'QC-PA', { through: !!opts.through });
    const finished = opts.areaLeftOnly ? all.filter((x) => !x.skipped) : all;
    if (!finished.length && !all.length) return;
    // MHL numbers the IHC team left out on the worksheet (open question 34) get no slides, so they are not charged, and the
    // estimate (already lowered for them) is shared over the MHL numbers stained.
    const leftOut = ihcLeftOutIds(request);
    if (leftOut.has(subject.id)) return;
    const subjects = subjectsOf(request).filter((s) => !leftOut.has(s.id));
    const index = subjects.findIndex((s) => s.id === subject.id);
    const log = (x) => workLog.push({ requestId: request.id, subjectId: subject.id, phl: subject.phl, ...x });
    if (finished.length < all.length) log({ imageSkipped: all.filter((x) => x.skipped).map((x) => sectionLabel(x.section)), toName: areaLabel(to), fromName: areaLabel(from) });
    for (const { section, area, skipped } of finished) {
      // An investigator's recut waiting to be charged: the extra slides as additional sections (HP004002), once.
      if (section === 'MICROTOMY') {
        for (const rc of (subject.recuts || []).filter((x) => !x.chargeId)) {
          try {
            const c = newCharge(request, { section, code: RECUT_CODE, date: clock.today(), units: rc.slides, subjectId: subject.id,
              note: `Investigator's recut: ${rc.slides} extra slide${rc.slides === 1 ? '' : 's'}` }, 'EVENT', { workSection: section, workArea: area, recut: true, ...(opts.via ? { workVia: opts.via } : {}), ...(opts.doneBy ? { doneBy: opts.doneBy } : {}) });
            rc.chargeId = c.id;
            log({ section, area, code: c.code, units: c.units, amount: c.amount, chargeId: c.id });
          } catch (e) { log({ section, area, code: RECUT_CODE, problem: e.message }); }
        }
      }
      const mine = state.charges.filter((c) => c.requestId === request.id && c.subjectId === subject.id && c.workSection === section && c.sourceType !== 'ADJUSTMENT' && !c.recut);
      // Charged already, the first time it passed (a recut does not charge again).
      if (mine.some((c) => c.status !== 'VOID')) continue;
      // Its charge was voided: charged again only if it has come back to the section's areas since (moved on by mistake,
      // the charge voided, moved back, now moved on for real). Events and charges share one id counter, so a later id
      // is a later step. Otherwise the void stands: someone decided not to charge it.
      if (mine.length) {
        const last = Math.max(...mine.map((c) => c.id));
        const upTo = Math.max(...WC.areasOfSection(section).map((a) => AREA_ORDER.indexOf(a)));
        // A recut sent back is not a return for the voided work (its extra slides are charged on their own).
        if (!state.events.some((e) => e.subjectId === subject.id && e.id > last && AREA_ORDER.indexOf(e.to) <= upTo && !e.recut)) continue;
      }
      const live = state.charges.filter((c) => c.requestId === request.id && c.status !== 'VOID');
      const lines = WC.workLines({ section, estimateLines: request.estimateLines, plan: REQUEST_TYPES[request.type]?.plan || [], count: subjects.length, index, items: priceList.items,
        // The blocks the animal's necropsy made, for the request that made them (the first request, if it trims and
        // embeds); a follow-on working on those blocks is charged its estimate's share.
        blocks: request.areas.includes('EMBED') && !request.followOf && !subject.originId ? WC.blocksMade(state.necropsies[mat(subject)]) : null });
      if (!lines.length) { log({ section, area, nothing: request.estimateLines.some((l) => l.section === section) ? 'byHandOnly' : 'none' }); continue; }
      for (const line of lines) {
        if (!(line.units > 0)) continue;   // its share is nothing (3 blocks over 5 MHL numbers)
        // Entered by hand already, for this MHL number or for the whole request (as PHL.exe staff charge).
        const byHand = live.find((c) => !c.workSection && c.section === section && c.code === line.code && (c.subjectId == null || c.subjectId === subject.id));
        if (byHand) { log({ section, area, code: line.code, byHand: byHand.subjectId == null ? 'request' : 'subject' }); continue; }
        try {
          const note = WC.workNote({ areaName: areaLabel(area), toName: areaLabel(to), skipped, line, count: subjects.length });
          const c = newCharge(request, { section, code: line.code, date: clock.today(), units: line.units, note, subjectId: subject.id }, 'EVENT',
            { workSection: section, workArea: area, ...(opts.via ? { workVia: opts.via } : {}), ...(opts.doneBy ? { doneBy: opts.doneBy } : {}) });
          log({ section, area, code: c.code, units: c.units, amount: c.amount, chargeId: c.id });
        } catch (e) {
          log({ section, area, code: line.code, problem: e.message });
        }
      }
    }
  }
  // What workLog says, for a call's answer: the charges made, by code, and anything skipped.
  function workSummary(entries = workLog) {
    const made = entries.filter((x) => x.chargeId);
    const byCode = new Map();
    for (const x of made) { const k = byCode.get(x.code) || { code: x.code, units: 0, amount: 0, mhl: 0 }; k.units = round2(k.units + x.units); k.amount = round2(k.amount + x.amount); k.mhl++; byCode.set(x.code, k); }
    const skipped = []; const seen = new Set();
    const once = (k, msg) => { if (!seen.has(k)) { seen.add(k); skipped.push(msg); } };
    for (const x of entries) {
      if (x.byHand === 'request') once(`r${x.requestId}${x.code}`, `${x.code} was not charged automatically: the request already has ${x.code} charged by hand for all its MHL numbers.`);
      else if (x.byHand === 'subject') once(`s${x.subjectId}${x.code}`, `${x.code} was not charged to ${x.phl}: it already has one entered by hand.`);
      else if (x.nothing === 'byHandOnly') once(`n${x.requestId}${x.section}`, `Nothing was charged automatically for ${sectionLabel(x.section)}: the estimate's lines for it are labor, reagents or custom stains, which are entered by hand.`);
      else if (x.nothing) once(`n${x.requestId}${x.section}`, `Nothing was charged for ${sectionLabel(x.section)}: the estimate has no line for it and the request type no usual work for it.`);
      else if (x.problem) once(`p${x.requestId}${x.code}`, `${x.code} could not be charged: ${x.problem}`);
      else if (x.imageSkipped) once(`i${x.subjectId}`, `${x.phl} was moved on to ${x.toName} from ${x.fromName} by a slide image, so the areas it skipped (${x.imageSkipped.join(', ')}) were not charged: charge them on the request if the work was done.`);
    }
    return { charges: made.length, amount: R.sumMoney(made.map((x) => x.amount)), byCode: [...byCode.values()], skipped };
  }
  const sectionLabel = (code) => priceList.sections.find((s) => s.code === code)?.name || code;
  // One audit line per request for the work charges a call made.
  function auditWork() {
    for (const rid of new Set(workLog.map((x) => x.requestId))) {
      const s = workSummary(workLog.filter((x) => x.requestId === rid));
      if (!s.charges && !s.skipped.length) continue;
      const made = s.byCode.map((c) => `${c.code} x ${c.units} for ${c.mhl} MHL number${c.mhl === 1 ? '' : 's'}`).join(', ');
      audit('WORK_CHARGED', 'request', rid, `${made ? `Work charged as samples moved on: ${made} (${s.amount.toFixed(2)})` : 'Samples moved on'}${s.skipped.length ? `. ${s.skipped.join(' ')}` : ''}`);
    }
  }

  function nextAreaAfter(request, area) {
    const i = AREA_ORDER.indexOf(area);
    const later = AREA_ORDER.slice(i + 1).filter((a) => a !== 'BLOOD' && (request.areas.includes(a) || a === 'QC-PA'));
    return later[0] || 'QC-PA';
  }

  // ---------- charges ----------
  function newCharge(request, { section, code, date, units, note, subjectId }, source = 'MANUAL', extra = {}) {
    if (request.status === 'Cancelled') fail('This request is cancelled; charges cannot be added.');
    if (subjectId != null && !state.subjects.some((s) => s.id === Number(subjectId) && s.requestId === request.id))
      fail('That MHL number is not on this request.');
    const line = R.createCharge(catalog(), { requestId: request.id, chargeType: request.chargeType },
      { section: text(section, 20), code: text(code, 10).toUpperCase(), date: date || clock.today(), units: Number(units), description: text(note) || null, subjectId: subjectId == null ? null : Number(subjectId) });
    if (!isDate(line.date)) fail('The charge date is not a valid date.');
    const charge = {
      id: nextId(), requestId: request.id, subjectId: line.subjectId, section: line.section, code: line.code,
      codeDescription: codeInfo(line.code)?.description || '', note: line.description || '', date: line.date,
      units: line.units, unitPrice: line.unitPrice, amount: line.amount, status: 'PENDING', sourceType: source,
      adjustsId: null, batchId: null, enteredBy: by(), enteredAt: clock.now(), approvedBy: null, approvedAt: null, ...extra,
    };
    state.charges.push(charge);
    return charge;
  }

  function chargeView(c) {
    const subject = c.subjectId ? state.subjects.find((s) => s.id === c.subjectId) : null;
    return { ...c, phl: subject?.phl || null, batch: c.batchId ? state.batches.find((b) => b.id === c.batchId)?.fileName : null };
  }

  // The request's own charges, and the NAS request's: its authorization is shared by every request it funds, so what is
  // left is the authorization less the charges of all of them.
  function financials(r) {
    const live = chargesOf(r).filter((c) => c.status !== 'VOID');
    const nas = nasOf(r);
    const charged = R.sumMoney(live.map((c) => c.amount));
    const released = R.sumMoney(live.filter((c) => c.status === 'RELEASED').map((c) => c.amount));
    const authorized = nas?.authorized ?? null;
    const u = nas ? nasUsage(nas) : null;
    const nasCharged = u ? u.charged : charged;
    // Spent on the NAS request: what its requests have been charged, or, once NAS's billed amount is imported, that
    // (or what the LIMS has released, if more) and what the LIMS has not released yet.
    const nasSpent = u ? u.spent : charged;
    const remaining = authorized == null ? null : round2(authorized - nasSpent);
    return { authorized, estimate: r.estimateTotal, charged, released, remaining, overAuthorized: remaining != null && NASX.isOver(remaining, nas),
      nasCharged, nasSpent, billedInNas: u ? u.billed : null, billedOn: u ? u.billedOn : null, nasStatus: nas?.nasStatus || null, pendingEstimate: nas?.pendingEstimate ?? null,
      nasEstimated: u ? u.estimated : r.estimateTotal, nasRequests: u ? u.requests.length : 1,
      otherRequests: u ? u.requests.filter((x) => x.id !== r.id).map((x) => ({ id: x.id, number: x.number })) : [] };
  }

  // For lists: charged so far (every charge that is not void, released or not) against the estimate sent to NAS,
  // with the NAS authorization for context.
  function billingSummary(r) {
    const f = financials(r);
    const nas = nasOf(r);
    const level = f.overAuthorized ? 'OVER_AUTHORIZED' : f.estimate && f.charged > f.estimate ? 'OVER_ESTIMATE' : 'OK';
    return { charged: f.charged, released: f.released, estimate: f.estimate, authorized: f.authorized, nasNumber: nas?.number || null, nasRequests: f.nasRequests, nasCharged: f.nasCharged,
      nasSpent: f.nasSpent, billedInNas: f.billedInNas,
      pctOfEstimate: f.estimate ? Math.round((f.charged / f.estimate) * 1000) / 10 : null, state: level };
  }

  // ---------- handlers ----------
  function meta() {
    const unpriced = priceList.items.filter((i) => i.price == null).map((i) => i.code);
    return {
      today: clock.today(), settings: state.settings, roles: ROLES, areas: AREAS, terminalAreas: TERMINAL_AREAS, requestTypes: REQUEST_TYPES, defaultType: DEFAULT_TYPE,
      requestFixatives: REQUEST_FIXATIVES, tissueDispositions: TISSUE_DISPOSITIONS, contractYear: R.contractYear(clock.today()),
      species: SPECIES, dictionaries: lists(), extras: NECROPSY_EXTRAS, perfusionCodes: PERFUSION_CODES,
      protocols: {
        necropsy: state.protocols.necropsy.map((p) => ({ id: p.id, name: p.name, approved: p.approved, obsolete: p.obsolete })),
        trim: state.protocols.trim.map((p) => ({ id: p.id, name: p.name, approved: p.approved, obsolete: p.obsolete })),
        fixatives: lists().fixatives || PROT.FIXATIVES, freezes: lists().freezes || PROT.FREEZES,
      },
      sections: priceList.sections, priceList: { name: priceList.name, codes: priceList.items.length, unpriced, pricingFrom: state.settings.pricingFrom },
      staff: staffInitials(),
      xenium: { steps: XEN.STEPS, assays: XEN.ASSAYS, panels: XEN.PANELS, qc: XEN.QC_FIELDS, slidesPerRun: XEN.SLIDES_PER_RUN },
      ihc: {
        species: IHC.REQUEST_SPECIES.map(([k, label]) => [k, label]), fixatives: IHC.REQUEST_FIXATIVES.map(([label]) => label), sampleTypes: IHC.SAMPLE_TYPES,
        pathologists: PATHOLOGISTS, flagText: IHC.FLAG_TEXT, speciesTags: IHC.SPECIES_TAGS, fixTags: IHC.FIXATIVE_TAGS, fields: IHC.ASSAY_FIELDS,
        catalog: { name: ihcCatalog?.name || 'IHC assay catalog', source: ihcCatalog?.source || '', convertedOn: ihcCatalog?.convertedOn || '', entries: state.assays.length,
          active: state.assays.filter((a) => a.status === 'Active').length, flagged: state.assays.filter((a) => a.status !== 'Retired' && a.flags.some((f) => f !== 'duplicate')).length },
        unassigned: state.ihcRequests.filter((w) => w.status === 'Accepted' && !w.assignedTo && w.workStatus !== 'Done').length,
        xeniumQueue: state.subjects.filter((s) => s.area === 'SPATL' && !onActiveRun(s.id)).length,
        xeniumActive: state.xenium.runs.filter((x) => XEN.isActive(x)).length,
        multiplexFormats: IHC.MULTIPLEX_FORMATS, opalDyes: IHC.OPAL_DYES, perSlideUl: DEFAULT_PER_SLIDE_UL, reagentCode: STOCK.REAGENT_CODE,
        stock: { files: (state.antibodyStock?.files || []).length, entries: stockData().entries.length },
      },
      pathology: {
        results: PATH.RESULTS, severity: PATH.SEVERITY, distribution: PATH.DISTRIBUTION, laterality: PATH.LATERALITY, behavior: PATH.BEHAVIOR, origin: PATH.ORIGIN,
        organs: state.library.organs.filter((o) => o.active !== false).map((o) => o.name), paired: state.library.organs.filter((o) => o.paired).map((o) => o.name),
        diagnoses: state.library.diagnoses, systems: TERM.INHAND_SYSTEMS, library: { source: state.library.source, updatedAt: state.library.updatedAt,
          sendCt: state.sendCt ? { fileName: state.sendCt.fileName, importedAt: state.sendCt.importedAt } : null },
      },
      wsi: {
        scanners: state.wsi.scanners.map((x) => ({ id: x.id, name: x.name, modes: x.modes, mags: x.mags, status: x.status })),
        unmatched: state.wsi.images.filter((x) => x.status === 'UNMATCHED').length,
      },
      bloodwork: {
        instruments: BW.INSTRUMENTS, chemistry: BW.CHEMISTRY, hematology: BW.HEMATOLOGY, specimens: BW.CYTOLOGY_SPECIMENS, stains: BW.CYTOLOGY_STAINS,
        differentials: BW.DIFFERENTIALS, rbcMorphology: BW.RBC_MORPHOLOGY, grades: BW.GRADES, plateletEstimates: BW.PLATELET_ESTIMATES,
        toReview: state.bloodwork.results.filter((r) => r.status === 'TO_REVIEW' || r.status === 'UNMATCHED').length,
      },
    };
  }

  function search({ query }) {
    const raw = text(query.q, 60);
    const t = raw.toUpperCase().replace(/^NAS\s*#?\s*/, '').replace(/^ZAP\s+/, 'ZAP');
    if (t.length < 2) return { hits: [], assays: { count: 0, top: [] } };
    const hits = [];
    // Numbers as they were written before December 2026: HP260097 and PA260008 are now 260097 and 260008, and 26000404A
    // is now 26000404.
    const tReq = t.replace(/^(HP|PA)(?=\d{2,})/, '');
    const tPhl = /^\d{8}[A-Z]$/.test(t) ? t.slice(0, 8) : null;
    // A request number is also the start of a hundred MHL numbers (260003 and 26000300 to 26000399): when the text is a
    // request number, MHL numbers must match it whole.
    const isRequestNumber = state.requests.some((r) => r.number === t || r.number === tReq);
    for (const r of state.requests) {
      const nas = nasOf(r); const study = studyOf(r);
      const order = r.webRequestId ? state.ihcRequests.find((w) => w.id === r.webRequestId) : null;
      let matched = null;
      if (r.number.startsWith(t) || (tReq !== t && r.number.startsWith(tReq))) matched = `Request ${r.number}${r.followOf ? ` (follow-on to ${rootOf(r).number})` : ''}`;
      // A NAS number however it is typed (CS-012345, cs012345), but only if what was typed has its letters: "260412"
      // is a request number, not the old pilot NAS number 26-0412.
      else if (nas && (nas.number.toUpperCase() === t || (/[A-Z]/.test(t) && NASX.nasKey(nas.number) === NASX.nasKey(t)))) matched = `NAS# ${nas.number}`;
      else if (study && study.zap.toUpperCase() === t) matched = `ZAP# ${study.zap}`;
      else if (order && order.number.replace('-', '').startsWith(t.replace('-', ''))) matched = `IHC request ${order.number}`;
      else {
        const s = state.subjects.find((x) => x.requestId === r.id && ((isRequestNumber ? x.phl === t : x.phl.startsWith(t)) || (tPhl && x.phl === tPhl)));
        if (s) matched = `MHL# ${s.phl}`;
        else if (r.pi.last.toUpperCase().startsWith(t)) matched = `Investigator ${r.pi.last}`;
      }
      if (matched) hits.push({ id: r.id, href: `#/request/${r.id}`, number: r.number, pi: piName(r.pi), type: REQUEST_TYPES[r.type].name, status: r.status, zap: study?.zap || null, received: r.received, matched, billing: billingSummary(r) });
    }
    // Cost estimates (the current revision of each), by number or investigator.
    const tq = estimateQuery(t).replace(/[\s-]/g, '');
    for (const e of currentEstimates().filter((x) => x.status !== 'DISCARDED')) {
      let matched = null;
      if (tq.length >= 3 && e.number.replace('-', '').startsWith(tq)) matched = `Estimate ${ESTX.estimateLabel(e)}`;
      else if (e.investigator.last.toUpperCase().startsWith(t)) matched = `Investigator ${e.investigator.last} (estimate)`;
      if (matched) hits.push({ id: e.id, href: `#/estimates/${e.id}`, number: ESTX.estimateLabel(e), pi: piName(e.investigator), type: `Cost estimate: ${e.title}`,
        status: ESTX.STATUS_LABEL[ESTX.displayStatus(e, clock.today())], zap: null, received: e.sentOn || e.createdOn, matched });
    }
    hits.sort((a, b) => b.received.localeCompare(a.received) || b.number.localeCompare(a.number));
    // Antibodies in the IHC catalog, so "CD8" or "ab101500" finds the assay too.
    const q = raw.toLowerCase();
    const found = /^[\d-]+[a-z]?$/i.test(raw) && raw.length > 5 ? [] : state.assays.filter((a) => a.status === 'Active' && (a.name.toLowerCase().includes(q) || a.catalog.toLowerCase().includes(q) || (a.target || '').toLowerCase() === q || (a.rrid || '').toLowerCase() === q.replace(/^rrid:\s*/, '')));
    found.sort((a, b) => Number(!a.name.toLowerCase().startsWith(q)) - Number(!b.name.toLowerCase().startsWith(q)) || a.name.localeCompare(b.name));
    return { hits: hits.slice(0, 50), assays: { count: found.length, top: found.slice(0, 6).map((a) => ({ id: a.id, name: a.name, kind: IHC.kindLabel(a), species: a.species, catalog: a.catalog })) } };
  }

  function requestDetail({ params }) {
    const r = getRequest(params[0]);
    const study = studyOf(r);
    const subjects = subjectsOf(r).map((s) => ({ ...s, necropsy: state.necropsies[mat(s)]?.status || null, pathology: state.pathology[mat(s)]?.status || null,
      // On a follow-on: the request the animal was first on, and its other follow-ons that have it.
      alsoOn: [originOf(s), ...copiesOf(originOf(s))].filter((x) => x.id !== s.id).map((x) => requestOf(x)).filter(Boolean).map((x) => x.number) }));
    const track = AREAS.filter((a) => a.code === 'ENTRY' || a.code === 'QC-PA' || r.areas.includes(a.code));
    const order = r.webRequestId ? state.ihcRequests.find((w) => w.id === r.webRequestId) : null;
    return {
      request: { ...r, piName: piName(r.pi), typeName: REQUEST_TYPES[r.type].name },
      nas: nasOf(r) ? nasView(nasOf(r)) : null, study: study ? { id: study.id, zap: study.zap, title: study.title, acuc: study.acuc } : null,
      groups: groupsOfRequest(r), groupsEditable: !study && !r.followOf,
      // Follow-ons: the first request and every follow-on made from it (260097, 260097A, 260097B ...), and the next number.
      family: (() => {
        const root = rootOf(r);
        let next = ''; try { next = nextFollowOnNumber(root, REQUEST_TYPES[root.type].lab); } catch { next = ''; }
        return { root: { id: root.id, number: root.number, status: root.status }, followOns: followOnsOf(root).map((x) => ({ id: x.id, number: x.number, status: x.status, type: REQUEST_TYPES[x.type].name,
          subjects: subjectsOf(x).length })), isFollowOn: !!r.followOf, next, canFollowOn: root.status !== 'Cancelled' && !!next };
      })(),
      // The IHC order made with this request (r.webRequestId is its id: a name kept from the old web form).
      ihcOrder: order ? { id: order.id, number: order.number, orderedOn: order.submittedOn, stains: order.stains.length, fromWebForm: order.source !== 'NEW_REQUEST' } : null,
      openNas: r.nasId ? [] : state.nas.filter((n) => !n.closed).map((n) => ({ id: n.id, number: n.number, requester: n.requester, authorized: n.authorized, requests: requestsOfNas(n).length })),
      subjects, track, staff: staffInitials(),
      charges: chargesOf(r).sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id).map(chargeView),
      financials: financials(r),
      reviews: state.reviews.filter((v) => v.requestId === r.id),
      events: state.events.filter((e) => e.requestId === r.id).slice(-60).reverse()
        .map((e) => ({ ...e, phl: state.subjects.find((s) => s.id === e.subjectId)?.phl })),
      audit: state.audit.filter((a) => a.entity === 'request' && a.entityId === r.id).slice(-30).reverse(),
      images: state.wsi.images.filter((x) => x.status === 'MATCHED' && subjects.some((s) => s.id === x.subjectId)).sort((a, b) => (a.scannedOn || '').localeCompare(b.scannedOn || '') || a.id - b.id).map(imageSummary),
      scanSummary: scanSummary(r, subjects),
      xeniumRuns: state.xenium.runs.filter((x) => x.slides.some((sl) => sl.sections.some((sec) => subjects.some((s) => s.id === sec.subjectId)))).map(runSummary),
      bloodwork: {
        results: state.bloodwork.results.filter((x) => subjects.some((s) => s.id === x.subjectId)).map(resultSummary),
        cytology: state.bloodwork.cytology.filter((x) => subjects.some((s) => s.id === x.subjectId)).map(cytologySummary),
      },
    };
  }

  // The MHL Request Tracking Form, as PHL.exe printed it (d_cmp001 = d_req_prt + d_phl_prt_hp): the request on top,
  // then each MHL number with inits, proc and units rows under every work area, a new page for each priority.
  // Staff fill it in by hand as the samples move through the lab.
  const SHEET_COLUMNS = [['BLOOD', 'Hema/Blood Chem'], ['NECRO', 'Necro'], ['TRIMM', 'Trimm'], ['EMBED', 'Embed'], ['MICRO', 'Micro'], ['STAIN', 'Stain'],
    ['SPATL', 'Xenium'], ['IMAGE', 'Image'], ['PATHO', 'Path'], ['OTHER', 'Other'], ['QC-PA', 'QC']];
  const PRIORITY_NAME = { S: 'STAT', P: 'Priority', R: 'Routine' };

  function trackingSheet({ params }) {
    const r = getRequest(params[0]);
    const nas = nasOf(r); const study = studyOf(r);
    const order = r.webRequestId ? state.ihcRequests.find((w) => w.id === r.webRequestId) : null;
    const subjects = subjectsOf(r);
    const pathologists = [...new Set(subjects.map((s) => state.pathology[mat(s)]?.pathologist || state.pathAssign[mat(s)]).filter(Boolean))];
    const columns = SHEET_COLUMNS.filter(([code]) => code !== 'SPATL' || r.areas.includes('SPATL'))
      .map(([code, label]) => ({ code, label, inRequest: code === 'OTHER' || code === 'QC-PA' || r.areas.includes(code) }));
    // Work already recorded in the LIMS, for a sheet reprinted part way: who moved the MHL number on from each area, and
    // when (the first forward move; a move back for a recut is not the area finishing), and who completed it (QC).
    const ahead = (from, to) => AREA_ORDER.indexOf(to) > AREA_ORDER.indexOf(from);
    const done = (s) => {
      const out = {};
      for (const e of state.events.filter((x) => x.subjectId === s.id)) {
        if (!e.from || !ahead(e.from, e.to)) continue;
        if (e.from !== 'ENTRY' && !out[e.from]) out[e.from] = { by: e.by, date: e.date };
        if (e.to === 'QC-PA' && !out['QC-PA']) out['QC-PA'] = { by: e.by, date: e.date };
      }
      return out;
    };
    const groups = ['S', 'P', 'R'].map((p) => ({ priority: p, label: PRIORITY_NAME[p],
      rows: subjects.filter((s) => (s.priority || r.priority || 'R') === p).map((s) => ({ id: s.id, phl: s.phl, label: s.label, groupCode: s.groupCode || '', sex: s.sex || '',
        restricted: !!s.restricted, area: s.area, done: done(s) })) })).filter((g) => g.rows.length);
    return {
      header: {
        lab: r.lab, number: r.number, typeCode: r.type, typeName: REQUEST_TYPES[r.type].name, investigatorLast: r.pi.last, investigatorFirst: r.pi.first || '',
        fixative: r.fixative || '', tissueDisp: r.tissueDisp || '', species: SPECIES[r.species]?.name || r.species, contact: r.assignedTo || '',
        // The pathologists assigned in the LIMS; failing that, one asked for on an IHC request from the old web form.
        pathologist: pathologists.join(', ') || (order?.pathologist && order.pathologist !== PATHOLOGISTS[0] ? order.pathologist : ''),
        zap: study?.zap || '', studyTitle: study?.title || '', acuc: study?.acuc || '', description: r.description || '',
        nasNumber: nas?.number || '', approvedBudget: nas?.authorized ?? null, estimatedCost: r.estimateTotal, received: r.received, due: r.due,
        chargeType: r.chargeType, estTurnaroundDays: r.priority === 'S' ? statDays(REQUEST_TYPES[r.type].days) : REQUEST_TYPES[r.type].days, ihcNumber: order?.number || '', printedOn: clock.today(),
      },
      columns, groups, count: subjects.length,
    };
  }

  function listRequests({ query }) {
    const status = text(query.status, 20);
    const rows = state.requests.filter((r) => !status || r.status === status).map((r) => {
      const subjects = subjectsOf(r);
      const counts = {};
      for (const s of subjects) counts[s.area] = (counts[s.area] || 0) + 1;
      return {
        id: r.id, number: r.number, pi: piName(r.pi), type: REQUEST_TYPES[r.type].name, status: r.status, received: r.received, due: r.due,
        zap: studyOf(r)?.zap || null, subjects: subjects.length, areas: counts,
        pending: chargesOf(r).filter((c) => c.status === 'PENDING').length, restricted: subjects.some((s) => s.restricted), billing: billingSummary(r),
      };
    });
    rows.sort((a, b) => (a.due || '').localeCompare(b.due || '') || a.number.localeCompare(b.number));
    return { requests: rows };
  }

  // NAS requests that can still start a request: every one not closed, with what is already estimated against it.
  function listNas({ query }) {
    const all = query.all === '1';
    const list = state.nas.filter((n) => all || !n.closed).map(nasView);
    list.sort((a, b) => Number(a.closed) - Number(b.closed) || Number(a.usage.requests.length > 0) - Number(b.usage.requests.length > 0) || String(a.submitted || '').localeCompare(String(b.submitted || '')));
    return { nas: list, closed: state.nas.filter((n) => n.closed).length, lastImport: (state.nasImports || []).at(-1) || null, yearEnd: yearEndView() };
  }

  // NAS requests close at the end of each contract year (31 August), as NAS itself closes them (the lab, December 2026:
  // open question 52). Those NAS keeps in its open-work export follow NAS (the import closes what NAS finished); those
  // never synchronized with NAS (made in the LIMS) are closed here, at the end of the contract year they were submitted in.
  const yearEndDue = () => {
    const cy = R.contractYear(clock.today());
    return state.nas.filter((n) => !n.closed && !n.syncedOn && n.submitted && R.contractYear(n.submitted) < cy);
  };
  const yearEndView = () => {
    const due = yearEndDue();
    return { contractYear: R.contractYear(clock.today()), due: due.length, numbers: due.slice(0, 20).map((n) => n.number) };
  };
  function closeYearEnd() {
    const due = yearEndDue();
    if (!due.length) fail('No open NAS request is from an earlier contract year.');
    for (const nas of due) {
      const cy = R.contractYear(nas.submitted);
      const end = R.CONTRACT_YEARS.find((y) => y.year === cy)?.end || `${cy}-08-30`;
      Object.assign(nas, { closed: true, closedBy: by(), closedOn: clock.today(), closedReason: `Contract year ${cy} ended (on ${end})` });
      audit('NAS_CLOSED', 'nas', nas.id, `NAS# ${nas.number}: ${nas.closedReason}, ${requestsOfNas(nas).length} requests made from it`);
    }
    commit();
    return { closed: due.length, numbers: due.map((n) => n.number) };
  }

  function getNas({ params }) {
    const nas = state.nas.find((n) => n.id === Number(params[0])) || (() => { throw new HttpError(404, 'NAS request not found.'); })();
    return { nas: nasView(nas), history: state.audit.filter((a) => a.entity === 'nas' && a.entityId === nas.id).slice(-40).reverse(),
      estimate: nas.estimateId ? { id: nas.estimateId, label: nas.estimateLabel || '' } : null };
  }

  // ---------- NAS open work (the spreadsheet NAS exports) ----------
  // The browser reads the file into sheets of text cells and sends them; the core reads them again here (the same
  // reader, core/nasimport.mjs), so what is applied never depends on what the page worked out.
  function sheetsFromBody(body) {
    const sheets = Array.isArray(body.sheets) ? body.sheets.slice(0, 20) : null;
    if (!sheets || !sheets.length) fail('Choose the spreadsheet NAS exported (Your open work).');
    return sheets.map((sh) => ({
      name: text(sh?.name, 100), hidden: !!sh?.hidden, date1904: !!sh?.date1904,
      grid: (Array.isArray(sh?.grid) ? sh.grid.slice(0, NASX.MAX_ROWS + 30) : []).map((row) => (Array.isArray(row) ? row.slice(0, 60).map((c) => (c == null ? '' : String(c).slice(0, 4000))) : [])),
    }));
  }
  function nasImportPlan(body) {
    const read = NASX.readNasExport(sheetsFromBody(body), { today: clock.today() });
    if (!read.ok) fail(read.error);
    const plan = NASX.planNasImport(read, state.nas, { today: clock.today(), budgetOf: (nas, next) => nasUsage(nas, { overrides: { authorized: next.authorized, billed: next.billed } }) });
    return { read, plan };
  }
  const importSummary = (read, plan) => ({ sheetName: read.sheetName, headerRow: read.headerRow, columns: read.columns, rows: read.rows.length, other: read.other.length });
  // Closing is offered for NAS requests that are open in the LIMS and either missing from the export or shown by NAS
  // as finished or cancelled.
  const closable = (plan) => new Set([...plan.missing.map((m) => m.nasId), ...[...plan.updates, ...plan.unchanged].filter((u) => u.kind === 'ENDED' && !u.closed).map((u) => u.nasId)]);

  function checkNasImport({ body }) {
    const { read, plan } = nasImportPlan(body);
    return { file: importSummary(read, plan), plan, closable: [...closable(plan)], lastImport: (state.nasImports || []).at(-1) || null };
  }

  const investigatorOfRow = (r) => (r.supervisor.last ? { last: text(r.supervisor.last, 100), first: text(r.supervisor.first, 100), inst: text(r.institute, 200) }
    : { last: text(r.requester.last, 100) || '(not given)', first: text(r.requester.first, 100), inst: text(r.institute, 200) });
  const contactOfRow = (r) => (r.requester.last ? { last: text(r.requester.last, 100), first: text(r.requester.first, 100) } : null);

  // Applies the export: every NAS request the LIMS has is brought up to date; the authorized ones it does not have are
  // added (all of them, or those listed in body.add); those listed in body.close are closed.
  function applyNasImport({ body }) {
    const fileName = text(body.fileName, 200) || 'NAS open work';
    const { read, plan } = nasImportPlan(body);
    const today = clock.today();
    const addKeys = body.add === 'all' ? null : new Set((Array.isArray(body.add) ? body.add : []).map(NASX.nasKey));
    const toAdd = plan.add.filter((a) => !addKeys || addKeys.has(a.key));
    const okClose = closable(plan);
    const closeIds = [...new Set((Array.isArray(body.close) ? body.close : []).map(Number))];
    for (const id of closeIds) if (!okClose.has(id)) fail(`NAS request ${state.nas.find((n) => n.id === id)?.number || id} cannot be closed by this import: it is in the export as open work, or already closed.`);
    if (!plan.updates.length && !plan.unchanged.length && !toAdd.length && !closeIds.length) fail('Nothing in this file matches or adds a NAS request.');
    const importId = nextId();
    const record = { id: importId, at: clock.now(), by: by(), fileName, sheetName: read.sheetName, rows: read.rows.length, updated: 0, unchanged: plan.unchanged.length,
      added: 0, waiting: plan.waiting.length, other: read.other.length, missing: plan.missing.length, closed: 0, problems: plan.problems.length };
    // A NAS request from an earlier import that no request has used yet takes the supervisor as its investigator too.
    const restamp = (nas, row) => {
      if (nas.source !== 'NAS' || nas.estimateId || requestsOfNas(nas).length) return;
      const inv = investigatorOfRow(row);
      if (inv.last !== '(not given)' && (inv.last !== nas.requester.last || inv.first !== nas.requester.first)) {
        audit('NAS_UPDATED', 'nas', nas.id, `NAS# ${nas.number}: investigator ${piName(nas.requester)} to ${piName(inv)} (NAS's Supervisor)`);
        nas.requester = inv; nas.contact = contactOfRow(row);
      }
    };
    const stamp = (nas, row) => {
      restamp(nas, row);
      const next = NASX.budgetFrom(row, nas);
      Object.assign(nas, { nasStatus: next.nasStatus, nasEstimate: next.nasEstimate, billed: next.billed, pendingEstimate: next.pendingEstimate, nasInfo: NASX.infoOf(row),
        syncedOn: today, importId, inOpenWork: true });
      delete nas.missingSince;
      if (next.authorized != null) nas.authorized = round2(next.authorized);
      if (row.billed != null) nas.billedOn = today;
    };
    const say = (v) => (v == null || v === '' ? 'none' : typeof v === 'number' ? `$${v.toFixed(2)}` : v);
    for (const u of plan.updates) {
      const nas = state.nas.find((n) => n.id === u.nasId);
      stamp(nas, u.row);
      if (!u.changes.length) continue;
      record.updated++;
      const budget = u.changes.filter((c) => c.kind === 'budget').map((c) => `${c.label} ${say(c.from)} to ${say(c.to)}`);
      const info = u.changes.filter((c) => c.kind === 'info').map((c) => c.label[0].toLowerCase() + c.label.slice(1));
      audit('NAS_UPDATED', 'nas', nas.id, `NAS# ${nas.number} from ${fileName}: ${[...budget, info.length ? `also ${info.join(', ')}` : ''].filter(Boolean).join('; ')}`);
    }
    for (const u of plan.unchanged) stamp(state.nas.find((n) => n.id === u.nasId), u.row);
    for (const a of toAdd) {
      const r = a.row;
      const nas = {
        id: nextId(), number: r.id,
        // The investigator is NAS's Supervisor, the PI (open question 93); a row with none takes the requester. The
        // requester (who submitted it) is kept as the contact.
        requester: investigatorOfRow(r),
        contact: contactOfRow(r),
        project: text(a.project, 30), authorized: round2(r.estimate), submitted: r.submitted || today, description: text(r.projectName, 1000),
        type: '', n: null, species: '', scope: null, requestId: null, closed: false, source: 'NAS', addedByImport: importId,
      };
      stamp(nas, r);
      state.nas.push(nas);
      record.added++;
      audit('NAS_ADDED', 'nas', nas.id, `${nas.number} from NAS open work (${fileName}): ${r.status}, ${say(nas.authorized)} authorized${r.billed ? `, ${say(r.billed)} billed in NAS` : ''}`);
    }
    // Open NAS requests the export no longer lists: marked, so the NAS budgets page can show them (only those that were
    // in an earlier export; one made in the LIMS was never in NAS's open work).
    // Staff close them by hand (open question 97); the date each was first missing lets the NAS budgets page point out
    // those missing for more than 30 days.
    for (const m of plan.missing) { const nas = state.nas.find((n) => n.id === m.nasId); if (nas.syncedOn) { nas.inOpenWork = false; nas.missingSince ||= today; } }
    for (const id of closeIds) {
      const nas = state.nas.find((n) => n.id === id);
      const ended = [...plan.updates, ...plan.unchanged].find((u) => u.nasId === id && u.kind === 'ENDED');
      Object.assign(nas, { closed: true, closedBy: by(), closedOn: today, closedReason: ended ? `NAS status ${ended.status}` : `Not in NAS open work (${fileName})` });
      record.closed++;
      audit('NAS_CLOSED', 'nas', nas.id, `NAS# ${nas.number}: ${nas.closedReason}, ${requestsOfNas(nas).length} requests made from it`);
    }
    state.nasImports.push(record);
    if (state.nasImports.length > 200) state.nasImports.splice(0, state.nasImports.length - 200);
    audit('NAS_IMPORT', 'system', 0, `${fileName}: ${record.rows} NAS requests read; ${record.updated} updated, ${record.added} added, ${record.waiting} not authorized yet, ${record.closed} closed${record.missing ? `, ${record.missing} open in the LIMS but not in the file` : ''}`);
    commit();
    return { import: record, plan: { ...plan, add: toAdd } };
  }

  function listNasImports() {
    return { imports: [...(state.nasImports || [])].reverse() };
  }

  function closeNas({ params, body }) {
    const nas = state.nas.find((n) => n.id === Number(params[0])) || (() => { throw new HttpError(404, 'NAS request not found.'); })();
    const close = body.closed !== false;
    if (close && nas.closed) fail(`NAS# ${nas.number} is already closed.`);
    if (!close && !nas.closed) fail(`NAS# ${nas.number} is open.`);
    nas.closed = close;
    nas.closedBy = close ? by() : null; nas.closedOn = close ? clock.today() : null;
    if (!close) delete nas.closedReason;
    audit(close ? 'NAS_CLOSED' : 'NAS_REOPENED', 'nas', nas.id, `NAS# ${nas.number}${close ? `, ${requestsOfNas(nas).length} requests made from it` : ''}`);
    commit();
    return { ok: true };
  }

  function addNas({ body }) {
    const type = text(body.type, 20);
    if (!REQUEST_TYPES[type]) fail('Choose a request type.');
    const last = text(body.requesterLast, 100);
    if (!last) fail('The requester\'s last name is required.');
    const authorized = Number(body.authorized);
    if (!(authorized > 0)) fail('The authorized amount must be more than zero.');
    const n = Number(body.n);
    if (!Number.isInteger(n) || n < 1 || n > 500) fail('The number of MHL numbers must be a whole number from 1 to 500.');
    const species = text(body.species, 20) || 'MOUSE';
    if (!SPECIES[species]) fail('Unknown species.');
    let number = text(body.number, 30);
    // Pilot NAS numbers look like NAS's (CS and six digits) but start CS9, which NAS will not reach for many years.
    // (CS99...: the sample export uses CS900..., the test data's numbers and a few of its own.)
    while (!number) { const k = `CS99${String(allocate('NAS', 'CS99', 1)).padStart(4, '0')}`; if (!state.nas.some((x) => NASX.nasKey(x.number) === k)) number = k; }
    if (state.nas.some((x) => NASX.nasKey(x.number) === NASX.nasKey(number))) fail(`NAS# ${number} already exists.`);
    const scope = Array.isArray(body.scope) ? body.scope.map(([s, c, u]) => [text(s, 20), text(c, 10), Number(u)]) : null;
    const nas = {
      id: nextId(), number, requester: { last, first: text(body.requesterFirst, 100), inst: text(body.inst, 200) },
      project: text(body.project, 30), authorized: round2(authorized), submitted: clock.today(),
      description: text(body.description, 1000), type, n, species, scope, requestId: null, closed: false,
    };
    state.nas.push(nas);
    audit('NAS_ADDED', 'nas', nas.id, number);
    commit();
    return { nas };
  }

  function createRequest({ body }) {
    const nas = state.nas.find((n) => n.id === Number(body.nasId));
    if (!nas) fail('Choose an approved NAS request.');
    mustBeOpenNas(nas);
    const earlier = requestsOfNas(nas).length;
    // A follow-on: MHL numbers of its first request, with that request's species and study (and no new MHL numbers).
    const follow = body.followOf != null && body.followOf !== '' ? followOnRows(body.followOf, body.subjectIds) : null;
    if (follow && body.animals != null) fail('A follow-on request keeps the MHL numbers of its first request, so it has no animal list.');
    if (follow && text(body.requestNumber, 20)) fail(`A follow-on request is numbered after its first request (${follow.root.number}A, B ...); its number cannot be typed.`);
    const species = follow ? follow.root.species : text(body.species, 20) || 'MOUSE';
    // An animal list from the investigator: one MHL number per animal, in its order.
    const animals = body.animals != null ? readAnimals(body.animals, species) : null;
    if (animals && Number(body.n) !== animals.length) fail(`The request is for ${Number(body.n)} MHL numbers but the animal list has ${animals.length} animals.`);
    const { request, phls } = insertRequest({
      nas, pi: nas.requester, project: nas.project, description: nas.description, type: text(body.type, 20), n: follow ? follow.rows.length : Number(body.n),
      species, priority: body.priority, areas: body.areas, lines: body.lines, study: follow ? null : body.study, fixative: follow ? follow.root.fixative : body.fixative,
      requestNumber: body.requestNumber, tissueDisp: body.tissueDisp, labels: animals ? animals.map((a) => a.label) : null, follow,
    });
    if (animals) applyAnimals(request, animals, text(body.animalFile, 200));
    const phase = text(body.estimatePhase, 60);
    if (phase && (nas.estimatePhases || []).some((p) => p.name === phase)) request.estimatePhase = phase;
    const order = body.ihc ? attachIhcOrder(request, phls, body.ihc) : null;
    // The stains add their work areas (an add-on on existing blocks needs no trimming or embedding).
    if (order) {
      const add = IHC.ihcAreas(order).filter((a) => !(order.addOn && (a === 'TRIMM' || a === 'EMBED')));
      request.areas = AREA_ORDER.filter((x) => request.areas.includes(x) || add.includes(x));
    }
    audit('REQUEST_CREATED', 'request', request.id, `${request.number}${request.numberEnteredByHand ? ' (number entered by hand)' : ''}${follow ? `, follow-on to ${follow.root.number}` : ''} from NAS# ${nas.number}${earlier ? ` (request ${earlier + 1} on it)` : ''}${request.estimatePhase ? `, estimate phase "${request.estimatePhase}"` : ''}, ${phls.length} MHL numbers${follow ? ` of ${follow.root.number}` : ''}${request.animalList ? ` from the animal list${request.animalList.fileName ? ` ${request.animalList.fileName}` : ''}` : ''}${order ? `, with IHC order ${order.number}` : ''}`);
    // Any NAS request may pay for a follow-on, with a warning when it is another investigator's (open question 90).
    const otherPi = follow && !samePerson(nas.requester, follow.root.pi) ? piName(follow.root.pi) : '';
    if (follow) audit('FOLLOW_ON_CREATED', 'request', follow.root.id, `${request.number}: ${phls.length} of its MHL numbers, ${REQUEST_TYPES[request.type].name}, NAS# ${nas.number}${otherPi ? ` (${piName(nas.requester)}'s, not ${otherPi}'s)` : ''}`);
    commit();
    // The estimate came from the browser: a multiplex first ordered on another request while this one was being made
    // has no optimization run here.
    const notFirst = order ? order.stains.filter((st) => st.snapshot?.multiplexFormat && st.snapshot.firstOrder && st.snapshot.firstOrder.ihc !== order.number) : [];
    const optWarning = notFirst.length && request.estimateLines.some((l) => l.code === 'HP009002' && l.units >= 8)
      ? `${notFirst.map((st) => st.snapshot.name).join(', ')} was first ordered on ${notFirst[0].snapshot.firstOrder.ihc}, so this order has no optimization run; if the estimate's HP009002 x 8 was for it, take it off.` : '';
    return { id: request.id, number: request.number, phls, ihcNumber: order?.number || null, followOf: follow?.root.number || null,
      warning: [otherPi ? `NAS# ${nas.number} is ${piName(nas.requester)}'s, not ${otherPi}'s; ${request.number} is charged to it and lists ${piName(nas.requester)} as its investigator.` : '', optWarning].filter(Boolean).join(' ') };
  }

  // The same investigator: the same last name, and the same first name when both have one (a middle initial ignored).
  const samePerson = (a, b) => {
    const n = (v) => String(v || '').trim().toLowerCase();
    const first = (v) => n(v).split(/[\s.]+/)[0] || '';
    return n(a?.last) === n(b?.last) && (!first(a?.first) || !first(b?.first) || first(a.first) === first(b.first));
  };

  // The MHL numbers chosen for a follow-on: lines of its first request (a line of another follow-on stands for its animal).
  function followOnRows(requestId, subjectIds) {
    const root = rootOf(getRequest(requestId));
    if (root.status === 'Cancelled') fail(`Request ${root.number} is cancelled.`);
    const ids = [...new Set((Array.isArray(subjectIds) ? subjectIds : []).map(Number))];
    const rows = [];
    for (const id of ids) {
      const s = state.subjects.find((x) => x.id === id);
      const o = s ? originOf(s) : null;
      if (!o || o.requestId !== root.id) fail(`Only MHL numbers of request ${root.number} can go on its follow-on.`);
      if (!rows.includes(o)) rows.push(o);
    }
    if (!rows.length) fail(`Choose at least one MHL number of request ${root.number} for the follow-on.`);
    return { root, rows: rows.sort((a, b) => a.phl.localeCompare(b.phl)) };
  }

  // The animals as the browser sends them, checked again here: the same rules as reading the spreadsheet.
  function readAnimals(list, species) {
    if (!Array.isArray(list) || !list.length) fail('The animal list is empty.');
    if (list.length > ANIMALS.MAX_ANIMALS) fail(`A request can have at most ${ANIMALS.MAX_ANIMALS} MHL numbers.`);
    const phi = ANIMALS.phiSpecies(species);
    const seen = new Set();
    return list.map((raw, i) => {
      const { animal, problems } = ANIMALS.normalizeAnimal(raw && typeof raw === 'object' ? raw : {}, { phi, today: clock.today() });
      if (problems.length) fail(`Animal ${i + 1}${animal.label ? ` (${animal.label})` : ''}: ${problems.join(' ')}`);
      const k = animal.label.toLowerCase();
      if (seen.has(k)) fail(`Animal ID ${animal.label} is in the list twice.`);
      seen.add(k);
      return animal;
    });
  }

  // Each MHL number gets its animal's details. Groups belong to the study; a request without one keeps its own groups
  // (edited later under Pathology). Either way the list's groups are added if they are not there yet.
  function applyAnimals(request, animals, fileName) {
    const subjects = state.subjects.filter((s) => s.requestId === request.id).sort((a, b) => a.phl.localeCompare(b.phl));
    const study = request.studyId ? state.studies.find((s) => s.id === request.studyId) : null;
    const holder = study || request;
    holder.groups ||= [];
    for (const g of ANIMALS.groupsFromAnimals(animals)) {
      if (!holder.groups.some((x) => x.code.toLowerCase() === g.code.toLowerCase())) holder.groups.push(g);
    }
    const codeOf = (c) => (c ? holder.groups.find((x) => x.code.toLowerCase() === c.toLowerCase())?.code : null) || null;
    const groupTreatment = (c) => holder.groups.find((x) => x.code === c)?.treatment || '';
    subjects.forEach((s, i) => {
      const a = animals[i];
      const code = codeOf(a.groupCode);
      // A treatment that differs from its group's goes into the animal's notes, so it is not lost.
      const ownTreatment = a.treatment && a.treatment !== groupTreatment(code) ? `Treatment: ${a.treatment}` : '';
      Object.assign(s, { groupCode: code, sex: a.sex || null, strain: a.strain, genotype: a.genotype, dob: a.dob || null, age: a.age, cage: a.cage,
        necropsyDate: a.necropsyDate || null, tissues: a.tissues || '', notes: [a.notes, ownTreatment].filter(Boolean).join('. ') });
      if (a.priority === 'S' || a.priority === 'P') s.priority = a.priority;
    });
    request.animalList = { fileName, animals: animals.length, by: by(), at: clock.now() };
  }

  // An animal list that arrives after the request was made (open question 58): it updates the MHL numbers' details
  // (labels, sex, groups ...), in MHL-number order as at intake, until each animal's necropsy starts. Animals whose
  // necropsy has started keep their details unless the lab manager or a pathologist applies the list. A study's or a
  // request's groups gain the list's new groups; a follow-on uses its first request's animals, so the list goes there.
  function updateAnimalList({ params, body }) {
    const r = getRequest(params[0]);
    if (r.followOf) fail(`Request ${r.number} is a follow-on; apply the animal list to ${rootOf(r).number}, whose MHL numbers it shares.`);
    if (r.status === 'Cancelled') fail(`Request ${r.number} is cancelled.`);
    const subjects = subjectsOf(r).slice().sort((a, b) => a.phl.localeCompare(b.phl));
    const animals = readAnimals(body.animals, r.species);
    if (animals.length !== subjects.length) fail(`The list has ${animals.length} animal${animals.length === 1 ? '' : 's'} and request ${r.number} has ${subjects.length} MHL numbers. They are matched in order, so the counts must agree.`);
    const started = subjects.filter(necropsyStarted);
    const kept = mayEditAfterNecropsy() ? [] : started;
    const snap = (s) => Object.fromEntries([...ANIMAL_FIELDS, 'priority'].map((k) => [k, s[k]]));
    const keep = new Map(kept.map((s) => [s.id, snap(s)]));
    // Only the columns the list has change an animal: a list without a Group column leaves the groups set in the LIMS.
    // (columns: the list's column keys, as the browser read them; without it, every column counts.)
    const cols = Array.isArray(body.columns) ? new Set(body.columns.map(String)) : null;
    const absent = cols ? ANIMAL_FIELDS.filter((k) => k !== 'label' && !cols.has(k) && !(k === 'notes' && cols.has('treatment'))) : [];
    const was = new Map(subjects.map((s) => [s.id, snap(s)]));
    applyAnimals(r, animals, text(body.animalFile, 200));
    subjects.forEach((s, i) => { s.label = animals[i].label; });   // at intake the label is given when the MHL number is made
    for (const s of subjects) {
      if (keep.has(s.id)) Object.assign(s, keep.get(s.id));
      else {
        for (const k of absent) s[k] = was.get(s.id)[k];
        if (signedOut(s)) for (const k of ['groupCode', 'sex']) if (rewrites(was.get(s.id)[k], s[k])) s[k] = was.get(s.id)[k];   // needs an amendment first
      }
      syncCopies(s);
    }
    // An animal that kept its details keeps its ID, which must not be given to another MHL number (handle() rolls back).
    const seen = new Map();
    for (const s of subjects) {
      const k = String(s.label || '').toLowerCase();
      if (k && seen.has(k)) fail(`Animal ID ${s.label} would be both ${seen.get(k)} and ${s.phl}; ${kept.length ? 'an animal whose necropsy has started keeps its ID, so ' : ''}check the list's order.`);
      seen.set(k, s.phl);
    }
    const changed = subjects.length - kept.length;
    const signedKept = subjects.filter((s, i) => !keep.has(s.id) && signedOut(s) && ((animals[i].groupCode && (s.groupCode || '').toUpperCase() !== animals[i].groupCode.toUpperCase()) || (animals[i].sex && s.sex !== animals[i].sex))).map((s) => s.phl);
    audit('ANIMAL_LIST_APPLIED', 'request', r.id, `${r.number}: animal list${body.animalFile ? ` ${text(body.animalFile, 200)}` : ''} applied to ${changed} MHL numbers${kept.length ? `; ${kept.length} kept their details (necropsy started: ${kept.map((s) => s.phl).join(', ')})` : ''}${started.length && !kept.length ? ` (including ${started.length} after necropsy started, ${ROLES[state.settings.role]})` : ''}`);
    commit();
    return { ok: true, changed, kept: kept.map((s) => s.phl),
      warning: [kept.length ? `Necropsy has started on ${kept.map((s) => s.phl).join(', ')}, so ${kept.length === 1 ? 'it keeps its' : 'they keep their'} details. Only the lab manager or a pathologist may change them.` : '',
        signedKept.length ? `${signedKept.join(', ')} kept ${signedKept.length === 1 ? 'its' : 'their'} group and sex: a signed-out pathology report needs an amendment first.` : ''].filter(Boolean).join(' ') };
  }

  // ---------- request numbers ----------
  // Six digits with no lab code (there is one lab for requests since December 2026): the two-digit contract year (it
  // starts on 31 August, so December 2026 is 27) + a counter (270103), skipping any number in use, or with follow-ons in
  // use. By hand: a number such as a PHL.exe request ID (270333, or 270333A for one of its follow-ons); "HP" or "PA"
  // typed in front is dropped. A follow-on request on the same MHL numbers is its first request's number with the next
  // letter (270103A, 270103B ...).
  // The Rpt080 billing extract knows a request by its lab letter and the last five characters of its number (H70103,
  // H0103A). Those repeat over the years (260103A and 270103A; 170103 and 270103), so a new number must not match one of
  // the same lab that could go into the same extract: a request still open, or with charges not yet released. The
  // billing preview warns if two requests in one extract share a trans ID all the same.
  const transIdOf = (lab, number) => R.transId(lab, number);
  const typedRequestNumber = (v) => text(v, 20).toUpperCase().replace(/\s+/g, '').replace(/^(HP|PA)(?=\d{6}[A-Z]?$)/, '');
  const billableTest = () => {
    const unreleased = new Set(state.charges.filter((c) => c.status === 'PENDING' || c.status === 'APPROVED').map((c) => c.requestId));
    return (r) => r.status === 'Open' || unreleased.has(r.id);
  };
  function requestNumberProblem(lab, number, { followOn = false, billable = billableTest() } = {}) {
    const n = String(number || '');
    const p = R.parseRequestNumber(n);
    // A follow-on takes its first request's number, which may be an older form kept from before (PA260008).
    if (!followOn && (!p || !/[1-9]/.test(p.base))) return 'A request number is six digits (270107), with a letter after it only for a follow-on request (270107A).';
    if (state.requests.some((r) => r.number === n)) return `Request ${n} already exists.`;
    if (!followOn && p.letter && state.requests.some((r) => r.number === p.base)) {
      return `Request ${p.base} is in the LIMS: make ${n} from it with "Follow-on request" on its page, so it keeps the same MHL numbers.`;
    }
    const clash = state.requests.find((r) => r.lab === lab && r.number !== n && transIdOf(lab, r.number) === transIdOf(lab, n) && billable(r));
    if (clash) return `The billing extract (Rpt080) knows a request by its lab letter and last five characters, and ${n} would be ${transIdOf(lab, n)}, like ${clash.number}, which is ${clash.status === 'Open' ? 'open' : 'not fully billed'}.${followOn ? '' : ' Choose another number.'}`;
    return '';
  }
  function nextRequestNumber(lab, today, { take = false } = {}) {
    const yy = R.contractYY(today);   // the counter restarts with each contract year
    // One counter for every lab ('REQ'); data from before version 14 had one per lab, and the shared one carries on from the higher.
    let n = state.counters.REQ?.[yy] || Math.max(1, ...['REQ-HP', 'REQ-PA'].map((k) => state.counters[k]?.[yy] || 0));
    const billable = billableTest();
    const inUse = (num) => state.requests.some((r) => r.number.startsWith(num));   // the number, or a follow-on of it
    while (inUse(R.formatRequestNumber(lab, today, n)) || requestNumberProblem(lab, R.formatRequestNumber(lab, today, n), { billable })) n++;
    if (take) (state.counters.REQ ||= {})[yy] = n + 1;   // only a create writes the counter; a peek leaves state alone
    return R.formatRequestNumber(lab, today, n);
  }
  function peekRequestNumber({ query }) {
    const def = REQUEST_TYPES[text(query.type, 20)] || REQUEST_TYPES[DEFAULT_TYPE];
    return { number: nextRequestNumber(def.lab, clock.today()), lab: def.lab };
  }
  function checkRequestNumber({ query }) {
    const def = REQUEST_TYPES[text(query.type, 20)] || REQUEST_TYPES[DEFAULT_TYPE];
    const number = typedRequestNumber(query.number);
    const problem = requestNumberProblem(def.lab, number);
    return { number, ok: !problem, problem, transId: problem ? '' : transIdOf(def.lab, number) };
  }

  // ---------- follow-on requests ----------
  // More work on MHL numbers already in the LIMS (IHC on a study's blocks, recuts, more pathology): a request of its own
  // (its own NAS request, estimate, work areas and charges), numbered after its first request (260097 -> 260097A), with
  // the same MHL numbers. Each MHL number gets a line on the follow-on, as PHL.exe listed a copied number on each request
  // (tracked and charged there), pointing at the animal's line on the first request (originId). What belongs to the
  // animal is kept once, on that first line, and shared: its necropsy (with its blocks), its pathology case, and its
  // details (label, group, sex). Follow-ons always hang off the first request, so 260097B is made from 260097 even when
  // started from 260097A.
  const rootOf = (r) => (r.followOf ? state.requests.find((x) => x.id === r.followOf) || r : r);
  const followOnsOf = (root) => state.requests.filter((x) => x.followOf === root.id).sort((a, b) => a.id - b.id);
  const originOf = (s) => (s.originId ? state.subjects.find((x) => x.id === s.originId) || s : s);
  const mat = (s) => s.originId || s.id;   // the key of the animal's shared records (necropsy, pathology case, pathologist)
  const copiesOf = (origin) => state.subjects.filter((x) => x.originId === origin.id);
  // Every line of the animal: its first, then its follow-ons'.
  const animalRows = (s) => { const o = originOf(s); return [o, ...copiesOf(o)]; };
  // The animal (first line's id) of the line with this id, for records kept per line (bloodwork, cytology).
  const matOfId = (id) => { const x = state.subjects.find((y) => y.id === id); return x ? mat(x) : null; };
  // Once an animal's necropsy has started (a draft or approved necropsy), only the lab manager or a pathologist may
  // change its details (open question 58).
  // The lab's roles (open question 12). The pilot checks four of them, on trust: a lab manager or a pathologist changes an
  // animal after necropsy; a pathologist signs out and amends cytology; IHC staff or the lab manager approve a new
  // multiplex; the lab manager, a pathologist or an administrator sees staff productivity.
  const ROLES = { STAFF: 'Staff', IHC_STAFF: 'IHC staff', BILLING: 'Billing', PATHOLOGIST: 'Pathologist', LAB_MANAGER: 'Lab manager', ADMIN: 'Administrator' };
  const mayEditAfterNecropsy = () => ['LAB_MANAGER', 'PATHOLOGIST'].includes(state.settings.role);
  const necropsyStarted = (s) => !!state.necropsies[mat(s)];
  // A signed-out pathology report states the animal's group and sex, so changing them needs an amendment first
  // (open question 65): amending reopens the report, and the change shows in the amended version.
  const signedOut = (s) => state.pathology[mat(s)]?.status === 'SIGNED';
  // A recorded value replaced or cleared (filling in one the report did not state is not a change to what it says).
  const rewrites = (was, next) => next !== undefined && !!was && String(next || '').toUpperCase() !== String(was).toUpperCase();
  const amendFirstMsg = (phls) => `${phls.join(', ')}: ${phls.length === 1 ? 'its pathology report is' : 'their pathology reports are'} signed out, so a recorded group or sex can change only in an amendment. Use "Amend report" on the pathology case first, then change it.`;
  const ANIMAL_FIELDS = ['label', 'groupCode', 'sex', 'strain', 'genotype', 'dob', 'age', 'cage', 'necropsyDate', 'tissues', 'notes'];
  // After the animal's details change on its first line, its lines on follow-ons show the same.
  function syncCopies(origin) {
    for (const c of copiesOf(origin)) for (const k of ANIMAL_FIELDS) if (origin[k] !== undefined) c[k] = origin[k];
  }
  function nextFollowOnNumber(root, lab) {
    const base = R.parseRequestNumber(root.number)?.base || root.number;
    const used = state.requests.filter((r) => r.number.length === base.length + 1 && r.number.startsWith(base)).map((r) => r.number.slice(-1));
    const billable = billableTest();
    let problem = '';
    for (let letter = R.nextFollowOnLetter(used); letter; letter = letter === 'Z' ? null : String.fromCharCode(letter.charCodeAt(0) + 1)) {
      problem = requestNumberProblem(lab, base + letter, { followOn: true, billable });
      if (!problem) return base + letter;
    }
    return fail(problem || `Request ${base} already has follow-ons up to ${base}Z. Start a new request instead.`);
  }
  // What New request needs to make a follow-on of a request: its number, and the first request's MHL numbers (ticked if
  // the request it was started from has them).
  function followOnPlan({ params, query }) {
    const from = getRequest(params[0]);
    const root = rootOf(from);
    const def = REQUEST_TYPES[text(query.type, 20)] || REQUEST_TYPES[root.type];
    const study = studyOf(root);
    const fromOrigins = new Set(subjectsOf(from).map(mat));
    let number = ''; let problem = '';
    try { number = nextFollowOnNumber(root, def.lab); } catch (e) { problem = e.message; }
    return {
      from: { id: from.id, number: from.number }, base: { id: root.id, number: root.number, status: root.status, type: root.type, typeName: REQUEST_TYPES[root.type].name,
        piName: piName(root.pi), pi: root.pi, project: root.project, nasId: root.nasId, nasNumber: nasOf(root)?.number || '', species: root.species, fixative: root.fixative,
        tissueDisp: root.tissueDisp || '', study: study ? { id: study.id, zap: study.zap, title: study.title } : null },
      number, problem, followOns: followOnsOf(root).map((r) => ({ id: r.id, number: r.number, status: r.status, type: REQUEST_TYPES[r.type].name })),
      subjects: subjectsOf(root).map((s) => ({ id: s.id, phl: s.phl, label: s.label, groupCode: s.groupCode || '', sex: s.sex || '', restricted: !!s.restricted, area: s.area,
        necropsy: state.necropsies[mat(s)]?.status || null, onFrom: fromOrigins.has(s.id) })),
    };
  }

  function insertRequest({ nas = null, pi, project, description, type, n, species, priority, areas, lines, study, fixative, labels = null, sources = null, webRequestId = null, requestNumber = '', tissueDisp = '', follow = null }) {
    const def = REQUEST_TYPES[type];
    if (!def) fail('Choose a request type.');
    if (!Number.isInteger(n) || n < 1 || n > 500) fail('The number of MHL numbers must be a whole number from 1 to 500.');
    if (!SPECIES[species]) fail('Unknown species.');
    const prio = ['R', 'P', 'S'].includes(priority) ? priority : 'R';
    const workAreas = Array.isArray(areas) && areas.length
      ? AREA_ORDER.filter((a) => areas.includes(a) && a !== 'ENTRY' && a !== 'QC-PA') : def.areas;
    if (!Array.isArray(lines) || lines.length === 0) fail('The estimate needs at least one line.');
    const cat = catalog();
    const estimateLines = lines.map((l) => {
      const e = R.estimateLine(cat, { section: text(l.section, 20), code: text(l.code, 10).toUpperCase(), units: Number(l.units), date: clock.today() });
      // A note says what a labor or custom line is for (work not on the price list, carried from the estimate).
      return { section: e.section, code: e.code, description: e.description, units: e.units, unitPrice: e.unitPrice, amount: e.amount, ...(text(l.note, 200) ? { note: text(l.note, 200) } : {}) };
    });

    // Study: none, an existing one, or a new one created here.
    let studyId = null;
    const st = study || {};
    if (st.mode === 'existing') {
      studyId = getStudy(st.studyId).id;
    } else if (st.mode === 'new') {
      studyId = insertStudy({ zap: st.zap, title: st.title, pi, acuc: st.acuc, protocolId: st.protocolId || (def.areas.includes('NECRO') ? 1 : 2),
        necropsyProtocolId: st.necropsyProtocolId, trimProtocolId: st.trimProtocolId }).id;
    }

    const today = clock.today();
    const lab = def.lab;
    const yy = R.contractYY(today);
    const fix = text(fixative, 20) || '10%NBF';
    // A follow-on keeps its first request's fixative, which may predate the list.
    if (!follow && !REQUEST_FIXATIVES.some(([c]) => c === fix)) fail(`Choose a fixative from the list (${REQUEST_FIXATIVES.map(([c]) => c).join(', ')}).`);
    const disp = text(tissueDisp, 20).toUpperCase();
    if (disp && !TISSUE_DISPOSITIONS.some(([c]) => c === disp)) fail('The tissue disposition is RTRN (return to investigator), DISC (discard), or blank.');
    if (follow) studyId = follow.root.studyId ?? null;
    const manual = follow ? '' : typedRequestNumber(requestNumber);
    if (manual) { const problem = requestNumberProblem(lab, manual); if (problem) fail(problem); }
    const number = follow ? nextFollowOnNumber(follow.root, lab) : manual || nextRequestNumber(lab, today, { take: true });
    const request = {
      // STAT brings the due date forward (half the type's turnaround) instead of adding a surcharge (open question 4).
      id: nextId(), number, lab, type, status: 'Open', received: today, due: addDays(today, prio === 'S' ? statDays(def.days) : def.days), completed: null,
      pi: { ...pi }, nasId: nas?.id ?? null, project: text(project, 40), studyId, priority: prio, species, fixative: fix,
      areas: workAreas, description: text(description, 1000), chargeType: 'C', estimateLines, estimateTotal: R.sumMoney(estimateLines.map((l) => l.amount)),
      webRequestId, createdBy: by(), createdAt: clock.now(), numberEnteredByHand: !!manual, tissueDisp: disp,
      followOf: follow ? follow.root.id : null,
    };
    state.requests.push(request);
    const sp = SPECIES[species];
    // A follow-on gives each chosen MHL number a line of its own, pointing at the animal's first line; no new numbers.
    if (follow) {
      for (const o of follow.rows) {
        const subject = {
          id: nextId(), requestId: request.id, phl: o.phl, label: o.label, groupCode: o.groupCode ?? null, sex: o.sex ?? null,
          priority: prio, species: o.species, subjectType: o.subjectType, restricted: o.restricted, area: null, since: today, studyId: o.studyId ?? studyId, sampleIndex: null,
          sourceSubjectId: null, originId: o.id,
        };
        for (const k of ['strain', 'genotype', 'dob', 'age', 'cage', 'necropsyDate', 'tissues', 'notes']) if (o[k] !== undefined) subject[k] = o[k];
        state.subjects.push(subject);
        move(subject, 'ENTRY', `Accessioned on follow-on ${number} (first on ${follow.root.number})`);
      }
      if (nas && !nas.requestId) nas.requestId = request.id;
      return { request, phls: follow.rows.map((o) => o.phl) };
    }
    const phls = R.formatPhlNumbers(allocate('PHL', yy, n), n, 'YearPrefixed', today);
    phls.forEach((phl, i) => {
      const subject = {
        id: nextId(), requestId: request.id, phl, label: labels?.[i] || (sp.restricted ? `Case ${i + 1}` : String(i + 1)), groupCode: null, sex: null,
        priority: prio, species, subjectType: sp.subjectType, restricted: sp.restricted, area: null, since: today, studyId, sampleIndex: labels ? i : null,
        sourceSubjectId: sources?.[i] ?? null,   // the existing MHL# this block came from, if any
      };
      state.subjects.push(subject);
      move(subject, 'ENTRY', 'Accessioned');
    });
    if (nas && !nas.requestId) nas.requestId = request.id;   // the first request made from it (requests carry nasId)
    return { request, phls };
  }

  // Every new request starts from a NAS request; one accepted from the IHC web form before version 10 may not have had
  // one, so a NAS request can still be linked later.
  function linkNas({ params, body }) {
    const r = getRequest(params[0]);
    if (r.nasId) fail(`Request ${r.number} already has a NAS request.`);
    const nas = state.nas.find((n) => n.id === Number(body.nasId));
    if (!nas) fail('Choose a NAS request.');
    mustBeOpenNas(nas);
    r.nasId = nas.id;
    if (!nas.requestId) nas.requestId = r.id;
    if (!r.project) r.project = nas.project;
    audit('NAS_LINKED', 'request', r.id, `NAS# ${nas.number}`);
    commit();
    return { ok: true };
  }

  function moveSubjects({ params, body }) {
    const r = getRequest(params[0]);
    const to = text(body.to, 10);
    const ids = new Set((body.subjectIds || []).map(Number));
    const subjects = subjectsOf(r).filter((s) => ids.has(s.id));
    if (subjects.length === 0) fail('Select at least one MHL number.');
    const doneBy = String(body.doneBy ?? '').trim().toUpperCase();
    if (doneBy && !/^[A-Z]{2,4}$/.test(doneBy)) fail('Who did the work: their initials, two to four letters.');
    // A recut the investigator asked for (open question 112): sent back to Microtomy with the number of extra slides,
    // which are charged (HP004002) when it moves on from Microtomy again. A recut for the lab's own reasons is not.
    const recut = body.recut ? Math.round(Number(body.recut.slides)) : 0;
    if (body.recut) {
      if (to !== 'MICRO') fail('An investigator\'s recut sends MHL numbers back to Microtomy.');
      if (!(recut >= 1 && recut <= 50)) fail('Say how many extra slides the investigator asked for (1 to 50 a block).');
      if (r.status !== 'Open') fail(`Request ${r.number} is ${r.status.toLowerCase()}; make a follow-on request for the investigator's recut, so it is charged.`);
      if (r.chargeType !== 'C') fail(`Request ${r.number} is not charged (charge type ${r.chargeType}), so an investigator's recut on it would not be charged.`);
      const out = ihcLeftOutIds(r);
      const leftOut = subjects.filter((s) => out.has(s.id));
      if (leftOut.length) fail(`${leftOut.map((s) => s.phl).join(', ')} ${leftOut.length === 1 ? 'is' : 'are'} left out on the IHC worksheet; put ${leftOut.length === 1 ? 'it' : 'them'} back first.`);
      const notBack = subjects.filter((s) => !(AREA_ORDER.indexOf(s.area) > AREA_ORDER.indexOf('MICRO')));
      if (notBack.length) fail(`${notBack.map((s) => s.phl).join(', ')} ${notBack.length === 1 ? 'has' : 'have'} not been past Microtomy, so ${notBack.length === 1 ? 'it is' : 'they are'} not a recut.`);
    }
    let moved = 0;
    for (const s of subjects) {
      if (!move(s, to, text(body.note, 200) || (recut ? `Investigator's recut: ${recut} extra slide${recut === 1 ? '' : 's'}` : ''), { doneBy, recut: !!recut })) continue;
      moved++;
      if (recut) (s.recuts ||= []).push({ slides: recut, at: clock.now(), by: by(), chargeId: null });
    }
    if (moved) audit('SUBJECTS_MOVED', 'request', r.id, `${moved} to ${AREAS.find((a) => a.code === to)?.name || to}${recut ? ` for the investigator's recut (${recut} extra slides each)` : ''}${doneBy && doneBy !== by() ? `, work done by ${doneBy}` : ''}`);
    commit();
    // The charges the moves made for the work done (Trim, Embed, Microtomy, Stain): see chargeWork.
    return { moved, work: workSummary() };
  }

  function completeRequest({ params, body }) {
    const r = getRequest(params[0]);
    if (r.status !== 'Open') fail(`Request ${r.number} is ${r.status}; only open requests can be completed.`);
    const date = body.date || clock.today();
    if (!isDate(date)) fail('The completion date is not valid.');
    if (date < r.received) fail('The completion date is before the received date.');
    if (date > clock.today()) fail('The completion date cannot be in the future.');
    const open = subjectsOf(r).filter((s) => !TERMINAL_AREAS.includes(s.area)).map((s) => s.phl);
    if (open.length) fail(`Request ${r.number} cannot be completed: ${open.slice(0, 8).join(', ')}${open.length > 8 ? ` and ${open.length - 8} more` : ''} not yet complete.`);
    r.status = 'Complete'; r.completed = date;
    audit('REQUEST_COMPLETED', 'request', r.id, date);
    commit();
    return { ok: true };
  }

  // Pathologist labor (PA001004) is only for time beyond reading the slides (consults, image analysis, special scoring),
  // so a hand-entered one says what it was for (the lab, December 2026: open question 22).
  const NOTE_NEEDED = { PA001004: 'Say what the pathologist time was for (a consult, special scoring, image analysis or cytology review).' };
  function addCharge({ params, body }) {
    const r = getRequest(params[0]);
    const want = NOTE_NEEDED[text(body.code, 10).toUpperCase()];
    if (want && !text(body.note)) fail(want);
    const c = newCharge(r, { section: body.section, code: body.code, date: body.date, units: body.units, note: body.note, subjectId: body.subjectId || null });
    audit('CHARGE_ADDED', 'request', r.id, `${c.code} x ${c.units} = ${c.amount.toFixed(2)}`);
    commit();
    // Typed by hand after the samples moving on have charged the same code: say so, in case it is the same work twice.
    const auto = chargesOf(r).filter((x) => x.workSection && x.status !== 'VOID' && x.sourceType !== 'ADJUSTMENT' && x.code === c.code && (c.subjectId == null || x.subjectId === c.subjectId));
    const warning = auto.length ? `${c.code} was already charged on ${r.number} as its MHL numbers moved on (${auto.length} line${auto.length === 1 ? '' : 's'}, ${R.sumMoney(auto.map((x) => x.units))} units). Check this is not the same work charged twice; void one if it is.` : '';
    return { charge: chargeView(c), warning };
  }

  function editCharge({ params, body }) {
    const c = getCharge(params[0]);
    if (c.status !== 'PENDING') fail('Only pending charges can be edited. Return it to pending first.');
    if (c.sourceType === 'ADJUSTMENT') fail('Adjustments cannot be edited; void it and add a new adjustment.');
    const units = body.units == null ? c.units : Number(body.units);
    R.validateUnits(units);
    const note = body.note == null ? c.note : text(body.note);
    if (codeInfo(c.code)?.requiresDescription && !note) fail(`${c.code} needs a description of the work.`);
    if (NOTE_NEEDED[c.code] && !note) fail(NOTE_NEEDED[c.code]);
    c.units = units; c.note = note; c.amount = R.amount(units, c.unitPrice);
    audit('CHARGE_EDITED', 'request', c.requestId, `${c.code} now x ${units}`);
    commit();
    return { charge: chargeView(c) };
  }

  function approveCharge({ params }) {
    const c = getCharge(params[0]);
    if (c.status !== 'PENDING') fail(`Only pending charges can be approved (this one is ${c.status.toLowerCase()}).`);
    c.status = 'APPROVED'; c.approvedBy = by(); c.approvedAt = clock.now();
    audit('CHARGE_APPROVED', 'request', c.requestId, c.code);
    commit();
    return { charge: chargeView(c) };
  }

  function returnCharge({ params }) {
    const c = getCharge(params[0]);
    if (c.status !== 'APPROVED') fail('Only approved charges can be returned to pending.');
    c.status = 'PENDING'; c.approvedBy = null; c.approvedAt = null;
    audit('CHARGE_RETURNED', 'request', c.requestId, c.code);
    commit();
    return { charge: chargeView(c) };
  }

  function voidCharge({ params, body }) {
    const c = getCharge(params[0]);
    if (c.status === 'RELEASED') fail('Released charges cannot be voided. Add an adjustment instead.');
    if (c.status === 'VOID') fail('This charge is already void.');
    c.status = 'VOID'; c.voidReason = text(body.reason, 300);
    audit('CHARGE_VOIDED', 'request', c.requestId, `${c.code}${c.voidReason ? `: ${c.voidReason}` : ''}`);
    commit();
    return { charge: chargeView(c) };
  }

  function adjustCharge({ params, body }) {
    const c = getCharge(params[0]);
    if (c.status !== 'RELEASED') fail('Only released charges are adjusted. Edit or void the charge instead.');
    const delta = Number(body.unitsDelta);
    if (!delta || Math.abs(Math.round(delta * 100) - delta * 100) > 1e-9) fail('Enter a non-zero change in units, with at most two decimals.');
    const reason = text(body.reason, 300);
    if (!reason) fail('An adjustment needs a reason.');
    const prior = state.charges.filter((x) => x.adjustsId === c.id && x.status !== 'VOID').reduce((a, x) => a + x.units, 0);
    if (c.units + prior + delta < 0) fail('The adjustments would reverse more units than were charged.');
    const adj = {
      ...c, id: nextId(), units: delta, amount: R.amount(delta, c.unitPrice), date: clock.today(), note: reason, status: 'PENDING',
      sourceType: 'ADJUSTMENT', adjustsId: c.id, batchId: null, enteredBy: by(), enteredAt: clock.now(), approvedBy: null, approvedAt: null,
    };
    state.charges.push(adj);
    audit('CHARGE_ADJUSTED', 'request', c.requestId, `${c.code} ${delta > 0 ? '+' : ''}${delta}: ${reason}`);
    commit();
    return { charge: chargeView(adj) };
  }

  function approvePending({ params }) {
    const r = getRequest(params[0]);
    const pending = chargesOf(r).filter((c) => c.status === 'PENDING');
    for (const c of pending) { c.status = 'APPROVED'; c.approvedBy = by(); c.approvedAt = clock.now(); }
    if (pending.length) audit('CHARGES_APPROVED', 'request', r.id, `${pending.length} charges`);
    commit();
    return { approved: pending.length };
  }

  function review({ params, body }) {
    const r = getRequest(params[0]);
    const outcome = body.outcome === 'CORRECTIONS_NEEDED' ? 'CORRECTIONS_NEEDED' : 'OK';
    const rv = { id: nextId(), requestId: r.id, by: by(), at: clock.now(), date: clock.today(), outcome, comment: text(body.comment, 500) };
    state.reviews.push(rv);
    audit('BILLING_REVIEWED', 'request', r.id, outcome === 'OK' ? 'Billing QC: OK' : `Billing QC: corrections needed. ${rv.comment}`);
    commit();
    return { review: rv };
  }

  // ---------- billing ----------
  function billingQueue() {
    const rows = [];
    for (const r of state.requests) {
      const cs = chargesOf(r);
      const pending = cs.filter((c) => c.status === 'PENDING');
      const approved = cs.filter((c) => c.status === 'APPROVED');
      if (!pending.length && !approved.length) continue;
      rows.push({
        id: r.id, number: r.number, pi: piName(r.pi), status: r.status,
        pending: { count: pending.length, amount: R.sumMoney(pending.map((c) => c.amount)) },
        approved: { count: approved.length, amount: R.sumMoney(approved.map((c) => c.amount)) },
        lastReview: state.reviews.filter((v) => v.requestId === r.id).at(-1) || null,
      });
    }
    return { requests: rows.sort((a, b) => b.pending.count - a.pending.count || a.number.localeCompare(b.number)) };
  }

  // A batch takes the approved charges of the lab's requests, whatever their codes: there is one lab for requests (HP)
  // since the pathology lab stopped making its own, and pathology codes (PA001002, PA001004) go in the HP batch, as
  // PHL.exe has billed them since 2022.
  function eligible(lab, start, end) {
    if (lab !== 'HP') fail('Billing batches are for the MHL lab (HP): the pathology lab no longer makes requests of its own, so pathology charges go in the HP batch.');
    if (!isDate(start) || !isDate(end)) fail('Enter a valid billing period.');
    if (end < start) fail('The billing period ends before it starts.');
    const batch = { lab, periodStart: start, periodEnd: end };
    const labOf = new Map(state.requests.map((r) => [r.id, r.lab]));
    return state.charges.filter((c) => R.isEligible(batch, { ...c, lab: labOf.get(c.requestId) || 'HP' }));
  }

  function extractLines(lines) {
    return lines.map((c) => {
      const r = state.requests.find((x) => x.id === c.requestId);
      return { requestNumber: r.number, lab: r.lab, project: r.project, investigator: piName(r.pi), nas: nasOf(r)?.number || null, code: c.code, units: c.units };
    });
  }

  // Two requests that the extract would show with the same trans ID (lab letter + last five characters).
  function transIdWarnings(records, lines) {
    const byTrans = new Map();
    for (const l of extractLines(lines)) {
      const k = transIdOf(l.lab, l.requestNumber);
      byTrans.set(k, new Set([...(byTrans.get(k) || []), l.requestNumber]));
    }
    return [...byTrans].filter(([, nums]) => nums.size > 1).map(([k, nums]) => `${[...nums].sort().join(' and ')} both appear as ${k} in the extract (the lab letter and the last five characters). Release one of them in another period, or tell C&SS which is which.`);
  }

  // Requests whose project number is not in the Costpoint form the extract's center number is cut from (25X0012345.01
  // gives X0012345.0): NAS requests imported from NAS's open work may carry NCI-F's dotted project IDs, or none.
  function projectWarnings(lines) {
    const out = [];
    for (const rid of new Set(lines.map((c) => c.requestId))) {
      const r = state.requests.find((x) => x.id === rid);
      if (!r.project) out.push(`${r.number} has no project number, so its center number in the extract is blank.`);
      else if (!/^\d{2}[A-Z]\d{7}\.\d{2}$/i.test(r.project)) out.push(`${r.number}'s project number ${r.project} is not in the Costpoint form (25X0012345.01), so its center number in the extract would be “${R.centerNo(r.project)}”. Ask C&SS how this project should appear before releasing.`);
    }
    return out;
  }

  function billingPreview({ query }) {
    const lines = eligible(text(query.lab, 4), query.start, query.end);
    const records = R.rpt080Records(extractLines(lines), query.end);
    return {
      lines: lines.map(chargeView).map((c) => ({ ...c, requestNumber: state.requests.find((r) => r.id === c.requestId).number })),
      total: R.sumMoney(lines.map((c) => c.amount)), records, file: R.rpt080Write(records), warnings: [...transIdWarnings(records, lines), ...projectWarnings(lines)],
    };
  }

  function releaseBatch({ body }) {
    const lab = text(body.lab, 4);
    const lines = eligible(lab, body.start, body.end);
    if (!lines.length) fail('There are no approved charges for this lab and period. Approve charges in the billing QC queue first.');
    const records = R.rpt080Records(extractLines(lines), body.end);
    let fileName = `${lab}${body.end.slice(2, 4)}${body.end.slice(5, 7)}${body.end.slice(8, 10)}.txt`;
    let k = 2;
    while (state.batches.some((b) => b.fileName === fileName)) fileName = fileName.replace(/(-\d+)?\.txt$/, `-${k++}.txt`);
    const batch = {
      id: nextId(), lab, periodStart: body.start, periodEnd: body.end, status: 'RELEASED', releasedBy: by(), releasedAt: clock.now(),
      lineIds: lines.map((c) => c.id), lineCount: lines.length, total: R.sumMoney(lines.map((c) => c.amount)), fileName, file: R.rpt080Write(records),
    };
    for (const c of lines) { c.status = 'RELEASED'; c.batchId = batch.id; }
    state.batches.push(batch);
    audit('BATCH_RELEASED', 'batch', batch.id, `${fileName}: ${lines.length} lines, ${batch.total.toFixed(2)}`);
    for (const rid of new Set(lines.map((c) => c.requestId))) audit('CHARGES_RELEASED', 'request', rid, `Billing batch ${fileName}`);
    commit();
    return { batch: { ...batch, file: undefined } };
  }

  function listBatches() {
    return { batches: state.batches.map(({ file, lineIds, ...b }) => b).sort((a, b) => b.releasedAt.localeCompare(a.releasedAt)) };
  }

  function batchFile({ params }) {
    const b = state.batches.find((x) => x.id === Number(params[0]));
    if (!b) throw new HttpError(404, 'Billing batch not found.');
    return { __file: { name: b.fileName, type: 'text/plain; charset=utf-8', content: b.file } };
  }

  function getPriceList() {
    return { name: priceList.name, pricingFrom: state.settings.pricingFrom, sections: priceList.sections, items: priceList.items };
  }

  // ---------- studies ----------
  function protocolIds({ protocolId, necropsyProtocolId, trimProtocolId }) {
    const nec = necProtocol(necropsyProtocolId ?? protocolId) || firstUsable(state.protocols.necropsy);
    const trim = trimProtocolId === '' || trimProtocolId === 0 ? null : (trimProtocol(trimProtocolId ?? protocolId) || (trimProtocolId == null ? firstUsable(state.protocols.trim) : null));
    if (!nec) fail('There is no necropsy protocol. Add one under Necropsy > Protocols.');
    if (nec.obsolete) fail(`The necropsy protocol "${nec.name}" is obsolete.`);
    if (trim?.obsolete) fail(`The trim protocol "${trim.name}" is obsolete.`);
    return { necropsyProtocolId: nec.id, trimProtocolId: trim?.id ?? null };
  }

  function insertStudy({ zap, title, pi, acuc, protocolId, necropsyProtocolId, trimProtocolId }) {
    let z = text(zap, 20).toUpperCase().replace(/\s+/g, '');
    if (!z) z = `ZAP${allocate('ZAP', 0, 1) + 2239}`;
    if (!/^ZAP\d{3,6}$/.test(z)) fail('A ZAP number looks like ZAP2240.');
    if (state.studies.some((s) => s.zap === z)) fail(`${z} already exists.`);
    const study = {
      id: nextId(), zap: z, title: text(title, 300) || 'Untitled study', pi: pi || { last: '', first: '', inst: '' }, acuc: text(acuc, 50),
      ...protocolIds({ protocolId, necropsyProtocolId, trimProtocolId }), groups: [], createdOn: clock.today(),
    };
    state.studies.push(study);
    audit('STUDY_CREATED', 'study', study.id, z);
    return study;
  }

  function listStudies() {
    return {
      studies: state.studies.map((s) => {
        const animals = studyAnimals(s);
        return { id: s.id, zap: s.zap, title: s.title, pi: piName(s.pi), protocol: necProtocol(s.necropsyProtocolId)?.name || '', trimProtocol: trimProtocol(s.trimProtocolId)?.name || '', animals: animals.length,
          necropsied: animals.filter((a) => state.necropsies[mat(a)]?.status === 'APPROVED').length, createdOn: s.createdOn };
      }).sort((a, b) => b.zap.localeCompare(a.zap)),
    };
  }

  function createStudy({ body }) {
    const s = insertStudy({ zap: body.zap, title: body.title, pi: { last: text(body.piLast, 100), first: text(body.piFirst, 100), inst: text(body.inst, 200) }, acuc: body.acuc,
      protocolId: body.protocolId, necropsyProtocolId: body.necropsyProtocolId, trimProtocolId: body.trimProtocolId });
    commit();
    return { id: s.id, zap: s.zap };
  }

  function editStudy({ params, body }) {
    const s = getStudy(params[0]);
    if (body.title != null) s.title = text(body.title, 300) || s.title;
    if (body.acuc != null) s.acuc = text(body.acuc, 50);
    const wantNec = body.necropsyProtocolId ?? body.protocolId;
    const wantTrim = body.trimProtocolId !== undefined ? (body.trimProtocolId === '' ? null : body.trimProtocolId) : body.protocolId;
    const changed = (wantNec != null && Number(wantNec) !== s.necropsyProtocolId) || (wantTrim !== undefined && (wantTrim == null ? null : Number(wantTrim)) !== (s.trimProtocolId ?? null));
    if (changed) {   // a study may keep a protocol that has since become obsolete; only a change is checked
      Object.assign(s, protocolIds({ necropsyProtocolId: wantNec ?? s.necropsyProtocolId, trimProtocolId: wantTrim === undefined ? s.trimProtocolId : (wantTrim == null ? '' : wantTrim) }));
    }
    audit('STUDY_EDITED', 'study', s.id, s.zap);
    commit();
    return { ok: true };
  }

  function setGroups({ params, body }) {
    const s = getStudy(params[0]);
    const groups = (body.groups || []).map((g) => ({
      code: text(g.code, 20), name: text(g.name, 100), sex: ['M', 'F', 'U'].includes(g.sex) ? g.sex : '', genotype: text(g.genotype, 100), treatment: text(g.treatment, 200),
    })).filter((g) => g.code);
    const codes = groups.map((g) => g.code.toUpperCase());
    if (new Set(codes).size !== codes.length) fail('Each group needs its own code.');
    const removed = s.groups.filter((g) => !groups.some((x) => x.code === g.code)).map((g) => g.code);
    const inUse = state.subjects.filter((x) => x.studyId === s.id && removed.includes(x.groupCode));
    if (inUse.length) fail(`Group ${inUse[0].groupCode} still has animals assigned. Move them first.`);
    s.groups = groups;
    if (s.controlGroup && !groups.some((g) => g.code === s.controlGroup)) delete s.controlGroup;
    audit('GROUPS_SET', 'study', s.id, groups.map((g) => g.code).join(', '));
    commit();
    return { groups };
  }

  // The control group the study reports compare with (open question 55): chosen on the study, the first group if not.
  const controlOf = (s, keys = s.groups.map((g) => g.code)) => (s.controlGroup && keys.includes(s.controlGroup) ? s.controlGroup : keys.find((k) => k !== '(none)') || null);
  function setControlGroup({ params, body }) {
    const s = getStudy(params[0]);
    const code = text(body.group, 20);
    if (code && !s.groups.some((g) => g.code === code)) fail(`Group ${code} is not one of the study's groups.`);
    if (code && !studyAnimals(s).some((a) => a.groupCode === code)) fail(`Group ${code} has no animals, so it cannot be the control group.`);
    if (code) s.controlGroup = code; else delete s.controlGroup;
    audit('STUDY_CONTROL_GROUP', 'study', s.id, `${s.zap}: control group ${code || `(the first group, ${s.groups[0]?.code || 'none'})`}`);
    commit();
    return { ok: true, controlGroup: controlOf(s) };
  }
  // Dunnett's test of each group's values against the control group's, as p values by group code ('(none)' is not tested).
  function dunnettByGroup(keys, valuesOf, control) {
    const tested = keys.filter((k) => k !== '(none)');
    const ci = tested.indexOf(control);
    if (ci < 0) return {};
    const res = dunnett(tested.map(valuesOf), ci);
    return Object.fromEntries(tested.map((k, i) => [k, res[i] ? res[i].p : null]));
  }

  function editSubject({ params, body }) {
    const row = getSubject(params[0]);
    // The animal's details are kept on its first line and shown on its follow-ons' lines; priority belongs to each request.
    const subj = originOf(row);
    const study = subj.studyId ? state.studies.find((s) => s.id === subj.studyId) : null;
    const detail = ['groupCode', 'sex', 'label', 'dob', 'necropsyDate', 'tissues'].some((k) => body[k] !== undefined);
    if (signedOut(subj) && (rewrites(subj.groupCode, body.groupCode === undefined ? undefined : text(body.groupCode, 20)) || rewrites(subj.sex, body.sex))) fail(amendFirstMsg([subj.phl]));
    if (detail && necropsyStarted(subj) && !mayEditAfterNecropsy()) fail(`Necropsy has started on ${subj.phl}, so only the lab manager or a pathologist may change its details. (In the pilot, choose your role under Settings.)`);
    if (body.groupCode !== undefined) {
      const groups = study ? study.groups : groupsOfRequest(requestOf(subj));
      const typed = text(body.groupCode, 20);
      const g = typed ? groups.find((x) => x.code.toUpperCase() === typed.toUpperCase()) : null;
      if (typed && !g) fail(`Group ${typed} is not defined for this ${study ? 'study' : 'request'}.`);
      subj.groupCode = g?.code || null;
      // A group of one sex fills in an animal's missing sex; a sex already recorded is kept.
      if (g && (g.sex === 'F' || g.sex === 'M') && !subj.sex && body.sex === undefined) subj.sex = g.sex;
    }
    if (body.sex !== undefined) subj.sex = ['M', 'F', 'U'].includes(body.sex) ? body.sex : null;
    if (body.label !== undefined) subj.label = text(body.label, 40) || subj.label;
    if (body.priority !== undefined && ['R', 'P', 'S'].includes(body.priority)) row.priority = body.priority;
    if (body.dob !== undefined) subj.dob = isDate(body.dob) ? body.dob : null;
    // From the animal list, or corrected here (not kept for human samples or organoid lines, like a date of birth).
    if (body.necropsyDate !== undefined) subj.necropsyDate = isDate(body.necropsyDate) && !ANIMALS.phiSpecies(subj.species) ? body.necropsyDate : null;
    if (body.tissues !== undefined) subj.tissues = text(body.tissues, 300);
    syncCopies(subj);
    audit('SUBJECT_EDITED', 'request', row.requestId, `${row.phl}${detail && necropsyStarted(subj) ? ` after necropsy started (${ROLES[state.settings.role]})` : ''}`);
    commit();
    return { subject: row };
  }

  // ---------- groups for a request without a study ----------
  // Animals that come without a necropsy or a ZAP study (slides or blocks submitted for pathology) can still be put in
  // groups, so the pathology summary and reports are by group. The request keeps the groups; a study's requests use the
  // study's groups, which are set on the study page.
  function readGroups(list) {
    const groups = (Array.isArray(list) ? list : []).slice(0, 40).map((g) => ({
      code: text(g?.code, 20), name: text(g?.name, 100), sex: ['M', 'F', 'U'].includes(g?.sex) ? g.sex : '', genotype: text(g?.genotype, 100), treatment: text(g?.treatment, 200),
    })).filter((g) => g.code || g.name || g.genotype || g.treatment);
    if (groups.some((g) => !g.code)) fail('Each group needs a code, such as G1.');
    if (groups.some((g) => ['(none)', 'all'].includes(g.code.toLowerCase()))) fail('"(none)" and "All" are used by the summaries; choose another group code.');
    const codes = groups.map((g) => g.code.toUpperCase());
    if (new Set(codes).size !== codes.length) fail('Each group needs its own code.');
    return groups;
  }

  function requestGroups({ params }) {
    const r = getRequest(params[0]);
    const study = studyOf(r);
    return {
      request: { id: r.id, number: r.number, piName: piName(r.pi), type: REQUEST_TYPES[r.type].name, status: r.status, areas: r.areas, species: SPECIES[r.species]?.name || r.species },
      study: study ? { id: study.id, zap: study.zap, title: study.title } : null, editable: !study && !r.followOf, followOf: r.followOf ? { id: rootOf(r).id, number: rootOf(r).number } : null, groups: groupsOfRequest(r),
      animals: subjectsOf(r).map((s) => ({ id: s.id, phl: s.phl, label: s.label, restricted: !!s.restricted, groupCode: s.groupCode || '', sex: s.sex || '', priority: s.priority,
        strain: s.strain || '', genotype: s.genotype || '', notes: s.notes || '', necropsy: state.necropsies[mat(s)]?.status || null,
        pathology: r.areas.includes('PATHO') ? caseStatus(s) : null, signed: state.pathology[mat(s)]?.status === 'SIGNED' })),
    };
  }

  // Saves the groups and, in the same step, which group (and sex) each animal is. Animals not listed keep theirs.
  function setRequestGroups({ params, body }) {
    const r = getRequest(params[0]);
    const study = studyOf(r);
    if (study) fail(`Request ${r.number} belongs to study ${study.zap}; its groups are set on the study page.`);
    if (r.followOf) fail(`Request ${r.number} is a follow-on to ${rootOf(r).number} and uses its groups; set them on ${rootOf(r).number}.`);
    const groups = readGroups(body.groups);
    const byCode = new Map(groups.map((g) => [g.code.toUpperCase(), g]));
    const subjects = subjectsOf(r);
    const byId = new Map(subjects.map((s) => [s.id, s]));
    const want = new Map();
    for (const a of Array.isArray(body.animals) ? body.animals : []) {
      const s = byId.get(Number(a?.id));
      if (!s) fail('An animal in the list is not on this request.');
      const raw = text(a.groupCode, 20);
      const g = raw ? byCode.get(raw.toUpperCase()) : null;
      if (raw && !g) fail(`${s.phl}: group ${raw} is not one of the request's groups.`);
      want.set(s.id, { groupCode: g?.code || null, sex: a.sex === undefined ? undefined : (['M', 'F', 'U'].includes(a.sex) ? a.sex : null) });
    }
    for (const s of subjects) {
      if (want.has(s.id) || !s.groupCode) continue;
      const g = byCode.get(s.groupCode.toUpperCase());
      if (!g) fail(`${s.phl} is still in group ${s.groupCode}. Move it to another group, or to none, before removing the group.`);
      want.set(s.id, { groupCode: g.code, sex: undefined });
    }
    let changed = 0;
    const locked = []; const amendFirst = [];
    for (const s of subjects) {
      const w = want.get(s.id);
      if (!w) continue;
      const before = `${s.groupCode || ''}|${s.sex || ''}`;
      const isLocked = necropsyStarted(s) && !mayEditAfterNecropsy();
      if (signedOut(s) && (rewrites(s.groupCode, w.groupCode ?? '') || rewrites(s.sex, w.sex))) { amendFirst.push(s.phl); continue; }
      if (isLocked && ((w.groupCode || '').toUpperCase() !== (s.groupCode || '').toUpperCase() || (w.sex !== undefined && (w.sex || '') !== (s.sex || '')))) { locked.push(s.phl); continue; }
      s.groupCode = w.groupCode;
      if (w.sex !== undefined) s.sex = w.sex;
      const g = w.groupCode ? byCode.get(w.groupCode.toUpperCase()) : null;
      if (g && (g.sex === 'F' || g.sex === 'M') && !s.sex && !isLocked) s.sex = g.sex;   // a group of one sex fills in an animal's missing sex
      if (`${s.groupCode || ''}|${s.sex || ''}` !== before) changed++;
    }
    if (amendFirst.length) fail(amendFirstMsg(amendFirst));
    if (locked.length) fail(`Necropsy has started on ${locked.join(', ')}, so only the lab manager or a pathologist may change ${locked.length === 1 ? 'its' : 'their'} group or sex. (In the pilot, choose your role under Settings.)`);
    const was = (r.groups || []).map((g) => g.code).join(', ');
    const now = groups.map((g) => g.code).join(', ');
    r.groups = groups;
    for (const s of subjects) syncCopies(s);   // the animals' lines on follow-ons show the same groups
    audit('REQUEST_GROUPS_SET', 'request', r.id, `${r.number}: groups ${now || 'none'}${was !== now ? ` (were ${was || 'none'})` : ''}; ${changed} animal${changed === 1 ? '' : 's'} changed`);
    commit();
    return { groups, changed };
  }

  function studyDetail({ params }) {
    const s = getStudy(params[0]);
    const protocol = studyProtocol(s);
    const animals = studyAnimals(s).sort((a, b) => a.phl.localeCompare(b.phl));
    const nx = animals.map((a) => ({ a, n: state.necropsies[mat(a)] }));
    const approved = nx.filter(({ n }) => n?.status === 'APPROVED');
    const groupName = (code) => s.groups.find((g) => g.code === code)?.name || '';
    const groupKeys = [...s.groups.map((g) => g.code), ...(animals.some((a) => !a.groupCode) ? ['(none)'] : [])];
    const keyOf = (a) => a.groupCode || '(none)';

    const control = controlOf(s, groupKeys.filter((k) => animals.some((a) => keyOf(a) === k)));
    const series = (label, unit, pick) => {
      const points = approved.map(({ a, n }) => ({ phl: a.phl, label: a.label, group: keyOf(a), sex: a.sex || 'U', value: pick(n) }))
        .filter((p) => typeof p.value === 'number' && Number.isFinite(p.value));
      if (!points.length) return null;
      const valuesOf = (code) => points.filter((p) => p.group === code).map((p) => p.value);
      const ps = dunnettByGroup(groupKeys, valuesOf, control);
      const groups = groupKeys.map((code) => {
        const d = describe(valuesOf(code));
        return { code, name: groupName(code), n: d.n, mean: sig(d.mean), sd: sig(d.sd), ciLow: sig(d.ciLow), ciHigh: sig(d.ciHigh), p: ps[code] ?? null };
      }).filter((g) => g.n > 0);
      return { label, unit, groups, points };
    };
    const weighed = protocol.organs.filter((o) => o.weigh).map((o) => o.organ);
    const organW = (n, organ) => n.organs.find((o) => o.organ === organ && !o.notCollected)?.weight ?? null;
    const absolute = [series('Body weight', 'g', (n) => n.bodyWeight), ...weighed.map((o) => series(o, 'g', (n) => organW(n, o)))].filter(Boolean);
    const relative = weighed.map((o) => series(o, '% of body weight', (n) => {
      const w = organW(n, o);
      return w != null && n.bodyWeight ? (w / n.bodyWeight) * 100 : null;
    })).filter(Boolean);

    // Gross findings incidence: animals with a finding of that morphology in that organ, by group.
    const incidence = new Map();
    for (const { a, n } of approved)
      for (const o of n.organs)
        for (const f of o.findings) {
          const key = `${o.organ}|${f.morphology}`;
          if (!incidence.has(key)) incidence.set(key, { organ: o.organ, morphology: f.morphology, byGroup: {} });
          const row = incidence.get(key);
          (row.byGroup[keyOf(a)] ||= new Set()).add(a.id);
        }
    const examined = Object.fromEntries(groupKeys.map((g) => [g, approved.filter(({ a }) => keyOf(a) === g).length]));
    const incidenceRows = [...incidence.values()].map((r) => ({ ...r, byGroup: Object.fromEntries(Object.entries(r.byGroup).map(([g, set]) => [g, set.size])) }))
      .sort((x, y) => x.organ.localeCompare(y.organ) || x.morphology.localeCompare(y.morphology));

    // The study's requests, its follow-ons too (their lines are not listed as animals: they are the same animals).
    const reqIds = new Set(animals.map((a) => a.requestId));
    const requests = state.requests.filter((r) => reqIds.has(r.id) || (r.followOf && reqIds.has(r.followOf))).sort((x, y) => x.id - y.id).map((r) => ({ id: r.id, number: r.number }));
    return {
      study: { ...s, piName: piName(s.pi), protocolName: protocol.name, trimProtocolName: protocol.trimName }, protocol, requests, groupKeys, examined, control,
      animals: nx.map(({ a, n }) => ({ id: a.id, phl: a.phl, label: a.label, groupCode: a.groupCode, sex: a.sex, priority: a.priority, area: a.area,
        requestId: a.requestId, necropsy: n?.status || null, necropsyDate: n?.date || null, bodyWeight: n?.bodyWeight ?? null })),
      absolute, relative, incidence: incidenceRows,
    };
  }

  function studyCsv({ params }) {
    const s = getStudy(params[0]);
    const protocol = studyProtocol(s);
    const weighed = protocol.organs.filter((o) => o.weigh).map((o) => o.organ);
    const esc = csvEsc;
    const header = ['MHL', 'Animal', 'Group', 'Sex', 'Necropsy status', 'Necropsy date', 'Body weight (g)', ...weighed.map((o) => `${o} (g)`), 'Gross findings'];
    const rows = studyAnimals(s).sort((a, b) => a.phl.localeCompare(b.phl)).map((a) => {
      const n = state.necropsies[mat(a)];
      const findings = n ? n.organs.flatMap((o) => o.findings.map((f) => `${o.organ}: ${findingText(f)}`)).join('; ') : '';
      return [a.phl, a.label, a.groupCode, a.sex, n?.status || 'Not started', n?.date, n?.bodyWeight,
        ...weighed.map((o) => n?.organs.find((x) => x.organ === o && !x.notCollected)?.weight ?? ''), findings];
    });
    const csv = [header, ...rows].map((r) => r.map(esc).join(',')).join('\r\n') + '\r\n';
    return { __file: { name: `${s.zap}-animal-data.csv`, type: 'text/csv; charset=utf-8', content: csv } };
  }

  // ---------- necropsy ----------
  function findingText(f) {
    const size = f.sizeMm ? `${f.sizeMm} mm` : '';
    const qty = f.qty && f.qty > 1 ? `${f.qty}` : '';
    const parts = [f.site, [qty, f.morphology].filter(Boolean).join(' '), f.shape, f.color, f.consistency, size].filter(Boolean);
    const fix = f.fixation?.length ? ` (${f.fixation.join(', ')})` : '';
    return parts.join(', ') + fix + (f.notes ? `. ${f.notes}` : '');
  }

  function blankNecropsy(subject) {
    const study = subject.studyId ? state.studies.find((s) => s.id === subject.studyId) : null;
    const protocol = studyProtocol(study, subject.sex || '');
    return {
      subjectId: mat(subject), status: 'DRAFT', protocolId: protocol.necropsyId, necropsyProtocolId: protocol.necropsyId, trimProtocolId: protocol.trimId,
      date: clock.today(), prosector: by(), fate: lists().fates[0],
      condition: lists().conditions[0], physicalId: lists().physicalIds[0], matchesCageCard: false, bodyWeight: null, partial: false,
      organs: protocol.organs.map((o) => ({ organ: o.organ, weigh: o.weigh, weight: null, block: o.block === '' ? null : (/^\d+$/.test(o.block) ? Number(o.block) : o.block),
        notCollected: false, findings: [], fixative: o.fixative || '', freeze: o.freeze || '', measure: !!o.measure, instructions: o.description || '' })),
      observations: '', perfusion: protocol.perfusion || '',
      // The protocol's collections tick the matching charges: blood taken (CBC, chemistry, other) and biohazard disposal.
      extras: Object.fromEntries(NECROPSY_EXTRAS.map((e) => [e.key, e.kind === 'count' ? 0
        : (e.key === 'bloodCollection' && PROT.takesBlood(protocol.collections)) || (e.key === 'biohazard' && !!protocol.collections?.biohazard)])),
      approvedBy: null, approvedAt: null, chargeIds: [], history: [],
    };
  }

  function necropsyWorklist() {
    const rows = [];
    for (const r of state.requests.filter((x) => x.status === 'Open' && x.areas.includes('NECRO'))) {
      const study = studyOf(r);
      // An animal on two open requests with Necropsy (a first request and a follow-on) is listed once, on the first.
      const subjects = subjectsOf(r).filter((s) => necropsyLineOf(s) === s);
      const todo = subjects.filter((s) => state.necropsies[mat(s)]?.status !== 'APPROVED');
      if (!todo.length) continue;
      rows.push({
        requestId: r.id, number: r.number, pi: piName(r.pi), zap: study?.zap || null, studyId: study?.id || null, studyTitle: study?.title || '',
        subjects: todo.map((s) => ({ id: s.id, phl: s.phl, label: s.label, groupCode: s.groupCode, sex: s.sex, priority: s.priority, area: s.area, status: state.necropsies[mat(s)]?.status || null })),
        done: subjects.length - todo.length, total: subjects.length,
      });
    }
    return { requests: rows };
  }

  // The line an animal's (single, shared) necropsy is recorded on: of its lines on open requests that include Necropsy,
  // the first; if none is open, the first that includes it; if none does, its first line. Its charges go to that line's
  // request, so they are paid from the NAS request that ordered the necropsy.
  function necropsyLineOf(s) {
    const rows = animalRows(s);
    if (rows.length === 1) return s;
    const withNecro = rows.filter((x) => requestOf(x)?.areas.includes('NECRO'));
    const open = withNecro.filter((x) => requestOf(x).status === 'Open');
    return (open.length ? open : withNecro.length ? withNecro : [rows[0]]).sort((a, b) => a.requestId - b.requestId)[0];
  }
  function mustBeNecropsyLine(subject) {
    const line = necropsyLineOf(subject);
    if (line !== subject) fail(`${subject.phl} is on more than one request; record its necropsy on ${requestOf(line).number}${requestOf(subject).areas.includes('NECRO') ? ', where it was ordered first' : `, which includes necropsy (${requestOf(subject).number} does not)`}.`);
  }

  function getNecropsy({ params }) {
    const subject = getSubject(params[0]);
    const request = state.requests.find((r) => r.id === subject.requestId);
    const study = studyOf(request);
    const n = state.necropsies[mat(subject)] || blankNecropsy(subject);
    const siblings = subjectsOf(request);
    const i = siblings.findIndex((s) => s.id === subject.id);
    return {
      necropsy: n, subject, request: { id: request.id, number: request.number, piName: piName(request.pi), chargeType: request.chargeType, areas: request.areas },
      study: study ? { id: study.id, zap: study.zap, title: study.title, groups: study.groups } : null, groups: groupsOfRequest(request),
      protocol: necropsyProtocolOf(n, subject), prevId: siblings[i - 1]?.id || null, nextId: siblings[i + 1]?.id || null,
      charges: n.chargeIds.map((id) => state.charges.find((c) => c.id === id)).filter(Boolean).map(chargeView),
    };
  }

  function cleanNecropsy(subject, input, existing) {
    const base = existing || blankNecropsy(subject);
    const positive = (v, label) => {
      const x = num(v);
      if (x == null) return null;
      if (!Number.isFinite(x) || x < 0) fail(`${label} must be a positive number.`);
      return x;
    };
    const organs = Array.isArray(input.organs) ? input.organs : base.organs;
    return {
      ...base,
      date: isDate(input.date) ? input.date : base.date,
      prosector: text(input.prosector, 4).toUpperCase() || base.prosector,
      fate: lists().fates.includes(input.fate) ? input.fate : base.fate,
      condition: lists().conditions.includes(input.condition) ? input.condition : base.condition,
      physicalId: lists().physicalIds.includes(input.physicalId) ? input.physicalId : base.physicalId,
      matchesCageCard: input.matchesCageCard == null ? base.matchesCageCard : !!input.matchesCageCard,
      bodyWeight: input.bodyWeight === undefined ? base.bodyWeight : positive(input.bodyWeight, 'Body weight'),
      partial: input.partial == null ? base.partial : !!input.partial,
      perfusion: ['', 'whole', 'lung', 'liver'].includes(input.perfusion) ? input.perfusion : base.perfusion,
      observations: input.observations == null ? base.observations : text(input.observations, 2000),
      extras: Object.fromEntries(NECROPSY_EXTRAS.map((e) => {
        const v = input.extras?.[e.key] ?? base.extras[e.key];
        if (e.kind === 'count') { const c = Number(v) || 0; if (!Number.isInteger(c) || c < 0 || c > 200) fail(`${e.label} must be a whole number.`); return [e.key, c]; }
        return [e.key, !!v];
      })),
      organs: organs.map((o) => ({
        organ: text(o.organ, 60), weigh: !!o.weigh, weight: positive(o.weight, `${o.organ} weight`),
        block: o.block == null || o.block === '' ? null : /^\d+$/.test(String(o.block).trim()) ? Math.max(1, Math.min(999, parseInt(o.block, 10))) : text(o.block, 6).toUpperCase(),
        notCollected: !!o.notCollected, fixative: text(o.fixative, 60), freeze: text(o.freeze, 60), measure: !!o.measure, measurement: text(o.measurement, 60), instructions: text(o.instructions, 300),
        findings: (o.findings || []).map((f) => ({
          id: f.id || nextId(), site: text(f.site, 60), morphology: text(f.morphology, 60), shape: text(f.shape, 40), color: text(f.color, 40),
          consistency: text(f.consistency, 40), qty: f.qty === '' || f.qty == null ? null : Math.max(1, parseInt(f.qty, 10) || 1),
          sizeMm: positive(f.sizeMm, 'Finding size'), fixation: (f.fixation || []).filter((x) => lists().fixation.includes(x)), notes: text(f.notes, 300),
        })),
      })).filter((o) => o.organ),
    };
  }

  function saveNecropsy({ params, body }) {
    const subject = getSubject(params[0]);
    mustBeNecropsyLine(subject);
    const existing = state.necropsies[mat(subject)];
    if (existing?.status === 'APPROVED') fail('This necropsy is approved. Unapprove it (with a reason) before editing.');
    const n = cleanNecropsy(subject, body || {}, existing);
    n.history = [...(existing?.history || []), { at: clock.now(), by: by(), action: 'Saved draft' }].slice(-50);
    state.necropsies[mat(subject)] = n;
    if (subject.area === 'ENTRY') move(subject, 'NECRO', 'Necropsy started');
    commit();
    return getNecropsy({ params });
  }

  function approveNecropsy({ params, body }) {
    const subject = getSubject(params[0]);
    mustBeNecropsyLine(subject);
    const request = state.requests.find((r) => r.id === subject.requestId);
    const existing = state.necropsies[mat(subject)];
    if (existing?.status === 'APPROVED') fail('This necropsy is already approved.');
    const n = cleanNecropsy(subject, body || {}, existing);
    const protocol = necropsyProtocolOf(n, subject);
    const problems = NEC.approvalProblems(n, protocol);
    if (problems.length) fail(`Before approving: ${problems.join('; ')}.`);

    // Work events drive billing: the necropsy and each ticked procedure become pending charges.
    const charges = request.chargeType === 'C'
      ? NEC.approvalCharges(n).map((c) => newCharge(request, { section: c.section, code: c.code, date: n.date, units: c.units, subjectId: subject.id }, 'EVENT', { necropsySubjectId: subject.id }))
      : [];
    n.status = 'APPROVED'; n.approvedBy = by(); n.approvedAt = clock.now(); n.chargeIds = charges.map((c) => c.id);
    n.history = [...n.history, { at: clock.now(), by: by(), action: `Approved; ${charges.length} charges created` }];
    state.necropsies[mat(subject)] = n;
    if (subject.area === 'ENTRY') move(subject, 'NECRO', 'Necropsy');
    move(subject, nextAreaAfter(request, 'NECRO'), 'Necropsy approved');
    // The animal's other lines waiting at Necropsy (on a follow-on that also listed it) move on too: it is necropsied once.
    for (const o of animalRows(subject)) if (o !== subject && o.area === 'NECRO' && requestOf(o)?.status === 'Open') move(o, nextAreaAfter(requestOf(o), 'NECRO'), `Necropsy approved on ${request.number}`);
    audit('NECROPSY_APPROVED', 'request', request.id, `${subject.phl}: ${charges.map((c) => c.code).join(', ') || 'no charges'}`);
    commit();
    return getNecropsy({ params });
  }

  function unapproveNecropsy({ params, body }) {
    const subject = getSubject(params[0]);
    mustBeNecropsyLine(subject);
    const n = state.necropsies[mat(subject)];
    if (n?.status !== 'APPROVED') fail('This necropsy is not approved.');
    const reason = text(body.reason, 300);
    if (!reason) fail('Give a reason for unapproving the necropsy.');
    const linked = n.chargeIds.map((id) => state.charges.find((c) => c.id === id)).filter(Boolean);
    if (linked.some((c) => c.status === 'RELEASED')) fail('Its charges have already been released for billing. Correct them with adjustments in the request\'s charges, then unapprove.');
    if (state.pathology[mat(subject)]?.status === 'SIGNED') fail('The pathology report for this animal is signed out. Amend the pathology report first, then unapprove the necropsy.');
    for (const c of linked) if (c.status !== 'VOID') { c.status = 'VOID'; c.voidReason = `Necropsy unapproved: ${reason}`; }
    n.status = 'DRAFT'; n.approvedBy = null; n.approvedAt = null; n.chargeIds = [];
    n.history = [...n.history, { at: clock.now(), by: by(), action: `Unapproved: ${reason}` }];
    move(subject, 'NECRO', `Necropsy unapproved: ${reason}`);
    audit('NECROPSY_UNAPPROVED', 'request', subject.requestId, `${subject.phl}: ${reason}`);
    commit();
    return getNecropsy({ params });
  }

  // ---------- pathology ----------
  // One case per MHL number, like Zaphod's tblPathologyHeaders: tissues (from the approved necropsy, or added by the
  // pathologist for submitted material), diagnoses per tissue, gross-to-microscopic correlation, cause of death,
  // a comment, sign-out (which creates the pathology charges) and amendments that keep the earlier versions.
  const RESULT_KEYS = PATH.RESULTS.map(([k]) => k);
  const isPaired = (organ) => state.library.organs.some((o) => o.paired && o.name === organ) || PATH.PAIRED.has(organ);
  const needsNecropsy = (r) => r.areas.includes('NECRO');
  const necropsyDone = (subject) => state.necropsies[mat(subject)]?.status === 'APPROVED';
  const requestOf = (subject) => state.requests.find((r) => r.id === subject.requestId);

  function grossFindingsOf(subject) {
    const n = state.necropsies[mat(subject)];
    if (n?.status !== 'APPROVED') return [];
    return n.organs.flatMap((o) => o.findings.map((f) => ({ id: f.id, organ: o.organ, block: o.block, text: findingText(f) })));
  }

  function waitingReason(subject) {
    const r = requestOf(subject);
    if (!r.areas.includes('PATHO')) return 'This request does not include pathology. Add a pathology review to the request first.';
    // On a follow-on, the animal's necropsy may have been ordered on its first request: pathology still starts from it.
    const necropsyOrdered = needsNecropsy(r) || animalRows(subject).some((x) => requestOf(x)?.areas.includes('NECRO'));
    if (necropsyOrdered && !necropsyDone(subject)) return 'The necropsy for this animal is not approved yet. Pathology starts from the approved necropsy.';
    return null;
  }

  function blankCase(subject) {
    const n = state.necropsies[mat(subject)];
    const fromNecropsy = n?.status === 'APPROVED';
    return {
      subjectId: mat(subject), status: 'DRAFT', version: 1, pathologist: state.pathAssign[mat(subject)] || by(),
      tissues: fromNecropsy ? n.organs.map((o, i) => ({ id: `n${i + 1}`, organ: o.organ, block: o.block == null ? null : String(o.block), fromNecropsy: true,
        result: o.notCollected ? 'NOT_PRESENT' : 'PENDING', diagnoses: [], comment: '', recut: false, recutNote: '' })) : [],
      grossNoCorrelate: {}, causeOfDeath: { kind: fromNecropsy && n.fate === 'Scheduled euthanasia' ? 'NA' : '', dxId: null, comment: '' },
      comment: '', stainScores: [], extraQuarterHours: 0, extraTimeNote: '', startedAt: null, updatedAt: null, signedBy: null, signedAt: null,
      chargeIds: [], history: [], versions: [], amendments: [],
    };
  }

  function cleanCase(subject, input, base) {
    const gross = new Set(grossFindingsOf(subject).map((g) => g.id));
    const pick = (v, list) => (list.includes(v) ? v : '');
    const tissues = (Array.isArray(input.tissues) ? input.tissues : base.tissues).slice(0, 120).map((t) => {
      const organ = text(t.organ, 60);
      const diagnoses = (Array.isArray(t.diagnoses) ? t.diagnoses : []).slice(0, 30).map((dx) => {
        const term = text(dx.term, 120);
        const known = PATH.findDiagnosis(term, state.library.diagnoses);
        const neoplasm = known ? known.neoplasm : !!dx.neoplasm;
        return {
          id: text(dx.id, 20) || `d${nextId()}`, term: known ? known.term : term, inDictionary: !!known, neoplasm, modifier: text(dx.modifier, 120),
          distribution: pick(dx.distribution, PATH.DISTRIBUTION), laterality: isPaired(organ) ? pick(dx.laterality, PATH.LATERALITY) : '',
          severity: neoplasm ? '' : pick(String(dx.severity ?? ''), PATH.SEVERITY.map(([k]) => k)),
          behavior: neoplasm ? pick(dx.behavior, PATH.BEHAVIOR) : '', origin: neoplasm ? (pick(dx.origin, PATH.ORIGIN) || 'Primary') : '',
          correlates: (Array.isArray(dx.correlates) ? dx.correlates : []).map(Number).filter((id) => gross.has(id)), comment: text(dx.comment, 300),
        };
      });
      let result = RESULT_KEYS.includes(t.result) ? t.result : 'PENDING';
      if (diagnoses.length) result = 'LESIONS';
      return { id: text(t.id, 20) || `t${nextId()}`, organ, block: t.block == null || t.block === '' ? null : text(t.block, 12), fromNecropsy: !!t.fromNecropsy,
        result, diagnoses, comment: text(t.comment, 500), recut: !!t.recut, recutNote: text(t.recutNote, 200) };
    }).filter((t) => t.organ);
    const dxIds = new Set(tissues.flatMap((t) => t.diagnoses.map((x) => x.id)));
    const cod = input.causeOfDeath || base.causeOfDeath || {};
    const qh = parseInt(input.extraQuarterHours ?? base.extraQuarterHours, 10) || 0;
    if (qh < 0 || qh > 40) fail('Additional pathologist time must be between 0 and 40 quarter hours.');
    const ini = text(input.pathologist ?? base.pathologist, 4).toUpperCase();
    // IHC scores (open question 26): stain, tissue (optional), method and score; a score that does not fit its method is refused.
    const stainScores = (Array.isArray(input.stainScores) ? input.stainScores : base.stainScores || []).slice(0, 60).map((x) => {
      const method = PATH.SCORE_METHODS.some(([k]) => k === x?.method) ? x.method : 'H_SCORE';
      const stain = text(x?.stain, 80);
      const read = PATH.readScore(method, x?.score);
      if (read.problem) fail(`${stain || 'IHC score'}: ${read.problem}.`);
      return { id: text(x?.id, 20) || `s${nextId()}`, stain, tissue: text(x?.tissue, 60), method, score: read.score, comment: text(x?.comment, 300) };
    }).filter((x) => x.stain || x.score);
    if (stainScores.some((x) => !x.stain)) fail('Each IHC score needs the stain it is for.');
    return {
      ...base, tissues, pathologist: /^[A-Z]{2,4}$/.test(ini) ? ini : by(),
      grossNoCorrelate: Object.fromEntries(Object.entries(input.grossNoCorrelate || base.grossNoCorrelate || {}).filter(([id, v]) => v === true && gross.has(Number(id)))),
      causeOfDeath: { kind: ['', 'NA', 'UNDETERMINED', 'DIAGNOSIS'].includes(cod.kind) ? cod.kind : '', dxId: dxIds.has(cod.dxId) ? cod.dxId : null, comment: text(cod.comment, 2000) },
      comment: input.comment === undefined ? base.comment : text(input.comment, 4000), stainScores,
      extraQuarterHours: qh, extraTimeNote: text(input.extraTimeNote ?? base.extraTimeNote, 200),
    };
  }

  const needCauseOfDeath = (subject) => ['Found dead', 'Moribund euthanasia'].includes(state.necropsies[mat(subject)]?.fate) && necropsyDone(subject);
  const caseStatus = (subject) => {
    const c = state.pathology[mat(subject)];
    if (c) return c.status === 'SIGNED' ? 'SIGNED' : 'DRAFT';
    return waitingReason(subject) ? 'WAITING' : 'NOT_STARTED';
  };

  function pathologyWorklist({ query }) {
    const mine = query.mine === '1';
    const rows = [];
    for (const r of state.requests.filter((x) => x.status === 'Open' && x.areas.includes('PATHO'))) {
      const study = studyOf(r);
      const subjects = subjectsOf(r).map((s) => ({
        id: s.id, phl: s.phl, label: s.label, groupCode: s.groupCode, sex: s.sex, priority: s.priority, area: s.area, status: caseStatus(s),
        assigned: state.pathology[mat(s)]?.pathologist || state.pathAssign[mat(s)] || null, version: state.pathology[mat(s)]?.version || null,
        slidesReady: AREA_ORDER.indexOf(s.area) >= AREA_ORDER.indexOf('PATHO'),
      })).filter((s) => !mine || s.assigned === by());
      if (!subjects.length) continue;
      rows.push({
        requestId: r.id, number: r.number, type: REQUEST_TYPES[r.type].name, pi: piName(r.pi), due: r.due, zap: study?.zap || null, studyId: study?.id || null,
        studyTitle: study?.title || '', subjects, signed: subjects.filter((s) => s.status === 'SIGNED').length,
        groups: groupsOfRequest(r).length, groupsEditable: !study && !r.followOf,
      });
    }
    // Requests with cases a pathologist can read come first; then STAT; then by due date.
    const actionable = (r) => Number(r.subjects.some((s) => s.status === 'NOT_STARTED' || s.status === 'DRAFT'));
    const stat = (r) => Number(r.subjects.some((s) => s.priority === 'S' && s.status !== 'SIGNED'));
    rows.sort((a, b) => actionable(b) - actionable(a) || stat(b) - stat(a) || (a.due || '').localeCompare(b.due || ''));
    const recuts = [];
    for (const [sid, c] of Object.entries(state.pathology)) for (const t of c.tissues) if (t.recut) {
      const first = state.subjects.find((x) => x.id === Number(sid));
      const s = first ? workRowOf(first) : null;   // the animal's line on its newest open request (a follow-on, say)
      if (s) recuts.push({ subjectId: s.id, phl: s.phl, organ: t.organ, block: t.block, note: t.recutNote, requestNumber: requestOf(s).number, status: c.status });
    }
    return { requests: rows, recuts, me: by() };
  }

  // The stains ordered for the animal on any of its requests (the first and its follow-ons), offered when scoring.
  function stainChoicesOf(subject) {
    const reqs = new Set(animalRows(subject).map((x) => x.requestId));
    const names = new Set();
    for (const r of state.requests) {
      if (!reqs.has(r.id) || !r.webRequestId) continue;
      const w = state.ihcRequests.find((x) => x.id === r.webRequestId);
      for (const st of w?.stains || []) { const n = st.snapshot?.name || st.newAntibody?.name; if (n) names.add(n); }
    }
    return [...names].sort();
  }

  function getCase({ params }) {
    const subject = getSubject(params[0]);
    const request = requestOf(subject);
    const study = studyOf(request);
    const existing = state.pathology[mat(subject)];
    const c = existing || blankCase(subject);
    const nec = state.necropsies[mat(subject)];
    const siblings = subjectsOf(request);
    const i = siblings.findIndex((s) => s.id === subject.id);
    const gross = grossFindingsOf(subject);
    return {
      case: c, saved: !!existing, subject, waiting: existing ? null : waitingReason(subject),
      request: { id: request.id, number: request.number, piName: piName(request.pi), type: REQUEST_TYPES[request.type].name, chargeType: request.chargeType, areas: request.areas },
      study: study ? { id: study.id, zap: study.zap, title: study.title, groups: study.groups } : null,
      groups: groupsOfRequest(request), groupsEditable: !study,
      necropsy: nec?.status === 'APPROVED' ? { date: nec.date, fate: nec.fate, condition: nec.condition, bodyWeight: nec.bodyWeight, prosector: nec.prosector, observations: nec.observations } : null,
      grossFindings: gross, needCauseOfDeath: needCauseOfDeath(subject),
      problems: PATH.signOutProblems(c, { grossFindings: gross, needCauseOfDeath: needCauseOfDeath(subject) }),
      slides: PATH.slidesRead(c), prevId: siblings[i - 1]?.id || null, nextId: siblings[i + 1]?.id || null,
      stainChoices: stainChoicesOf(subject), scoreMethods: PATH.SCORE_METHODS, intensities: PATH.INTENSITIES,
      charges: c.chargeIds.map((id) => state.charges.find((x) => x.id === id)).filter(Boolean).map(chargeView),
    };
  }

  function saveCase({ params, body }) {
    const subject = getSubject(params[0]);
    const existing = state.pathology[mat(subject)];
    if (existing?.status === 'SIGNED') fail('This report is signed out. Amend it (with a reason) before editing.');
    if (!existing) { const why = waitingReason(subject); if (why) fail(why); }
    const c = cleanCase(subject, body || {}, existing || blankCase(subject));
    c.startedAt ||= clock.now(); c.updatedAt = clock.now();
    c.history = [...(c.history || []), { at: clock.now(), by: by(), action: 'Saved draft' }].slice(-60);
    state.pathology[mat(subject)] = c;
    commit();
    return getCase({ params });
  }

  function signOutCase({ params, body }) {
    const subject = getSubject(params[0]);
    const request = requestOf(subject);
    const existing = state.pathology[mat(subject)];
    if (existing?.status === 'SIGNED') fail('This report is already signed out.');
    if (!existing) { const why = waitingReason(subject); if (why) fail(why); }
    const c = cleanCase(subject, body || {}, existing || blankCase(subject));
    const problems = PATH.signOutProblems(c, { grossFindings: grossFindingsOf(subject), needCauseOfDeath: needCauseOfDeath(subject) });
    if (problems.length) fail(`Before signing out: ${problems.join('; ')}.`);

    // The work drives billing: one PA001002 per glass slide read, plus any extra pathologist time.
    // After an amendment, only slides or time beyond what was already billed are charged.
    // A case shared with another request of the animal (a first request and its follow-on) keeps that request's charges too:
    // they are not voided by an amendment here, and count as billed.
    const kept = c.chargeIds.map((id) => state.charges.find((x) => x.id === id)).filter((x) => x && (x.status === 'RELEASED' || (x.status !== 'VOID' && x.requestId !== request.id)));
    const billed = (code) => kept.filter((x) => x.code === code).reduce((a, x) => a + x.units, 0)
      + state.charges.filter((x) => x.adjustsId && kept.some((k) => k.id === x.adjustsId) && x.code === code && x.status !== 'VOID').reduce((a, x) => a + x.units, 0);
    const slides = PATH.slidesRead(c);
    const created = request.chargeType === 'C'
      ? PATH.signOutCharges({ slides, extraQuarterHours: c.extraQuarterHours, extraTimeNote: c.extraTimeNote, billedSlides: billed('PA001002'), billedQuarterHours: billed('PA001004'), version: c.version })
        .map((x) => newCharge(request, { section: x.section, code: x.code, units: x.units, note: x.note, subjectId: subject.id }, 'EVENT', { pathologySubjectId: subject.id }))
      : [];
    const now = clock.now();
    c.status = 'SIGNED'; c.signedBy = by(); c.signedAt = now; c.updatedAt = now;
    c.chargeIds = [...kept.map((x) => x.id), ...created.map((x) => x.id)];
    c.versions = [...(c.versions || []), { version: c.version, signedBy: c.signedBy, signedAt: now, tissues: structuredClone(c.tissues), causeOfDeath: { ...c.causeOfDeath }, comment: c.comment, stainScores: structuredClone(c.stainScores || []) }];
    c.history = [...(c.history || []), { at: now, by: by(), action: `Signed out${c.version > 1 ? ` (version ${c.version})` : ''}; ${slides} slide${slides === 1 ? '' : 's'}; ${created.length} charge${created.length === 1 ? '' : 's'} created` }];
    state.pathology[mat(subject)] = c;
    if (!TERMINAL_AREAS.includes(subject.area)) move(subject, nextAreaAfter(request, 'PATHO'), 'Pathology signed out', { via: 'signout', through: slides > 0 });
    const dxCount = c.tissues.reduce((a, t) => a + t.diagnoses.length, 0);
    audit('PATHOLOGY_SIGNED', 'request', request.id, `${subject.phl}: v${c.version}, ${slides} slides, ${dxCount} diagnoses${created.length ? `, ${created.map((x) => `${x.code} x ${x.units}`).join(', ')}` : ''}`);
    commit();
    return getCase({ params });
  }

  function amendCase({ params, body }) {
    const subject = getSubject(params[0]);
    const c = state.pathology[mat(subject)];
    if (c?.status !== 'SIGNED') fail('Only a signed-out report can be amended.');
    const reason = text(body.reason, 300);
    if (!reason) fail('Give a reason for amending the report. It appears on the amended report.');
    for (const id of c.chargeIds) {
      const ch = state.charges.find((x) => x.id === id);
      if (ch && !['RELEASED', 'VOID'].includes(ch.status) && ch.requestId === subject.requestId) { ch.status = 'VOID'; ch.voidReason = `Pathology report amended: ${reason}`; }
    }
    c.status = 'DRAFT'; c.version += 1; c.signedBy = null; c.signedAt = null;
    c.amendments = [...(c.amendments || []), { version: c.version, at: clock.now(), by: by(), reason }];
    c.history = [...c.history, { at: clock.now(), by: by(), action: `Reopened for amendment (version ${c.version}): ${reason}` }];
    move(subject, 'PATHO', `Pathology report being amended: ${reason}`, { via: 'amend' });
    audit('PATHOLOGY_AMENDED', 'request', subject.requestId, `${subject.phl}: version ${c.version}. ${reason}`);
    commit();
    return getCase({ params });
  }

  // Image analysis by a pathologist on a request's slides (open question 5): PA001004, one per 6 slides by default; the
  // pathologist can charge a different number of units for the work actually done, with a note.
  function imageAnalysisCharge({ params, body }) {
    const r = getRequest(params[0]);
    if (r.status === 'Cancelled') fail(`Request ${r.number} is cancelled.`);
    if (r.chargeType !== 'C') fail(`Request ${r.number} is not charged (charge type ${r.chargeType}).`);
    const pathologist = String(body.pathologist ?? '').trim().toUpperCase() || by();
    if (!/^[A-Z]{2,4}$/.test(pathologist)) fail('The pathologist who did the analysis: initials, two to four letters.');
    const slides = Number(body.slides);
    if (!Number.isInteger(slides) || slides < 1 || slides > 2000) fail('Enter the number of slides analyzed (a whole number).');
    const units = body.units === undefined || body.units === '' || body.units === null ? PATH.reviewUnits(slides) : Number(body.units);
    if (!Number.isInteger(units) || units < 1 || units > 400) fail('Units are a whole number from 1 to 400.');
    const note = text(body.note, 200);
    const c = newCharge(r, { section: 'PATH', code: PATH.REVIEW_CODE, units, date: clock.today(),
      note: `Image analysis, ${slides} slide${slides === 1 ? '' : 's'}${units !== PATH.reviewUnits(slides) ? ` (${units} unit${units === 1 ? '' : 's'} charged, not the usual ${PATH.reviewUnits(slides)})` : ''}${note ? `: ${note}` : ''}` },
      'EVENT', { review: 'IMAGE_ANALYSIS', reviewSlides: slides, doneBy: pathologist });
    audit('IMAGE_ANALYSIS_CHARGED', 'request', r.id, `${r.number}: ${slides} slides by ${pathologist}, ${c.code} x ${c.units}${note ? `. ${note}` : ''}`);
    commit();
    return { charge: chargeView(c) };
  }

  // Cytology review (open question 32): PA001004, one per 6 cytology slides signed out on the request. The request
  // counts the cytology slides it has charged for (cytologySlides), and each sign-out charges the units its new slides
  // bring (six one-slide reports make one unit); a report amended to more slides adds the difference. Charges voided or
  // adjusted by billing stay that way, and reports signed before this rule are not charged after the fact.
  function chargeCytologyReview(request, c) {
    const add = Math.max(0, (c.slides || 1) - (c.countedSlides || 0));
    if (!add) return { charge: null, why: '' };
    if (request.chargeType !== 'C') return { charge: null, why: `not charged: request ${request.number} is not charged (charge type ${request.chargeType})` };
    if (request.status === 'Cancelled') return { charge: null, why: `not charged: request ${request.number} is cancelled` };
    const before = request.cytologySlides || 0;
    const units = PATH.reviewUnits(before + add) - PATH.reviewUnits(before);
    request.cytologySlides = before + add;
    c.countedSlides = (c.countedSlides || 0) + add;
    if (!units) return { charge: null, why: `${request.cytologySlides} cytology slide${request.cytologySlides === 1 ? '' : 's'} on the request: within the unit already charged` };
    return { charge: newCharge(request, { section: 'PATH', code: PATH.REVIEW_CODE, units, date: clock.today(), subjectId: c.subjectId,
      note: `Cytology review: ${request.cytologySlides} cytology slide${request.cytologySlides === 1 ? '' : 's'} on the request (one unit per ${PATH.SLIDES_PER_REVIEW_UNIT})` }, 'EVENT', { review: 'CYTOLOGY' }), why: '' };
  }

  function assignPathologist({ body }) {
    const ini = text(body.pathologist, 4).toUpperCase();
    if (ini && !/^[A-Z]{2,4}$/.test(ini)) fail('Pathologist initials are two to four letters.');
    const subjects = (body.subjectIds || []).map(Number).map((id) => state.subjects.find((s) => s.id === id)).filter(Boolean);
    if (!subjects.length) fail('Choose at least one case.');
    for (const s of subjects) {
      if (ini) state.pathAssign[mat(s)] = ini; else delete state.pathAssign[mat(s)];
      const c = state.pathology[mat(s)];
      if (c && c.status === 'DRAFT' && ini) c.pathologist = ini;
    }
    for (const rid of new Set(subjects.map((s) => s.requestId))) audit('PATHOLOGIST_ASSIGNED', 'request', rid, `${subjects.filter((s) => s.requestId === rid).length} cases to ${ini || 'nobody'}`);
    commit();
    return { assigned: subjects.length };
  }

  const statDays = (days) => Math.max(1, Math.ceil(days / 2));
  // A request's due date, changed by hand (a STAT agreed with the investigator, say), with the reason kept.
  function setDue({ params, body }) {
    const r = getRequest(params[0]);
    if (r.status !== 'Open') fail(`Request ${r.number} is ${r.status.toLowerCase()}.`);
    if (!isDate(body.due)) fail('Enter the due date.');
    if (body.due < r.received) fail('The due date cannot be before the request was received.');
    if (body.due === r.due) return { ok: true, changed: 0 };
    const reason = text(body.reason, 200);
    audit('REQUEST_DUE_CHANGED', 'request', r.id, `${r.number}: due ${r.due} → ${body.due}${reason ? `. ${reason}` : ''}`);
    r.due = body.due;
    commit();
    return { ok: true, changed: 1 };
  }

  // The team member assigned to a request: the contact printed on its tracking sheet (open question 43).
  function assignRequest({ params, body }) {
    const r = getRequest(params[0]);
    if (r.status === 'Cancelled') fail(`Request ${r.number} is cancelled.`);
    const to = initialsOf(body.to);
    if ((r.assignedTo || '') === to) return { ok: true, changed: 0 };
    Object.assign(r, { assignedTo: to || null, assignedBy: by(), assignedAt: clock.now() });
    audit(to ? 'REQUEST_ASSIGNED' : 'REQUEST_UNASSIGNED', 'request', r.id, to ? `${r.number} assigned to ${to}` : `${r.number} unassigned`);
    commit();
    return { ok: true, changed: 1 };
  }

  function addPathologyArea({ params }) {
    const r = getRequest(params[0]);
    if (r.areas.includes('PATHO')) fail(`Request ${r.number} already includes pathology.`);
    if (r.status !== 'Open') fail('Only open requests can have pathology added.');
    r.areas = AREA_ORDER.filter((a) => a === 'PATHO' || r.areas.includes(a));
    audit('PATHOLOGY_ADDED', 'request', r.id, 'Pathology review added to the request');
    commit();
    return { ok: true };
  }

  // A request's necropsies, for its Necropsy tab.
  function requestNecropsy({ params }) {
    const r = getRequest(params[0]);
    const study = studyOf(r);
    const animals = subjectsOf(r).map((s) => {
      const n = state.necropsies[mat(s)];
      const organs = n ? n.organs : [];
      return { id: s.id, phl: s.phl, label: s.label, groupCode: s.groupCode, sex: s.sex, priority: s.priority, status: n?.status || null, date: n?.date || null,
        prosector: n?.prosector || '', fate: n?.fate || '', bodyWeight: n?.bodyWeight ?? null, organsTotal: organs.length, organsCollected: organs.filter((o) => !o.notCollected).length,
        findings: organs.reduce((k, o) => k + o.findings.length, 0) };
    });
    return { animals, approved: animals.filter((a) => a.status === 'APPROVED').length, drafts: animals.filter((a) => a.status === 'DRAFT').length,
      groups: animals.some((a) => a.groupCode), protocol: study ? studyProtocol(study).name : '' };
  }

  // Everything a printed necropsy or pathology report for one animal needs.
  // The antibodies used on these animals, for the reports investigators get (open question 60): each antibody on an IHC
  // order of theirs that is done (and on which the animal was not left out), with the clone, maker, catalog number and
  // dilution as ordered (the stain's snapshot) and the RRID the catalog has now, ready for a methods section. A multiplex
  // lists its protocols (as they are in the catalog); an antibody the investigator supplied is listed without an RRID.
  // RNAscope probes and kits (TUNEL, beta-gal) are not antibodies, so they are left out.
  const NOT_ANTIBODY = new Set(['RNAscope', 'TUNEL', 'β-gal']);
  function antibodiesUsed(subjects) {
    const lines = subjects.flatMap((s) => animalRows(s));
    const out = new Map();
    const add = (key, row) => { if (!out.has(key)) out.set(key, row); };
    const fromAssay = (p, live) => {
      if (!p || NOT_ANTIBODY.has(p.kind)) return null;
      const host = p.host && p.host !== 'Not applicable' ? p.host : '';
      return { name: p.name, target: live?.target && live.target !== 'N/A' ? live.target : '', clone: p.clone && !/^n\/?a$/i.test(p.clone) ? p.clone : '', host,
        manufacturer: p.manufacturer || '', catalog: p.catalog || '', rrid: live && OUT.hasRrid(live) ? live.rrid : live?.rrid === 'N/A' ? 'N/A' : '', dilution: p.dilution || '' };
    };
    for (const r of state.requests) {
      if (!r.webRequestId || r.status === 'Cancelled') continue;
      const mine = lines.filter((x) => x.requestId === r.id);
      if (!mine.length) continue;
      const w = state.ihcRequests.find((x) => x.id === r.webRequestId);
      if (!w || w.status !== 'Accepted' || (w.workStatus || 'Not started') !== 'Done') continue;
      const left = ihcLeftOutIds(r);
      if (mine.every((x) => left.has(x.id))) continue;
      for (const st of w.stains || []) {
        if (st.newAntibody) {
          const n = st.newAntibody;
          add(`new:${n.name}|${n.catalog}`, { name: n.name, target: '', clone: n.clone || '', host: n.host || '', manufacturer: n.manufacturer || '', catalog: n.catalog || '', rrid: '', dilution: '', supplied: !!n.supplied });
          continue;
        }
        const live = st.assayId ? assayById(st.assayId) : null;
        const snap = st.snapshot || live;
        if (Array.isArray(snap?.components) && snap.components.length) {
          for (const id of snap.components) { const c = assayById(id); const row = fromAssay(c, c); if (row) add(`a:${id}`, row); }
        } else { const row = fromAssay(snap, live); if (row) add(`a:${st.assayId}`, row); }
      }
    }
    return [...out.values()].sort((x, y) => x.name.localeCompare(y.name));
  }

  function animalReport({ params }, opts = {}) {
    const subject = getSubject(params[0]);
    const request = requestOf(subject);
    const study = studyOf(request);
    const group = groupsOfRequest(request).find((g) => g.code === subject.groupCode) || null;
    const n = state.necropsies[mat(subject)];
    const c = state.pathology[mat(subject)] || null;
    const necropsy = n ? {
      status: n.status, date: n.date, prosector: n.prosector, fate: n.fate, condition: n.condition, physicalId: n.physicalId, matchesCageCard: n.matchesCageCard,
      bodyWeight: n.bodyWeight, partial: n.partial, perfusion: n.perfusion, observations: n.observations, approvedBy: n.approvedBy, approvedAt: n.approvedAt,
      protocol: necropsyProtocolOf(n, subject).name,
      organs: n.organs.map((o) => ({ organ: o.organ, block: o.block, notCollected: o.notCollected, weight: o.weigh ? o.weight : null,
        relative: o.weigh && o.weight > 0 && n.bodyWeight > 0 ? Math.round((o.weight / n.bodyWeight) * 100000) / 1000 : null,
        findings: o.findings.map((f) => ({ id: f.id, text: findingText(f) })) })),
    } : null;
    let pathology = null;
    if (c) {
      const gross = grossFindingsOf(subject);
      const dxById = new Map(c.tissues.flatMap((t) => t.diagnoses.map((x) => [x.id, { ...x, organ: t.organ }])));
      const cod = c.causeOfDeath || {};
      pathology = {
        status: c.status, version: c.version, pathologist: c.pathologist, signedBy: c.signedBy, signedAt: c.signedAt, amendments: c.amendments || [],
        previous: (c.versions || []).filter((v) => v.version < c.version || c.status !== 'SIGNED').map((v) => ({ version: v.version, signedBy: v.signedBy, signedAt: v.signedAt })),
        tissues: c.tissues.map((t) => ({ organ: t.organ, block: t.block, result: t.result, comment: t.comment, diagnoses: t.diagnoses.map((x) => ({ text: PATH.dxText(x), neoplasm: x.neoplasm, comment: x.comment })) })),
        correlation: gross.map((g) => {
          const dx = c.tissues.flatMap((t) => t.diagnoses.map((x) => ({ ...x, organ: t.organ }))).filter((x) => (x.correlates || []).includes(g.id));
          return { organ: g.organ, gross: g.text, micro: dx.length ? dx.map((x) => `${x.organ}: ${PATH.dxText(x)}`).join('; ') : c.grossNoCorrelate?.[g.id] ? 'No microscopic correlate' : 'Not yet correlated' };
        }),
        causeOfDeath: cod.kind === 'NA' ? 'Not applicable (scheduled euthanasia)' : cod.kind === 'UNDETERMINED' ? 'Undetermined' : cod.kind === 'DIAGNOSIS' && dxById.get(cod.dxId) ? `${dxById.get(cod.dxId).organ}: ${PATH.dxText(dxById.get(cod.dxId))}` : '',
        causeOfDeathComment: cod.comment, comment: c.comment, slides: PATH.slidesRead(c),
        stainScores: (c.stainScores || []).filter((x) => x.score).map((x) => ({ stain: x.stain, tissue: x.tissue, method: x.method, score: x.score, text: PATH.scoreText(x), comment: x.comment })),
        antibodies: opts.noAntibodies ? [] : antibodiesUsed([subject]),
      };
    }
    return {
      subject: { id: subject.id, phl: subject.phl, label: subject.label, sex: subject.sex, species: SPECIES[subject.species]?.name || subject.species, groupCode: subject.groupCode, restricted: subject.restricted, dob: subject.dob || null,
        strain: subject.strain || '', genotype: subject.genotype || '', age: subject.age || '', cage: subject.cage || '', notes: subject.notes || '' },
      request: { id: request.id, number: request.number, piName: piName(request.pi), inst: request.pi.inst, type: REQUEST_TYPES[request.type].name, received: request.received },
      study: study ? { id: study.id, zap: study.zap, title: study.title, acuc: study.acuc } : null, group, necropsy, pathology, printedAt: clock.now(), printedBy: by(),
    };
  }

  function pathologySummaryFor(subjects, groupKeys, keyOf) {
    const signed = subjects.filter((s) => state.pathology[mat(s)]?.status === 'SIGNED').map((s) => ({ subject: s, groupKey: keyOf(s), c: state.pathology[mat(s)] }));
    const usedKeys = groupKeys.filter((g) => subjects.some((s) => keyOf(s) === g));
    return {
      groupKeys: usedKeys, ...PATH.summarizePathology(signed, usedKeys),
      cases: subjects.map((s) => ({ id: s.id, phl: s.phl, label: s.label, group: keyOf(s), sex: s.sex, status: caseStatus(s), version: state.pathology[mat(s)]?.version || null,
        signedAt: state.pathology[mat(s)]?.signedAt || null, pathologist: state.pathology[mat(s)]?.pathologist || state.pathAssign[mat(s)] || null })),
    };
  }

  function studyPathology({ params }) {
    const s = getStudy(params[0]);
    const animals = studyAnimals(s).sort((a, b) => a.phl.localeCompare(b.phl));
    const keys = [...s.groups.map((g) => g.code), '(none)'];
    return { groups: s.groups, ...pathologySummaryFor(animals, keys, (a) => a.groupCode || '(none)') };
  }

  function requestPathology({ params }) {
    const r = getRequest(params[0]);
    const subjects = subjectsOf(r);
    const study = studyOf(r);
    // By the study's groups; for a request without a study, by its own groups if it has any, otherwise all together.
    if (study) return { groups: study.groups, ...pathologySummaryFor(subjects, [...study.groups.map((g) => g.code), '(none)'], (a) => a.groupCode || '(none)') };
    const groups = groupsOfRequest(r);
    if (!groups.length) return { groups, ...pathologySummaryFor(subjects, ['All'], () => 'All') };
    return { groups, ...pathologySummaryFor(subjects, [...groups.map((g) => g.code), '(none)'], (a) => a.groupCode || '(none)') };
  }

  function pathologyCsv(subjects, name) {
    const esc = csvEsc;
    const header = ['MHL', 'Animal', 'Group', 'Sex', 'Report status', 'Version', 'Signed by', 'Signed', 'Tissue', 'Block', 'Result', 'Diagnosis', 'In dictionary', 'Modifier',
      'Distribution', 'Laterality', 'Severity', 'Neoplasm', 'Behavior', 'Origin', 'Gross findings correlated'];
    const label = Object.fromEntries(PATH.RESULTS);
    const rows = [];
    for (const s of subjects) {
      const c = state.pathology[mat(s)];
      if (!c) continue;
      const gross = new Map(grossFindingsOf(s).map((g) => [g.id, `${g.organ}: ${g.text}`]));
      const base = [s.phl, s.label, s.groupCode, s.sex, c.status === 'SIGNED' ? 'Signed out' : 'Draft', c.version, c.signedBy, c.signedAt];
      for (const t of c.tissues) {
        if (!t.diagnoses.length) rows.push([...base, t.organ, t.block, label[t.result], '', '', '', '', '', '', '', '', '', '', '']);
        for (const x of t.diagnoses) rows.push([...base, t.organ, t.block, label[t.result], x.term, x.inDictionary ? 'yes' : 'no', x.modifier, x.distribution, x.laterality,
          x.severity, x.neoplasm ? 'yes' : 'no', x.behavior, x.origin, (x.correlates || []).map((id) => gross.get(id)).filter(Boolean).join('; ')]);
      }
    }
    const csv = [header, ...rows].map((r) => r.map(esc).join(',')).join('\r\n') + '\r\n';
    return { __file: { name, type: 'text/csv; charset=utf-8', content: csv } };
  }

  // ---------- antibody stock: cost per µL and location ----------
  // From the lab's antibody price sheets (state.antibodyStock.files, merged), matched to each antibody by catalog number
  // and maker; a cost or location typed on a single-antibody assay (stockSet) wins over the sheet.
  const stockMemo = { ref: undefined, rev: -1, entries: [], idx: new Map() };
  function stockData() {
    const s = state.antibodyStock;
    if (stockMemo.ref !== s || stockMemo.rev !== (s?.rev || 0)) {
      const entries = s ? STOCK.mergeStock(s.files) : [];
      Object.assign(stockMemo, { ref: s, rev: s?.rev || 0, entries, idx: STOCK.stockIndex(entries) });
    }
    return stockMemo;
  }
  function stockOfAntibody(ab) {
    const sheet = STOCK.findStock(stockData().idx, ab.catalog, ab.manufacturer);
    const own = ab.assayId ? assayById(ab.assayId) : null;
    const hand = own?.stockSet && STOCK.antibodiesOf(own, assayById).length === 1 ? own.stockSet : null;
    if (!hand) return sheet;
    return { ...(sheet || { antibody: own.name, manufacturer: own.manufacturer, catalog: own.catalog, files: [], costPerUl: null, storage: '', rack: '', location2: '' }),
      // Each field typed wins on its own: a rack typed alone keeps the sheet's temperature.
      ...(hand.costPerUl != null ? { costPerUl: hand.costPerUl } : {}), ...(hand.storage ? { storage: hand.storage } : {}), ...(hand.rack ? { rack: hand.rack } : {}),
      ...(hand.storage || hand.rack ? { location2: '' } : {}), byHand: true };
  }
  // Each antibody in a protocol with its stock (RNAscope probes are not on the antibody sheets).
  function assayStock(a) {
    const abs = STOCK.antibodiesOf(a, assayById).filter(STOCK.isAntibody);
    return abs.map((ab) => ({ name: ab.name, catalog: ab.catalog, manufacturer: ab.manufacturer, assayId: ab.assayId, stock: stockOfAntibody(ab) }));
  }
  function stockShort(a) {
    const list = assayStock(a);
    if (!list.length) return { costPerUl: null, location: '', antibodies: 0, located: 0 };
    if (list.length === 1) { const st = list[0].stock; return { found: !!st, costPerUl: st?.costPerUl ?? null, location: STOCK.fmtLocation(st), location2: st?.location2 || '', storage: st?.storage || '', rack: st?.rack || '', antibodies: 1, located: st?.rack || st?.storage ? 1 : 0 }; }
    const located = list.filter((x) => x.stock?.rack || x.stock?.storage);
    return { costPerUl: null, location: located.map((x) => `${x.name}: ${STOCK.fmtLocation(x.stock)}`).join('; '), antibodies: list.length, located: located.length };
  }

  // What the antibodies of an IHC request use, per stain and antibody, for one slide per block at 150 µL a slide.
  function orderReagents(w, perSlideUl = DEFAULT_PER_SLIDE_UL) {
    const slides = (w.samples || []).filter((x) => !x.leftOut).length;
    const seen = new Map();
    return (w.stains || []).flatMap((s, si) => {
      if (!s.assayId) return [];
      const occ = seen.get(s.assayId) || 0; seen.set(s.assayId, occ + 1);   // the same protocol twice (in DAB and in Red) keeps two keys
      const cur = assayById(s.assayId);
      const base = s.snapshot || cur;
      if (!base) return [];
      const a = { ...base, components: cur?.components || base.components || null };
      // Keyed by the stain's protocol and the antibody's place in it, so removing or reordering stains does not move
      // charges already made onto another antibody.
      return STOCK.reagentUses(a, { slides, perSlideUl, assayById, stockFor: stockOfAntibody }).map((u, ai) => ({ ...u, key: `${s.assayId}-${ai}${occ ? `-${occ + 1}` : ''}`, stain: a.name, stainIndex: si }));
    });
  }
  // The HP009003 line for an IHC draft or request, if antibodies are charged at cost and any has a cost per µL.
  function reagentFor(draft, lookup) {
    if (draft.reagentAtCost === false) return { line: null, uses: [] };
    const slides = (draft.samples || []).filter((x) => !x.leftOut).length;   // blocks left out on the worksheet get no slides
    const uses = (draft.stains || []).flatMap((s) => {
      if (!s.assayId) return [];
      const base = lookup(s.assayId); const cur = assayById(s.assayId);
      if (!base) return [];
      return STOCK.reagentUses({ ...base, components: cur?.components || base.components || null }, { slides, perSlideUl: DEFAULT_PER_SLIDE_UL, assayById, stockFor: stockOfAntibody });
    });
    return { line: STOCK.reagentLine(uses), uses };
  }
  const reagentAssumption = (uses) => {
    const missing = uses.filter((u) => u.cost == null).map((u) => u.name);
    return `Antibodies are charged at cost (${STOCK.REAGENT_CODE}): ${DEFAULT_PER_SLIDE_UL} µL per slide at the catalog dilution for each block and ${STOCK.CONTROL_SLIDES_PER_STAIN} control slide per stain, plus ${STOCK.DEAD_VOLUME_PCT}% dead volume, times the cost per µL on the antibody price sheet.${missing.length ? ` Not included (no cost on file or no dilution): ${[...new Set(missing)].join(', ')}.` : ''}`;
  };

  function stockSummary() {
    const s = state.antibodyStock;
    const { entries, idx } = stockData();
    const matchedKeys = new Set();
    let assaysWith = 0;
    for (const a of state.assays.filter((x) => x.status === 'Active')) {
      let any = false;
      for (const ab of STOCK.antibodiesOf(a, assayById)) { const st = STOCK.findStock(idx, ab.catalog, ab.manufacturer); if (st) { matchedKeys.add(st.key); any = true; } }
      if (any) assaysWith++;
    }
    return {
      files: (s?.files || []).map((f) => ({ name: f.name, importedAt: f.importedAt, importedBy: f.importedBy, rows: f.rows.length, priced: f.rows.filter((r) => r.costPerUl != null).length, located: f.rows.filter((r) => r.storage || r.rack).length })),
      entries: entries.length, priced: entries.filter((e) => e.costPerUl != null).length, located: entries.filter((e) => e.storage || e.rack).length, assaysWithStock: assaysWith,
      unmatched: entries.filter((e) => !matchedKeys.has(e.key)).map((e) => ({ antibody: e.antibody, manufacturer: e.manufacturer, catalog: e.catalog, costPerUl: e.costPerUl, location: STOCK.fmtLocation(e) })),
    };
  }
  // A price sheet read in the browser (or by the converter): it replaces an earlier import of the same file name.
  function importStockFile(name, rowsIn, who = null, at = null) {
    const rows = STOCK.checkRows(rowsIn);
    if (!rows.length) fail('No antibodies with a catalog number were found in that file.');
    state.antibodyStock ||= { files: [], rev: 0 };
    const before = new Map(stockData().entries.map((e) => [e.key, e.costPerUl]));
    state.antibodyStock.files = state.antibodyStock.files.filter((f) => f.name !== name);
    state.antibodyStock.files.push({ name, importedAt: at || clock.now(), importedBy: who || by(), rows });
    state.antibodyStock.rev = (state.antibodyStock.rev || 0) + 1;
    const after = stockData().entries;
    const changed = after.filter((e) => before.has(e.key) && before.get(e.key) !== e.costPerUl).length;
    return { rows: rows.length, priced: rows.filter((r) => r.costPerUl != null).length, located: rows.filter((r) => r.storage || r.rack).length, costChanged: changed, added: after.filter((e) => !before.has(e.key)).length };
  }
  function importStock({ body }) {
    const name = text(body.fileName, 120);
    if (!name) fail('Give the file name.');
    const res = importStockFile(name, body.rows);
    audit('ANTIBODY_STOCK_IMPORTED', 'library', 0, `${name}: ${res.rows} antibodies (${res.priced} with a cost per µL, ${res.located} with a location); ${res.added} new, ${res.costChanged} with a new cost`);
    commit();
    return { ...res, summary: stockSummary() };
  }
  function removeStockFile({ body }) {
    const name = text(body.fileName, 120);
    if (!state.antibodyStock?.files.some((f) => f.name === name)) fail('That file is not imported.');
    state.antibodyStock.files = state.antibodyStock.files.filter((f) => f.name !== name);
    state.antibodyStock.rev = (state.antibodyStock.rev || 0) + 1;
    audit('ANTIBODY_STOCK_REMOVED', 'library', 0, name);
    commit();
    return { summary: stockSummary() };
  }

  // ---------- a multiplex from assays already in the catalog ----------
  function createMultiplex({ body }) {
    const ids = (Array.isArray(body.components) ? body.components : []).map(Number);
    if (ids.length < 2) fail('Choose at least two assays to combine.');
    if (new Set(ids).size !== ids.length) fail('An assay is in the list twice.');
    const comps = ids.map(getAssay);
    for (const c of comps) if (c.status !== 'Active') fail(`${c.name} (#${c.id}) is ${c.status.toLowerCase()} and cannot be used.`);
    const format = IHC.MULTIPLEX_FORMATS.some(([k]) => k === body.format) ? body.format : IHC.suggestFormat(comps);
    const problems = IHC.multiplexProblems(comps, format);
    if (problems.length) fail(problems.join(' '));
    let fluors = [];
    if (IHC.fluorescentFormat(format)) {
      // A dye not given gets the next default, as buildMultiplex would, before checking that no dye is used twice.
      const given = Array.isArray(body.fluors) ? body.fluors : [];
      fluors = comps.map((_, i) => text(given[i], 20) || IHC.OPAL_DYES[i % IHC.OPAL_DYES.length]);
      const bad = fluors.find((f) => f && !IHC.OPAL_DYES.includes(f));
      if (bad) fail(`${bad} is not one of the Opal dyes (${IHC.OPAL_DYES.join(', ')}).`);
      const twice = IHC.repeatedDyes(fluors);
      if (twice.length) fail(`Give each marker its own dye: ${twice.join(' and ')} ${twice.length === 1 ? 'is' : 'are'} chosen twice.`);
    }
    const built = IHC.buildMultiplex(comps, { format, fluors, name: text(body.name, 200) });
    // The same combination with the same dyes is used again rather than added to the catalog twice.
    const same = state.assays.find((x) => x.status === 'Active' && Array.isArray(x.components) && x.multiplexFormat === format && x.components.length === ids.length
      && x.components.every((id, i) => id === ids[i]) && JSON.stringify(x.fluors || null) === JSON.stringify(built.fluors || null));
    // The IHC lead can approve it for ordering as it is built (open question 76).
    const approve = body.approve === true && ['IHC_STAFF', 'LAB_MANAGER'].includes(state.settings.role);
    if (same) {
      if (approve && !same.approvedForOrder) { same.approvedForOrder = { by: by(), at: clock.now(), note: 'approved as it was built again' }; audit('ASSAY_MULTIPLEX_APPROVED', 'assay', same.id, `${same.name}: approved for ordering`); commit(); }
      return { id: same.id, existing: true, assay: assaySummary(same) };
    }
    const a = {
      ...loadAssays({ assays: [{}] })[0], id: Math.max(0, ...state.assays.map((x) => x.id)) + 1, ...built, visibility: 'Internal', result: 'Optimizing', status: 'Active',
      notes: `Built in the LIMS from ${comps.map((c) => `#${c.id} ${c.name}`).join(', ')}. A new combination: the IHC team marks it Works once it is validated.`,
      builtFrom: { by: by(), at: clock.now() }, updatedAt: clock.now(), ...(approve ? { approvedForOrder: { by: by(), at: clock.now(), note: 'approved as it was built' } } : {}),
    };
    for (const c of comps) c.partOf = [...new Set([...(c.partOf || []), a.id])];
    state.assays.push(a);
    audit('ASSAY_MULTIPLEX', 'assay', a.id, `${a.name}: ${IHC.MULTIPLEX_FORMATS.find(([k]) => k === format)[1]}${a.fluors ? ` (${comps.map((c, i) => `${c.name} ${a.fluors[i]}`).join(', ')})` : ''}`);
    commit();
    return { id: a.id, existing: false, assay: assaySummary(a) };
  }

  // ---------- IHC assay catalog ----------
  const KIND_GROUPS = {
    ihc: (a) => a.kind === 'IHC' && a.plex === 1, multiplex: (a) => a.plex > 1, fluorescent: (a) => IHC.isFluorescent(a),
    rnascope: (a) => a.kind === 'RNAscope', other: (a) => a.kind === 'TUNEL' || a.kind === 'β-gal',
  };
  const reviewFlags = (a) => a.flags.filter((f) => f !== 'duplicate');
  const coding = (a) => ({ visibility: a.visibility || 'Public', preferred: !!a.preferred, result: a.result || '', resultLabel: IHC.resultLabel(a.result || '') });
  function assaySummary(a, fit = null) {
    return {
      id: a.id, name: a.name, kind: a.kind, plex: a.plex, kindLabel: IHC.kindLabel(a), dilution: a.dilution, retrieval: a.retrieval, kit: a.kit,
      fixative: a.fixative, species: a.species, speciesTags: a.speciesTags, fixTags: a.fixTags, control: a.control, manufacturer: a.manufacturer,
      catalog: a.catalog, status: a.status, flags: a.flags, list: a.list, isDouble: !!a.components, chromogen: a.chromogen, platform: a.platform,
      antibody: IHC.antibodyInfo(a), ...coding(a), ...(fit ? { fit: IHC.assayFit(a, fit) } : {}), stock: stockShort(a), mix: a.mix || null,
      components: a.components || null, fluors: a.fluors || null, multiplexFormat: a.multiplexFormat || '', approvedForOrder: a.multiplexFormat ? !!a.approvedForOrder : true,
    };
  }
  // Every column, for the Excel download of the catalog.
  function assayFull(a) {
    const ab = IHC.antibodyInfo(a);
    return {
      ...assaySummary(a), digestion: a.digestion, notes: a.notes, updatedAt: a.updatedAt, sourceLine: a.sourceLine,
      clone: a.clone || '', diluent: a.diluent || '', host: a.host || '', clonality: a.clonality || '', cloneShown: ab.several ? 'Several antibodies' : ab.cloneNotApplicable ? 'N/A' : ab.clone,
      hostShown: ab.host, clonalityShown: ab.clonality, isotype: ab.isotype, platformSet: a.platformSet || '', chromogenSet: a.chromogenSet || '',
      target: a.target || '', uniprot: a.uniprot || '', rrid: a.rrid || '', refCount: (a.refs || []).length,
      ...(() => { const st = stockShort(a); return { costPerUl: st.costPerUl, storage: st.antibodies === 1 ? st.storage : '', rack: st.antibodies === 1 ? st.rack : st.location, location2: st.location2 || '' }; })(),
    };
  }

  function listAssays({ query }) {
    const words = text(query.q, 80).toLowerCase().split(/\s+/).filter(Boolean);
    const status = text(query.status, 20) || 'Active';
    const group = KIND_GROUPS[query.kind];
    const fit = query.fitSpecies ? { species: text(query.fitSpecies, 20), fixative: text(query.fitFixative, 40), sampleTypes: text(query.fitTypes, 60).split(',').filter(Boolean) } : null;
    let rows = state.assays.filter((a) => (status === 'all' || a.status === status)
      && (!group || group(a))
      && (!query.species || a.speciesTags.includes(query.species))
      && (!query.fix || a.fixTags.includes(query.fix))
      && (query.issues !== '1' || reviewFlags(a).length)
      && (!query.vis || (a.visibility || 'Public') === query.vis)
      && (query.pref !== '1' || a.preferred)
      && (query.result === undefined || query.result === '' || (query.result === 'none' ? !a.result : a.result === query.result))
      && words.every((w) => (/^#\d+$/.test(w) ? a.id === Number(w.slice(1)) : `${a.name} ${a.catalog} ${a.manufacturer} ${a.kit} ${a.clone || ''} ${a.host || ''} ${a.target || ''} ${a.rrid || ''}`.toLowerCase().includes(w.replace(/^rrid:/, '')))));
    const q = words.join(' ');
    const qre = new RegExp(`^${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^0-9]|$)`);
    // In a search, preferred protocols come first among equally good matches, and ones marked "Did not work" last.
    // Browsing without a search stays in alphabetical order.
    const coded = (a) => (!q && !fit ? 0 : (a.result === 'Failed' ? 20 : 0) + (a.preferred ? 0 : 0.5));
    const rank = (a) => {
      const n = a.name.toLowerCase();
      // "cd8" ranks CD8 and CD8a above CD86.
      const r = !q ? 0 : n === q ? 0 : qre.test(n) ? 1 : n.startsWith(q) ? 2 : n.includes(q) ? 3 : 4;
      return (fit ? r + (IHC.assayFit(a, fit).length ? 10 : 0) : r) + coded(a);
    };
    rows = rows.map((a) => [rank(a), a]).sort((x, y) => x[0] - y[0] || x[1].name.localeCompare(y[1].name, 'en', { sensitivity: 'base' }) || x[1].id - y[1].id).map(([, a]) => a);
    const limit = query.limit === 'all' ? rows.length : Math.max(1, Math.min(1000, Number(query.limit) || 100));
    const view = query.full === '1' ? assayFull : (a) => assaySummary(a, fit);
    return { total: rows.length, assays: rows.slice(0, limit).map(view) };
  }

  // Values already in the catalog, most used first, for the drop-down lists on the assay form.
  function assayChoices() {
    const top = (k, n = 60) => {
      const seen = new Map();
      for (const a of state.assays) {
        const v = String(a[k] || '').trim();
        if (!v || v.length > 120) continue;
        const key = v.toLowerCase();
        const e = seen.get(key) || { v, n: 0 };
        e.n++; seen.set(key, e);
      }
      return [...seen.values()].sort((x, y) => y.n - x.n || x.v.localeCompare(y.v)).slice(0, n).map((e) => e.v);
    };
    const byName = (list) => [...list].sort((x, y) => x.localeCompare(y, 'en', { sensitivity: 'base' }));
    return {
      name: byName(top('name', 400)), dilution: top('dilution', 40), retrieval: top('retrieval', 40), digestion: top('digestion', 30), kit: top('kit', 40),
      control: byName(top('control', 120)), manufacturer: byName(top('manufacturer', 120)), fixative: top('fixative', 30), species: top('species', 30),
      speciesTags: IHC.SPECIES_TAGS, fixTags: IHC.FIXATIVE_TAGS, hosts: IHC.HOSTS_LIST, clonalities: IHC.CLONALITIES, platforms: IHC.PLATFORMS,
      chromogens: IHC.CHROMOGENS, visibility: IHC.VISIBILITY, results: IHC.RESULTS,
      racks: [...new Set(stockData().entries.map((e) => e.rack).filter(Boolean))].sort((x, y) => x.localeCompare(y)),
    };
  }

  function assayDetail({ params }) {
    const a = getAssay(params[0]);
    const usedIn = state.ihcRequests.filter((w) => w.stains.some((s) => s.assayId === a.id))
      .map((w) => ({ id: w.id, number: w.number, status: w.status, submittedOn: w.submittedOn, investigator: piName(w.requester) }));
    return {
      assay: { ...a, kindLabel: IHC.kindLabel(a), antibody: IHC.antibodyInfo(a), ...coding(a), auto: IHC.classify(a) },
      components: (a.components || []).map(assayById).filter(Boolean).map((x) => assaySummary(x)),
      partOf: (a.partOf || []).map(assayById).filter(Boolean).map((x) => assaySummary(x)),
      duplicateOf: a.duplicateOf ? assaySummary(assayById(a.duplicateOf)) : null,
      sameName: state.assays.filter((x) => x.id !== a.id && x.name.toLowerCase() === a.name.toLowerCase()).map((x) => assaySummary(x)),
      usedIn, history: state.audit.filter((x) => x.entity === 'assay' && x.entityId === a.id).slice(-30).reverse(),
      outside: outsideOf(a), stock: assayStock(a), stockSet: a.stockSet || null,
    };
  }

  // The catalog's own columns plus the fields added in the LIMS. Drop-down fields only take the listed values.
  function readAssayFields(body, base = {}) {
    const out = {};
    for (const [k] of IHC.ASSAY_FIELDS) out[k] = body[k] === undefined ? (base[k] ?? '') : text(body[k], k === 'name' ? 200 : 600);
    if (!out.name) fail('An assay needs an antibody name.');
    const pick = (k, allowed, dflt = '') => {
      if (body[k] === undefined) return base[k] ?? dflt;
      const v = text(body[k], 60);
      if (v && !allowed.includes(v)) fail(`${IHC.EXTRA_FIELDS.find(([x]) => x === k)[1]}: choose one of ${allowed.filter(Boolean).join(', ')}.`);
      return v || dflt;
    };
    out.clone = body.clone === undefined ? (base.clone ?? '') : text(body.clone, 60);
    out.diluent = body.diluent === undefined ? (base.diluent ?? '') : text(body.diluent, 120);
    out.host = pick('host', IHC.HOSTS_LIST);
    out.clonality = pick('clonality', IHC.CLONALITIES);
    out.platformSet = pick('platformSet', IHC.PLATFORMS);
    out.chromogenSet = pick('chromogenSet', IHC.CHROMOGENS);
    out.visibility = pick('visibility', IHC.VISIBILITY.map(([k]) => k), 'Public');
    out.result = pick('result', IHC.RESULTS.map(([k]) => k));
    out.preferred = body.preferred === undefined ? !!base.preferred : body.preferred === true || body.preferred === 'true' || body.preferred === 'Yes';
    // Cost per µL and location typed on the assay, for an antibody the price sheets do not have (or have wrong).
    if (body.costPerUl !== undefined || body.storage !== undefined || body.rack !== undefined) {
      const old = base.stockSet || {};
      const cost = body.costPerUl === undefined ? old.costPerUl ?? null : body.costPerUl === '' || body.costPerUl == null ? null : Number(body.costPerUl);
      if (cost != null && !(Number.isFinite(cost) && cost >= 0 && cost <= 10000)) fail('Cost per µL must be a number of dollars from 0 to 10,000.');
      const storage = body.storage === undefined ? old.storage || '' : STOCK.storageOf(body.storage) || (text(body.storage, 20) ? fail('Stored at: give a temperature such as 4°C or -20°C.') : '');
      const rack = body.rack === undefined ? old.rack || '' : text(body.rack, 60);
      out.stockSet = cost == null && !storage && !rack ? null : { costPerUl: cost == null ? null : Math.round(cost * 1e6) / 1e6, storage, rack };
    } else out.stockSet = base.stockSet ?? null;
    return out;
  }
  const EXTRA_KEYS = IHC.EXTRA_FIELDS.map(([k]) => k);
  const shown = (k, v) => (k === 'preferred' ? (v ? 'Yes' : 'No') : k === 'result' ? IHC.resultLabel(v) : k === 'visibility' ? (v === 'Internal' ? 'Not public' : 'Public')
    : (k === 'platformSet' || k === 'chromogenSet') && !v ? 'worked out from the text' : v || '(blank)');

  function addAssay({ body }) {
    const fields = readAssayFields(body);
    const a = {
      ...loadAssays({ assays: [{}] })[0], id: Math.max(0, ...state.assays.map((x) => x.id)) + 1, ...fields, ...IHC.deriveAssay(fields),
      notes: text(body.notes, 1000), updatedAt: clock.now(),
    };
    delete a.speciesOther;
    state.assays.push(a);
    audit('ASSAY_ADDED', 'assay', a.id, a.name);
    commit();
    return { id: a.id };
  }

  function editAssay({ params, body }, opts = {}) {
    const a = getAssay(params[0]);
    const fields = readAssayFields(body, a);
    if (a.components) fields.chromogenSet = '';   // a double stain's chromogen comes from its two protocols
    const changed = [...IHC.ASSAY_FIELDS, ...IHC.EXTRA_FIELDS].filter(([k]) => (EXTRA_KEYS.includes(k) ? shown(k, fields[k]) !== shown(k, a[k]) : fields[k] !== a[k]))
      .map(([k, label]) => (EXTRA_KEYS.includes(k) ? `${label}: ${shown(k, a[k])} → ${shown(k, fields[k])}` : `${label}: ${a[k] || '(blank)'} → ${fields[k] || '(blank)'}`));
    const stockText = (x) => (x ? [x.costPerUl != null ? `$${x.costPerUl}/µL` : '', STOCK.fmtLocation(x)].filter(Boolean).join(', ') : '') || '(from the price sheet)';
    if (JSON.stringify(fields.stockSet || null) !== JSON.stringify(a.stockSet || null)) changed.push(`Cost and location typed: ${stockText(a.stockSet)} → ${stockText(fields.stockSet)}`);
    const notes = body.notes === undefined ? a.notes : text(body.notes, 1000);
    const notesChanged = notes !== a.notes;
    if (!changed.length && !notesChanged) return { id: a.id, changed: 0 };
    const derived = IHC.deriveAssay(fields);
    delete derived.speciesOther;
    // A double stain keeps the kind and plex built from its two protocols; only its tags and a platform set by hand change
    // (the built platform is kept, so clearing the choice restores it).
    if (a.components) {
      a.platformBuilt ??= a.platform;
      Object.assign(a, fields, { speciesTags: derived.speciesTags, fixTags: derived.fixTags, platform: IHC.PLATFORMS.includes(fields.platformSet) ? fields.platformSet : a.platformBuilt, notes, updatedAt: clock.now() });
    } else Object.assign(a, fields, derived, { notes, updatedAt: clock.now() });
    // Editing a repaired field counts as checking it.
    if (fields.dilution !== undefined && changed.some((c) => c.startsWith('Dilution'))) a.flags = a.flags.filter((f) => f !== 'dilution-recovered');
    if (changed.some((c) => c.startsWith('Antibody:'))) a.flags = a.flags.filter((f) => f !== 'name-recovered');
    if (a.species) a.flags = a.flags.filter((f) => f !== 'species-blank');
    if (a.retrieval) a.flags = a.flags.filter((f) => f !== 'retrieval-blank');
    audit('ASSAY_EDITED', 'assay', a.id, `${[...changed, ...(notesChanged ? ['Notes'] : [])].join('; ')}${opts.why || ''}`);
    if (!opts.noCommit) commit();
    return { id: a.id, changed: changed.length };
  }

  function confirmAssay({ params }) {
    const a = getAssay(params[0]);
    const cleared = reviewFlags(a);
    if (!cleared.length) fail('Nothing on this assay is waiting to be checked.');
    a.flags = a.flags.filter((f) => f === 'duplicate');
    a.updatedAt = clock.now();
    audit('ASSAY_CHECKED', 'assay', a.id, `Checked: ${cleared.join(', ')}`);
    commit();
    return { ok: true };
  }

  function setAssayStatus(status) {
    return ({ params, body }) => {
      const a = getAssay(params[0]);
      if (a.status === status) fail(`This assay is already ${status.toLowerCase()}.`);
      const reason = text(body.reason, 300);
      if (status === 'Retired' && !reason) fail('Give a reason for retiring the assay (for example, replaced by a new clone).');
      const was = a.status;
      a.status = status; a.updatedAt = clock.now();
      if (status === 'Active') a.flags = a.flags.filter((f) => f !== 'duplicate');
      audit(status === 'Retired' ? 'ASSAY_RETIRED' : 'ASSAY_RESTORED', 'assay', a.id, `${was} → ${status}${reason ? `: ${reason}` : ''}`);
      commit();
      return { ok: true };
    };
  }

  // ---------- outside IHC sources ----------
  // Links from each assay to the HPA, the Antibody Registry, Antibodypedia, CiteAb, NordiQC and ImmunoQuery; the assay's
  // own identifiers (target gene, UniProt, RRID) that make the links exact; pages staff saved; and the HPA and registry
  // data imported from their download files (see core/outside.mjs for what each source allows).
  const hpaGenes = () => state.outside.hpa.genes;
  const hpaLoaded = () => Object.keys(state.outside.hpa.genes).length > 0;
  // Built once per import (the objects are replaced on import, and on rollback).
  let synCache = { of: null, idx: null }; let regCache = { of: null, idx: null };
  const synonymIndex = () => (synCache.of === state.outside.hpa.genes ? synCache.idx : (synCache = { of: state.outside.hpa.genes, idx: OUT.buildSynonymIndex(state.outside.hpa.genes) }).idx);
  const registryIdx = () => (regCache.of === state.outside.registry.rows ? regCache.idx : (regCache = { of: state.outside.registry.rows, idx: OUT.registryIndex(state.outside.registry.rows) }).idx);
  const hpaGeneOf = (a) => (OUT.hasGene(a) ? hpaGenes()[OUT.geneKey(a.target)] || null : null);
  const targetSuggestions = (a) => (a.target ? [] : OUT.targetCandidates(a, hpaLoaded() ? hpaGenes() : null, hpaLoaded() ? synonymIndex() : null));
  const rridSuggestions = (a) => (a.rrid ? [] : OUT.rridCandidates(a, registryIdx(), hpaGenes()));
  // The registry row behind an RRID the assay already has, for the clone and host the IHC catalog never had columns
  // for. One RRID can be kept under two spellings of its catalog number; the first is the one shown.
  let rridCache = { of: null, map: null };
  const rridMap = () => {
    if (rridCache.of === state.outside.registry.rows) return rridCache.map;
    const map = new Map();
    for (const r of state.outside.registry.rows) if (!map.has(r.rrid)) map.set(r.rrid, r);
    rridCache = { of: state.outside.registry.rows, map };
    return map;
  };
  const registryRowOf = (a) => (OUT.hasRrid(a) ? rridMap().get(a.rrid) || null : null);
  const registryOf = (a) => OUT.registryDetails(registryRowOf(a), IHC.antibodyInfo(a), { hosts: IHC.HOSTS_LIST });
  const importMeta = (m) => (m ? { file: m.file, version: m.version || '', rows: m.rows, count: m.count, importedAt: m.importedAt, by: m.by, capped: !!m.capped, missing: m.missing || [], shipped: !!m.shipped, licence: m.licence || '' } : null);

  function outsideOf(a) {
    const g = hpaGeneOf(a);
    const tissue = OUT.hasGene(a) ? state.outside.hpa.tissueByGene[OUT.geneKey(a.target)] || null : null;
    return {
      single: OUT.singleAntibody(a), target: a.target || '', uniprot: a.uniprot || '', rrid: a.rrid || '', refs: a.refs || [],
      links: OUT.sourceLinks(a, { hpaGene: g }),
      hpa: g || tissue ? { gene: g, tissue, version: state.outside.hpa.summary?.version ?? state.outside.hpa.version, tissueVersion: state.outside.hpa.tissue?.version || '', licence: OUT.HPA_LICENCE,
        notHuman: !a.speciesTags.some((t) => t === 'Human' || t === 'Human xenograft' || t === 'Humanized mouse') } : null,
      hpaLoaded: hpaLoaded(), hpaTissueLoaded: !!state.outside.hpa.tissue, registryLoaded: !!state.outside.registry.import,
      registry: registryOf(a),
      targetSuggestions: targetSuggestions(a), rridSuggestions: rridSuggestions(a),
      targetNotInHpa: OUT.hasGene(a) && hpaLoaded() && !g,
      uniprotFromHpa: !a.uniprot && g?.uniprot?.length ? g.uniprot.join(', ') : '',
    };
  }

  const ID_FIELDS = [['target', 'Target gene', OUT.readGene], ['uniprot', 'UniProt', OUT.readUniprot], ['rrid', 'RRID', OUT.readRrid]];
  function setIdentifiers(a, body, note = '') {
    const changed = [];
    for (const [k, label, read] of ID_FIELDS) {
      if (body[k] === undefined) continue;
      const r = read(text(body[k], 200));
      if (r.error) fail(`${label}: ${r.error}`);
      // A panel's antibodies each have their own gene and RRID, on their single-stain protocols (clearing is allowed).
      if (r.value && !OUT.singleAntibody(a)) fail(`${a.name} uses several antibodies; record the ${label.toLowerCase()} on each single-stain protocol.`);
      if (r.value !== (a[k] || '')) { changed.push(`${label}: ${a[k] || '(blank)'} → ${r.value || '(blank)'}`); a[k] = r.value; }
    }
    if (changed.length) { a.updatedAt = clock.now(); audit('ASSAY_IDS', 'assay', a.id, `${changed.join('; ')}${note}`); }
    return changed.length;
  }
  function saveIdentifiers({ params, body }) {
    const a = getAssay(params[0]);
    const n = setIdentifiers(a, body);
    if (n) commit();
    return { id: a.id, changed: n };
  }

  function addReference({ params, body }) {
    const a = getAssay(params[0]);
    const r = OUT.readReference(body);
    if (r.error) fail(r.error);
    a.refs ||= [];
    if (r.value.url && a.refs.some((x) => x.url === r.value.url)) fail('That page is already saved on this assay.');
    if (a.refs.length >= 30) fail('An assay can keep 30 saved pages; remove one first.');
    const ref = { id: nextId(), ...r.value, savedOn: clock.today(), by: by() };
    a.refs.push(ref);
    a.updatedAt = clock.now();
    audit('ASSAY_REF_ADDED', 'assay', a.id, `${OUT.sourceByKey(ref.source).name}: ${ref.url || ref.note.slice(0, 80)}`);
    commit();
    return { id: ref.id };
  }
  function removeReference({ params }) {
    const a = getAssay(params[0]);
    const i = (a.refs || []).findIndex((x) => x.id === Number(params[1]));
    if (i < 0) throw new HttpError(404, 'Saved page not found.');
    const [ref] = a.refs.splice(i, 1);
    a.updatedAt = clock.now();
    audit('ASSAY_REF_REMOVED', 'assay', a.id, `${OUT.sourceByKey(ref.source)?.name || ref.source}: ${ref.url || ref.note.slice(0, 80)}`);
    commit();
    return { ok: true };
  }

  // Molecular > Outside sources: what each source allows, what has been imported, how much of the catalog is linked, and
  // the suggestions to review in bulk.
  function outsideSummary() {
    const live = state.assays.filter((a) => a.status === 'Active');
    const single = live.filter(OUT.singleAntibody);
    const review = [];
    // The clone and host the registry could still fill in, and where it disagrees with this catalog: counted in one
    // pass, because each assay's registry record is worked out from the assay's own text.
    let registryFills = 0; let registryDiffers = 0;
    for (const a of single) {
      const t = targetSuggestions(a)[0] || null; const r = rridSuggestions(a)[0] || null;
      if (t || r) review.push({ id: a.id, name: a.name, catalog: a.catalog, manufacturer: a.manufacturer, target: a.target || '', rrid: a.rrid || '', targetSuggestion: t, rridSuggestion: r });
      const reg = registryOf(a);
      if (reg?.toFill.length && !reg.notPrimary) registryFills++;
      if (reg?.differs.length) registryDiffers++;
    }
    const h = state.outside.hpa;
    return {
      sources: OUT.SOURCES.map(({ key, name, home, use, access, what, caution }) => ({ key, name, home, use, access, what, caution: caution || '' })),
      hpa: { version: h.version, summary: importMeta(h.summary), tissue: importMeta(h.tissue), genes: Object.keys(h.genes).length, tissueGenes: Object.keys(h.tissueByGene).length, licence: OUT.HPA_LICENCE },
      registry: { import: importMeta(state.outside.registry.import), rows: state.outside.registry.rows.length },
      coverage: { active: live.length, single: single.length, withTarget: single.filter((a) => OUT.hasGene(a)).length, targetNA: single.filter((a) => a.target === 'N/A').length,
        withRrid: single.filter(OUT.hasRrid).length, rridNA: single.filter((a) => a.rrid === 'N/A').length, withRefs: live.filter((a) => (a.refs || []).length).length,
        registryFills, registryDiffers },
      wants: OUT.importWants(state.assays, h.genes),
      review: review.sort((x, y) => x.name.localeCompare(y.name, 'en', { sensitivity: 'base' }) || x.id - y.id),
      storedKb: Math.round(JSON.stringify(state.outside).length / 1024),
    };
  }

  // Imported data comes from the browser: only strings and numbers are kept, without control characters.
  const cleanText = (v, max) => (typeof v === 'string' || typeof v === 'number' ? text(v, max).replace(/[\u0000-\u001f]/g, ' ') : '');
  const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
  // The standalone keeps everything in the browser's storage (about 5 million characters); outside data may use 2 million.
  const OUTSIDE_BUDGET = 2_000_000;
  const checkBudget = () => {
    const n = JSON.stringify(state.outside).length;
    if (n > OUTSIDE_BUDGET) fail(`That would make the imported outside data ${Math.round(n / 1000).toLocaleString('en-US')} thousand characters, more than the pilot can keep (${(OUTSIDE_BUDGET / 1000).toLocaleString('en-US')} thousand). Remove the other import first, or import fewer genes.`);
  };
  const strList = (v, n, max) => (Array.isArray(v) ? v.slice(0, n).map((x) => cleanText(x, max)).filter(Boolean) : []);
  // `opts` is only ever given by the start-up load of the data that ships with the pilot (below); a request cannot set
  // it, so imported data is always marked with where it really came from.
  function importHpa({ body }, opts = {}) {
    const kind = body.kind;
    if (kind !== 'summary' && kind !== 'tissue') fail('Choose proteinatlas.tsv or the normal tissue file (normal_ihc_data.tsv, or normal_tissue.tsv before HPA 26) from the HPA downloads.');
    const list = kind === 'summary' ? body.genes : body.tissue;
    if (!Array.isArray(list)) fail('Nothing was read from the file.');
    const cap = kind === 'summary' ? 1500 : 600;
    if (list.length > cap) fail(`More than ${cap.toLocaleString('en-US')} genes were read; the import keeps only genes the catalog needs. Reload the page and try again.`);
    if (!list.every(isObj)) fail('The file was not read correctly; is this an HPA file?');
    const sym = (v) => { const g = cleanText(v, 30); if (!/^[A-Za-z0-9][A-Za-z0-9\-.@]{0,29}$/.test(g)) fail(`"${g}" is not a gene symbol; is this an HPA file?`); return g; };
    const ensg = (v) => { const e = cleanText(v, 20); return /^ENSG\d{11}$/.test(e) ? e : ''; };
    const version = cleanText(body.version, 20);
    const meta = { file: cleanText(body.file, 120) || 'HPA file', version, rows: Math.max(0, Number(body.rows) || 0), count: list.length, importedAt: clock.now(), by: opts.by || by(), capped: !!body.capped, missing: strList(body.missing, 20, 40), shipped: !!opts.shipped, licence: opts.shipped ? OUT.HPA_LICENCE : '' };
    const h = state.outside.hpa;
    if (kind === 'summary' || !h.version) h.version = version;
    if (kind === 'summary') {
      const genes = {};
      for (const g of list) {
        const gene = sym(g.gene);
        genes[OUT.geneKey(gene)] = {
          gene, ensembl: ensg(g.ensembl), synonyms: strList(g.synonyms, 15, 40), description: cleanText(g.description, 160),
          uniprot: strList(g.uniprot, 3, 12).filter((x) => !OUT.readUniprot(x).error), evidence: cleanText(g.evidence, 60),
          reliabilityIH: cleanText(g.reliabilityIH, 30), reliabilityIF: cleanText(g.reliabilityIF, 30),
          antibodies: (Array.isArray(g.antibodies) ? g.antibodies.slice(0, 12) : []).filter(isObj).map((x) => ({ id: cleanText(x.id, 12), rrid: /^AB_\d{1,10}$/.test(x?.rrid || '') ? x.rrid : '' })).filter((x) => /^[A-Za-z]{2,5}\d{4,7}$/.test(x.id)),
          tissueSpecificity: cleanText(g.tissueSpecificity, 60), tissueNtpm: cleanText(g.tissueNtpm, 200),
          subcellular: cleanText(g.subcellular, 120), subcellularAlso: cleanText(g.subcellularAlso, 120),
          proteinClass: cleanText(g.proteinClass, 160), disease: cleanText(g.disease, 120),
        };
      }
      h.genes = genes; h.summary = meta;
    } else {
      const byGene = {};
      for (const t of list) {
        const gene = sym(t.gene);
        byGene[OUT.geneKey(gene)] = { gene, ensembl: ensg(t.ensembl), reliability: cleanText(t.reliability, 30),
          rows: (Array.isArray(t.rows) ? t.rows.slice(0, OUT.MAX_TISSUE_ROWS) : []).filter(isObj).map((r) => ({ tissue: cleanText(r.tissue, 60), cell: cleanText(r.cell, 160), level: ['High', 'Medium', 'Low'].includes(r.level) ? r.level : '' })).filter((r) => r.level && r.tissue) };
      }
      h.tissueByGene = byGene; h.tissue = meta;
    }
    checkBudget();
    audit('OUTSIDE_IMPORTED', 'outside', null, `Human Protein Atlas ${kind === 'summary' ? 'gene summary' : 'normal tissue IHC'}${h.version ? ` v${h.version}` : ''} from ${meta.file}: ${list.length} genes kept of ${meta.rows} rows`, opts.by || null);
    commit();
    return { kind, kept: list.length };
  }

  function importRegistry({ body }, opts = {}) {
    const list = body.kept;
    if (!Array.isArray(list)) fail('Nothing was read from the file.');
    if (list.length > 3000) fail('More than 3,000 rows were kept; that is not what the catalog needs.');
    if (!list.every(isObj)) fail('The file was not read correctly; is this the Antibody Registry download?');
    const rows = list.map((r) => {
      const rrid = OUT.readRrid(cleanText(r?.rrid, 40));
      if (rrid.error || !rrid.value || rrid.value === 'N/A') fail(`"${cleanText(r?.rrid, 40)}" is not an antibody RRID; is this the Antibody Registry download?`);
      return { rrid: rrid.value, catalog: cleanText(r.catalog, 40), vendor: cleanText(r.vendor, 80), name: cleanText(r.name, 120), target: cleanText(r.target, 60), clone: cleanText(r.clone, 40),
        host: cleanText(r.host, 30), reacts: cleanText(r.reacts, 60), productType: cleanText(r.productType, 40) };
    }).filter((r) => r.catalog);
    state.outside.registry = { rows, import: { file: cleanText(body.file, 120) || 'registry file', rows: Math.max(0, Number(body.rows) || 0), count: rows.length, importedAt: clock.now(), by: opts.by || by(), capped: !!body.capped, missing: [], shipped: !!opts.shipped, licence: opts.shipped ? 'CC0' : '' } };
    checkBudget();
    audit('OUTSIDE_IMPORTED', 'outside', null, `Antibody Registry from ${state.outside.registry.import.file}: ${rows.length} rows kept of ${state.outside.registry.import.rows}`, opts.by || null);
    commit();
    return { kept: rows.length };
  }

  function clearOutside({ body }) {
    if (body.which === 'hpa') state.outside.hpa = newOutside().hpa;
    else if (body.which === 'registry') state.outside.registry = newOutside().registry;
    else fail('Say which imported data to remove: hpa or registry.');
    audit('OUTSIDE_CLEARED', 'outside', null, body.which === 'hpa' ? 'Human Protein Atlas data removed' : 'Antibody Registry data removed');
    commit();
    return { ok: true };
  }

  // Accepting suggestions from the review list: each fills an empty field only; a field someone has filled is left alone.
  function acceptSuggestions({ body }) {
    const items = Array.isArray(body.items) ? body.items.slice(0, 2000) : [];
    if (!items.length) fail('Tick the suggestions to accept.');
    let accepted = 0; const skipped = [];
    const byAssay = new Map();
    for (const it of items) {
      const a = assayById(it?.assayId);
      const field = ID_FIELDS.find(([k]) => k === it?.field);
      if (!a || !field) { skipped.push(`#${it?.assayId}: not found`); continue; }
      if (!OUT.singleAntibody(a)) { skipped.push(`#${a.id} ${a.name}: uses several antibodies`); continue; }
      if (a[field[0]]) { skipped.push(`#${a.id} ${a.name}: ${field[1]} is already ${a[field[0]]}`); continue; }
      const r = field[2](text(it.value, 200));
      if (r.error || !r.value) { skipped.push(`#${a.id} ${a.name}: ${r.error || 'no value'}`); continue; }
      const b = byAssay.get(a) || {}; b[field[0]] = r.value; byAssay.set(a, b);
    }
    for (const [a, b] of byAssay) accepted += setIdentifiers(a, b, ' (accepted from the outside sources review)');
    if (accepted) commit();
    return { accepted, skipped };
  }

  // Fills in, in one go, the clones, hosts and clonalities the Antibody Registry gives where the catalog has none (open
  // question 102). Only blanks are filled: a value read from the name or typed by staff is never replaced, and a registry
  // row that is not a primary antibody (a kit, a secondary) is left out.
  function acceptRegistryFills() {
    let assays = 0; let fields = 0;
    for (const a of state.assays) {
      if (a.status !== 'Active' || !OUT.singleAntibody(a)) continue;
      const reg = registryOf(a);
      if (!reg || reg.notPrimary || !reg.toFill.length) continue;
      const body = Object.fromEntries(reg.toFill.map((f) => [f.key, f.value]));
      const res = editAssay({ params: [a.id], body }, { noCommit: true, why: ` (from the Antibody Registry, ${reg.rrid})` });
      if (res.changed !== 0) { assays++; fields += reg.toFill.length; }
    }
    if (!assays) fail('Nothing to fill in: no protocol has a blank clone, host or clonality that the Antibody Registry gives.');
    audit('ASSAY_REGISTRY_ACCEPTED', 'assay', 0, `${fields} clone, host and clonality values filled in on ${assays} protocols from the Antibody Registry`);
    commit();
    return { assays, fields };
  }

  // ---------- IHC requests ----------
  // Every IHC request is ordered with a new request (New request > Stains and IHC; attachIhcOrder below), already
  // accepted, and is assigned and worked under Molecular. The investigator web form (the old phlrequest.ncifcrf.gov MH
  // request) was taken out in version 10; requests accepted from it earlier keep source 'WEB'. Internal names
  // (state.ihcRequests, request.webRequestId, getWeb) are kept from the web-form days so saved data still loads.
  const stainLookup = (w) => (id) => w?.stains?.find((s) => s.assayId === Number(id))?.snapshot || assayById(id);

  // Reads an IHC order as New request sends it; problems are stains that cannot be requested.
  function readDraft(body) {
    const b = body || {};
    const rq = b.requester || {};
    const problems = [];
    const draft = {
      requester: { last: text(rq.last, 100), first: text(rq.first, 100), inst: text(rq.inst, 200), building: text(rq.building, 40), phone: text(rq.phone, 30), email: text(rq.email, 120) },
      billTo: text(b.billTo, 100), projectId: text(b.projectId, 40), acuc: text(b.acuc, 50),
      pathologist: PATHOLOGISTS.includes(b.pathologist) ? b.pathologist : PATHOLOGISTS[0],
      importance: b.importance === 'STAT' ? 'STAT' : 'Routine',
      species: IHC.REQUEST_SPECIES.some(([k]) => k === b.species) ? b.species : '',
      fixativeUsed: IHC.REQUEST_FIXATIVES.some(([l]) => l === b.fixativeUsed) ? b.fixativeUsed : '',
      fixativeSubmitted: IHC.REQUEST_FIXATIVES.some(([l]) => l === b.fixativeSubmitted) ? b.fixativeSubmitted : '',
      fixDate: isDate(b.fixDate) ? b.fixDate : '',
      samples: (Array.isArray(b.samples) ? b.samples : []).slice(0, 200).map((s) => ({
        tissue: text(s.tissue, 60), blockNo: text(s.blockNo, 30), type: IHC.SAMPLE_TYPES.some(([k]) => k === s.type) ? s.type : 'FIXED',
      })).filter((s) => s.tissue || s.blockNo),
      he: { on: !!b.he?.on, perBlock: Math.max(1, Math.min(10, parseInt(b.he?.perBlock, 10) || 1)) },
      unstained: { on: !!b.unstained?.on, perBlock: Math.max(1, Math.min(20, parseInt(b.unstained?.perBlock, 10) || 1)) },
      stains: [], scan: { x20: !!b.scan?.x20, x40: !!b.scan?.x40 }, additional: text(b.additional, 2000),
      reagentAtCost: b.reagentAtCost !== false,
    };
    if (!draft.fixativeSubmitted) draft.fixativeSubmitted = draft.fixativeUsed;
    for (const s of (Array.isArray(b.stains) ? b.stains : []).slice(0, 20)) {
      if (s.assayId) {
        const a = assayById(s.assayId);
        if (!a) { problems.push(`Assay #${s.assayId} is not in the catalog.`); continue; }
        if (a.status !== 'Active') problems.push(`${a.name} (#${a.id}) is ${a.status.toLowerCase()} and can no longer be requested.`);
        // Staff may choose any active protocol, public or not (only investigators were limited to public ones).
        const chromogen = IHC.isFluorescent(a) ? a.chromogen : ['DAB', 'Red'].includes(s.chromogen) ? s.chromogen : (a.chromogen === 'Red' ? 'Red' : 'DAB');
        draft.stains.push({ assayId: a.id, chromogen, newAntibody: null });
      } else if (s.newAntibody) {
        const na = s.newAntibody;
        const item = { name: text(na.name, 120), manufacturer: text(na.manufacturer, 120), catalog: text(na.catalog, 60), host: text(na.host, 60), supplied: !!na.supplied, notes: text(na.notes, 500) };
        if (!item.name) { problems.push('Give the name of the new antibody.'); continue; }
        if (!item.manufacturer) problems.push(`Give the manufacturer of ${item.name}.`);
        draft.stains.push({ assayId: null, chromogen: ['DAB', 'Red'].includes(s.chromogen) ? s.chromogen : 'DAB', newAntibody: item });
      }
    }
    return { draft, problems };
  }

  // The IHC rules' lines (core/ihc.mjs, shared with the C# port), plus antibodies at cost (HP009003) from the price
  // sheets when the draft or request charges them, priced from the price list.
  const ihcLinesOf = (draft, lookup, opts = {}) => {
    const est = IHC.estimateIhc(draft, lookup, opts);
    const reagent = reagentFor(draft, lookup);
    if (reagent.uses.length) est.assumptions = [...est.assumptions, reagentAssumption(reagent.uses)];
    if (reagent.line) est.lines = [...est.lines, reagent.line];
    return est;
  };
  function priceEstimate(draft, lookup, opts = {}) {
    const est = ihcLinesOf(draft, lookup, opts);
    const cat = catalog(); const problems = [];
    const lines = est.lines.map((l) => {
      try { const e = R.estimateLine(cat, { ...l, date: clock.today() }); return { section: l.section, code: e.code, description: e.description, units: e.units, unitPrice: e.unitPrice, amount: e.amount, note: l.note || '' }; }
      catch (e) { problems.push(`${l.code}: ${e.message}`); return { ...l, description: codeInfo(l.code)?.description || '', unitPrice: null, amount: null }; }
    });
    return { lines, total: R.sumMoney(lines.filter((l) => l.amount != null).map((l) => l.amount)), assumptions: est.assumptions, problems, areas: IHC.ihcAreas(draft) };
  }

  function webSummary(w) {
    const est = priceEstimate(w, stainLookup(w), { addOn: !!w.addOn });
    const req = w.requestId ? state.requests.find((r) => r.id === w.requestId) : null;
    return {
      id: w.id, number: w.number, status: w.status, submittedOn: w.submittedOn, investigator: piName(w.requester), species: w.species, importance: w.importance,
      samples: w.samples.length, stains: w.stains.map((s) => s.snapshot?.name || s.newAntibody?.name), newAntibodies: w.stains.filter((s) => s.newAntibody).length,
      estimate: est.total, warnings: IHC.requestWarnings(w, assayById, w.submittedOn).length, requestId: req?.id || null, requestNumber: req?.number || null,
      source: w.source || 'WEB', assignedTo: w.assignedTo || null, workStatus: w.status === 'Accepted' ? w.workStatus || 'Not started' : null, doneOn: w.doneOn || null,
      due: req?.due || null, requestStatus: req?.status || null, acceptedAt: w.acceptedAt || null,
    };
  }

  function listIhc({ query }) {
    const status = text(query.status, 20);
    const rows = state.ihcRequests.filter((w) => !status || w.status === status).map(webSummary);
    rows.sort((a, b) => b.submittedOn.localeCompare(a.submittedOn) || b.number.localeCompare(a.number));
    // Web-form requests that were waiting for review, or declined, when the web form was taken out (version 10).
    const removed = (state.ihcRequestsRemoved || []).map((w) => ({ number: w.number, status: w.status, submittedOn: w.submittedOn, investigator: piName(w.requester),
      email: w.requester?.email || '', species: w.species, samples: (w.samples || []).length, stains: (w.stains || []).map((x) => x.snapshot?.name || x.newAntibody?.name).filter(Boolean),
      declineReason: w.declineReason || '', additional: w.additional || '' }));
    return { requests: rows, removed };
  }

  // A block number on an old web-form request that is already an MHL number in the LIMS (MHL# with or without its letter).
  function blockMatch(blockNo, excludeRequestId = null) {
    const b = String(blockNo || '').toUpperCase().replace(/\s+/g, '');
    if (b.length < 6) return null;
    const digits = (b.match(/^(\d{8})[A-Z]$/) || [])[1];
    return state.subjects.find((x) => x.requestId !== excludeRequestId && (x.phl === b || x.phl.slice(0, 8) === b || (digits && x.phl === digits))) || null;
  }

  function ihcDetail({ params }) {
    const w = getWeb(params[0]);
    const lookup = stainLookup(w);
    const req = w.requestId ? state.requests.find((r) => r.id === w.requestId) : null;
    const matches = w.samples.map((s, i) => {
      const subj = blockMatch(s.blockNo, w.requestId);
      if (!subj) return null;
      const r = state.requests.find((x) => x.id === subj.requestId);
      return { sample: i, phl: subj.phl, requestId: r.id, requestNumber: r.number, label: subj.label, studyZap: studyOf(r)?.zap || null };
    }).filter(Boolean);
    return {
      request: w,
      stains: w.stains.map((s) => {
        const a = s.assayId ? assayById(s.assayId) : null;
        return { ...s, current: a ? assaySummary(a) : null, changedSince: a ? (a.updatedAt || '') > (s.snapshotAt || w.submittedAt) : false };
      }),
      estimate: priceEstimate(w, lookup, { addOn: !!w.addOn }), warnings: IHC.requestWarnings(w, assayById, w.submittedOn), summary: IHC.summarize(w, lookup), matches,
      linked: req ? { id: req.id, number: req.number, status: req.status } : null,
      history: state.audit.filter((x) => x.entity === 'ihc' && x.entityId === w.id).reverse(),
      reagents: { perSlideUl: DEFAULT_PER_SLIDE_UL, code: STOCK.REAGENT_CODE, atCost: w.reagentAtCost !== false, uses: orderReagents(w).map(useView), charged: (w.reagentCharges || []).map((c) => ({ ...c, status: state.charges.find((x) => x.id === c.chargeId)?.status || 'VOID' })) },
    };
  }
  const useView = (u) => ({ key: u.key, stain: u.stain, name: u.name, catalog: u.catalog, manufacturer: u.manufacturer, ulPerSlide: u.ulPerSlide, slides: u.slides, controlSlides: u.controlSlides ?? 0, deadPct: u.deadPct ?? 0, ul: u.ul,
    costPerUl: u.costPerUl, cost: u.cost, why: u.why, location: u.location, location2: u.stock?.location2 || '', note: u.stock?.note || '' });

  // Antibodies used on an IHC request, charged at cost (HP009003) on its LIMS request: one charge per antibody, the µL
  // used (as worked out, or as typed by the bench) times the cost per µL on the price sheet.
  function chargeReagents({ params, body }) {
    const w = getWeb(params[0]);
    if (w.status !== 'Accepted') fail(`${w.number} is ${String(w.status).toLowerCase()}.`);
    const r = getRequest(w.requestId);
    if (r.status !== 'Open') fail(`Request ${r.number} is ${r.status.toLowerCase()}; charges cannot be added.`);
    const uses = new Map(orderReagents(w).map((u) => [u.key, u]));
    const items = (Array.isArray(body.items) ? body.items : []).filter((x) => x && Number(x.ul) > 0);
    if (!items.length) fail('Enter the µL used for at least one antibody.');
    if (new Set(items.map((x) => String(x.key))).size !== items.length) fail('An antibody is in the list twice.');
    const made = [];
    for (const it of items) {
      const u = uses.get(String(it.key));
      if (!u) fail('An antibody in the list is not on this IHC request.');
      if (u.costPerUl == null) fail(`${u.name} has no cost per µL on the price sheet or the assay; add it there first.`);
      const ul = Math.round(Number(it.ul) * 100) / 100;
      if (!(ul > 0 && ul <= 100000)) fail(`${u.name}: the µL used must be more than 0 and at most 100,000.`);
      const amount = round2(ul * u.costPerUl);
      if (!(amount >= 0.01)) fail(`${u.name}: ${ul} µL comes to less than a cent; nothing to charge.`);
      const c = newCharge(r, { section: 'STAIN', code: STOCK.REAGENT_CODE, date: clock.today(), units: amount,
        note: `${u.name} (${[u.manufacturer, u.catalog].filter(Boolean).join(' ')}): ${ul} µL × $${u.costPerUl.toFixed(4).replace(/0{1,2}$/, '')}/µL, ${w.number}` }, 'IHC_REAGENT');
      (w.reagentCharges ||= []).push({ key: u.key, assayId: u.assayId, name: u.name, catalog: u.catalog, ul, costPerUl: u.costPerUl, amount, chargeId: c.id, by: by(), at: clock.now() });
      made.push(c);
      audit('CHARGE_ADDED', 'request', r.id, `${c.code} x ${c.units} = ${c.amount.toFixed(2)} (${u.name}, ${ul} µL, IHC ${w.number})`);
    }
    audit('IHC_REAGENT_CHARGED', 'ihc', w.id, made.map((c) => `$${c.amount.toFixed(2)}`).join(', '));
    commit();
    return { charges: made.map(chargeView), total: R.sumMoney(made.map((c) => c.amount)) };
  }

  // After the stains or blocks on an IHC request change: the request's estimate changes by the difference, code by code
  // (before: the lines as they were). Fails if a new line cannot be priced, and handle() then rolls the change back.
  function reviseIhcEstimate(w, r, before, result, why, notChanged = 'nothing was changed') {
    const after = ihcLinesOf(w, stainLookup(w), { addOn: !!w.addOn });
    const was = r.estimateTotal;
    const key = (l) => `${l.section}|${l.code}`;
    const delta = new Map();
    for (const l of before.lines) delta.set(key(l), round2((delta.get(key(l)) || 0) - l.units));
    for (const l of after.lines) delta.set(key(l), round2((delta.get(key(l)) || 0) + l.units));
    const cat = catalog(); const notPriced = [];
    const reprice = (section, code, units) => {
      try { const e = R.estimateLine(cat, { section, code, units, date: clock.today() }); return { section: e.section, code: e.code, description: e.description, units: e.units, unitPrice: e.unitPrice, amount: e.amount }; }
      catch (e) { notPriced.push(`${code}: ${e.message}`); return null; }
    };
    // Fewer units come off the request's lines with that code in order (a code can be on more than one line);
    // more units go on the first line with that code, or on a new line.
    const lines = [];
    for (const l of r.estimateLines) {
      const k = key(l); let d = delta.get(k) || 0;
      if (!d) { lines.push(l); continue; }
      let units = l.units;
      if (d < 0) { const take = Math.min(units, -d); units = round2(units - take); d = round2(d + take); } else { units = round2(units + d); d = 0; }
      delta.set(k, d);
      if (units > 0) { const p = units === l.units ? l : reprice(l.section, l.code, units); if (p) lines.push(p); }
    }
    for (const [k, d] of delta) {
      if (d <= 0) continue;
      const [section, code] = k.split('|');
      const p = reprice(section, code, d);
      if (p) lines.push(p);
    }
    if (notPriced.length) fail(`The estimate could not be updated, so ${notChanged}: ${notPriced.join('; ')}.`);
    r.estimateLines = lines;
    r.estimateTotal = R.sumMoney(lines.map((l) => l.amount));
    if (w.source !== 'NEW_REQUEST') r.description = text(IHC.summarize(w, stainLookup(w)), 1000);
    if (r.estimateTotal !== was) audit('REQUEST_ESTIMATE_CHANGED', 'request', r.id, `${r.number}: estimate $${was.toFixed(2)} → $${r.estimateTotal.toFixed(2)} after ${why}`);
    Object.assign(result, { estimateBefore: was, estimateAfter: r.estimateTotal });
    const nas = nasOf(r);
    if (nas) { const u = nasUsage(nas); if (u.over) result.warning = `The requests on NAS# ${nas.number}${u.outside ? ', with what NAS billed before them,' : ''} now come to $${u.committed.toFixed(2)}, more than the $${nas.authorized.toFixed(2)} authorized.`; }
  }

  // Leave some MHL numbers out of an IHC request's stains (open question 34): every MHL number gets the same stains by
  // default; the IHC team leaves out the ones not to be stained, on the worksheet, with no review step. Left-out blocks
  // get no slides, so the request's estimate comes down by their share (and goes back up if they are put back).
  function leaveOutIhcBlocks({ params, body }) {
    const w = getWeb(params[0]);
    if (w.status !== 'Accepted') fail(`${w.number} is ${String(w.status).toLowerCase()}.`);
    const r = w.requestId ? getRequest(w.requestId) : null;
    if (r && r.status !== 'Open') fail(`Request ${r.number} is ${r.status.toLowerCase()}; its IHC worksheet can no longer be changed.`);
    if ((w.workStatus || 'Not started') === 'Done') fail(`${w.number} is marked done. Set its work back to In progress first.`);
    const n = w.samples.length;
    const out = [...new Set((Array.isArray(body.leftOut) ? body.leftOut : []).map(Number))];
    if (out.some((i) => !Number.isInteger(i) || i < 0 || i >= n)) fail('Choose blocks on this IHC request.');
    if (out.length >= n) fail('Keep at least one block. To stain nothing, cancel the request instead.');
    const was = w.samples.map((x, i) => (x.leftOut ? i : -1)).filter((i) => i >= 0);
    const now = new Set(out);
    const added = out.filter((i) => !was.includes(i)); const back = was.filter((i) => !now.has(i));
    if (!added.length && !back.length) fail('Nothing changed.');
    const reason = text(body.reason, 300);
    const subjects = r ? subjectsOf(r) : [];
    const name = (i) => subjects.find((x) => x.sampleIndex === i)?.phl || subjects[i]?.phl || `block ${i + 1}`;
    const before = r ? ihcLinesOf(w, stainLookup(w), { addOn: !!w.addOn }) : null;
    w.samples.forEach((x, i) => { if (now.has(i)) x.leftOut = true; else delete x.leftOut; });
    const parts = [added.length && `Left out ${added.map(name).join(', ')}`, back.length && `Put back ${back.map(name).join(', ')}`].filter(Boolean);
    const result = { ok: true, change: parts.join('; '), leftOut: out.length };
    if (r) reviseIhcEstimate(w, r, before, result, `${parts.join('; ').toLowerCase()} on ${w.number}`);
    // Work already charged for a block now left out is not undone: say so, so it can be voided on the Charges tab.
    if (r) {
      const ids = new Set(added.map((i) => (subjects.find((x) => x.sampleIndex === i) || subjects[i])?.id).filter((id) => id != null));
      const charged = [...new Set(state.charges.filter((c) => c.requestId === r.id && c.workSection && c.status !== 'VOID' && ids.has(c.subjectId)).map((c) => subjects.find((x) => x.id === c.subjectId)?.phl))];
      if (charged.length) result.warning = [result.warning, `Work is already charged for ${charged.join(', ')}; void those charges on the request's Charges tab if the work was not done.`].filter(Boolean).join(' ');
    }
    audit('IHC_BLOCKS_LEFT_OUT', 'ihc', w.id, `${parts.join('; ')}${reason ? `. Reason: ${reason}` : ''}`);
    commit();
    return result;
  }

  // Change the stains on an IHC request: replace a wrong protocol (say a human CD8 chosen for mouse tissue), add a stain
  // to work already under way, or remove one, while the request is open and the work is not done. A reason is required
  // and kept in the history. Stains that stay keep the protocol (and status) as it was when they were requested; only
  // new ones are checked against the catalog as it is now. The request's estimate changes by the difference, code by
  // code; lines the change does not touch keep their prices.
  function changeIhcStains({ params, body }) {
    const w = getWeb(params[0]);
    if (w.status !== 'Accepted') fail(`${w.number} is ${String(w.status).toLowerCase()}; its stains cannot be changed.`);
    const r = getRequest(w.requestId);
    if (r && r.status !== 'Open') fail(`Request ${r.number} is ${r.status.toLowerCase()}; the stains on ${w.number} can no longer be changed.`);
    if (r && (w.workStatus || 'Not started') === 'Done') fail(`${w.number} is marked done. Set its work back to In progress before changing the stains.`);
    const reason = text(body.reason, 300);
    if (r && !reason) fail('Give a reason for the change (for example, "wrong species: mouse CD8 instead of human"). It is kept in the history.');
    const asked = (Array.isArray(body.stains) ? body.stains : []).slice(0, 20);
    if (!asked.length && !w.he.on && !w.unstained.on) fail('Keep at least one stain, or H&E or unstained slides.');

    const label = (s) => (s.snapshot ? `${s.snapshot.name} #${s.snapshot.id} (${s.snapshot.species || 'species not recorded'}${s.snapshot.fixative ? `, ${s.snapshot.fixative}` : ''})` : `${s.newAntibody.name} (not in catalog)`);
    const brightChromogen = (want, fallback) => (['DAB', 'Red'].includes(want) ? want : fallback);
    const remaining = [...w.stains];
    const pairs = [];   // [old stain, new stain] for stains that stay
    const added = [];
    const problems = [];
    const next = [];
    for (const s of asked) {
      if (s.assayId) {
        const i = remaining.findIndex((o) => o.assayId === Number(s.assayId));
        if (i >= 0) {
          const o = remaining.splice(i, 1)[0];
          const kept = { ...o, chromogen: o.snapshot && IHC.isFluorescent(o.snapshot) ? o.chromogen : brightChromogen(s.chromogen, o.chromogen) };
          pairs.push([o, kept]); next.push(kept);
          continue;
        }
        const a = assayById(s.assayId);
        if (!a) { problems.push(`Assay #${s.assayId} is not in the catalog.`); continue; }
        if (a.status !== 'Active') { problems.push(`${a.name} (#${a.id}) is ${a.status.toLowerCase()} and can no longer be requested.`); continue; }
        const fresh = { assayId: a.id, chromogen: IHC.isFluorescent(a) ? a.chromogen : brightChromogen(s.chromogen, a.chromogen === 'Red' ? 'Red' : 'DAB'), newAntibody: null,
          snapshot: assaySnapshot(a), snapshotAt: clock.now(), addedBy: by() };
        added.push(fresh); next.push(fresh);
      } else if (s.newAntibody) {
        const na = s.newAntibody;
        const item = { name: text(na.name, 120), manufacturer: text(na.manufacturer, 120), catalog: text(na.catalog, 60), host: text(na.host, 60), supplied: !!na.supplied, notes: text(na.notes, 500) };
        if (!item.name) { problems.push('Give the name of the new antibody.'); continue; }
        if (!item.manufacturer) { problems.push(`Give the manufacturer of ${item.name}.`); continue; }
        const i = remaining.findIndex((o) => o.newAntibody && o.newAntibody.name.toLowerCase() === item.name.toLowerCase());
        if (i >= 0) {
          const o = remaining.splice(i, 1)[0];
          const kept = { ...o, chromogen: brightChromogen(s.chromogen, o.chromogen), newAntibody: { ...o.newAntibody, ...item } };
          pairs.push([o, kept]); next.push(kept);
          continue;
        }
        const fresh = { assayId: null, chromogen: brightChromogen(s.chromogen, 'DAB'), newAntibody: item, snapshot: null, snapshotAt: clock.now(), addedBy: by() };
        added.push(fresh); next.push(fresh);
      }
    }
    if (problems.length) fail(problems.join(' '));
    if (!next.length && !w.he.on && !w.unstained.on) fail('Keep at least one stain, or H&E or unstained slides.');

    const parts = [];
    if (remaining.length === 1 && added.length === 1) parts.push(`Replaced ${label(remaining[0])} with ${label(added[0])}`);
    else {
      if (remaining.length) parts.push(`Removed ${remaining.map(label).join(', ')}`);
      if (added.length) parts.push(`Added ${added.map(label).join(', ')}`);
    }
    for (const [o, k] of pairs) {
      if (o.chromogen !== k.chromogen) parts.push(`${label(k)}: chromogen ${o.chromogen} → ${k.chromogen}`);
      if (o.newAntibody) {
        const diff = ['manufacturer', 'catalog', 'host', 'supplied', 'notes'].filter((f) => (o.newAntibody[f] ?? '') !== (k.newAntibody[f] ?? ''))
          .map((f) => (f === 'supplied' ? `supplied by the investigator: ${k.newAntibody.supplied ? 'yes' : 'no'}` : `${f}: ${k.newAntibody[f] || '(blank)'}`));
        if (diff.length) parts.push(`${label(k)}: ${diff.join(', ')}`);
      }
    }
    if (!parts.length) {
      const sameOrder = next.length === w.stains.length && next.every((s, i) => s === pairs.find(([o]) => o === w.stains[i])?.[1]);
      if (sameOrder) fail('Nothing changed.');
      parts.push('Stains put in a new order');
    }

    const notYet = unapprovedMultiplex(added);
    if (notYet.length) fail(`${notYet.map((a) => `${a.name} (#${a.id})`).join(', ')}: a new multiplex is ordered once the IHC lead has approved it on its catalog page.`);
    const before = r ? ihcLinesOf(w, stainLookup(w), { addOn: !!w.addOn }) : null;
    const hadIds = w.stains.map((x) => x.assayId).filter(Boolean);
    w.stains = next;
    unmarkFirstOrders(w, hadIds);
    // A multiplex added back to the order that is (again) its first is estimated with its optimization.
    for (const st of added) { const a = st.assayId ? assayById(st.assayId) : null; if (a?.multiplexFormat && (!a.firstOrder || a.firstOrder.ihc === w.number) && st.snapshot) st.snapshot.firstOrder = null; }
    markFirstOrders(w);
    const result = { ok: true, change: parts.join('; ') };
    if (r) reviseIhcEstimate(w, r, before, result, `a stain change on ${w.number}`, 'the stains were not changed');
    audit('IHC_STAINS_CHANGED', 'ihc', w.id, `${parts.join('; ')}${reason ? `. Reason: ${reason}` : ''}`);
    commit();
    return result;
  }

  // Bench worksheet for an accepted IHC request: every block with every stain and its protocol as requested.
  function ihcWorksheet({ params }) {
    const r = getRequest(params[0]);
    if (!r.webRequestId) fail(`Request ${r.number} has no IHC order. Stains are ordered under New request.`);
    const w = getWeb(r.webRequestId);
    const subjects = subjectsOf(r);
    const blocks = w.samples.map((s, i) => {
      const subj = subjects.find((x) => x.sampleIndex === i) || subjects[i];
      const src = subj?.sourceSubjectId ? state.subjects.find((x) => x.id === subj.sourceSubjectId) : null;
      const srcReq = src ? state.requests.find((x) => x.id === src.requestId) : null;
      return { ...s, index: i, leftOut: !!s.leftOut, phl: subj?.phl || '', source: src ? { phl: src.phl, requestId: srcReq.id, requestNumber: srcReq.number } : null };
    });
    const uses = orderReagents(w);
    const stains = w.stains.map((s, si) => ({
      ...s, protocol: s.snapshot, changedSince: s.assayId ? (assayById(s.assayId)?.updatedAt || '') > (s.snapshotAt || w.submittedAt) : false,
      kindLabel: s.snapshot ? IHC.kindLabel(s.snapshot) : 'New antibody',
      antibodies: uses.filter((u) => u.stainIndex === si).map(useView),
    }));
    return { request: { id: r.id, number: r.number, piName: piName(r.pi), due: r.due }, web: { id: w.id, number: w.number, workStatus: w.workStatus || 'Not started', requestOpen: r.status === 'Open', pathologist: w.pathologist, submittedOn: w.submittedOn, he: w.he, unstained: w.unstained, scan: w.scan, additional: w.additional, species: w.species, fixativeUsed: w.fixativeUsed, fixDate: w.fixDate }, blocks, stains, perSlideUl: DEFAULT_PER_SLIDE_UL };
  }

  // ---------- terminology library (INHAND / SEND) ----------
  const libDx = (term) => state.library.diagnoses.find((d) => d.term.toLowerCase() === String(term || '').toLowerCase()) || null;
  const libOrgan = (name) => state.library.organs.find((o) => o.name.toLowerCase() === String(name || '').toLowerCase()) || null;
  const systemKey = (k) => (TERM.INHAND_SYSTEMS.some((x) => x.key === k) ? k : 'general');
  // Text from spreadsheets reaches these files; a cell that starts like a formula gets a leading apostrophe so Excel shows it.
  const csvSafe = (t) => (/^[=+@\t\r]/.test(t) || (/^-/.test(t) && !/^-\d+(\.\d+)?$/.test(t)) ? `'${t}` : t);
  const csvEsc = (v) => { const t = csvSafe(v == null ? '' : String(v)); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  const csvFile = (name, rows) => ({ __file: { name, type: 'text/csv; charset=utf-8', content: rows.map((r) => r.map(csvEsc).join(',')).join('\r\n') + '\r\n' } });

  function sendCtSummary() {
    if (!state.sendCt) return null;
    return { fileName: state.sendCt.fileName, importedAt: state.sendCt.importedAt, importedBy: state.sendCt.importedBy,
      lists: Object.fromEntries(Object.entries(state.sendCt.codelists).map(([k, l]) => [k, { name: l.name, code: l.code, terms: l.terms.length }])) };
  }

  function getLibrary() {
    const used = new Map();
    for (const c of Object.values(state.pathology)) for (const t of c.tissues) for (const d of t.diagnoses) used.set(d.term.toLowerCase(), (used.get(d.term.toLowerCase()) || 0) + 1);
    const L = state.library;
    return {
      source: L.source, updatedAt: L.updatedAt, systems: TERM.INHAND_SYSTEMS, sendCt: sendCtSummary(), lists: L.lists, zaphodLists: L.zaphodLists || null,
      organs: L.organs, diagnoses: L.diagnoses.map((d) => ({ ...d, usedIn: used.get(d.term.toLowerCase()) || 0 })),
      counts: { organs: L.organs.length, diagnoses: L.diagnoses.length,
        verified: L.organs.filter((o) => o.send?.verified).length + L.diagnoses.filter((d) => d.send?.verified).length,
        unverified: L.organs.filter((o) => o.send?.spec && !o.send.verified).length + L.diagnoses.filter((d) => !d.send?.verified).length },
    };
  }

  function importSendCt({ body }) {
    const wanted = new Set(TERM.SEND_LISTS);
    const codelists = {};
    for (const [k, l] of Object.entries(body.codelists || {})) {
      if (!wanted.has(k) || !Array.isArray(l?.terms)) continue;
      codelists[k] = { code: text(l.code, 20), short: k, name: text(l.name, 200), extensible: !!l.extensible,
        terms: l.terms.slice(0, 20000).map((x) => ({ code: text(x.code, 20), value: text(x.value, 300), synonyms: (Array.isArray(x.synonyms) ? x.synonyms : []).slice(0, 20).map((y) => text(y, 300)),
          definition: text(x.definition, 400), preferred: text(x.preferred, 300) })).filter((x) => x.value) };
    }
    if (!codelists.SPEC && !codelists.NONNEO && !codelists.NEOPLASM) fail('The file has none of the SEND codelists the library uses (SPEC, NONNEO, NEOPLASM). Choose "SEND Terminology.txt" from NCI EVS.');
    state.sendCt = { fileName: text(body.fileName, 160) || 'SEND Terminology.txt', importedAt: clock.now(), importedBy: by(), codelists };
    const res = TERM.verifyLibrary(state.library, codelists);
    state.library = { ...res.library, updatedAt: clock.now() };
    const terms = Object.values(codelists).reduce((n, l) => n + l.terms.length, 0);
    audit('SEND_CT_IMPORTED', 'library', 0, `${state.sendCt.fileName}: ${terms} terms in ${Object.keys(codelists).join(', ')}; ${res.verified} library entries matched, ${res.unmatched} to review`);
    commit();
    return { verified: res.verified, unmatched: res.unmatched, sendCt: sendCtSummary() };
  }

  function searchSendCt({ query }) {
    const list = state.sendCt?.codelists?.[text(query.list, 20)];
    if (!list) return { available: false, terms: [] };
    return { available: true, terms: TERM.searchSend(list, text(query.q, 80), 30) };
  }

  function codeAgainstSend(listKey, value) {
    const hit = state.sendCt ? TERM.findSendTerm(state.sendCt.codelists[listKey], value) : null;
    return hit ? { term: hit.value, code: hit.code, verified: true } : { term: value, code: '', verified: false };
  }

  function saveDiagnosis({ body }) {
    const original = text(body.original, 160);
    const term = text(body.term, 160);
    if (!term) fail('Give the diagnosis term.');
    const existing = original ? libDx(original) : null;
    if (original && !existing) fail(`${original} is not in the library.`);
    const clash = libDx(term);
    if (clash && clash !== existing) fail(`${term} is already in the library.`);
    const organs = (Array.isArray(body.organs) ? body.organs : []).map((o) => text(o, 80)).filter((o) => o === '*' || libOrgan(o)).map((o) => (o === '*' ? o : libOrgan(o).name));
    const neoplasm = !!body.neoplasm;
    const list = TERM.sendList(neoplasm);
    const entry = {
      term, organs: organs.length ? organs : ['*'], neoplasm, system: systemKey(body.system), active: body.active !== false, source: existing?.source || 'lab',
      send: { list, ...codeAgainstSend(list, text(body.sendTerm, 300).toUpperCase() || TERM.guessSendTerm(term)) },
    };
    if (existing) Object.assign(existing, entry); else state.library.diagnoses.push(entry);
    state.library.updatedAt = clock.now();
    audit(existing ? 'DIAGNOSIS_EDITED' : 'DIAGNOSIS_ADDED', 'library', 0, `${term}${entry.send.verified ? ` = SEND ${entry.send.list} ${entry.send.term} (${entry.send.code})` : ''}`);
    commit();
    return { diagnosis: entry };
  }

  function organEntry(name, { paired = false, sex = 'N', system = 'general', spec = '', source = 'lab', active = true } = {}) {
    const c = spec ? codeAgainstSend('SPEC', spec) : { term: '', code: '', verified: false };
    return { name, paired: !!paired, sex: ['M', 'F'].includes(sex) ? sex : 'N', system: systemKey(system), active, source, send: { spec: c.term, code: c.code, verified: c.verified } };
  }

  function saveOrgan({ body }) {
    const original = text(body.original, 80);
    const name = text(body.name, 80);
    if (!name) fail('Give the organ name.');
    const existing = original ? libOrgan(original) : null;
    if (original && !existing) fail(`${original} is not in the library.`);
    const clash = libOrgan(name);
    if (clash && clash !== existing) fail(`${name} is already in the library.`);
    const entry = organEntry(name, { paired: body.paired, sex: body.sex, system: body.system, spec: text(body.spec, 200).toUpperCase(), source: existing?.source || 'lab', active: body.active !== false });
    if (existing) Object.assign(existing, entry); else state.library.organs.push(entry);
    state.library.updatedAt = clock.now();
    audit(existing ? 'ORGAN_EDITED' : 'ORGAN_ADDED', 'library', 0, name);
    commit();
    return { organ: entry };
  }

  function ensureOrgans(names, source) {
    let added = 0;
    for (const raw of names) {
      const name = text(raw, 80);
      if (!name || libOrgan(name)) continue;
      const m = TERM.ORGAN_TERMS[name];
      state.library.organs.push(organEntry(name, { sex: m?.sex, system: m?.system, spec: m?.spec ?? name.toUpperCase(), source }));
      added++;
    }
    return added;
  }

  function libraryCsv() {
    return csvFile(`mhl-pathology-library-${clock.today()}.csv`, [
      ['Kind', 'Term', 'Organs', 'Neoplasm', 'INHAND system', 'SEND codelist', 'SEND value', 'NCI code', 'Checked against SEND CT', 'Source', 'Active'],
      ...state.library.organs.map((o) => ['Organ', o.name, '', '', TERM.systemName(o.system), 'SPEC', o.send?.spec, o.send?.code, o.send?.verified ? 'Yes' : 'No', o.source, o.active === false ? 'No' : 'Yes']),
      ...state.library.diagnoses.map((d) => ['Diagnosis', d.term, d.organs.join('; '), d.neoplasm ? 'Yes' : 'No', TERM.systemName(d.system), d.send?.list, d.send?.term, d.send?.code, d.send?.verified ? 'Yes' : 'No', d.source, d.active === false ? 'No' : 'Yes']),
    ]);
  }

  // SEND-style microscopic findings for a study's signed cases. A convenience table, not a validated SEND dataset.
  function studySendMi({ params }) {
    const s = getStudy(params[0]);
    const rows = [['STUDYID', 'USUBJID', 'MHL', 'GROUP', 'SEX', 'MISEQ', 'MISPEC', 'MIORRES', 'MISTRESC', 'MIRESCAT', 'MISEV', 'MILAT', 'MIDISTR (not SEND)', 'Coded against SEND CT']];
    for (const a of studyAnimals(s).sort((x, y) => x.phl.localeCompare(y.phl))) {
      const c = state.pathology[mat(a)];
      if (c?.status !== 'SIGNED') continue;
      let seq = 0;
      for (const t of c.tissues) {
        const spec = libOrgan(t.organ)?.send?.spec || t.organ.toUpperCase();
        if (t.result === 'NSL') rows.push([s.zap, `${s.zap}-${a.phl}`, a.phl, a.groupCode, a.sex, ++seq, spec, 'No significant lesions', 'NORMAL', '', '', '', '', '']);
        for (const dx of t.diagnoses) {
          const m = TERM.miRow({ organ: t.organ, dx: { ...dx, text: PATH.dxText(dx) }, library: state.library });
          rows.push([s.zap, `${s.zap}-${a.phl}`, a.phl, a.groupCode, a.sex, ++seq, m.MISPEC, m.MIORRES, m.MISTRESC, m.MIRESCAT, m.MISEV, m.MILAT, m.MIDISTR, m.CODED]);
        }
      }
    }
    return csvFile(`${s.zap}-MI-SEND-style.csv`, rows);
  }

  // ---------- protocols ----------
  const protoList = (kind) => (kind === 'trim' ? state.protocols.trim : kind === 'necropsy' ? state.protocols.necropsy : fail('Unknown kind of protocol.'));
  const getProtocol = (kind, id) => protoList(kind).find((p) => p.id === Number(id)) || (() => { throw new HttpError(404, 'Protocol not found.'); })();
  const studiesUsing = (kind, p) => state.studies.filter((st) => (kind === 'trim' ? st.trimProtocolId : st.necropsyProtocolId) === p.id);
  const nextProtocolId = (kind) => Math.max(0, ...protoList(kind).map((p) => p.id)) + 1;

  function protocolSummary(kind, p) {
    return { id: p.id, name: p.name, description: p.description, date: p.date, approved: p.approved, obsolete: p.obsolete, source: p.source,
      rows: (kind === 'trim' ? p.organs : p.steps).length, studies: studiesUsing(kind, p).length, problems: PROT.protocolProblems(p, kind).length };
  }

  function listProtocols() {
    return { necropsy: state.protocols.necropsy.map((p) => protocolSummary('necropsy', p)), trim: state.protocols.trim.map((p) => protocolSummary('trim', p)) };
  }

  function protocolDetail({ params }) {
    const [kind, id] = params;
    const p = getProtocol(kind, id);
    return { kind, protocol: kind === 'necropsy' ? { ...p, collections: PROT.collectionsOf(p.collections) } : p, problems: PROT.protocolProblems(p, kind),
      studies: studiesUsing(kind, p).map((st) => ({ id: st.id, zap: st.zap, title: st.title })),
      trimProtocols: kind === 'necropsy' ? state.protocols.trim.filter((t) => !t.obsolete).map((t) => ({ id: t.id, name: t.name })) : [],
      suggestedTrimId: kind === 'necropsy' ? suggestedTrim(p)?.id ?? null : null,
      organs: state.library.organs.filter((o) => o.active !== false).map((o) => ({ name: o.name, sex: o.sex })),
      history: state.audit.filter((x) => x.entity === `protocol-${kind}` && x.entityId === p.id).slice(-30).reverse() };
  }

  function protocolRows(kind, body) {
    if (kind === 'trim') {
      return { organs: (Array.isArray(body.organs) ? body.organs : []).slice(0, 300).map((o) => ({ block: text(o.block, 10).toUpperCase(), organ: text(o.organ, 80),
        sex: ['M', 'F'].includes(o.sex) ? o.sex : 'N', description: text(o.description, 300) })).filter((o) => o.organ) };
    }
    return { steps: (Array.isArray(body.steps) ? body.steps : []).slice(0, 300).map((st) => ({ organ: text(st.organ, 80), fixative: text(st.fixative, 60), freeze: text(st.freeze, 60),
      weigh: !!st.weigh, measure: !!st.measure, description: text(st.description, 300) })).filter((st) => st.organ).map((st, i) => ({ seq: i + 1, ...st })) };
  }

  // The necropsy protocol as a PDF for the investigator: on its own (with a trim protocol chosen on the page, or the one
  // of the same name), or a study's, with the study's groups and both its protocols.
  function protocolPdf({ params, query }) {
    const nec = getProtocol('necropsy', params[0]);
    const want = text(query.trim, 10);
    const trim = want === 'none' ? null : want ? getProtocol('trim', want) : suggestedTrim(nec);
    return { __file: necropsyProtocolPdf({ nec, trim, madeAt: clock.now(), madeBy: by() }) };
  }
  function studyProtocolPdf({ params }) {
    const s = getStudy(params[0]);
    const nec = necProtocol(s.necropsyProtocolId) || firstUsable(state.protocols.necropsy);
    if (!nec) fail('This study has no necropsy protocol.');
    const trim = s.trimProtocolId != null ? trimProtocol(s.trimProtocolId) : null;
    const requests = state.requests.filter((r) => r.studyId === s.id).map((r) => r.number);
    return { __file: necropsyProtocolPdf({ nec, trim, requests, madeAt: clock.now(), madeBy: by(),
      study: { zap: s.zap, title: s.title, piName: piName(s.pi), inst: s.pi?.inst || '', acuc: s.acuc, groups: s.groups || [] } }) };
  }
  // The trim protocol to print with a necropsy protocol: the one with the same name, else the one its studies use.
  function suggestedTrim(nec) {
    const same = state.protocols.trim.find((t) => !t.obsolete && t.name.toLowerCase() === nec.name.toLowerCase());
    if (same) return same;
    const used = studiesUsing('necropsy', nec).map((st) => trimProtocol(st.trimProtocolId)).filter((t) => t && !t.obsolete);
    return used[0] || null;
  }

  function createProtocol({ params, body }) {
    const kind = params[0];
    const copy = body.copyFrom ? getProtocol(kind, body.copyFrom) : null;
    const name = text(body.name, 120) || (copy ? `${copy.name} (copy)` : '');
    if (!name) fail('Give the protocol a name.');
    if (protoList(kind).some((p) => p.name.toLowerCase() === name.toLowerCase())) fail(`There is already a ${kind} protocol called "${name}".`);
    const rows = copy ? structuredClone(kind === 'trim' ? { organs: copy.organs } : { steps: copy.steps }) : protocolRows(kind, body);
    const p = {
      id: nextProtocolId(kind), name, description: text(body.description ?? copy?.description, 500), date: clock.today(), approved: false, obsolete: false,
      approvedBy: '', dateApproved: '', instructions: text(body.instructions ?? copy?.instructions, 2000), source: 'pilot', zaphodId: null,
      ...(kind === 'necropsy' ? { weighAnimal: body.weighAnimal == null ? (copy ? copy.weighAnimal : true) : !!body.weighAnimal,
        perfusion: ['', 'whole', 'lung', 'liver'].includes(body.perfusion) ? body.perfusion : (copy?.perfusion || ''),
        collections: PROT.collectionsOf(body.collections ?? copy?.collections) } : {}),
      ...rows,
    };
    protoList(kind).push(p);
    ensureOrgans((kind === 'trim' ? p.organs : p.steps).map((r) => r.organ), 'protocol');
    audit('PROTOCOL_CREATED', `protocol-${kind}`, p.id, copy ? `${name}, copied from ${copy.name}` : name);
    commit();
    return { id: p.id };
  }

  function editProtocol({ params, body }) {
    const [kind, id] = params;
    const p = getProtocol(kind, id);
    if (p.obsolete) fail('This protocol is obsolete. Restore it before editing.');
    const name = body.name == null ? p.name : text(body.name, 120);
    if (!name) fail('Give the protocol a name.');
    if (protoList(kind).some((x) => x !== p && x.name.toLowerCase() === name.toLowerCase())) fail(`There is already a ${kind} protocol called "${name}".`);
    Object.assign(p, { name, description: body.description == null ? p.description : text(body.description, 500), instructions: body.instructions == null ? p.instructions : text(body.instructions, 2000) });
    if (kind === 'necropsy') {
      if (body.weighAnimal != null) p.weighAnimal = !!body.weighAnimal;
      if (body.perfusion != null && ['', 'whole', 'lung', 'liver'].includes(body.perfusion)) p.perfusion = body.perfusion;
      // Fields left out of the body keep what was saved.
      if (body.collections != null) p.collections = PROT.collectionsOf({ ...PROT.collectionsOf(p.collections), ...body.collections });
    }
    if (body.steps || body.organs) Object.assign(p, protocolRows(kind, body));
    const wasApproved = p.approved;
    if (wasApproved) { p.approved = false; p.approvedBy = ''; p.dateApproved = ''; }
    ensureOrgans((kind === 'trim' ? p.organs : p.steps).map((r) => r.organ), 'protocol');
    audit('PROTOCOL_EDITED', `protocol-${kind}`, p.id, wasApproved ? 'Edited; it needs approving again' : 'Edited');
    commit();
    return protocolDetail({ params });
  }

  function setProtocolFlag(action) {
    return ({ params, body }) => {
      const [kind, id] = params;
      const p = getProtocol(kind, id);
      if (action === 'approve') {
        const problems = PROT.protocolProblems(p, kind);
        if (problems.length) fail(`Before approving: ${problems.join(' ')}`);
        if (p.obsolete) fail('An obsolete protocol cannot be approved.');
        Object.assign(p, { approved: true, approvedBy: by(), dateApproved: clock.today() });
      } else if (action === 'obsolete') p.obsolete = true;
      else p.obsolete = false;
      audit(`PROTOCOL_${action.toUpperCase()}`, `protocol-${kind}`, p.id, text(body?.reason, 200) || p.name);
      commit();
      return protocolDetail({ params });
    };
  }

  // Protocols, study links, dictionaries and reference ranges from Zaphod (export_zaphod_reference.sql), or one protocol
  // from a pasted table. With ?preview=1 it says what would change and changes nothing.
  function importProtocols({ body, query }) {
    const preview = query.preview === '1';
    let parsed;
    try {
      if (body.format === 'zaphod') parsed = PROT.parseZaphodExport(String(body.text || ''));
      else if (body.format === 'table') {
        const t = PROT.parseProtocolTable(String(body.text || ''), text(body.name, 120));
        if (!t.name) fail('Give the protocol a name.');
        const base = { zaphodId: null, description: '', date: clock.today(), approved: false, obsolete: false, approvedBy: '', dateApproved: '', instructions: '' };
        parsed = { source: 'table', studies: [], dictionaries: null,
          necropsy: body.kind !== 'trim' && t.steps.length ? [{ ...base, name: t.name, weighAnimal: true, perfusion: '', steps: t.steps }] : [],
          trim: body.kind !== 'necropsy' && t.organs.length ? [{ ...base, name: t.name, organs: t.organs }] : [] };
        if (!parsed.necropsy.length && !parsed.trim.length) fail(body.kind === 'trim' ? 'A trim protocol needs a Block column.' : 'A necropsy protocol needs organ rows with Weigh, Fixative or Sequence columns, or no Block column.');
      } else fail('Choose what to import.');
    } catch (e) { if (e instanceof R.DomainError) throw e; fail(e.message); }
    const opts = { linkStudies: true, dictionaries: true, ranges: true, ...(body.options || {}) };
    // A Zaphod protocol is the same protocol only if it has the same Zaphod ID (Zaphod can hold two protocols with one name).
    const match = (kind, p) => (p.zaphodId != null
      ? protoList(kind).find((x) => x.source === 'zaphod' && x.zaphodId === p.zaphodId)
      : protoList(kind).find((x) => x.name.toLowerCase() === p.name.toLowerCase())) || null;
    const LISTS = ['sites', 'morphology', 'shapes', 'colors', 'consistencies', 'fates', 'conditions', 'physicalIds', 'fixatives', 'freezes'];
    const d = parsed.dictionaries;
    const plan = {
      necropsy: parsed.necropsy.map((p) => ({ name: p.name, rows: p.steps.length, action: match('necropsy', p) ? 'update' : 'add', approved: p.approved, obsolete: p.obsolete })),
      trim: parsed.trim.map((p) => ({ name: p.name, rows: p.organs.length, action: match('trim', p) ? 'update' : 'add', approved: p.approved, obsolete: p.obsolete })),
      studies: parsed.studies.map((st) => ({ zap: st.zap, inPilot: state.studies.some((x) => x.zap === st.zap.toUpperCase()),
        necropsy: parsed.necropsy.find((p) => p.zaphodId === st.necropsyZaphodId)?.name || '', trim: parsed.trim.find((p) => p.zaphodId === st.trimZaphodId)?.name || '' })),
      dictionaries: d ? {
        organs: d.organs.length, newOrgans: d.organs.filter((o) => !libOrgan(o.name)).length, diagnoses: d.diagnoses.length, newDiagnoses: d.diagnoses.filter((x) => !libDx(x.term)).length,
        lists: Object.fromEntries(LISTS.map((k) => [k, d[k].length])), chemistryRanges: d.chemistryRanges.length, hematologyRanges: d.hematologyRanges.length,
      } : null,
      exportedAt: parsed.exportedAt || '', database: parsed.database || '',
    };
    if (preview) return { plan };

    const source = parsed.source === 'zaphod' ? 'zaphod' : 'pilot';
    const idMap = { necropsy: new Map(), trim: new Map() };
    for (const kind of ['necropsy', 'trim']) {
      for (const p of parsed[kind]) {
        const existing = match(kind, p);
        // Zaphod has no collections: a protocol replaced by an import keeps the boxes ticked in the LIMS.
        const fields = { ...p, source, approvedBy: p.approvedBy || '', dateApproved: p.dateApproved || '',
          ...(kind === 'necropsy' ? { collections: PROT.collectionsOf(existing?.collections ?? p.collections) } : {}) };
        if (existing) { Object.assign(existing, fields, { id: existing.id }); idMap[kind].set(p.zaphodId, existing.id); }
        else { const np = { id: nextProtocolId(kind), ...fields }; protoList(kind).push(np); idMap[kind].set(p.zaphodId, np.id); }
        ensureOrgans((kind === 'trim' ? p.organs : p.steps).map((r) => r.organ), source);
      }
    }
    let linked = 0;
    if (opts.linkStudies) {
      for (const st of parsed.studies) {
        const pilot = state.studies.find((x) => x.zap === st.zap.toUpperCase());
        if (!pilot) continue;
        if (idMap.necropsy.has(st.necropsyZaphodId)) pilot.necropsyProtocolId = idMap.necropsy.get(st.necropsyZaphodId);
        if (idMap.trim.has(st.trimZaphodId)) pilot.trimProtocolId = idMap.trim.get(st.trimZaphodId);
        linked++;
      }
    }
    let organsAdded = 0; let dxAdded = 0; let listsReplaced = 0; let rangesLoaded = 0;
    if (d && opts.dictionaries) {
      for (const o of d.organs) {
        const ex = libOrgan(o.name);
        if (ex) { ex.paired = ex.paired || o.paired; if (o.sex !== 'N') ex.sex = o.sex; continue; }
        organsAdded += ensureOrgans([o.name], 'zaphod');
        const added = libOrgan(o.name);
        if (added) { added.paired = o.paired; if (o.sex !== 'N') added.sex = o.sex; }
      }
      for (const x of d.diagnoses) {
        if (libDx(x.term)) continue;
        // Zaphod's Code says what a diagnosis asks for: Np a neoplasm type, HN the hematopoietic neoplasm (lymphoma,
        // leukemia ...) of the animal, Hx a hematopoietic neoplasm in this organ, Gr a severity. All but Gr and blank are
        // neoplasms (the lab, December 2026: organ involvement stays a hematopoietic neoplasm).
        const neoplasm = /^(np?|hn|hx)$/i.test(x.code);
        const list = TERM.sendList(neoplasm);
        const organ = x.organ ? libOrgan(x.organ) : null;
        state.library.diagnoses.push({ term: x.term, organs: organ ? [organ.name] : ['*'], neoplasm, system: organ?.system || 'general', active: true, source: 'zaphod',
          zaphodCode: x.code, send: { list, ...codeAgainstSend(list, TERM.guessSendTerm(x.term)) } });
        dxAdded++;
      }
      for (const k of LISTS) if (d[k].length) { state.library.lists[k] = [...new Set(d[k])]; listsReplaced++; }
      // The necropsy and pathology rules recognize these fates by name, so they stay in the list.
      for (const f of ['Scheduled euthanasia', 'Moribund euthanasia', 'Found dead']) {
        if (!state.library.lists.fates.some((x) => x.toLowerCase() === f.toLowerCase())) state.library.lists.fates.push(f);
      }
      state.library.zaphodLists = { severity: d.severity, distribution: d.distribution, neoplasm: d.neoplasm, hn: d.hn };
      state.library.source = 'Zaphod dictionaries with the pilot starter list';
      state.library.updatedAt = clock.now();
    }
    if (d && opts.ranges) {
      const speciesKey = (name) => Object.entries(SPECIES).find(([, v]) => v.name.toLowerCase().slice(0, 4) === String(name).toLowerCase().slice(0, 4))?.[0] || null;
      for (const r of [...d.chemistryRanges, ...d.hematologyRanges]) {
        const key = speciesKey(r.species);
        if (!key) continue;
        const target = (state.bloodwork.ranges[key] ||= {});
        for (const [col, v] of Object.entries(r.values)) {
          const code = BW.analyteCode(col.replace(/range$/i, '').replace(/percent$/i, '%').replace(/plus$/i, '+'));
          const range = BW.parseRange(v);
          if (code && range) { target[code] = { low: range.low, high: range.high }; rangesLoaded++; }
        }
      }
    }
    audit('PROTOCOLS_IMPORTED', 'library', 0, `${source === 'zaphod' ? 'Zaphod export' : 'Pasted table'}: ${parsed.necropsy.length} necropsy and ${parsed.trim.length} trim protocols; ${linked} studies linked; ${organsAdded} organs and ${dxAdded} diagnoses added; ${listsReplaced} lists replaced; ${rangesLoaded} reference ranges`);
    commit();
    return { plan, linked, organsAdded, diagnosesAdded: dxAdded, listsReplaced, rangesLoaded };
  }

  // ---------- bloodwork ----------
  const BWS = () => state.bloodwork;
  // How the browser listens to an analyzer's serial port: as PuTTY was set up (Connection > Serial), saved with the data.
  const serialSettings = () => ({ ...SERIAL_DEFAULTS, ...(state.settings.serialListener || {}) });
  const getResult = (id) => BWS().results.find((r) => r.id === Number(id)) || (() => { throw new HttpError(404, 'Result not found.'); })();
  const getCytology = (id) => BWS().cytology.find((c) => c.id === Number(id)) || (() => { throw new HttpError(404, 'Cytology record not found.'); })();
  const instrumentName = (code) => BW.INSTRUMENTS[code]?.name || code;

  // The sample ID typed on the analyzer is the MHL number; also accept it without the letter when only one MHL# fits.
  // An MHL number on a follow-on has a line on each request: see pickRow.
  function subjectByPhl(sampleId, { requestNumber = '', area = '' } = {}) {
    const n = BW.normalizeSampleId(sampleId);
    if (n.length < 6) return null;
    const exact = state.subjects.filter((s) => s.phl === n);
    if (exact.length) return pickRow(exact, { requestNumber, area });
    // A label from before December 2026 has a letter after the eight digits (26000404A); the number is now 26000404.
    const digits = (n.match(/^(\d{8})[A-Z]$/) || [])[1];
    if (digits) { const d = state.subjects.filter((s) => s.phl === digits); if (d.length) return pickRow(d, { requestNumber, area }); }
    const loose = state.subjects.filter((s) => s.phl.slice(0, 8) === n);
    return new Set(loose.map((s) => s.phl)).size === 1 ? pickRow(loose, { requestNumber, area }) : null;
  }
  // Of the lines one MHL number has (its first request and its follow-ons): the one on the request named (the request
  // field of a slide label), else one on an open request (one that includes the work area, if given), the newest; else
  // its first line.
  function pickRow(rows, { requestNumber = '', area = '' } = {}) {
    if (rows.length === 1) return rows[0];
    const raw = String(requestNumber || '').trim().toUpperCase();
    const want = [raw, raw.replace(/^(HP|PA)(?=\d)/, '')].filter(Boolean);
    const named = want.length ? rows.find((x) => want.includes(requestOf(x)?.number)) : null;
    if (named) return named;
    const open = rows.filter((x) => requestOf(x)?.status === 'Open');
    // A line already in that area (a slide being scanned), else one whose request includes it.
    const inArea = area ? open.filter((x) => x.area === area) : [];
    const withArea = area ? open.filter((x) => requestOf(x).areas.includes(area)) : [];
    const firsts = rows.filter((x) => !x.originId);
    const pool = inArea.length ? inArea : withArea.length ? withArea : open.length ? open : firsts.length ? firsts : rows;
    return [...pool].sort((a, b) => b.requestId - a.requestId)[0];
  }

  function analyteView(r, subject) {
    const species = subject?.species || 'MOUSE';
    return r.analytes.map((a) => {
      const info = BW.analyteInfo(a.code);
      // A unit printed by the analyzer that is not the usual one (say glucose in mmol/L) is kept, and the lab's
      // range, which is in the usual unit, is not applied to it.
      const otherUnit = a.unit && info?.unit && BW.sameUnit(a.unit, info.unit) === false;
      const range = otherUnit ? (a.range ? { ...a.range, source: 'instrument' } : null) : BW.rangeFor(a.code, species, BWS().ranges, a.range, subject?.sex || '');
      return { ...a, name: info?.name || a.code, unit: a.unit || info?.unit || '', range, labFlag: BW.flagFor(a.value, range), unitNote: otherUnit ? `Printed in ${a.unit}, not ${info.unit}` : '' };
    });
  }

  function resultSummary(r) {
    const subject = r.subjectId ? state.subjects.find((s) => s.id === r.subjectId) : null;
    const req = subject ? requestOf(subject) : null;
    const flagged = analyteView(r, subject).filter((a) => a.labFlag || ['H', 'L'].includes(a.flag)).length;
    return { id: r.id, kind: r.kind, instrument: r.instrument, instrumentName: instrumentName(r.instrument), panel: r.panel, sampleId: r.sampleId,
      subjectId: subject?.id || null, phl: subject?.phl || null, label: subject?.label || '', groupCode: subject?.groupCode || '', requestId: req?.id || null,
      requestNumber: req?.number || null, zap: req ? studyOf(req)?.zap || null : null, testedOn: r.testedOn, testedAt: r.testedAt, status: r.status,
      analytes: r.analytes.length, flagged, runId: r.runId, fileName: BWS().runs.find((x) => x.id === r.runId)?.fileName || '', rejectReason: r.rejectReason };
  }

  // ---------- importing: printouts and sheets ----------
  // Every printout text that reaches the LIMS (from the listener, pasted, or a PuTTY log) is first kept as it arrived:
  // a capture. Nothing is lost when it cannot be read, a person can see exactly what the analyzer sent (invisible
  // characters shown), and it can be read again once the reader is improved. Hemavet sheets are read as before.
  function importBloodwork({ body }) {
    const fileName = text(body.fileName, 200) || 'Pasted text';
    if (Array.isArray(body.grid)) {
      const truncated = body.grid.length > 300 || body.grid.some((r) => Array.isArray(r) && r.length > 500);
      const grid = body.grid.slice(0, 300).map((r) => (Array.isArray(r) ? r.slice(0, 500).map((c) => text(c, 80)) : []));
      const h = BW.parseHemavetGrid(grid, text(body.layout, 20));
      const parsed = h.results.filter((p) => p.analytes.length);
      if (!parsed.length) fail('No results were found in this file. It should be a VetScan VS2 or Piccolo printout captured by PuTTY, or a Hemavet DMS export.');
      const out = storeParsed(parsed, { fileName, source: text(body.source, 20) || 'file', layout: h.layout, truncated });
      commit();
      return out;
    }
    if (typeof body.text !== 'string') fail('Choose a file to import.');
    const source = ['serial', 'paste', 'file', 'folder'].includes(body.source) ? body.source : 'file';
    const instrument = ['VS2', 'PICCOLO'].includes(body.instrument) ? body.instrument : '';
    // The same file or text again (a PuTTY log imported twice, or an instrument-folder file left there because it could
    // not be read, or not all of it) uses the capture it made before: its results are found already imported.
    const same = source !== 'serial' ? capturesRead().find((c) => c.status !== 'JOINED' && !c.textDropped && c.source === source && c.fileName === fileName
      && c.length === body.text.length && c.text === body.text.slice(0, CAPTURE_MAX)) : null;
    if (same) {
      if (instrument) same.instrument = instrument;
      const out = readCapture(same, { instrument: instrument || same.instrument, fullText: body.text, replace: false, quiet: same.status === 'NOT_READ' });
      pruneCaptures(); commit(); return out;
    }
    const cap = saveCapture({ source, fileName, raw: body.text, session: text(body.session, 60), instrument });
    // A capture from the listener that continues a printout (the analyzer paused for longer than the listener waits) is
    // read together with the one before it from the same listening session: when it starts part way through a printout,
    // or the one before was only a printout's start. Only if that came in the last two minutes, nobody has touched its
    // results, and the two do not both have a result for the same analyte (then they are two printouts).
    if (source === 'serial' && cap.session) {
      const prev = capturesRead().filter((c) => c.id !== cap.id && c.session === cap.session && !c.joinedInto && BW.cleanPrintout(c.text).trim()).at(-1);
      if (prev && !prev.textDropped && msBetween(prev.at, cap.at) <= JOIN_WINDOW_MS && resultsOfCaptures(chainOf(prev)).every(untouched)) {
        const before = chainOf(prev).map((c) => c.text).join('\n');
        const continues = BW.startsMidPrintout(body.text) || (BW.printoutHeadOnly(BW.trailingPart(before)) && !BW.startsWithHeader(body.text));
        const had = BW.analyteCodes(BW.trailingPart(before));
        const overlap = [...BW.analyteCodes(BW.leadingPart(body.text))].some((code) => had.has(code));
        if (continues && !overlap) { cap.joinedTo = prev.id; prev.joinedInto = cap.id; prev.status = 'JOINED'; }
      }
    }
    const out = readCapture(cap, { instrument, fullText: body.text });
    pruneCaptures();
    commit();
    return out;
  }

  // Reads a capture (with any it was joined to): its results replace the untouched ones of its earlier reads.
  // fullText: the whole text as it arrived, on its first read (only the first 200,000 characters are kept). replace:
  // whether results of earlier reads that nobody has touched are replaced (reading again) or found already imported (the
  // same file again). Results of earlier reads that are kept, rejected ones too, are never imported a second time.
  function readCapture(cap, { instrument = '', again = false, fullText = null, replace = true, quiet = false } = {}) {
    const chain = chainOf(cap);
    if (chain.some((c) => c.textDropped)) fail('Part of this capture was removed to save space, so it cannot be read again.');
    const all = [...chain.slice(0, -1).map((c) => c.text), fullText ?? cap.text].join('\n');
    let parsed = BW.splitPrintouts(all.slice(0, 1_000_000)).map(BW.parseAbaxis);
    // A printout without its header line (a capture that started mid-print) does not say which analyzer it came from:
    // the analyzer chosen on the page decides, else the rest of the text. One that says is taken at its word.
    const chosen = ['VS2', 'PICCOLO'].includes(instrument) ? instrument : '';
    const stated = parsed.find((p) => p.instrumentStated)?.instrument;
    parsed.forEach((p) => { if (!p.instrumentStated) p.instrument = chosen || stated || 'ABAXIS'; });
    parsed = parsed.filter((p) => p.analytes.length);
    if (!parsed.length) {
      // Not read: kept (with what it holds) so a person can look at it. A printout's start waits for the rest.
      const stats = BW.captureStats(cap.text);
      const waiting = !!cap.session && BW.printoutHeadOnly(BW.trailingPart(all));
      cap.status = cap.runIds.length ? cap.status : 'NOT_READ';
      cap.error = stats.garbled ? 'Mostly unreadable characters: check that the speed, data bits, parity and stop bits match the analyzer.'
        : waiting ? 'Only the start of a printout so far; the rest is read with it when it arrives.'
          : !BW.cleanPrintout(all).trim() ? 'Nothing but blank lines or invisible characters arrived.'
            : 'No results were found in it. It should be a VetScan VS2 or Piccolo printout; open the capture to see what the analyzer sent.';
      if (!quiet) audit('BLOODWORK_NOT_READ', 'bloodwork', cap.id, `${cap.fileName}: ${cap.error}`);
      return { imported: 0, matched: 0, unmatched: 0, duplicates: 0, truncated: false, results: [], replaced: 0, captureId: cap.id, joinedTo: cap.joinedTo || null, error: cap.error, waiting };
    }
    const replaced = replace ? resultsOfCaptures(chain).filter(untouched) : [];
    const gone = new Set(replaced.map((r) => r.id));
    BWS().results = BWS().results.filter((r) => !gone.has(r.id));
    const known = resultsOfCaptures(chain).filter((r) => !gone.has(r.id));
    const out = storeParsed(parsed, { fileName: cap.fileName, source: cap.source, truncated: all.length > 1_000_000 || (fullText == null && chain.some((c) => c.cut)), captureId: cap.id, known,
      note: [again ? 'read again' : '', cap.joinedTo ? `joined to capture ${cap.joinedTo}` : '', replaced.length ? `${replaced.length} earlier result${replaced.length === 1 ? '' : 's'} replaced` : ''].filter(Boolean).join(', ') });
    cap.runIds.push(out.runId);
    cap.status = out.truncated ? 'PARTIAL' : 'READ';
    cap.error = cap.cut ? `Only the first 200,000 characters of it are kept${fullText == null ? '' : ' (all of it was read this time)'}, so reading it again reads those; import the original file for the rest.` : '';
    cap.imported = out.imported; cap.duplicates = out.duplicates;
    return { ...out, replaced: replaced.length, captureId: cap.id, joinedTo: cap.joinedTo || null };
  }

  // Results of parsed printouts or sheets, matched to MHL numbers; one already imported (same analyzer, animal or sample
  // ID, date, time and values) is skipped.
  function storeParsed(parsed, { fileName, source, layout = '', truncated = false, captureId = null, note = '', known = [] }) {
    const run = { id: nextId(), fileName, kind: parsed[0].kind, instrument: parsed[0].instrument, layout, importedAt: clock.now(), importedBy: by(), source, count: 0, captureId };
    if (parsed.length > 500) truncated = true;
    const out = { imported: 0, matched: 0, unmatched: 0, duplicates: 0, truncated, results: [] };
    const valuesKey = (analytes) => analytes.map((a) => `${a.code}=${a.value ?? a.text}`).join(';');
    for (const p of parsed.slice(0, 500)) {
      const subject = subjectByPhl(p.sampleId, { area: 'BLOOD' });
      const sampleId = text(p.sampleId, 40);
      const testedOn = isDate(p.testedOn) ? p.testedOn : clock.today();
      const sameInstrument = (x) => x.instrument === p.instrument || p.instrument === 'ABAXIS' || x.instrument === 'ABAXIS';
      const same = (x) => x.kind === p.kind && sameInstrument(x) && x.testedOn === testedOn && x.testedAt === (p.testedAt || '')
        && (subject ? x.subjectId === subject.id : x.sampleId === sampleId) && valuesKey(x.analytes) === valuesKey(p.analytes);
      const dup = BWS().results.find((x) => x.status !== 'REJECTED' && same(x)) || known.find(same);
      if (dup) { out.duplicates++; continue; }
      const r = {
        id: nextId(), runId: run.id, kind: p.kind, instrument: p.instrument, panel: text(p.panel, 80), sampleId, subjectId: subject?.id ?? null,
        testedOn, testedAt: text(p.testedAt, 5), testNumber: text(p.testNumber, 20), rotorLot: text(p.rotorLot, 30), serial: text(p.serial, 30),
        qc: text(p.qc, 60), indices: p.indices ? { hem: text(p.indices.hem, 4), lip: text(p.indices.lip, 4), ict: text(p.indices.ict, 4) } : null,
        analytes: p.analytes.slice(0, 80).map((a) => ({ code: a.code, value: Number.isFinite(a.value) ? a.value : null, text: text(a.text, 20), prefix: ['<', '>'].includes(a.prefix) ? a.prefix : '',
          unit: text(a.unit, 20), flag: text(a.flag, 3).toUpperCase(), range: a.range && Number.isFinite(a.range.low) ? { low: a.range.low, high: a.range.high } : null })),
        raw: text(p.raw, 8000), status: subject ? 'TO_REVIEW' : 'UNMATCHED', comment: '', reviewedBy: null, reviewedAt: null, chargeId: null, rejectReason: '',
        history: [{ at: clock.now(), by: by(), action: `Imported from ${fileName}${note ? ` (${note})` : ''}` }],
      };
      BWS().results.push(r);
      out.imported++; if (subject) out.matched++; else out.unmatched++;
      out.results.push(resultSummary(r));
    }
    run.count = out.imported;
    BWS().runs.push(run);
    audit('BLOODWORK_IMPORTED', 'bloodwork', run.id, `${fileName}${note ? ` (${note})` : ''}: ${out.imported} results (${out.unmatched} unmatched${out.duplicates ? `, ${out.duplicates} already imported` : ''})`);
    return { runId: run.id, layout, ...out };
  }

  // ---------- analyzer captures ----------
  const CAPTURE_MAX = 200_000;        // characters kept of one capture
  const CAPTURE_BUDGET = 600_000;     // of all captures together, as saved (the standalone keeps everything in the browser)
  const CAPTURE_KEEP = 300;           // capture records kept
  const JOIN_WINDOW_MS = 120_000;
  const capturesRead = () => BWS().captures || [];   // for reading: a GET changes nothing
  const getCapture = (id) => capturesRead().find((c) => c.id === Number(id)) || (() => { throw new HttpError(404, 'Capture not found.'); })();
  const msBetween = (a, b) => Math.abs(new Date(b).getTime() - new Date(a).getTime());
  // Its results nobody has looked at since (to review or unmatched, never assigned, edited or reopened).
  const untouched = (r) => (r.status === 'TO_REVIEW' || r.status === 'UNMATCHED') && (r.history || []).length <= 1;
  // The capture and those joined to it before, oldest first.
  function chainOf(c) {
    const out = []; const seen = new Set();
    for (let x = c; x && !seen.has(x.id); x = x.joinedTo ? capturesRead().find((y) => y.id === x.joinedTo) : null) { seen.add(x.id); out.unshift(x); }
    return out;
  }
  const resultsOfCaptures = (caps) => { const runs = new Set(caps.flatMap((c) => c.runIds || [])); return BWS().results.filter((r) => runs.has(r.runId)); };
  function saveCapture({ source, fileName, raw, session, instrument }) {
    const c = { id: nextId(), at: clock.now(), by: by(), source, fileName, session: session || '', instrument, length: raw.length, text: raw.slice(0, CAPTURE_MAX), cut: raw.length > CAPTURE_MAX,
      textDropped: false, status: 'NOT_READ', error: '', runIds: [], imported: 0, duplicates: 0, joinedTo: null, joinedInto: null };
    (BWS().captures ||= []).push(c);
    return c;
  }
  // Read captures (oldest first) give up their text when all of them together pass the budget, and their record past
  // the count; ones not read are kept until a person removes them.
  function pruneCaptures() {
    const list = BWS().captures || [];
    const size = (c) => JSON.stringify(c.text).length;   // control characters take six characters each when saved
    const read = (c) => (c.status === 'READ' || c.status === 'PARTIAL') && !c.joinedInto;   // a read chain, by its last part
    const newest = list.at(-1);
    let total = list.reduce((n, c) => n + size(c), 0);
    for (const c of list) {
      if (total <= CAPTURE_BUDGET) break;
      if (read(c) && !c.textDropped && c !== newest) for (const x of chainOf(c)) { total -= size(x) - 2; x.text = ''; x.textDropped = true; }
    }
    // Past the count, whole read chains go, oldest first.
    while (list.length > CAPTURE_KEEP) {
      const head = list.find((c) => read(c) && c !== newest);
      if (!head) break;
      const ids = new Set(chainOf(head).map((x) => x.id));
      for (let i = list.length - 1; i >= 0; i--) if (ids.has(list[i].id)) list.splice(i, 1);
    }
  }
  // The last capture of a chain (one whose later part is missing, say after pruning, counts as the last).
  function headOf(c) {
    let x = c; const seen = new Set();
    while (x.joinedInto && !seen.has(x.id)) { seen.add(x.id); const next = capturesRead().find((y) => y.id === x.joinedInto); if (!next) break; x = next; }
    return x;
  }
  const captureSummary = (c) => ({ id: c.id, at: c.at, by: c.by, source: c.source, fileName: c.fileName, length: c.length, cut: c.cut, textDropped: c.textDropped,
    status: c.status, error: c.error, imported: c.imported, duplicates: c.duplicates, joinedTo: c.joinedTo, joinedInto: c.joinedInto, instrument: c.instrument });
  function listCaptures() {
    return { captures: capturesRead().slice(-100).reverse().map(captureSummary) };
  }
  function captureDetail({ params }) {
    const c = getCapture(params[0]);
    const chain = chainOf(c);
    const head = headOf(c);
    return { capture: { ...captureSummary(c), joinedInto: head === c ? null : c.joinedInto }, text: c.text.slice(0, 60_000), visible: BW.showControls(c.text.slice(0, 60_000)), readable: BW.cleanPrintout(c.text).slice(0, 60_000),
      stats: BW.captureStats(c.text), chain: chain.map(captureSummary), results: resultsOfCaptures(chainOf(head)).map(resultSummary) };
  }
  function readCaptureAgain({ params, body }) {
    const c = getCapture(params[0]);
    if (headOf(c) !== c) fail(`This capture was read together with capture ${headOf(c).id}, which came in after it; read that one again.`);
    // The analyzer chosen ("work it out" clears it) is kept with the capture.
    c.instrument = ['VS2', 'PICCOLO'].includes(body.instrument) ? body.instrument : '';
    const out = readCapture(c, { instrument: c.instrument, again: true });
    pruneCaptures();
    commit();
    return out;
  }
  function removeCapture({ params }) {
    const c = getCapture(params[0]);
    if (headOf(c) !== c) fail(`This capture is part of capture ${headOf(c).id}; remove that one.`);
    const ids = new Set(chainOf(c).map((x) => x.id));
    BWS().captures = capturesRead().filter((x) => !ids.has(x.id));
    audit('CAPTURE_REMOVED', 'bloodwork', c.id, `${c.fileName}${ids.size > 1 ? ` (with ${ids.size - 1} joined to it)` : ''}; its results stay`);
    commit();
    return { ok: true };
  }
  function captureFile({ params }) {
    const c = getCapture(params[0]);
    if (c.textDropped) fail('The text of this capture was removed to save space.');
    return { __file: { name: `analyzer-capture-${c.id}.txt`, type: 'text/plain; charset=utf-8', content: c.text } };
  }

  // MHL numbers on open requests close to a sample ID that matched none (requests with Bloodwork first).
  function nearCandidates() {
    const open = new Map(state.requests.filter((r) => r.status === 'Open').map((r) => [r.id, r]));
    const byPhl = new Map();
    for (const s of state.subjects) if (open.has(s.requestId)) { if (!byPhl.has(s.phl)) byPhl.set(s.phl, []); byPhl.get(s.phl).push(s); }
    const list = [...byPhl.values()].map((rows) => pickRow(rows, { area: 'BLOOD' }))
      .map((s) => ({ subjectId: s.id, phl: s.phl, label: s.label, requestNumber: open.get(s.requestId).number, blood: open.get(s.requestId).areas.includes('BLOOD') }))
      .sort((a, b) => Number(b.blood) - Number(a.blood) || a.phl.localeCompare(b.phl));
    return list;
  }
  const nearMhlNumbers = (sampleId) => BW.nearIds(sampleId, nearCandidates());

  function cytologySummary(c) {
    const subject = state.subjects.find((s) => s.id === c.subjectId);
    const req = subject ? requestOf(subject) : null;
    return { id: c.id, subjectId: c.subjectId, phl: subject?.phl || '', label: subject?.label || '', requestId: req?.id || null, requestNumber: req?.number || '',
      specimen: c.specimen, collectedOn: c.collectedOn, status: c.status, pathologist: c.pathologist, version: c.version, signedAt: c.signedAt };
  }

  // What a necropsy's protocol says was collected and the lab has not received yet (open question 87): a CBC with no
  // hematology result, plasma chemistry with no chemistry result, cytology with no cytology record, for the animal on
  // any of its requests. A tail snip stays a reminder (there is no code for it). Staff can say one is not coming.
  const WAITING_KINDS = { cbc: { label: 'CBC', kind: 'HEMATOLOGY' }, chemistry: { label: 'Plasma chemistry', kind: 'CHEMISTRY' }, cytology: { label: 'Cytology' } };
  function waitingWork() {
    const byId = new Map(state.subjects.map((s) => [s.id, s]));
    const reqById = new Map(state.requests.map((r) => [r.id, r]));
    const got = new Map();   // animal -> kinds received
    const add = (id, k) => { const x = byId.get(id); if (!x) return; const m = x.originId || x.id; if (!got.has(m)) got.set(m, new Set()); got.get(m).add(k); };
    // Only animals still being worked on: a line on an open request (its first request's or a follow-on's), so finished
    // and migrated history does not fill the list.
    const open = new Map();
    for (const x of state.subjects) { const r = reqById.get(x.requestId); if (r?.status === 'Open') { const m = x.originId || x.id; if (!open.has(m)) open.set(m, { line: x, request: r }); } }
    for (const r of BWS().results) if (r.subjectId && r.status !== 'REJECTED') add(r.subjectId, r.kind);
    for (const c of BWS().cytology) add(c.subjectId, 'CYTOLOGY');
    const out = [];
    for (const n of Object.values(state.necropsies)) {
      const subject = byId.get(n.subjectId);
      const where = open.get(n.subjectId);
      if (!subject || !where) continue;
      const req = reqById.get(subject.requestId)?.status === 'Open' ? reqById.get(subject.requestId) : where.request;
      const col = necropsyProtocolOf(n, subject).collections || {};
      const have = got.get(n.subjectId) || new Set();
      const want = Object.entries(WAITING_KINDS).filter(([k, w]) => col[k] && !n.notExpected?.[k] && !have.has(w.kind || 'CYTOLOGY')).map(([k, w]) => ({ key: k, label: w.label }));
      if (!want.length) continue;
      out.push({ subjectId: subject.id, phl: subject.phl, label: subject.label, requestId: req.id, requestNumber: req.number, necropsyDate: n.date, necropsyStatus: n.status, waitingFor: want });
    }
    return out.sort((a, b) => (a.necropsyDate || '').localeCompare(b.necropsyDate || '') || a.phl.localeCompare(b.phl));
  }
  function notExpected({ body }) {
    const subject = getSubject(body.subjectId);
    const n = state.necropsies[mat(subject)];
    if (!n) fail(`${subject.phl} has no necropsy.`);
    const key = text(body.key, 20);
    if (!WAITING_KINDS[key]) fail('Choose CBC, plasma chemistry or cytology.');
    const reason = text(body.reason, 200);
    if (!reason) fail('Say why it is not coming (for example, "not enough blood").');
    (n.notExpected ||= {})[key] = { reason, by: by(), at: clock.now() };
    audit('BLOODWORK_NOT_EXPECTED', 'request', subject.requestId, `${subject.phl}: ${WAITING_KINDS[key].label} not expected. ${reason}`);
    commit();
    return { ok: true };
  }

  function bloodworkHome() {
    const all = BWS().results;
    const sum = (rows) => rows.map(resultSummary);
    return {
      waiting: waitingWork(),
      toReview: sum(all.filter((r) => r.status === 'TO_REVIEW')).sort((a, b) => (a.phl || '').localeCompare(b.phl || '') || a.kind.localeCompare(b.kind)),
      unmatched: (() => { const cands = nearCandidates(); return sum(all.filter((r) => r.status === 'UNMATCHED')).map((r) => ({ ...r, suggestion: BW.bestNearId(r.sampleId, cands) })); })(),
      recent: sum(all.filter((r) => r.status === 'RELEASED' || r.status === 'REJECTED').slice(-40).reverse()),
      runs: BWS().runs.slice(-15).reverse(),
      cytology: BWS().cytology.map(cytologySummary).sort((a, b) => (a.status === 'DRAFT' ? 0 : 1) - (b.status === 'DRAFT' ? 0 : 1) || b.collectedOn.localeCompare(a.collectedOn)),
      ranges: Object.fromEntries(Object.entries(BWS().ranges).map(([k, v]) => [k, Object.keys(v).length])),
      folders: state.settings.instrumentFolders || { chemistry: '', hematology: '' },
      serialListener: serialSettings(),
      captures: { notRead: capturesRead().filter((c) => c.status === 'NOT_READ').length, recent: capturesRead().slice(-12).reverse().map(captureSummary) },
    };
  }

  function bloodworkResult({ params }) {
    const r = getResult(params[0]);
    const subject = r.subjectId ? state.subjects.find((s) => s.id === r.subjectId) : null;
    const req = subject ? requestOf(subject) : null;
    const study = req ? studyOf(req) : null;
    return {
      result: { ...r, instrumentName: instrumentName(r.instrument), fileName: BWS().runs.find((x) => x.id === r.runId)?.fileName || '' },
      analytes: analyteView(r, subject),
      subject: subject ? { id: subject.id, phl: subject.phl, label: subject.label, sex: subject.sex, groupCode: subject.groupCode, species: subject.species } : null,
      request: req ? { id: req.id, number: req.number, piName: piName(req.pi), chargeType: req.chargeType } : null,
      study: study ? { id: study.id, zap: study.zap } : null,
      others: subject ? BWS().results.filter((x) => x.subjectId === subject.id && x.id !== r.id).map(resultSummary) : [],
      suggestions: r.status === 'UNMATCHED' ? nearMhlNumbers(r.sampleId) : [],
      captureId: (() => { const id = BWS().runs.find((x) => x.id === r.runId)?.captureId; return id && capturesRead().some((c) => c.id === id) ? id : null; })(),
      charge: r.chargeId ? chargeView(state.charges.find((c) => c.id === r.chargeId)) : null,
    };
  }

  function assignResult({ params, body }) {
    const r = getResult(params[0]);
    if (!['UNMATCHED', 'TO_REVIEW'].includes(r.status)) fail('Only results that are not yet released can be assigned to an MHL number.');
    const subject = subjectByPhl(body.phl, { area: 'BLOOD' });
    if (!subject) fail(`${text(body.phl, 20) || 'That'} is not an MHL number in the LIMS.`);
    r.subjectId = subject.id; r.status = 'TO_REVIEW';
    r.history.push({ at: clock.now(), by: by(), action: `Assigned to ${subject.phl} (analyzer ID "${r.sampleId}")` });
    audit('BLOODWORK_ASSIGNED', 'request', subject.requestId, `${subject.phl}: ${r.kind.toLowerCase()} result with sample ID "${r.sampleId}"`);
    commit();
    return bloodworkResult({ params });
  }

  function releaseResult({ params, body }) {
    const r = getResult(params[0]);
    if (r.status !== 'TO_REVIEW') fail(r.status === 'UNMATCHED' ? 'Assign the result to an MHL number first.' : `This result is ${r.status.toLowerCase()}.`);
    const subject = getSubject(r.subjectId);
    const req = requestOf(subject);
    const code = BW.INSTRUMENTS[r.instrument]?.charge;
    const charge = req.chargeType === 'C' && code
      ? newCharge(req, { section: 'BLOOD', code, date: r.testedOn, units: 1, subjectId: subject.id }, 'EVENT', { bloodworkResultId: r.id }) : null;
    Object.assign(r, { status: 'RELEASED', reviewedBy: by(), reviewedAt: clock.now(), comment: text(body.comment, 1000), chargeId: charge?.id ?? null });
    r.history.push({ at: clock.now(), by: by(), action: `Reviewed and released${charge ? `; charge ${code} created` : ''}` });
    audit('BLOODWORK_RELEASED', 'request', req.id, `${subject.phl}: ${r.kind.toLowerCase()} from ${instrumentName(r.instrument)}${charge ? `, ${code}` : ''}`);
    commit();
    return bloodworkResult({ params });
  }

  // A printout that did not say which analyzer it came from: the reviewer says, which decides the charge code.
  function setInstrument({ params, body }) {
    const r = getResult(params[0]);
    if (!['UNMATCHED', 'TO_REVIEW'].includes(r.status)) fail('Only results not yet released can be changed.');
    if (r.kind !== 'CHEMISTRY' || !['VS2', 'PICCOLO'].includes(body.instrument)) fail('Choose the VS2 or the Piccolo.');
    r.history.push({ at: clock.now(), by: by(), action: `Analyzer set to ${instrumentName(body.instrument)} (was ${instrumentName(r.instrument)})` });
    r.instrument = body.instrument;
    commit();
    return bloodworkResult({ params });
  }

  function rejectResult({ params, body }) {
    const r = getResult(params[0]);
    if (r.status === 'RELEASED') fail('Reopen the result before rejecting it.');
    if (r.status === 'REJECTED') fail('This result is already rejected.');
    const reason = text(body.reason, 300);
    if (!reason) fail('Give a reason, for example "QC failed, rerun" or "duplicate run".');
    Object.assign(r, { status: 'REJECTED', rejectReason: reason, reviewedBy: by(), reviewedAt: clock.now() });
    r.history.push({ at: clock.now(), by: by(), action: `Rejected: ${reason}` });
    audit('BLOODWORK_REJECTED', 'bloodwork', r.id, `${r.sampleId}: ${reason}`);
    commit();
    return bloodworkResult({ params });
  }

  function reopenResult({ params, body }) {
    const r = getResult(params[0]);
    if (!['RELEASED', 'REJECTED'].includes(r.status)) fail('Only released or rejected results can be reopened.');
    const reason = text(body.reason, 300);
    if (!reason) fail('Give a reason for reopening the result.');
    const charge = r.chargeId ? state.charges.find((c) => c.id === r.chargeId) : null;
    if (charge?.status === 'RELEASED') fail('Its charge has been released for billing. Correct it with an adjustment in the request\'s charges first.');
    if (charge && charge.status !== 'VOID') { charge.status = 'VOID'; charge.voidReason = `Bloodwork reopened: ${reason}`; }
    Object.assign(r, { status: r.subjectId ? 'TO_REVIEW' : 'UNMATCHED', chargeId: null, rejectReason: '' });
    r.history.push({ at: clock.now(), by: by(), action: `Reopened: ${reason}` });
    audit('BLOODWORK_REOPENED', 'bloodwork', r.id, `${r.sampleId}: ${reason}`);
    commit();
    return bloodworkResult({ params });
  }

  function getRanges() { return { ranges: BWS().ranges, species: Object.entries(SPECIES).map(([k, v]) => [k, v.name]) }; }

  function putRanges({ body }) {
    const species = text(body.species, 20);
    if (!SPECIES[species]) fail('Choose a species.');
    if (body.sex != null && !['', 'F', 'M'].includes(body.sex)) fail('Ranges are for both sexes, females (F) or males (M).');
    const sex = body.sex || '';
    const cleaned = {};
    for (const [code, r] of Object.entries(body.ranges || {})) {
      if (!BW.analyteInfo(code)) continue;
      const low = num(r?.low); const high = num(r?.high);
      if (low == null && high == null) continue;
      if ((low != null && !Number.isFinite(low)) || (high != null && !Number.isFinite(high))) fail(`${code}: the range must be numbers.`);
      if (low != null && high != null && low > high) fail(`${code}: the low end is above the high end.`);
      cleaned[code] = { low, high };
    }
    const key = BW.rangeKey(species, sex);
    if (sex && !Object.keys(cleaned).length) delete BWS().ranges[key]; else BWS().ranges[key] = cleaned;
    audit('RANGES_SET', 'bloodwork', 0, `${SPECIES[species].name}${sex ? `, ${sex === 'F' ? 'females' : 'males'}` : ''}: ${Object.keys(cleaned).length} analytes`);
    commit();
    return getRanges();
  }

  function createCytology({ body }) {
    const subject = body.subjectId ? getSubject(body.subjectId) : subjectByPhl(body.phl, { area: 'BLOOD' });
    if (!subject) fail(`${text(body.phl, 20) || 'That'} is not an MHL number in the LIMS.`);
    if (!BW.CYTOLOGY_SPECIMENS.includes(body.specimen)) fail('Choose the specimen.');
    const c = { id: nextId(), subjectId: subject.id, specimen: body.specimen, stain: BW.CYTOLOGY_STAINS[0], collectedOn: clock.today(), slides: 1, counts: {}, rbc: {}, nrbc: null, platelets: '',
      description: '', interpretation: '', status: 'DRAFT', version: 1, pathologist: by(), signedBy: null, signedAt: null, versions: [], amendments: [],
      history: [{ at: clock.now(), by: by(), action: 'Started' }] };
    BWS().cytology.push(c);
    audit('CYTOLOGY_STARTED', 'request', subject.requestId, `${subject.phl}: ${c.specimen}`);
    commit();
    return { id: c.id };
  }

  function cytologyDetail({ params }) {
    const c = getCytology(params[0]);
    const subject = getSubject(c.subjectId);
    const req = requestOf(subject);
    const study = studyOf(req);
    return { cytology: c, summary: BW.differentialSummary(c.counts, c.specimen), cells: BW.DIFFERENTIALS[BW.differentialKind(c.specimen)],
      subject: { id: subject.id, phl: subject.phl, label: subject.label, sex: subject.sex, groupCode: subject.groupCode },
      request: { id: req.id, number: req.number, piName: piName(req.pi) }, study: study ? { id: study.id, zap: study.zap } : null,
      bloodwork: BWS().results.filter((r) => matOfId(r.subjectId) === mat(subject) && r.status === 'RELEASED').map(resultSummary) };
  }

  function saveCytology({ params, body }) {
    const c = getCytology(params[0]);
    if (c.status === 'SIGNED') fail('This cytology report is signed. Amend it (with a reason) to change it.');
    if (body.specimen != null && BW.CYTOLOGY_SPECIMENS.includes(body.specimen)) c.specimen = body.specimen;
    if (body.stain != null && BW.CYTOLOGY_STAINS.includes(body.stain)) c.stain = body.stain;
    if (body.collectedOn != null && isDate(body.collectedOn)) c.collectedOn = body.collectedOn;
    if (body.slides != null && body.slides !== '') {
      const n = Number(body.slides);
      if (!Number.isInteger(n) || n < 1 || n > 50) fail('Slides reviewed: a whole number from 1 to 50.');
      c.slides = n;
    }
    const cells = BW.DIFFERENTIALS[BW.differentialKind(c.specimen)];
    if (body.counts) {
      c.counts = Object.fromEntries(cells.map((k) => {
        const v = body.counts[k]; const n = v === '' || v == null ? 0 : Number(v);
        if (!Number.isInteger(n) || n < 0 || n > 10000) fail(`${k}: enter a whole number of cells.`);
        return [k, n];
      }).filter(([, n]) => n > 0));
    }
    if (body.rbc) c.rbc = Object.fromEntries(BW.RBC_MORPHOLOGY.map((k) => [k, BW.GRADES.includes(body.rbc[k]) ? body.rbc[k] : '']).filter(([, v]) => v));
    if (body.nrbc !== undefined) {
      const n = body.nrbc === '' || body.nrbc == null ? null : Number(body.nrbc);
      if (n != null && (!Number.isInteger(n) || n < 0 || n > 1000)) fail('Nucleated RBCs per 100 WBC must be a whole number.');
      c.nrbc = n;
    }
    if (body.platelets != null && BW.PLATELET_ESTIMATES.includes(body.platelets)) c.platelets = body.platelets;
    if (body.description != null) c.description = text(body.description, 4000);
    if (body.interpretation != null) c.interpretation = text(body.interpretation, 4000);
    c.history = [...c.history, { at: clock.now(), by: by(), action: 'Saved draft' }].slice(-60);
    commit();
    return cytologyDetail({ params });
  }

  function signCytology({ params }) {
    const c = getCytology(params[0]);
    if (c.status === 'SIGNED') fail('This cytology report is already signed.');
    if (!c.interpretation) fail('Before signing: write the interpretation.');
    // A pathologist signs out cytology; the technician releases bloodwork results (open question 32).
    if (state.settings.role !== 'PATHOLOGIST') fail('Cytology is signed out by a pathologist. (In the pilot, choose your role under Settings.)');
    Object.assign(c, { status: 'SIGNED', signedBy: by(), signedAt: clock.now(), pathologist: by() });
    c.versions.push({ version: c.version, signedBy: c.signedBy, signedAt: c.signedAt, snapshot: { specimen: c.specimen, stain: c.stain, slides: c.slides || 1, counts: c.counts, rbc: c.rbc, nrbc: c.nrbc,
      platelets: c.platelets, description: c.description, interpretation: c.interpretation } });
    c.history.push({ at: clock.now(), by: by(), action: `Signed out (version ${c.version})` });
    const subject = getSubject(c.subjectId);
    const { charge, why } = chargeCytologyReview(requestOf(subject), c);
    if (charge) c.chargeIds = [...(c.chargeIds || []), charge.id];
    audit('CYTOLOGY_SIGNED', 'request', subject.requestId, `${subject.phl}: ${c.specimen}, version ${c.version}${charge ? `; ${charge.code} x ${charge.units}` : why ? `; ${why}` : ''}`);
    commit();
    return cytologyDetail({ params });
  }

  function amendCytology({ params, body }) {
    const c = getCytology(params[0]);
    if (c.status !== 'SIGNED') fail('Only a signed report can be amended.');
    if (state.settings.role !== 'PATHOLOGIST') fail('A pathologist amends a cytology report. (In the pilot, choose your role under Settings.)');
    const reason = text(body.reason, 300);
    if (!reason) fail('Give the reason for the amendment.');
    c.amendments.push({ fromVersion: c.version, reason, by: by(), at: clock.now() });
    Object.assign(c, { status: 'DRAFT', version: c.version + 1, signedBy: null, signedAt: null });
    c.history.push({ at: clock.now(), by: by(), action: `Amendment started: ${reason}` });
    commit();
    return cytologyDetail({ params });
  }

  // Released results and signed cytology for one animal, for its bloodwork report.
  function subjectBloodwork({ params }) {
    const subject = getSubject(params[0]);
    const req = requestOf(subject);
    const study = studyOf(req);
    // The animal's results on any of its lines (its first request and follow-ons).
    const results = BWS().results.filter((r) => matOfId(r.subjectId) === mat(subject) && r.status === 'RELEASED')
      .sort((a, b) => a.kind.localeCompare(b.kind) || a.testedOn.localeCompare(b.testedOn))
      .map((r) => ({ ...resultSummary(r), qc: r.qc, indices: r.indices, comment: r.comment, reviewedBy: r.reviewedBy, reviewedAt: r.reviewedAt, analytes: analyteView(r, subject) }));
    const cytology = BWS().cytology.filter((c) => matOfId(c.subjectId) === mat(subject) && c.status === 'SIGNED')
      .map((c) => ({ ...c, summary: BW.differentialSummary(c.counts, c.specimen), cells: BW.DIFFERENTIALS[BW.differentialKind(c.specimen)] }));
    return { subject: { id: subject.id, phl: subject.phl, label: subject.label, sex: subject.sex, groupCode: subject.groupCode, species: subject.species },
      request: { id: req.id, number: req.number, piName: piName(req.pi) }, study: study ? { id: study.id, zap: study.zap, title: study.title } : null, results, cytology };
  }

  // Group means by analyte for a study, from the latest released result of each kind per animal.
  function studyBloodwork({ params }) {
    const s = getStudy(params[0]);
    const animals = studyAnimals(s).sort((a, b) => a.phl.localeCompare(b.phl));
    const groupKeys = [...s.groups.map((g) => g.code), ...(animals.some((a) => !a.groupCode) ? ['(none)'] : [])];
    const latest = (a, kind) => BWS().results.filter((r) => matOfId(r.subjectId) === a.id && r.kind === kind && r.status === 'RELEASED')
      .sort((x, y) => `${y.testedOn}${y.testedAt}`.localeCompare(`${x.testedOn}${x.testedAt}`))[0];
    const control = controlOf(s, groupKeys.filter((k) => animals.some((a) => (a.groupCode || '(none)') === k)));
    const tables = ['HEMATOLOGY', 'CHEMISTRY'].map((kind) => {
      const rows = animals.map((a) => ({ a, r: latest(a, kind) })).filter((x) => x.r);
      const order = (kind === 'HEMATOLOGY' ? BW.HEMATOLOGY : BW.CHEMISTRY).map((x) => x.code);
      const codes = [...new Set(rows.flatMap(({ r }) => r.analytes.filter((x) => x.value != null).map((x) => x.code)))].sort((x, y) => order.indexOf(x) - order.indexOf(y));
      return { kind, animals: rows.length, analytes: codes.map((code) => {
        const info = BW.analyteInfo(code);
        // Each animal's value (for the scatterplots) and the reference range most of them were flagged against.
        const points = rows.map(({ a, r }) => ({ a, v: analyteView(r, a).find((x) => x.code === code) })).filter(({ v }) => v && v.value != null)
          .map(({ a, v }) => ({ phl: a.phl, label: a.label, group: a.groupCode || '(none)', sex: a.sex || 'U', value: v.value, flag: v.labFlag || '', range: v.range }));
        const rangeCount = new Map();
        for (const p of points) if (p.range && (Number.isFinite(p.range.low) || Number.isFinite(p.range.high))) { const k = JSON.stringify([p.range.low ?? null, p.range.high ?? null]); rangeCount.set(k, (rangeCount.get(k) || 0) + 1); }
        const common = [...rangeCount].sort((x, y) => y[1] - x[1])[0];
        const range = common ? { low: JSON.parse(common[0])[0], high: JSON.parse(common[0])[1] } : null;
        const valuesOf = (g) => rows.filter(({ a }) => (a.groupCode || '(none)') === g).map(({ r }) => r.analytes.find((x) => x.code === code)?.value).filter((v) => v != null);
        const ps = dunnettByGroup(groupKeys, valuesOf, control);
        return { code, name: info?.name || code, unit: info?.unit || '', range, points: points.map(({ range: _r, ...p }) => p), groups: groupKeys.map((g) => {
          const d = describe(valuesOf(g));
          return { code: g, n: d.n, mean: sig(d.mean), sd: sig(d.sd), ciLow: sig(d.ciLow), ciHigh: sig(d.ciHigh), p: ps[g] ?? null };
        }) };
      }) };
    });
    return { study: { id: s.id, zap: s.zap, title: s.title }, groupKeys, groups: s.groups, control, tables,
      cytology: BWS().cytology.filter((c) => animals.some((a) => a.id === matOfId(c.subjectId))).map(cytologySummary) };
  }

  function studyBloodworkCsv({ params }) {
    const s = getStudy(params[0]);
    const rows = [['ZAP', 'MHL', 'Animal', 'Group', 'Sex', 'Kind', 'Instrument', 'Date', 'Time', 'Analyte', 'Value', 'Unit', 'Instrument flag', 'Range low', 'Range high', 'Range source', 'Flag']];
    for (const a of studyAnimals(s).sort((x, y) => x.phl.localeCompare(y.phl))) {
      for (const r of BWS().results.filter((x) => matOfId(x.subjectId) === a.id && x.status === 'RELEASED')) {
        for (const v of analyteView(r, a)) rows.push([s.zap, a.phl, a.label, a.groupCode, a.sex, r.kind, instrumentName(r.instrument), r.testedOn, r.testedAt,
          v.code, v.value ?? `${v.prefix}${v.text}`, v.unit, v.flag, v.range?.low, v.range?.high, v.range?.source, v.labFlag]);
      }
    }
    return csvFile(`${s.zap}-bloodwork.csv`, rows);
  }

  // ---------- study reports ----------
  // Printable study-level reports. The necropsy report: groups, animal disposition, gross lesion incidence and each
  // animal's gross findings, organ weights (tables and plots) and bloodwork (tables and scatterplots by group). The
  // pathology report: incidence of microscopic findings, neoplasm tables and each animal's findings by group. Incidences
  // are compared with the first group listed by Fisher's exact test (two-sided, not adjusted for multiple comparisons).
  function studyReportBase(s) {
    const animals = studyAnimals(s).sort((a, b) => a.phl.localeCompare(b.phl));
    const keyOf = (a) => a.groupCode || '(none)';
    const groupKeys = [...s.groups.map((g) => g.code), ...(animals.some((a) => !a.groupCode) ? ['(none)'] : [])];
    const groups = groupKeys.map((code) => {
      const g = s.groups.find((x) => x.code === code);
      const list = animals.filter((a) => keyOf(a) === code);
      return { code, name: g?.name || (code === '(none)' ? 'No group' : ''), sex: g?.sex || '', treatment: g?.treatment || '', n: list.length,
        female: list.filter((a) => a.sex === 'F').length, male: list.filter((a) => a.sex === 'M').length };
    }).filter((g) => g.n > 0);
    const protocol = studyProtocol(s);
    const requests = [...new Set(animals.map((a) => a.requestId))].map((id) => state.requests.find((r) => r.id === id)).filter(Boolean);
    return {
      study: { id: s.id, zap: s.zap, title: s.title, piName: piName(s.pi), inst: s.pi?.inst || '', acuc: s.acuc, protocolName: protocol.name, trimProtocolName: protocol.trimName || '' },
      groups, keys: groups.map((g) => g.code), reference: controlOf(s, groups.map((g) => g.code)), animals, keyOf,
      requests: requests.map((r) => ({ id: r.id, number: r.number, type: REQUEST_TYPES[r.type].name, received: r.received })),
      notes: s.reportNotes || { necropsy: '', pathology: '' }, printedAt: clock.now(), printedBy: by(),
    };
  }
  // p value of each group's incidence against the control group's (the reference); null for the control itself.
  const pVersusReference = (cells, reference) => {
    const ri = reference == null ? 0 : cells.findIndex((c) => c.group === reference);
    if (ri < 0) return cells.map(() => null);
    const ref = cells[ri];
    return cells.map((c, i) => (i === ri || c.group === '(none)' ? null : fisherExact(c.affected, c.examined - c.affected, ref.affected, ref.examined - ref.affected)));
  };

  function studyNecropsyReport({ params }) {
    const s = getStudy(params[0]);
    const base = studyReportBase(s);
    const det = studyDetail({ params });
    const { keyOf, ...rest } = base;
    const animals = base.animals.map((a) => {
      const n = state.necropsies[mat(a)];
      const ok = n?.status === 'APPROVED';
      return { id: a.id, phl: a.phl, label: a.label, group: keyOf(a), sex: a.sex || '', necropsy: n?.status || null, date: n?.date || null, prosector: n?.prosector || '',
        fate: n?.fate || '', condition: n?.condition || '', bodyWeight: n?.bodyWeight ?? null, observations: ok ? n.observations || '' : '',
        findings: ok ? n.organs.flatMap((o) => o.findings.map((f) => ({ organ: o.organ, text: findingText(f) }))) : [],
        notCollected: ok ? n.organs.filter((o) => o.notCollected).map((o) => o.organ) : [] };
    });
    const incidence = det.incidence.map((r) => {
      const cells = base.keys.map((g) => ({ group: g, affected: r.byGroup[g] || 0, examined: det.examined[g] || 0 }));
      return { organ: r.organ, finding: r.morphology, cells, p: pVersusReference(cells, base.reference) };
    });
    return { ...rest, animals, approved: animals.filter((a) => a.necropsy === 'APPROVED').length, examined: det.examined, incidence,
      absolute: det.absolute, relative: det.relative, bloodwork: studyBloodwork({ params }) };
  }

  function studyPathologyReport({ params }) {
    const s = getStudy(params[0]);
    const base = studyReportBase(s);
    const { keyOf, ...rest } = base;
    const sum = studyPathology({ params });
    const keys = base.keys.filter((k) => sum.groupKeys.includes(k));
    const incidence = sum.incidence.map((r) => {
      const cells = keys.map((g) => ({ group: g, ...r.byGroup[g] }));
      return { organ: r.organ, term: r.term, neoplasm: r.neoplasm, cells, p: pVersusReference(cells, base.reference) };
    });
    const signed = base.animals.filter((a) => state.pathology[mat(a)]?.status === 'SIGNED');
    // Neoplasms by organ: animals with each neoplasm, benign or malignant primary, or metastatic.
    const neo = new Map();
    for (const a of signed) {
      for (const t of state.pathology[mat(a)].tissues) for (const dx of t.diagnoses.filter((x) => x.neoplasm)) {
        const kind = dx.origin === 'Metastatic' ? 'Metastatic' : dx.behavior || 'Uncertain';
        const k = `${t.organ}|${dx.term}|${kind}`;
        if (!neo.has(k)) neo.set(k, { organ: t.organ, term: dx.term, kind, animals: {} });
        (neo.get(k).animals[keyOf(a)] ||= new Set()).add(a.id);
      }
    }
    const examinedIn = (organ, g) => sum.examined?.[organ]?.[g] || 0;
    const neoplasms = [...neo.values()].map((r) => {
      const cells = keys.map((g) => ({ group: g, affected: r.animals[g]?.size || 0, examined: examinedIn(r.organ, g) }));
      return { organ: r.organ, term: r.term, kind: r.kind, cells, p: pVersusReference(cells, base.reference) };
    }).sort((x, y) => x.organ.localeCompare(y.organ) || x.kind.localeCompare(y.kind) || x.term.localeCompare(y.term));
    const animals = base.animals.map((a) => {
      const c = state.pathology[mat(a)];
      const rep = c?.status === 'SIGNED' ? animalReport({ params: [a.id] }, { noAntibodies: true }).pathology : null;
      return { id: a.id, phl: a.phl, label: a.label, group: keyOf(a), sex: a.sex || '', status: c?.status || null, signedBy: c?.signedBy || '', signedAt: c?.signedAt || null,
        version: c?.version || null, causeOfDeath: rep?.causeOfDeath || '', comment: rep?.comment || '',
        findings: rep ? rep.tissues.flatMap((t) => t.diagnoses.map((x) => ({ organ: t.organ, text: x.text, neoplasm: x.neoplasm }))) : [],
        nsl: rep ? rep.tissues.filter((t) => t.result === 'NSL').map((t) => t.organ) : [],
        notExamined: rep ? rep.tissues.filter((t) => ['NOT_EXAMINED', 'NOT_PRESENT'].includes(t.result)).map((t) => t.organ) : [] };
    });
    return { ...rest, keys, animals, signed: signed.length, pathologists: [...new Set(signed.map((a) => state.pathology[mat(a)].signedBy).filter(Boolean))],
      incidence, neoplasmSummary: sum.neoplasms, neoplasms, tabulated: sum.tabulated, tabAnimals: sum.animals, notRead: sum.notRead, antibodies: antibodiesUsed(base.animals) };
  }

  function saveReportNotes({ params, body }) {
    const s = getStudy(params[0]);
    const kind = body.kind === 'pathology' ? 'pathology' : 'necropsy';
    s.reportNotes ||= { necropsy: '', pathology: '' };
    s.reportNotes[kind] = text(body.text, 8000);
    audit('STUDY_REPORT_SUMMARY', 'study', s.id, `${s.zap}: ${kind} report summary saved`);
    commit();
    return { ok: true };
  }

  // ---------- IHC ordered with a new request ----------
  const stainSnapshot = (s) => {
    const a = s.assayId ? assayById(s.assayId) : null;
    return { ...s, snapshot: a ? assaySnapshot(a) : null };
  };
  const IHC_SPECIES_OF = { MOUSE: 'Mouse', RAT: 'Rat', HUMAN: 'Human', PDX: 'PDX', ORGANOID: 'Organoid', DOG: 'Canine', MUSXDOG: 'Canine' };
  const IHC_FIXATIVE_OF = Object.fromEntries(REQUEST_FIXATIVES.map(([code]) => [code, ihcFixativeOf(code)]));

  function ihcDraftForRequest({ pi, project, species, fixative, priority, n, phls = [], ihc }) {
    const sampleType = IHC.SAMPLE_TYPES.some(([k]) => k === ihc.sampleType) ? ihc.sampleType : 'BLOCK';
    return readDraft({
      requester: { last: pi.last, first: pi.first, inst: pi.inst }, billTo: pi.last, projectId: project, importance: priority === 'S' ? 'STAT' : 'Routine',
      species: IHC_SPECIES_OF[species] || 'Other', fixativeUsed: IHC_FIXATIVE_OF[fixative] || 'Other',
      samples: Array.from({ length: n }, (_, i) => ({ tissue: text(ihc.tissue, 60) || 'Tissue', blockNo: phls[i] || `#${i + 1}`, type: sampleType })),
      he: ihc.he, unstained: ihc.unstained, stains: ihc.stains, scan: ihc.scan, additional: text(ihc.notes, 2000), reagentAtCost: ihc.reagentAtCost !== false,
    });
  }

  // A multiplex built in the LIMS is ordered only once the IHC lead has approved it (open question 76); its first order is
  // estimated with optimization labor (HP009002 x 8, as for a new antibody) by the IHC rules, and is recorded on it.
  const unapprovedMultiplex = (stains) => stains.map((s) => (s.assayId ? assayById(s.assayId) : null)).filter((a) => a?.multiplexFormat && !a.approvedForOrder);
  function markFirstOrders(w) {
    for (const s of w.stains) {
      const a = s.assayId ? assayById(s.assayId) : null;
      if (a?.multiplexFormat && !a.firstOrder) { a.firstOrder = { ihc: w.number, at: clock.now() }; audit('ASSAY_FIRST_ORDER', 'assay', a.id, `${a.name}: first ordered on ${w.number}, with optimization`); }
    }
  }
  // A multiplex taken off the order that was its first: the first order is now the earliest other open order with it, or
  // none (so the next order is estimated with the optimization again).
  function unmarkFirstOrders(w, hadIds) {
    const now = new Set(w.stains.map((x) => x.assayId).filter(Boolean));
    for (const id of new Set(hadIds)) {
      if (now.has(id)) continue;
      const a = assayById(id);
      if (!a?.multiplexFormat || a.firstOrder?.ihc !== w.number) continue;
      const other = state.ihcRequests.filter((x) => x.id !== w.id && x.status === 'Accepted' && x.stains.some((st) => st.assayId === id)
        && state.requests.find((r) => r.id === x.requestId)?.status !== 'Cancelled').sort((x, y) => x.id - y.id)[0];
      if (other) a.firstOrder = { ihc: other.number, at: other.submittedAt || clock.now() }; else delete a.firstOrder;
      audit('ASSAY_FIRST_ORDER', 'assay', a.id, `${a.name}: taken off ${w.number}; ${other ? `first ordered on ${other.number}` : 'not ordered now, so its next order carries the optimization'}`);
    }
  }
  function approveMultiplex({ params, body }) {
    const a = assayById(Number(params[0]));
    if (!a) throw new HttpError(404, 'Assay not found.');
    if (!a.multiplexFormat) fail(`${a.name} is not a multiplex built in the LIMS.`);
    if (!['IHC_STAFF', 'LAB_MANAGER'].includes(state.settings.role)) fail('The IHC lead approves a new multiplex. (In the pilot, choose your role under Settings: IHC staff or Lab manager.)');
    if (body.approve === false) { if (!a.approvedForOrder) fail(`${a.name} is not approved for ordering.`); delete a.approvedForOrder; audit('ASSAY_MULTIPLEX_UNAPPROVED', 'assay', a.id, `${a.name}: approval withdrawn`); }
    else {
      if (a.approvedForOrder) fail(`${a.name} is already approved for ordering.`);
      a.approvedForOrder = { by: by(), at: clock.now(), note: text(body.note, 200) };
      audit('ASSAY_MULTIPLEX_APPROVED', 'assay', a.id, `${a.name}: approved for ordering${a.approvedForOrder.note ? `. ${a.approvedForOrder.note}` : ''}`);
    }
    commit();
    return assayDetail({ params });
  }

  function attachIhcOrder(request, phls, ihc) {
    const { draft, problems } = ihcDraftForRequest({ pi: request.pi, project: request.project, species: request.species, fixative: request.fixative, priority: request.priority, n: phls.length, phls, ihc });
    if (problems.length) fail(problems.join(' '));
    const notYet = unapprovedMultiplex(draft.stains);
    if (notYet.length) fail(`${notYet.map((a) => `${a.name} (#${a.id})`).join(', ')}: a new multiplex is ordered once the IHC lead has approved it on its catalog page.`);
    if (!draft.stains.length && !draft.he.on && !draft.unstained.on) return null;
    const yy = clock.today().slice(2, 4);
    const w = {
      id: nextId(), number: `MH${yy}-${String(allocate('MH', yy, 1)).padStart(4, '0')}`, status: 'Accepted', source: 'NEW_REQUEST', submittedOn: clock.today(), submittedAt: clock.now(),
      ...draft, stains: draft.stains.map(stainSnapshot), addOn: !!ihc.addOn, copiedFrom: null,
      requestId: request.id, acceptedBy: by(), acceptedAt: clock.now(), declinedBy: null, declinedAt: null, declineReason: '',
    };
    state.ihcRequests.push(w);
    request.webRequestId = w.id;
    markFirstOrders(w);
    audit('IHC_ORDERED', 'ihc', w.id, `${w.number} ordered with ${request.number}: ${IHC.summarize(w, stainLookup(w))}`);
    return w;
  }

  // Estimate lines for the stains chosen in New request, before the request exists.
  function estimateRequestIhc({ body }) {
    const n = Math.max(1, Math.min(500, parseInt(body.n, 10) || 1));
    const { draft, problems } = ihcDraftForRequest({ pi: { last: 'x', first: '', inst: '' }, project: '', species: text(body.species, 20), fixative: text(body.fixative, 20),
      priority: body.priority, n, ihc: body.ihc || {} });
    const notYet = unapprovedMultiplex(draft.stains);
    if (notYet.length) problems.push(`${notYet.map((a) => `${a.name} (#${a.id})`).join(', ')}: a new multiplex is ordered once the IHC lead has approved it on its catalog page.`);
    return { estimate: priceEstimate(draft, assayById, { addOn: !!body.ihc?.addOn }), warnings: IHC.requestWarnings(draft, assayById, clock.today()), problems, summary: IHC.summarize(draft, assayById) };
  }

  // ---------- cost estimates for possible new projects ----------
  // Built before there is a NAS request: priced from the price list, sent to the investigator, then accepted, declined
  // or revised. An accepted estimate is linked to the NAS request the investigator submits (or, in the pilot, makes
  // one), and its price list lines become that NAS request's scope, which New request starts its estimate from.
  const EMONEY = { amount: R.amount, sumMoney: R.sumMoney };
  const getEstimate = (id) => state.estimates.find((e) => e.id === Number(id)) || (() => { throw new HttpError(404, 'Estimate not found.'); })();
  const pricedEstimate = (e) => ESTX.priceEstimate(e, priceList.items, EMONEY, { frozen: e.status !== 'DRAFT' });
  const revisionsOf = (e) => state.estimates.filter((x) => x.number === e.number).sort((a, b) => a.rev - b.rev);
  // The current revision: the latest one not discarded (or, if every revision was discarded, the last of them).
  const latestRevision = (e) => { const all = revisionsOf(e); return all.filter((x) => x.status !== 'DISCARDED').at(-1) || all.at(-1); };
  const currentEstimates = () => [...new Map(state.estimates.map((x) => [x.number, latestRevision(x)])).values()];
  // "EST26-0003 rev 2", as shown on screen, finds EST26-0003.
  const estimateQuery = (q) => q.replace(/\s*rev\s*\d+\s*$/i, '');
  const SECTION_CODES = priceList.sections.map((x) => x.code);
  const FIXATIVES = REQUEST_FIXATIVES.map(([code]) => code);

  // Reads what the editor sends. Drafts may be saved with unfinished lines; sending checks them.
  function readEstimate(b) {
    const inv = b.investigator || {};
    const email = text(inv.email, 120);
    if (email && !MAIL.isAddress(email)) fail('The email address does not look right.');
    const species = text(b.species, 20);
    if (species && !SPECIES[species]) fail('Unknown species.');
    const type = text(b.type, 20);
    if (type && !REQUEST_TYPES[type]) fail('Unknown request type.');
    const n = b.n === '' || b.n == null ? null : Number(b.n);
    if (n != null && (!Number.isInteger(n) || n < 1 || n > 500)) fail('The number of animals or samples must be a whole number from 1 to 500.');
    const validDays = b.validDays === '' || b.validDays == null ? ESTX.VALID_DAYS : Number(b.validDays);
    if (!Number.isInteger(validDays) || validDays < 1 || validDays > 365) fail('An estimate is valid for 1 to 365 days.');
    const phasesIn = Array.isArray(b.phases) ? b.phases : [];
    if (phasesIn.length > ESTX.MAX_PHASES) fail(`An estimate can have at most ${ESTX.MAX_PHASES} phases.`);
    if (phasesIn.reduce((k, ph) => k + (Array.isArray(ph?.lines) ? ph.lines.length : 0), 0) > ESTX.MAX_LINES) fail(`An estimate can have at most ${ESTX.MAX_LINES} lines.`);
    const phases = phasesIn.map((ph, i) => {
      // IHC orders added with "Add IHC and stains": what was chosen, so New request can fill in its step 3 from them.
      const ihc = (Array.isArray(ph?.ihc) ? ph.ihc : []).slice(0, 20).map(readEstimateIhc).filter((o) => o.id);
      const ihcIds = new Set(ihc.map((o) => o.id));
      const pn = ph?.n === '' || ph?.n == null ? null : Number(ph.n);
      if (pn != null && (!Number.isInteger(pn) || pn < 1 || pn > 500)) fail(`${text(ph?.name, 60) || `Phase ${i + 1}`}: the number of animals or samples must be a whole number from 1 to 500.`);
      return {
      name: text(ph?.name, 60) || `Phase ${i + 1}`, n: pn, ihc,
      lines: (Array.isArray(ph?.lines) ? ph.lines : []).map((raw) => {
        const l = raw && typeof raw === 'object' ? raw : {};
        const code = text(l.code, 10).toUpperCase();
        const section = text(l.section, 20).toUpperCase();
        if (!code && !SECTION_CODES.includes(section)) fail('Choose the price list section for each line that is not on the price list.');
        const line = { section, code, units: Math.round(Number(l.units) * 100) / 100 || 0, optional: !!l.optional, note: text(l.note, 200),
          description: code ? '' : text(l.description, 200), unit: code ? '' : text(l.unit, 30), unitPrice: l.unitPrice === '' || l.unitPrice == null ? null : Number(l.unitPrice),
          ...(ihcIds.has(text(l.ihc, 12)) ? { ihc: text(l.ihc, 12) } : {}) };
        // Keep what the list says next to the line, so a sent estimate keeps its wording and prices if the list changes.
        const pr = ESTX.priceLine(line, priceList.items, EMONEY);
        return { ...line, section: pr.section || section, description: pr.description, unit: pr.unit, unitPrice: pr.unitPrice ?? (Number.isFinite(line.unitPrice) ? line.unitPrice : null), priceByHand: pr.priceByHand };
      }),
      };
    });
    // New request and NAS requests find a phase by its name, so two phases may not share one.
    const seenNames = new Set();
    for (const ph of phases) { const k = ph.name.toLowerCase(); if (seenNames.has(k)) fail(`Two phases are called "${ph.name}"; give each phase its own name.`); seenNames.add(k); }
    const assumptions = (Array.isArray(b.assumptions) ? b.assumptions : String(b.assumptions || '').split('\n')).map((x) => text(x, 500)).filter(Boolean).slice(0, 30);
    return {
      investigator: { last: text(inv.last, 100), first: text(inv.first, 100), inst: text(inv.inst, 200), email, phone: text(inv.phone, 30) },
      title: text(b.title, 200), description: text(b.description, 2000), species, fixative: FIXATIVES.includes(b.fixative) ? b.fixative : '10%NBF',
      type, n, validDays, assumptions, phases,
    };
  }

  function readEstimateIhc(o) {
    const st = (Array.isArray(o?.stains) ? o.stains : []).slice(0, 20).map((x) => (x?.assayId ? { assayId: Number(x.assayId), chromogen: ['DAB', 'Red'].includes(x.chromogen) ? x.chromogen : 'DAB' }
      : x?.newAntibody ? { chromogen: 'DAB', newAntibody: { name: text(x.newAntibody.name, 120), manufacturer: text(x.newAntibody.manufacturer, 120), catalog: text(x.newAntibody.catalog, 60), host: text(x.newAntibody.host, 60), supplied: !!x.newAntibody.supplied, notes: '' } } : null))
      .filter((x) => x && (x.assayId ? assayById(x.assayId) : x.newAntibody.name));
    const perBlock = (v, max) => Math.max(1, Math.min(max, parseInt(v, 10) || 1));
    return { id: text(o?.id, 12), stains: st, blocks: Math.max(1, Math.min(500, parseInt(o?.blocks, 10) || 1)), sampleType: IHC.SAMPLE_TYPES.some(([k]) => k === o?.sampleType) ? o.sampleType : 'BLOCK',
      addOn: !!o?.addOn, he: { on: !!o?.he?.on, perBlock: perBlock(o?.he?.perBlock, 10) }, unstained: { on: !!o?.unstained?.on, perBlock: perBlock(o?.unstained?.perBlock, 20) },
      scan: { x20: !!o?.scan?.x20, x40: !!o?.scan?.x40 }, reagentAtCost: o?.reagentAtCost !== false, tissue: text(o?.tissue, 60) };
  }
  // The NAS requests an estimate is linked to, each with the phases it covers (older data: one link, every phase).
  const estimateLinks = (e) => e.nasLinks || (e.nasId ? [{ nasId: e.nasId, phases: (e.phases || []).map((_, i) => i) }] : []);

  function estimateRow(e) {
    const p = pricedEstimate(e);
    const linked = estimateLinks(e).map((l) => state.nas.find((x) => x.id === l.nasId)).filter(Boolean);
    return {
      id: e.id, number: e.number, rev: e.rev, label: ESTX.estimateLabel(e), status: e.status, display: ESTX.displayStatus(e, clock.today()),
      investigator: piName(e.investigator), inst: e.investigator.inst, title: e.title, total: p.total, optionalTotal: p.optionalTotal,
      createdOn: e.createdOn, createdBy: e.createdBy, sentOn: e.sentOn, validUntil: e.validUntil, nasNumber: linked.map((n) => n.number).join(', ') || null,
      requestNumber: linked.flatMap((n) => requestsOfNas(n).map((r) => r.number)).join(', ') || null,
    };
  }

  function listEstimates({ query }) {
    const want = text(query.status, 20).toUpperCase() || 'OPEN';
    const q = estimateQuery(text(query.q, 60)).toLowerCase();
    const today = clock.today();
    // One row per estimate number: its latest revision.
    const latest = currentEstimates();
    const counts = {};
    for (const e of latest) { const d = ESTX.displayStatus(e, today); counts[d] = (counts[d] || 0) + 1; }
    const rows = latest.filter((e) => {
      const d = ESTX.displayStatus(e, today);
      if (want === 'OPEN' ? !['DRAFT', 'SENT'].includes(d) : want === 'ALL' ? d === 'DISCARDED' : d !== want) return false;
      if (!q) return true;
      return [e.number, e.title, e.investigator.last, e.investigator.first, e.investigator.inst].some((v) => String(v || '').toLowerCase().includes(q.replace(/^est\s*/, 'est')));
    }).map(estimateRow);
    rows.sort((a, b) => (b.sentOn || b.createdOn).localeCompare(a.sentOn || a.createdOn) || b.number.localeCompare(a.number));
    return { estimates: rows, counts, validDays: ESTX.VALID_DAYS };
  }

  function estimateDetail({ params }) {
    const e = getEstimate(params[0]);
    const p = pricedEstimate(e);
    const ids = new Set(revisionsOf(e).map((x) => x.id));
    const nas = e.nasId ? state.nas.find((x) => x.id === e.nasId) : null;
    return {
      estimate: e, label: ESTX.estimateLabel(e), display: ESTX.displayStatus(e, clock.today()), priced: p, sendProblems: e.status === 'DRAFT' ? ESTX.sendProblems(e, p) : [],
      latest: latestRevision(e).id === e.id, revisions: revisionsOf(e).map((x) => ({ id: x.id, rev: x.rev, label: ESTX.estimateLabel(x), status: x.status, display: ESTX.displayStatus(x, clock.today()), sentOn: x.sentOn, total: pricedEstimate(x).total })),
      nas: nas ? { id: nas.id, number: nas.number, authorized: nas.authorized, scopeFromEstimate: !!nas.scopeFromEstimate, closed: !!nas.closed,
        requests: requestsOfNas(nas).map((r) => ({ id: r.id, number: r.number, estimatePhase: r.estimatePhase || '' })) } : null,
      links: estimateLinks(e).map((l) => { const n = state.nas.find((x) => x.id === l.nasId); return n ? { phases: l.phases.map((i) => e.phases[i]?.name).filter(Boolean),
        nas: { id: n.id, number: n.number, authorized: n.authorized, scopeFromEstimate: !!n.scopeFromEstimate, closed: !!n.closed, requests: requestsOfNas(n).map((r) => ({ id: r.id, number: r.number, estimatePhase: r.estimatePhase || '' })) } } : null; }).filter(Boolean),
      unlinkedPhases: (() => { const done = new Set(estimateLinks(e).flatMap((l) => l.phases)); return e.nasId ? e.phases.map((ph, i) => ({ index: i, name: ph.name, subtotal: p.phases[i]?.subtotal ?? 0 })).filter((x) => !done.has(x.index)) : []; })(),
      openNas: state.nas.filter((x) => !x.closed && !x.estimateId).map((x) => ({ id: x.id, number: x.number, requester: piName({ last: x.requester.last, first: x.requester.first }), authorized: x.authorized, type: x.type, n: x.n,
        hasScope: Array.isArray(x.scope) && x.scope.length > 0,
        suggested: x.requester.last.toLowerCase() === e.investigator.last.toLowerCase() })),
      copiedFrom: e.copiedFrom ? (() => { const c = state.estimates.find((x) => x.id === e.copiedFrom); return c ? { id: c.id, label: ESTX.estimateLabel(c) } : null; })() : null,
      history: state.audit.filter((a) => a.entity === 'estimate' && ids.has(a.entityId)).slice(-40),
      priceList: { name: priceList.name, status: priceList.status, effectiveFrom: priceList.effectiveFrom },
    };
  }

  function newEstimateRecord(fields, { number = null, rev = 1 } = {}) {
    const yy = clock.today().slice(2, 4);
    return {
      id: nextId(), number: number || `EST${yy}-${String(allocate('EST', yy, 1)).padStart(4, '0')}`, rev, status: 'DRAFT', ...fields,
      priceListName: priceList.name, createdBy: by(), createdOn: clock.today(), updatedBy: by(), updatedAt: clock.now(),
      sentBy: null, sentOn: null, validUntil: null, decidedBy: null, decidedOn: null, declineReason: '', nasId: null,
      supersedes: null, supersededBy: null, statusBeforeRevision: null, copiedFrom: null,
    };
  }

  function createEstimate({ body }) {
    const fields = readEstimate(body);
    if (!fields.investigator.last) fail('Enter the investigator\'s last name.');
    if (!fields.title) fail('Give the project a title.');
    if (!fields.phases.length) fields.phases = [{ name: 'Phase 1', lines: [] }];
    const e = newEstimateRecord(fields);
    state.estimates.push(e);
    audit('ESTIMATE_CREATED', 'estimate', e.id, `${e.number} for ${piName(e.investigator)}: ${e.title}`);
    commit();
    return { id: e.id, number: e.number };
  }

  const mustBeDraft = (e) => { if (e.status !== 'DRAFT') fail(`${ESTX.estimateLabel(e)} has been ${ESTX.STATUS_LABEL[e.status].toLowerCase()}; only a draft can be changed. Revise it to make changes.`); };

  // Drafts are saved as they are edited, so saving is not audited; sending and the decisions are.
  function saveEstimate({ params, body }) {
    const e = getEstimate(params[0]);
    mustBeDraft(e);
    const fields = readEstimate(body);
    if (!fields.investigator.last) fail('Enter the investigator\'s last name.');
    if (!fields.title) fail('Give the project a title.');
    Object.assign(e, fields, { priceListName: priceList.name, updatedBy: by(), updatedAt: clock.now() });
    commit();
    const p = pricedEstimate(e);
    return { ok: true, updatedAt: e.updatedAt, total: p.total, sendProblems: ESTX.sendProblems(e, p) };
  }

  function sendEstimate({ params }) {
    const e = getEstimate(params[0]);
    const r = markSent(e);
    commit();
    return r;
  }

  // Sending fixes the lines as priced today and starts the validity period. Used by "Mark as sent" and by emailing.
  function markSent(e) {
    mustBeDraft(e);
    const p = pricedEstimate(e);
    const problems = ESTX.sendProblems(e, p);
    if (problems.length) fail(`Not ready to send: ${problems.slice(0, 4).join(' ')}${problems.length > 4 ? ` (and ${problems.length - 4} more)` : ''}`);
    // Freeze the lines as priced today.
    // The phase's animals, its IHC orders and each line's IHC mark go with it: New request needs them.
    e.phases = e.phases.map((ph, i) => ({ name: ph.name, n: ph.n ?? null, ihc: ph.ihc || [], lines: p.phases[i].lines.map((l, j) => ({ section: l.section, code: l.code, description: l.description, unit: l.unit, units: l.units,
      unitPrice: l.unitPrice, optional: l.optional, note: l.note, priceByHand: l.priceByHand, ...(ph.lines[j]?.ihc ? { ihc: ph.lines[j].ihc } : {}) })) }));
    Object.assign(e, { status: 'SENT', sentBy: by(), sentOn: clock.today(), validUntil: addDays(clock.today(), e.validDays || ESTX.VALID_DAYS), priceListName: priceList.name, total: p.total });
    audit('ESTIMATE_SENT', 'estimate', e.id, `${ESTX.estimateLabel(e)} for $${p.total.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}, valid until ${e.validUntil}`);
    return { ok: true, validUntil: e.validUntil };
  }

  // ---------- emailing an estimate ----------
  // The pilot builds the email and the browser hands it to the user's email program; the user checks it and sends it
  // there. What is recorded is that it was emailed, to whom, and how.
  const emailSettings = () => ({ cc: '', signOff: '', ...(state.settings.estimateEmail || {}) });
  function emailProblem(e) {
    const label = ESTX.estimateLabel(e);
    if (e.status === 'SUPERSEDED') return `${label} has been replaced by a later revision; email that one.`;
    if (e.status === 'DISCARDED') return `${label} was discarded.`;
    if (e.status === 'DECLINED') return `${label} was declined. Revise it to send a new estimate.`;
    if (ESTX.displayStatus(e, clock.today()) === 'EXPIRED') return `${label} expired on ${ESTX.fmtDay(e.validUntil)}. Revise it, which checks the prices again, and email the revision.`;
    return '';
  }
  const mailOptions = (e, extra) => ({ today: clock.today(), preparedBy: e.sentBy || by(), speciesName: SPECIES[e.species]?.name || '', listName: priceList.name, listStatus: priceList.status, ...extra });

  function estimateEmailForm({ params }) {
    const e = getEstimate(params[0]);
    const p = pricedEstimate(e);
    const s = emailSettings();
    const kinds = MAIL.emailKinds(e);
    return {
      id: e.id, label: ESTX.estimateLabel(e), problem: emailProblem(e), kinds, to: e.investigator.email ? [e.investigator.email] : [], cc: s.cc,
      signOff: s.signOff || MAIL.defaultSignOff(by()), defaultSignOff: MAIL.defaultSignOff(by()), remembered: !!state.settings.estimateEmail,
      defaults: Object.fromEntries(kinds.map((k) => [k, { subject: MAIL.defaultSubject(e, k), message: MAIL.defaultMessage(e, p, { kind: k, today: clock.today() }) }])),
      sendProblems: e.status === 'DRAFT' ? ESTX.sendProblems(e, p) : [], validUntil: ESTX.validUntilFor(e, clock.today()), emails: e.emails || [],
      options: mailOptions(e, {}), mailtoMax: MAIL.MAILTO_MAX,
    };
  }

  function emailEstimate({ params, body }) {
    const e = getEstimate(params[0]);
    const problem = emailProblem(e);
    if (problem) fail(problem);
    const label = ESTX.estimateLabel(e);
    const to = MAIL.parseAddresses(body.to); const cc = MAIL.parseAddresses(body.cc);
    const bad = [...to.bad, ...cc.bad];
    if (bad.length) fail(`${bad.length === 1 ? 'This is' : 'These are'} not an email address: ${bad.slice(0, 3).join(', ')}${bad.length > 3 ? '…' : ''}`);
    if (!to.addresses.length) fail('Enter the address to send it to.');
    if (to.addresses.length + cc.addresses.length > MAIL.MAX_RECIPIENTS) fail(`An email from the pilot can go to at most ${MAIL.MAX_RECIPIENTS} addresses.`);
    const subject = MAIL.cut(MAIL.wellFormed(body.subject).replace(/[\r\n\t]+/g, ' ').trim(), 200);
    if (!subject) fail('Enter a subject.');
    const message = MAIL.wellFormed(body.message).replace(/\r\n?/g, '\n').trim();
    if (message.length > MAIL.MAX_MESSAGE) fail(`The message can be at most ${MAIL.MAX_MESSAGE.toLocaleString('en-US')} characters.`);
    const signOff = MAIL.wellFormed(body.signOff).replace(/\r\n?/g, '\n').trim();
    if (signOff.length > MAIL.MAX_SIGNOFF) fail(`The sign-off can be at most ${MAIL.MAX_SIGNOFF} characters.`);
    const method = Object.keys(MAIL.METHODS).includes(body.method) ? body.method : 'outlook';
    // Emailing a draft to the investigator sends it; a draft can also go to a colleague for review, still a draft.
    let sent = null;
    if (e.status === 'DRAFT' && body.markSent) {
      sent = markSent(e);
      if (!e.investigator.email) e.investigator.email = to.addresses[0];
    }
    const kind = e.status === 'DRAFT' ? 'review' : e.status === 'ACCEPTED' ? 'copy' : 'send';
    const p = pricedEstimate(e);
    const mail = MAIL.estimateEmail(e, p, mailOptions(e, { kind, subject, message, signOff }));
    let eml = null; let mailto = null;
    if (method === 'outlook') {
      const attachments = body.attachCsv ? [{ name: MAIL.csvName(e), type: 'text/csv', content: `\ufeff${ESTX.csvText(ESTX.csvRows(e, p))}` }] : [];
      eml = MAIL.buildEml({ to: to.addresses, cc: cc.addresses, subject, text: mail.text, html: mail.html, attachments });
    } else if (method === 'mailto') {
      mailto = MAIL.mailtoFor({ to: to.addresses, cc: cc.addresses, subject, mail });
      if (mailto.tooLong) fail('This email is too long for an email link. Shorten the message, or use Open in Outlook or Copy the email.');
    }
    e.emails = [...(e.emails || []), { at: clock.now(), by: by(), to: to.addresses, cc: cc.addresses, subject, method, kind }];
    if (body.remember) state.settings.estimateEmail = { cc: cc.addresses.join('; '), signOff };   // forgetting is in settings
    audit('ESTIMATE_EMAILED', 'estimate', e.id, `${label}: ${kind === 'review' ? 'draft for review' : kind === 'copy' ? 'a copy' : 'the estimate'} emailed to ${to.addresses.join(', ')}${cc.addresses.length ? `, copy to ${cc.addresses.join(', ')}` : ''} (${MAIL.METHODS[method]})`);
    commit();
    return { label, kind, method, sent, to: to.addresses, cc: cc.addresses, subject, html: mail.html, text: mail.text,
      eml, emlName: MAIL.emlName(e), mailto: mailto?.url || null, mailtoShort: !!mailto?.short };
  }

  // Until investigators can accept estimates in the investigator portal (Phase 4; open question 50), staff record how the
  // acceptance came: usually a reply to the estimate email, with who sent it and when.
  const ACCEPTED_VIA = ['Email reply', 'Phone', 'In person', 'Other'];
  function acceptEstimate({ params, body = {} }) {
    const e = getEstimate(params[0]);
    if (e.status !== 'SENT') fail(`Only a sent estimate can be accepted; ${ESTX.estimateLabel(e)} is ${ESTX.STATUS_LABEL[e.status].toLowerCase()}.`);
    const via = body.via == null || body.via === '' ? 'Email reply' : text(body.via, 20);
    if (!ACCEPTED_VIA.includes(via)) fail(`How it was accepted: ${ACCEPTED_VIA.join(', ')}.`);
    const on = body.on ? text(body.on, 10) : clock.today();
    if (!isDate(on) || on > clock.today()) fail('The date it was accepted is not valid (or is in the future).');
    if (e.sentOn && on < e.sentOn) fail('The date it was accepted is before the estimate was sent.');
    // An acceptance that came while the estimate was valid can be recorded later; one after it expired cannot.
    if (e.validUntil && on > e.validUntil) fail(`${ESTX.estimateLabel(e)} expired on ${e.validUntil}. Revise it, which checks the prices again, and send the revision.`);
    const acceptance = { via, on, from: text(body.from, 120), note: text(body.note, 300) };
    Object.assign(e, { status: 'ACCEPTED', decidedBy: by(), decidedOn: clock.today(), acceptance });
    audit('ESTIMATE_ACCEPTED', 'estimate', e.id, `${ESTX.estimateLabel(e)}: ${via.toLowerCase()} on ${on}${acceptance.from ? ` from ${acceptance.from}` : ''}${acceptance.note ? `. ${acceptance.note}` : ''}`);
    commit();
    return { ok: true };
  }

  function declineEstimate({ params, body }) {
    const e = getEstimate(params[0]);
    if (e.status !== 'SENT') fail(`Only a sent estimate can be declined; ${ESTX.estimateLabel(e)} is ${ESTX.STATUS_LABEL[e.status].toLowerCase()}.`);
    const reason = text(body.reason, 500);
    if (!reason) fail('Say why the estimate was declined (for example, the investigator chose another lab, or the project was not funded).');
    Object.assign(e, { status: 'DECLINED', decidedBy: by(), decidedOn: clock.today(), declineReason: reason });
    audit('ESTIMATE_DECLINED', 'estimate', e.id, `${ESTX.estimateLabel(e)}: ${reason}`);
    commit();
    return { ok: true };
  }

  // A revision is a new draft with the next revision number; the one it replaces is kept, marked revised.
  function reviseEstimate({ params }) {
    const e = getEstimate(params[0]);
    if (latestRevision(e).id !== e.id) fail(`${ESTX.estimateLabel(e)} already has a later revision.`);
    if (!['SENT', 'ACCEPTED', 'DECLINED'].includes(e.status)) fail(`A ${ESTX.STATUS_LABEL[e.status].toLowerCase()} estimate cannot be revised.`);
    if (e.nasId) fail(`${ESTX.estimateLabel(e)} is linked to a NAS request; make a copy for new work instead.`);
    const { investigator, title, description, species, fixative, type, n, validDays, assumptions } = e;
    const r = newEstimateRecord({ investigator: { ...investigator }, title, description, species, fixative, type, n, validDays, assumptions: [...assumptions],
      // Prices come from the list again, except for lines priced by hand.
      phases: e.phases.map((ph) => ({ name: ph.name, n: ph.n ?? null, ihc: structuredClone(ph.ihc || []), lines: ph.lines.map((l) => ({ ...l, unitPrice: l.code && !l.priceByHand ? null : l.unitPrice })) })) },
    { number: e.number, rev: Math.max(...revisionsOf(e).map((x) => x.rev)) + 1 });   // a discarded revision's number is not used again
    r.supersedes = e.id;
    Object.assign(e, { statusBeforeRevision: e.status, status: 'SUPERSEDED', supersededBy: r.id });
    state.estimates.push(r);
    audit('ESTIMATE_REVISED', 'estimate', r.id, `${ESTX.estimateLabel(r)} started from ${ESTX.estimateLabel(e)}`);
    commit();
    return { id: r.id };
  }

  function copyEstimate({ params }) {
    const e = getEstimate(params[0]);
    const { investigator, title, description, species, fixative, type, n, validDays, assumptions } = e;
    const c = newEstimateRecord({ investigator: { ...investigator }, title, description, species, fixative, type, n, validDays, assumptions: [...assumptions],
      phases: e.phases.map((ph) => ({ name: ph.name, n: ph.n ?? null, ihc: structuredClone(ph.ihc || []), lines: ph.lines.map((l) => ({ ...l, unitPrice: l.code && !l.priceByHand ? null : l.unitPrice })) })) });
    c.copiedFrom = e.id;
    state.estimates.push(c);
    audit('ESTIMATE_CREATED', 'estimate', c.id, `${c.number} copied from ${ESTX.estimateLabel(e)}`);
    commit();
    return { id: c.id, number: c.number };
  }

  // Discarding a draft revision puts the revision it came from back as it was.
  function discardEstimate({ params }) {
    const e = getEstimate(params[0]);
    mustBeDraft(e);
    e.status = 'DISCARDED';
    let back = null;
    if (e.supersedes) {
      back = state.estimates.find((x) => x.id === e.supersedes);
      if (back && back.supersededBy === e.id) Object.assign(back, { status: back.statusBeforeRevision || 'SENT', supersededBy: null, statusBeforeRevision: null });
    }
    audit('ESTIMATE_DISCARDED', 'estimate', e.id, `${ESTX.estimateLabel(e)}${back ? `; ${ESTX.estimateLabel(back)} is current again` : ''}`);
    commit();
    return { ok: true, backTo: back?.id || null };
  }

  // Links an accepted estimate to the NAS request the investigator submitted, or (pilot only) makes that NAS request.
  // A project in phases may be funded by more than one NAS request: phases not yet linked can be linked to another.
  function linkEstimateNas({ params, body }) {
    const e = getEstimate(params[0]);
    if (e.status !== 'ACCEPTED') fail('Accept the estimate before linking it to a NAS request.');
    const links = estimateLinks(e);
    const linked = new Set(links.flatMap((l) => l.phases));
    const remaining = e.phases.map((_, i) => i).filter((i) => !linked.has(i));
    if (!remaining.length) fail(links.length > 1 || e.phases.length > 1 ? `Every phase of ${ESTX.estimateLabel(e)} is already linked to a NAS request.` : `${ESTX.estimateLabel(e)} is already linked to a NAS request.`);
    let phaseIdx = Array.isArray(body.phases) && body.phases.length ? [...new Set(body.phases.map(Number))].filter((i) => Number.isInteger(i) && i >= 0 && i < e.phases.length) : null;
    if (Array.isArray(body.phases) && body.phases.length && !phaseIdx.length) fail('Choose at least one phase.');
    if (phaseIdx) {
      const taken = phaseIdx.filter((i) => linked.has(i));
      if (taken.length) fail(`${taken.map((i) => e.phases[i].name).join(', ')} ${taken.length === 1 ? 'is' : 'are'} already linked to a NAS request.`);
    } else if (links.length) phaseIdx = remaining;
    const scope = ESTX.scopeOf(e, phaseIdx);
    const p = pricedEstimate(e);
    let nas;
    if (body.nasId) {
      nas = state.nas.find((x) => x.id === Number(body.nasId));
      if (!nas) fail('Choose a NAS request.');
      mustBeOpenNas(nas);
      if (nas.estimateId) fail(`NAS# ${nas.number} is already linked to an estimate.`);
    } else if (body.create) {
      const type = text(body.type, 20) || e.type;
      // Unless given: one phase's animals, or the phases' animals together when each gives them, or the estimate's.
      const chosen = (phaseIdx || e.phases.map((_, i) => i)).map((i) => e.phases[i]);
      const phaseN = chosen.length && chosen.every((ph) => ph.n > 0) ? chosen.reduce((k, ph) => k + ph.n, 0) : null;
      const n = Number(body.n != null && body.n !== '' ? body.n : phaseN ?? e.n);
      if (!REQUEST_TYPES[type]) fail('Choose the request type for the NAS request.');
      if (!e.species) fail('Choose the species on the estimate before making the NAS request from it.');
      const authorized = body.authorized != null && body.authorized !== '' ? Number(body.authorized) : ESTX.phasesTotal(p, phaseIdx, EMONEY);
      if (!(authorized > 0)) fail('The phases chosen come to $0.00 (lines to be confirmed have no price yet); enter the amount NAS authorized.');
      nas = addNas({ body: { type, n, species: e.species, requesterLast: e.investigator.last, requesterFirst: e.investigator.first, inst: e.investigator.inst,
        project: text(body.project, 30), authorized, number: text(body.number, 30), description: [e.title, e.description].filter(Boolean).join('. ').slice(0, 1000), scope: null } }).nas;
    } else fail('Choose a NAS request, or make one from the estimate.');
    nas.estimateId = e.id; nas.estimateLabel = ESTX.estimateLabel(e);
    nas.fixative ||= e.fixative || '';
    // A NAS request that came with its own scope keeps it; otherwise the estimate's price list lines become its scope.
    const ownScope = Array.isArray(nas.scope) && nas.scope.length > 0;
    const fromEstimate = !ownScope && scope.length > 0;
    // Work not on the price list goes to New request as labor (HP009002) with its description; see ESTX.laborLinesOf.
    const laborItem = priceList.items.find((i) => i.code === ESTX.LABOR_CODE);
    const laborOpts = { laborPrice: laborItem?.price, laborSections: laborItem?.sections || [] };
    const laborOk = laborOpts.laborPrice > 0;
    if (fromEstimate) {
      nas.scope = scope;
      nas.scopeIhc = ESTX.ihcScopeOf(e, phaseIdx);
      nas.scopeIhcOrders = ESTX.ihcOrdersOf(e, phaseIdx);
      // Each phase on its own too, so each request made from the NAS request can start from its phase (pilot, main study).
      const picked = phaseIdx || e.phases.map((_, i) => i);
      nas.estimatePhases = picked.map((i) => ({ name: e.phases[i].name, n: e.phases[i].n ?? null, scope: ESTX.scopeOf(e, [i]),
        leftOut: ESTX.leftOutOfScope(e, [i], { skipPriced: laborOk }), labor: ESTX.laborLinesOf(e, [i], laborOpts),
        optional: ESTX.optionalOf(e, [i]), ihcScope: ESTX.ihcScopeOf(e, [i]),
        // Each order with its stains' names, so New request can show which is which (estimate orders often have no tissue).
        ihc: ESTX.ihcOrdersOf(e, [i]).map((o) => ({ ...o, names: (o.stains || []).map((x) => (x.assayId ? assayById(x.assayId)?.name || `#${x.assayId}` : x.newAntibody?.name || 'a new antibody')) })),
        ihcByOrder: Object.fromEntries(ESTX.ihcOrdersOf(e, [i]).map((o) => [o.id, ESTX.ihcScopeOf(e, [i], o.id)])) })).filter((x) => x.scope.length || x.labor.length);
    }
    if (!ownScope) {   // New request lists them, and adds the labor lines
      nas.scopeLeftOut = ESTX.leftOutOfScope(e, phaseIdx, { skipPriced: laborOk }); nas.scopeOptional = ESTX.optionalOf(e, phaseIdx);
      nas.scopeLabor = ESTX.laborLinesOf(e, phaseIdx, laborOpts);
    }
    nas.scopeFromEstimate = fromEstimate;
    e.nasLinks = [...links, { nasId: nas.id, phases: phaseIdx || e.phases.map((_, i) => i) }];
    e.nasId ||= nas.id;
    audit('ESTIMATE_LINKED', 'estimate', e.id, `${ESTX.estimateLabel(e)} linked to NAS# ${nas.number}${phaseIdx ? ` (${phaseIdx.map((i) => e.phases[i].name).join(', ')})` : ''}`);
    commit();
    return { ok: true, nasId: nas.id, nasNumber: nas.number, scope: nas.scope, scopeFromEstimate: fromEstimate };
  }

  function estimateCsv({ params }) {
    const e = getEstimate(params[0]);
    return csvFile(`${ESTX.estimateLabel(e).replace(/\s+/g, '-')}.csv`, ESTX.csvRows(e, pricedEstimate(e)));
  }

  // ---------- molecular work: accepted IHC requests are assigned and worked ----------
  const IHC_WORK = ['Not started', 'In progress', 'Done'];
  const initialsOf = (v) => {
    const t = text(v, 4).toUpperCase();
    if (t && !/^[A-Z]{2,4}$/.test(t)) fail('Assign to a person\'s initials: two to four letters.');
    return t;
  };
  // Initials seen in the audit trail, to offer when assigning work (the pilot has no staff list; production has sign-on).
  function staffInitials() {
    const seen = new Set(state.settings.initials ? [state.settings.initials] : []);
    for (const a of state.audit) if (/^[A-Z]{2,4}$/.test(a.by || '') && !['WEB', 'ME'].includes(a.by)) seen.add(a.by);
    return [...seen].sort();
  }

  function assignIhc({ body }) {
    const ids = [...new Set((Array.isArray(body.ids) ? body.ids : []).map(Number))];
    if (!ids.length) fail('Choose at least one IHC request.');
    const to = initialsOf(body.to);
    const list = ids.map(getWeb);
    for (const w of list) if (w.status !== 'Accepted') fail(`${w.number} is ${w.status.toLowerCase()}; only accepted requests are assigned.`);
    let changed = 0;
    for (const w of list) {
      if ((w.assignedTo || '') === to) continue;
      Object.assign(w, { assignedTo: to || null, assignedBy: by(), assignedAt: clock.now() });
      audit(to ? 'IHC_ASSIGNED' : 'IHC_UNASSIGNED', 'ihc', w.id, to ? `${w.number} assigned to ${to}` : `${w.number} unassigned`);
      changed++;
    }
    commit();
    return { ok: true, changed };
  }

  function ihcWork({ params, body }) {
    const w = getWeb(params[0]);
    if (w.status !== 'Accepted') fail(`${w.number} is ${w.status.toLowerCase()}; only accepted requests are worked.`);
    if (!IHC_WORK.includes(body.status)) fail('Choose Not started, In progress or Done.');
    if ((w.workStatus || 'Not started') === body.status) fail(`${w.number} is already ${body.status.toLowerCase()}.`);
    // Starting work that nobody has been given takes it on.
    if (body.status !== 'Not started' && !w.assignedTo) Object.assign(w, { assignedTo: by(), assignedBy: by(), assignedAt: clock.now() });
    Object.assign(w, { workStatus: body.status, workBy: by(), workAt: clock.now(), doneOn: body.status === 'Done' ? clock.today() : null });
    audit('IHC_WORK', 'ihc', w.id, `${w.number}: ${body.status.toLowerCase()}${w.assignedTo ? ` (${w.assignedTo})` : ''}`);
    commit();
    return { ok: true };
  }

  // ---------- Xenium runs ----------
  // A run is two Xenium slides with sections of MHL numbers waiting in the Xenium work area. It is assigned to someone,
  // goes through the steps in xenium.mjs, and on delivery the MHL numbers move on. The CY2027 list has no Xenium code,
  // so runs make no charges (open question).
  const XRUNS = () => state.xenium.runs;
  const getRun = (id) => XRUNS().find((x) => x.id === Number(id)) || (() => { throw new HttpError(404, 'Xenium run not found.'); })();
  const onActiveRun = (subjectId, exceptRun = null) => XRUNS().find((x) => x.id !== exceptRun && XEN.isActive(x)
    && x.slides.some((sl) => sl.sections.some((s) => s.subjectId === subjectId)));
  const runSubjects = (run) => run.slides.flatMap((sl) => sl.sections.map((s) => state.subjects.find((x) => x.id === s.subjectId)).filter(Boolean));
  function xeniumQueue() {
    return state.subjects.filter((s) => s.area === 'SPATL' && !onActiveRun(s.id)).map((s) => {
      const r = requestOf(s);
      return { subjectId: s.id, phl: s.phl, label: s.label, species: s.species, speciesName: SPECIES[s.species]?.name || s.species, priority: s.priority, since: s.since,
        requestId: r.id, requestNumber: r.number, investigator: piName(r.pi), due: r.due };
    }).sort((a, b) => (a.priority === 'S' ? 0 : 1) - (b.priority === 'S' ? 0 : 1) || (a.due || '').localeCompare(b.due || '') || a.phl.localeCompare(b.phl));
  }
  function runSummary(x) {
    const subs = runSubjects(x);
    const reqs = [...new Map(subs.map((s) => requestOf(s)).map((r) => [r.id, r])).values()];
    return { id: x.id, number: x.number, status: x.status, statusLabel: XEN.stepLabel(x.status), active: XEN.isActive(x), assay: x.assay, assayName: XEN.assayName(x.assay),
      panelName: x.panelName, assignedTo: x.assignedTo, sections: subs.length, slides: x.slides.filter((sl) => sl.sections.length).length,
      requests: reqs.map((r) => ({ id: r.id, number: r.number, investigator: piName(r.pi) })), createdOn: x.createdOn, lastStepOn: x.steps[x.status]?.on || x.createdOn,
      phls: subs.map((s) => s.phl) };
  }
  function listXenium() {
    const runs = XRUNS().map(runSummary).sort((a, b) => Number(b.active) - Number(a.active) || b.number.localeCompare(a.number));
    return { queue: xeniumQueue(), runs, staff: staffInitials() };
  }
  function readRunFields(body, run = null) {
    const assay = XEN.ASSAYS.some(([c]) => c === body.assay) ? body.assay : run?.assay;
    if (!assay) fail('Choose the Xenium assay.');
    const panel = XEN.panelById(body.panelId ?? run?.panelId);
    if (!panel) fail('Choose a panel.');
    return { assay, panelId: panel.id, panelName: panel.name, customNote: text(body.customNote ?? run?.customNote, 300), segmentation: body.segmentation != null ? !!body.segmentation : !!run?.segmentation,
      instrumentSerial: text(body.instrumentSerial ?? run?.instrumentSerial, 40), notes: text(body.notes ?? run?.notes, 2000) };
  }
  function createRun({ body }) {
    const slides = (Array.isArray(body.slides) ? body.slides : []).map((sl) => ({ slot: Number(sl.slot), slideSerial: text(sl.slideSerial, 40), subjectIds: [...new Set((sl.subjectIds || []).map(Number))] }))
      .filter((sl) => sl.subjectIds.length || sl.slideSerial);
    const problems = XEN.slidesProblems(slides);
    if (problems.length) fail(problems.join(' '));
    for (const sl of slides) for (const id of sl.subjectIds) {
      const s = getSubject(id);
      if (s.area !== 'SPATL') fail(`${s.phl} is not in the Xenium work area.`);
      const other = onActiveRun(s.id);
      if (other) fail(`${s.phl} is already on Xenium run ${other.number}.`);
    }
    const yy = clock.today().slice(2, 4);
    const run = {
      id: nextId(), number: `XR${yy}-${String(allocate('XR', yy, 1)).padStart(4, '0')}`, status: 'PLANNED', ...readRunFields(body),
      slides: slides.sort((a, b) => a.slot - b.slot).map((sl) => ({ slot: sl.slot, slideSerial: sl.slideSerial, sections: sl.subjectIds.map((subjectId) => ({ subjectId })) })),
      assignedTo: initialsOf(body.assignedTo) || null, steps: { PLANNED: { on: clock.today(), by: by() } }, qc: {}, outputFolder: '', failReason: '',
      createdBy: by(), createdOn: clock.today(),
    };
    XRUNS().push(run);
    audit('XENIUM_PLANNED', 'xenium', run.id, `${run.number}: ${run.panelName}, ${runSubjects(run).map((s) => s.phl).join(', ')}${run.assignedTo ? `, assigned to ${run.assignedTo}` : ''}`);
    commit();
    return { id: run.id, number: run.number };
  }
  function runDetail({ params }) {
    const x = getRun(params[0]);
    const subs = runSubjects(x);
    return {
      run: x, summary: runSummary(x), next: XEN.isActive(x) ? XEN.nextStep(x.status) : null,
      steps: XEN.STEPS.map(([code, label]) => ({ code, label, on: x.steps[code]?.on || null, by: x.steps[code]?.by || null, note: x.steps[code]?.note || '' })),
      slides: x.slides.map((sl) => ({ slot: sl.slot, slideSerial: sl.slideSerial, sections: sl.sections.map((sec) => {
        const s = state.subjects.find((y) => y.id === sec.subjectId); const r = s ? requestOf(s) : null;
        return { subjectId: sec.subjectId, phl: s?.phl || '?', label: s?.label || '', area: s?.area || '', species: SPECIES[s?.species]?.name || '', requestId: r?.id || null, requestNumber: r?.number || '', investigator: r ? piName(r.pi) : '' };
      }) })),
      warnings: XEN.panelWarnings(x, subs.map((s) => s.species)), staff: staffInitials(),
      history: state.audit.filter((a) => a.entity === 'xenium' && a.entityId === x.id).reverse(),
      labor: state.charges.filter((c) => c.xeniumRunId === x.id && c.status !== 'VOID').map((c) => ({ ...chargeView(c), requestNumber: state.requests.find((r) => r.id === c.requestId)?.number || '' })),
    };
  }
  // Xenium labor (open questions 6 and 54): the price list has no Xenium code, so until finance gives one a run is
  // charged as labor (HP009002, per quarter hour) to each request on it, with a note.
  function xeniumLabor({ params, body }) {
    const x = getRun(params[0]);
    const onRun = new Set(runSubjects(x).map((s) => s.requestId));
    const items = (Array.isArray(body.items) ? body.items : []).map((it) => ({ requestId: Number(it?.requestId), units: Number(it?.units) })).filter((it) => it.units);
    if (!items.length) fail('Enter the quarter hours to charge.');
    const note = text(body.note, 160);
    const made = items.map((it) => {
      if (!onRun.has(it.requestId)) fail('That request has no MHL number on this run.');
      if (!Number.isInteger(it.units) || it.units < 1 || it.units > 400) fail('Quarter hours are a whole number from 1 to 400.');
      const r = getRequest(it.requestId);
      if (r.chargeType !== 'C') fail(`Request ${r.number} is not charged (charge type ${r.chargeType}).`);
      if (r.status === 'Cancelled') fail(`Request ${r.number} is cancelled.`);
      return newCharge(r, { section: 'STAIN', code: 'HP009002', units: it.units, date: clock.today(),
        note: `Xenium run ${x.number}${note ? `: ${note}` : ''} (labor until the price list has a Xenium code)` }, 'MANUAL', { xeniumRunId: x.id });
    });
    const already = made.filter((c) => state.charges.some((o) => o.id !== c.id && o.xeniumRunId === x.id && o.requestId === c.requestId && o.status !== 'VOID'));
    audit('XENIUM_LABOR', 'xenium', x.id, `${x.number}: ${made.map((c) => `${state.requests.find((r) => r.id === c.requestId).number} HP009002 x ${c.units}`).join(', ')}`);
    for (const c of made) audit('CHARGE_ADDED', 'request', c.requestId, `HP009002 x ${c.units}: Xenium run ${x.number} labor`);
    commit();
    return { charges: made.map((c) => ({ ...chargeView(c), requestNumber: state.requests.find((r) => r.id === c.requestId)?.number || '' })),
      warning: already.length ? `Labor was already charged for this run on ${[...new Set(already.map((c) => state.requests.find((r) => r.id === c.requestId).number))].join(', ')}; void one if it was entered twice.` : '' };
  }
  function updateRun({ params, body }) {
    const x = getRun(params[0]);
    const active = XEN.isActive(x);
    const changes = [];
    if ('assignedTo' in body) {
      const to = initialsOf(body.assignedTo) || null;
      if (to !== (x.assignedTo || null)) { changes.push(to ? `assigned to ${to}` : 'unassigned'); x.assignedTo = to; }
    }
    if (['assay', 'panelId', 'customNote', 'segmentation', 'instrumentSerial'].some((k) => k in body)) {
      if (!active) fail(`${x.number} is ${XEN.stepLabel(x.status).toLowerCase()}; its assay and panel can no longer change.`);
      const f = readRunFields(body, x);
      if (XEN.stepIndex(x.status) >= XEN.stepIndex('PROBES') && (f.panelId !== x.panelId || f.assay !== x.assay || f.segmentation !== !!x.segmentation || f.customNote !== (x.customNote || ''))) {
        fail(`The probes are already on ${x.number}'s slides; the assay, panel, custom genes and cell segmentation cannot change.`);
      }
      if (f.panelId !== x.panelId) changes.push(`panel ${f.panelName}`);
      Object.assign(x, f);
    } else if ('notes' in body) x.notes = text(body.notes, 2000);
    if (Array.isArray(body.slideSerials)) {
      if (!active || XEN.stepIndex(x.status) >= XEN.stepIndex('LOADED')) fail(`${x.number}'s slides are already on the instrument; their serial numbers cannot change.`);
      body.slideSerials.forEach((v, i) => { if (x.slides[i]) x.slides[i].slideSerial = text(v, 40); });
    }
    if (body.qc && typeof body.qc === 'object') {
      for (const [k] of XEN.QC_FIELDS) {
        if (!(k in body.qc)) continue;
        const v = body.qc[k] === '' || body.qc[k] == null ? null : Number(body.qc[k]);
        if (v != null && !(Number.isFinite(v) && v >= 0)) fail('QC numbers are zero or more.');
        if (k === 'q20' && v != null && v > 100) fail('A percentage is at most 100.');
        x.qc[k] = v;
      }
      changes.push('QC recorded');
    }
    if ('outputFolder' in body) x.outputFolder = text(body.outputFolder, 400);
    audit('XENIUM_UPDATED', 'xenium', x.id, `${x.number}: ${changes.join(', ') || 'details updated'}`);
    commit();
    return { ok: true };
  }
  function advanceRun({ params, body }) {
    const x = getRun(params[0]);
    if (!XEN.isActive(x)) fail(`${x.number} is ${XEN.stepLabel(x.status).toLowerCase()}.`);
    const next = XEN.nextStep(x.status);
    const on = body.date || clock.today();
    if (!isDate(on) || on > clock.today()) fail('Enter a date that is not in the future.');
    if (on < (x.steps[x.status]?.on || x.createdOn)) fail(`That is before the previous step (${x.steps[x.status]?.on}).`);
    if (next === 'LOADED' && !x.slides.filter((sl) => sl.sections.length).every((sl) => sl.slideSerial)) fail('Record the Xenium slide serial number of each slide before loading the instrument.');
    x.steps[next] = { on, by: by(), note: text(body.note, 300) };
    x.status = next;
    let moved = [];
    if (next === 'DELIVERED' && body.moveOn !== false) {
      for (const s of runSubjects(x)) {
        if (s.area !== 'SPATL') continue;
        if (move(s, nextAreaAfter(requestOf(s), 'SPATL'), `Xenium run ${x.number} delivered`)) moved.push(s.phl);
      }
    }
    audit('XENIUM_STEP', 'xenium', x.id, `${x.number}: ${XEN.stepLabel(next).toLowerCase()}${moved.length ? `; ${moved.join(', ')} moved on` : ''}`);
    commit();
    return { ok: true, status: next, moved };
  }
  function stepBackRun({ params }) {
    const x = getRun(params[0]);
    if (!XEN.isActive(x)) fail(`${x.number} is ${XEN.stepLabel(x.status).toLowerCase()}; it cannot step back.`);
    if (x.status === 'PLANNED') fail(`${x.number} is at its first step.`);
    const was = x.status;
    delete x.steps[was];
    x.status = XEN.STEPS[XEN.stepIndex(was) - 1][0];
    audit('XENIUM_STEP_BACK', 'xenium', x.id, `${x.number}: back from ${XEN.stepLabel(was).toLowerCase()}`);
    commit();
    return { ok: true, status: x.status };
  }
  function endRun({ params, body }) {
    const x = getRun(params[0]);
    if (!XEN.isActive(x)) fail(`${x.number} is ${XEN.stepLabel(x.status).toLowerCase()}.`);
    const outcome = body.outcome === 'CANCELLED' ? 'CANCELLED' : 'FAILED';
    const reason = text(body.reason, 500);
    if (!reason) fail(`Say why the run ${outcome === 'FAILED' ? 'failed' : 'was cancelled'}.`);
    x.status = outcome; x.failReason = reason; x.steps[outcome] = { on: clock.today(), by: by(), note: reason };
    audit(outcome === 'FAILED' ? 'XENIUM_FAILED' : 'XENIUM_CANCELLED', 'xenium', x.id, `${x.number}: ${reason}. Its sections are back in the queue.`);
    commit();
    return { ok: true };
  }

  // ---------- whole-slide imaging ----------
  // The LIMS imports what the scanners write about each image: the file's header (read in the browser or by the server,
  // never the pixels) and where the file is. Images are never copied, moved, renamed or uploaded, and there is no review
  // step: each image is matched to its MHL number by the slide label's barcode (or the file name) and listed with the
  // slide. Scan charges are entered on the request's Charges tab; its Slide images tab compares them with the images.
  const WSI = () => state.wsi;
  const getImage = (id) => WSI().images.find((x) => x.id === Number(id)) || (() => { throw new HttpError(404, 'Slide image not found.'); })();
  const getScanner = (id) => WSI().scanners.find((x) => x.id === id) || null;
  const scannerName = (id) => getScanner(id)?.name || id;
  const SCANNER_STATUS = ['Available', 'In use', 'Maintenance', 'Out of service'];
  const FILE_NAMES = ['slide', 'number'];
  // Scanners saved before these settings existed get the defaults (the AT2's names are image numbers).
  const fileNamesOf = (s) => (FILE_NAMES.includes(s?.fileNames) ? s.fileNames : s?.id === 'AT2' ? 'number' : 'slide');
  const sinceOf = (s) => (isDate(s?.since) ? s.since : '');
  const SCAN_CODES = ['HP001006', 'HP001007', 'HP001009'];
  const liveImages = () => WSI().images.filter((x) => x.status !== 'REMOVED');
  const imagesOfSubject = (subjectId) => WSI().images.filter((x) => x.subjectId === subjectId && x.status === 'MATCHED');
  const scanStamp = (x) => `${x.scannedOn || ''} ${x.scannedAt || ''}`;

  function imageSummary(x) {
    const subject = x.subjectId ? state.subjects.find((s) => s.id === x.subjectId) : null;
    const req = subject ? requestOf(subject) : null;
    return { id: x.id, fileName: x.fileName, path: x.path, format: x.format, scannerId: x.scannerId, scannerName: scannerName(x.scannerId), scannerStated: x.scannerStated,
      subjectId: subject?.id || null, phl: subject?.phl || null, label: subject?.label || '', requestId: req?.id || null, requestNumber: req?.number || null,
      zap: req ? studyOf(req)?.zap || null : null, block: x.block, slide: x.slide, stain: x.stain, tissue: x.tissue || '', imageNumber: x.imageNumber || '',
      mag: x.mag, channels: x.channels.length, barcode: x.barcode,
      scannedOn: x.scannedOn, scannedAt: x.scannedAt, status: x.status, idText: x.idText, idFrom: x.idFrom, sizeBytes: x.sizeBytes, link: x.link || '',
      scanCode: WSIX.scanCharge(x.scannerId, x).code };
  }

  function scanQueue() {
    const rows = [];
    for (const r of state.requests.filter((x) => x.status === 'Open' && x.areas.includes('IMAGE'))) {
      const all = subjectsOf(r);
      const waiting = all.filter((s) => s.area === 'IMAGE');
      if (!waiting.length) continue;
      const web = r.webRequestId ? state.ihcRequests.find((w) => w.id === r.webRequestId) : null;
      const units = (code) => r.estimateLines.filter((l) => l.code === code).reduce((n, l) => n + l.units, 0);
      const stains = (web?.stains || []).map((s) => s.snapshot).filter(Boolean);
      const fluorescent = units('HP001009') > 0 || stains.some((a) => IHC.isFluorescent(a));
      const opal = stains.some((a) => a.kind === 'Opal') || (units('HP001009') > 0 && !stains.length);
      const mag = web?.scan?.x40 || units('HP001007') > units('HP001006') ? 40 : 20;
      const scans = units('HP001006') + units('HP001007') + units('HP001009');
      rows.push({
        requestId: r.id, number: r.number, pi: piName(r.pi), type: REQUEST_TYPES[r.type].name, due: r.due, zap: studyOf(r)?.zap || null,
        mag, fluorescent, opal, scanner: WSIX.suggestScanner({ fluorescent, opal, mag }), expectedPer: scans ? Math.max(1, Math.round(scans / all.length)) : null,
        ihcNumber: web?.number || null, stains: stains.map((a) => a.name),
        subjects: waiting.map((s) => ({ id: s.id, phl: s.phl, label: s.label, priority: s.priority, since: s.since, images: imagesOfSubject(s.id).length })),
      });
    }
    return rows.sort((a, b) => (a.due || '').localeCompare(b.due || '') || a.number.localeCompare(b.number));
  }

  const newestFirst = (a, b) => scanStamp(b).localeCompare(scanStamp(a)) || b.id - a.id;
  function wsiHome() {
    const live = liveImages();
    return {
      scanners: WSI().scanners.map((s) => ({ ...s, fileNames: fileNamesOf(s), since: sinceOf(s), images: live.filter((x) => x.scannerId === s.id).length,
        lastScan: live.filter((x) => x.scannerId === s.id).map(scanStamp).sort().at(-1) || '' })),
      queue: scanQueue(),
      images: live.filter((x) => x.status === 'MATCHED').sort(newestFirst).slice(0, 1000).map(imageSummary),
      matchedCount: live.filter((x) => x.status === 'MATCHED').length,
      unmatched: live.filter((x) => x.status === 'UNMATCHED').sort(newestFirst).map(imageSummary),
      removed: WSI().images.filter((x) => x.status === 'REMOVED').sort((a, b) => String(b.removed?.at || '').localeCompare(String(a.removed?.at || '')) || b.id - a.id)
        .slice(0, 100).map((x) => ({ ...imageSummary(x), removed: x.removed })),
      removedCount: WSI().images.filter((x) => x.status === 'REMOVED').length,
      runs: WSI().runs.slice(-15).reverse(),
    };
  }

  // Files already imported (or removed from the LIMS), so a folder can be read again without re-reading every header
  // and a removed record does not come back.
  // nameKeys: the same file reached by another route (a browser folder, then the server's P:\Static) is known by name
  // and size; an .afi (a few lines of XML) only by its path.
  function wsiKnown() {
    return { keys: WSI().images.map((x) => x.fileKey), nameKeys: WSI().images.filter((x) => x.sizeBytes && x.format !== 'AFI').map((x) => `${x.fileName.toLowerCase()}|${x.sizeBytes}`) };
  }

  function importImages({ body }) {
    const files = Array.isArray(body.files) ? body.files.slice(0, 2000) : [];
    if (!files.length) fail('Choose slide image files or a scanner folder.');
    const chosen = body.scannerId ? getScanner(text(body.scannerId, 20)) : null;
    if (body.scannerId && !chosen) fail('Unknown scanner.');
    const run = { id: nextId(), source: text(body.source, 20) || 'files', label: text(body.label, 200) || `${files.length} file${files.length === 1 ? '' : 's'}`,
      scannerId: chosen?.id || null, importedAt: clock.now(), importedBy: by(), count: 0, skipped: 0 };
    const out = { imported: 0, matched: 0, unmatched: 0, duplicates: 0, unreadable: 0, results: [] };
    const keys = new Set(WSI().images.map((x) => x.fileKey));
    const names = new Set(WSI().images.filter((x) => x.sizeBytes).map((x) => `${x.fileName.toLowerCase()}|${x.sizeBytes}`));
    for (const f of files) {
      const fileName = text(f?.fileName, 200);
      if (!fileName) continue;
      if (f.format === 'UNREADABLE') { out.unreadable++; continue; }
      const path = text(f.path, 600);
      const sizeBytes = Number.isFinite(Number(f.sizeBytes)) ? Math.max(0, Math.round(Number(f.sizeBytes))) : 0;
      const fileKey = `${(path || fileName).toLowerCase()}|${sizeBytes}`;
      // The same file reached by another route (chosen files, a browser folder, the server) is still the same image.
      const nameKey = `${fileName.toLowerCase()}|${sizeBytes}`;
      // A small .afi (a few lines of XML) can have the same name and size as another slide's, so it is matched by path only.
      const byName = sizeBytes && f.format !== 'AFI';
      if (keys.has(fileKey) || (byName && names.has(nameKey))) { out.duplicates++; continue; }
      keys.add(fileKey); if (byName) names.add(nameKey);
      // Which scanner: its instrument ID in the file, then the model the file states, then the choice on the page (or
      // the folder's scanner), then a guess from the file type.
      const serial = text(f.serial, 60);
      const bySerial = serial ? WSI().scanners.find((s) => s.serials.some((x) => x.toLowerCase() === serial.toLowerCase())) : null;
      const stated = f.modelStated ? getScanner(f.model) : null;
      const scanner = bySerial || stated || chosen || getScanner(f.model) || getScanner('AT2');
      const conflict = chosen && scanner.id !== chosen.id ? `Read from the ${chosen.name} folder or choice, but the file says ${scanner.name}.` : '';
      // A label barcode holds about twenty fields, so it is kept whole.
      const info = { fileName, barcode: text(f.barcode, 400), slideId: text(f.slideId, 80), internalName: text(f.internalName, 120) };
      // The label's request field (260097A) picks the MHL number's line on that request when it is on a follow-on too.
      const label = WSIX.parseLabelBarcode(info.barcode);
      const phlOf = (id) => subjectByPhl(id.hasLetter ? id.phl : id.digits, { requestNumber: label?.requestNumber || '', area: 'IMAGE' });
      // Image-number file names: the scanner's setting, or (when the file does not say which scanner it is) the setting
      // of the model it looks like, so choosing another scanner on the page does not let an AT2 number through. A plain
      // TIFF exported by hand is not a scanner's own file.
      const guessed = f.modelStated ? null : getScanner(f.model);
      const numberNames = f.format !== 'TIFF' && (fileNamesOf(scanner) === 'number' || (guessed && fileNamesOf(guessed) === 'number'));
      const id = WSIX.slideIdOf(info, phlOf, { numberNames });
      const subject = id ? phlOf(id) : null;
      const labelMatched = !!(subject && id?.from === 'slide label barcode');
      const notes = [];
      if (!subject && numberNames && !info.barcode && !info.slideId) notes.push(`The ${scanner.name} names its files with its own image numbers, so the slide can only be found from a barcode in the file, and this file has none. Assign it by hand.`);
      if (label) {
        for (const p of label.problems) notes.push(`Slide label: ${p}.`);
        if (!label.phl) notes.push('The slide label barcode has no GUID (MHL number).');
        else if (!labelMatched) notes.push(`The slide label names ${label.phl}, which is not an MHL number in the LIMS (or matches more than one)${subject ? `; the image was matched from the ${id.from} instead` : ''}.`);
      }
      // Request numbers are compared by their six digits, when both are written that way: a follow-on's letter (270333A)
      // is the same animals, and the label's request picked the MHL number's line on it above if it is in the LIMS.
      if (labelMatched && label.requestNumber) {
        const six = (v) => R.parseRequestNumber(v)?.base;
        const onLabel = six(label.requestNumber); const onRequest = six(requestOf(subject).number);
        if (onLabel && onRequest && onLabel !== '000000' && onLabel !== onRequest) notes.push(`The slide label says request ${label.requestNumber}, but ${subject.phl} is on request ${requestOf(subject).number}.`);
      }
      const x = {
        id: nextId(), runId: run.id, scannerId: scanner.id, scannerStated: !!(bySerial || stated || chosen),
        format: ['SVS', 'AFI', 'QPTIFF', 'TIFF'].includes(f.format) ? f.format : 'TIFF', fileName, path, sizeBytes, fileKey, ...info,
        idFrom: id?.from || '', idText: text(id?.text, 120), subjectId: subject?.id ?? null, block: text(id?.block, 6), slide: text(id?.slide, 6), stain: text(id?.stain, 40),
        labelFields: label ? Object.fromEntries(Object.entries(WSIX.labelFacts(label)).map(([k, v]) => [k, Array.isArray(v) ? v.slice(0, 4).map((t) => text(t, 80)) : text(v, 80)])) : null,
        tissue: labelMatched ? text(WSIX.labelTissue(label), 60) : '', imageNumber: numberNames ? WSIX.imageNumberOf(info) : '',
        mag: [5, 10, 20, 40, 60].includes(Number(f.mag)) ? Number(f.mag) : null, mpp: Number(f.mpp) > 0 && Number(f.mpp) < 10 ? Math.round(Number(f.mpp) * 10000) / 10000 : null,
        width: Number.isInteger(f.width) ? f.width : null, height: Number.isInteger(f.height) ? f.height : null,
        channels: (Array.isArray(f.channels) ? f.channels : []).slice(0, 20).map((c) => ({ name: text(c?.name, 60), biomarker: text(c?.biomarker, 60), exposure: text(c?.exposure, 20), file: text(c?.file, 200) })).filter((c) => c.name),
        scannedOn: isDate(f.scannedOn) ? f.scannedOn : '', scannedAt: /^\d{2}:\d{2}$/.test(f.scannedAt || '') ? f.scannedAt : '',
        serial, operator: text(f.operator, 60), hasLabel: !!f.hasLabel, hasMacro: !!f.hasMacro,
        warnings: [...(Array.isArray(f.warnings) ? f.warnings : []).slice(0, 5).map((w) => text(w, 200)), ...(conflict ? [conflict] : []), ...notes], description: text(f.description, 1200),
        status: subject ? 'MATCHED' : 'UNMATCHED', removed: null, chargeId: null, link: '',
        history: [{ at: clock.now(), by: by(), action: `Imported from ${run.label}` }],
      };
      const notMoved = subject ? scannedEvent(subject, `Slide image imported: ${fileName}`) : '';
      if (notMoved) (out.notMoved ||= []).push(notMoved);
      WSI().images.push(x);
      out.imported++; if (subject) out.matched++; else out.unmatched++;
      out.results.push(imageSummary(x));
    }
    run.count = out.imported; run.skipped = out.duplicates;
    WSI().runs.push(run);
    audit('WSI_IMPORTED', 'wsi', run.id, `${run.label}: ${out.imported} images (${out.unmatched} without an MHL number${out.duplicates ? `, ${out.duplicates} already imported` : ''})`);
    commit();
    return { runId: run.id, ...out };
  }

  function imageDetail({ params }) {
    const x = getImage(params[0]);
    const subject = x.subjectId ? state.subjects.find((s) => s.id === x.subjectId) : null;
    const req = subject ? requestOf(subject) : null;
    const code = WSIX.scanCharge(x.scannerId, x);
    return {
      image: { ...x, scannerName: scannerName(x.scannerId) }, scanners: WSI().scanners.map((s) => ({ id: s.id, name: s.name })),
      subject: subject ? { id: subject.id, phl: subject.phl, label: subject.label, area: subject.area, groupCode: subject.groupCode } : null,
      request: req ? { id: req.id, number: req.number, piName: piName(req.pi), chargeType: req.chargeType } : null,
      others: subject ? WSI().images.filter((y) => y.subjectId === subject.id && y.id !== x.id && y.status !== 'REMOVED').map(imageSummary) : [],
      scanCode: { ...code, description: codeInfo(code.code)?.description || '' },
      // Only images passed before version 12 have one: the review step that created scan charges is gone.
      charge: x.chargeId ? chargeView(state.charges.find((c) => c.id === x.chargeId)) : null,
    };
  }

  // An image passed before version 12 may carry the scan charge the pass created; moving or removing the image would
  // leave that charge on the old MHL number, so it is voided or adjusted first.
  function refuseIfCharged(x, doing) {
    const c = x.chargeId ? state.charges.find((ch) => ch.id === x.chargeId) : null;
    if (c && c.status !== 'VOID') {
      const req = state.requests.find((r) => r.id === c.requestId);
      fail(`This image has a scan charge (${c.code}, ${c.status.toLowerCase()}) on ${req?.number || 'its request'} from before version 12. Void or adjust it on that request's Charges tab before ${doing}.`);
    }
  }
  // Work events drive tracking: an image of a slide means the slide was scanned. Moving on to Scan charges the area the
  // MHL number leaves (Stain, as a rule: its slides were stained) but not areas it skipped, since the image may have been
  // matched to the wrong MHL number, or to the wrong line of an animal on a follow-on; the audit says what was skipped.
  // An image moves its MHL number on to Scan, charging only the area it leaves (question 111). From an area before Stain
  // on a request that stains, it does not move it at all: the slide cannot have been stained yet, so the image is more
  // likely matched to the wrong MHL number; it returns a warning instead, for staff to check.
  function scannedEvent(subject, why) {
    const req = requestOf(subject);
    if (!req.areas.includes('IMAGE') || AREA_ORDER.indexOf(subject.area) >= AREA_ORDER.indexOf('IMAGE')) return '';
    if (req.areas.includes('STAIN') && subject.area && AREA_ORDER.indexOf(subject.area) < AREA_ORDER.indexOf('STAIN')) {
      return `${subject.phl} is in ${areaLabel(subject.area)}, before Stain, so the image did not move it to Scan. Check that the image is this MHL number's, then move it on by hand.`;
    }
    move(subject, 'IMAGE', why, { via: 'image', areaLeftOnly: true });
    return '';
  }

  // Put an image on the right MHL number: one whose barcode could not be read, or one matched to the wrong slide. Block
  // and slide in a typed slide ID win over the boxes (which hold the old values).
  function assignImage({ params, body }) {
    const x = getImage(params[0]);
    if (x.status === 'REMOVED') fail('This image was removed from the LIMS. Restore it first.');
    const id = WSIX.parseSlideId(body.phl);
    // On a follow-on the MHL number has a line on each request: the one chosen (requestId), else as for an import.
    const chosen = body.requestId ? state.subjects.filter((s) => s.requestId === Number(body.requestId)) : null;
    const typedPhl = id ? (id.hasLetter ? id.phl : id.digits) : text(body.phl, 30).toUpperCase();
    const subject = chosen?.find((s) => s.phl === typedPhl) || (id ? subjectByPhl(typedPhl, { area: 'IMAGE' }) : subjectByPhl(body.phl, { area: 'IMAGE' }));
    if (!subject) fail(`${text(body.phl, 30) || 'That'} is not an MHL number in the LIMS.`);
    if (x.subjectId && x.subjectId !== subject.id) refuseIfCharged(x, 'moving the image to another MHL number');
    const was = x.subjectId ? state.subjects.find((s) => s.id === x.subjectId)?.phl : null;
    Object.assign(x, { subjectId: subject.id, status: 'MATCHED', block: text(id?.block || body.block || '', 6), slide: text(id?.slide || body.slide || '', 6),
      idFrom: 'hand', idText: text(body.phl, 120) });
    x.history.push({ at: clock.now(), by: by(), action: `Assigned to ${subject.phl}${x.block ? ` block ${x.block}` : ''}${x.slide ? ` slide ${x.slide}` : ''}${was && was !== subject.phl ? ` (was ${was})` : ''}` });
    const notMoved = scannedEvent(subject, `Slide image assigned: ${x.fileName}`);
    audit('WSI_ASSIGNED', 'request', subject.requestId, `${subject.phl}: ${x.fileName}${was && was !== subject.phl ? ` (was ${was})` : ''}${notMoved ? ' (not moved to Scan: before Stain)' : ''}`);
    commit();
    return { ...imageDetail({ params }), warning: notMoved };
  }

  function setImageScanner({ params, body }) {
    const x = getImage(params[0]);
    if (x.status === 'REMOVED') fail('This image was removed from the LIMS. Restore it first.');
    const s = getScanner(text(body.scannerId, 20));
    if (!s) fail('Choose a scanner.');
    x.history.push({ at: clock.now(), by: by(), action: `Scanner set to ${s.name} (was ${scannerName(x.scannerId)})` });
    x.scannerId = s.id; x.scannerStated = true;
    commit();
    return imageDetail({ params });
  }

  // Take an image's record out of the lists (a test scan, a duplicate, a file deleted from the share). The file itself is
  // not touched, and reading the folder again does not bring the record back.
  function removeImage({ params, body }) {
    const x = getImage(params[0]);
    if (x.status === 'REMOVED') fail('This image is already removed from the LIMS.');
    const reason = text(body.reason, 300);
    if (!reason) fail('Say why the image is removed from the LIMS.');
    refuseIfCharged(x, 'removing the image');
    x.removed = { by: by(), at: clock.now(), reason, was: x.status };
    x.status = 'REMOVED';
    x.history.push({ at: clock.now(), by: by(), action: `Removed from the LIMS: ${reason}` });
    const subject = x.subjectId ? state.subjects.find((s) => s.id === x.subjectId) : null;
    audit('WSI_REMOVED', subject ? 'request' : 'wsi', subject ? subject.requestId : x.id, `${subject ? `${subject.phl}: ` : ''}${x.fileName}: ${reason}`);
    commit();
    return imageDetail({ params });
  }

  function restoreImage({ params }) {
    const x = getImage(params[0]);
    if (x.status !== 'REMOVED') fail('This image is not removed.');
    x.status = x.subjectId && state.subjects.some((s) => s.id === x.subjectId) ? 'MATCHED' : 'UNMATCHED';
    if (x.status === 'UNMATCHED') x.subjectId = null;
    x.removed = null;
    x.history.push({ at: clock.now(), by: by(), action: 'Restored to the LIMS' });
    const subject = x.subjectId ? state.subjects.find((s) => s.id === x.subjectId) : null;
    audit('WSI_RESTORED', subject ? 'request' : 'wsi', subject ? subject.requestId : x.id, `${subject ? `${subject.phl}: ` : ''}${x.fileName}`);
    commit();
    return imageDetail({ params });
  }

  // A link to the image in HALO Link or eSlide Manager, for the pathologist.
  function setImageLink({ params, body }) {
    const x = getImage(params[0]);
    if (x.status === 'REMOVED') fail('This image was removed from the LIMS. Restore it first.');
    const link = text(body.link, 500);
    if (link && !/^https?:\/\/[^\s]+$/i.test(link)) fail('The link must start with http:// or https://.');
    x.link = link;
    x.history.push({ at: clock.now(), by: by(), action: link ? 'Viewer link set' : 'Viewer link removed' });
    commit();
    return imageDetail({ params });
  }

  // The request's Slide images tab: images by scan code (the price list rule) beside the scan charges on the request, so
  // billing can see what is not charged yet. Nothing is charged from here.
  function scanSummary(r, subjects) {
    const ids = new Set(subjects.map((s) => s.id));
    const imgs = WSI().images.filter((x) => x.status === 'MATCHED' && ids.has(x.subjectId));
    const charged = chargesOf(r).filter((c) => c.status !== 'VOID' && SCAN_CODES.includes(c.code));
    // Slides imaged: an MHL number's block and slide once per scan code, so a rescan of the same slide is not counted
    // again (an image with no block or slide counts on its own).
    // A slide is its MHL number, block and slide number; with no slide number, the stain on the label tells slides of one
    // block apart (B2 H&E, B2 CD8); with neither, the image counts on its own.
    const slideKey = (x) => (x.slide ? `${x.subjectId}|${String(x.block || '').toUpperCase()}|${String(x.slide).replace(/^0+/, '')}`
      : x.block && x.stain ? `${x.subjectId}|${String(x.block).toUpperCase()}|stain:${String(x.stain).toUpperCase()}` : `img${x.id}`);
    // A slide is charged once however many times it was scanned: one scanned at 20x and at 40x is charged once, at 40x
    // (the lab, December 2026). Fluorescence scanning (HP001009) is another service, so it counts on its own.
    const price = (code) => codeInfo(code)?.price ?? 0;
    const family = (code) => (code === 'HP001009' ? 'FL' : 'BF');
    const best = new Map();
    for (const x of imgs) {
      const code = WSIX.scanCharge(x.scannerId, x).code;
      const k = `${slideKey(x)}|${family(code)}`;
      if (!best.has(k) || price(code) > price(best.get(k))) best.set(k, code);
    }
    const rows = SCAN_CODES.map((code) => {
      const mine = imgs.filter((x) => WSIX.scanCharge(x.scannerId, x).code === code);
      const slides = [...best.values()].filter((c) => c === code).length;
      const done = charged.filter((c) => c.code === code).reduce((n, c) => n + Number(c.units || 0), 0);
      return { code, description: codeInfo(code)?.description || '', images: mine.length, slides, charged: done, proposed: Math.max(0, slides - done), upgraded: 0 };
    });
    // Charges at a cheaper code beyond its slides are for slides later scanned at a dearer one (a 20x scan charged, then
    // a 40x scan): those slides are charged already, so the dearer code's proposal comes down by as many, and the row
    // says so (void the cheaper charge and add the dearer one if it should be charged at 40x).
    for (const fam of ['BF', 'FL']) {
      const inFam = rows.filter((x) => family(x.code) === fam).sort((x, y) => price(y.code) - price(x.code));
      let excess = inFam.reduce((n, x) => n + Math.max(0, x.charged - x.slides), 0);
      for (const x of inFam) { if (x.charged > x.slides) x.upgraded = x.charged - x.slides; }
      for (const x of inFam) { const take = Math.min(excess, x.proposed); x.proposed -= take; excess -= take; }
    }
    return rows.filter((x) => x.images || x.charged);
  }

  // Scan charges proposed from the slide images (open question 78): one per slide imaged with each scan code, less what
  // the request has been charged for that code; staff approve them here. The charge is for the whole request, as PHL.exe
  // staff entered scan charges.
  function addProposedScanCharges({ params, body }) {
    const r = getRequest(params[0]);
    if (r.status === 'Cancelled') fail(`Request ${r.number} is cancelled.`);
    if (r.chargeType !== 'C') fail(`Request ${r.number} is not charged (charge type ${r.chargeType}).`);
    // codes: the codes ticked, each with the units shown ({ code, units }, or just the code); never more than is proposed
    // now, so images imported after the page was shown are not charged unseen.
    const picked = (Array.isArray(body.codes) ? body.codes : []).map((x) => (typeof x === 'object' && x ? { code: String(x.code), units: Number(x.units) } : { code: String(x), units: null }));
    if (!picked.length) fail('Tick the scan charges to add.');
    const all = scanSummary(r, subjectsOf(r));
    const sum = picked.map((p) => { const x = all.find((y) => y.code === p.code); return x && x.proposed > 0 ? { ...x, units: p.units > 0 ? Math.min(p.units, x.proposed) : x.proposed } : null; }).filter(Boolean);
    if (!sum.length) fail('No scan charges are proposed for those codes: every slide imaged is charged already.');
    const made = sum.map((x) => newCharge(r, { section: 'IMAGE', code: x.code, units: x.units, date: clock.today(),
      note: `Slide scanning: ${x.slides} slide${x.slides === 1 ? '' : 's'} imaged; ${x.units} added from the slides imaged` }, 'MANUAL', { scanProposal: true }));
    audit('SCAN_CHARGES_ADDED', 'request', r.id, `${r.number}: ${made.map((c) => `${c.code} x ${c.units}`).join(', ')}, proposed from the slide images`);
    commit();
    return { charges: made.map(chargeView) };
  }

  function editScanner({ params, body }) {
    const s = getScanner(params[0]);
    if (!s) throw new HttpError(404, 'Scanner not found.');
    if (body.status != null) { if (!SCANNER_STATUS.includes(body.status)) fail('Unknown scanner status.'); s.status = body.status; }
    if (body.folder != null) s.folder = text(body.folder, 400);
    if (body.serials != null) s.serials = (Array.isArray(body.serials) ? body.serials : String(body.serials).split(',')).map((x) => text(x, 60)).filter(Boolean).slice(0, 10);
    if (body.notes != null) s.notes = text(body.notes, 500);
    if (body.fileNames != null) { if (!FILE_NAMES.includes(body.fileNames)) fail('Choose what the scanner\'s file names are.'); s.fileNames = body.fileNames; }
    if (body.since != null) { const d = text(body.since, 10); if (d && !isDate(d)) fail('The date files are read from is not a valid date.'); s.since = d; }
    audit('SCANNER_EDITED', 'wsi', 0, `${s.name}: ${s.status}${s.folder ? `, folder ${s.folder}` : ''}${fileNamesOf(s) === 'number' ? ', file names are image numbers' : ''}${s.since ? `, files from ${s.since}` : ''}`);
    commit();
    return { scanner: { ...s, fileNames: fileNamesOf(s), since: sinceOf(s) } };
  }

  // Scanning is done for these MHL numbers: they move on to the next work area.
  function completeScanning({ body }) {
    const ids = [...new Set((Array.isArray(body.subjectIds) ? body.subjectIds : []).map(Number))];
    if (!ids.length) fail('Choose MHL numbers.');
    const subs = ids.map((id) => getSubject(id));
    // Check them all before moving any, so one refusal leaves the rest where they were.
    for (const s of subs) {
      if (s.area !== 'IMAGE') fail(`${s.phl} is not in scanning.`);
      if (!imagesOfSubject(s.id).length && !body.force) fail(`${s.phl} has no slide image in the LIMS yet. Import the scanner's folder, or confirm that it moves on without one.`);
    }
    const moved = [];
    for (const s of subs) {
      const none = !imagesOfSubject(s.id).length;
      move(s, nextAreaAfter(requestOf(s), 'IMAGE'), none ? `Scanning done without an imported image${body.note ? `: ${text(body.note, 200)}` : ''}` : 'Scanning done');
      moved.push(s.phl);
    }
    audit('WSI_DONE', 'wsi', 0, `Scanning done: ${moved.join(', ')}`);
    commit();
    return { moved };
  }

  // ---------- settings and data ----------
  function putSettings({ body }) {
    if (body.initials != null) {
      const ini = text(body.initials, 4).toUpperCase();
      if (!/^[A-Z]{2,4}$/.test(ini)) fail('Initials are two to four letters.');
      state.settings.initials = ini;
    }
    // Lab manager or pathologist, for what only they may do (open question 58). The pilot has no sign-on, so this is on
    // trust; production takes the role from the user's account.
    if (body.role != null) {
      if (!Object.hasOwn(ROLES, body.role)) fail('Choose a role.');
      if (body.role === 'STAFF') delete state.settings.role; else state.settings.role = body.role;
    }
    if (body.pricingFrom != null) {
      if (!isDate(body.pricingFrom)) fail('Enter a valid date.');
      state.settings.pricingFrom = body.pricingFrom;
    }
    if ('estimateEmail' in body) {
      if (body.estimateEmail) {
        const cc = MAIL.parseAddresses(body.estimateEmail.cc);
        if (cc.bad.length) fail(`Not an email address: ${cc.bad.slice(0, 3).join(', ')}`);
        state.settings.estimateEmail = { cc: cc.addresses.join('; '), signOff: MAIL.cut(MAIL.wellFormed(body.estimateEmail.signOff).trim(), MAIL.MAX_SIGNOFF) };
      } else delete state.settings.estimateEmail;
    }
    if (body.instrumentFolders) {
      state.settings.instrumentFolders = { chemistry: text(body.instrumentFolders.chemistry, 400), hematology: text(body.instrumentFolders.hematology, 400) };
    }
    if (body.serialListener) state.settings.serialListener = readSerialSettings(body.serialListener);
    commit();
    return { settings: state.settings };
  }

  // ---------- lab calendar: staff birthdays and lab events ----------
  // Birthdays keep the month and day only, never the year, and only for people who agree to have theirs shown.
  const cal = () => (state.calendar ||= CALX.newCalendar());
  const calRead = () => state.calendar || CALX.newCalendar();   // for reading: a GET changes nothing
  const getCalEvent = (id) => cal().events.find((e) => e.id === Number(id)) || (() => { throw new HttpError(404, 'Calendar event not found.'); })();
  const getPerson = (id) => cal().people.find((p) => p.id === Number(id)) || (() => { throw new HttpError(404, 'Person not found on the calendar.'); })();
  const eventView = (e) => ({ ...e, repeatLabel: CALX.repeatLabel(e), categoryLabel: CALX.CATEGORIES.find((c) => c.key === e.category)?.label || 'Other' });
  const sortedPeople = () => [...calRead().people].sort((a, b) => (a.month || 13) - (b.month || 13) || (a.day || 0) - (b.day || 0) || a.name.localeCompare(b.name));

  function calendarView({ query }) {
    const today = clock.today();
    let from = text(query.from, 10); let to = text(query.to, 10);
    if (!CALX.validDate(from)) from = `${today.slice(0, 7)}-01`;
    if (!CALX.validDate(to)) to = CALX.addDaysIso(from, 41);
    if (to < from) fail('The end of the range is before its start.');
    if (CALX.daysBetween(from, to) > 400) fail('Show at most 400 days at a time.');
    return {
      today, from, to, items: CALX.calendarItems(calRead(), from, to, { holidays: query.holidays !== '0' }),
      events: calRead().events.map(eventView).sort((a, b) => a.date.localeCompare(b.date) || a.title.localeCompare(b.title)),
      people: sortedPeople(), categories: CALX.CATEGORIES, repeats: CALX.REPEATS,
    };
  }

  function saveCalEvent(body, old) {
    const { event, problems } = CALX.readEvent(body || {}, old);
    if (problems.length) fail(problems.join(' '));
    return event;
  }
  function addCalEvent({ body }) {
    const e = { id: nextId(), ...saveCalEvent(body, null), createdBy: by(), createdAt: clock.now(), updatedBy: null, updatedAt: null };
    cal().events.push(e);
    audit('CALENDAR_EVENT_ADDED', 'calendar', e.id, `${e.title}, ${e.date}${e.repeat !== 'none' ? ` (${CALX.repeatLabel(e).toLowerCase()})` : ''}`);
    commit();
    return { event: eventView(e) };
  }
  function editCalEvent({ params, body }) {
    const e = getCalEvent(params[0]);
    const was = { date: e.date, repeat: e.repeat };
    Object.assign(e, saveCalEvent(body, e), { updatedBy: by(), updatedAt: clock.now() });
    // Skipped days belong to the schedule they were skipped from: a new first day or repeat clears them, and any the
    // schedule no longer has are dropped, so an old skip cannot hide a day of the new schedule.
    e.skip = e.repeat === 'none' || e.date !== was.date || e.repeat !== was.repeat ? [] : e.skip.filter((d) => CALX.occurrences({ ...e, skip: [] }, d, d).includes(d));
    audit('CALENDAR_EVENT_EDITED', 'calendar', e.id, `${e.title}, ${e.date}`);
    commit();
    return { event: eventView(e) };
  }
  function deleteCalEvent({ params }) {
    const e = getCalEvent(params[0]);
    cal().events = cal().events.filter((x) => x !== e);
    audit('CALENDAR_EVENT_DELETED', 'calendar', e.id, `${e.title}, ${e.date}`);
    commit();
    return { ok: true };
  }
  // One day of a repeating event called off (the lab meeting in Thanksgiving week), or put back.
  function skipCalEvent({ params, body }) {
    const e = getCalEvent(params[0]);
    const date = text(body.date, 10);
    if (e.repeat === 'none') fail('Only a repeating event can skip one day; delete or move this one instead.');
    if (!CALX.validDate(date)) fail('Choose the day to skip.');
    e.skip ||= [];
    if (body.undo) {
      if (!e.skip.includes(date)) fail(`${e.title} is not skipped on ${date}.`);
      e.skip = e.skip.filter((d) => d !== date);
    } else {
      if (e.skip.includes(date)) fail(`${e.title} is already skipped on ${date}.`);
      if (!CALX.occurrences(e, date, date).includes(date)) fail(`${e.title} does not fall on ${date}.`);
      e.skip.push(date); e.skip.sort();
    }
    audit('CALENDAR_EVENT_SKIPPED', 'calendar', e.id, `${e.title}: ${date} ${body.undo ? 'put back' : 'skipped'}`);
    commit();
    return { event: eventView(e) };
  }

  function readCalPerson(body, except = null) {
    const { person, problems } = CALX.readPerson(body || {});
    if (problems.length) fail(problems.join(' '));
    if (cal().people.some((p) => p !== except && p.name.toLowerCase() === person.name.toLowerCase())) fail(`${person.name} is already on the calendar.`);
    return person;
  }
  function addPerson({ body }) {
    const p = { id: nextId(), ...readCalPerson(body), addedBy: by(), addedAt: clock.now() };
    cal().people.push(p);
    audit('CALENDAR_PERSON_ADDED', 'calendar', p.id, p.name);
    commit();
    return { person: p };
  }
  function editPerson({ params, body }) {
    const p = getPerson(params[0]);
    Object.assign(p, readCalPerson(body, p));
    audit('CALENDAR_PERSON_EDITED', 'calendar', p.id, p.name);
    commit();
    return { person: p };
  }
  function deletePerson({ params }) {
    const p = getPerson(params[0]);
    cal().people = cal().people.filter((x) => x !== p);
    audit('CALENDAR_PERSON_REMOVED', 'calendar', p.id, p.name);
    commit();
    return { ok: true };
  }

  // Pilot only: fill an empty calendar with fictional staff birthdays and lab events, to try it out.
  function calendarSample() {
    if (cal().people.length || cal().events.length) fail('The calendar already has entries; sample entries are only added to an empty calendar.');
    const added = CALX.sampleCalendar(clock.today());
    for (const p of added.people) cal().people.push({ id: nextId(), ...p, addedBy: by(), addedAt: clock.now() });
    for (const e of added.events) cal().events.push({ id: nextId(), ...saveCalEvent(e, null), createdBy: by(), createdAt: clock.now(), updatedBy: null, updatedAt: null });
    audit('CALENDAR_SAMPLE', 'calendar', 0, `${added.people.length} people and ${added.events.length} events (fictional)`);
    commit();
    return { people: added.people.length, events: added.events.length };
  }

  // ---------- Reports tab ----------
  // Staff productivity and services by investigator, for a period (a preset or two dates). The facts come from the
  // records the work leaves (moves, approvals, sign-outs, releases, charges); core/labreports.mjs turns them into rows.
  function reportPeriod(query) {
    const p = LR.readPeriod({ preset: text(query.preset, 20), from: text(query.from, 10), to: text(query.to, 10) }, clock.today());
    if (p.problem) fail(p.problem);
    return p;
  }
  const periodView = (p) => ({ key: p.key, label: p.label, from: p.from, to: p.to });
  const mhlCounts = () => { const m = new Map(); for (const s of state.subjects) m.set(s.requestId, (m.get(s.requestId) || 0) + 1); return m; };
  const dayOf = (iso) => String(iso || '').slice(0, 10);

  function productivityFacts() {
    const facts = []; const value = [];
    const counts = mhlCounts();
    for (const r of state.requests) facts.push({ who: r.createdBy, key: 'requests', date: dayOf(r.createdAt) || r.received, units: counts.get(r.id) || 0, unit: 'MHL number' });
    for (const n of Object.values(state.necropsies)) if (n?.status === 'APPROVED') facts.push({ who: n.prosector || n.approvedBy, key: 'necropsy', date: n.date || dayOf(n.approvedAt) });
    // Blocks and slides: the work charges of each MHL number (adjustments included), credited to whoever moved it on
    // from the area the first time; a later pass (a recut) counts as a move with no units.
    const unitOf = (code) => priceList.items.find((i) => i.code === code)?.unit || '';
    const work = new Map();
    for (const c of state.charges) {
      if (!c.workSection || c.status === 'VOID' || c.subjectId == null || c.recut) continue;
      const k = `${c.subjectId}|${c.workSection}`;
      const w = work.get(k) || { units: 0, nouns: new Set() };
      w.units = round2(w.units + c.units); w.nouns.add(unitOf(c.code));
      work.set(k, w);
    }
    // An investigator's recut is credited to the move that made its charge: the subject's last move before the charge.
    const recutOf = new Map();
    for (const c of state.charges) {
      if (!c.recut || c.status === 'VOID') continue;
      const e = state.events.filter((x) => x.subjectId === c.subjectId && x.id < c.id).reduce((m, x) => (!m || x.id > m.id ? x : m), null);
      if (e) recutOf.set(e.id, round2((recutOf.get(e.id) || 0) + c.units));
    }
    const passed = new Set();
    // Moves made by a sign-out, an amendment or a slide image import are not someone's work in the area they left (older
    // data has no `via`, so those are known by their note). Ids give the order: one counter for everything.
    const madeBy = (e) => e.via || (/^(Pathology signed out|Pathology report being amended|Slide image (imported|assigned))/.test(e.note || '') ? 'note' : '');
    const moves = [...state.events].sort((a, b) => a.id - b.id);
    for (const e of moves) {
      if (!LR.ACTIVITY_KEYS.includes(e.from) || AREA_ORDER.indexOf(e.to) <= AREA_ORDER.indexOf(e.from)) continue;
      const k = `${e.subjectId}|${e.from}`;
      if (madeBy(e)) { passed.add(k); continue; }   // its blocks or slides are nobody's to be credited with later
      let units = 0; let unit = '';
      if (!passed.has(k)) {
        passed.add(k);
        const w = WC.SECTION_OF_AREA[e.from] ? work.get(`${e.subjectId}|${WC.SECTION_OF_AREA[e.from]}`) : null;
        if (w) { units = w.units; unit = w.nouns.size === 1 ? [...w.nouns][0] : ''; }
      }
      if (recutOf.has(e.id)) { const before = units; units = round2(units + recutOf.get(e.id)); const u = unitOf(RECUT_CODE); unit = before && unit !== u ? '' : u; }
      facts.push({ who: e.by, key: e.from, date: e.date, units, unit });
    }
    for (const x of state.wsi.images) { const h = x.history?.[0]; if (h) facts.push({ who: h.by, key: 'images', date: dayOf(h.at) }); }
    for (const w of state.ihcRequests) {
      if (w.workStatus !== 'Done' || !w.doneOn) continue;
      facts.push({ who: w.assignedTo || w.workBy, key: 'ihc', date: w.doneOn, units: (w.samples || []).filter((x) => !x.leftOut).length * ((w.stains || []).length + (w.he?.on ? Number(w.he.perBlock) || 0 : 0)), unit: 'slide' });
    }
    for (const c of Object.values(state.pathology)) for (const v of c?.versions || []) facts.push({ who: v.signedBy, key: 'pathology', date: dayOf(v.signedAt), units: PATH.slidesRead({ tissues: v.tissues || [] }), unit: 'slide' });
    for (const r of state.bloodwork.results) if (r.status === 'RELEASED' && r.reviewedBy) facts.push({ who: r.reviewedBy, key: 'bloodwork', date: dayOf(r.reviewedAt) || r.testedOn });
    for (const c of state.bloodwork.cytology) for (const v of c.versions || []) facts.push({ who: v.signedBy, key: 'cytology', date: dayOf(v.signedAt) });
    for (const e of state.estimates) if (e.sentBy && e.sentOn) facts.push({ who: e.sentBy, key: 'estimates', date: e.sentOn });
    for (const c of state.charges) {
      if (c.status === 'VOID') continue;
      if (c.approvedBy && c.approvedAt) facts.push({ who: c.approvedBy, key: 'qc', date: dayOf(c.approvedAt) });
      // Work charged: the charges the person's own work made (necropsy approvals, sign-outs, releases, samples moved on),
      // not histology charged by a sign-out's or an image's move.
      if (c.sourceType === 'EVENT' && !c.workVia) value.push({ who: c.doneBy || c.enteredBy, date: c.date, amount: c.amount });
    }
    return { facts, value };
  }

  function productivityReport({ query }) {
    // Per-person figures are for the lab manager (open question 113); the pilot takes the role from Settings.
    if (!['LAB_MANAGER', 'PATHOLOGIST', 'ADMIN'].includes(state.settings.role)) throw new HttpError(403, 'Staff productivity is shown only to the lab manager, a pathologist or an administrator. (In the pilot, choose your role under Settings.)');
    const period = reportPeriod(query);
    const { facts, value } = productivityFacts();
    return { period: periodView(period), presets: period.presets, activities: LR.ACTIVITIES, ...LR.productivity(facts, value, period) };
  }

  function productivityCsv({ query }) {
    const rep = productivityReport({ query });
    const acts = rep.used.map((k) => LR.ACTIVITIES.find((a) => a.key === k));
    const head = ['Initials', ...acts.flatMap((a) => (a.units ? [a.label, `${a.label} (${a.units})`] : [a.label])), 'Work charged ($)'];
    const row = (who, get, value) => [who, ...acts.flatMap((a) => { const x = get(a.key) || { count: 0, units: 0 }; return a.units ? [x.count, x.units] : [x.count]; }), value.toFixed(2)];
    const rows = [head, ...rep.people.map((p) => row(p.who, (k) => p.activities[k], p.value)), row('All staff', (k) => rep.totals[k], rep.value)];
    return csvFile(`staff-productivity-${rep.period.from}-to-${rep.period.to}.csv`, [[`Staff productivity, ${rep.period.label}: ${rep.period.from} to ${rep.period.to}`], ...rows]);
  }

  function investigatorReport({ query }) {
    const period = reportPeriod(query);
    const status = LR.INVESTIGATOR_STATUSES.some(([k]) => k === query.status) ? query.status : 'all';
    const counts = mhlCounts();
    // Work on no-charge requests (charge type N or L) is left out (open question 114).
    const requests = state.requests.filter((r) => r.chargeType === 'C').map((r) => ({ id: r.id, number: r.number, type: REQUEST_TYPES[r.type]?.name || r.type, status: r.status, received: r.received, pi: r.pi,
      nasNumber: nasOf(r)?.number || '', mhl: counts.get(r.id) || 0 }));
    const out = LR.investigatorServices({ charges: state.charges, requests, items: priceList.items, sections: priceList.sections, period, status });
    return { period: periodView(period), presets: period.presets, status, statuses: LR.INVESTIGATOR_STATUSES, sectionNames: Object.fromEntries(priceList.sections.map((s) => [s.code, s.name])), ...out };
  }

  function investigatorCsv({ query }) {
    const rep = investigatorReport({ query });
    const statusLabel = LR.INVESTIGATOR_STATUSES.find(([k]) => k === rep.status)[1];
    const rows = [[`Services by investigator, ${rep.period.label}: ${rep.period.from} to ${rep.period.to}; ${statusLabel}`],
      ['Investigator', 'Institute', 'Requests', 'Section', 'Code', 'Description', 'Unit', 'Units', 'Amount ($)']];
    for (const g of rep.investigators) {
      const reqs = g.requests.map((r) => r.number).join(' ');
      for (const s of g.services) rows.push([g.name, g.inst, reqs, rep.sectionNames[s.section] || s.section, s.code, s.description, s.unit, s.units, s.amount.toFixed(2)]);
      if (!g.services.length) rows.push([g.name, g.inst, reqs, '', '', 'No charges in the period yet', '', '', '0.00']);
      rows.push([g.name, g.inst, reqs, 'Total', '', '', '', '', g.total.toFixed(2)]);
    }
    rows.push(['All investigators', '', '', 'Total', '', '', '', '', rep.totals.total.toFixed(2)]);
    return csvFile(`services-by-investigator-${rep.period.from}-to-${rep.period.to}.csv`, rows);
  }

  function exportAll() {
    return { __file: { name: `mhl-lims-pilot-backup-${clock.today()}.json`, type: 'application/json', content: JSON.stringify(state, null, 2) } };
  }

  function reset() {
    if (!reseed) fail('Reset is not available.');
    const keep = state.settings.initials; const role = state.settings.role;
    const fresh = reseed();
    for (const k of Object.keys(state)) delete state[k];
    Object.assign(state, fresh);
    state.settings.initials = keep;
    if (role) state.settings.role = role;
    commit();
    return { ok: true };
  }

  const routes = [
    ['GET', /^\/api\/meta$/, meta],
    ['GET', /^\/api\/search$/, search],
    ['GET', /^\/api\/requests$/, listRequests],
    ['GET', /^\/api\/requests\/(\d+)$/, requestDetail],
    ['POST', /^\/api\/requests$/, createRequest],
    ['GET', /^\/api\/requests\/next-number$/, peekRequestNumber],
    ['GET', /^\/api\/requests\/check-number$/, checkRequestNumber],
    ['GET', /^\/api\/requests\/(\d+)\/follow-on$/, followOnPlan],
    ['GET', /^\/api\/requests\/(\d+)\/tracking-sheet$/, trackingSheet],
    ['POST', /^\/api\/requests\/(\d+)\/move$/, moveSubjects],
    ['POST', /^\/api\/requests\/(\d+)\/complete$/, completeRequest],
    ['POST', /^\/api\/requests\/(\d+)\/charges$/, addCharge],
    ['POST', /^\/api\/requests\/(\d+)\/approve-pending$/, approvePending],
    ['POST', /^\/api\/requests\/(\d+)\/review$/, review],
    ['PATCH', /^\/api\/charges\/(\d+)$/, editCharge],
    ['POST', /^\/api\/charges\/(\d+)\/approve$/, approveCharge],
    ['POST', /^\/api\/charges\/(\d+)\/return$/, returnCharge],
    ['POST', /^\/api\/charges\/(\d+)\/void$/, voidCharge],
    ['POST', /^\/api\/charges\/(\d+)\/adjust$/, adjustCharge],
    ['GET', /^\/api\/nas$/, listNas],
    ['POST', /^\/api\/nas\/import\/check$/, checkNasImport],
    ['POST', /^\/api\/nas\/import$/, applyNasImport],
    ['POST', /^\/api\/nas\/close-year-end$/, closeYearEnd],
    ['GET', /^\/api\/nas\/imports$/, listNasImports],
    ['POST', /^\/api\/nas$/, addNas],
    ['GET', /^\/api\/price-list$/, getPriceList],
    ['GET', /^\/api\/billing\/queue$/, billingQueue],
    ['GET', /^\/api\/billing\/preview$/, billingPreview],
    ['GET', /^\/api\/billing\/batches$/, listBatches],
    ['POST', /^\/api\/billing\/batches$/, releaseBatch],
    ['GET', /^\/api\/billing\/batches\/(\d+)\/file$/, batchFile],
    ['GET', /^\/api\/studies$/, listStudies],
    ['POST', /^\/api\/studies$/, createStudy],
    ['GET', /^\/api\/studies\/(\d+)$/, studyDetail],
    ['PATCH', /^\/api\/studies\/(\d+)$/, editStudy],
    ['PUT', /^\/api\/studies\/(\d+)\/groups$/, setGroups],
    ['PUT', /^\/api\/studies\/(\d+)\/control$/, setControlGroup],
    ['GET', /^\/api\/studies\/(\d+)\/export\.csv$/, studyCsv],
    ['PATCH', /^\/api\/subjects\/(\d+)$/, editSubject],
    ['GET', /^\/api\/requests\/(\d+)\/groups$/, requestGroups],
    ['PUT', /^\/api\/requests\/(\d+)\/groups$/, setRequestGroups],
    ['GET', /^\/api\/calendar$/, calendarView],
    ['POST', /^\/api\/calendar\/events$/, addCalEvent],
    ['PUT', /^\/api\/calendar\/events\/(\d+)$/, editCalEvent],
    ['POST', /^\/api\/calendar\/events\/(\d+)\/delete$/, deleteCalEvent],
    ['POST', /^\/api\/calendar\/events\/(\d+)\/skip$/, skipCalEvent],
    ['POST', /^\/api\/calendar\/people$/, addPerson],
    ['PUT', /^\/api\/calendar\/people\/(\d+)$/, editPerson],
    ['POST', /^\/api\/calendar\/people\/(\d+)\/delete$/, deletePerson],
    ['POST', /^\/api\/calendar\/sample$/, calendarSample],
    ['GET', /^\/api\/necropsy\/worklist$/, necropsyWorklist],
    ['GET', /^\/api\/necropsy\/(\d+)$/, getNecropsy],
    ['PUT', /^\/api\/necropsy\/(\d+)$/, saveNecropsy],
    ['POST', /^\/api\/necropsy\/(\d+)\/approve$/, approveNecropsy],
    ['POST', /^\/api\/necropsy\/(\d+)\/unapprove$/, unapproveNecropsy],
    ['GET', /^\/api\/pathology\/worklist$/, pathologyWorklist],
    ['POST', /^\/api\/pathology\/assign$/, assignPathologist],
    ['GET', /^\/api\/pathology\/(\d+)$/, getCase],
    ['PUT', /^\/api\/pathology\/(\d+)$/, saveCase],
    ['POST', /^\/api\/pathology\/(\d+)\/signout$/, signOutCase],
    ['POST', /^\/api\/pathology\/(\d+)\/amend$/, amendCase],
    ['GET', /^\/api\/reports\/(\d+)$/, animalReport],
    ['GET', /^\/api\/reports\/productivity$/, productivityReport],
    ['GET', /^\/api\/reports\/productivity\.csv$/, productivityCsv],
    ['GET', /^\/api\/reports\/investigators$/, investigatorReport],
    ['GET', /^\/api\/reports\/investigators\.csv$/, investigatorCsv],
    ['GET', /^\/api\/studies\/(\d+)\/pathology$/, studyPathology],
    ['GET', /^\/api\/studies\/(\d+)\/report\/necropsy$/, studyNecropsyReport],
    ['GET', /^\/api\/studies\/(\d+)\/report\/pathology$/, studyPathologyReport],
    ['PUT', /^\/api\/studies\/(\d+)\/report-notes$/, saveReportNotes],
    ['GET', /^\/api\/studies\/(\d+)\/pathology\.csv$/, ({ params }) => { const s = getStudy(params[0]); return pathologyCsv(studyAnimals(s).sort((a, b) => a.phl.localeCompare(b.phl)), `${s.zap}-pathology.csv`); }],
    ['GET', /^\/api\/requests\/(\d+)\/pathology$/, requestPathology],
    ['GET', /^\/api\/requests\/(\d+)\/pathology\.csv$/, ({ params }) => { const r = getRequest(params[0]); return pathologyCsv(subjectsOf(r), `${r.number}-pathology.csv`); }],
    ['POST', /^\/api\/requests\/(\d+)\/add-pathology$/, addPathologyArea],
    ['POST', /^\/api\/requests\/(\d+)\/image-analysis$/, imageAnalysisCharge],
    ['POST', /^\/api\/requests\/(\d+)\/scan-charges$/, addProposedScanCharges],
    ['PUT', /^\/api\/requests\/(\d+)\/assign$/, assignRequest],
    ['PUT', /^\/api\/requests\/(\d+)\/due$/, setDue],
    ['PUT', /^\/api\/requests\/(\d+)\/animal-list$/, updateAnimalList],
    ['GET', /^\/api\/ihc\/assays$/, listAssays],
    ['GET', /^\/api\/ihc\/choices$/, assayChoices],
    ['POST', /^\/api\/ihc\/assays$/, addAssay],
    ['GET', /^\/api\/ihc\/assays\/(\d+)$/, assayDetail],
    ['PATCH', /^\/api\/ihc\/assays\/(\d+)$/, editAssay],
    ['POST', /^\/api\/ihc\/assays\/(\d+)\/check$/, confirmAssay],
    ['POST', /^\/api\/ihc\/assays\/(\d+)\/retire$/, setAssayStatus('Retired')],
    ['POST', /^\/api\/ihc\/assays\/(\d+)\/restore$/, setAssayStatus('Active')],
    ['PUT', /^\/api\/ihc\/assays\/(\d+)\/identifiers$/, saveIdentifiers],
    ['POST', /^\/api\/ihc\/assays\/(\d+)\/refs$/, addReference],
    ['POST', /^\/api\/ihc\/assays\/(\d+)\/approve-multiplex$/, approveMultiplex],
    ['POST', /^\/api\/ihc\/assays\/(\d+)\/refs\/(\d+)\/remove$/, removeReference],
    ['GET', /^\/api\/ihc\/outside$/, outsideSummary],
    ['POST', /^\/api\/ihc\/outside\/hpa$/, importHpa],
    ['POST', /^\/api\/ihc\/outside\/registry$/, importRegistry],
    ['POST', /^\/api\/ihc\/outside\/clear$/, clearOutside],
    ['POST', /^\/api\/ihc\/outside\/accept$/, acceptSuggestions],
    ['POST', /^\/api\/ihc\/outside\/accept-registry$/, acceptRegistryFills],
    ['GET', /^\/api\/ihc\/requests$/, listIhc],
    ['POST', /^\/api\/ihc\/requests\/(\d+)\/reagent-charges$/, chargeReagents],
    ['GET', /^\/api\/ihc\/stock$/, () => stockSummary()],
    ['POST', /^\/api\/ihc\/stock$/, importStock],
    ['POST', /^\/api\/ihc\/stock\/remove$/, removeStockFile],
    ['POST', /^\/api\/ihc\/assays\/multiplex$/, createMultiplex],
    ['GET', /^\/api\/ihc\/requests\/(\d+)$/, ihcDetail],
    ['POST', /^\/api\/ihc\/requests\/assign$/, assignIhc],
    ['POST', /^\/api\/ihc\/requests\/(\d+)\/work$/, ihcWork],
    ['PUT', /^\/api\/ihc\/requests\/(\d+)\/stains$/, changeIhcStains],
    ['PUT', /^\/api\/ihc\/requests\/(\d+)\/left-out$/, leaveOutIhcBlocks],
    ['GET', /^\/api\/xenium$/, listXenium],
    ['POST', /^\/api\/xenium\/runs$/, createRun],
    ['GET', /^\/api\/xenium\/runs\/(\d+)$/, runDetail],
    ['PATCH', /^\/api\/xenium\/runs\/(\d+)$/, updateRun],
    ['POST', /^\/api\/xenium\/runs\/(\d+)\/advance$/, advanceRun],
    ['POST', /^\/api\/xenium\/runs\/(\d+)\/back$/, stepBackRun],
    ['POST', /^\/api\/xenium\/runs\/(\d+)\/end$/, endRun],
    ['POST', /^\/api\/xenium\/runs\/(\d+)\/labor$/, xeniumLabor],
    ['GET', /^\/api\/requests\/(\d+)\/ihc$/, ihcWorksheet],
    ['GET', /^\/api\/requests\/(\d+)\/necropsy$/, requestNecropsy],
    ['POST', /^\/api\/requests\/(\d+)\/nas$/, linkNas],
    ['POST', /^\/api\/nas\/(\d+)\/close$/, closeNas],
    ['GET', /^\/api\/nas\/(\d+)$/, getNas],
    ['GET', /^\/api\/library$/, getLibrary],
    ['GET', /^\/api\/library\/export\.csv$/, libraryCsv],
    ['POST', /^\/api\/library\/send-ct$/, importSendCt],
    ['GET', /^\/api\/library\/send-search$/, searchSendCt],
    ['POST', /^\/api\/library\/diagnoses$/, saveDiagnosis],
    ['POST', /^\/api\/library\/organs$/, saveOrgan],
    ['GET', /^\/api\/studies\/(\d+)\/send-mi\.csv$/, studySendMi],
    ['GET', /^\/api\/protocols$/, listProtocols],
    ['POST', /^\/api\/protocols\/import$/, importProtocols],
    ['GET', /^\/api\/protocols\/(necropsy|trim)\/(\d+)$/, protocolDetail],
    ['GET', /^\/api\/protocols\/necropsy\/(\d+)\/pdf$/, protocolPdf],
    ['GET', /^\/api\/studies\/(\d+)\/protocol\.pdf$/, studyProtocolPdf],
    ['PUT', /^\/api\/protocols\/(necropsy|trim)\/(\d+)$/, editProtocol],
    ['POST', /^\/api\/protocols\/(necropsy|trim)$/, createProtocol],
    ['POST', /^\/api\/protocols\/(necropsy|trim)\/(\d+)\/approve$/, setProtocolFlag('approve')],
    ['POST', /^\/api\/protocols\/(necropsy|trim)\/(\d+)\/obsolete$/, setProtocolFlag('obsolete')],
    ['POST', /^\/api\/protocols\/(necropsy|trim)\/(\d+)\/restore$/, setProtocolFlag('restore')],
    ['GET', /^\/api\/bloodwork$/, bloodworkHome],
    ['POST', /^\/api\/bloodwork\/not-expected$/, notExpected],
    ['POST', /^\/api\/bloodwork\/import$/, importBloodwork],
    ['GET', /^\/api\/bloodwork\/captures$/, listCaptures],
    ['GET', /^\/api\/bloodwork\/captures\/(\d+)$/, captureDetail],
    ['GET', /^\/api\/bloodwork\/captures\/(\d+)\/file$/, captureFile],
    ['POST', /^\/api\/bloodwork\/captures\/(\d+)\/read$/, readCaptureAgain],
    ['POST', /^\/api\/bloodwork\/captures\/(\d+)\/remove$/, removeCapture],
    ['GET', /^\/api\/bloodwork\/results\/(\d+)$/, bloodworkResult],
    ['POST', /^\/api\/bloodwork\/results\/(\d+)\/assign$/, assignResult],
    ['POST', /^\/api\/bloodwork\/results\/(\d+)\/release$/, releaseResult],
    ['POST', /^\/api\/bloodwork\/results\/(\d+)\/reject$/, rejectResult],
    ['POST', /^\/api\/bloodwork\/results\/(\d+)\/instrument$/, setInstrument],
    ['POST', /^\/api\/bloodwork\/results\/(\d+)\/reopen$/, reopenResult],
    ['GET', /^\/api\/bloodwork\/ranges$/, getRanges],
    ['PUT', /^\/api\/bloodwork\/ranges$/, putRanges],
    ['POST', /^\/api\/bloodwork\/cytology$/, createCytology],
    ['GET', /^\/api\/bloodwork\/cytology\/(\d+)$/, cytologyDetail],
    ['PUT', /^\/api\/bloodwork\/cytology\/(\d+)$/, saveCytology],
    ['POST', /^\/api\/bloodwork\/cytology\/(\d+)\/sign$/, signCytology],
    ['POST', /^\/api\/bloodwork\/cytology\/(\d+)\/amend$/, amendCytology],
    ['GET', /^\/api\/subjects\/(\d+)\/bloodwork$/, subjectBloodwork],
    ['GET', /^\/api\/studies\/(\d+)\/bloodwork$/, studyBloodwork],
    ['GET', /^\/api\/studies\/(\d+)\/bloodwork\.csv$/, studyBloodworkCsv],
    ['POST', /^\/api\/requests\/ihc-estimate$/, estimateRequestIhc],
    ['GET', /^\/api\/wsi$/, wsiHome],
    ['GET', /^\/api\/wsi\/known$/, wsiKnown],
    ['POST', /^\/api\/wsi\/import$/, importImages],
    ['POST', /^\/api\/wsi\/complete$/, completeScanning],
    ['PUT', /^\/api\/wsi\/scanners\/([A-Z0-9]+)$/, editScanner],
    ['GET', /^\/api\/wsi\/images\/(\d+)$/, imageDetail],
    ['POST', /^\/api\/wsi\/images\/(\d+)\/assign$/, assignImage],
    ['POST', /^\/api\/wsi\/images\/(\d+)\/scanner$/, setImageScanner],
    ['POST', /^\/api\/wsi\/images\/(\d+)\/remove$/, removeImage],
    ['POST', /^\/api\/wsi\/images\/(\d+)\/restore$/, restoreImage],
    ['POST', /^\/api\/wsi\/images\/(\d+)\/link$/, setImageLink],
    ['PUT', /^\/api\/settings$/, putSettings],
    ['GET', /^\/api\/estimates$/, listEstimates],
    ['POST', /^\/api\/estimates$/, createEstimate],
    ['GET', /^\/api\/estimates\/(\d+)$/, estimateDetail],
    ['PUT', /^\/api\/estimates\/(\d+)$/, saveEstimate],
    ['POST', /^\/api\/estimates\/(\d+)\/send$/, sendEstimate],
    ['GET', /^\/api\/estimates\/(\d+)\/email$/, estimateEmailForm],
    ['POST', /^\/api\/estimates\/(\d+)\/email$/, emailEstimate],
    ['POST', /^\/api\/estimates\/(\d+)\/accept$/, acceptEstimate],
    ['POST', /^\/api\/estimates\/(\d+)\/decline$/, declineEstimate],
    ['POST', /^\/api\/estimates\/(\d+)\/revise$/, reviseEstimate],
    ['POST', /^\/api\/estimates\/(\d+)\/copy$/, copyEstimate],
    ['POST', /^\/api\/estimates\/(\d+)\/discard$/, discardEstimate],
    ['POST', /^\/api\/estimates\/(\d+)\/nas$/, linkEstimateNas],
    ['GET', /^\/api\/estimates\/(\d+)\/csv$/, estimateCsv],
    ['GET', /^\/api\/export$/, exportAll],
    ['POST', /^\/api\/reset$/, reset],
  ];

  // Returns { status, json } or { status, file: { name, type, content } }.
  // A failed change rolls the state back, so a request either happens completely or not at all.
  function handle(method, path, query = {}, body = null) {
    const snapshot = method === 'GET' ? null : structuredClone(state);
    const rollback = () => {
      if (!snapshot) return;
      for (const k of Object.keys(state)) delete state[k];
      Object.assign(state, snapshot);
    };
    try {
      for (const [m, re, fn] of routes) {
        if (m !== method) continue;
        const match = path.match(re);
        if (!match) continue;
        workLog = [];
        const result = fn({ params: match.slice(1), query, body: body || {} });
        if (workLog.length) { auditWork(); workLog = []; commit(); }
        if (result && result.__file) return { status: 200, file: result.__file };
        return { status: 200, json: result };
      }
      return { status: 404, json: { error: 'No such endpoint.' } };
    } catch (e) {
      rollback();
      if (e instanceof R.DomainError) return { status: 400, json: { error: e.message } };
      if (e instanceof HttpError) return { status: e.status, json: { error: e.message } };
      return { status: 500, json: { error: `Unexpected error: ${e.message}` } };
    }
  }

  // The antibody price sheets that ship with the pilot (src/SeedData/antibody-stock.json), for data that has none yet.
  if (state.antibodyStock == null && Array.isArray(ihcCatalog?.stockFiles) && ihcCatalog.stockFiles.length) {
    for (const f of ihcCatalog.stockFiles) importStockFile(f.name, f.rows, 'CATALOG', `${clock.today()}T00:00:00`);
    state.audit.push({ id: nextId(), at: `${clock.today()}T00:00:00`, by: 'CATALOG', action: 'ANTIBODY_STOCK_IMPORTED', entity: 'library', entityId: 0,
      detail: `Antibody price sheets loaded with the catalog: ${ihcCatalog.stockFiles.map((f) => f.name).join(', ')}` });
    commit();
  }

  // The outside data that ships with the pilot (src/SeedData/outside-sources.json, built by tools/outside-import from
  // the HPA download and the Antibody Registry export): the genes and registry rows this catalog matches, so the
  // Molecular tab has them without anyone importing a file of hundreds of megabytes first. Staff can still import a
  // newer HPA release or a fresh registry export over the top, and clearing the data does not bring this back.
  const shipped = ihcCatalog?.outsideData;
  if (shipped && state.outside && !state.outside.shippedLoaded && !state.outside.hpa.summary && !state.outside.registry.import) {
    const at = `${clock.today()}T00:00:00`;
    const mark = (m) => { if (m) { m.importedAt = at; m.by = 'CATALOG'; } };
    // This runs outside handle(), so nothing would roll it back: a reference file the importers refuse (a newer HPA
    // release with a gene symbol they do not accept, say) must leave the pilot working without outside data rather
    // than stopping it from starting. The flag is set only once all of it is in, so a half-load is not kept.
    try {
      if (Array.isArray(shipped.genes) && shipped.genes.length) {
        importHpa({ body: { kind: 'summary', genes: shipped.genes, file: shipped.hpaFile || 'proteinatlas.tsv', version: shipped.hpaVersion || '', rows: shipped.hpaRows || 0 } }, { shipped: true, by: 'CATALOG' });
        mark(state.outside.hpa.summary);
      }
      if (Array.isArray(shipped.tissue) && shipped.tissue.length) {
        importHpa({ body: { kind: 'tissue', tissue: shipped.tissue, file: shipped.tissueFile || 'normal_tissue.tsv', version: shipped.hpaVersion || '', rows: shipped.tissueRows || 0 } }, { shipped: true, by: 'CATALOG' });
        mark(state.outside.hpa.tissue);
      }
      if (Array.isArray(shipped.registry) && shipped.registry.length) {
        importRegistry({ body: { kept: shipped.registry, file: shipped.registryFile || 'Antibody Registry export', rows: shipped.registryRows || 0 } }, { shipped: true, by: 'CATALOG' });
        mark(state.outside.registry.import);
      }
      state.outside.shippedLoaded = true;
      commit();
    } catch (e) {
      state.outside = newOutside();
      console.warn(`The outside-source data that ships with the catalog could not be loaded, so the Molecular tab has none until someone imports a file: ${e.message}`);
    }
  }
  // Data that took the shipped HPA gene summary before the normal tissue file shipped with it (December 2026) takes the
  // tissue file now, unless staff have imported or cleared HPA data since (the summary is then not the shipped one).
  if (shipped && Array.isArray(shipped.tissue) && shipped.tissue.length && state.outside?.shippedLoaded && state.outside.hpa.summary?.shipped && !state.outside.hpa.tissue) {
    const before = structuredClone(state.outside.hpa);   // all of it: a refused import may have set some of it
    try {
      importHpa({ body: { kind: 'tissue', tissue: shipped.tissue, file: shipped.tissueFile || 'normal_tissue.tsv', version: shipped.hpaVersion || '', rows: shipped.tissueRows || 0 } }, { shipped: true, by: 'CATALOG' });
      if (state.outside.hpa.tissue) { state.outside.hpa.tissue.importedAt = `${clock.today()}T00:00:00`; state.outside.hpa.tissue.by = 'CATALOG'; }
      commit();
    } catch (e) {
      state.outside.hpa = before;
      console.warn(`The HPA normal tissue data that ships with the catalog could not be loaded: ${e.message}`);
    }
  }

  return { handle, state, findingText };
}
