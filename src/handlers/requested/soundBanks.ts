import CommonFormats from "src/CommonFormats.ts";
import type FFmpegHandler from "../FFmpeg.ts";
import { FinalError } from "../../utils/final-error.ts";
import { defineHandler, format, latin1, Reader, result, startsWith, Writer, writeWav, zip } from "./util.ts";

/** DLS sound banks and multitrack MOGG songs. */

// ---- DLS ----

interface Wave { name: string; rate: number; samples: Int16Array; tuning?: Tuning }
interface Tuning { root: number; fine: number; gain: number; loop?: { release: boolean; start: number; length: number } }
interface Region { keys: [number, number]; velocities: [number, number]; group: number; wave: number; tuning?: Tuning; settings: Map<number, number> }
interface Instrument { name: string; bank: number; program: number; regions: Region[]; settings: Map<number, number> }

/** The chunks of a RIFF list. Lists are named after their type. */
function chunks(bytes: Uint8Array): { id: string; data: Uint8Array; at: number }[] {
  const r = new Reader(bytes), found = [];
  while (r.left >= 8) {
    const at = r.pos;
    let id = r.ascii(4), data = r.take(Math.min(r.u32(), r.left));
    if (id === "LIST" && data.length >= 4) { id = `LIST ${latin1(data.subarray(0, 4))}`; data = data.subarray(4); }
    found.push({ id, data, at });
    if (data.byteOffset + data.length - bytes.byteOffset & 1 && r.left) r.skip(1);
  }
  return found;
}
const part = (list: { id: string; data: Uint8Array }[], ...ids: string[]) => list.find(c => ids.includes(c.id))?.data;
function nameOf(list: { id: string; data: Uint8Array }[]): string {
  const info = part(list, "LIST INFO"), name = info && part(chunks(info), "INAM");
  return name ? latin1(name).split("\0")[0].trim() : "";
}

function readTuning(data?: Uint8Array): Tuning | undefined {
  if (!data) return undefined;
  const r = new Reader(data), size = r.u32(), root = r.u16(), fine = r.i16(), gain = r.i32();
  r.skip(4);
  const tuning: Tuning = { root, fine, gain };
  if (r.u32()) { r.seek(size).skip(4); tuning.loop = { release: r.u32() === 1, start: r.u32(), length: r.u32() }; }
  return tuning;
}

const limit = (v: number, low: number, high: number) => Math.max(low, Math.min(high, Math.round(v)));
/** SoundFont settings for the articulation in a DLS file. */
function readSettings(list: { id: string; data: Uint8Array }[]): Map<number, number> {
  const settings = new Map<number, number>(), articulations = part(list, "LIST lart", "LIST lar2");
  if (!articulations) return settings;
  const byKey = new Map<number, number>();
  for (const { id, data } of chunks(articulations)) {
    if (id !== "art1" && id !== "art2") continue;
    const r = new Reader(data), size = r.u32(), count = r.u32();
    r.seek(size);
    for (let n = count; n > 0 && r.left >= 12; n--) {
      const source = r.u16(), control = r.u16(), target = r.u16();
      r.skip(2);
      const raw = r.i32(), value = raw / 65536, time = raw === -0x80000000 ? -12000 : limit(value, -12000, 8000);
      if (control) continue;
      const TIMES: Record<number, number> = { 0x105: 21, 0x115: 23, 0x206: 34, 0x207: 36, 0x209: 38, 0x20b: 33, 0x20c: 35, 0x30a: 26, 0x30b: 28, 0x30d: 30, 0x30f: 25, 0x310: 27 };
      if (source === 0) {
        if (TIMES[target]) settings.set(TIMES[target], time);
        else if (target === 0x20a) settings.set(37, limit(960 * (1 - value / 1000), 0, 1440));
        else if (target === 0x30e) settings.set(29, limit(1000 - value, 0, 1000));
        else if (target === 0x104) { settings.set(22, limit(value, -16000, 4500)); if (!settings.has(24)) settings.set(24, limit(value, -16000, 4500)); }
        else if (target === 0x114) settings.set(24, limit(value, -16000, 4500));
        else if (target === 4) settings.set(17, limit(value, -500, 500));
        else if (target === 0x500 && raw !== 0x7fffffff) settings.set(8, limit(value, 1500, 13500));
        else if (target === 0x501) settings.set(9, limit(value, 0, 960));
      } else if (source === 1 && target === 3) settings.set(5, limit(value, -12000, 12000));
      else if (source === 5 && target === 3) settings.set(7, limit(value, -12000, 12000));
      else if (source === 3 && target === 3) settings.set(56, limit(value / 128, 0, 1200));
      else if (source === 3 && TIMES[target]) byKey.set(TIMES[target], value);
    }
  }
  // SoundFonts count from the middle key, DLS from the lowest one
  for (const [time, value] of byKey) {
    const generator = ({ 35: 39, 36: 40, 27: 31, 28: 32 } as Record<number, number>)[time];
    if (!generator) continue;
    settings.set(generator, limit(-value / 128, -1200, 1200));
    if ((settings.get(time) ?? -12000) > -12000) settings.set(time, limit(settings.get(time)! + value * 60 / 128, -12000, 8000));
  }
  return settings;
}

