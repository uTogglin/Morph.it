import type { Feature, Position } from "./geo.ts";
import { fields, packed, readVarint, zigzag, type Field } from "./protobuf.ts";
import { decodeText, descendants, escapeXML, inflate, parseXML } from "./util.ts";

/** OpenStreetMap extracts, as PBF or XML (upstream requests #781 and #746). */

type Tags = Record<string, string>;
export interface OSM {
  nodes: Map<number, { lon: number; lat: number; tags?: Tags }>;
  ways: Map<number, { refs: number[]; tags: Tags }>;
  relations: { id: number; members: { type: string; ref: number; role: string }[]; tags: Tags }[];
}
const MAX_NODES = 5_000_000;
const tooMany = () => new Error("This map has too much data for the browser (limit: 5 million points). Use a smaller extract.");

async function blob(data: Uint8Array): Promise<Uint8Array> {
  let size = 0, out: Uint8Array | undefined;
  for (const f of fields(data)) {
    if (f.id === 1) out = f.bytes;
    else if (f.id === 2) { size = f.value; if (size > 64 * 1024 * 1024) throw new Error("The PBF file is damaged (block too large)."); }
    else if (f.id === 3) out = await inflate(f.bytes, 64 * 1024 * 1024);
    else if (f.id === 7) {
      const { decompress } = await import("fzstd");
      if (!size) throw new Error("The PBF file is damaged.");
      out = decompress(f.bytes, new Uint8Array(size));
    } else if (f.id > 3) throw new Error("This PBF file uses a compression method that is not supported.");
  }
  if (!out) throw new Error("The PBF file is damaged.");
  return out;
}

export async function readPBF(bytes: Uint8Array): Promise<OSM> {
  const osm: OSM = { nodes: new Map(), ways: new Map(), relations: [] };
  const text = new TextDecoder();
  let pos = 0, header = false;
  while (pos < bytes.length) {
    if (pos + 4 > bytes.length) throw new Error("The PBF file is cut off.");
    const length = new DataView(bytes.buffer, bytes.byteOffset + pos, 4).getUint32(0);
    if (length > 65536) throw new Error("This is not an OpenStreetMap PBF file.");
    pos += 4;
    if (pos + length > bytes.length) throw new Error("The PBF file is cut off.");
    let type = "", size = 0;
    for (const f of fields(bytes.subarray(pos, pos + length))) { if (f.id === 1) type = text.decode(f.bytes); if (f.id === 3) size = f.value; }
    pos += length;
    if (!header && type !== "OSMHeader") throw new Error("This is not an OpenStreetMap PBF file.");
    if (pos + size > bytes.length) throw new Error("The PBF file is cut off.");
    const data = await blob(bytes.subarray(pos, pos + size));
    pos += size;
    if (type === "OSMHeader") {
      header = true;
      for (const f of fields(data)) if (f.id === 4) {
        const feature = text.decode(f.bytes);
        if (feature !== "OsmSchema-V0.6" && feature !== "DenseNodes") throw new Error(`This PBF file needs a feature that is not supported (${feature}).`);
      }
    } else if (type === "OSMData") readBlock(data, osm, text);
    if (osm.nodes.size > MAX_NODES) throw tooMany();
    await new Promise(resolve => setTimeout(resolve));
  }
  if (!header) throw new Error("This is not an OpenStreetMap PBF file.");
  return osm;
}

