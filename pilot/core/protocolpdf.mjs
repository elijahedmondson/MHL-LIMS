// The necropsy protocol as a PDF, to send to the investigator before the request is submitted. Laid out like Zaphod's
// Study Report: the study (when there is one) with its groups, what is collected at necropsy (bloodwork with its tubes,
// tail snip, cytology, biohazard disposal), the general instructions, the organ steps, the trim protocol's blocks, and
// a box for the investigator to approve it or ask for changes. Pure: takes plain data, returns the PDF as a string.
import { PdfDoc, pdfFileName, textWidth as textW } from './pdfwrite.mjs';
import { collectionsOf, COLLECTIONS } from './protocols.mjs';

export const LAB = 'Molecular Histopathology Laboratory (MHL)';
export const LAB2 = 'Laboratory Animal Sciences Program, NCI at Frederick';
const PERFUSION = { whole: 'Whole animal', lung: 'Lung', liver: 'Liver' };
const SEX = { M: 'Male', F: 'Female', N: 'Both' };
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const longDate = (iso) => (/^\d{4}-\d{2}-\d{2}/.test(iso || '') ? `${Number(iso.slice(8, 10))} ${MONTHS[Number(iso.slice(5, 7)) - 1]} ${iso.slice(0, 4)}` : '');
const yesNo = (v) => ({ check: !!v });
// Text cut to a width, ending in an ellipsis when it was too long.
function fitText(t, width, size, bold = false) {
  if (textW(t, size, bold) <= width) return t;
  let s = t;
  while (s.length > 1 && textW(`${s}…`, size, bold) > width) s = s.slice(0, -1);
  return `${s.trimEnd()}…`;
}