function readWave(data: Uint8Array, index: number): Wave {
  const list = chunks(data), head = part(list, "fmt "), sound = part(list, "data");
  if (!head || !sound) throw new Error("The DLS file is damaged (a sample has no sound).");
  const r = new Reader(head), codec = r.u16(), channels = r.u16(), rate = r.u32();
  r.skip(6);
  const size = r.u16() / 8;
  if (codec !== 1 && codec !== 0xfffe || ![1, 2, 3].includes(size) || !channels) throw new Error("This DLS file has compressed samples, which can't be read.");
  const view = new DataView(sound.buffer, sound.byteOffset, sound.length), samples = new Int16Array(Math.floor(sound.length / size / channels));
  for (let i = 0; i < samples.length; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) { const at = (i * channels + c) * size; sum += size === 1 ? view.getUint8(at) - 128 << 8 : view.getInt16(at + size - 2, true); }
    samples[i] = sum / channels;
  }
  return { name: nameOf(list) || `Sample ${index + 1}`, rate, samples, tuning: readTuning(part(list, "wsmp")) };
}

function readDLS(bytes: Uint8Array) {
  if (!startsWith(bytes, "RIFF") || !startsWith(bytes, "DLS ", 8)) throw new Error("This is not a DLS sound bank.");
  const top = chunks(bytes.subarray(12)), pool = part(top, "LIST wvpl"), table = part(top, "ptbl");
  if (!pool) throw new Error("The DLS file has no samples.");
  const entries = chunks(pool).filter(c => c.id === "LIST wave"), waves = entries.map((c, i) => readWave(c.data, i));
  // Regions name samples by their place in this table, which holds positions in the pool
  let order = waves.map((_, i) => i);
  if (table) {
    const r = new Reader(table), size = r.u32(), count = r.u32(), places = new Map(entries.map((c, i) => [c.at, i]));
    r.seek(size);
    order = Array.from({ length: Math.min(count, r.left >> 2) }, () => places.get(r.u32()) ?? -1);
  }
  const instruments = chunks(part(top, "LIST lins") ?? new Uint8Array()).filter(c => c.id === "LIST ins ").flatMap(({ data }): Instrument[] => {
    const list = chunks(data), head = part(list, "insh");
    if (!head) return [];
    const h = new Reader(head, 4), bank = h.u32(), program = h.u32() & 127;
    const regions = chunks(part(list, "LIST lrgn") ?? new Uint8Array()).filter(c => c.id === "LIST rgn " || c.id === "LIST rgn2").flatMap(({ data }): Region[] => {
      const inner = chunks(data), range = part(inner, "rgnh"), link = part(inner, "wlnk");
      if (!range || !link) return [];
      const r = new Reader(range), keys: [number, number] = [r.u16(), r.u16()], velocities: [number, number] = [r.u16(), r.u16()];
      const wave = order[new Reader(link, 8).u32()] ?? -1;
      // Old files leave the loudness range empty
      if (!velocities[1]) velocities[1] = 127;
      return wave < 0 ? [] : [{ keys, velocities, group: (r.skip(2), r.u16()), wave, tuning: readTuning(part(inner, "wsmp")), settings: readSettings(inner) }];
    });
    return regions.length ? [{ name: nameOf(list) || `Instrument ${program + 1}`, bank: bank >>> 31 ? 128 : bank >> 8 & 127 || bank & 127, program, regions, settings: readSettings(list) }] : [];
  });
  return { name: nameOf(top), waves, instruments };
}

