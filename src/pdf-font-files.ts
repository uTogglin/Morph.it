/** Turning font files into plain ones that can be embedded. Only loaded for WOFF and variable fonts. */
import { TrueTypeFont, writeTables } from "./pdf-embed-font.ts";

/** A WOFF file as TrueType or OpenType. */
export async function unwrapWoff(file: Uint8Array): Promise<Uint8Array> {
  const v = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const tables: [string, Uint8Array][] = [];
  for (let i = 0; i < v.getUint16(12); i++) {
    const at = 44 + i * 20, offset = v.getUint32(at + 4), packed = v.getUint32(at + 8), size = v.getUint32(at + 12);
    let data = file.slice(offset, offset + packed);
    if (packed < size) {
      const plain = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate"));
      data = new Uint8Array(await new Response(plain).arrayBuffer());
    }
    tables.push([String.fromCharCode(...file.subarray(at, at + 4)), data]);
  }
  return writeTables(tables, v.getUint32(4));
}

interface Point { x: number; y: number; onCurve: boolean; lastPointOfContour?: boolean; }

function outline(points: Point[]): Uint8Array {
  if (!points.length) return new Uint8Array();
  const ends = points.flatMap((p, i) => p.lastPointOfContour ? [i] : []);
  const xs = points.map(p => Math.round(p.x)), ys = points.map(p => Math.round(p.y));
  const out = new Uint8Array(10 + ends.length * 2 + 2 + points.length * 5), v = new DataView(out.buffer);
  const least = (n: number[]) => n.reduce((a, b) => Math.min(a, b)), most = (n: number[]) => n.reduce((a, b) => Math.max(a, b));
  [ends.length, least(xs), least(ys), most(xs), most(ys)].forEach((n, i) => v.setInt16(i * 2, n));
  let at = 10;
  for (const end of ends) { v.setUint16(at, end); at += 2; }
  at += 2; // no instructions
  for (const p of points) out[at++] = p.onCurve ? 1 : 0;
  for (const list of [xs, ys]) list.forEach((n, i) => { v.setInt16(at, n - (list[i - 1] ?? 0)); at += 2; });
  return out;
}

/** One weight of a variable font as a font of its own. */
export async function fixedStyle(bytes: Uint8Array, info: TrueTypeFont, weight: number): Promise<TrueTypeFont> {
  if (info.cff) throw new Error("variable PostScript font");
  const { parse } = await import("opentype.js");
  const font: any = parse(bytes.slice().buffer as ArrayBuffer);
  const place = Object.fromEntries(info.axes.map(a => [a.tag, a.tag === "wght" ? weight : a.normal]));
  const outlines: Uint8Array[] = [], loca = new DataView(new ArrayBuffer((info.count + 1) * 4)), hmtx = new DataView(new ArrayBuffer(info.count * 4));
  let size = 0, pause = performance.now();
  for (let g = 0; g < info.count; g++) {
    const glyph = font.glyphs.get(g);
    void glyph.path; // reads the outline
    const shape = font.variation.getTransform(glyph, place);
    const data = outline(shape.points ?? []);
    const padded = new Uint8Array((data.length + 3) & ~3);
    padded.set(data);
    outlines.push(padded);
    loca.setUint32(g * 4, size);
    size += padded.length;
    hmtx.setUint16(g * 4, Math.max(0, Math.round(shape.advanceWidth ?? 0)));
    if (performance.now() - pause > 30) { await new Promise(done => setTimeout(done)); pause = performance.now(); }
  }
  loca.setUint32(info.count * 4, size);
  const glyf = new Uint8Array(size);
  let at = 0;
  for (const data of outlines) { glyf.set(data, at); at += data.length; }
  const head = info.table("head")!, hhea = info.table("hhea")!;
  new DataView(head.buffer).setInt16(50, 1);
  new DataView(hhea.buffer).setUint16(34, info.count);
  const post = new Uint8Array(32); // version 3: no glyph names
  post.set((info.table("post") ?? post).subarray(0, 32));
  new DataView(post.buffer).setUint32(0, 0x30000);
  return new TrueTypeFont(writeTables(([
    ["OS/2", info.table("OS/2")], ["cmap", info.table("cmap")!], ["glyf", glyf], ["head", head], ["hhea", hhea], ["hmtx", new Uint8Array(hmtx.buffer)],
    ["loca", new Uint8Array(loca.buffer)], ["maxp", info.table("maxp")!],
    ["name", info.table("name")], ["post", post],
  ] as [string, Uint8Array | undefined][]).filter((t): t is [string, Uint8Array] => !!t[1])));
}
