import { concat, fromLatin1, latin1, Reader, writeWav, type Sound } from "./util.ts";

/**
 * Wwise .wem audio (upstream request #784): PCM, IMA ADPCM, PtADPCM and Vorbis.
 * The Vorbis part is a port of ww2ogg, and wwise-codebooks.bin comes with it:
 *
 * Copyright (c) 2002, Xiph.org Foundation
 * Copyright (c) 2009-2016, Adam Gashlin
 *
 * Redistribution and use in source and binary forms, with or without modification, are permitted provided that the
 * following conditions are met:
 * - Redistributions of source code must retain the above copyright notice, this list of conditions and the following
 *   disclaimer.
 * - Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following
 *   disclaimer in the documentation and/or other materials provided with the distribution.
 * - Neither the name of the Xiph.org Foundation nor the names of its contributors may be used to endorse or promote
 *   products derived from this software without specific prior written permission.
 *
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES,
 * INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
 * DISCLAIMED. IN NO EVENT SHALL THE FOUNDATION OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL,
 * EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS
 * OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
 * CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
 * SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
 */

const damaged = () => new Error("The WEM file is damaged or uses an unknown layout.");

class BitReader {
  at = 0;
  constructor(readonly bytes: Uint8Array) {}
  read(count: number): number {
    if (this.at + count > this.bytes.length * 8) throw damaged();
    let value = 0;
    for (let i = 0; i < count; i++, this.at++) value += (this.bytes[this.at >> 3] >> (this.at & 7) & 1) * 2 ** i;
    return value;
  }
}
class BitWriter {
  bytes: number[] = [];
  at = 0;
  write(value: number, count: number): number {
    for (let i = 0; i < count; i++, this.at++) {
      if (!(this.at & 7)) this.bytes.push(0);
      if (Math.floor(value / 2 ** i) % 2) this.bytes[this.bytes.length - 1] |= 1 << (this.at & 7);
    }
    return value;
  }
  text(s: string) { for (const c of s) this.write(c.charCodeAt(0), 8); }
  done() { return Uint8Array.from(this.bytes); }
}
const ilog = (v: number) => v > 0 ? 32 - Math.clz32(v) : 0;

let library: Promise<Uint8Array> | undefined;
const loadLibrary = () => {
  library ??= import("./wwise-codebooks.bin?url").then(m => fetch(m.default)).then(r => { if (!r.ok) throw new Error("The Vorbis tables could not be loaded."); return r.arrayBuffer(); }).then(b => new Uint8Array(b));
  library.catch(() => { library = undefined; });
  return library;
};
function codebook(all: Uint8Array, id: number): Uint8Array {
  const view = new DataView(all.buffer, all.byteOffset, all.length), table = view.getUint32(all.length - 4, true), count = (all.length - table) / 4 - 1;
  if (id >= count) throw damaged();
  return all.subarray(view.getUint32(table + id * 4, true), id + 1 === count ? table : view.getUint32(table + id * 4 + 4, true));
}

/** Expands a shortened codebook to the one Vorbis defines. */
function rebuild(from: BitReader, to: BitWriter) {
  const copy = (n: number) => to.write(from.read(n), n);
  const dimensions = from.read(4), entries = from.read(14);
  to.write(0x564342, 24); to.write(dimensions, 16); to.write(entries, 24);
  if (copy(1)) {
    copy(5);
    let current = 0;
    while (current < entries) current += copy(ilog(entries - current));
    if (current > entries) throw damaged();
  } else {
    const size = from.read(3), sparse = copy(1);
    if (!size || size > 5) throw damaged();
    for (let i = 0; i < entries; i++) if (!sparse || copy(1)) to.write(from.read(size), 5);
  }
  const lookup = to.write(from.read(1), 4);
  if (!dimensions) throw damaged();
  if (lookup) {
    copy(32); copy(32);
    const bits = copy(4) + 1;
    copy(1);
    let values = Math.max(0, Math.floor(entries ** (1 / dimensions)) - 1);
    while ((values + 1) ** dimensions <= entries) values++;
    for (let i = 0; i < values; i++) copy(bits);
  }
}

