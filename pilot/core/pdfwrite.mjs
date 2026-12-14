// A small PDF writer with no libraries, for printable documents the LIMS hands to investigators (the necropsy
// protocol). It lays out text in Helvetica and Helvetica-Bold (two of the fonts every PDF reader has, so nothing is
// embedded), with word wrap, headings, label-value grids, tables that carry their header row onto the next page,
// check boxes and a footer with "Page n of N".
//
// The file is plain 7-bit ASCII: text is written in the WinAnsi encoding with octal escapes for accented letters and
// symbols, and the page contents are not compressed. So the same string can go to the browser's downloads, through the
// pilot server, or into a test, without any binary handling. Used by the core (and so by the standalone pilot).

const PAGE = { width: 612, height: 792 };   // US Letter, in points
const WIDTHS = {
  // Advance widths (1/1000 em) of WinAnsi codes 32 to 255, from the Adobe metrics of the standard fonts.
  F1: [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584, 761, 556, 0, 222, 556, 333, 1000, 556, 556, 333, 1000, 667, 333, 1000, 0, 611, 0, 0, 222, 222, 333, 333, 350, 556, 1000, 333, 1000, 500, 333, 944, 0, 500, 667, 278, 333, 556, 556, 556, 556, 260, 556, 333, 737, 370, 556, 584, 333, 737, 333, 400, 584, 333, 333, 333, 556, 537, 278, 333, 333, 365, 556, 834, 834, 834, 611, 667, 667, 667, 667, 667, 667, 1000, 722, 667, 667, 667, 667, 278, 278, 278, 278, 722, 722, 778, 778, 778, 778, 778, 584, 778, 722, 722, 722, 722, 667, 667, 611, 556, 556, 556, 556, 556, 556, 889, 500, 556, 556, 556, 556, 278, 278, 278, 278, 556, 556, 556, 556, 556, 556, 556, 584, 611, 556, 556, 556, 556, 500, 556, 500],
  F2: [278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584, 761, 556, 0, 278, 556, 500, 1000, 556, 556, 333, 1000, 667, 333, 1000, 0, 611, 0, 0, 278, 278, 500, 500, 350, 556, 1000, 333, 1000, 556, 333, 944, 0, 500, 667, 278, 333, 556, 556, 556, 556, 280, 556, 333, 737, 370, 556, 584, 333, 737, 333, 400, 584, 333, 333, 333, 611, 556, 278, 333, 333, 365, 556, 834, 834, 834, 611, 722, 722, 722, 722, 722, 722, 1000, 722, 667, 667, 667, 667, 278, 278, 278, 278, 722, 722, 778, 778, 778, 778, 778, 584, 778, 722, 722, 722, 722, 667, 667, 611, 556, 556, 556, 556, 556, 556, 889, 556, 556, 556, 556, 556, 278, 278, 278, 278, 611, 611, 611, 611, 611, 611, 611, 584, 611, 611, 611, 611, 611, 556, 611, 556],
};

// WinAnsi (Windows-1252) bytes 128 to 159 that are not the same as Unicode.
const CP1252 = { 0x20AC: 128, 0x201A: 130, 0x0192: 131, 0x201E: 132, 0x2026: 133, 0x2020: 134, 0x2021: 135, 0x02C6: 136, 0x2030: 137, 0x0160: 138, 0x2039: 139,
  0x0152: 140, 0x017D: 142, 0x2018: 145, 0x2019: 146, 0x201C: 147, 0x201D: 148, 0x2022: 149, 0x2013: 150, 0x2014: 151, 0x02DC: 152, 0x2122: 153, 0x0161: 154,
  0x203A: 155, 0x0153: 156, 0x017E: 158, 0x0178: 159 };
// Characters the standard fonts lack, written the way a person would type them.
const STAND_IN = { '\u2265': '>=', '\u2264': '<=', '\u2260': '!=', '\u2192': '->', '\u2190': '<-', '\u2713': 'x', '\u2714': 'x', '\u2717': 'x', '\u03B1': 'alpha',
  '\u03B2': 'beta', '\u03B3': 'gamma', '\u03B4': 'delta', '\u03BA': 'kappa', '\u03BB': 'lambda', '\u0394': 'delta', '\u2002': ' ', '\u2009': ' ', '\u202F': ' ',
  '\u2212': '-', '\u2010': '-', '\u2011': '-', '\t': ' ' };

