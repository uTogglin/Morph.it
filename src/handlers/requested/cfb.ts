import { Reader } from "./util.ts";

/** Reader for Microsoft's Compound File Binary format ([MS-CFB]), the container of .msg files. */
export interface CfbEntry { name: string; children: Map<string, CfbEntry>; data(): Uint8Array }

const FREE = 0xfffffffa; // this value and above are markers, not sectors

export function readCFB(bytes: Uint8Array): CfbEntry {
  const r = new Reader(bytes);
  if (bytes.length < 512 || r.u32() !== 0xe011cfd0 || r.u32() !== 0xe11ab1a1) throw new Error("This is not an Outlook message file.");
  r.seek(30);
  const size = 1 << r.u16(), miniSize = 1 << r.u16();
  if (![512, 4096].includes(size) || miniSize !== 64) throw new Error("The file is damaged (bad header).");
  r.seek(48);
  const firstDir = r.u32(); r.skip(4);
  const cutoff = r.u32(), firstMiniFat = r.u32(); r.skip(4);
  let difat = r.u32(); r.skip(4);
  const limit = Math.ceil(bytes.length / size);
  const sector = (n: number) => {
    const at = (n + 1) * size;
    if (at >= bytes.length) throw new Error("The file is damaged or cut off.");
    return bytes.subarray(at, Math.min(at + size, bytes.length));
  };
  const words = (data: Uint8Array) => { const s = new Reader(data), out: number[] = []; while (s.left >= 4) out.push(s.u32()); return out; };

  const fatSectors: number[] = [];
  for (let i = 0; i < 109; i++) { const n = r.u32(); if (n < FREE) fatSectors.push(n); }
  for (let steps = 0; difat < FREE; steps++) {
    if (steps > limit) throw new Error("The file is damaged (endless table).");
    const list = words(sector(difat));
    difat = list.pop()!;
    fatSectors.push(...list.filter(n => n < FREE));
  }
  if (fatSectors.length > limit) throw new Error("The file is damaged (bad table).");
  const fat = fatSectors.flatMap(n => words(sector(n)));

  /** Joins a chain of sectors, stopping at damaged or circular links. */
  const chain = (start: number, table: number[], get: (n: number) => Uint8Array, unit: number, length?: number): Uint8Array => {
    const parts: Uint8Array[] = [];
    for (let n = start; n < FREE; n = table[n] ?? FREE) {
      parts.push(get(n));
      if (parts.length > table.length) throw new Error("The file is damaged (endless chain).");
    }
    const out = new Uint8Array(parts.length * unit);
    parts.forEach((part, i) => out.set(part, i * unit));
    if (length !== undefined && length > out.length) throw new Error("The file is damaged or cut off.");
    return length === undefined ? out : out.subarray(0, length);
  };

  const directory = chain(firstDir, fat, sector, size);
  const count = Math.floor(directory.length / 128);
  if (!count) throw new Error("The file is damaged (no directory).");
  const at = (i: number) => {
    const d = new Reader(directory, i * 128), name = d.take(64), nameLength = d.u16(), type = d.u8();
    d.skip(1);
    const left = d.u32(), right = d.u32(), child = d.u32();
    d.skip(36);
    return { name: new TextDecoder("utf-16le").decode(name.subarray(0, Math.max(0, Math.min(64, nameLength) - 2))), type, left, right, child, start: d.u32(), size: d.u32() };
  };
  const root = at(0);
  const miniFat = words(chain(firstMiniFat, fat, sector, size));
  const miniStream = chain(root.start, fat, sector, size);
  const mini = (n: number) => {
    if ((n + 1) * 64 > miniStream.length) throw new Error("The file is damaged or cut off.");
    return miniStream.subarray(n * 64, (n + 1) * 64);
  };

  const seen = new Set<number>();
  const build = (index: number): CfbEntry => {
    const item = at(index), entry: CfbEntry = {
      name: item.name, children: new Map(),
      data: () => item.size === 0 ? new Uint8Array(0)
        : item.size < cutoff ? chain(item.start, miniFat, mini, 64, item.size) : chain(item.start, fat, sector, size, item.size)
    };
    const stack = item.type === 2 ? [] : [item.child];
    while (stack.length) {
      const n = stack.pop()!;
      if (n >= count || seen.has(n)) continue;
      seen.add(n);
      const node = at(n);
      stack.push(node.left, node.right);
      const child = build(n);
      entry.children.set(child.name, child);
    }
    return entry;
  };
  seen.add(0);
  return build(0);
}