const CRC = Uint32Array.from({ length: 256 }, (_, i) => { let c = i << 24; for (let k = 0; k < 8; k++) c = c & 0x80000000 ? c << 1 ^ 0x04c11db7 : c << 1; return c >>> 0; });
/** One Ogg page for each packet. */
function page(packet: Uint8Array, granule: number, sequence: number, flags: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let at = 0, first = true; first || at <= packet.length; first = false) {
    const size = Math.min(packet.length - at, 255 * 255), ends = size < 255 * 255, laces = ends ? Math.floor(size / 255) + 1 : 255;
    const head = new Uint8Array(27 + laces).fill(255, 27), view = new DataView(head.buffer);
    head.set(fromLatin1("OggS"));
    head[5] = (flags & (ends ? 6 : 2)) | (first ? 0 : 1);
    if (ends) { view.setBigUint64(6, BigInt(granule), true); head[26 + laces] = size % 255; } else view.setBigInt64(6, -1n, true);
    view.setUint32(14, 1, true); view.setUint32(18, sequence + out.length, true);
    head[26] = laces;
    const data = concat(head, packet.subarray(at, at + size));
    let crc = 0;
    for (const b of data) crc = (crc << 8 ^ CRC[crc >>> 24 ^ b]) >>> 0;
    new DataView(data.buffer).setUint32(22, crc, true);
    out.push(data);
    at += size;
    if (ends) break;
  }
  return out;
}

