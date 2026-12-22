import type { FileFormat } from "../../FormatHandler.ts";
import { readAN8, writeAN8 } from "./an8.ts";
import { children, concat, decodeText, defineHandler, descendants, encodeText, escapeXML, format, latin1, parseXML, Reader, result, startsWith, unzip, Writer, zip } from "./util.ts";

/** 3D models as triangles (upstream requests #352, #351, #821, #765, #411, #280, #109). */

export interface Mesh {
  name: string;
  /** x, y, z for each corner. */
  points: number[];
  /** Three indices into the corners for each triangle, counter-clockwise from outside. */
  triangles: number[];
  /** Red, green and blue from 0 to 1. */
  color?: [number, number, number];
}

const MAX_TRIANGLES = 5_000_000;
const tooBig = () => new Error("The model has too many triangles (limit: 5 million).");

/** Joins corners at the same place, so the parts of a surface stay connected. */
class Welder {
  private seen = new Map<string, number>();
  constructor(readonly mesh: Mesh) {}
  add(x: number, y: number, z: number): number {
    if (!(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z))) throw new Error("The model is damaged (bad coordinates).");
    const key = `${x},${y},${z}`;
    let index = this.seen.get(key);
    if (index === undefined) {
      index = this.mesh.points.length / 3;
      this.mesh.points.push(x, y, z);
      this.seen.set(key, index);
    }
    return index;
  }
  face(corners: number[]) {
    for (let i = 2; i < corners.length; i++) {
      const [a, b, c] = [corners[0], corners[i - 1], corners[i]];
      if (a !== b && b !== c && a !== c) this.mesh.triangles.push(a, b, c);
    }
    if (this.mesh.triangles.length > MAX_TRIANGLES * 3) throw tooBig();
  }
}
const empty = (name: string): Mesh => ({ name, points: [], triangles: [] });

function readSTL(bytes: Uint8Array): Mesh[] {
  const count = bytes.length >= 84 ? new Reader(bytes, 80).u32() : -1;
  // Binary files may also start with "solid", so the size decides
  if (count >= 0 && bytes.length >= 84 + count * 50 && (bytes.length === 84 + count * 50 || !startsWith(bytes, "solid"))) {
    if (count > MAX_TRIANGLES) throw tooBig();
    const weld = new Welder(empty("model")), r = new Reader(bytes, 84);
    for (let i = 0; i < count; i++) {
      r.skip(12);
      weld.face([0, 1, 2].map(() => weld.add(r.f32(), r.f32(), r.f32())));
      r.skip(2);
    }
    return [weld.mesh];
  }
  const text = latin1(bytes);
  if (!/^\s*solid\b/i.test(text) || !/\bvertex\b/i.test(text)) throw new Error(count > 0 && count < 1e8 ? "The STL file is cut off." : "This is not an STL file.");
  const meshes: Mesh[] = [];
  let weld: Welder | null = null, face: number[] = [];
  for (const m of text.matchAll(/^[ \t]*(solid|vertex|endfacet|endloop)\b[ \t]*(.*)$/gim)) {
    const word = m[1].toLowerCase();
    if (word === "solid") { weld = new Welder(empty(m[2].trim() || "model")); meshes.push(weld.mesh); }
    else if (word === "vertex") {
      const [x, y, z] = m[2].trim().split(/\s+/).map(Number);
      face.push(weld!.add(x, y, z));
    } else { if (face.length) weld!.face(face); face = []; }
  }
  return meshes;
}

function readOBJ(bytes: Uint8Array): Mesh[] {
  const points: number[] = [], meshes: Mesh[] = [];
  let mesh = empty("model"), map = new Map<number, number>(), triangles = 0;
  meshes.push(mesh);
  // A backslash continues the line
  for (const line of decodeText(bytes).replace(/\\\r?\n/g, " ").split(/\r?\n/)) {
    const [word, ...rest] = line.trim().split(/\s+/);
    if (word === "v") {
      if (rest.length < 3 || rest.slice(0, 3).some(v => !Number.isFinite(+v))) throw new Error("The OBJ file is damaged (bad coordinates).");
      points.push(+rest[0], +rest[1], +rest[2]);
    } else if (word === "o" || word === "g") {
      if (mesh.triangles.length) { mesh = empty(""); meshes.push(mesh); map = new Map(); }
      mesh.name = rest.join(" ") || "model";
    } else if (word === "f") {
      const corners = rest.map(item => {
        const n = parseInt(item), index = n < 0 ? points.length / 3 + n : n - 1;
        if (!(index >= 0 && index * 3 < points.length)) throw new Error("The OBJ file is damaged (a face uses a missing corner).");
        let local = map.get(index);
        if (local === undefined) { local = mesh.points.length / 3; mesh.points.push(points[index * 3], points[index * 3 + 1], points[index * 3 + 2]); map.set(index, local); }
        return local;
      });
      for (let i = 2; i < corners.length; i++) mesh.triangles.push(corners[0], corners[i - 1], corners[i]);
      if ((triangles += corners.length - 2) > MAX_TRIANGLES) throw tooBig();
    }
  }
  return meshes;
}

