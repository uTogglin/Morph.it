/**
 * The site's colours for the full image editor. It draws itself on a canvas, so css can't reach it, and
 * its own themes have a fixed accent. What it can do from here: its plain dark and light theme, set
 * through the bridge. What it can't: any accent, and exactly our black. For those, the colours of that
 * theme are exchanged on their way to the graphics card, in the shapes and letters of the interface.
 * The picture goes another way and is never touched. If the editor changes how it draws, nothing is
 * exchanged and it simply keeps its own colours.
 */
import { accentAt, look } from "./ui/look.ts";

type Rgb = readonly [number, number, number];

/** Its "Studio" theme, dark and light: name of our colour, and the one it uses */
const DARK: [ours: string, theirs: Rgb][] = [
  ["bar", [20, 20, 21]], ["table", [14, 14, 15]], ["bar", [17, 17, 18]], ["card", [26, 26, 28]], ["line", [40, 40, 44]],
  ["field", [35, 35, 38]], ["edge", [52, 52, 57]], ["hover", [44, 44, 48]], ["pressed", [56, 56, 62]], ["line", [38, 38, 42]],
  ["text", [236, 236, 240]], ["quiet", [150, 150, 158]], ["faint", [96, 96, 104]], ["icon", [196, 196, 204]],
  ["accent", [139, 124, 246]], ["mark", [160, 148, 255]], ["accentText", [214, 208, 255]],
  ["main", [246, 246, 248]], ["onMain", [20, 20, 24]],
];
const LIGHT: typeof DARK = [
  ["bar", [246, 246, 248]], ["table", [226, 226, 230]], ["bar", [240, 240, 243]], ["card", [252, 252, 253]], ["line", [222, 222, 228]],
  ["field", [242, 242, 245]], ["edge", [214, 214, 220]], ["hover", [232, 232, 237]], ["pressed", [220, 220, 226]], ["line", [226, 226, 232]],
  ["text", [24, 24, 28]], ["quiet", [96, 96, 106]], ["faint", [150, 150, 160]], ["icon", [60, 60, 68]],
  ["accent", [108, 92, 231]], ["accentText", [80, 64, 200]],
  ["main", [20, 20, 24]], ["onMain", [250, 250, 252]],
];

function parse(colour: string): Rgb {
  const n = parseInt(colour.replace("#", ""), 16);
  return [n >> 16, n >> 8 & 255, n & 255];
}
const between = (a: Rgb, b: Rgb, part: number) => a.map((v, i) => Math.round(v + (b[i] - v) * part)) as unknown as Rgb;

/** Our colours for the background and accent chosen now */
function ours(): Record<string, Rgb> {
  const css = getComputedStyle(document.documentElement);
  const get = (name: string) => parse(css.getPropertyValue(name).trim());
  const light = look.theme === "light", ink = get("--ink"), quiet = get("--q"), dark = get("--t2");
  return {
    bar: get("--t1"), table: dark, card: get("--sheet"), line: get("--ln"), edge: between(get("--btnln"), get("--pen"), .35),
    field: light ? [255, 255, 255] : get("--btn"), hover: get("--btnh"), pressed: get("--btnln"),
    text: ink, quiet, faint: between(quiet, get("--t1"), .12), icon: between(quiet, ink, .6),
    // Ticks on it are always white and it lies on black as well, so it has to stand out from both
    accent: parse(light ? css.getPropertyValue("--r").trim() : accentAt(.62, 1)), mark: get("--r"),
    accentText: light ? get("--r") : parse(accentAt(.88, .5)), main: get("--lit"), onMain: get("--onlit"),
  };
}

/** Starts exchanging colours in the editor's frame. Call `refresh` after the look changed. */
export function dressEditor(frame: Window) {
  /** From a colour as it is sent (r, g, b times alpha, and alpha) to the one to send instead */
  const known = new Map<number, number>();
  let table: [from: Rgb, to: Rgb][] = [];

  const refresh = () => {
    const mine = ours();
    table = (look.theme === "light" ? LIGHT : DARK).map(([name, from]) => [from, mine[name]]);
    known.clear();
  };

  const exchanged = (c: number): number => {
    const a = c >>> 24;
    if (!a) return c;
    // Rounding loses more the fainter it is; very faint colours could be anything
    const off = a === 255 ? 0 : a < 24 ? -1 : 255 / a * .6 + .5;
    const r = (c & 255) * 255 / a, g = (c >>> 8 & 255) * 255 / a, b = (c >>> 16 & 255) * 255 / a;
    for (const [f, t] of table) {
      if (Math.abs(r - f[0]) <= off && Math.abs(g - f[1]) <= off && Math.abs(b - f[2]) <= off) {
        const part = (v: number) => Math.round(v * a / 255);
        return (a << 24 | part(t[2]) << 16 | part(t[1]) << 8 | part(t[0])) >>> 0;
      }
    }
    return c;
  };

  /** Corners of triangles: x, y, u, v as 32-bit fractions, then the colour */
  const paint = (bytes: Uint8Array): Uint8Array => {
    const copy = bytes.slice(), words = new Uint32Array(copy.buffer);
    for (let i = 4; i < words.length; i += 5) {
      const c = words[i];
      let to = known.get(c);
      if (to === undefined) {
        to = exchanged(c);
        if (known.size < 20_000) known.set(c, to);
      }
      words[i] = to;
    }
    return copy;
  };

  const own = frame as unknown as { GPUQueue?: { prototype: any }; WebGL2RenderingContext?: { prototype: any } };
  const queue = own.GPUQueue?.prototype;
  if (queue) {
    const write = queue.writeBuffer;
    queue.writeBuffer = function (buffer: { label: string }, offset: number, data: ArrayBuffer | ArrayBufferView, from?: number, size?: number) {
      if (buffer.label !== "egui_vertex_buffer") return write.apply(this, arguments);
      const all = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
      const unit = ArrayBuffer.isView(data) ? (data as Uint8Array).BYTES_PER_ELEMENT ?? 1 : 1;
      const start = (from ?? 0) * unit, part = all.subarray(start, size === undefined ? undefined : start + size * unit);
      return part.length % 20 ? write.apply(this, arguments) : write.call(this, buffer, offset, paint(part));
    };
  }
  // Without WebGPU buffers have no names, so what is sent has to look like corners of the interface
  const gl = own.WebGL2RenderingContext?.prototype;
  if (gl) {
    const COPY_WRITE_BUFFER = 0x8f37, write = gl.bufferSubData;
    gl.bufferSubData = function (target: number, offset: number, data: ArrayBufferView, from?: number, size?: number) {
      if (target !== COPY_WRITE_BUFFER || !ArrayBuffer.isView(data)) return write.apply(this, arguments);
      const part = new Uint8Array(data.buffer, data.byteOffset + (from ?? 0), size || data.byteLength - (from ?? 0));
      return part.length % 20 || !isInterface(part) ? write.apply(this, arguments) : write.call(this, target, offset, paint(part));
    };
  }
  refresh();
  return { refresh };
}

function isInterface(bytes: Uint8Array): boolean {
  const count = bytes.length / 20, data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (count < 3) return false;
  for (let n = 0; n < 60; n++) {
    const at = Math.floor(n * count / 60) * 20, u = data.getFloat32(at + 8, true), v = data.getFloat32(at + 12, true), a = data.getUint8(at + 19);
    if (!(u >= 0 && u <= 1 && v >= 0 && v <= 1)) return false;
    for (let c = 16; c < 19; c++) if (data.getUint8(at + c) > a) return false;
  }
  return true;
}