async function toOgg(bytes: Uint8Array, little: boolean, chunks: Map<string, Uint8Array>): Promise<Uint8Array> {
  const fmt = new Reader(chunks.get("fmt ")!, 0, little), data = chunks.get("data")!;
  fmt.skip(2);
  const channels = fmt.u16(), rate = fmt.u32(), average = fmt.u32();
  const own = chunks.get("vorb"), size = own ? own.length : -1, vorb = new Reader(own ?? chunks.get("fmt ")!.subarray(0x18), 0, little);
  if (!channels || channels > 8 || (!own && chunks.get("fmt ")!.length !== 0x42) || ![-1, 0x28, 0x2a, 0x2c, 0x32, 0x34].includes(size)) throw damaged();
  const samples = vorb.u32(), short = size === -1 || size === 0x2a;
  let modified = false;
  if (short) modified = ![0x4a, 0x4b, 0x69, 0x70].includes(vorb.u32());
  vorb.seek(short ? 0x10 : 0x18);
  const setupAt = vorb.u32(), audioAt = vorb.u32(), triad = size === 0x28 || size === 0x2c, header = triad ? 8 : short ? 2 : 6;
  let block0 = 0, block1 = 0;
  if (!triad) { vorb.seek(short ? 0x28 : 0x30); block0 = vorb.u8(); block1 = vorb.u8(); }
  if (setupAt > data.length || audioAt > data.length) throw damaged();
  const packet = (at: number) => {
    const r = new Reader(data, at, little), length = triad ? r.u32() : r.u16();
    r.skip(header - (triad ? 4 : 2));
    return { bytes: r.take(length), next: r.pos };
  };
  const packets: Uint8Array[] = [], flags: number[] = [];
  let modeBits = 0;


  if (triad) {
    let at = setupAt;
    for (let i = 0; i < 3; i++) { const p = packet(at); if (p.bytes[0] !== i * 2 + 1 || latin1(p.bytes.subarray(1, 7)) !== "vorbis") throw damaged(); packets.push(p.bytes); at = p.next; }
    block0 = packets[0][28] & 15; block1 = packets[0][28] >> 4;
    // The modes are at the very end: 41 bits each, after a 6-bit count
    const setup = packets[2], bit = (i: number) => setup[i >> 3] >> (i & 7) & 1;
    let end = setup.length * 8 - 1;
    while (end > 0 && !bit(end)) end--;
    const zeros = (from: number) => { for (let i = 0; i < 32; i++) if (bit(from + i)) return false; return true; };
    for (let count = 1; count <= 64 && end - count * 41 - 6 > 0 && zeros(end - count * 41 + 1); count++) {
      let n = 0;
      for (let i = 0; i < 6; i++) n |= bit(end - count * 41 - 6 + i) << i;
      if (n + 1 === count) { flags.length = 0; for (let i = 0; i < count; i++) flags.push(bit(end - (count - i) * 41)); }
    }
    if (!flags.length) throw damaged();
  } else {
    const id = new BitWriter();
    id.write(1, 8); id.text("vorbis"); id.write(0, 32); id.write(channels, 8); id.write(rate, 32); id.write(0, 32); id.write(average * 8, 32); id.write(0, 32); id.write(block0, 4); id.write(block1, 4); id.write(1, 1);
    const comment = new BitWriter(), vendor = "Wwise";
    comment.write(3, 8); comment.text("vorbis"); comment.write(vendor.length, 32); comment.text(vendor); comment.write(0, 32); comment.write(1, 1);
    packets.push(id.done(), comment.done());

    const source = packet(setupAt).bytes, make = async (kind: "library" | "inline") => {
      const from = new BitReader(source), to = new BitWriter(), copy = (n: number) => to.write(from.read(n), n), check = (v: number, n: number) => { if (v >= n) throw damaged(); };
      const tables = kind === "library" ? await loadLibrary() : null;
      flags.length = 0;
      to.write(5, 8); to.text("vorbis");
      const books = copy(8) + 1;
      for (let i = 0; i < books; i++) if (tables) rebuild(new BitReader(codebook(tables, from.read(10))), to); else rebuild(from, to);
      to.write(0, 6); to.write(0, 16);

      const floors = copy(6) + 1;
      for (let i = 0; i < floors; i++) {
        to.write(1, 16);
        const classes = Array.from({ length: copy(5) }, () => copy(4)), sizes: number[] = [];
        for (let j = 0; j <= Math.max(0, ...classes); j++) {
          sizes.push(copy(3) + 1);
          const subclasses = copy(2);
          if (subclasses) check(copy(8), books);
          for (let k = 0; k < 1 << subclasses; k++) check(copy(8) - 1, books);
        }
        copy(2);
        const range = copy(4);
        for (const c of classes) for (let k = 0; k < sizes[c]; k++) copy(range);
      }
      const residues = copy(6) + 1;
      for (let i = 0; i < residues; i++) {
        check(to.write(from.read(2), 16), 3);
        copy(24); copy(24); copy(24);
        const count = copy(6) + 1, cascade: number[] = [];
        check(copy(8), books);
        for (let j = 0; j < count; j++) { const low = copy(3); cascade.push(copy(1) ? copy(5) * 8 + low : low); }
        for (const c of cascade) for (let k = 0; k < 8; k++) if (c >> k & 1) check(copy(8), books);
      }
      const mappings = copy(6) + 1;
      for (let i = 0; i < mappings; i++) {
        to.write(0, 16);
        const submaps = copy(1) ? copy(4) + 1 : 1;
        if (copy(1)) for (let n = copy(8) + 1; n--;) { const magnitude = copy(ilog(channels - 1)), angle = copy(ilog(channels - 1)); check(magnitude, channels); check(angle, channels); if (magnitude === angle) throw damaged(); }
        if (copy(2)) throw damaged();
        if (submaps > 1) for (let j = 0; j < channels; j++) check(copy(4), submaps);
        for (let j = 0; j < submaps; j++) { copy(8); check(copy(8), floors); check(copy(8), residues); }
      }
      const modes = copy(6) + 1;
      for (let i = 0; i < modes; i++) { flags.push(copy(1)); to.write(0, 16); to.write(0, 16); check(copy(8), mappings); }
      to.write(1, 1);
      if (Math.ceil(from.at / 8) !== source.length) throw damaged();
      return to.done();
    };
    // Files don't say which kind of codebooks they use, but the wrong kind never fits exactly
    let setup: Uint8Array | null = null;
    for (const kind of ["library", "inline"] as const) try { setup = await make(kind); break; } catch (error) { if (kind === "inline") throw error; }
    packets.push(setup!);

  }
  modeBits = ilog(flags.length - 1);

  const audio: { bytes: Uint8Array; granule: number }[] = [];
  let previous = 0, granule = 0;
  for (let at = audioAt; at + header <= data.length;) {
    const p = packet(at), first = p.bytes[0] ?? 0;
    let out = p.bytes;
    const mode = (modified ? first : first >> 1) & (1 << modeBits) - 1, long = flags[mode];
    if (!p.bytes.length) { at = p.next; continue; }
    if (long === undefined) throw damaged();
    if (modified) {
      const w = new BitWriter();
      w.write(0, 1); w.write(mode, modeBits);
      if (long) {
        let next = 0;
        if (p.next + header <= data.length) { const n = packet(p.next).bytes; if (n.length) next = flags[n[0] & (1 << modeBits) - 1] ?? 0; }
        w.write(audio.length ? flags[modeOf(audio.at(-1)!.bytes, modeBits)] : 0, 1); w.write(next, 1);
      }
      const shift = w.at + 8 - modeBits;
      w.write(first >> modeBits, 8 - modeBits);
      // The rest moves by the bits that were added
      const gap = shift % 8, rest = p.bytes.subarray(1), head = w.bytes;
      out = new Uint8Array(Math.ceil((shift + rest.length * 8) / 8));
      out.set(head);
      let i = Math.floor(shift / 8);
      for (const b of rest) { out[i] |= b << gap; if (gap) out[i + 1] = b >> 8 - gap; i++; }
    }
    const block = 1 << (long ? block1 : block0);
    if (audio.length) granule += (previous + block) / 4;
    previous = block;
    audio.push({ bytes: out, granule: samples ? Math.min(granule, samples) : granule });
    at = p.next;
  }
  if (!audio.length) throw new Error("The WEM file has no sound in it.");
  const pages: Uint8Array[] = [];
  packets.forEach((p, i) => pages.push(...page(p, 0, pages.length, i ? 0 : 2)));
  audio.forEach((p, i) => pages.push(...page(p.bytes, p.granule, pages.length, i === audio.length - 1 ? 4 : 0)));
  return concat(...pages);
}
const modeOf = (packet: Uint8Array, bits: number) => packet[0] >> 1 & (1 << bits) - 1;

