import CommonFormats from "src/CommonFormats.ts";
import type { FileFormat } from "../../FormatHandler.ts";
import { getBaseName } from "../../utils/file-utils.ts";
import { defineHandler, format, latin1, Reader, readWav, resample, result, startsWith, toMono, Writer, writeWav, zip, type Direction, type Sound } from "./util.ts";
import { readWEM } from "./wwise.ts";

/** Game and Amiga sounds (upstream requests #817, #504, #50, #436, #784, #582, #578). */

const clamp16 = (v: number) => v > 32767 ? 32767 : v < -32768 ? -32768 : v;

// ---- Amiga 8SVX ----

function read8SVX(bytes: Uint8Array): Sound {
  if (!startsWith(bytes, "FORM") || !startsWith(bytes, "8SVX", 8)) throw new Error("This is not an 8SVX file.");
  const r = new Reader(bytes, 12, false);
  let rate = 0, packed = 0, octaves = 1, oneShot = 0, repeat = 0, stereo = false;
  while (r.left >= 8) {
    const id = r.ascii(4), size = r.u32(), start = r.pos;
    if (id === "VHDR") { oneShot = r.u32(); repeat = r.u32(); r.skip(4); rate = r.u16(); octaves = r.u8() || 1; packed = r.u8(); }
    else if (id === "CHAN") stereo = r.u32() === 6;
    else if (id === "BODY") {
      if (!rate) throw new Error("The 8SVX file has no sample rate.");
      if (packed > 1) throw new Error("This 8SVX file uses an unknown compression.");
      const body = r.take(Math.min(size, r.left)), half = stereo ? body.length >> 1 : body.length;
      const channels = (stereo ? [0, 1] : [0]).map(c => {
        let data = body.subarray(c * half, (c + 1) * half);
        if (packed) {
          if (data.length < 3) throw new Error("The 8SVX file is cut off.");
          const steps = [-34, -21, -13, -8, -5, -3, -2, -1, 0, 1, 2, 3, 5, 8, 13, 21], out = new Uint8Array((data.length - 2) * 2);
          let value = data[1];
          for (let i = 0; i < out.length; i++) out[i] = value = value + steps[data[2 + (i >> 1)] >> (i & 1 ? 0 : 4) & 15] & 255;
          data = out;
        }
        // Instruments keep lower octaves after the first one
        if (octaves > 1 && oneShot + repeat > 0) data = data.subarray(0, oneShot + repeat);
        return Int16Array.from(data, v => (v << 24 >> 24) * 256);
      });
      return { rate, channels };
    }
    r.seek(Math.min(r.length, start + size + (size & 1)));
  }
  throw new Error("The 8SVX file has no sound in it.");
}
function write8SVX(sound: Sound): Uint8Array {
  const rate = Math.min(sound.rate, 48000), list = (sound.channels.length > 2 ? [toMono(sound)] : sound.channels).map(c => resample(c, sound.rate, rate)), size = list.length * list[0].length;
  const w = new Writer(false).add("FORM").u32(0).add("8SVXVHDR").u32(20).u32(list[0].length).u32(0).u32(32).u16(rate).u8(1).u8(0).u32(0x10000);
  if (list.length > 1) w.add("CHAN").u32(4).u32(6);
  w.add("BODY").u32(size);
  // One random bit of noise hides the steps of 8-bit sound
  for (const c of list) w.add(Uint8Array.from(c, v => Math.max(-128, Math.min(127, Math.round(v / 256 + Math.random() - 0.5))) & 255));
  w.align(2);
  return w.patch32(4, w.length - 8).done();
}

// ---- Super Nintendo BRR ----

const BRR_RATE = 32000;
/** The predictors of the S-DSP, on values halved to 15 bits. */
const predict = (filter: number, a: number, b: number) =>
  filter === 1 ? a + (-a >> 4) : filter === 2 ? a * 2 + (-(a * 3) >> 5) - b + (b >> 4) : filter === 3 ? a * 2 + (-(a * 13) >> 6) - b + (b * 3 >> 4) : 0;
const brrSample = (nibble: number, shift: number) => shift <= 12 ? nibble << shift >> 1 : nibble < 0 ? -2048 : 0;

