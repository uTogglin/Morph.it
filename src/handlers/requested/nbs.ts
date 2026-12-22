import { decodeText, defineHandler, encodeText, format, Reader, result, startsWith, Writer } from "./util.ts";

/** Minecraft Note Block Studio songs (upstream request #731). */

/** Time in seconds; volume 0 to 1. */
interface Note { time: number; key: number; instrument: number; volume: number }

// Harp, bass, bass drum, snare, click, guitar, flute, bell, chime, xylophone, iron xylophone, cow bell, didgeridoo, bit, banjo, pling
const PROGRAMS = [0, 32, -36, -38, -37, 24, 73, 9, 14, 13, 11, -56, 58, 80, 105, 4];
// How far each block sounds from the harp, in semitones
const SHIFT = [0, -24, 0, 0, 0, -12, 12, 24, 24, 24, 0, 12, -24, 0, 0, 0];
const MAX_NOTES = 1_000_000;

function readNBS(bytes: Uint8Array): { title: string; notes: Note[] } {
  const r = new Reader(bytes), first = r.u16();
  const text = () => { const size = r.u32(); return decodeText(r.take(size)); };
  let version = 0, vanilla = 10;
  if (!first) { version = r.u8(); vanilla = r.u8(); if (version > 6) throw new Error(`Note Block Studio files of version ${version} are not known.`); if (version >= 3) r.skip(2); }
  r.skip(2);
  const title = text(); text(); text(); text();
  const tempo = r.u16() / 100;
  if (!(tempo > 0 && tempo <= 1000)) throw new Error("This is not a Note Block Studio song.");
  r.skip(23); text();
  if (version >= 4) r.skip(4);
  const raw: { tick: number; layer: number; key: number; instrument: number; velocity: number }[] = [];
  for (let tick = -1, jump; (jump = r.u16());) {
    tick += jump;
    for (let layer = -1, step; (step = r.u16());) {
      layer += step;
      const instrument = r.u8();
      let key = r.u8(), velocity = 100;
      if (version >= 4) { velocity = r.u8(); r.skip(1); key += r.i16() / 100; }
      raw.push({ tick, layer, key, instrument, velocity });
      if (raw.length > MAX_NOTES) throw new Error("The song has too many notes.");
    }
  }
  const volumes: number[] = [];
  try {
    for (const last = Math.max(-1, ...new Set(raw.map(n => n.layer))); volumes.length <= last;) { text(); const locked = version >= 4 ? r.u8() : 0; volumes.push(locked === 1 ? 0 : r.u8()); if (version >= 2) r.skip(1); }
  } catch { /* the layer list is optional in old files */ }
  const pitch: number[] = [];
  if (r.left) try { for (let n = r.u8(); n--;) { text(); text(); pitch.push(r.u8()); r.skip(1); } } catch { /* optional too */ }
  return { title, notes: raw.map(n => {
    const custom = n.instrument - vanilla, instrument = custom >= 0 ? 0 : n.instrument;
    // Key 0 is A0 (MIDI 21); custom sounds are tuned relative to F#4 (45)
    return { time: n.tick / tempo, key: n.key + 21 + (custom >= 0 ? (pitch[custom] ?? 45) - 45 : SHIFT[instrument] ?? 0), instrument, volume: n.velocity / 100 * (volumes[n.layer] ?? 100) / 100 };
  }).filter(n => n.volume > 0) };
}

