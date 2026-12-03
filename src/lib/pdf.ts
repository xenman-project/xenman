// A small PDF writer for XenMan's reports: A4 pages, the PDF standard fonts
// Helvetica and Helvetica-Bold (no font is embedded), WinAnsi text, wrapped
// paragraphs, key/value lists, tables with a header row, filled boxes, page
// breaks and "Page n of m". No dependency: a report is text and lines.
//
// Content streams are left uncompressed -- a report is a few kilobytes, and
// the tests can read it as it is.

const W = 595.28;
const H = 841.89;
const MARGIN = 50;
const BOTTOM = 60;

/** Glyph widths per 1000 units (Adobe's AFM files) for ASCII 32-126. */
const HELVETICA = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556,
  556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778,
  722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222,
  500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];
const HELVETICA_BOLD = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556,
  556, 333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778,
  722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278,
  556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
];

/** Characters outside Latin-1 that WinAnsi has, and stand-ins for those it has not. */
const WIN_ANSI: Record<string, number | string> = {
  "–": 0x96, "—": 0x97, "‘": 0x91, "’": 0x92, "“": 0x93, "”": 0x94, "•": 0x95, "…": 0x85, "€": 0x80,
  "→": "->", "✓": "OK", "✗": "X", "·": 0xb7,
};

function encode(text: string): number[] {
  const out: number[] = [];
  for (const ch of text) {
    const mapped = WIN_ANSI[ch];
    if (typeof mapped === "number") out.push(mapped);
    else if (typeof mapped === "string") for (const c of mapped) out.push(c.charCodeAt(0));
    else {
      const code = ch.codePointAt(0)!;
      out.push(code >= 32 && code <= 255 && code !== 127 ? code : 63);
    }
  }
  return out;
}

function width(text: string, size: number, bold = false): number {
  const table = bold ? HELVETICA_BOLD : HELVETICA;
  let w = 0;
  for (const b of encode(text)) w += b >= 32 && b <= 126 ? table[b - 32] : 556;
  return (w * size) / 1000;
}

/** A PDF string literal of WinAnsi bytes. */
function str(text: string): string {
  let s = "(";
  for (const b of encode(text)) {
    if (b === 0x28 || b === 0x29 || b === 0x5c) s += "\\" + String.fromCharCode(b);
    else if (b < 32 || b > 126) s += "\\" + b.toString(8).padStart(3, "0");
    else s += String.fromCharCode(b);
  }
  return s + ")";
}

export type Rgb = [number, number, number];
const rgb = (c: Rgb) => c.map((v) => (v / 255).toFixed(3)).join(" ");

/** Breaks text into lines no wider than `max` points. */
export function wrap(text: string, size: number, max: number, bold = false): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    let line = "";
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word;
      if (width(next, size, bold) <= max || !line) line = next;
      else {
        lines.push(line);
        line = word;
      }
    }
    lines.push(line);
  }
  return lines;
}

export interface TableColumn {
  header: string;
  /** Share of the table's width. */
  width: number;
  align?: "left" | "right";
}

export class PdfReport {
  private pages: string[][] = [[]];
  private y = H - MARGIN;
  private readonly title: string;
  private readonly footer: string;

  constructor(opts: { title: string; footer: string }) {
    this.title = opts.title;
    this.footer = opts.footer;
  }

  get contentWidth(): number {
    return W - 2 * MARGIN;
  }

  private get ops(): string[] {
    return this.pages[this.pages.length - 1];
  }

  private newPage(): void {
    this.pages.push([]);
    this.y = H - MARGIN;
  }

  /** Room for `h` points, or a new page. */
  ensure(h: number): void {
    if (this.y - h < BOTTOM) this.newPage();
  }

  space(h: number): void {
    this.y -= h;
  }

  private textAt(x: number, y: number, text: string, size: number, bold: boolean, color: Rgb): void {
    this.ops.push(`BT /${bold ? "F2" : "F1"} ${size} Tf ${rgb(color)} rg ${x.toFixed(2)} ${y.toFixed(2)} Td ${str(text)} Tj ET`);
  }

  rect(x: number, y: number, w: number, h: number, fill: Rgb, stroke?: Rgb): void {
    this.ops.push(`${rgb(fill)} rg ${stroke ? `${rgb(stroke)} RG 0.6 w ` : ""}${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re ${stroke ? "B" : "f"}`);
  }

  line(x1: number, y1: number, x2: number, y2: number, color: Rgb, w = 0.5): void {
    this.ops.push(`${rgb(color)} RG ${w} w ${x1.toFixed(2)} ${y1.toFixed(2)} m ${x2.toFixed(2)} ${y2.toFixed(2)} l S`);
  }

  /** A wrapped paragraph at the left margin (indented by `indent`). */
  paragraph(text: string, opts: { size?: number; bold?: boolean; color?: Rgb; indent?: number; gap?: number } = {}): void {
    const size = opts.size ?? 10;
    const indent = opts.indent ?? 0;
    const lead = size * 1.35;
    for (const l of wrap(text, size, this.contentWidth - indent, opts.bold)) {
      this.ensure(lead);
      this.y -= lead;
      this.textAt(MARGIN + indent, this.y + size * 0.3, l, size, !!opts.bold, opts.color ?? [24, 24, 27]);
    }
    this.y -= opts.gap ?? 4;
  }

  heading(text: string): void {
    this.ensure(40);
    this.y -= 14;
    this.paragraph(text, { size: 13, bold: true, gap: 2 });
    this.line(MARGIN, this.y, W - MARGIN, this.y, [212, 212, 216]);
    this.y -= 8;
  }

