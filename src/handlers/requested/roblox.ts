import CommonFormats from "src/CommonFormats.ts";
import { toBase64 } from "./mime.ts";
import { decodeText, defineHandler, descendants, encodeText, escapeXML, format, parseXML, Reader, result, startsWith, zip } from "./util.ts";
import type { FileData } from "../../FormatHandler.ts";

/** Roblox models and places (upstream requests #323, #404, #516), after the format notes of the rbx-dom project. */

const LIMIT = 1024 * 1024 * 1024;

/** One LZ4 block without a frame, as Roblox stores its chunks. */
function unpackLZ4(bytes: Uint8Array, size: number): Uint8Array {
  const out = new Uint8Array(size), damaged = () => new Error("The file has a damaged part.");
  let at = 0, to = 0;
  const length = (start: number) => {
    let total = start;
    if (start === 15) for (let more = 255; more === 255; total += more) { if (at >= bytes.length) throw damaged(); more = bytes[at++]; }
    return total;
  };
  while (at < bytes.length) {
    const token = bytes[at++], literals = length(token >> 4);
    if (at + literals > bytes.length || to + literals > size) throw damaged();
    out.set(bytes.subarray(at, at + literals), to);
    at += literals; to += literals;
    if (at >= bytes.length) break;
    const back = bytes[at] | bytes[at + 1] << 8;
    at += 2;
    const copy = length(token & 15) + 4;
    if (!back || back > to || to + copy > size) throw damaged();
    for (let i = 0; i < copy; i++, to++) out[to] = out[to - back];
  }
  if (to !== size) throw damaged();
  return out;
}

interface Item { type: string; id: number; name: string; properties: string[]; children: Item[]; source?: Uint8Array }
interface Model { meta: [string, string][]; roots: Item[]; shared: Uint8Array[]; hashes: string[]; skipped: Set<string> }

// The binary form has one type for all of these; the XML form names them apart
const BINARY = new Set(["AttributesSerialize", "Tags", "PropertiesSerialize", "PropertyTransitionsSerialize", "MaterialColors", "PhysicsGrid", "SmoothGrid", "SerializedOverrides", "ChildData", "MeshData", "PhysicsData", "LODData", "CollisionGroupData", "SerializedEmulatedPolicyInfo", "HiddenServices", "VisibleServices"]);
const LINKS = new Set(["Texture", "LinkedSource", "AssetId", "PackageIdSerialize", "HoverImage", "Image", "PressedImage", "SoundId", "MeshID", "MeshId", "TextureID", "TextureId", "PantsTemplate", "ShirtTemplate", "BottomImage", "MidImage", "TopImage", "Video", "MoonTextureId", "SkyboxBk", "SkyboxDn", "SkyboxFt", "SkyboxLf", "SkyboxRt", "SkyboxUp", "SunTextureId", "CursorIcon", "AnimationId", "Graphic", "MetalnessMap", "NormalMap", "RoughnessMap", "TexturePack"]);

const f32 = (value: number) => Number.isNaN(value) ? "NAN" : Number.isFinite(value) ? String(+value.toPrecision(9)) : value > 0 ? "INF" : "-INF";
const f64 = (value: number) => Number.isNaN(value) ? "NAN" : Number.isFinite(value) ? String(value) : value > 0 ? "INF" : "-INF";
const fields = (names: string[], values: (string | number)[]) => names.map((n, i) => `<${n}>${values[i]}</${n}>`).join("");
const text = (value: string) => escapeXML(value).replace(/\r/g, "&#13;");
// Characters XML can't hold
const UNSAFE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/;

/** The 24 axis-aligned rotations that are stored as one byte: angles around X, Y and Z, applied in the order Y, X, Z. */
const TURNS: Record<number, [number, number, number]> = {
  0x02: [0, 0, 0], 0x03: [90, 0, 0], 0x05: [0, 180, 180], 0x06: [-90, 0, 0], 0x07: [0, 180, 90], 0x09: [0, 90, 90], 0x0a: [0, 0, 90], 0x0c: [0, -90, 90],
  0x0d: [-90, -90, 0], 0x0e: [0, -90, 0], 0x10: [90, -90, 0], 0x11: [0, 90, 180], 0x14: [0, 180, 0], 0x15: [-90, -180, 0], 0x17: [0, 0, 180], 0x18: [90, 180, 0],
  0x19: [0, 0, -90], 0x1b: [0, -90, -90], 0x1c: [0, -180, -90], 0x1e: [0, 90, -90], 0x1f: [90, 90, 0], 0x20: [0, 90, 0], 0x22: [-90, 90, 0], 0x23: [0, -90, 180]
};
function turn([x, y, z]: [number, number, number]): number[] {
  const [a, b, c] = [x, y, z].map(v => v * Math.PI / 180), [sx, sy, sz] = [a, b, c].map(v => Math.round(Math.sin(v))), [cx, cy, cz] = [a, b, c].map(v => Math.round(Math.cos(v)));
  return [cy * cz + sy * sx * sz, -cy * sz + sy * sx * cz, sy * cx, cx * sz, cx * cz, -sx, -sy * cz + cy * sx * sz, sy * sz + cy * sx * cz, cy * cx].map(v => v || 0);
}
const FRAME = ["X", "Y", "Z", "R00", "R01", "R02", "R10", "R11", "R12", "R20", "R21", "R22"];