function readPLY(bytes: Uint8Array): Mesh[] {
  const head = latin1(bytes.subarray(0, 65536)), end = head.match(/end_header[ \t]*\r?\n/);
  if (!head.startsWith("ply") || !end) throw new Error("This is not a PLY file.");
  const lines = head.slice(0, end.index).split(/\r?\n/), start = end.index! + end[0].length;
  const kind = lines.find(l => l.startsWith("format"))?.split(/\s+/)[1] ?? "";
  if (!/^(ascii|binary_(little|big)_endian)$/.test(kind)) throw new Error("This kind of PLY file is not known.");
  const elements: { name: string; count: number; properties: { name: string; type: string; list?: string }[] }[] = [];
  for (const line of lines) {
    const w = line.trim().split(/\s+/);
    if (w[0] === "element") elements.push({ name: w[1], count: +w[2], properties: [] });
    else if (w[0] === "property") elements.at(-1)?.properties.push(w[1] === "list" ? { name: w[4], type: w[3], list: w[2] } : { name: w[2], type: w[1] });
  }
  const r = new Reader(bytes, start, kind !== "binary_big_endian");
  const words = kind === "ascii" ? decodeText(bytes.subarray(start)).split(/\s+/).filter(Boolean) : null;
  let at = 0;
  const value = (type: string): number => {
    if (words) { if (at >= words.length) throw new Error("The PLY file is cut off."); return +words[at++]; }
    switch (type) {
      case "char": case "int8": return r.i8();
      case "uchar": case "uint8": return r.u8();
      case "short": case "int16": return r.i16();
      case "ushort": case "uint16": return r.u16();
      case "int": case "int32": return r.i32();
      case "uint": case "uint32": return r.u32();
      case "float": case "float32": return r.f32();
      case "double": case "float64": return r.f64();
    }
    throw new Error("The PLY file is damaged (unknown number type).");
  };
  const mesh = empty("model");
  for (const element of elements) {
    if (!(element.count >= 0 && element.count <= bytes.length)) throw new Error("The PLY file is damaged (bad counts).");
    if (!element.properties.length) continue;
    for (let i = 0; i < element.count; i++) {
      const row: Record<string, number> = {};
      let corners: number[] = [];
      for (const property of element.properties) {
        if (!property.list) { row[property.name] = value(property.type); continue; }
        const count = value(property.list), list: number[] = [];
        if (!(count >= 0 && count < 100_000)) throw new Error("The PLY file is damaged (bad list).");
        for (let k = 0; k < count; k++) list.push(value(property.type));
        if (/^vert(ex|ices)?_ind(ex|ices)$/.test(property.name)) corners = list;
      }
      if (element.name === "vertex") mesh.points.push(row.x, row.y, row.z);
      else if (element.name === "face") for (let k = 2; k < corners.length; k++) mesh.triangles.push(corners[0], corners[k - 1], corners[k]);
    }
    if (mesh.triangles.length > MAX_TRIANGLES * 3) throw tooBig();
  }
  return [mesh];
}