// A JavaScript string as WinAnsi codes (numbers 0 to 255).
export function winAnsi(text) {
  const out = [];
  for (const ch of String(text ?? '').normalize('NFC')) {
    const c = ch.codePointAt(0);
    if (c >= 32 && c < 127) out.push(c);
    else if (c >= 160 && c <= 255) out.push(c);
    else if (CP1252[c]) out.push(CP1252[c]);
    else if (STAND_IN[ch] != null) for (const s of STAND_IN[ch]) out.push(s.charCodeAt(0));
    else if (c === 10 || c === 13) out.push(32);
    else if (c >= 32) {
      const plain = ch.normalize('NFD').replace(/[\u0300-\u036f]/g, '');   // an accented letter outside Latin-1 loses its accent
      const p = plain.codePointAt(0);
      out.push(plain.length === 1 && p >= 32 && p < 127 ? p : 63);   // otherwise "?"
    }
  }
  return out;
}

const pdfString = (codes) => `(${codes.map((c) => (c === 40 || c === 41 || c === 92 ? `\\${String.fromCharCode(c)}` : c >= 32 && c < 127 ? String.fromCharCode(c) : `\\${c.toString(8).padStart(3, '0')}`)).join('')})`;
const num = (n) => (Math.round(n * 100) / 100).toString();

export function textWidth(text, size, bold = false) {
  const w = WIDTHS[bold ? 'F2' : 'F1'];
  return (winAnsi(text).reduce((s, c) => s + (c >= 32 ? w[c - 32] : 0), 0) * size) / 1000;
}

// Breaks text into lines no wider than width. Line ends in the text start new lines; a word longer than a line is cut.
export function wrapText(text, width, size, bold = false) {
  const lines = [];
  for (const para of String(text ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    let line = '';
    for (const word of para.split(/[ \t]+/)) {
      if (!word) continue;
      const tryLine = line ? `${line} ${word}` : word;
      if (textWidth(tryLine, size, bold) <= width) { line = tryLine; continue; }
      if (line) lines.push(line);
      let rest = word;
      while (textWidth(rest, size, bold) > width && rest.length > 1) {
        // The longest start of the word that fits (at least one character), found by halving.
        let lo = 1; let hi = rest.length - 1;
        while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); if (textWidth(rest.slice(0, mid), size, bold) <= width) lo = mid; else hi = mid - 1; }
        lines.push(rest.slice(0, lo));
        rest = rest.slice(lo);
      }
      line = rest;
    }
    lines.push(line);
  }
  return lines;
}

// A document laid out top to bottom. y counts down from the top of the page; everything flows onto new pages.
export class PdfDoc {
  constructor({ title = '', author = '', subject = '', createdAt = '', margins = {}, header = null, footer = null } = {}) {
    this.info = { title, author, subject, createdAt };
    this.m = { top: 54, bottom: 54, left: 50, right: 50, ...margins };
    this.header = header; this.footer = footer;
    this.pages = [];
    this.width = PAGE.width - this.m.left - this.m.right;
    this.newPage();
  }

  get left() { return this.m.left; }
  get bottomY() { return PAGE.height - this.m.bottom; }

  newPage() {
    this.page = []; this.pages.push(this.page);
    this.y = this.m.top;
    if (this.header) this.header(this, this.pages.length);
    this.contentTop = this.y;   // where the page's own content starts, below the header
  }

  // Room for h points, or a new page (unless this page is still empty: something taller than a page starts here).
  ensure(h) { if (this.y + h > this.bottomY && this.y > this.contentTop + 1) this.newPage(); }
  space(h) { this.y += h; }

  // Low-level drawing. x and y are from the top-left; y is the text baseline.
  drawText(str, x, y, { size = 10, bold = false, gray = 0 } = {}) {
    if (!String(str ?? '').length) return;
    this.page.push(`BT ${gray ? `${num(gray)} g ` : ''}/${bold ? 'F2' : 'F1'} ${num(size)} Tf 1 0 0 1 ${num(x)} ${num(PAGE.height - y)} Tm ${pdfString(winAnsi(str))} Tj ET${gray ? ' 0 g' : ''}`);
  }
  line(x1, y1, x2, y2, { width = 0.5, gray = 0 } = {}) {
    this.page.push(`${gray ? `${num(gray)} G ` : ''}${num(width)} w ${num(x1)} ${num(PAGE.height - y1)} m ${num(x2)} ${num(PAGE.height - y2)} l S${gray ? ' 0 G' : ''}`);
  }
  rect(x, y, w, h, { fill = null, stroke = true, width = 0.5 } = {}) {
    const box = `${num(x)} ${num(PAGE.height - y - h)} ${num(w)} ${num(h)} re`;
    if (fill != null) this.page.push(`${num(fill)} g ${box} f 0 g`);
    if (stroke) this.page.push(`${num(width)} w ${box} S`);
  }
  // A check box whose top-left corner is at x, y; ticked draws a cross.
  box(x, y, size, ticked) {
    this.rect(x, y, size, size, { width: 0.7 });
    if (ticked) { const p = size * 0.2; this.line(x + p, y + p, x + size - p, y + size - p, { width: 1.1 }); this.line(x + p, y + size - p, x + size - p, y + p, { width: 1.1 }); }
  }