/** Reads arrays the way the format stores them: all first bytes, then all second bytes, and so on. */
class Columns extends Reader {
  string(): Uint8Array { return this.take(this.u32()); }
  words(count: number): Uint32Array {
    const data = this.take(count * 4), out = new Uint32Array(count);
    for (let i = 0; i < count; i++) out[i] = data[i] << 24 | data[i + count] << 16 | data[i + 2 * count] << 8 | data[i + 3 * count];
    return out;
  }
  ints(count: number): Int32Array { return Int32Array.from(this.words(count), v => v >>> 1 ^ -(v & 1)); }
  floats(count: number): Float32Array {
    const words = this.words(count).map(v => v >>> 1 | v << 31);
    return new Float32Array(words.buffer);
  }
  longs(count: number): bigint[] {
    const data = this.take(count * 8);
    return Array.from({ length: count }, (_, i) => {
      let v = 0n;
      for (let k = 0; k < 8; k++) v = v << 8n | BigInt(data[i + k * count]);
      return BigInt.asIntN(64, v >> 1n ^ -(v & 1n));
    });
  }
  refs(count: number): number[] { let sum = 0; return Array.from(this.ints(count), v => sum += v); }
  vectors(count: number, axes: number): number[][] {
    const parts = Array.from({ length: axes }, () => this.floats(count));
    return Array.from({ length: count }, (_, i) => parts.map(p => p[i]));
  }
  frames(count: number): string[] {
    const turns = Array.from({ length: count }, () => {
      const id = this.u8();
      if (!id) return Array.from({ length: 9 }, () => this.f32());
      if (!TURNS[id]) throw new Error("The file has an unknown rotation.");
      return turn(TURNS[id]);
    });
    return this.vectors(count, 3).map((position, i) => fields(FRAME, [...position, ...turns[i]].map(f32)));
  }
}

const utf8 = new TextDecoder("utf-8", { fatal: true });
function plain(bytes: Uint8Array): string | undefined {
  try { const value = utf8.decode(bytes); return UNSAFE.test(value) ? undefined : value; } catch { return undefined; }
}
const link = (bytes: Uint8Array) => bytes.length ? `<url>${text(plain(bytes) ?? "")}</url>` : "<null></null>";