const STEPS = [7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767];
const MOVES = [-1, -1, -1, -1, 2, 4, 6, 8], clamp = (v: number, low = -32768, high = 32767) => Math.max(low, Math.min(high, v));
function readIMA(data: Uint8Array, channels: number, little: boolean): Int16Array[] {
  const blocks = Math.floor(data.length / (36 * channels)), out = Array.from({ length: channels }, () => new Int16Array(blocks * 64)), view = new DataView(data.buffer, data.byteOffset, data.length);
  for (let b = 0; b < blocks; b++) for (let c = 0; c < channels; c++) {
    const at = (b * channels + c) * 36;
    let value = view.getInt16(at, little), index = clamp(data[at + 2], 0, 88);
    out[c][b * 64] = value;
    for (let i = 0; i < 63; i++) {
      const code = data[at + 4 + (i >> 1)] >> (i & 1) * 4 & 15, delta = ((code & 7) * 2 + 1) * STEPS[index] >> 3;
      value = clamp(code & 8 ? value - delta : value + delta);
      index = clamp(index + MOVES[code & 7], 0, 88);
      out[c][b * 64 + i + 1] = value;
    }
  }
  return out;
}
const FIRST = [[14, 2], [10, 2], [7, 1], [5, 1], [3, 0], [2, 0], [1, 0], [0, 0]];
function readPtADPCM(data: Uint8Array, channels: number, size: number): Int16Array[] {
  const count = 2 + (size - 5) * 2, blocks = Math.floor(data.length / (size * channels)), out = Array.from({ length: channels }, () => new Int16Array(blocks * count)), view = new DataView(data.buffer, data.byteOffset, data.length);
  for (let b = 0; b < blocks; b++) for (let c = 0; c < channels; c++) {
    const at = (b * channels + c) * size, samples = out[c];
    let h2 = view.getInt16(at, true), h1 = view.getInt16(at + 2, true), index = Math.min(12, data[at + 4]);
    samples[b * count] = h2; samples[b * count + 1] = h1;
    for (let i = 0; i < count - 2; i++) {
      const code = data[at + 5 + (i >> 1)] >> (i & 1) * 4 & 15, k = code < 8 ? code : 15 - code;
      let step: number;
      if (!index) [step, index] = FIRST[k];
      else if (index > 11) { step = 0; index = 0; }
      else { step = [28, 20, 14, 10, 7, 5, 3, 1][k] * 2 ** (index - 1); index = Math.min(11, index + [2, 2, 1, 1, 0, 0, 0, -1][k]); }
      const value = clamp((code < 8 ? -step : step) + 2 * h1 - h2);
      samples[b * count + 2 + i] = value;
      h2 = h1; h1 = value;
    }
  }
  return out;
}

