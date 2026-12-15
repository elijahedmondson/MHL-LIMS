// Charges for histology work, made when an MHL number moves on from the work area that did it (pilot version 17,
// December 2026; the lab asked for the trim and embed, microtomy and staining charges to be created as samples move on,
// instead of being typed in by hand). Pure functions, shared by the core and its tests; the C# port follows them.
//
// The rules:
//  - Moving an MHL number forward out of Embed charges the trim/embed section (once the block exists: the lab, December
//    2026, open question 110; leaving Trim charges nothing), out of Microtomy the microtomy section, out of Stain the
//    staining section. Moving it on to a later work area
//    also counts the request's areas it skipped on the way (a slide that reaches Scan has been cut and stained);
//    moving it straight to Complete counts only the area it leaves (the rest of the work was not done).
//  - What one MHL number is charged is its share of the request's estimate lines for that section, so the request's
//    charges add up to its estimate as its MHL numbers move on. With no line at all for the section in the estimate, the
//    request type's usual work per MHL number is charged instead. But when the animal's approved necropsy records which
//    block each organ went into, the per-block codes are charged by the blocks actually made (open question 109): a
//    paraffin block (HP003003), its first unstained section (HP004001) and its H&E (HP005003), one each per block.
//    Extra slides (HP004002) and other codes stay the estimate's share.
//  - A pathology sign-out moves an MHL number straight to Complete from wherever it is, but the slides it read were cut
//    and stained, so that move counts the skipped areas too (`through`). A slide image import that moves an MHL number on
//    to Scan charges only the area it leaves (the core's `areaLeftOnly`): an image can match the wrong MHL number.
//  - Labor, reagents at cost and custom stains (codes that need a description, or are counted in quarter hours or
//    dollars) are never charged this way: they are entered by hand, as before (reagents at cost from the IHC reagent panel).
//  - Each MHL number is charged once per section: a sample sent back for a recut is not charged again. A voided charge is
//    made again only once the sample has come back to the section's areas after it (moved on by mistake, voided, moved
//    back, then moved on for real); otherwise voiding it is taken as deciding not to charge it. The core also skips a code the request already has a whole-request charge for, entered by hand,
//    so a request charged the PHL.exe way (one line for all its MHL numbers) is not charged twice.

// The work areas that make charges, and the price-list section each charges.
export const WORK_SECTIONS = { EMBED: 'TRIM_EMBED', MICRO: 'MICROTOMY', STAIN: 'STAIN' };
// Codes charged one per block made, when the necropsy says how many blocks there are.
export const PER_BLOCK_CODES = ['HP003003', 'HP004001', 'HP005003'];
// The blocks a necropsy made: its organs' different block numbers (an organ not collected, or with no block, makes none).
export const blocksMade = (necropsy) => (necropsy && necropsy.status === 'APPROVED'
  ? new Set((necropsy.organs || []).filter((o) => !o.notCollected && o.block != null && o.block !== '').map((o) => String(o.block).toUpperCase())).size : null);
export const WORK_AREAS = Object.keys(WORK_SECTIONS);
// The section each area's work belongs to, Trim included (its blocks are charged when they leave Embed), for reports.
export const SECTION_OF_AREA = { TRIMM: 'TRIM_EMBED', ...WORK_SECTIONS };
export const areasOfSection = (section) => WORK_AREAS.filter((a) => WORK_SECTIONS[a] === section);

const NOT_PER_SAMPLE = new Set(['quarter hour', 'hour', 'dollar unit']);
// A code charged per block, slide, pellet or sample, which can be shared out over a request's MHL numbers.
export const isPerSampleCode = (item) => !!item && !item.requiresDescription && !NOT_PER_SAMPLE.has(String(item.unit || '').toLowerCase());