/** Writes one property of `n` items as [XML element, content]; undefined for a type XML has no form for. */
function property(r: Columns, type: number, name: string, n: number, model: Model): [string, string][] | undefined {
  const all = (tag: string, values: ArrayLike<unknown>): [string, string][] => Array.from(values, v => [tag, String(v)]);
  const each = (tag: string, read: () => string): [string, string][] => Array.from({ length: n }, () => [tag, read()]);
  const vector = (tag: string, names: string[]): [string, string][] => r.vectors(n, names.length).map(v => [tag, fields(names, v.map(f32))]);
  const ref = (id: number) => id < 0 ? "null" : `RBX${id}`;
  switch (type) {
    case 0x01: return Array.from({ length: n }, (): [string, string] => {
      const bytes = r.string(), value = plain(bytes);
      if (name === "Source" && value !== undefined) return ["ProtectedString", text(value)];
      if (BINARY.has(name) || value === undefined) return ["BinaryString", toBase64(bytes)];
      return LINKS.has(name) ? ["Content", link(bytes)] : ["string", text(value)];
    });
    case 0x02: return each("bool", () => r.u8() ? "true" : "false");
    case 0x03: return all("int", r.ints(n));
    case 0x04: return all("float", Array.from(r.floats(n), f32));
    case 0x05: return each("double", () => f64(r.f64()));
    case 0x06: { const scale = r.floats(n), offset = r.ints(n); return Array.from({ length: n }, (_, i) => ["UDim", fields(["S", "O"], [f32(scale[i]), offset[i]])]); }
    case 0x07: { const xs = r.floats(n), ys = r.floats(n), xo = r.ints(n), yo = r.ints(n); return Array.from({ length: n }, (_, i) => ["UDim2", fields(["XS", "XO", "YS", "YO"], [f32(xs[i]), xo[i], f32(ys[i]), yo[i]])]); }
    case 0x08: return each("Ray", () => ["origin", "direction"].map(part => `<${part}>${fields(["X", "Y", "Z"], [r.f32(), r.f32(), r.f32()].map(f32))}</${part}>`).join(""));
    case 0x09: return each("Faces", () => `<faces>${r.u8() & 63}</faces>`);
    case 0x0a: return each("Axes", () => `<axes>${r.u8() & 7}</axes>`);
    case 0x0b: return all("int", r.words(n));
    case 0x0c: return vector("Color3", ["R", "G", "B"]);
    case 0x0d: return vector("Vector2", ["X", "Y"]);
    case 0x0e: return vector("Vector3", ["X", "Y", "Z"]);
    case 0x10: return all("CoordinateFrame", r.frames(n));
    case 0x12: return all("token", r.words(n));
    case 0x13: return all("Ref", r.refs(n).map(ref));
    case 0x14: return each("Vector3int16", () => fields(["X", "Y", "Z"], [r.i16(), r.i16(), r.i16()]));
    case 0x15: case 0x16: return each(type === 0x15 ? "NumberSequence" : "ColorSequence", () => {
      const count = r.u32() * (type === 0x15 ? 3 : 5);
      if (count * 4 > r.left) throw new Error("The file has a damaged part.");
      let out = "";
      for (let i = 0; i < count; i++) out += f32(r.f32()) + " ";
      return out;
    });
    case 0x17: return each("NumberRange", () => `${f32(r.f32())} ${f32(r.f32())} `);
    case 0x18: return r.vectors(n, 4).map(v => ["Rect2D", `<min>${fields(["X", "Y"], v.slice(0, 2).map(f32))}</min><max>${fields(["X", "Y"], v.slice(2).map(f32))}</max>`]);
    case 0x19: return each("PhysicalProperties", () => {
      const flags = r.u8();
      if (!(flags & 1)) return "<CustomPhysics>false</CustomPhysics>";
      const names = ["Density", "Friction", "Elasticity", "FrictionWeight", "ElasticityWeight", ...flags & 2 ? ["AcousticAbsorption"] : []];
      return "<CustomPhysics>true</CustomPhysics>" + fields(names, names.map(() => f32(r.f32())));
    });
    case 0x1a: { const c = r.take(n * 3); return Array.from({ length: n }, (_, i) => ["Color3uint8", String((0xff000000 | c[i] << 16 | c[i + n] << 8 | c[i + 2 * n]) >>> 0)]); }
    case 0x1b: return all("int64", r.longs(n));
    case 0x1c: return Array.from(r.words(n), i => {
      if (!model.hashes[i]) throw new Error("The file has a damaged part.");
      return [name === "SolidMeshHolder" ? "NetAssetRef" : "SharedString", model.hashes[i]];
    });
    case 0x1e: {
      if (r.u8() !== 0x10) throw new Error("The file has a damaged part.");
      const frames = r.frames(n);
      r.skip(1);
      return frames.map(f => ["OptionalCoordinateFrame", r.u8() ? `<CFrame>${f}</CFrame>` : ""]);
    }
    case 0x1f: {
      const data = r.take(n * 16);
      return Array.from({ length: n }, (_, i) => {
        const bytes = Array.from({ length: 16 }, (_, k) => data[i + k * n].toString(16).padStart(2, "0")).join("");
        // The random part is stored as a transformed integer; XML holds the plain one, after time and index have moved behind it
        const stored = BigInt("0x" + bytes.slice(16)), random = BigInt.asUintN(64, stored >> 1n ^ -(stored & 1n));
        return ["UniqueId", random.toString(16).padStart(16, "0") + bytes.slice(8, 16) + bytes.slice(0, 8)];
      });
    }
    case 0x20: return each("Font", () => {
      const family = r.string(), weight = r.u16(), style = r.u8(), cached = r.string();
      return `<Family>${link(family)}</Family><Weight>${weight}</Weight><Style>${style ? "Italic" : "Normal"}</Style>${cached.length ? `<CachedFaceId>${link(cached)}</CachedFaceId>` : ""}`;
    });
    case 0x21: return all("SecurityCapabilities", r.longs(n));
    case 0x22: {
      // Real files store these as transformed integers, unlike other enums
      const kinds = r.ints(n), uris = Array.from({ length: Math.min(r.u32(), n) }, () => plain(r.string()) ?? ""), objects = r.refs(Math.min(r.u32(), n));
      let u = 0, o = 0;
      return Array.from(kinds, k => ["Content", k === 1 ? `<uri>${text(uris[u++] ?? "")}</uri>` : k === 2 ? `<Ref>${ref(objects[o++] ?? -1)}</Ref>` : "<null></null>"]);
    }
    case 0x23: return each("AssetContentMap", () => {
      const flags = r.u8();
      if (flags & 1 && r.string().length > 1) model.skipped.add(`${name} (stored online by Roblox)`);
      const entries: { key: string; data: string }[] = [];
      if (flags & 2) for (let count = r.u64(); count > 0; count--) entries.push({ key: plain(r.string()) ?? "", data: toBase64(r.string()) });
      return text(JSON.stringify(entries));
    });
  }
  return undefined;
}