function readBRR(bytes: Uint8Array): Sound {
  // Many tools put the loop position in two bytes in front
  const start = bytes.length % 9 === 2 ? 2 : 0;
  if ((bytes.length - start) % 9 || bytes.length < 9) throw new Error("This is not a BRR sample (its size must be a multiple of 9).");
  const out: number[] = [];
  let a = 0, b = 0, ended = false;
  for (let at = start; at < bytes.length && !ended; at += 9) {
    const head = bytes[at], shift = head >> 4, filter = head >> 2 & 3;
    ended = !!(head & 1);
    for (let i = 0; i < 16; i++) {
      const nibble = (bytes[at + 1 + (i >> 1)] >> (i & 1 ? 0 : 4) & 15) << 28 >> 28;
      const value = clamp16(brrSample(nibble, shift) + predict(filter, a, b)) << 17 >> 17;
      b = a; a = value;
      out.push(value * 2);
    }
  }
  if (!ended) throw new Error("This BRR sample is cut off, or it is another kind of file.");
  return { rate: BRR_RATE, channels: [Int16Array.from(out)] };
}
function writeBRR(sound: Sound): Uint8Array {
  const samples = resample(toMono(sound), sound.rate, BRR_RATE), blocks = Math.ceil(samples.length / 16);
  // The console has 64 KB of sound memory
  if (blocks * 9 > 65536) throw new Error("The sound is too long for a BRR sample (limit: about 3.6 seconds).");
  const out = new Uint8Array(blocks * 9);
  let a = 0, b = 0;
  for (let n = 0; n < blocks; n++) {
    const want = Array.from({ length: 16 }, (_, i) => (samples[n * 16 + i] ?? 0) >> 1);
    let best = { error: Infinity, filter: 0, shift: 0, codes: [] as number[], a: 0, b: 0 };
    for (let filter = 0; filter < (n ? 4 : 1); filter++) for (let shift = 0; shift <= 12; shift++) {
      let p = a, q = b, error = 0;
      const codes: number[] = [];
      for (const target of want) {
        const guess = predict(filter, p, q), code = Math.max(-8, Math.min(7, Math.round((target - guess) * 2 / 2 ** shift)));
        const value = clamp16(brrSample(code, shift) + guess) << 17 >> 17;
        error += (value - target) ** 2;
        if (error >= best.error) break;
        codes.push(code); q = p; p = value;
      }
      if (codes.length === 16 && error < best.error) best = { error, filter, shift, codes, a: p, b: q };
    }
    ({ a, b } = best);
    out[n * 9] = best.shift << 4 | best.filter << 2 | (n === blocks - 1 ? 1 : 0);
    best.codes.forEach((c, i) => { out[n * 9 + 1 + (i >> 1)] |= (c & 15) << (i & 1 ? 0 : 4); });
  }
  return out;
}

// ---- GameCube HPS (HAL Laboratory), with Nintendo's DSP ADPCM ----

function readHPS(bytes: Uint8Array): Sound {
  if (!startsWith(bytes, " HALPST\0")) throw new Error("This is not an HPS file.");
  const r = new Reader(bytes, 8, false), rate = r.u32(), count = r.u32();
  if (!count || count > 8 || !rate || rate > 192_000) throw new Error("The HPS file is damaged.");
  const coefficients = Array.from({ length: count }, (_, c) => { r.seek(0x20 + c * 0x38); return Array.from({ length: 16 }, () => r.i16()); });
  r.seek(0x18);
  const nibbles = r.u32(), total = Math.floor(nibbles / 16) * 14 + Math.max(0, nibbles % 16 - 2) + 1, out: number[][] = Array.from({ length: count }, () => []), last = Array.from({ length: count }, () => [0, 0]);
  const header = Math.ceil((4 + 8 * count) / 32) * 32;
  let at = count > 2 ? Math.ceil((0x10 + 0x38 * count) / 32) * 32 : 0x80, before = 0;
  // Blocks form a chain; the last one points back to where the music loops
  while (at > before && at < 0xffffffff) {
    r.seek(at);
    const size = Math.floor(r.u32() / count);
    r.skip(4);
    const next = r.u32();
    for (let c = 0; c < count; c++) {
      const data = r.seek(at + header + size * c).take(size);
      let [h1, h2] = last[c];
      for (let f = 0; f + 8 <= data.length; f += 8) {
        const k = Math.min(7, data[f] >> 4) * 2, scale = 1 << (data[f] & 15), [c1, c2] = [coefficients[c][k], coefficients[c][k + 1]];
        for (let i = 0; i < 14; i++) {
          const nibble = (data[f + 1 + (i >> 1)] >> (i & 1 ? 0 : 4) & 15) << 28 >> 28, value = clamp16((nibble * scale * 2048 + 1024 + c1 * h1 + c2 * h2) >> 11);
          h2 = h1; h1 = value;
          out[c].push(value);
        }
      }
      last[c] = [h1, h2];
    }
    before = at; at = next;
  }
  return { rate, channels: out.map(c => Int16Array.from(c.slice(0, total))) };
}

