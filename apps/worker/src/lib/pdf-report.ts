/**
 * Minimal, dependency-free PDF writer for Attendly report exports.
 *
 * The Worker must serve real `.pdf` downloads (individual and all-employee
 * attendance reports) without pulling a rendering library into the bundle:
 * the PDF text-layer format is small enough to emit directly. Output is a
 * plain, unencrypted A4 document with Helvetica base fonts — readable in
 * any conforming viewer, machine-extractable text, and paginated with a
 * repeated header so multi-page exports stay usable when printed.
 */

export interface PdfColumn {
  header: string;
  /** Column width in PDF points (1/72 inch). */
  width: number;
}

export interface PdfTableDocument {
  title: string;
  /** Optional second line (date range, project name, generated-at). */
  subtitle?: string;
  columns: PdfColumn[];
  rows: string[][];
  /** Footer line repeated at the bottom of every page. */
  footer?: string;
}

const PAGE_WIDTH = 595.28; // A4 portrait
const PAGE_HEIGHT = 841.89;
const MARGIN_X = 40;
const MARGIN_TOP = 56;
const MARGIN_BOTTOM = 48;
const BODY_FONT_SIZE = 9;
const HEADER_FONT_SIZE = 8;
const LEADING = 13;

/** Escapes a string for a PDF literal string (…). */
function escapePdfText(text: string): string {
  // Strip characters outside printable ASCII + common Latin-1 so the
  // byte-level encoding stays valid without a font programme.
  const cleaned = text.replace(/[^\x20-\x7E]/g, "?");
  return cleaned.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

/** Rough Helvetica advance width (points) at a given size — good enough to clip. */
function clipToWidth(text: string, width: number, fontSize: number): string {
  const approxCharWidth = fontSize * 0.52;
  const maxChars = Math.max(3, Math.floor(width / approxCharWidth));
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(1, maxChars - 1))}…`;
}

interface PdfObject {
  id: number;
  body: string;
}

/**
 * Builds a complete PDF file as bytes. Layout: title block, optional
 * subtitle, a column header band, then rows — repeating the column header
 * on every page after the first.
 */
export function buildPdfTable(doc: PdfTableDocument): Uint8Array {
  const contentWidth = PAGE_WIDTH - MARGIN_X * 2;
  const usableWidth = doc.columns.reduce((sum, col) => sum + col.width, 0);
  // Normalise columns to the usable width so tables never overflow.
  const scale = usableWidth > 0 ? contentWidth / usableWidth : 1;
  const columns = doc.columns.map((col) => ({ ...col, width: col.width * scale }));

  // Split rows into pages of drawing instructions.
  const pageStreams: string[] = [];
  let current: string[] = [];
  let y = PAGE_HEIGHT - MARGIN_TOP;

  const drawText = (x: number, topY: number, text: string, font: string, size: number) =>
    `BT ${font} ${size} Tf ${x.toFixed(2)} ${(PAGE_HEIGHT - topY).toFixed(2)} Td (${escapePdfText(text)}) Tj ET`;

  const drawRule = (topY: number) =>
    `${MARGIN_X} ${(PAGE_HEIGHT - topY).toFixed(2)} m ${(PAGE_WIDTH - MARGIN_X).toFixed(2)} ${(PAGE_HEIGHT - topY).toFixed(2)} l S`;

  const columnX: number[] = [];
  let xCursor = MARGIN_X;
  for (const col of columns) {
    columnX.push(xCursor);
    xCursor += col.width;
  }

  const pushHeaderBand = (stream: string[], topY: number): number => {
    let cursorY = topY;
    stream.push(drawText(MARGIN_X, cursorY, doc.title, "/F2", 13));
    cursorY += 16;
    if (doc.subtitle) {
      stream.push(drawText(MARGIN_X, cursorY, clipToWidth(doc.subtitle, contentWidth, 9), "/F1", 9));
      cursorY += 14;
    }
    cursorY += 4;
    // Column headers
    stream.push(`0.92 g ${MARGIN_X} ${(PAGE_HEIGHT - cursorY - 4).toFixed(2)} ${contentWidth.toFixed(2)} 14 re f 0 g`);
    columns.forEach((col, i) => {
      stream.push(
        drawText(
          columnX[i]! + 3,
          cursorY + 6,
          clipToWidth(col.header.toUpperCase(), col.width - 6, HEADER_FONT_SIZE),
          "/F2",
          HEADER_FONT_SIZE
        )
      );
    });
    cursorY += 14;
    stream.push(drawRule(cursorY));
    return cursorY + 12;
  };

  y = pushHeaderBand(current, y);

  for (const row of doc.rows) {
    if (y > PAGE_HEIGHT - MARGIN_BOTTOM - LEADING) {
      pageStreams.push(current.join("\n"));
      current = [];
      y = pushHeaderBand(current, MARGIN_TOP);
    }
    columns.forEach((col, i) => {
      const cell = row[i] ?? "";
      current.push(
        drawText(
          columnX[i]! + 3,
          y,
          clipToWidth(cell, col.width - 6, BODY_FONT_SIZE),
          "/F1",
          BODY_FONT_SIZE
        )
      );
    });
    y += LEADING;
  }
  if (doc.rows.length === 0) {
    current.push(drawText(MARGIN_X, y, "No rows for the selected range.", "/F1", BODY_FONT_SIZE));
    y += LEADING;
  }
  if (doc.footer) {
    const footerY = PAGE_HEIGHT - MARGIN_BOTTOM + 16;
    current.push(drawText(MARGIN_X, footerY, clipToWidth(doc.footer, contentWidth, 8), "/F1", 8));
  }
  pageStreams.push(current.join("\n"));

  // Assemble objects: 1 Catalog, 2 Pages, 3 Helvetica, 4 Helvetica-Bold,
  // then per page: page object + content stream.
  const objects: PdfObject[] = [];
  let nextId = 5;
  const pageIds: number[] = [];
  const contentIds: number[] = [];
  for (let i = 0; i < pageStreams.length; i++) {
    pageIds.push(nextId++);
    contentIds.push(nextId++);
  }

  objects.push({ id: 1, body: `<< /Type /Catalog /Pages 2 0 R >>` });
  objects.push({
    id: 2,
    body: `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`,
  });
  objects.push({
    id: 3,
    body: `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>`,
  });
  objects.push({
    id: 4,
    body: `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>`,
  });

  pageStreams.forEach((stream, i) => {
    objects.push({
      id: pageIds[i]!,
      body:
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] ` +
        `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentIds[i]!} 0 R >>`,
    });
    objects.push({
      id: contentIds[i]!,
      body: `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    });
  });

  objects.sort((a, b) => a.id - b.id);

  const out = "%PDF-1.4\n%\xE2\xE3\xCF\xD3\n";
  const offsets: number[] = [];
  // Byte length == string length because every character is <= U+00FF after
  // escaping (escapePdfText strips non-printables).
  let byteLength = 0;
  const encoder = (s: string) => {
    // Convert to bytes: characters are ASCII + the binary comment marker.
    const bytes = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i) & 0xff;
    return bytes;
  };
  const chunks: Uint8Array[] = [];
  const push = (s: string) => {
    const b = encoder(s);
    chunks.push(b);
    byteLength += b.length;
  };

  push(out);
  for (const obj of objects) {
    offsets[obj.id] = byteLength;
    push(`${obj.id} 0 obj\n${obj.body}\nendobj\n`);
  }
  const xrefOffset = byteLength;
  const maxId = objects[objects.length - 1]!.id;
  let xref = `xref\n0 ${maxId + 1}\n0000000000 65535 f \n`;
  for (let id = 1; id <= maxId; id++) {
    const off = offsets[id];
    xref += off === undefined ? "0000000000 65535 f \n" : `${String(off).padStart(10, "0")} 00000 n \n`;
  }
  xref += `trailer\n<< /Size ${maxId + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  push(xref);

  const total = chunks.reduce((n, ch) => n + ch.length, 0);
  const result = new Uint8Array(total);
  let cursor = 0;
  for (const ch of chunks) {
    result.set(ch, cursor);
    cursor += ch.length;
  }
  return result;
}