async function readModel(bytes: Uint8Array): Promise<Model> {
  if (!startsWith(bytes, "<roblox!")) {
    throw new Error(startsWith(bytes, "<roblox") ? "This file is already in Roblox's XML form." : "This is not a Roblox model or place.");
  }
  const file = new Reader(bytes, 32), model: Model = { meta: [], roots: [], shared: [], hashes: [], skipped: new Set() };
  const classes = new Map<number, Item[]>(), items = new Map<number, Item>();
  let total = 0, tree = false;
  for (;;) {
    const kind = file.ascii(4).replace(/\0+$/, ""), packed = file.u32(), size = file.u32();
    file.skip(4);
    if ((total += size) > LIMIT) throw new Error("The file unpacks to more data than allowed.");
    let data = file.take(packed || size);
    if (kind === "END") break;
    if (packed && startsWith(data, "\x28\xb5\x2f\xfd")) {
      const { decompress } = await import("fzstd");
      try { data = decompress(data, new Uint8Array(size)); } catch { throw new Error("The file has a damaged part."); }
    } else if (packed) data = unpackLZ4(data, size);
    const r = new Columns(data);
    if (kind === "META") for (let i = r.u32(); i > 0; i--) model.meta.push([plain(r.string()) ?? "", plain(r.string()) ?? ""]);
    else if (kind === "SSTR") {
      r.skip(4);
      for (let i = r.u32(); i > 0; i--) {
        // The hash only names the string; some files leave it empty, so repeated names get a number
        const hash = toBase64(r.take(16)), at = model.hashes.length;
        model.hashes.push(model.hashes.includes(hash) || /^A+=*$/.test(hash) ? btoa(String(at).padStart(16, "0")) : hash);
        model.shared.push(r.string());
      }
    } else if (kind === "INST") {
      const id = r.u32(), type = plain(r.string()) ?? "";
      r.skip(1);
      const count = r.u32();
      if (count * 4 > r.left) throw new Error("The file has a damaged part.");
      classes.set(id, r.refs(count).map(ref => {
        const item: Item = { type, id: ref, name: type, properties: [], children: [] };
        items.set(ref, item);
        return item;
      }));
    } else if (kind === "PROP") {
      const list = classes.get(r.u32()), name = plain(r.string()) ?? "";
      if (!list) throw new Error("The file has a damaged part.");
      if (!r.left || !list.length) continue;
      const type = r.u8(), start = r.pos, values = property(r, type, name, list.length, model);
      if (!values) { model.skipped.add(name); continue; }
      const again = name === "Source" && type === 1 ? new Columns(data, start) : undefined;
      list.forEach((item, i) => {
        const [tag, value] = values[i];
        item.properties.push(`<${tag} name="${text(name)}">${value}</${tag}>`);
        if (name === "Name" && tag === "string") item.name = value.replace(/&(amp|lt|gt|quot|apos|#39);/g, (_, e) => ({ amp: "&", lt: "<", gt: ">", quot: '"' } as Record<string, string>)[e] ?? "'");
        if (again) item.source = again.string();
      });
    } else if (kind === "PRNT") {
      r.skip(1);
      const count = r.u32();
      if (count * 8 > r.left) throw new Error("The file has a damaged part.");
      const child = r.refs(count), parent = r.refs(count), seen = new Set<number>();
      child.forEach((id, i) => {
        const item = items.get(id);
        if (!item || seen.has(id)) return;
        seen.add(id);
        (items.get(parent[i])?.children ?? model.roots).push(item);
      });
      tree = true;
    }
  }
  if (!tree) throw new Error("The file has no objects.");
  return model;
}

/** Visits items from the top down without recursion; files can nest very deep. */
function walk(roots: Item[], enter: (item: Item, path: Item[]) => void, leave: (item: Item) => void = () => {}): void {
  const path: Item[] = [], stack: [Item[], number][] = [[roots, 0]];
  while (stack.length) {
    const top = stack[stack.length - 1];
    if (top[1] < top[0].length) {
      const item = top[0][top[1]++];
      enter(item, path);
      path.push(item);
      stack.push([item.children, 0]);
    } else {
      stack.pop();
      const done = path.pop();
      if (done) leave(done);
    }
  }
}

function writeXML(model: Model): Uint8Array {
  const out: string[] = [`<roblox xmlns:xmime="http://www.w3.org/2005/05/xmlmime" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="http://www.roblox.com/roblox.xsd" version="4">`];
  for (const [key, value] of model.meta) out.push(`<Meta name="${text(key)}">${text(value)}</Meta>`);
  out.push("<External>null</External>", "<External>nil</External>");
  if (model.skipped.size) out.push(`<!-- Not converted: ${[...model.skipped].join(", ").replace(/--+/g, "-")} -->`);
  walk(model.roots, item => out.push(`<Item class="${text(item.type)}" referent="RBX${item.id}">`, "<Properties>", ...item.properties, "</Properties>"), () => out.push("</Item>"));
  if (model.shared.length) out.push("<SharedStrings>", ...model.shared.map((s, i) => `<SharedString md5="${model.hashes[i]}">${toBase64(s)}</SharedString>`), "</SharedStrings>");
  out.push("</roblox>", "");
  return encodeText(out.join("\n"));
}

const ENDINGS: Record<string, string> = { Script: ".server.lua", LocalScript: ".client.lua", ModuleScript: ".lua" };
const part = (name: string) => name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim().slice(0, 80) || "_";

/** Scripts as files, in folders that follow the object tree. */
async function scripts(files: { path: string[]; type: string; source: Uint8Array }[]): Promise<Uint8Array> {
  if (!files.length) throw new Error("The file has no scripts.");
  return zip(files.map(({ path, type, source }): FileData => ({ name: path.map(part).join("/") + (ENDINGS[type] ?? ".lua"), bytes: source })));
}
function xmlScripts(bytes: Uint8Array) {
  const doc = parseXML(decodeText(bytes), "Roblox");
  if (doc.documentElement.nodeName !== "roblox") throw new Error("This is not a Roblox model or place.");
  const own = (item: Element, name: string) => [...[...item.children].find(e => e.nodeName === "Properties")?.children ?? []].find(e => e.getAttribute("name") === name);
  return descendants(doc, "Item").filter(item => ENDINGS[item.getAttribute("class") ?? ""] && own(item, "Source")).map(item => {
    const path: string[] = [];
    for (let e: Element | null = item; e?.nodeName === "Item"; e = e.parentElement) path.unshift(own(e, "Name")?.textContent || e.getAttribute("class") || "_");
    return { path, type: item.getAttribute("class")!, source: encodeText(own(item, "Source")!.textContent ?? "") };
  });
}

const kinds = [["robloxmodel", "Roblox Model", "rbxm"], ["robloxplace", "Roblox Place", "rbxl"]];
export const robloxHandlers = kinds.map(([handler, name, id]) => defineHandler(handler, [
  format(name, id, id, `application/x-roblox-${id}`, ["data", "archive"], "from"),
  format(`${name} (XML)`, `${id}x`, `${id}x`, `application/x-roblox-${id}x`, ["data", "archive"], "both", true),
  CommonFormats.ZIP.supported("zip", false, true)
], async (file, input, output) => {
  if (input.internal === `${id}x`) return result(file, output, await scripts(xmlScripts(file.bytes)));
  const model = await readModel(file.bytes);
  if (output.internal !== "zip") return result(file, output, writeXML(model));
  const found: { path: string[]; type: string; source: Uint8Array }[] = [];
  walk(model.roots, (item, path) => { if (item.source && ENDINGS[item.type]) found.push({ path: [...path.map(p => p.name), item.name], type: item.type, source: item.source }); });
  return result(file, output, await scripts(found));
}, { maxBytes: 256 * 1024 * 1024 }));