function writeSF2({ name, waves, instruments }: ReturnType<typeof readDLS>): Uint8Array {
  if (!instruments.length) throw new Error("The DLS file has no instruments. Convert it to ZIP to get its samples.");
  const label = (text: string, size = 20) => { const out = new Uint8Array(size); out.set(new TextEncoder().encode(text.replace(/[^\x20-\x7e]/g, "_")).subarray(0, size - 1)); return out; };
  const chunk = (id: string, ...data: (Uint8Array | string)[]) => { const w = new Writer().add(id).u32(0); for (const d of data) w.add(d); w.patch32(4, w.length - 8); return w.align(2).done(); };

  // 46 silent samples have to follow each sound
  const sound = new Int16Array(waves.reduce((sum, w) => sum + w.samples.length + 46, 0)), heads = new Writer(), starts: number[] = [];
  const loopOf = (wave: Wave, tuning?: Tuning) => { const l = tuning?.loop; return l && l.length > 0 && l.start + l.length <= wave.samples.length ? l : undefined; };
  const own = waves.map((w, i) => w.tuning ?? instruments.flatMap(x => x.regions).find(r => r.wave === i && r.tuning)?.tuning);
  let at = 0;
  waves.forEach((w, i) => {
    const loop = loopOf(w, own[i]), root = own[i]?.root ?? 60;
    starts.push(at);
    sound.set(w.samples, at);
    heads.add(label(w.name)).u32(at).u32(at + w.samples.length).u32(at + (loop?.start ?? 0)).u32(at + (loop ? loop.start + loop.length : w.samples.length)).u32(w.rate).u8(root < 128 ? root : 60).u8(0).u16(0).u16(1);
    at += w.samples.length + 46;
  });
  heads.add(label("EOS")).zeros(26);

  const presets = new Writer(), presetBags = new Writer(), presetSettings = new Writer(), names = new Writer(), bags = new Writer(), settings = new Writer();
  const set = (w: Writer, id: number, value: number) => w.u16(id).u16(value & 0xffff), range = (w: Writer, id: number, [low, high]: [number, number]) => set(w, id, Math.min(127, low) | Math.min(127, high) << 8);
  instruments.sort((a, b) => a.bank - b.bank || a.program - b.program).forEach((x, i) => {
    presets.add(label(x.name)).u16(x.program).u16(x.bank).u16(i).zeros(12);
    presetBags.u16(i).u16(0);
    set(presetSettings, 41, i);
    names.add(label(x.name)).u16(bags.length / 4);
    if (x.settings.size) { bags.u16(settings.length / 4).u16(0); for (const [id, value] of x.settings) set(settings, id, value); }
    for (const r of x.regions) {
      const wave = waves[r.wave], tuning = r.tuning ?? own[r.wave], loop = loopOf(wave, tuning), first = loopOf(wave, own[r.wave]);
      bags.u16(settings.length / 4).u16(0);
      range(settings, 43, r.keys);
      if (r.velocities[0] > 0 || r.velocities[1] < 127) range(settings, 44, r.velocities);
      for (const [id, value] of r.settings) set(settings, id, value);
      if (r.group) set(settings, 57, r.group);
      if (tuning) {
        // Players apply 40% of this value, so it is written larger
        const quieter = limit(-tuning.gain / 65536 / 0.4, 0, 1440), coarse = Math.trunc(tuning.fine / 100);
        if (quieter) set(settings, 48, quieter);
        if (coarse) set(settings, 51, coarse);
        if (tuning.fine % 100) set(settings, 52, tuning.fine % 100);
        if (tuning.root < 128) set(settings, 58, tuning.root);
      }
      if (loop) {
        set(settings, 54, loop.release ? 3 : 1);
        const move = (by: number, fine: number, coarse: number) => { const big = Math.trunc(by / 32768); if (by % 32768) set(settings, fine, by % 32768); if (big) set(settings, coarse, big); };
        move(loop.start - (first?.start ?? 0), 2, 45);
        move(loop.start + loop.length - (first ? first.start + first.length : wave.samples.length), 3, 50);
      }
      set(settings, 53, r.wave);
    }
  });
  if (bags.length / 4 > 65534 || settings.length / 4 > 65534) throw new Error("This sound bank is too large for a SoundFont.");
  presets.add(label("EOP")).u16(0).u16(0).u16(instruments.length).zeros(12);
  presetBags.u16(presetSettings.length / 4).u16(0);
  names.add(label("EOI")).u16(bags.length / 4);
  bags.u16(settings.length / 4).u16(0);
  const end = new Uint8Array(4), noModulators = new Uint8Array(10), title = label(name || "Sound bank", 64);
  return chunk("RIFF", "sfbk",
    chunk("LIST", "INFO", chunk("ifil", new Writer().u16(2).u16(1).done()), chunk("isng", "EMU8000\0"), chunk("INAM", title)),
    chunk("LIST", "sdta", chunk("smpl", new Uint8Array(sound.buffer))),
    chunk("LIST", "pdta", chunk("phdr", presets.done()), chunk("pbag", presetBags.done()), chunk("pmod", noModulators), chunk("pgen", presetSettings.done(), end),
      chunk("inst", names.done()), chunk("ibag", bags.done()), chunk("imod", noModulators), chunk("igen", settings.done(), end), chunk("shdr", heads.done())));
}