export async function readWEM(bytes: Uint8Array): Promise<{ ogg: Uint8Array } | { wav: Uint8Array }> {
  const id = latin1(bytes.subarray(0, 4)), little = id === "RIFF";
  if ((!little && id !== "RIFX") || latin1(bytes.subarray(8, 12)) !== "WAVE") throw new Error("This is not a WEM file.");
  const r = new Reader(bytes, 12, little), chunks = new Map<string, Uint8Array>();
  while (r.left >= 8) {
    const name = r.ascii(4), size = r.u32();
    // Streamed files hold only the start of the sound
    if (name !== "data" && size > r.left) throw damaged();
    if (!chunks.has(name)) chunks.set(name, r.take(Math.min(size, r.left))); else r.skip(Math.min(size, r.left));
    if (size & 1 && r.left && !r.bytes[r.pos]) r.skip(1);
  }
  const fmt = chunks.get("fmt "), data = chunks.get("data");
  if (!fmt || fmt.length < 16 || !data?.length) throw damaged();
  const f = new Reader(fmt, 0, little), tag = f.u16(), channels = f.u16(), rate = f.u32();
  f.skip(4);
  const block = f.u16(), bits = f.u16();
  if (tag === 0xffff) return { ogg: await toOgg(bytes, little, chunks) };
  if (!channels || channels > 16 || !rate) throw damaged();
  let sound: Int16Array[];
  if ((tag === 1 || tag === 0xfffe) && bits === 16) {
    const frames = Math.floor(data.length / channels / 2), view = new DataView(data.buffer, data.byteOffset, data.length);
    sound = Array.from({ length: channels }, (_, c) => Int16Array.from({ length: frames }, (_, i) => view.getInt16((i * channels + c) * 2, little)));
  } else if ((tag === 2 || tag === 0x69) && block === 36 * channels) sound = readIMA(data, channels, little);
  else if ((tag === 0x8311 || tag === 2) && (block === 36 * channels || block === 260 * channels)) sound = readPtADPCM(data, channels, block / channels);
  else {
    const names: Record<number, string> = { 0x3039: "Opus", 0x3040: "Opus", 0x3041: "Opus", 0x165: "XMA", 0x166: "XMA", 0x161: "xWMA", 0x162: "xWMA", 0xaac0: "AAC", 0xfff0: "GameCube ADPCM", 0xfffb: "HEVAG", 0xfffc: "ATRAC9" };
    throw new Error(`This WEM file uses ${names[tag] ?? `codec 0x${tag.toString(16)}`}, which is not supported yet.`);
  }
  return { wav: writeWav({ rate, channels: sound } satisfies Sound) };
}
