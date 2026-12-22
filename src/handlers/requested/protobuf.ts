import { concat } from "./util.ts";

/** Minimal Protocol Buffers wire format. Numbers above 2^53 lose precision. */

export interface Field { id: number; wire: number; value: number; bytes: Uint8Array }

const bad = () => new Error("The file is damaged or cut off.");
export function readVarint(bytes: Uint8Array, at: { pos: number }): number {
  let value = 0, scale = 1;
  for (let i = 0; i < 10; i++) {
    if (at.pos >= bytes.length) throw bad();
    const b = bytes[at.pos++];
    value += (b & 127) * scale;
    if (b < 128) return value;
    scale *= 128;
  }
  throw bad();
}
export const zigzag = (n: number): number => n % 2 ? -(n + 1) / 2 : n / 2;

const none = new Uint8Array();
export function* fields(bytes: Uint8Array): Generator<Field> {
  const at = { pos: 0 };
  while (at.pos < bytes.length) {
    const key = readVarint(bytes, at), id = Math.floor(key / 8), wire = key % 8;
    if (!id) throw bad();
    if (wire === 0) yield { id, wire, value: readVarint(bytes, at), bytes: none };
    else {
      const size = wire === 2 ? readVarint(bytes, at) : wire === 1 ? 8 : wire === 5 ? 4 : -1;
      if (size < 0 || at.pos + size > bytes.length) throw bad();
      yield { id, wire, value: 0, bytes: bytes.subarray(at.pos, at.pos += size) };
    }
  }
}
export function packed(bytes: Uint8Array): number[] {
  const at = { pos: 0 }, out: number[] = [];
  while (at.pos < bytes.length) out.push(readVarint(bytes, at));
  return out;
}

export function varint(value: number): Uint8Array {
  const out: number[] = [];
  while (value > 127) { out.push(value % 128 | 128); value = Math.floor(value / 128); }
  out.push(value);
  return Uint8Array.from(out);
}
export const bytesField = (id: number, data: Uint8Array) => concat(varint(id * 8 + 2), varint(data.length), data);
export const numberField = (id: number, value: number) => concat(varint(id * 8), varint(value));