/** Eight pairs of prediction factors that fit the sound, found by clustering the best pair of each frame. */
function dspFactors(samples: Int16Array): number[] {
  const pairs: [number, number][] = [], step = Math.max(14, Math.floor(samples.length / 14 / 4000) * 14);
  for (let f = 14; f + 14 <= samples.length; f += step) {
    let r11 = 0, r12 = 0, r22 = 0, x1 = 0, x2 = 0;
    for (let i = f; i < f + 14; i++) { const [s, p, q] = [samples[i], samples[i - 1], samples[i - 2]]; r11 += p * p; r12 += p * q; r22 += q * q; x1 += s * p; x2 += s * q; }
    const d = r11 * r22 - r12 * r12;
    if (Math.abs(d) < 1e6 || r11 < 1000) continue;
    const a = (x1 * r22 - x2 * r12) / d, b = (x2 * r11 - x1 * r12) / d;
    if (Math.abs(a) < 2.5 && Math.abs(b) < 1.5) pairs.push([a, b]);
  }
  let centres: [number, number][] = [[0, 0], [0.95, 0], [1.2, -0.3], [1.5, -0.6], [1.8, -0.85], [1.95, -0.97], [1, -0.5], [0.4, 0.2]];
  for (let round = 0; round < 12 && pairs.length > 8; round++) {
    const sums = centres.map(() => [0, 0, 0]);
    for (const p of pairs) {
      let best = 0, near = Infinity;
      centres.forEach((c, i) => { const d = (p[0] - c[0]) ** 2 + (p[1] - c[1]) ** 2; if (d < near) { near = d; best = i; } });
      sums[best][0] += p[0]; sums[best][1] += p[1]; sums[best][2]++;
    }
    centres = centres.map((c, i) => i && sums[i][2] ? [sums[i][0] / sums[i][2], sums[i][1] / sums[i][2]] : c);
  }
  return centres.flat().map(v => Math.round(v * 2048));
}
function encodeDSP(samples: Int16Array, factors: number[]): { data: Uint8Array; starts: number[][] } {
  const frames = Math.ceil(samples.length / 14), data = new Uint8Array(frames * 8), starts: number[][] = [];
  let h1 = 0, h2 = 0;
  for (let f = 0; f < frames; f++) {
    starts.push([h1, h2]);
    let best = { error: Infinity, head: 0, codes: [] as number[], h1: 0, h2: 0 };
    for (let k = 0; k < 8; k++) {
      const c1 = factors[k * 2], c2 = factors[k * 2 + 1];
      // The largest miss with perfect history tells about which scale is needed
      let miss = 0, p = h1, q = h2;
      for (let i = 0; i < 14; i++) { const s = samples[f * 14 + i] ?? 0; miss = Math.max(miss, Math.abs(s - (c1 * p + c2 * q) / 2048)); q = p; p = s; }
      const near = Math.max(0, Math.ceil(Math.log2(Math.max(1, miss) / 7.5)));
      for (let scale = Math.max(0, Math.min(12, near - 1)); scale <= Math.min(12, near + 1); scale++) {
        let a = h1, b = h2, error = 0;
        const codes: number[] = [];
        for (let i = 0; i < 14; i++) {
          const s = samples[f * 14 + i] ?? 0, guess = c1 * a + c2 * b, code = Math.max(-8, Math.min(7, Math.round((s * 2048 - guess) / 2048 / 2 ** scale)));
          const value = clamp16((code * 2 ** scale * 2048 + 1024 + guess) >> 11);
          error += (value - s) ** 2;
          if (error >= best.error) break;
          codes.push(code); b = a; a = value;
        }
        if (codes.length === 14 && error < best.error) best = { error, head: k << 4 | scale, codes, h1: a, h2: b };
      }
    }
    ({ h1, h2 } = best);
    data[f * 8] = best.head;
    best.codes.forEach((c, i) => { data[f * 8 + 1 + (i >> 1)] |= (c & 15) << (i & 1 ? 0 : 4); });
  }
  return { data, starts };
}
function writeHPS(sound: Sound): Uint8Array {
  const rate = Math.min(sound.rate, 48000), two = (sound.channels.length > 2 ? [toMono(sound)] : sound.channels).map(c => resample(c, sound.rate, rate));
  // Games expect stereo
  const stereo = two.length === 1 ? [two[0], two[0]] : two, length = stereo[0].length, nibbles = Math.floor(length / 14) * 16 + (length % 14 ? length % 14 + 2 : 0);
  if (length > rate * 1800) throw new Error("The sound is too long for an HPS file (limit: 30 minutes).");
  const factors = stereo.map(dspFactors), coded = stereo.map((c, i) => i && c === stereo[0] ? null : encodeDSP(c, factors[i])), parts = coded.map((c, i) => c ?? coded[i - 1]!);
  const w = new Writer(false).add(" HALPST\0").u32(rate).u32(2);
  parts.forEach((p, i) => { w.u32(0x10000).u32(2).u32(nibbles - 1).u32(2); for (const v of factors[i]) w.u16(v & 0xffff); w.u16(0).u16(p.data[0]).u32(0); });
  w.zeros(0x80 - w.length);
  const BLOCK = 0x8000, size = parts[0].data.length;
  for (let at = 0; at < size; at += BLOCK) {
    const used = Math.min(BLOCK, size - at), room = Math.ceil(used / 32) * 32, final = at + BLOCK >= size, here = w.length;
    w.u32(room * 2).u32(final ? (nibbles - 1) - at * 2 : used * 2 - 1).u32(final ? 0x80 : here + 32 + room * 2);
    for (const p of parts) { const [h1, h2] = p.starts[at / 8]; w.u16(p.data[at]).u16(h1 & 0xffff).u16(h2 & 0xffff).u16(0); }
    w.u32(0);
    for (const p of parts) w.add(p.data.subarray(at, at + used)).zeros(room - used);
  }
  return w.done();
}