  /** A bullet item: a dot and a wrapped text. */
  bullet(text: string, color: Rgb = [24, 24, 27]): void {
    const size = 10;
    const lines = wrap(text, size, this.contentWidth - 14);
    this.ensure(size * 1.35);
    this.textAt(MARGIN + 2, this.y - size * 1.35 + size * 0.3, "•", size, false, [113, 113, 122]);
    for (const l of lines) {
      this.ensure(size * 1.35);
      this.y -= size * 1.35;
      this.textAt(MARGIN + 14, this.y + size * 0.3, l, size, false, color);
    }
    this.y -= 3;
  }

  /** Label and value pairs in two columns. */
  keyValues(rows: [string, string][], labelWidth = 120): void {
    const size = 10;
    for (const [k, v] of rows) {
      const lines = wrap(v, size, this.contentWidth - labelWidth);
      this.ensure(lines.length * size * 1.4 + 2);
      lines.forEach((l, i) => {
        this.y -= size * 1.4;
        if (i === 0) this.textAt(MARGIN, this.y + size * 0.3, k, size, false, [113, 113, 122]);
        this.textAt(MARGIN + labelWidth, this.y + size * 0.3, l, size, false, [24, 24, 27]);
      });
      this.y -= 2;
    }
  }

  /** A colored box across the page with a bold title and a line under it. */
  banner(title: string, subtitle: string, fill: Rgb, ink: Rgb): void {
    const h = 54;
    this.ensure(h + 6);
    this.y -= h;
    this.rect(MARGIN, this.y, this.contentWidth, h, fill);
    this.textAt(MARGIN + 14, this.y + h - 22, title, 15, true, ink);
    this.textAt(MARGIN + 14, this.y + 13, subtitle, 10, false, [63, 63, 70]);
    this.y -= 10;
  }

  /** A table with a header row; rows may wrap, the header repeats on a new page. */
  table(columns: TableColumn[], rows: { cells: string[]; color?: Rgb; bold?: boolean }[]): void {
    const size = 9;
    const pad = 5;
    const total = columns.reduce((s, c) => s + c.width, 0);
    const widths = columns.map((c) => (c.width / total) * this.contentWidth);
    const header = () => {
      const h = size * 1.4 + 2 * pad;
      this.ensure(h + size * 1.4 + 2 * pad);
      this.y -= h;
      this.rect(MARGIN, this.y, this.contentWidth, h, [244, 244, 245]);
      let x = MARGIN;
      columns.forEach((c, i) => {
        const tx = c.align === "right" ? x + widths[i] - pad - width(c.header, size, true) : x + pad;
        this.textAt(tx, this.y + pad + 2, c.header, size, true, [63, 63, 70]);
        x += widths[i];
      });
    };
    header();
    for (const row of rows) {
      const cellLines = row.cells.map((c, i) => wrap(c, size, widths[i] - 2 * pad, row.bold));
      const h = Math.max(...cellLines.map((l) => l.length)) * size * 1.35 + 2 * pad - 2;
      if (this.y - h < BOTTOM) {
        this.newPage();
        header();
      }
      this.y -= h;
      let x = MARGIN;
      cellLines.forEach((lines, i) => {
        lines.forEach((l, j) => {
          const ty = this.y + h - pad - (j + 1) * size * 1.35 + size * 0.35;
          const tx = columns[i].align === "right" ? x + widths[i] - pad - width(l, size, row.bold) : x + pad;
          // The row's color, if any, is for its last cell: the result.
          this.textAt(tx, ty, l, size, !!row.bold, i === cellLines.length - 1 && row.color ? row.color : [24, 24, 27]);
        });
        x += widths[i];
      });
      this.line(MARGIN, this.y, W - MARGIN, this.y, [228, 228, 231]);
    }
    this.y -= 6;
  }

  /** The finished file. */
  render(): Buffer {
    const total = this.pages.length;
    const objects: string[] = [];
    const add = (body: string) => objects.push(body) - 1 + 1; // 1-based object numbers
    const catalog = add(""); // filled below
    const pagesObj = add("");
    const f1 = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
    const f2 = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
    const kids: number[] = [];
    this.pages.forEach((ops, i) => {
      // Header line and footer on every page.
      const deco = [
        `BT /F2 9 Tf 0.443 0.443 0.478 rg ${MARGIN} ${(H - 30).toFixed(2)} Td ${str(this.title)} Tj ET`,
        `0.894 0.894 0.906 RG 0.5 w ${MARGIN} ${(H - 36).toFixed(2)} m ${(W - MARGIN).toFixed(2)} ${(H - 36).toFixed(2)} l S`,
        `BT /F1 8 Tf 0.443 0.443 0.478 rg ${MARGIN} 30 Td ${str(this.footer)} Tj ET`,
        `BT /F1 8 Tf 0.443 0.443 0.478 rg ${(W - MARGIN - width(`Page ${i + 1} of ${total}`, 8)).toFixed(2)} 30 Td ${str(`Page ${i + 1} of ${total}`)} Tj ET`,
      ];
      const content = [...deco, ...ops].join("\n");
      const stream = add(`<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`);
      kids.push(add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >> >> /Contents ${stream} 0 R >>`));
    });
    objects[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`;
    objects[pagesObj - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`;
    const info = add(`<< /Title ${str(this.title)} /Producer (XenMan) >>`);

    let out = "%PDF-1.4\n%\xe2\xe3\xcf\xd3\n";
    const offsets: number[] = [];
    objects.forEach((body, i) => {
      offsets.push(Buffer.byteLength(out, "latin1"));
      out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    });
    const xref = Buffer.byteLength(out, "latin1");
    out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (const o of offsets) out += `${String(o).padStart(10, "0")} 00000 n \n`;
    out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R /Info ${info} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Buffer.from(out, "latin1");
  }
}