// The work areas an MHL number has finished by moving from `from` to `to` (areas in `order`, the lab's order): none for
// a move back or sideways; otherwise the area it leaves and, unless it goes straight to `terminal` (Complete) without
// `through`, the request's areas it skipped on the way.
export function areasFinished(from, to, requestAreas, order, terminal = 'QC-PA', { through = false } = {}) {
  const i = order.indexOf(from); const j = order.indexOf(to);
  if (i < 0 || j <= i) return [];
  const out = [from];
  if (to !== terminal || through) for (const a of order.slice(i + 1, j)) if ((requestAreas || []).includes(a)) out.push(a);
  return out;
}

// The sections those areas charge, each once, in order.
export function sectionsFinished(from, to, requestAreas, order, terminal = 'QC-PA', opts = {}) {
  const out = [];
  for (const a of areasFinished(from, to, requestAreas, order, terminal, opts)) {
    const s = WORK_SECTIONS[a];
    if (s && !out.some((x) => x.section === s)) out.push({ section: s, area: a, skipped: a !== from });
  }
  return out;
}

const round2 = (x) => Math.round(x * 100) / 100;

// One MHL number's share of `total` units over `count` MHL numbers, for the one at `index` (0-based, in MHL-number
// order), shared so the shares add up to the total: whole units for a whole total (25 slides over 10 MHL numbers: the
// first five get 3, the other five 2), hundredths for one with decimals (3.5 over 3: 1.17, 1.17, 1.16).
export function shareOf(total, count, index) {
  if (!(total > 0) || !(count > 0) || index < 0 || index >= count) return 0;
  const step = Number.isInteger(total) ? 1 : 100;
  const whole = Math.round(total * step);
  const base = Math.floor(whole / count);
  return (base + (index < whole - base * count ? 1 : 0)) / step;
}

// The charges one MHL number gets for a section: [{ code, units, total, from: 'estimate' | 'type' }]. A share can be 0
// (3 blocks over 5 MHL numbers leaves the last two none), and nothing is returned when the estimate's lines for the
// section are all labor, reagents or custom stains.
//   estimateLines: the request's estimate ({ section, code, units }); plan: the request type's [section, code, units
//   per MHL number]; count and index: how many MHL numbers the request has, and this one's place among them;
//   items: the price list's items (for each code's unit and whether it needs a description).
//   blocks: how many blocks the animal's approved necropsy made (blocksMade), or null when it has not recorded them.
export function workLines({ section, estimateLines = [], plan = [], count, index, items = [], blocks = null }) {
  const item = (code) => items.find((i) => i.code === code);
  const inSection = estimateLines.filter((l) => String(l.section).toUpperCase() === section);
  const byBlock = (l) => (blocks > 0 && PER_BLOCK_CODES.includes(l.code) ? { ...l, units: blocks, total: null, from: 'blocks' } : l);
  if (inSection.length) {
    const totals = new Map();
    for (const l of inSection) if (isPerSampleCode(item(l.code))) totals.set(l.code, round2((totals.get(l.code) || 0) + Number(l.units || 0)));
    return [...totals].map(([code, total]) => byBlock({ code, units: shareOf(total, count, index), total, from: 'estimate' }));
  }
  return plan.filter(([s, code]) => s === section && isPerSampleCode(item(code)))
    .map(([, code, units]) => byBlock({ code, units: Number(units), total: null, from: 'type' })).filter((l) => l.units > 0);
}

// The note on an automatic charge: what was done, and where its units came from.
export function workNote({ areaName, toName, skipped, line, count }) {
  const what = skipped ? `${areaName} (passed on the way to ${toName})` : `Moved on from ${areaName}`;
  const why = line.from === 'blocks' ? `one per block the necropsy made (${line.units})`
    : line.from === 'estimate'
      ? (count > 1 ? `${line.units} of the estimate's ${line.total} for ${count} MHL numbers` : 'as estimated')
      : 'the request type\'s usual work (the estimate has no line for it)';
  return `${what}; ${why}`;
}