function readOFF(bytes: Uint8Array): Mesh[] {
  const text = decodeText(bytes);
  if (!/^\s*(ST|C|N|4|n)*OFF\b/.test(text)) throw new Error("This is not an OFF file.");
  const rows = text.replace(/^\s*\w*OFF\b/, "").replace(/#.*$/gm, "").split(/\r?\n/).map(l => l.trim()).filter(Boolean).map(l => l.split(/\s+/).map(Number));
  const [points, faces] = rows[0] ?? [], mesh = empty("model");
  if (!(points >= 0 && faces >= 0) || rows.length < 1 + points + faces) throw new Error("The OFF file is cut off.");
  for (let i = 0; i < points; i++) mesh.points.push(...rows[1 + i].slice(0, 3));
  for (let i = 0; i < faces; i++) { const [n, ...c] = rows[1 + points + i]; for (let k = 2; k < n; k++) mesh.triangles.push(c[0], c[k - 1], c[k]); }
  return [mesh];
}

const UNITS: Record<string, number> = { micron: 0.001, millimeter: 1, centimeter: 10, inch: 25.4, foot: 304.8, meter: 1000 };

async function read3MF(bytes: Uint8Array): Promise<Mesh[]> {
  const archive = await unzip(bytes, "3MF");
  const relations = archive.has("_rels/.rels") ? parseXML(decodeText(await archive.read("_rels/.rels")), "3MF") : null;
  const main = (relations && descendants(relations, "Relationship").find(r => r.getAttribute("Type")?.endsWith("/3dmodel"))?.getAttribute("Target")?.replace(/^\//, ""))
    ?? archive.names.find(n => /\.model$/i.test(n));
  if (!main) throw new Error("This 3MF file has no model in it.");
  type Matrix = number[];
  const identity: Matrix = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];
  const matrix = (text: string | null): Matrix => { const v = (text ?? "").trim().split(/\s+/).map(Number); return v.length === 12 && v.every(Number.isFinite) ? v : identity; };
  const apply = (m: Matrix, x: number, y: number, z: number) => [x * m[0] + y * m[3] + z * m[6] + m[9], x * m[1] + y * m[4] + z * m[7] + m[10], x * m[2] + y * m[5] + z * m[8] + m[11]];
  const attr = (e: Element, name: string) => [...e.attributes].find(a => a.localName === name)?.value ?? null;

  const models = new Map<string, { objects: Map<string, Element>; colors: Map<string, string[]>; root: Element }>();
  const load = async (path: string) => {
    if (!models.has(path)) {
      const root = parseXML(decodeText(await archive.read(path)), "3MF").documentElement;
      const colors = new Map<string, string[]>();
      for (const group of descendants(root, "basematerials")) colors.set(group.getAttribute("id")!, children(group, "base").map(b => b.getAttribute("displaycolor") ?? ""));
      for (const group of descendants(root, "colorgroup")) colors.set(group.getAttribute("id")!, children(group, "color").map(b => b.getAttribute("color") ?? ""));
      models.set(path, { root, colors, objects: new Map(descendants(root, "object").map(o => [o.getAttribute("id")!, o])) });
    }
    return models.get(path)!;
  };
  const meshes: Mesh[] = [];
  let triangles = 0;
  const place = async (path: string, id: string, transforms: Matrix[], depth: number): Promise<void> => {
    if (depth > 20) throw new Error("The 3MF file is damaged (parts contain each other).");
    const model = await load(path), object = model.objects.get(id);
    if (!object) throw new Error("The 3MF file is damaged (a part is missing).");
    const source = children(object, "mesh")[0];
    if (source) {
      const mesh = empty(object.getAttribute("name") || `object ${id}`);
      const move = (x: number, y: number, z: number) => transforms.reduceRight((p, m) => apply(m, p[0], p[1], p[2]), [x, y, z]);
      for (const v of children(children(source, "vertices")[0] ?? source, "vertex")) mesh.points.push(...move(+v.getAttribute("x")!, +v.getAttribute("y")!, +v.getAttribute("z")!));
      for (const t of children(children(source, "triangles")[0] ?? source, "triangle")) mesh.triangles.push(+t.getAttribute("v1")!, +t.getAttribute("v2")!, +t.getAttribute("v3")!);
      if ((triangles += mesh.triangles.length / 3) > MAX_TRIANGLES) throw tooBig();
      const color = model.colors.get(object.getAttribute("pid") ?? "")?.[+(object.getAttribute("pindex") ?? 0)]?.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i);
      if (color) mesh.color = [1, 2, 3].map(i => parseInt(color[i], 16) / 255) as [number, number, number];
      // A mirrored part has its surface inside out
      if (transforms.reduce((sign, m) => sign * (m[0] * (m[4] * m[8] - m[5] * m[7]) - m[1] * (m[3] * m[8] - m[5] * m[6]) + m[2] * (m[3] * m[7] - m[4] * m[6])), 1) < 0) {
        for (let i = 0; i < mesh.triangles.length; i += 3) [mesh.triangles[i], mesh.triangles[i + 1]] = [mesh.triangles[i + 1], mesh.triangles[i]];
      }
      meshes.push(mesh);
      if (meshes.length > 20_000) throw new Error("The 3MF file has too many parts.");
    }
    for (const part of descendants(object, "component")) {
      await place(attr(part, "path")?.replace(/^\//, "") ?? path, part.getAttribute("objectid")!, [...transforms, matrix(part.getAttribute("transform"))], depth + 1);
    }
  };
  const { root, objects } = await load(main), unit = UNITS[root.getAttribute("unit") ?? "millimeter"] ?? 1;
  const scale: Matrix = [unit, 0, 0, 0, unit, 0, 0, 0, unit, 0, 0, 0];
  const items = descendants(root, "item").filter(i => i.getAttribute("printable") !== "0");
  if (items.length) for (const item of items) await place(attr(item, "path")?.replace(/^\//, "") ?? main, item.getAttribute("objectid")!, [scale, matrix(item.getAttribute("transform"))], 0);
  else for (const id of objects.keys()) await place(main, id, [scale], 0);
  return meshes;
}

// ---- Writers ----

const num = (v: number) => String(+v.toFixed(6));
function normal({ points: p }: Mesh, a: number, b: number, c: number): [number, number, number] {
  const [ax, ay, az] = [p[a * 3], p[a * 3 + 1], p[a * 3 + 2]];
  const ux = p[b * 3] - ax, uy = p[b * 3 + 1] - ay, uz = p[b * 3 + 2] - az, vx = p[c * 3] - ax, vy = p[c * 3 + 1] - ay, vz = p[c * 3 + 2] - az;
  const n: [number, number, number] = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx], l = Math.hypot(...n);
  return l > 0 ? [n[0] / l, n[1] / l, n[2] / l] : [0, 0, 0];
}

function writeSTL(meshes: Mesh[]): Uint8Array {
  const count = meshes.reduce((n, m) => n + m.triangles.length / 3, 0), out = new Uint8Array(84 + count * 50), view = new DataView(out.buffer);
  out.set(encodeText("Binary STL"));
  view.setUint32(80, count, true);
  let at = 84;
  for (const mesh of meshes) for (let i = 0; i < mesh.triangles.length; i += 3, at += 50) {
    const [a, b, c] = mesh.triangles.slice(i, i + 3);
    normal(mesh, a, b, c).forEach((v, k) => view.setFloat32(at + k * 4, v, true));
    [a, b, c].forEach((v, k) => { for (let d = 0; d < 3; d++) view.setFloat32(at + 12 + k * 12 + d * 4, mesh.points[v * 3 + d], true); });
  }
  return out;
}
function writeOBJ(meshes: Mesh[]): string {
  const out = ["# 3D model\n"];
  let base = 1;
  for (const { name, points, triangles } of meshes) {
    out.push(`o ${name.replace(/\s+/g, "_") || "model"}\n`);
    for (let i = 0; i < points.length; i += 3) out.push(`v ${num(points[i])} ${num(points[i + 1])} ${num(points[i + 2])}\n`);
    for (let i = 0; i < triangles.length; i += 3) out.push(`f ${triangles[i] + base} ${triangles[i + 1] + base} ${triangles[i + 2] + base}\n`);
    base += points.length / 3;
  }
  return out.join("");
}
function writePLY(meshes: Mesh[]): Uint8Array {
  const points = meshes.reduce((n, m) => n + m.points.length / 3, 0), faces = meshes.reduce((n, m) => n + m.triangles.length / 3, 0), colored = meshes.some(m => m.color);
  const w = new Writer().add(`ply\nformat binary_little_endian 1.0\nelement vertex ${points}\nproperty float x\nproperty float y\nproperty float z\n${colored ? "property uchar red\nproperty uchar green\nproperty uchar blue\n" : ""}element face ${faces}\nproperty list uchar int vertex_indices\nend_header\n`);
  for (const { points: p, color = [0.8, 0.8, 0.8] } of meshes) for (let i = 0; i < p.length; i += 3) {
    w.f32(p[i]).f32(p[i + 1]).f32(p[i + 2]);
    if (colored) for (const c of color) w.u8(Math.round(c * 255));
  }
  let base = 0;
  for (const { points: p, triangles: t } of meshes) {
    for (let i = 0; i < t.length; i += 3) w.u8(3).u32(t[i] + base).u32(t[i + 1] + base).u32(t[i + 2] + base);
    base += p.length / 3;
  }
  return w.done();
}
function writeOFF(meshes: Mesh[]): string {
  const out: string[] = [], faces: string[] = [];
  let base = 0;
  for (const { points: p, triangles: t } of meshes) {
    for (let i = 0; i < p.length; i += 3) out.push(`${num(p[i])} ${num(p[i + 1])} ${num(p[i + 2])}\n`);
    for (let i = 0; i < t.length; i += 3) faces.push(`3 ${t[i] + base} ${t[i + 1] + base} ${t[i + 2] + base}\n`);
    base += p.length / 3;
  }
  return `OFF\n${out.length} ${faces.length} 0\n${out.join("")}${faces.join("")}`;
}
async function write3MF(meshes: Mesh[]): Promise<Uint8Array> {
  const color = (m: Mesh) => "#" + (m.color ?? [0.8, 0.8, 0.8]).map(c => Math.round(c * 255).toString(16).padStart(2, "0")).join("").toUpperCase();
  const colors = [...new Set(meshes.map(color))];
  const parts = [`<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">\n<resources>\n<basematerials id="1">${colors.map((c, i) => `<base name="Color ${i + 1}" displaycolor="${c}"/>`).join("")}</basematerials>\n`];
  meshes.forEach((mesh, n) => {
    const { points: p, triangles: t } = mesh;
    parts.push(`<object id="${n + 2}" type="model" name="${escapeXML(mesh.name)}" pid="1" pindex="${colors.indexOf(color(mesh))}"><mesh><vertices>\n`);
    for (let i = 0; i < p.length; i += 3) parts.push(`<vertex x="${num(p[i])}" y="${num(p[i + 1])}" z="${num(p[i + 2])}"/>\n`);
    parts.push("</vertices><triangles>\n");
    for (let i = 0; i < t.length; i += 3) parts.push(`<triangle v1="${t[i]}" v2="${t[i + 1]}" v3="${t[i + 2]}"/>\n`);
    parts.push("</triangles></mesh></object>\n");
  });
  parts.push(`</resources>\n<build>${meshes.map((_, n) => `<item objectid="${n + 2}"/>`).join("")}</build>\n</model>\n`);
  return zip([
    { name: "[Content_Types].xml", bytes: encodeText(`<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>`) },
    { name: "_rels/.rels", bytes: encodeText(`<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>`) },
    { name: "3D/3dmodel.model", bytes: encodeText(parts.join("")) }
  ]);
}
function writeGLB(meshes: Mesh[]): Uint8Array {
  const bin = new Writer(), json: any = { asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: meshes.map((_, i) => i) }], nodes: [], meshes: [], materials: [], accessors: [], bufferViews: [], buffers: [] };
  meshes.forEach((mesh, n) => {
    const corners = mesh.triangles.length, low = [Infinity, Infinity, Infinity], high = [-Infinity, -Infinity, -Infinity], start = bin.length;
    // Separate corners for each triangle keep the edges sharp
    for (const v of mesh.triangles) for (let d = 0; d < 3; d++) { const x = Math.fround(mesh.points[v * 3 + d]); low[d] = Math.min(low[d], x); high[d] = Math.max(high[d], x); bin.f32(x); }
    for (let i = 0; i < corners; i += 3) { const v = normal(mesh, mesh.triangles[i], mesh.triangles[i + 1], mesh.triangles[i + 2]); if (!v[0] && !v[1] && !v[2]) v[2] = 1; for (let k = 0; k < 3; k++) for (const x of v) bin.f32(x); }
    json.bufferViews.push({ buffer: 0, byteOffset: start, byteLength: corners * 12, target: 34962 }, { buffer: 0, byteOffset: start + corners * 12, byteLength: corners * 12, target: 34962 });
    json.accessors.push({ bufferView: n * 2, componentType: 5126, count: corners, type: "VEC3", min: low, max: high }, { bufferView: n * 2 + 1, componentType: 5126, count: corners, type: "VEC3" });
    json.materials.push({ pbrMetallicRoughness: { baseColorFactor: [...(mesh.color ?? [0.8, 0.8, 0.8]), 1], metallicFactor: 0, roughnessFactor: 0.8 }, doubleSided: true });
    json.meshes.push({ name: mesh.name, primitives: [{ attributes: { POSITION: n * 2, NORMAL: n * 2 + 1 }, material: n }] });
    json.nodes.push({ mesh: n, name: mesh.name });
  });
  json.buffers.push({ byteLength: bin.length });
  let text = encodeText(JSON.stringify(json));
  text = concat(text, new Uint8Array((4 - text.length % 4) % 4).fill(32));
  return concat(new Writer().add("glTF").u32(2).u32(28 + text.length + bin.length).u32(text.length).add("JSON").done(), text, new Writer().u32(bin.length).add("BIN\0").done(), bin.done());
}

/** A STEP solid with one flat face per triangle. It can't bring back smooth curves the mesh no longer has. */
function writeSTEP(meshes: Mesh[], name: string): string {
  if (meshes.reduce((n, m) => n + m.triangles.length / 3, 0) > 200_000) throw new Error("The model has too many triangles for a STEP file (limit: 200,000).");
  const out: string[] = [], r = (v: number) => { const s = String(+v.toPrecision(12)).replace("e", "E"); return /[.]/.test(s) ? s : s.includes("E") ? s.replace("E", ".E") : s + "."; };
  let id = 0;
  const add = (text: string) => { out.push(`#${++id}=${text};\n`); return `#${id}`; };
  const text = (s: string) => `'${s.replace(/[^\x20-\x7e]/g, "_").replace(/'/g, "''")}'`;
  const point = (x: number, y: number, z: number) => add(`CARTESIAN_POINT('',(${r(x)},${r(y)},${r(z)}))`), direction = (x: number, y: number, z: number) => add(`DIRECTION('',(${r(x)},${r(y)},${r(z)}))`);
  const app = add("APPLICATION_CONTEXT('automotive design')");
  add(`APPLICATION_PROTOCOL_DEFINITION('international standard','automotive_design',2000,${app})`);
  const product = add(`PRODUCT(${text(name)},${text(name)},'',(${add(`PRODUCT_CONTEXT('',${app},'mechanical')`)}))`);
  add(`PRODUCT_RELATED_PRODUCT_CATEGORY('part',$,(${product}))`);
  const definition = add(`PRODUCT_DEFINITION('design','',${add(`PRODUCT_DEFINITION_FORMATION('','',${product})`)},${add(`PRODUCT_DEFINITION_CONTEXT('part definition',${app},'design')`)})`);
  const shape = add(`PRODUCT_DEFINITION_SHAPE('','',${definition})`);
  const mm = add("(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.))"), radian = add("(NAMED_UNIT(*)PLANE_ANGLE_UNIT()SI_UNIT($,.RADIAN.))"), steradian = add("(NAMED_UNIT(*)SI_UNIT($,.STERADIAN.)SOLID_ANGLE_UNIT())");
  const accuracy = add(`UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.E-04),${mm},'distance_accuracy_value','')`);
  const context = add(`(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((${accuracy}))GLOBAL_UNIT_ASSIGNED_CONTEXT((${mm},${radian},${steradian}))REPRESENTATION_CONTEXT('',''))`);
  const solids: string[] = [], open: string[] = [];
  for (const mesh of meshes) {
    const { triangles: t } = mesh, weld = new Welder(empty("")), corner: string[] = [];
    const at: number[] = [];
    for (let i = 0; i < mesh.points.length; i += 3) at.push(weld.add(...[0, 1, 2].map(d => +mesh.points[i + d].toFixed(6)) as [number, number, number]));
    const p = weld.mesh.points;
    const vertex = (v: number) => corner[v] ??= add(`VERTEX_POINT('',${point(p[v * 3], p[v * 3 + 1], p[v * 3 + 2])})`);
    const edges = new Map<string, { id: string; uses: number }>(), faces: string[] = [];
    let sound = true;
    for (let i = 0; i < t.length; i += 3) {
      const face = [at[t[i]], at[t[i + 1]], at[t[i + 2]]], n = normal(weld.mesh, face[0], face[1], face[2]);
      if (!n[0] && !n[1] && !n[2]) { sound = false; continue; } // no area
      const loop = face.map((a, k) => {
        const b = face[(k + 1) % 3], key = a < b ? `${a},${b}` : `${b},${a}`, [s, e] = a < b ? [a, b] : [b, a];
        let edge = edges.get(key);
        if (!edge) {
          const d = [0, 1, 2].map(j => p[e * 3 + j] - p[s * 3 + j]), l = Math.hypot(...d);
          const line = add(`LINE('',${point(p[s * 3], p[s * 3 + 1], p[s * 3 + 2])},${add(`VECTOR('',${direction(d[0] / l, d[1] / l, d[2] / l)},1.)`)})`);
          edges.set(key, edge = { id: add(`EDGE_CURVE('',${vertex(s)},${vertex(e)},${line},.T.)`), uses: 0 });
        }
        edge.uses += a < b ? 1 : 1000;
        return add(`ORIENTED_EDGE('',*,*,${edge.id},${a < b ? ".T." : ".F."})`);
      });
      const [a, b] = face, d = [0, 1, 2].map(j => p[b * 3 + j] - p[a * 3 + j]), l = Math.hypot(...d);
      const plane = add(`PLANE('',${add(`AXIS2_PLACEMENT_3D('',${point(p[a * 3], p[a * 3 + 1], p[a * 3 + 2])},${direction(...n)},${direction(d[0] / l, d[1] / l, d[2] / l)})`)})`);
      faces.push(add(`ADVANCED_FACE('',(${add(`FACE_OUTER_BOUND('',${add(`EDGE_LOOP('',(${loop.join(",")}))`)},.T.)`)}),${plane},.T.)`));
    }
    if (!faces.length) continue;
    // Only a closed surface is a solid: every edge used once in each direction
    if (sound && [...edges.values()].every(e => e.uses === 1001)) solids.push(add(`MANIFOLD_SOLID_BREP(${text(mesh.name)},${add(`CLOSED_SHELL('',(${faces.join(",")}))`)})`));
    else open.push(add(`OPEN_SHELL('',(${faces.join(",")}))`));
  }
  const axis = add(`AXIS2_PLACEMENT_3D('',${point(0, 0, 0)},${direction(0, 0, 1)},${direction(1, 0, 0)})`);
  if (!solids.length && !open.length) throw new Error("The model has no usable surfaces.");
  const items = [...solids, ...(open.length ? [add(`SHELL_BASED_SURFACE_MODEL('',(${open.join(",")}))`)] : [])];
  const kind = !open.length ? "ADVANCED_BREP_SHAPE_REPRESENTATION" : solids.length ? "SHAPE_REPRESENTATION" : "MANIFOLD_SURFACE_SHAPE_REPRESENTATION";
  add(`SHAPE_DEFINITION_REPRESENTATION(${shape},${add(`${kind}('',(${axis},${items.join(",")}),${context})`)})`);
  return `ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION(('Faceted model converted from a triangle mesh'),'2;1');\nFILE_NAME(${text(name)},'${new Date().toISOString().slice(0, 19)}',(''),(''),'','','');\nFILE_SCHEMA(('AUTOMOTIVE_DESIGN { 1 0 10303 214 1 1 1 1 }'));\nENDSEC;\nDATA;\n${out.join("")}ENDSEC;\nEND-ISO-10303-21;\n`;
}

// ---- CAD files, read with OpenCascade ----

let occt: Promise<any> | undefined;
async function readCAD(bytes: Uint8Array, kind: string): Promise<Mesh[]> {
  const head = latin1(bytes.subarray(0, 4096));
  const known = kind === "step" ? /ISO-10303-21/ : kind === "iges" ? /^.{72}S\s*\d+/m : /DBRep_DrawableShape|CASCADE Topology/;
  if (!known.test(head)) throw new Error(`This is not a ${kind.toUpperCase()} file.`);
  occt ??= (async () => {
    // @ts-expect-error the package has no type declarations
    const [module, { default: url }] = await Promise.all([import("occt-import-js"), import("occt-import-js/dist/occt-import-js.wasm?url")]);
    return module.default({ locateFile: () => url });
  })();
  occt.catch(() => { occt = undefined; });
  const library = await occt;
  let output: any;
  try {
    const read = kind === "step" ? library.ReadStepFile : kind === "iges" ? library.ReadIgesFile : library.ReadBrepFile;
    output = read(bytes, { linearUnit: "millimeter", linearDeflectionType: "bounding_box_ratio", linearDeflection: 0.001, angularDeflection: 0.5 });
  } catch (error) {
    occt = undefined; // a crashed module can't be used again
    throw new Error(`The ${kind.toUpperCase()} file can't be read (${error instanceof Error ? error.message : "unknown error"}).`);
  }
  if (!output?.success) throw new Error(`The ${kind.toUpperCase()} file can't be read.`);
  return output.meshes.map((m: any, i: number): Mesh => {
    const weld = new Welder(empty(m.name || `part ${i + 1}`)), p = m.attributes.position.array, t = m.index.array;
    const at = Array.from({ length: p.length / 3 }, (_, k) => weld.add(Math.fround(p[k * 3]), Math.fround(p[k * 3 + 1]), Math.fround(p[k * 3 + 2])));
    for (let k = 0; k < t.length; k += 3) weld.face([at[t[k]], at[t[k + 1]], at[t[k + 2]]]);
    if (m.color) weld.mesh.color = [m.color[0], m.color[1], m.color[2]];
    return weld.mesh;
  });
}

const model = (name: string, id: string, extension: string, mime: string, direction: "from" | "to" | "both", internal = id) => format(name, id, extension, mime, "model", direction, false, internal);
const targets = (): FileFormat[] => [
  model("Stereolithography", "stl", "stl", "model/stl", "to"),
  model("3D Manufacturing Format", "3mf", "3mf", "model/3mf", "to"),
  model("Wavefront OBJ", "obj", "obj", "model/obj", "to"),
  model("GL Transmission Format Binary", "glb", "glb", "model/gltf-binary", "to"),
  model("Polygon File Format", "ply", "ply", "model/x-ply", "to"),
  model("Object File Format", "off", "off", "model/x-off", "to"),
  model("Anim8or Model", "an8", "an8", "application/x-anim8or", "to")
];
async function write(meshes: Mesh[], file: { name: string; bytes: Uint8Array }, output: FileFormat) {
  for (const { points, triangles } of meshes) {
    const count = points.length / 3;
    if (points.some(v => !Number.isFinite(v)) || triangles.some(v => !(v >= 0 && v < count))) throw new Error("The model is damaged (bad coordinates or faces).");
  }
  meshes = meshes.filter(m => m.triangles.length);
  if (!meshes.length) throw new Error("The model has no surfaces in it.");
  const writers: Record<string, () => Uint8Array | string | Promise<Uint8Array>> = {
    stl: () => writeSTL(meshes), "3mf": () => write3MF(meshes), obj: () => writeOBJ(meshes), glb: () => writeGLB(meshes), ply: () => writePLY(meshes),
    off: () => writeOFF(meshes), an8: () => writeAN8(meshes), step: () => writeSTEP(meshes, file.name.replace(/\.[^.]*$/, ""))
  };
  return result(file, output, await writers[output.internal]());
}

const readers: Record<string, (b: Uint8Array) => Mesh[] | Promise<Mesh[]>> = { stl: readSTL, obj: readOBJ, ply: readPLY, off: readOFF, "3mf": read3MF, an8: readAN8 };
export const meshHandler = defineHandler("mesh", [
  ...targets().map(f => ({ ...f, from: f.internal !== "glb" })),
  model("STEP CAD Model (faceted)", "step", "step", "model/step", "to")
], async (file, input, output) => write(await readers[input.internal](file.bytes), file, output), { maxBytes: 256 * 1024 * 1024 });

export const cadHandler = defineHandler("cad", [
  model("STEP CAD Model", "step", "step", "model/step", "from"),
  model("STEP CAD Model", "stp", "stp", "model/step", "from", "step"),
  model("IGES CAD Model", "iges", "iges", "model/iges", "from"),
  model("IGES CAD Model", "igs", "igs", "model/iges", "from", "iges"),
  model("OpenCascade Model", "brep", "brep", "model/x-brep", "from"),
  ...targets()
], async (file, input, output) => write(await readCAD(file.bytes, input.internal), file, output), { maxBytes: 100 * 1024 * 1024 });

