import type { Mesh } from "./mesh.ts";
import { latin1 } from "./util.ts";

/** Anim8or models (upstream request #821), from the published file description. */

type Token = string | number | Chunk;
interface Chunk { id: string; items: Token[] }
type Vector = [number, number, number];

function parse(text: string): Chunk {
  const root: Chunk = { id: "", items: [] }, stack = [root];
  const tokens = /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"((?:[^"\\]|\\.)*)"|([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)|([A-Za-z_][\w-]*)|([{}()])|\S/g;
  let word: string | null = null;
  for (const m of text.matchAll(tokens)) {
    const top = stack[stack.length - 1];
    if (m[4] === "{") {
      if (word === null || stack.length > 200) throw new Error("This is not a valid Anim8or file.");
      const chunk: Chunk = { id: word, items: [] };
      top.items.push(chunk);
      stack.push(chunk);
    } else if (m[4] === "}") {
      if (stack.length === 1) throw new Error("This is not a valid Anim8or file.");
      stack.pop();
    } else if (m[1] !== undefined) top.items.push(m[1]);
    else if (m[2] !== undefined) top.items.push(+m[2]);
    word = m[3] ?? null;
  }
  if (stack.length > 1) throw new Error("The Anim8or file is cut off.");
  return root;
}

const chunks = (chunk: Chunk, id?: string) => chunk.items.filter((t): t is Chunk => typeof t === "object" && (!id || t.id === id));
const numbers = (chunk?: Chunk) => (chunk?.items ?? []).filter((t): t is number => typeof t === "number");
const child = (chunk: Chunk, id: string) => chunks(chunk, id)[0];
const label = (chunk: Chunk) => String(child(chunk, "name")?.items[0] ?? chunk.items.find(t => typeof t === "string") ?? chunk.id);
const limit = (value: number | undefined, fallback: number, low: number, high: number) => Math.round(Math.min(high, Math.max(low, value ?? fallback)));

function shape(chunk: Chunk): { points: Vector[]; faces: number[][] } | null {
  const points: Vector[] = [], faces: number[][] = [];
  switch (chunk.id) {
    case "mesh": case "subdivision": {
      const p = numbers(child(chunk, "points")), f = numbers(child(chunk, "faces"));
      for (let i = 0; i + 2 < p.length; i += 3) points.push([p[i], p[i + 1], p[i + 2]]);
      for (let i = 0; i + 3 < f.length;) {
        const count = f[i], step = 1 + (f[i + 1] & 2 ? 1 : 0) + (f[i + 1] & 4 ? 1 : 0);
        i += 4;
        if (count < 3 || i + count * step > f.length) throw new Error("The Anim8or file has a damaged face list.");
        faces.push(Array.from({ length: count }, (_, k) => f[i + k * step]));
        i += count * step;
      }
      return { points, faces };
    }
    case "cube": {
      const [x = 1, y = 1, z = 1] = numbers(child(chunk, "scale"));
      for (let i = 0; i < 8; i++) points.push([(i & 1 ? x : -x) / 2, (i & 2 ? y : -y) / 2, (i & 4 ? z : -z) / 2]);
      faces.push([0, 1, 3, 2], [4, 6, 7, 5], [0, 4, 5, 1], [2, 3, 7, 6], [0, 2, 6, 4], [1, 5, 7, 3]);
      return { points, faces };
    }
    case "cylinder": {
      const length = numbers(child(chunk, "length"))[0] ?? 1, start = numbers(child(chunk, "diameter"))[0] ?? 1;
      const end = numbers(child(chunk, "topdiameter"))[0] ?? start, around = limit(numbers(child(chunk, "longlat"))[0], 12, 3, 100);
      const along = limit(numbers(child(chunk, "longlat"))[1], 8, 1, 100);
      for (let j = 0; j <= along; j++) for (let i = 0; i < around; i++) {
        const a = i * 2 * Math.PI / around, r = (end * j / along + start * (1 - j / along)) / 2;
        points.push([Math.cos(a) * r, j / along * length, -Math.sin(a) * r]);
      }
      for (let j = 0; j < along; j++) for (let i = 0; i < around; i++) {
        const n = (i + 1) % around, k = j * around;
        faces.push([k + i, k + around + i, k + around + n, k + n]);
      }
      if (child(chunk, "capstart") && start > 0) faces.push(Array.from({ length: around }, (_, i) => i));
      if (child(chunk, "capend") && end > 0) faces.push(Array.from({ length: around }, (_, i) => along * around + around - 1 - i));
      return { points, faces };
    }
    case "sphere": {
      const r = (numbers(child(chunk, "diameter"))[0] ?? 1) / 2, geodesic = numbers(child(chunk, "geodesic"))[0];
      if (geodesic !== undefined) {
        const n = limit(geodesic, 1, 1, 32);
        const corners: Vector[] = [[0, 1, 0], [1, 0, 0], [0, 0, -1], [-1, 0, 0], [0, 0, 1], [0, -1, 0]];
        for (const [a, b, c] of [[0, 1, 2], [0, 2, 3], [0, 3, 4], [0, 4, 1], [5, 2, 1], [5, 3, 2], [5, 4, 3], [5, 1, 4]]) {
          const base = points.length, id = (i: number, j: number) => base + i * (i + 1) / 2 + j;
          for (let i = 0; i <= n; i++) for (let j = 0; j <= i; j++) {
            const p = [0, 1, 2].map(k => corners[a][k] * (n - i) + corners[b][k] * (i - j) + corners[c][k] * j), l = Math.hypot(...p);
            points.push([p[0] / l * r, p[1] / l * r, p[2] / l * r]);
          }
          for (let i = 0; i < n; i++) for (let j = 0; j <= i; j++) {
            faces.push([id(i, j), id(i + 1, j + 1), id(i + 1, j)]);
            if (j < i) faces.push([id(i, j), id(i, j + 1), id(i + 1, j + 1)]);
          }
        }
        return { points, faces };
      }
      const around = limit(numbers(child(chunk, "longlat"))[0], 12, 3, 100), down = limit(numbers(child(chunk, "longlat"))[1], 8, 2, 100);
      for (let j = 0; j <= down; j++) for (let i = 0; i < around; i++) {
        const a = i * 2 * Math.PI / around, b = j * Math.PI / down;
        points.push([Math.cos(a) * Math.sin(b) * r, -Math.cos(b) * r, -Math.sin(a) * Math.sin(b) * r]);
      }
      for (let j = 0; j < down; j++) for (let i = 0; i < around; i++) {
        const n = (i + 1) % around, k = j * around;
        const face = [k + i, k + around + i, k + around + n, k + n];
        faces.push(j === 0 ? [face[0], face[1], face[2]] : j === down - 1 ? [face[0], face[1], face[3]] : face);
      }
      return { points, faces };
    }
  }
  return null;
}

