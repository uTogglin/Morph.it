import type { PDFDocumentProxy } from "pdfjs-dist";

export type PdfBlock =
  | { type: "heading", level: number, text: string }
  | { type: "paragraph" | "item", text: string }
  | { type: "table", rows: string[][] };

interface Piece { text: string, x: number, right: number, y: number, size: number, rtl: boolean }
/** Text on one baseline without a wide gap. y grows downwards. */
type Segment = Piece;
interface Line { segments: Segment[], x: number, right: number, y: number, size: number }
type Draft =
  | { type: "text" | "item", text: string, size: number, lines: number }
  | { type: "table", rows: string[][] };

const BULLET = /^[•◦▪▫●○■□‣⁃∙·–—*-]\s+(?=\S)/u;
const BULLET_ALONE = /^[•◦▪▫●○■□‣⁃∙·]$/u;
const NUMBERED = /^(\(?\d{1,3}[.)]|\(?[a-z][.)])\s+\S/iu;
const CJK = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/u;

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[sorted.length >> 1] ?? 0;
};

/** Join pieces of one baseline, and split them where the gap is wide. */
function toSegments (pieces: Piece[]): Segment[] {
  const segments: Segment[] = [];
  const rows: Piece[][] = [];
  for (const piece of [...pieces].sort((a, b) => a.y - b.y)) {
    // Superscripts sit a little off the baseline
    const row = rows.slice(-3).reverse().find(r => Math.abs(r[0].y - piece.y) < Math.max(r[0].size, piece.size) * 0.4);
    if (row) row.push(piece);
    else rows.push([piece]);
  }

  for (const row of rows) {
    row.sort((a, b) => a.x - b.x);
    const runs: Piece[][] = [];
    for (const piece of row) {
      const run = runs.at(-1);
      const last = run?.at(-1);
      // Fake bold draws the same text twice
      if (last && last.text === piece.text && Math.abs(last.x - piece.x) < piece.size * 0.1) continue;
      if (run && last && piece.x - last.right < Math.max(last.size, piece.size) * 0.9) run.push(piece);
      else runs.push([piece]);
    }
    for (const run of runs) {
      const rtl = run.filter(p => p.rtl).length * 2 > run.length;
      if (rtl) run.reverse();
      let text = "";
      let last: Piece | undefined;
      for (const piece of run) {
        if (last) {
          const gap = rtl ? last.x - piece.right : piece.x - last.right;
          if (gap > piece.size * 0.15 && !/\s$/u.test(text) && !/^\s/u.test(piece.text)) text += " ";
        }
        text += piece.text;
        last = piece;
      }
      text = text.replace(/\s+/gu, " ").trim();
      if (!text) continue;
      const main = run.reduce((a, b) => b.text.length > a.text.length ? b : a);
      segments.push({
        text, rtl,
        x: Math.min(...run.map(p => p.x)),
        right: Math.max(...run.map(p => p.right)),
        y: main.y,
        size: main.size
      });
    }
  }
  return segments;
}

/** The widest strip that no segment crosses, as its middle. */
function findGutter (segments: Segment[], minWidth: number): number | null {
  const sorted = [...segments].sort((a, b) => a.x - b.x);
  let end = sorted[0].right, best = minWidth, middle: number | null = null;
  for (const s of sorted) {
    if (s.x - end > best) {
      best = s.x - end;
      middle = (s.x + end) / 2;
    }
    end = Math.max(end, s.right);
  }
  return middle;
}

/** Whether a side of a gutter reads as running text, and not as cells of a table. */
function isColumn (segments: Segment[]): boolean {
  if (segments.length < 4) return false;
  const width = Math.max(...segments.map(s => s.right)) - Math.min(...segments.map(s => s.x));
  const full = segments.filter(s => s.right - s.x > width * 0.7).length;
  return full >= segments.length * 0.45 && median(segments.map(s => s.text.length)) >= 18;
}