// nec: the necropsy protocol; trim: the trim protocol or null; study: { zap, title, piName, inst, acuc, groups } or null;
// requests: request numbers; madeAt: ISO date-time; madeBy: initials.
export function necropsyProtocolPdf({ nec, trim = null, study = null, requests = [], madeAt = '', madeBy = '' }) {
  const status = nec.obsolete ? 'Obsolete' : nec.approved ? `Approved${nec.dateApproved ? ` ${longDate(nec.dateApproved)}` : ''}` : 'Draft, not yet approved';
  const title = study ? `${study.zap}: ${study.title}` : nec.name;
  const doc = new PdfDoc({
    title: `Necropsy protocol: ${title}`, author: LAB, subject: 'Necropsy protocol for investigator review', createdAt: madeAt,
    margins: { top: 50, bottom: 50, left: 50, right: 50 },
    header: (d, page) => {
      d.drawText(LAB, d.left, d.y + 11, { size: 10.5, bold: true });
      d.drawText(LAB2, d.left, d.y + 23, { size: 8, gray: 0.35 });
      const right = 'Necropsy protocol';
      const w = d.width;
      d.drawText(right, d.left + w - textW(right, 13, true), d.y + 12, { size: 13, bold: true });
      d.drawText(status, d.left + w - textW(status, 8.5), d.y + 24, { size: 8.5, gray: nec.approved && !nec.obsolete ? 0.35 : 0, bold: !nec.approved || nec.obsolete });
      d.line(d.left, d.y + 31, d.left + w, d.y + 31, { width: 0.8 });
      d.y += 40;
      if (page > 1) { d.drawText(fitText(title, d.width, 8.5), d.left, d.y + 2, { size: 8.5, gray: 0.35 }); d.y += 10; }
    },
    footer: (d, page, pages) => {
      const y = 792 - 30;
      d.line(d.left, y - 10, d.left + d.width, y - 10, { width: 0.4, gray: 0.6 });
      const right = `Page ${page} of ${pages}${madeAt ? `  ·  Made ${longDate(madeAt)}${madeBy ? ` by ${madeBy}` : ''}` : ''}`;
      d.drawText(fitText(`${nec.name}${trim ? ` / trim: ${trim.name}` : ''}`, d.width - textW(right, 7.5) - 14, 7.5), d.left, y, { size: 7.5, gray: 0.4 });
      d.drawText(right, d.left + d.width - textW(right, 7.5), y, { size: 7.5, gray: 0.4 });
    },
  });

  doc.text(title, { size: 15, bold: true, after: 6 });
  if (study) {
    doc.fields([
      ['ZAP number', study.zap], ['Investigator', [study.piName, study.inst].filter(Boolean).join(', ')],
      ['ACUC protocol', study.acuc], ['Requests', requests.join(', ')],
      ['Necropsy protocol', nec.name], ['Trim protocol', trim ? trim.name : 'None'],
    ]);
    if (study.groups?.length) {
      doc.heading('Groups', { size: 11 });
      doc.table([{ title: 'Group', width: 0.8 }, { title: 'Name', width: 2 }, { title: 'Sex', width: 0.6, align: 'center' }, { title: 'Treatment', width: 3.2 }],
        study.groups.map((g) => [g.code, g.name || '', g.sex || '', g.treatment || '']));
    }
  } else {
    doc.fields([['Necropsy protocol', `${nec.name} (#${nec.id})`], ['Trim protocol', trim ? trim.name : 'None'], ['Description', nec.description || '']], { columns: 1, labelWidth: 110 });
  }

  // What is done to every animal, beyond the organ list.
  const c = collectionsOf(nec.collections);
  doc.heading('Collected at necropsy', { size: 11 });
  doc.text('A crossed box means it is done for every animal on this protocol. The tube named is the one MHL uses.', { size: 8.5, gray: 0.35, after: 4 });
  doc.check('Weigh the animal', !!nec.weighAnimal);
  doc.check('Perfusion', !!nec.perfusion, { note: nec.perfusion ? PERFUSION[nec.perfusion] || nec.perfusion : '' });
  doc.space(3);
  doc.text('Bloodwork', { size: 10, bold: true, after: 1 });
  for (const x of COLLECTIONS.filter((k) => k.group === 'blood')) {
    const label = x.key === 'otherBlood' ? `Other${c.otherBloodTest ? `: ${c.otherBloodTest}` : ''}` : x.label;
    const tube = c[x.tube];
    doc.check(label, c[x.key], { indent: 12, note: tube ? `Tube: ${tube}` : x.key === 'otherBlood' ? 'Tube: ____________' : '' });
  }
  doc.space(3);
  for (const x of COLLECTIONS.filter((k) => k.group === 'other')) doc.check(x.label, c[x.key]);

  if (nec.instructions) {
    doc.heading('General instructions', { size: 11 });
    doc.text(nec.instructions, { size: 9.5 });
  }

  doc.heading(`Necropsy steps: ${nec.name}`, { size: 11 });
  const steps = (nec.steps || []).slice().sort((a, b) => a.seq - b.seq);
  if (steps.length) {
    doc.table([{ title: '#', width: 0.35, align: 'right' }, { title: 'Organ', width: 1.6 }, { title: 'Fixative', width: 1.05 }, { title: 'Freeze', width: 1.1 },
      { title: 'Weigh', width: 0.6, align: 'center' }, { title: 'Measure', width: 0.8, align: 'center' }, { title: 'Description', width: 2.85 }],
    steps.map((st, i) => [String(i + 1), st.organ, st.fixative || '', st.freeze || '', yesNo(st.weigh), yesNo(st.measure), st.description || '']));
  } else doc.text('No organs listed yet.', { size: 9.5, gray: 0.35 });

  if (trim) {
    doc.heading(`Trim protocol: ${trim.name}`, { size: 11 });
    if (trim.instructions) doc.text(trim.instructions, { size: 9.5 });
    const organs = (trim.organs || []).slice().sort((a, b) => String(a.block).localeCompare(String(b.block), 'en', { numeric: true }));
    if (organs.length) {
      doc.table([{ title: 'Block', width: 0.6 }, { title: 'Organ', width: 1.8 }, { title: 'Sex', width: 0.6, align: 'center' }, { title: 'Description', width: 4 }],
        organs.map((o) => [o.block, o.organ, SEX[o.sex] || 'Both', o.description || '']));
    } else doc.text('No blocks listed yet.', { size: 9.5, gray: 0.35 });
  }

  // For the investigator to send back.
  doc.ensure(220);   // the whole box on one page
  doc.heading('Investigator review', { size: 11 });
  doc.text('Please check this protocol and return it to MHL before submitting the request.', { size: 9.5, after: 4 });
  doc.check('Approved as written', false);
  doc.check('Changes needed (describe below)', false);
  doc.space(6);
  for (let i = 0; i < 3; i++) { doc.space(18); doc.line(doc.left, doc.y, doc.left + doc.width, doc.y, { width: 0.4, gray: 0.5 }); }
  doc.space(24);
  const third = doc.width / 3;
  ['Name', 'Signature', 'Date'].forEach((label, i) => {
    const x = doc.left + i * third;
    doc.line(x, doc.y, x + third - 14, doc.y, { width: 0.5 });
    doc.drawText(label, x, doc.y + 10, { size: 8, gray: 0.35 });
  });
  doc.space(14);

  return { name: pdfFileName(study ? `${study.zap} necropsy protocol` : `Necropsy protocol ${nec.name}`), type: 'application/pdf', content: doc.toString() };
}
