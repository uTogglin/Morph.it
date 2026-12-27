/// <reference lib="webworker" />
/** Encodes parts of one video with SVT-AV1 on one thread. The page runs several (see webcodecs-av1.ts). */
import { BlobSource, Input, MATROSKA, MP4, MPEG_TS, QTFF, VideoSampleSink, WEBM, type VideoSample } from "mediabunny";
import createAv1, { type Av1Module } from "./av1/av1.mjs";
import { decodes } from "./decodes.ts";

export interface Av1Init {
  type: "init";
  module: WebAssembly.Module;
  source: Blob;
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
  /** `frames` more went in; so far `out` came out, as `bytes` */
  | { type: "progress"; index: number; frames: number; out: number; bytes: number }
  | { type: "done"; index: number; frames: number; ms: number; headers: Uint8Array<ArrayBuffer>; encodes: Av1Encode[] }
  | { type: "error"; message: string };

const NV12 = 0x0004;
/** What _enc_flush gives once all is out; anything else below 0 is an error */
const FLUSHED = -1;
/** Up to this size a processor decodes a frame quicker than it would be fetched from the graphics card */
const SOFTWARE_PIXELS = 2560 * 1440;

let av1: Av1Module, sink: VideoSampleSink;
/** The graphics card decodes. All encoders ask it for their first frame at once, a wait that says nothing about how fast they are. */
let onCard = false;
let staging = 0, stagingSize = 0;

const post = (message: Av1Reply, transfer: Transferable[] = []) => self.postMessage(message, transfer);

/** A decoded frame on its way out of the decoder */
interface Loaded {
  bytes: Uint8Array;
  nv12: boolean;
  width: number;
  height: number;
  planes: Promise<PlaneLayout[]>;
}
/** Frames fetched while the encoder works on the ones before: it never waits for the graphics card */
const AHEAD = 4;
const spare: Uint8Array[] = [];

function fetchFrame(sample: VideoSample): Loaded {
  const { format } = sample;
  if (format !== "NV12" && format !== "I420") throw new Error(`frames of an unsupported kind (${format})`);
  const size = sample.allocationSize();
  let bytes = spare.pop();
  if (!bytes || bytes.length < size) bytes = new Uint8Array(size);
  const { width, height } = sample.visibleRect;
  const planes = sample.copyTo(bytes).finally(() => sample.close());
  planes.catch(() => {});
  return { bytes, nv12: format === "NV12", width, height, planes };
}

/** Brings a frame into each encoder's planes, scaled if it has another size. The colours stay as they are. */
function loadFrame({ bytes, nv12, width: w, height: h }: Loaded, planes: PlaneLayout[], encoders: number[], width: number, height: number) {
  const cw = (w + 1) >> 1, ch = (h + 1) >> 1;
  if (w === width && h === height) {
    const memory = av1.HEAPU8;
    for (const enc of encoders) {
      const rows = ({ offset, stride }: PlaneLayout, plane: number, length: number, count: number) => {
        const to = av1._enc_plane(enc, plane), step = av1._enc_stride(enc, plane);
        if (stride === step) memory.set(bytes.subarray(offset, offset + stride * (count - 1) + length), to);
        else for (let y = 0; y < count; y++) memory.set(bytes.subarray(offset + y * stride, offset + y * stride + length), to + y * step);
      };
      rows(planes[0], 0, w, h);
      if (nv12) rows(planes[1], 1, cw * 2, ch);
      else {
        const [, u, v] = planes, to = av1._enc_plane(enc, 1), step = av1._enc_stride(enc, 1);
        for (let y = 0; y < ch; y++) {
          for (let x = 0, at = to + y * step, i = u.offset + y * u.stride, j = v.offset + y * v.stride; x < cw; x++, at += 2) {
            memory[at] = bytes[i + x];
            memory[at + 1] = bytes[j + x];
          }
        }
      }
    }
    return;
  }
  if (bytes.length > stagingSize) {
    if (staging) av1._free(staging);
    staging = av1._malloc(bytes.length);
    stagingSize = staging ? bytes.length : 0;
    if (!staging) throw new Error("out of memory");
  }
  av1.HEAPU8.set(bytes, staging);
  for (const enc of encoders) {
    const scale = (from: number, sw: number, sh: number, channels: number, to: number, offset: number, dw: number, dh: number, step: number) => {
      if (av1._scale_plane(staging + planes[from].offset, planes[from].stride, sw, sh, 1, channels,
        av1._enc_plane(enc, to) + offset, av1._enc_stride(enc, to), dw, dh, 1, step, 0, 255)) throw new Error("out of memory");
    };
    scale(0, w, h, 1, 0, 0, width, height, 1);
    if (nv12) scale(1, cw, ch, 2, 1, 0, width / 2, height / 2, 2);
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
  const fetched: { frame: Loaded; time: number }[] = [];
  let began = performance.now(), reported = 0, lastSlot = -1, taken = 0;
  const take = (i: number, size: number) => {
    // Frames would be missing without a word
    if (size < 0) throw new Error(`the encoder failed (${size})`);
    if (!size) return;
    const enc = encoders[i], pointer = av1._enc_payload(enc), key = !!av1._enc_out_keyframe(enc);
    if (encodes[i].key) encodes[i].rest += size;
    else encodes[i].key = size;
    if (!part.sizesOnly) encodes[i].packets.push({ data: av1.HEAPU8.slice(pointer, pointer + size), time: times[av1._enc_out_pts(enc)], key });
  };
  const report = () => {
    post({ type: "progress", index: part.index, frames: times.length - reported, out: encodes[0].packets.length, bytes: encodes[0].key + encodes[0].rest });
    reported = times.length;
  };
  const encodeNext = async () => {
    const { frame, time } = fetched.shift()!;
    loadFrame(frame, await frame.planes, encoders, width, height);
    spare.push(frame.bytes);
    times.push(time);
    encoders.forEach((enc, i) => take(i, av1._enc_encode(enc, times.length - 1)));
    if (times.length - reported >= 8) report();
  };
  try {
    for await (const sample of sink.samples(part.start, part.end)) {
      let kept = false;
      try {
        const time = sample.timestamp;
        // The first frame may be the one before the start
        if (time < part.start - 1e-6) continue;
        if (time >= part.end - 1e-6 || (part.frames && taken >= part.frames)) break;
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
        if (onCard && !taken) began = performance.now();
        fetched.push({ frame: fetchFrame(sample), time });
        kept = true;
        taken++;
      } finally {
        if (!kept) sample.close();
      }
      if (fetched.length >= AHEAD) await encodeNext();
    }
    while (fetched.length) await encodeNext();
    encoders.forEach((enc, i) => { for (let size; (size = av1._enc_flush(enc)) !== FLUSHED;) take(i, size); });
    const headers = encoders.length ? av1.HEAPU8.slice(av1._enc_headers_ptr(encoders[0]), av1._enc_headers_ptr(encoders[0]) + av1._enc_headers(encoders[0])) : new Uint8Array(0);
    report();
    post({ type: "done", index: part.index, frames: times.length, ms: performance.now() - began, headers, encodes },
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
      // Its memory may not be there, which createAv1 would wait for without end
      instantiateWasm: (imports, done) => {
        WebAssembly.instantiate(data.module, imports).then(instance => done(instance, data.module))
          .catch(e => post({ type: "error", message: `the AV1 encoder could not start: ${e instanceof Error ? e.message : e}` }));
        return {};
      },
    });
    const track = await new Input({ formats: [MP4, QTFF, MATROSKA, WEBM, MPEG_TS], source: new BlobSource(data.source) }).getPrimaryVideoTrack();
    if (!track) throw new Error("no video track");
    // Decoding on the processor hands frames over at once, where many encoders would queue for the graphics card to do it
    const config = await track.getDecoderConfig(), hardwareAcceleration = "prefer-software";
    const small = await track.getCodedWidth() * await track.getCodedHeight() <= SOFTWARE_PIXELS;
    onCard = !(config && small && await decodes(config, hardwareAcceleration));
    sink = new VideoSampleSink(track, onCard ? undefined : { hardwareAcceleration });
    post({ type: "ready" });
  } catch (e) {
    post({ type: "error", message: e instanceof Error ? e.message : String(e) });
  }
};