// ---- SoundFont 2 ----

async function readSF2(bytes: Uint8Array): Promise<Uint8Array> {
  if (!startsWith(bytes, "RIFF") || !startsWith(bytes, "sfbk", 8)) throw new Error("This is not a SoundFont 2 file.");
  const chunks = new Map<string, Uint8Array>(), scan = (from: number, end: number) => {
    const r = new Reader(bytes, from);
    while (r.pos + 8 <= end) { const id = r.ascii(4), size = r.u32(), at = r.pos; if (id === "LIST") scan(at + 4, Math.min(end, at + size)); else if (!chunks.has(id)) chunks.set(id, r.take(size)); r.seek(Math.min(r.length, at + size + (size & 1))); }
  };
  scan(12, bytes.length);
  const samples = chunks.get("smpl"), heads = chunks.get("shdr");
  if (!samples || !heads) throw new Error("The SoundFont is damaged (no samples).");
  const all = new Int16Array(samples.slice(0, samples.length & ~1).buffer), r = new Reader(heads), files = [], done = new Set<number>();
  const list = Array.from({ length: Math.floor(heads.length / 46) - 1 }, () => { const name = latin1(r.take(20)).split("\0")[0].trim(), start = r.u32(), end = r.u32(); r.skip(8); const rate = r.u32(); r.skip(2); return { name, start, end, rate, link: r.u16(), type: r.u16() }; });
  // SF3 files hold each sample as an Ogg file, at byte positions
  if (list.some(s => s.type & 0x10)) {
    const sounds = list.filter(s => s.type & 0x10 && s.end > s.start && s.end <= samples.length);
    return zip(sounds.map((s, i) => ({ name: `${String(i + 1).padStart(3, "0")} ${s.name.replace(/[\\/]/g, "_") || "sample"}.ogg`, bytes: samples.slice(s.start, s.end) })), true);
  }
  for (const [i, s] of list.entries()) {
    if (done.has(i) || s.type & 0x8000 || !(s.end > s.start && s.end <= all.length) || !s.rate) continue;
    // Left and right are separate samples that point to each other
    const other = list[s.link], pair = (s.type === 4 || s.type === 2) && s.link !== i && other && other.end - other.start === s.end - s.start && other.end <= all.length && !done.has(s.link) ? [s, other] : [s];
    if (pair.length > 1) { done.add(s.link); if (s.type === 2) pair.reverse(); }
    files.push({ name: `${String(files.length + 1).padStart(3, "0")} ${s.name.replace(/[\\/]/g, "_") || "sample"}.wav`, bytes: writeWav({ rate: s.rate, channels: pair.map(p => all.slice(p.start, p.end)) }) });
  }
  if (!files.length) throw new Error("The SoundFont has no samples.");
  return zip(files);
}