/** Split a page into regions in reading order: columns, and what spans them. */
function toRegions (segments: Segment[], depth = 0): Segment[][] {
  if (segments.length < 8 || depth > 6) return [segments];
  const size = median(segments.map(s => s.size));

  const gutter = findGutter(segments, size * 0.8);
  if (gutter !== null) {
    const left = segments.filter(s => s.x < gutter);
    const right = segments.filter(s => s.x >= gutter);
    if (isColumn(left) && isColumn(right)) {
      const sides = segments.filter(s => s.rtl).length * 2 > segments.length ? [right, left] : [left, right];
      return sides.flatMap(side => toRegions(side, depth + 1));
    }
  }

  // Titles, figures and page numbers may cross the gutter, so look for the
  // largest part between wider gaps that has columns
  const sorted = [...segments].sort((a, b) => a.y - b.y);
  const cuts = [0];
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].y - sorted[i - 1].y > size * 1.3) cuts.push(i);
  }
  cuts.push(sorted.length);
  const parts: [number, number][] = [];
  for (const start of cuts.slice(0, 15)) {
    for (const end of cuts.slice(-15)) {
      if (end - start >= 8 && end - start < sorted.length) parts.push([start, end]);
    }
  }
  parts.sort((a, b) => (b[1] - b[0]) - (a[1] - a[0]));
  for (const [start, end] of parts) {
    const part = sorted.slice(start, end);
    const middle = findGutter(part, size * 0.8);
    if (middle === null || !isColumn(part.filter(s => s.x < middle)) || !isColumn(part.filter(s => s.x >= middle))) continue;
    return [sorted.slice(0, start), part, sorted.slice(end)]
      .filter(p => p.length)
      .flatMap(p => toRegions(p, depth + 1));
  }
  return [segments];
}

function toLines (segments: Segment[]): Line[] {
  const lines: Line[] = [];
  for (const segment of [...segments].sort((a, b) => a.y - b.y)) {
    const line = lines.at(-1);
    if (line && segment.y - line.y < Math.max(line.size, segment.size) * 0.4) {
      line.segments.push(segment);
      line.x = Math.min(line.x, segment.x);
      line.right = Math.max(line.right, segment.right);
      line.size = Math.max(line.size, segment.size);
    } else {
      lines.push({ segments: [segment], x: segment.x, right: segment.right, y: segment.y, size: segment.size });
    }
  }
  for (const line of lines) {
    const rtl = line.segments.every(s => s.rtl);
    line.segments.sort((a, b) => rtl ? b.x - a.x : a.x - b.x);
    // A bullet stands apart from its text
    for (let i = 0; i < line.segments.length - 1; i++) {
      const { text, x } = line.segments[i];
      if (!BULLET_ALONE.test(text) && (i > 0 || !/^(\(?\w{1,3}[.)]|[-–])$/u.test(text))) continue;
      const next = line.segments[i + 1];
      line.segments.splice(i, 2, { ...next, text: `${text} ${next.text}`, x: Math.min(x, next.x), right: Math.max(line.segments[i].right, next.right) });
    }
  }
  return lines;
}

/** Turn lines with several cells into rows, matching cells by their position. */
function toTable (lines: Line[]): string[][] | null {
  const columns: { x: number, right: number }[] = [];
  // Rows with the most cells show the columns best
  for (const line of [...lines].sort((a, b) => b.segments.length - a.segments.length)) {
    for (const s of line.segments) {
      const hits = columns.filter(c => s.x < c.right && s.right > c.x);
      if (!hits.length) columns.push({ x: s.x, right: s.right });
      else if (hits.length === 1) {
        hits[0].x = Math.min(hits[0].x, s.x);
        hits[0].right = Math.max(hits[0].right, s.right);
      }
    }
  }
  if (columns.length < 2) return null;
  columns.sort((a, b) => a.x - b.x);
  return lines.map(line => {
    const cells = columns.map(() => "");
    for (const s of line.segments) {
      const index = Math.max(0, columns.findIndex(c => s.x < c.right && s.right > c.x));
      cells[index] += (cells[index] ? " " : "") + s.text;
    }
    return cells;
  });
}

function joinLines (text: string, next: string): string {
  if (/\p{L}[-\u00ad]$/u.test(text) && /^\p{Ll}/u.test(next)) return text.slice(0, -1) + next;
  if (CJK.test(text.at(-1)!) && CJK.test(next[0])) return text + next;
  return `${text} ${next}`;
}