  // Flowing text: wrapped to the width, onto new pages as needed.
  text(str, { size = 10, bold = false, gray = 0, indent = 0, after = 4, leading = 1.25 } = {}) {
    const lh = size * leading;
    for (const ln of wrapText(str, this.width - indent, size, bold)) {
      this.ensure(lh);
      this.y += lh;
      this.drawText(ln, this.left + indent, this.y - lh * 0.22, { size, bold, gray });
    }
    this.y += after;
  }

  heading(str, { size = 12, before = 10, after = 4, rule = true } = {}) {
    this.ensure(before + size * 1.3 + 30);   // keep a heading with what follows it
    this.y += before;
    this.text(str, { size, bold: true, after: rule ? 2 : after });
    if (rule) { this.line(this.left, this.y, this.left + this.width, this.y, { width: 0.6, gray: 0.55 }); this.y += after + 2; }
  }

  // Label and value pairs, laid out in columns: [[label, value], ...].
  fields(pairs, { columns = 2, size = 9.5, labelWidth = 92 } = {}) {
    const colW = this.width / columns;
    const lh = size * 1.3;
    for (let i = 0; i < pairs.length; i += columns) {
      const row = pairs.slice(i, i + columns);
      const wrapped = row.map(([, v]) => wrapText(v == null || v === '' ? '-' : String(v), colW - labelWidth - 8, size));
      const h = Math.max(...wrapped.map((w) => w.length)) * lh + 3;
      this.ensure(h);
      row.forEach(([label], j) => {
        const x = this.left + j * colW;
        this.drawText(label, x, this.y + lh * 0.78, { size: size - 0.5, bold: true, gray: 0.35 });
        wrapped[j].forEach((ln, k) => this.drawText(ln, x + labelWidth, this.y + lh * (k + 0.78), { size }));
      });
      this.y += h;
    }
    this.y += 2;
  }

  // A check box with a label (and an optional note in gray after it).
  check(label, ticked, { size = 10, indent = 0, note = '' } = {}) {
    const lh = size * 1.45;
    const bs = size * 0.85;
    const x = this.left + indent;
    const avail = this.width - indent - bs - 6;
    const lines = wrapText(label + (note ? `  ${note}` : ''), avail, size);
    this.ensure(lines.length * lh);
    this.box(x, this.y + (lh - bs) / 2, bs, ticked);
    lines.forEach((ln, k) => {
      const y = this.y + lh * (k + 0.72);
      if (k === 0 && note && ln.startsWith(label)) {
        this.drawText(label, x + bs + 6, y, { size, bold: ticked });
        this.drawText(ln.slice(label.length), x + bs + 6 + textWidth(label, size, ticked), y, { size: size - 1, gray: 0.35 });
      } else this.drawText(ln, x + bs + 6, y, { size, bold: k === 0 && ticked && !note });
    });
    this.y += lines.length * lh;
  }

