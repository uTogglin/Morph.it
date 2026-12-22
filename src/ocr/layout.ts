// Reading order: columns of running text are read one after the other,
// everything else (tables, receipts, forms) row by row.

import type { Point, Quad } from "./detect.ts";
import type { OcrBox } from "./types.ts";

export interface Item { text: string; quad: Quad }
interface Placed extends OcrBox, Item {}

const median = (values: number[]) => values.sort((a, b) => a - b)[values.length >> 1] ?? 0;
const height = (items: Placed[]) => median(items.map(i => i.y1 - i.y0));

/** Undo the page's tilt so rows line up. */
function straighten(items: Item[]): Placed[] {
  const wide = items.filter(({ quad: [a, b, , d] }) => Math.hypot(b[0] - a[0], b[1] - a[1]) > 3 * Math.hypot(d[0] - a[0], d[1] - a[1]));
  const angle = median(wide.map(({ quad: [a, b] }) => Math.atan2(b[1] - a[1], b[0] - a[0])));
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const turn = ([x, y]: Point): Point => [x * cos + y * sin, y * cos - x * sin];
  return items.map(({ text, quad }) => {
    const [a, b, c, d] = quad.map(turn);
    return { text, quad, x0: (a[0] + d[0]) / 2, x1: (b[0] + c[0]) / 2, y0: (a[1] + b[1]) / 2, y1: (c[1] + d[1]) / 2 };
  });
}

function toRows(items: Placed[]): Placed[][] {
  const mid = (i: Placed) => (i.y0 + i.y1) / 2;
  const rows: Placed[][] = [];
  for (const item of [...items].sort((a, b) => mid(a) - mid(b))) {
    const row = rows[rows.length - 1], last = row?.[row.length - 1];
    if (last && mid(item) - mid(last) < 0.5 * Math.min(item.y1 - item.y0, last.y1 - last.y0)) row.push(item);
    else rows.push([item]);
  }
  for (const row of rows) row.sort((a, b) => a.x0 - b.x0);
  return rows;
}

/** Running text: several lines that mostly fill a reasonably wide column. */
function isColumn(items: Placed[]): boolean {
  if (items.length < 3) return false;
  const width = Math.max(...items.map(i => i.x1)) - Math.min(...items.map(i => i.x0));
  if (width >= 8 * height(items) && median(items.map(i => i.x1 - i.x0)) >= 0.6 * width) return true;
  return splitColumns(items) !== null;
}

/** Blocks in reading order, or null when there are no columns. */
function splitColumns(items: Placed[]): Placed[][] | null {
  if (items.length < 6) return null;
  let gutter = 0, best = 0;
  for (const { x1: x } of items) {
    let left = 0, crossing = 0;
    for (const i of items) {
      if (i.x1 <= x) left++;
      else if (i.x0 <= x) crossing++;
    }
    const balance = crossing <= 0.3 * items.length ? Math.min(left, items.length - left - crossing) : 0;
    if (balance > best) { best = balance; gutter = x; }
  }
  if (best < 3) return null;

  // Headings and other lines across the gutter cut the page into bands.
  const bands: Placed[][] = [[]];
  let found = false;
  for (const item of [...items].sort((a, b) => a.y0 - b.y0)) {
    if (item.x0 <= gutter && item.x1 > gutter) bands.push([item], []);
    else bands[bands.length - 1].push(item);
  }
  const blocks = bands.flatMap(band => {
    const left = band.filter(i => i.x1 <= gutter), right = band.filter(i => i.x1 > gutter);
    if (!isColumn(left) || !isColumn(right)) return band.length ? [band] : [];
    found = true;
    return [left, right].flatMap(side => splitColumns(side) ?? [side]);
  });
  return found ? blocks : null;
}

/** Plain text in reading order, with a blank line where the page leaves a gap, and the boxes of each of its lines. */
export function toText(items: Item[]): { text: string; places: Quad[][] } {
  const placed = straighten(items);
  const places: Quad[][] = [];
  let text = "", bottom: number | null = null;
  for (const block of splitColumns(placed) ?? [placed]) {
    for (const row of toRows(block)) {
      const top = Math.min(...row.map(i => i.y0)), gap = bottom === null ? 0 : top - bottom;
      if (text) {
        const apart = gap > 0.8 * height(row) || gap < -2 * height(row);
        text += apart ? "\n\n" : "\n";
        if (apart) places.push([]);
      }
      places.push(row.map(i => i.quad));
      text += row.map(i => i.text).join(" ");
      bottom = Math.max(...row.map(i => i.y1));
    }
  }
  return { text, places };
}