function toDrafts (lines: Line[]): Draft[] {
  const drafts: Draft[] = [];
  const left = Math.min(...lines.map(l => l.x));
  const right = Math.max(...lines.map(l => l.right));
  const steps = lines.slice(1).map((l, i) => (l.y - lines[i].y) / l.size).filter(s => s < 2.5);
  const step = median(steps) || 1.2;

  let last: Line | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.segments.length > 1) {
      let end = i + 1;
      while (
        end < lines.length
        && lines[end].segments.length > 1
        && lines[end].y - lines[end - 1].y < lines[end].size * 4
      ) end++;
      const rows = end - i > 1 ? toTable(lines.slice(i, end)) : null;
      if (rows) {
        drafts.push({ type: "table", rows });
        i = end - 1;
        last = null;
        continue;
      }
    }

    const text = line.segments.map(s => s.text).join("   ");
    const isItem = BULLET.test(text);
    const current = drafts.at(-1);
    if (last && current && current.type !== "table") {
      const gap = (line.y - last.y) / Math.max(line.size, last.size);
      const starts = isItem
        || NUMBERED.test(text)
        || gap > Math.max(step * 1.35, 1.3)
        || Math.max(line.size, last.size) / Math.min(line.size, last.size) > 1.12
        || line.segments.length > 1
        || last.segments.length > 1
        // An indented first line
        || (current.type === "text" && line.x - last.x > line.size * 0.8 && last.x - left < line.size * 0.5)
        // The line before ended early, though this one's first word would have fit
        || last.right + (text.split(" ")[0].length + 1) * line.size * 0.55 < right - line.size * 2;
      if (!starts) {
        current.text = joinLines(current.text, text);
        current.lines++;
        last = line;
        continue;
      }
    }
    drafts.push({ type: isItem ? "item" : "text", text: isItem ? text.replace(BULLET, "") : text, size: line.size, lines: 1 });
    last = line;
  }
  return drafts;
}

/** Characters that stand for nothing readable, from fonts without a Unicode table. */
function countUnreadable (text: string): number {
  return text.match(/[\u0000-\u0008\u000e-\u001f\ue000-\uf8ff\ufffd]/gu)?.length ?? 0;
}

/**
 * Read the text of a PDF as blocks per page, in reading order. Returns null
 * when it has no readable text, as in a scan.
 */