  // A table. columns: [{ title, width (a share of the line), align: 'left'|'center' }]. A cell is text, or
  // { check: true|false } for a box, or { text, bold, gray }. The header row repeats on each new page.
  table(columns, rows, { size = 9, pad = 3, zebra = true, headerFill = 0.88 } = {}) {
    const total = columns.reduce((s, c) => s + (c.width || 1), 0);
    const ws = columns.map((c) => ((c.width || 1) / total) * this.width);
    const xs = ws.map((_, i) => this.left + ws.slice(0, i).reduce((s, w) => s + w, 0));
    const lh = size * 1.25;
    // A cell is a string or an object; a string's own properties (String.prototype.bold!) are never read.
    const opt = (cell) => (cell && typeof cell === 'object' ? cell : {});
    const cellLines = (cell, i, bold) => (cell && typeof cell === 'object' && 'check' in cell ? [''] : wrapText(cell && typeof cell === 'object' ? cell.text : cell ?? '', ws[i] - pad * 2, size, bold || !!opt(cell).bold));
    const drawRow = (cells, { header = false, fill = null, lines = null, boxes = true } = {}) => {
      lines ||= cells.map((c, i) => cellLines(c, i, header));
      // A row taller than the room left on the page goes on in pieces, the header row repeated above each.
      const fit = Math.floor((this.bottomY - this.y - pad * 2) / lh);
      const most = Math.max(1, ...lines.map((l) => l.length));
      if (!header && most > fit && fit >= 1 && most > 1) {
        drawRow(cells, { fill, lines: lines.map((l) => l.slice(0, fit)), boxes });
        this.newPage(); drawRow(head, { header: true, fill: headerFill });
        return drawRow(cells, { fill, lines: lines.map((l) => l.slice(fit)), boxes: false });
      }
      const h = most * lh + pad * 2;
      if (fill != null) this.rect(this.left, this.y, this.width, h, { fill, stroke: false });
      cells.forEach((c, i) => {
        if (c && typeof c === 'object' && 'check' in c) {
          if (!boxes) return;
          const bs = size * 0.95;
          const bx = columns[i].align === 'left' ? xs[i] + pad : xs[i] + (ws[i] - bs) / 2;
          this.box(bx, this.y + pad + (lh - bs) / 2, bs, !!c.check);
          return;
        }
        lines[i].forEach((ln, k) => {
          const w = textWidth(ln, size, header || !!opt(c).bold);
          const x = columns[i].align === 'center' ? xs[i] + (ws[i] - w) / 2 : columns[i].align === 'right' ? xs[i] + ws[i] - pad - w : xs[i] + pad;
          this.drawText(ln, x, this.y + pad + lh * (k + 0.75), { size, bold: header || !!opt(c).bold, gray: opt(c).gray || 0 });
        });
      });
      this.line(this.left, this.y + h, this.left + this.width, this.y + h, { width: header ? 0.8 : 0.3, gray: header ? 0 : 0.6 });
      this.y += h;
      return h;
    };
    const head = columns.map((c) => c.title);
    const headH = Math.max(...head.map((t, i) => wrapText(t, ws[i] - pad * 2, size, true).length)) * lh + pad * 2;
    const rowH = (cells) => Math.max(1, ...cells.map((c, i) => cellLines(c, i, false).length)) * lh + pad * 2;
    this.ensure(headH + (rows.length ? rowH(rows[0]) : 0));
    drawRow(head, { header: true, fill: headerFill });
    rows.forEach((cells, r) => {
      // A row that fits on a fresh page moves there whole; a taller one starts here and goes on (drawRow splits it).
      const h = rowH(cells);
      if (this.y + h > this.bottomY && h <= this.bottomY - this.contentTop - headH) { this.newPage(); drawRow(head, { header: true, fill: headerFill }); }
      drawRow(cells, { fill: zebra && r % 2 ? 0.965 : null });
    });
    this.y += 6;
  }

  // The finished file, as a string of ASCII characters.
  toString() {
    const n = this.pages.length;
    if (this.footer && this.footedPages !== n) {   // footers once (the page count is known only now)
      this.pages.forEach((p, i) => { this.page = p; this.footer(this, i + 1, n); });
      this.footedPages = n;
    }
    const objs = [];
    const add = (body) => { objs.push(body); return objs.length; };
    const catalog = add('');   // filled in below
    const pagesObj = add('');
    const f1 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
    const f2 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
    const kids = [];
    for (const p of this.pages) {
      const content = p.join('\n');
      const c = add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
      kids.push(add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${PAGE.width} ${PAGE.height}] /Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >> >> /Contents ${c} 0 R >>`));
    }
    objs[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`;
    objs[pagesObj - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`;
    const d = String(this.info.createdAt || '').replace(/[^0-9]/g, '').slice(0, 14);
    const info = add(`<< /Title ${pdfString(winAnsi(this.info.title))} /Author ${pdfString(winAnsi(this.info.author))} /Subject ${pdfString(winAnsi(this.info.subject))} /Producer (MHL LIMS pilot)${d.length >= 8 ? ` /CreationDate (D:${d.padEnd(14, '0')})` : ''} >>`);
    let out = '%PDF-1.4\n';
    const offsets = [];
    objs.forEach((body, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${body}\nendobj\n`; });
    const xref = out.length;
    out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
    out += `trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R /Info ${info} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return out;
  }
}

// A file name safe for a download header and every operating system.
export const pdfFileName = (name) => `${String(name || 'document').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9 ._-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100) || 'document'}.pdf`;