export const dlsHandler = defineHandler("dls", [
  format("DLS Sound Bank", "dls", "dls", "audio/x-dls", ["audio", "archive"], "from"),
  format("SoundFont 2", "sf2", "sf2", "audio/x-sf2", ["audio", "archive"], "to"), CommonFormats.ZIP.builder("zip").allowTo()
], async (file, _input, output) => {
  const bank = readDLS(file.bytes);
  if (output.internal === "sf2") return result(file, output, writeSF2(bank));
  const sounds = bank.waves.filter(w => w.samples.length && w.rate);
  if (!sounds.length) throw new Error("The DLS file has no samples.");
  return result(file, output, await zip(sounds.map((w, i) => ({
    name: `${String(i + 1).padStart(3, "0")} ${w.name.replace(/[\\/]/g, "_")}.wav`, bytes: writeWav({ rate: w.rate, channels: [w.samples] })
  }))));
});

// ---- MOGG ----

/** The Ogg file inside: a small table for quick seeking comes first. */
function readMOGG(bytes: Uint8Array): Uint8Array {
  if (startsWith(bytes, "OggS")) return bytes;
  const r = new Reader(bytes), version = r.u32(), start = r.u32();
  if (version > 10 && version < 32) throw new FinalError("This MOGG file is encrypted, so it can't be converted.", ["audio"]);
  if (version !== 10 || !startsWith(bytes, "OggS", start)) throw new Error("This is not a MOGG file.");
  return bytes.slice(start);
}

export const moggHandler = defineHandler("mogg", [
  format("Multitrack Ogg", "mogg", "mogg", "audio/x-mogg", "audio", "from"),
  CommonFormats.WAV.builder("wav").allowTo().markLossless(), CommonFormats.OGG.builder("ogg").allowTo()
], async (file, _input, output) => {
  const ogg = readMOGG(file.bytes);
  // All tracks stay separate in here
  if (output.internal === "ogg") return result(file, output, ogg);
  // Imported here because the handler list imports this file
  const ffmpeg = (await import("../index.ts")).default.find(h => h.name === "FFmpeg") as FFmpegHandler | undefined;
  if (!ffmpeg) throw new Error("FFmpeg is unavailable.");
  if (!ffmpeg.ready) await ffmpeg.init();
  // The first page's Vorbis header holds the channel count
  const channels = ogg[27 + ogg[26] + 11] || 2, args = ["-hide_banner", "-i", "input.ogg", "-map", "0:a:0"];
  if (channels > 2) {
    // The tracks are stereo pairs that add up to the song
    const side = (first: number) => Array.from({ length: channels }, (_, i) => i).filter(i => i % 2 === first || i === channels - 1 && channels % 2).map(i => `c${i}`).join("+");
    args.push("-af", `pan=stereo|c0=${side(0)}|c1=${side(1)},alimiter=level=0`);
  }
  const { log, output: wav } = await ffmpeg.run([...args, "output.wav"], { name: "input.ogg", bytes: ogg }, "output.wav");
  if (!wav?.length) throw new Error(`The MOGG file can't be read: ${log.slice(-300)}`);
  return result(file, output, wav);
});