const vlq = (n: number) => { const out = [n & 127]; while ((n = Math.floor(n / 128))) out.unshift(n & 127 | 128); return out; };
function writeMIDI(title: string, notes: Note[]): Uint8Array {
  if (!notes.length) throw new Error("There are no notes in this song.");
  // 500 ticks in a 500 ms beat, so every tick is one millisecond
  const used = [...new Set(notes.map(n => n.instrument))].sort((a, b) => a - b), tracks: Uint8Array[] = [];
  const track = (name: string, events: { at: number; order: number; data: number[] }[]) => {
    events.sort((a, b) => a.at - b.at || a.order - b.order);
    const w = new Writer(false), label = encodeText(name);
    w.add(Uint8Array.from([0, 0xff, 3, ...vlq(label.length)])).add(label);
    let at = 0;
    for (const e of events) { w.add(Uint8Array.from([...vlq(e.at - at), ...e.data])); at = e.at; }
    w.add(Uint8Array.from([0, 0xff, 0x2f, 0]));
    tracks.push(w.done());
  };
  track(title || "Song", [{ at: 0, order: 0, data: [0xff, 0x51, 3, 0x07, 0xa1, 0x20] }]);
  const free = [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 13, 14, 15];
  let next = 0;
  for (const instrument of used) {
    const program = PROGRAMS[instrument] ?? 0, drum = program < 0, channel = drum ? 9 : free[next++ % free.length];
    const events: { at: number; order: number; data: number[] }[] = drum ? [] : [{ at: 0, order: 0, data: [0xc0 | channel, program] }], ends = new Map<number, number>();
    for (const n of notes.filter(n => n.instrument === instrument).sort((a, b) => a.time - b.time)) {
      const at = Math.round(n.time * 1000), key = drum ? -program : Math.max(0, Math.min(127, Math.round(n.key)));
      if (ends.get(key) === at) continue; // the same note twice
      ends.set(key, at);
      events.push({ at, order: 2, data: [0x90 | channel, key, Math.max(1, Math.min(127, Math.round(n.volume * 127)))] }, { at: at + 200, order: 1, data: [0x80 | channel, key, 0] });
    }
    // A note repeated within 200 ms must end before it starts again
    const open = new Map<number, { at: number }>(), sorted = events.filter(e => e.order).sort((a, b) => a.at - b.at || a.order - b.order), offs = new Map<object, { at: number }>();
    for (let i = 0; i < events.length; i++) if (events[i].order === 2) offs.set(events[i], events[i + 1]);
    for (const e of sorted) if (e.order === 2) { const previous = open.get(e.data[1]); if (previous && previous.at > e.at) previous.at = e.at; open.set(e.data[1], offs.get(e)!); }
    track(["Harp", "Double Bass", "Bass Drum", "Snare Drum", "Click", "Guitar", "Flute", "Bell", "Chime", "Xylophone", "Iron Xylophone", "Cow Bell", "Didgeridoo", "Bit", "Banjo", "Pling"][instrument] ?? "Harp", events);
  }
  const w = new Writer(false).add("MThd").u32(6).u16(1).u16(tracks.length).u16(500);
  for (const t of tracks) w.add("MTrk").u32(t.length).add(t);
  return w.done();
}

function readMIDI(bytes: Uint8Array): { title: string; notes: Note[] } {
  if (startsWith(bytes, "RIFF") && startsWith(bytes, "RMID", 8)) bytes = bytes.subarray(20);
  if (!startsWith(bytes, "MThd")) throw new Error("This is not a MIDI file.");
  const r = new Reader(bytes, 4, false), size = r.u32(), kind = r.u16(), count = r.u16(), division = r.u16();
  r.seek(8 + size);
  const smpte = division & 0x8000 ? (256 - (division >> 8)) * (division & 255) : 0;
  if (!smpte && !division) throw new Error("The MIDI file is damaged.");
  const tempos: { tick: number; value: number }[] = [], raw: { tick: number; key: number; velocity: number; program: number; drum: boolean; volume: number }[] = [];
  let title = "", start = 0;
  for (let t = 0; t < count && r.left >= 8; t++) {
    const id = r.ascii(4), length = r.u32(), end = Math.min(r.pos + length, r.length);
    if (id !== "MTrk") { r.seek(end); t--; continue; }
    let tick = kind === 2 ? start : 0, status = 0;
    const programs = new Array(16).fill(0), volumes = new Array(16).fill(1);
    const number = () => { let v = 0, b; let n = 0; do { b = r.u8(); v = v * 128 + (b & 127); } while (b & 128 && ++n < 5); return v; };
    while (r.pos < end) {
      tick += number();
      let b = r.u8();
      if (b < 128) { if (!status) throw new Error("The MIDI file is damaged."); r.seek(r.pos - 1); b = status; } else if (b < 0xf0) status = b;
      if (b === 0xff) {
        const type = r.u8(), data = r.take(number());
        if (type === 0x51 && data.length === 3) tempos.push({ tick, value: data[0] << 16 | data[1] << 8 | data[2] });
        else if (type === 3 && !title) title = decodeText(data);
        else if (type === 0x2f) break;
      } else if (b >= 0xf0) r.skip(number());
      else {
        const channel = b & 15, a = r.u8(), c = (b & 0xe0) === 0xc0 ? 0 : r.u8();
        if (b >> 4 === 9 && c) raw.push({ tick, key: a, velocity: c, program: programs[channel], drum: channel === 9, volume: volumes[channel] });
        else if (b >> 4 === 12) programs[channel] = a;
        else if (b >> 4 === 11 && a === 7) volumes[channel] = c / 127;
        if (raw.length > MAX_NOTES) throw new Error("The song has too many notes.");
      }
    }
    start = tick;
    r.seek(end);
  }
  tempos.sort((a, b) => a.tick - b.tick); raw.sort((a, b) => a.tick - b.tick);
  let time = 0, last = 0, value = 500_000, i = 0;
  const notes = raw.map(n => {
    if (smpte) time = n.tick / smpte;
    else {
      for (; i < tempos.length && tempos[i].tick <= n.tick; i++) { time += (tempos[i].tick - last) * value / division / 1e6; last = tempos[i].tick; value = tempos[i].value; }
      time += (n.tick - last) * value / division / 1e6; last = n.tick;
    }
    const instrument = n.drum ? drumBlock(n.key) : melodyBlock(n.program);
    return { time, key: n.drum ? 66 : n.key, instrument, volume: n.velocity / 127 * n.volume };
  });
  return { title, notes };
}
const drumBlock = (key: number) => key === 35 || key === 36 || (key >= 41 && key <= 50 && ![42, 44, 46, 49].includes(key)) ? 2 : key === 38 || key === 40 || key === 39 || key === 49 || key >= 51 && key !== 56 && key < 60 ? 3 : key === 56 ? 11 : 4;
function melodyBlock(program: number): number {
  const exact = PROGRAMS.indexOf(program);
  if (exact >= 0) return exact;
  if (program < 8) return program > 3 ? 15 : 0;
  if (program < 16) return [7, 7, 10, 10, 9, 9, 8, 8][program - 8];
  if (program < 24) return 0;
  if (program < 32) return 5;
  if (program < 40 || program === 43 || program === 87) return 1;
  if (program >= 64 && program < 72) return 12;
  if (program >= 72 && program < 80) return 6;
  if (program >= 80 && program < 88) return 13;
  if (program >= 104 && program < 108) return 14;
  return program >= 112 ? 4 : 0;
}