const WAV = (direction: Direction, lossless = false): FileFormat => { const b = CommonFormats.WAV.builder("wav"); if (direction !== "to") b.allowFrom(); if (direction !== "from") b.allowTo(); return lossless ? b.markLossless() : b; };
const kinds: Record<string, [FileFormat, (b: Uint8Array) => Sound, (s: Sound) => Uint8Array]> = {
  "8svx": [format("Amiga 8SVX Sound", "8svx", "8svx", "audio/x-8svx", "audio", "both"), read8SVX, write8SVX],
  brr: [format("SNES Sample (BRR)", "brr", "brr", "audio/x-brr", "audio", "both"), readBRR, writeBRR],
  hps: [format("HAL GameCube Stream (HPS)", "hps", "hps", "audio/x-hps", "audio", "both"), readHPS, writeHPS]
};
export const soundHandlers = Object.entries(kinds).map(([id, [kind, read, write]]) => defineHandler(id, [WAV("both"), kind],
  (file, input, output) => input.internal === output.internal ? file : result(file, output, input.internal === "wav" ? write(readWav(file.bytes)) : writeWav(read(file.bytes))), { maxBytes: 256 * 1024 * 1024 }));

export const wemHandler = defineHandler("wwise", [
  format("Wwise Encoded Media", "wem", "wem", "audio/x-wem", "audio", "from"), WAV("to"),
  CommonFormats.OGG.builder("ogg").allowTo().markLossless()
], async (file, _input, output) => {
  const sound = await readWEM(file.bytes);
  if (output.internal === "ogg") { if (!("ogg" in sound)) throw new Error("This WEM file isn't Vorbis inside. Convert it to WAV instead."); return result(file, output, sound.ogg); }
  if ("wav" in sound) return result(file, output, sound.wav);
  // The rate is at byte 40: after the page header, one lacing value and "vorbis" with its version and channels
  const view = new DataView(sound.ogg.buffer), rate = view.getUint32(40, true);
  const decoded = await new OfflineAudioContext(1, 1, Math.max(8000, Math.min(96000, rate))).decodeAudioData(sound.ogg.slice().buffer).catch(() => { throw new Error("The browser can't decode this WEM file."); });
  return result(file, output, writeWav({ rate: decoded.sampleRate, channels: Array.from({ length: decoded.numberOfChannels }, (_, c) => Int16Array.from(decoded.getChannelData(c), v => clamp16(Math.round(v * 32768)))) }));
}, { maxBytes: 256 * 1024 * 1024 });

export const soundFontHandler = defineHandler("soundfont", [
  format("SoundFont 2", "sf2", "sf2", "audio/x-sf2", ["audio", "archive"], "from"), CommonFormats.ZIP.builder("zip").allowTo()
], async (file, _input, output) => result(file, output, await readSF2(file.bytes)));