function readBlock(data: Uint8Array, osm: OSM, decoder: TextDecoder) {
  const strings: string[] = [], groups: Uint8Array[] = [];
  let step = 100, latOffset = 0, lonOffset = 0;
  // Offsets are int64, so negative ones use all ten bytes
  const signed = (f: Field) => f.value >= 2 ** 63 ? f.value - 2 ** 64 : f.value;
  for (const f of fields(data)) {
    if (f.id === 1) for (const s of fields(f.bytes)) strings.push(decoder.decode(s.bytes));
    else if (f.id === 2) groups.push(f.bytes);
    else if (f.id === 17) step = f.value;
    else if (f.id === 19) latOffset = signed(f);
    else if (f.id === 20) lonOffset = signed(f);
  }
  const place = (v: number, offset: number) => Math.round((offset + step * v) / 100) / 1e7;
  const tags = (keys: number[], values: number[]): Tags => Object.fromEntries(keys.map((k, i) => [strings[k] ?? "", strings[values[i]] ?? ""]));
  const all = (bytes: Uint8Array) => {
    const m = new Map<number, number[]>();
    let id = 0;
    for (const f of fields(bytes)) {
      if (f.id === 1 && f.wire === 0) id = f.value;
      else m.set(f.id, [...(m.get(f.id) ?? []), ...(f.wire === 2 ? (f.id === 4 ? [] : packed(f.bytes)) : [f.value])]);
    }
    return { id, get: (n: number) => m.get(n) ?? [] };
  };
  const deltas = (values: number[]) => { let sum = 0; return values.map(v => sum += zigzag(v)); };
  for (const group of groups) for (const f of fields(group)) {
    if (f.id === 1) {
      const node = all(f.bytes);
      osm.nodes.set(zigzag(node.id), { lat: place(zigzag(node.get(8)[0] ?? 0), latOffset), lon: place(zigzag(node.get(9)[0] ?? 0), lonOffset), tags: tags(node.get(2), node.get(3)) });
    } else if (f.id === 2) {
      let ids = none, lats = none, lons = none, keyValues = none;
      for (const d of fields(f.bytes)) { if (d.id === 1) ids = d.bytes; else if (d.id === 8) lats = d.bytes; else if (d.id === 9) lons = d.bytes; else if (d.id === 10) keyValues = d.bytes; }
      const at = [ids, lats, lons, keyValues].map(b => ({ b, p: { pos: 0 } }));
      const next = (i: number) => readVarint(at[i].b, at[i].p);
      let id = 0, lat = 0, lon = 0;
      while (at[0].p.pos < ids.length) {
        id += zigzag(next(0)); lat += zigzag(next(1)); lon += zigzag(next(2));
        let own: Tags | undefined;
        while (at[3].p.pos < keyValues.length) {
          const k = next(3);
          if (!k) break;
          (own ??= {})[strings[k] ?? ""] = strings[next(3)] ?? "";
        }
        osm.nodes.set(id, { lat: place(lat, latOffset), lon: place(lon, lonOffset), ...(own && { tags: own }) });
      }
      if (osm.nodes.size > MAX_NODES) throw tooMany();
    } else if (f.id === 3) {
      const way = all(f.bytes);
      osm.ways.set(way.id, { refs: deltas(way.get(8)), tags: tags(way.get(2), way.get(3)) });
    } else if (f.id === 4) {
      const relation = all(f.bytes), refs = deltas(relation.get(9)), roles = relation.get(8), types = relation.get(10);
      osm.relations.push({ id: relation.id, tags: tags(relation.get(2), relation.get(3)), members: refs.map((ref, i) => ({ ref, role: strings[roles[i]] ?? "", type: ["node", "way", "relation"][types[i]] ?? "node" })) });
    }
  }
}
const none: Uint8Array = new Uint8Array();

export function readOSM(bytes: Uint8Array): OSM {
  const doc = parseXML(decodeText(bytes), "OpenStreetMap"), osm: OSM = { nodes: new Map(), ways: new Map(), relations: [] };
  if (doc.documentElement.localName !== "osm") throw new Error("This is not an OpenStreetMap file.");
  const tags = (e: Element): Tags => Object.fromEntries(Array.from(e.children).filter(c => c.localName === "tag").map(t => [t.getAttribute("k") ?? "", t.getAttribute("v") ?? ""]));
  for (const n of descendants(doc, "node")) osm.nodes.set(+n.getAttribute("id")!, { lon: +n.getAttribute("lon")!, lat: +n.getAttribute("lat")!, tags: tags(n) });
  for (const w of descendants(doc, "way")) osm.ways.set(+w.getAttribute("id")!, { refs: descendants(w, "nd").map(n => +n.getAttribute("ref")!), tags: tags(w) });
  for (const r of descendants(doc, "relation")) osm.relations.push({ id: +r.getAttribute("id")!, tags: tags(r), members: descendants(r, "member").map(m => ({ type: m.getAttribute("type")!, ref: +m.getAttribute("ref")!, role: m.getAttribute("role") ?? "" })) });
  return osm;
}

export function writeOSM({ nodes, ways, relations }: OSM): Uint8Array {
  const encoder = new TextEncoder(), parts: Uint8Array[] = [];
  let lines: string[] = [`<?xml version="1.0" encoding="UTF-8"?>\n<osm version="0.6" generator="Morph.it">\n`];
  const flush = () => { parts.push(encoder.encode(lines.join(""))); lines = []; };
  const tags = (t: Tags = {}) => Object.entries(t).map(([k, v]) => `    <tag k="${escapeXML(k)}" v="${escapeXML(v)}"/>\n`).join("");
  const item = (open: string, inner: string, name: string) => {
    lines.push(inner ? `  <${open}>\n${inner}  </${name}>\n` : `  <${open}/>\n`);
    if (lines.length > 20_000) flush();
  };
  for (const [id, n] of nodes) item(`node id="${id}" lat="${n.lat}" lon="${n.lon}" version="1"`, tags(n.tags), "node");
  for (const [id, w] of ways) item(`way id="${id}" version="1"`, w.refs.map(r => `    <nd ref="${r}"/>\n`).join("") + tags(w.tags), "way");
  for (const r of relations) item(`relation id="${r.id}" version="1"`, r.members.map(m => `    <member type="${m.type}" ref="${m.ref}" role="${escapeXML(m.role)}"/>\n`).join("") + tags(r.tags), "relation");
  lines.push("</osm>\n"); flush();
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  parts.reduce((at, p) => (out.set(p, at), at + p.length), 0);
  return out;
}