function writeNBS(title: string, notes: Note[]): Uint8Array {
  notes = notes.filter(n => n.volume > 0);
  if (!notes.length) throw new Error("There are no notes in this MIDI file.");
  // The slowest tempo that places nearly every note within 6 ms; at most 60 ticks per second
  const start = notes[0].time, distinct = [...new Set(notes.map(n => n.time - start))];
  let tempo = 60, best = Infinity;
  for (let t = 5; t <= 60; t += 0.25) {
    let off = 0;
    for (const s of distinct) off += Math.min(0.02, Math.abs(s - Math.round(s * t) / t)) ** 2;
    const error = Math.sqrt(off / distinct.length) + t * 1e-5;
    if (error < best - 1e-9) { best = error; tempo = t; if (error < 0.003) break; }
  }
  const ticks = new Map<number, Note[]>();
  for (const n of notes) { const at = Math.round((n.time - start) * tempo), list = ticks.get(at) ?? []; list.push(n); ticks.set(at, list); }
  const order = [...ticks.keys()].sort((a, b) => a - b), layers = Math.min(65535, Math.max(...[...ticks.values()].map(l => l.length)));
  if (order.at(-1)! > 65534) throw new Error("The song is too long for Note Block Studio.");
  const w = new Writer(), text = (s: string) => { const b = encodeText(s); w.u32(b.length).add(b); };
  w.u16(0).u8(5).u8(16).u16(order.at(-1)! + 1).u16(layers);
  text(title); text(""); text(""); text("");
  w.u16(Math.round(tempo * 100)).u8(0).u8(10).u8(4).u32(0).u32(0).u32(0).u32(0).u32(0);
  text(""); w.u8(0).u8(0).u16(0);
  let last = -1;
  for (const at of order) {
    w.u16(at - last); last = at;
    const list = ticks.get(at)!.sort((a, b) => a.instrument - b.instrument || b.key - a.key);
    list.slice(0, layers).forEach(n => {
      let key = n.key - 21 - (n.instrument < 2 || n.instrument > 4 ? SHIFT[n.instrument] : 0);
      while (key < 0) key += 12;
      while (key > 87) key -= 12;
      w.u16(1).u8(n.instrument).u8(key).u8(Math.max(1, Math.min(100, Math.round(n.volume * 100)))).u8(100).u16(0);
    });
    w.u16(0);
  }
  w.u16(0);
  for (let i = 0; i < layers; i++) { text(""); w.u8(0).u8(100).u8(100); }
  return w.u8(0).done();
}

export default defineHandler("noteblock", [
  format("Note Block Studio Song", "nbs", "nbs", "audio/x-nbs", "audio", "both"),
  format("MIDI", "mid", "mid", "audio/midi", "audio", "both")
], (file, input, output) => {
  if (input.internal === output.internal) return file;
  const song = input.internal === "nbs" ? readNBS(file.bytes) : readMIDI(file.bytes);
  return result(file, output, output.internal === "mid" ? writeMIDI(song.title, song.notes) : writeNBS(song.title || file.name.replace(/\.[^.]*$/, ""), song.notes));
}, { maxBytes: 32 * 1024 * 1024 });
