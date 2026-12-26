/// <reference lib="webworker" />
/** Encodes parts of one video with SVT-AV1 on one thread. The page runs several (see webcodecs-av1.ts). */
import { BlobSource, BufferSource, Input, MATROSKA, MP4, MPEG_TS, QTFF, VideoSampleSink, WEBM, type VideoSample } from "mediabunny";
import createAv1, { type Av1Module } from "./av1/av1.mjs";

export interface Av1Init {
  type: "init";
  module: WebAssembly.Module;
  source: Blob | Uint8Array;
}
export interface Av1Part {
  type: "part";
  index: number;
  /** Seconds of the source: from the first up to, not including, the last */
  start: number;
  end: number;
  /** The most frames to encode, for a test */
  frames?: number;
  /** Frames a second to keep, counted from `origin`, or 0 for all */
  rate: number;
  origin: number;
  fps: number;
  width: number;
  height: number;
  /** One encode for each: "preset;tune;key=value;…" */
  options: string[];
  /** Only the sizes are wanted */
  sizesOnly?: boolean;
}
export interface Av1Encode {
  /** Bytes of the keyframe it starts with, and of all the frames after it */
  key: number;
  rest: number;
  packets: { data: Uint8Array<ArrayBuffer>; time: number; key: boolean }[];
}
export type Av1Reply =
  | { type: "ready" }
  | { type: "progress"; frames: number }
  | { type: "done"; index: number; frames: number; encodeMs: number; headers: Uint8Array<ArrayBuffer>; encodes: Av1Encode[] }
  | { type: "error"; message: string };

const NV12 = 0x0004;

let av1: Av1Module, sink: VideoSampleSink;
let staging = 0, stagingSize = 0;

const post = (message: Av1Reply, transfer: Transferable[] = []) => self.postMessage(message, transfer);

/** Copies a decoded frame out once, and scales it into each encoder's planes. The colours stay as they are. */
async function loadFrame(sample: VideoSample, encoders: number[], width: number, height: number) {
  const { format } = sample;
  if (format !== "NV12" && format !== "I420") throw new Error(`frames of an unsupported kind (${format})`);
  const size = sample.allocationSize();
  if (size > stagingSize) {
    if (staging) av1._free(staging);
    staging = av1._malloc(size);
    stagingSize = staging ? size : 0;
    if (!staging) throw new Error("out of memory");
  }
  const planes = await sample.copyTo(new Uint8Array(av1.HEAPU8.buffer, staging, size));
  const w = sample.visibleRect.width, h = sample.visibleRect.height, cw = (w + 1) >> 1, ch = (h + 1) >> 1;
  for (const enc of encoders) {
    const scale = (from: number, sw: number, sh: number, channels: number, to: number, offset: number, dw: number, dh: number, step: number) => {
      if (av1._scale_plane(staging + planes[from].offset, planes[from].stride, sw, sh, 1, channels,
        av1._enc_plane(enc, to) + offset, av1._enc_stride(enc, to), dw, dh, 1, step, 0, 255)) throw new Error("out of memory");
    };
    scale(0, w, h, 1, 0, 0, width, height, 1);
    if (format === "NV12") scale(1, cw, ch, 2, 1, 0, width / 2, height / 2, 2);
    else {
      scale(1, cw, ch, 1, 1, 0, width / 2, height / 2, 2);
      scale(2, cw, ch, 1, 1, 1, width / 2, height / 2, 2);
    }
  }
}

async function encodePart(part: Av1Part) {
  const { width, height, rate, origin } = part;
  const encoders: number[] = [];
  const encodes: Av1Encode[] = part.options.map(() => ({ key: 0, rest: 0, packets: [] }));
  const times: number[] = [];
  let encodeMs = 0, reported = 0, lastSlot = -1;
  const take = (i: number, size: number) => {
    if (size <= 0) return;
    const enc = encoders[i], pointer = av1._enc_payload(enc), key = !!av1._enc_out_keyframe(enc);
    if (encodes[i].key) encodes[i].rest += size;
    else encodes[i].key = size;
    if (!part.sizesOnly) encodes[i].packets.push({ data: av1.HEAPU8.slice(pointer, pointer + size), time: times[av1._enc_out_pts(enc)], key });
  };
  const timed = (work: () => void) => { const t = performance.now(); work(); encodeMs += performance.now() - t; };
  try {
    for await (const sample of sink.samples(part.start, part.end)) {
      try {
        const time = sample.timestamp;
        // The first frame may be the one before the start
        if (time < part.start - 1e-6) continue;
        if (time >= part.end - 1e-6 || (part.frames && times.length >= part.frames)) break;
        if (rate) {
          const slot = Math.floor((time - origin) * rate + 1e-3);
          if (slot === lastSlot) continue;
          lastSlot = slot;
        }
        if (!encoders.length) {
          for (const text of part.options) {
            const options = av1.stringToNewUTF8(text);
            const enc = av1._enc_open(width, height, Math.round(part.fps * 1000), 1000, NV12, options);
            av1._free(options);
            if (!enc) throw new Error(`the encoder refused "${text}"`);
            encoders.push(enc);
          }
        }
        await loadFrame(sample, encoders, width, height);
        times.push(time);
        timed(() => encoders.forEach((enc, i) => take(i, av1._enc_encode(enc, times.length - 1))));
        if (times.length - reported >= 8) { post({ type: "progress", frames: times.length - reported }); reported = times.length; }
      } finally {
        sample.close();
      }
    }
    timed(() => encoders.forEach((enc, i) => { for (let size; (size = av1._enc_flush(enc)) >= 0;) take(i, size); }));
    const headers = encoders.length ? av1.HEAPU8.slice(av1._enc_headers_ptr(encoders[0]), av1._enc_headers_ptr(encoders[0]) + av1._enc_headers(encoders[0])) : new Uint8Array(0);
    post({ type: "progress", frames: times.length - reported });
    post({ type: "done", index: part.index, frames: times.length, encodeMs, headers, encodes },
      encodes.flatMap(e => e.packets.map(p => p.data.buffer)));
  } finally {
    encoders.forEach(enc => av1._enc_close(enc));
  }
}

self.onmessage = async ({ data }: MessageEvent<Av1Init | Av1Part>) => {
  try {
    if (data.type === "part") return await encodePart(data);
    av1 = await createAv1({
      print() {}, printErr() {},
      instantiateWasm: (imports, done) => { void WebAssembly.instantiate(data.module, imports).then(instance => done(instance, data.module)); return {}; },
    });
    const source = data.source instanceof Blob ? new BlobSource(data.source) : new BufferSource(data.source);
    const track = await new Input({ formats: [MP4, QTFF, MATROSKA, WEBM, MPEG_TS], source }).getPrimaryVideoTrack();
    if (!track) throw new Error("no video track");
    sink = new VideoSampleSink(track);
    post({ type: "ready" });
  } catch (e) {
    post({ type: "error", message: e instanceof Error ? e.message : String(e) });
  }
};