const AREA = ["building", "landuse", "natural", "leisure", "amenity", "shop", "tourism", "historic", "place", "boundary", "building:part", "office", "craft", "public_transport", "aeroway"];
function isArea(tags: Tags): boolean {
  if (tags.area === "yes") return true;
  if (tags.area === "no" || (tags.natural && /^(coastline|cliff|ridge|tree_row|arete)$/.test(tags.natural))) return false;
  return AREA.some(k => k in tags && tags[k] !== "no") || /^(riverbank|dock|basin)$/.test(tags.waterway ?? "");
}
const same = (a: Position, b: Position) => a[0] === b[0] && a[1] === b[1];
const areaOf = (ring: Position[]) => ring.reduce((sum, p, i) => { const q = ring[(i + 1) % ring.length]; return sum + p[0] * q[1] - q[0] * p[1]; }, 0) / 2;
function contains(ring: Position[], [x, y]: Position): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [ax, ay] = ring[i], [bx, by] = ring[j];
    if ((ay > y) !== (by > y) && x < (bx - ax) * (y - ay) / (by - ay) + ax) inside = !inside;
  }
  return inside;
}
/** Joins ways end to end into closed rings. */
function rings(lines: Position[][]): Position[][] {
  const open = lines.filter(l => l.length > 1).map(l => [...l]), out: Position[][] = [];
  while (open.length) {
    const ring = open.pop()!;
    while (!same(ring[0], ring.at(-1)!)) {
      const end = ring.at(-1)!, i = open.findIndex(l => same(l[0], end) || same(l.at(-1)!, end));
      if (i < 0) break;
      const [next] = open.splice(i, 1);
      if (!same(next[0], end)) next.reverse();
      for (const p of next.slice(1)) ring.push(p);
    }
    if (ring.length > 3 && same(ring[0], ring.at(-1)!)) out.push(ring);
  }
  return out;
}

export function osmFeatures({ nodes, ways, relations }: OSM): Feature[] {
  const out: Feature[] = [], used = new Set<number>();
  const line = (refs: number[]) => refs.flatMap((r): Position[] => { const n = nodes.get(r); return n ? [[n.lon, n.lat]] : []; });
  const turned = (ring: Position[], ccw: boolean) => areaOf(ring) > 0 === ccw ? ring : [...ring].reverse();
  const plain = (tags: Tags) => Object.keys(tags).some(k => !/^(source|created_by|note|fixme)/i.test(k));
  for (const r of relations) {
    if (r.tags.type !== "multipolygon" && r.tags.type !== "boundary") continue;
    const part = (inner: boolean) => rings(r.members.filter(m => m.type === "way" && (m.role === "inner") === inner && ways.has(m.ref)).map(m => line(ways.get(m.ref)!.refs)));
    const outer = part(false), inner = part(true);
    if (!outer.length) continue;
    const polygons = outer.map(ring => [turned(ring, true), ...inner.filter(h => contains(ring, h[0])).map(h => turned(h, false))]);
    for (const m of r.members) if (m.type === "way" && !plain(ways.get(m.ref)?.tags ?? {})) used.add(m.ref);
    const { type: _type, ...properties } = r.tags;
    out.push({ id: `relation/${r.id}`, properties, geometry: polygons.length > 1 ? { type: "MultiPolygon", coordinates: polygons } : { type: "Polygon", coordinates: polygons[0] } });
  }
  for (const [id, way] of ways) {
    const points = line(way.refs);
    if (used.has(id) || points.length < 2) continue;
    const closed = points.length > 3 && way.refs[0] === way.refs.at(-1) && points.length === way.refs.length && isArea(way.tags);
    out.push({ id: `way/${id}`, properties: way.tags, geometry: closed ? { type: "Polygon", coordinates: [turned(points, true)] } : { type: "LineString", coordinates: points } });
  }
  for (const [id, node] of nodes) if (node.tags && plain(node.tags)) out.push({ id: `node/${id}`, properties: node.tags, geometry: { type: "Point", coordinates: [node.lon, node.lat] } });
  return out;
}