export async function readPdfBlocks (pdf: PDFDocumentProxy): Promise<PdfBlock[][] | null> {
  const pages: Draft[][] = [];
  let characters = 0, unreadable = 0;

  for (let number = 1; number <= pdf.numPages; number++) {
    const page = await pdf.getPage(number);
    const viewport = page.getViewport({ scale: 1 });
    const content = await page.getTextContent();
    const pieces: Piece[] = [];
    const turned: string[] = [];
    for (const item of content.items) {
      if (!("str" in item) || !item.str.trim()) continue;
      characters += item.str.replace(/\s/gu, "").length;
      unreadable += countUnreadable(item.str);
      const [a, b, c, d, e, f] = item.transform as number[];
      const [va, vb, vc, vd, ve, vf] = viewport.transform as number[];
      // Direction of the text on the page as it is shown
      const dx = va * a + vc * b, dy = vb * a + vd * b;
      const size = Math.hypot(c, d) || item.height || 10;
      if (Math.abs(dy) > Math.abs(dx) * 0.2 || dx < 0) {
        turned.push(item.str.trim());
        continue;
      }
      const x = va * e + vc * f + ve;
      pieces.push({
        text: item.str,
        x, right: x + item.width,
        y: vb * e + vd * f + vf,
        size, rtl: item.dir === "rtl"
      });
    }
    page.cleanup();

    const drafts: Draft[] = [];
    for (const region of pieces.length ? toRegions(toSegments(pieces)) : []) {
      const [first, ...rest] = toDrafts(toLines(region));
      const before = drafts.at(-1);
      // A paragraph may go on in the next column
      if (
        before && before.type !== "table" && first?.type === "text"
        && Math.abs(before.size - first.size) < 0.5
        && !/[.!?:;]$/u.test(before.text) && /^\p{Ll}/u.test(first.text)
      ) before.text = joinLines(before.text, first.text);
      else if (first) drafts.push(first);
      drafts.push(...rest);
    }
    // Sideways text, such as a stamp in the margin
    if (turned.length) drafts.push({ type: "text", text: turned.join(" "), size: 0, lines: 1 });
    pages.push(drafts);
  }

  if (!characters || unreadable > characters / 2) return null;

  // Most characters are in the body, anything clearly larger is a heading
  const amounts = new Map<number, number>();
  for (const draft of pages.flat()) {
    if (draft.type === "table") continue;
    const size = Math.round(draft.size * 2) / 2;
    amounts.set(size, (amounts.get(size) ?? 0) + draft.text.length);
  }
  const body = [...amounts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;
  const isHeading = (draft: Draft) => draft.type === "text"
    && draft.size > body * 1.15 && draft.lines <= 3 && draft.text.length < 200 && /[\p{L}\p{N}]/u.test(draft.text);
  const sizes = [...new Set(pages.flat().filter(isHeading).map(d => Math.round((d as { size: number }).size)))]
    .sort((a, b) => b - a);

  return pages.map(drafts => drafts.map((draft): PdfBlock => {
    if (draft.type === "table") return draft;
    if (draft.type === "item") return { type: "item", text: draft.text };
    if (!isHeading(draft)) return { type: "paragraph", text: draft.text };
    return { type: "heading", level: Math.min(sizes.indexOf(Math.round(draft.size)) + 1, 4), text: draft.text };
  }));
}

const escapeHtml = (text: string) => text
  .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const escapeMarkdown = (text: string) => text
  .replace(/[\\`*_[\]<>]/gu, "\\$&").replace(/^([#+=-]|\d+(?=\)))/u, "\\$1");

/** Pages are separated by a form feed, which Word and printers take as a page break. */
export function blocksToText (pages: PdfBlock[][]): string {
  return pages.map(blocks => blocks.map((block, i) => {
    const text = block.type === "table" ? block.rows.map(r => r.join("\t").trimEnd()).join("\n")
      : block.type === "item" ? `• ${block.text}`
      : block.text;
    return text + (block.type === "item" && blocks[i + 1]?.type === "item" ? "\n" : "\n\n");
  }).join("").trimEnd()).join("\n\n\f") + "\n";
}

export function blocksToMarkdown (pages: PdfBlock[][]): string {
  return pages.filter(p => p.length).map(blocks => blocks.map((block, i) => {
    if (block.type === "table") {
      const rows = block.rows.map(r => `| ${r.map(c => escapeMarkdown(c).replaceAll("|", "\\|")).join(" | ")} |`);
      rows.splice(1, 0, `|${" --- |".repeat(block.rows[0].length)}`);
      return rows.join("\n") + "\n\n";
    }
    if (block.type === "heading") return `${"#".repeat(block.level)} ${escapeMarkdown(block.text)}\n\n`;
    if (block.type === "item") return `- ${escapeMarkdown(block.text)}${blocks[i + 1]?.type === "item" ? "\n" : "\n\n"}`;
    return `${escapeMarkdown(block.text)}\n\n`;
  }).join("").trimEnd()).join("\n\n---\n\n") + "\n";
}

export function blocksToHtml (pages: PdfBlock[][], title: string): string {
  const body = pages.filter(p => p.length).map(blocks => blocks.map((block, i) => {
    if (block.type === "table") {
      return `<table>\n${block.rows.map(r => `<tr>${r.map(c => `<td>${escapeHtml(c)}</td>`).join("")}</tr>`).join("\n")}\n</table>`;
    }
    if (block.type === "heading") return `<h${block.level}>${escapeHtml(block.text)}</h${block.level}>`;
    if (block.type === "item") {
      return (blocks[i - 1]?.type === "item" ? "" : "<ul>\n")
        + `<li>${escapeHtml(block.text)}</li>`
        + (blocks[i + 1]?.type === "item" ? "" : "\n</ul>");
    }
    return `<p dir="auto">${escapeHtml(block.text)}</p>`;
  }).join("\n")).join("\n<hr>\n");
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>${escapeHtml(title)}</title>
<style>
body { max-width: 45em; margin: 2em auto; padding: 0 1em; font-family: sans-serif; line-height: 1.5; }
table { border-collapse: collapse; margin: 1em 0; }
td { border: 1px solid #999; padding: 0.3em 0.6em; vertical-align: top; }
@media print { hr { visibility: hidden; break-after: page; } }
</style>
</head>
<body>
${body}
</body>
</html>
`;
}