/** Every component of every object, at its place in the object. */
export function readAN8(bytes: Uint8Array): Mesh[] {
  const root = parse(latin1(bytes)), meshes: Mesh[] = [];
  if (!chunks(root).some(c => /^(header|object|material|environment|texture|figure|scene|description)$/.test(c.id))) throw new Error("This is not an Anim8or file.");
  const walk = (chunk: Chunk, place: (p: Vector) => Vector, depth: number) => {
    const base = child(chunk, "base");
    const [ox = 0, oy = 0, oz = 0] = numbers(base && child(base, "origin")), [qx = 0, qy = 0, qz = 0, qw = 1] = numbers(base && child(base, "orientation"));
    const move = ([x, y, z]: Vector): Vector => {
      // Rotation by a unit quaternion: v + 2w(q × v) + 2q × (q × v)
      const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x);
      return place([x + qw * tx + qy * tz - qz * ty + ox, y + qw * ty + qz * tx - qx * tz + oy, z + qw * tz + qx * ty - qy * tx + oz]);
    };
    if (chunk.id === "group") {
      if (depth < 50) for (const part of chunks(chunk)) walk(part, move, depth + 1);
      return;
    }
    const built = shape(chunk);
    if (!built?.faces.length) return;
    const mesh: Mesh = { name: label(chunk), points: built.points.flatMap(move), triangles: [] };
    for (const face of built.faces) {
      if (face.some(i => !(i >= 0 && i < built.points.length))) throw new Error("The Anim8or file has a damaged face list.");
      // Anim8or lists corners clockwise
      for (let i = 2; i < face.length; i++) mesh.triangles.push(face[0], face[i], face[i - 1]);
    }
    meshes.push(mesh);
  };
  for (const object of chunks(root, "object")) for (const part of chunks(object)) walk(part, p => p, 0);
  return meshes;
}

export function writeAN8(meshes: Mesh[]): string {
  const n = (v: number) => String(+v.toFixed(5)), clean = (s: string) => s.replace(/["\\\r\n]/g, "_").slice(0, 60);
  let out = `header {\n  version { "1.00" }\n  build { "2017.5.29" }\n}\nobject { "object01"\n`;
  for (const mesh of meshes) {
    out += `  mesh {\n    name { "${clean(mesh.name)}" }\n    base {\n      origin { (0 0 0) }\n    }\n    material { " -- default --" }\n    smoothangle { 45 }\n    materiallist {\n      materialname { " -- default --" }\n    }\n    points {\n`;
    const points: string[] = [], faces: string[] = [], { points: p, triangles: t } = mesh;
    for (let i = 0; i < p.length; i += 3) points.push(`      (${n(p[i])} ${n(p[i + 1])} ${n(p[i + 2])})\n`);
    for (let i = 0; i < t.length; i += 3) faces.push(`      3 0 0 -1 ( (${t[i]}) (${t[i + 2]}) (${t[i + 1]}) )\n`);
    out += points.join("") + "    }\n    faces {\n" + faces.join("") + "    }\n  }\n";
  }
  return out + "}\n";
}
