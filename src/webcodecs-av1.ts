/**
 * AV1 for a video that has to get very small. At the bitrates a 10-minute clip has under a 20 MB limit, H.264 turns to
 * blocks even at 360p, where SVT-AV1 keeps 720p watchable. The browser decodes; the encoding runs in WebAssembly on
 * all cores, each on its own part of the video, on this device only.
 *
 * The encoder and the way it is used come from Pare (see av1/README.md).
 */
import type { FileData } from "./FormatHandler.ts";
import type { CompressionWatch } from "./compress.ts";
import type { Av1Encode, Av1Init, Av1Part, Av1Reply } from "./av1-worker.ts";
import { cachedFetch } from "./cached-fetch.ts";
import { canEncodeSound } from "./aac-low.ts";
import { audioFor, fitToBitrate, TIGHT_AUDIO_BPS } from "./fit-size.ts";
import wasmUrl from "./av1/av1.wasm?url";
import {
  AudioSampleSink, AudioSampleSource, BlobSource, BufferSource, BufferTarget, EncodedAudioPacketSource, EncodedPacket, EncodedPacketSink,
  EncodedVideoPacketSource, Input, MATROSKA, MP4, MPEG_TS, Mp4OutputFormat, NullTarget, Output, QTFF, WEBM,
  type InputAudioTrack, type InputVideoTrack,
} from "mediabunny";

/** Rate factors: 63 is the coarsest there is; finer than this can't be told from the original */
const COARSEST = 63, FINEST = 24;
/** The two rate factors that short tests are made at, to learn how the size of this video follows them */
const TESTS = [42, 57];
const TEST_FRAMES = 48;
/** Longest part, which starts with a keyframe: seeking stays quick, and keyframes cost little */
const PART_SECONDS = 10;
/** Container bytes for each frame of picture or sound */
const FRAME_OVERHEAD = 14;
/** Without a size limit: the rate factor for each picture quality of the Compress page, by the H.264 one it stands for */
const plainCrf = (h264: number) => h264 <= 20 ? 28 : h264 <= 25 ? 36 : 42;
/** The longest an encode should take, in seconds, for each speed setting; a slow device gets a smaller picture */
const PATIENCE = { fast: 90, balanced: 150, quality: 420 } as const;
/**
 * Presets, how long each takes against the one the tests are made at, and how much bigger whole parts come out than the
 * tests say. Slower ones look better at the same size.
 */
const PRESETS = [[6, 5.2, 1.06], [8, 3, 1.14], [9, 1.6, 1.08], [10, 1, 1]] as const;
/** A slower preset is used while the encode still ends within this: the slowest one, and those between */
const COMFORT = { fast: [0, 0], balanced: [50, 160], quality: [300, 300] } as const;
/** No sign of work from any encoder for this long means they hang */
const STALL_MS = 60_000;
const SHORT_SIDES = [1440, 1080, 720, 540, 480, 360];

/** The log of the size against the rate factor. It falls evenly up to 55 and ever faster after that. */
const curve = (crf: number) => crf <= 55 ? 55 - crf : -Math.expm1(0.18 * (crf - 55)) / 0.18;
const uncurve = (y: number) => y >= 0 ? 55 - y : 55 + Math.log1p(-y * 0.18) / 0.18;

const PRIMARIES: Record<string, string> = { bt709: "bt709", bt470bg: "bt470bg", smpte170m: "bt601", bt2020: "bt2020", smpte432: "smpte432" };
const TRANSFER: Record<string, string> = { bt709: "bt709", smpte170m: "bt601", "iec61966-2-1": "srgb" };
const MATRIX: Record<string, string> = { bt709: "bt709", bt470bg: "bt470bg", smpte170m: "bt601", "bt2020-ncl": "bt2020-ncl" };

const encoderOptions = (preset: number, crf: number, color: VideoColorSpaceInit) => [
  preset, "", `crf=${crf.toFixed(2)}`, "enable-qm=1", "keyint=10s", "use-fixed-qindex-offsets=2", "key-frame-qindex-offset=24",
  ...(color.primaries && PRIMARIES[color.primaries] ? [`color-primaries=${PRIMARIES[color.primaries]}`] : []),
  ...(color.transfer && TRANSFER[color.transfer] ? [`transfer-characteristics=${TRANSFER[color.transfer]}`] : []),
  ...(color.matrix && MATRIX[color.matrix] ? [`matrix-coefficients=${MATRIX[color.matrix]}`] : []),
  `color-range=${color.fullRange ? 1 : 0}`,
].join(";");

let compiled: Promise<WebAssembly.Module> | null = null;
const loadEncoder = () => compiled ??= cachedFetch(wasmUrl)
  .then(async r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return WebAssembly.compile(await r.arrayBuffer()); })
  .catch(e => { compiled = null; throw e; });

type Done = Extract<Av1Reply, { type: "done" }>;

/** Encoders side by side, each working on one part of the video at a time */
class Pool {
  private readonly workers: Worker[] = [];
  private failure: unknown = null;
  private fail!: (reason: unknown) => void;
  private readonly failed = new Promise<never>((_, reject) => { this.fail = e => { this.failure ??= e; reject(e); }; });
  private moved = performance.now();
  private busy = false;
  private readonly watchdog = setInterval(() => { if (this.busy && performance.now() - this.moved > STALL_MS) this.fail(new Error("the AV1 encoder stalled")); }, 1000);
  onFrames: (frames: number) => void = () => {};

  constructor(private readonly signal?: AbortSignal) {
    this.failed.catch(() => {});
    signal?.addEventListener("abort", this.abort, { once: true });
  }

  private readonly abort = () => { this.fail(this.signal?.reason ?? new DOMException("Cancelled", "AbortError")); this.close(); };

  async start(count: number, module: WebAssembly.Module, source: Blob | Uint8Array) {
    await Promise.all(Array.from({ length: count }, () => {
      const worker = new Worker(new URL("./av1-worker.ts", import.meta.url), { type: "module" });
      this.workers.push(worker);
      return this.ask(worker, { type: "init", module, source });
    }));
  }

  private ask(worker: Worker, message: Av1Init | Av1Part): Promise<Done | null> {
    if (this.failure) return Promise.reject(this.failure);
    return Promise.race([this.failed, new Promise<Done | null>(resolve => {
      worker.onmessage = ({ data }: MessageEvent<Av1Reply>) => {
        this.moved = performance.now();
        if (data.type === "progress") this.onFrames(data.frames);
        else if (data.type === "error") this.fail(new Error(data.message));
        else resolve(data.type === "done" ? data : null);
      };
      worker.onerror = e => this.fail(new Error(e.message || "the AV1 encoder could not start"));
      worker.postMessage(message);
    })]);
  }

  /** Gives each encoder the next part until there are none. `next` is asked just before a part starts. */
  async run(next: () => Av1Part | null, done: (result: Done) => void) {
    this.moved = performance.now();
    this.busy = true;
    try {
      await Promise.all(this.workers.map(async worker => {
        for (let part; (part = next());) done((await this.ask(worker, part))!);
      }));
    } finally {
      this.busy = false;
    }
  }

  close() {
    clearInterval(this.watchdog);
    this.signal?.removeEventListener("abort", this.abort);
    for (const worker of this.workers.splice(0)) worker.terminate();
  }
}

interface Sound {
  codec: "aac" | "mp3";
  packets: EncodedPacket[];
  meta?: EncodedAudioChunkMetadata;
  bytes: number;
}

/** The sound as it will be in the file: copied when it is small enough already, else as AAC */
async function readSound(track: InputAudioTrack, bps: number, signal?: AbortSignal): Promise<Sound> {
  const codec = await track.getCodec();
  const packets: EncodedPacket[] = [];
  const total = () => packets.reduce((n, p) => n + p.byteLength + FRAME_OVERHEAD, 0);
  if ((codec === "aac" || (codec === "mp3" && await track.getSampleRate() >= 32000)) && (await track.computePacketStats(500)).averageBitrate <= bps * 1.1) {
    for await (const packet of new EncodedPacketSink(track).packets()) { signal?.throwIfAborted(); packets.push(packet); }
    return { codec, packets, meta: { decoderConfig: await track.getDecoderConfig() ?? undefined }, bytes: total() };
  }
  const channels = Math.min(await track.getNumberOfChannels(), 2), sampleRate = await track.getSampleRate();
  if (!await canEncodeSound("aac", { numberOfChannels: channels, sampleRate, bitrate: bps })) bps = 96_000;
  let meta: EncodedAudioChunkMetadata | undefined;
  const source = new AudioSampleSource({
    codec: "aac", bitrate: bps, transform: { numberOfChannels: channels },
    onEncodedPacket: (packet, m) => { packets.push(packet); if (m?.decoderConfig) meta = m; },
  });
  // Only its packets are wanted, not a file
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: "fragmented" }), target: new NullTarget() });
  output.addAudioTrack(source);
  await output.start();
  try {
    for await (const sample of new AudioSampleSink(track).samples()) {
      try { signal?.throwIfAborted(); await source.add(sample); } finally { sample.close(); }
    }
    await output.finalize();
  } catch (e) {
    await output.cancel().catch(() => {});
    throw e;
  }
  return { codec: "aac", packets, meta, bytes: total() };
}

/** How many encoders run side by side: a core or two stay free for the app, and each takes memory with the picture's size */
function encodersFor(pixels: number) {
  const cores = navigator.hardwareConcurrency || 4;
  const memory = ((navigator as { deviceMemory?: number }).deviceMemory ?? 4) >= 8 ? 3000 : 1200;
  return Math.max(1, Math.min(cores > 4 ? cores - 2 : cores - 1, Math.floor(memory / (60 + 290 * pixels / (1920 * 1080)))));
}

/** Weighs each part by the bytes the source spent on it: busy scenes need more. Only for files with an index. */
async function weigh(track: InputVideoTrack, edges: number[], indexed: boolean) {
  const weights = edges.slice(1).map((end, i) => end - edges[i]);
  if (!indexed) return weights;
  const bytes = weights.map(() => 0);
  let part = 0;
  for await (const packet of new EncodedPacketSink(track).packets(undefined, undefined, { metadataOnly: true })) {
    while (part < bytes.length - 1 && packet.timestamp >= edges[part + 1] - 1e-6) part++;
    while (part > 0 && packet.timestamp < edges[part] - 1e-6) part--;
    bytes[part] += packet.byteLength;
  }
  const mean = bytes.reduce((a, b) => a + b, 0) / (edges.at(-1)! - edges[0]);
  return weights.map((seconds, i) => mean > 0 ? seconds * Math.max(bytes[i] / seconds / mean, 0.1) ** 0.6 : seconds);
}

/**
 * Makes an MP4 with AV1 of a video. Null when this can't be done here: the caller goes on as without it.
 * @param always Not only when H.264 would have to make the picture smaller to fit (where it does well enough, it is
 *   quicker and plays everywhere)
 * @param plain Without a size limit (`targetBytes` 0): the H.264 rate factor whose quality is wanted
 */
export async function compressVideoAv1(
  file: FileData, targetBytes: number, speed: "fast" | "balanced" | "quality" = "balanced", watch: CompressionWatch = {}, always = false, plain = 23,
): Promise<FileData | null> {
  if (typeof VideoDecoder === "undefined" || typeof Worker === "undefined") return null;
  const { signal } = watch;
  const fixed = targetBytes > 0 ? null : plainCrf(plain);
  if (fixed) targetBytes = Infinity;
  const limit = Math.max(targetBytes, watch.maxBytes ?? 0);
  const source = watch.source ?? file.bytes;
  const input = new Input({ formats: [MP4, QTFF, MATROSKA, WEBM, MPEG_TS], source: source instanceof Blob ? new BlobSource(source) : new BufferSource(source) });
  const closeInput = () => { try { input.dispose(); } catch { /* already gone */ } };
  signal?.addEventListener("abort", closeInput, { once: true });
  let pool: Pool | null = null;
  try {
    const video = await input.getPrimaryVideoTrack(), audio = await input.getPrimaryAudioTrack();
    if (!video || !await video.canDecode() || await video.hasHighDynamicRange()) return null;
    const first = Math.max(await video.getFirstTimestamp(), 0), end = await video.computeDuration();
    const origin = audio ? Math.min(first, Math.max(await audio.getFirstTimestamp(), 0)) : first;
    const duration = Math.max(end, audio ? await audio.computeDuration() : 0) - origin, seconds = end - first;
    if (!(seconds > 1)) return null;
    const total = targetBytes * 0.97 * 8 / duration;
    const soundBps = fixed ? 128_000 : audioFor(total, !!audio);
    const indexed = /\.(mp4|m4v|mov|qt|3gp|3g2|f4v)$/i.test(file.name);
    const fullFps = (await video.computePacketStats(indexed ? undefined : 600)).averagePacketRate || 30;
    const fullWidth = await video.getSquarePixelWidth(), fullHeight = await video.getSquarePixelHeight();
    // Where H.264 keeps the full picture sharp there is nothing to win
    // Sound that only FFmpeg can decode
    if (audio && !await audio.canDecode()) return null;
    if (!always && !fitToBitrate(fullWidth, fullHeight, fullFps, total - soundBps).height) return null;

    // Above 30 fps goes to 30: twice the frames would cost more than they show
    const rate = !fixed && fullFps > 31 && fitToBitrate(fullWidth, fullHeight, fullFps, total - soundBps).frameRate ? 30 : 0, fps = rate || fullFps;
    const color = await video.getColorSpace();
    const short = Math.min(fullWidth, fullHeight);
    const sizeFor = (side: number) => {
      const even = (n: number) => Math.max(64, Math.round(n * Math.min(side / short, 1) / 2) * 2);
      return { width: even(fullWidth), height: even(fullHeight) };
    };
    const sides = [Math.min(short, SHORT_SIDES[0]), ...SHORT_SIDES.filter(s => s < Math.min(short, SHORT_SIDES[0]))];
    const full = sizeFor(sides[0]);

    watch.onStep?.("loading");
    const sound = audio ? readSound(audio, soundBps || TIGHT_AUDIO_BPS, signal) : null;
    sound?.catch(() => {});
    const module = await loadEncoder();
    signal?.throwIfAborted();
    watch.onStep?.("encoding");
    watch.onProgress?.(0);

    // ── The parts ──
    const wanted = encodersFor(full.width * full.height);
    const count = Math.max(1, Math.ceil(seconds / Math.min(Math.max(seconds / wanted, 2), PART_SECONDS)));
    const snap = (t: number) => rate ? first + Math.round((t - first) * rate) / rate : t;
    const edges = Array.from({ length: count + 1 }, (_, i) => i === count ? end + 1 : snap(first + seconds * i / count));
    const weights = await weigh(video, [...edges.slice(0, -1), end], indexed);
    pool = new Pool(signal);
    await pool.start(Math.min(wanted, count), module, source);

    // ── Short tests all over the video: how big is it at a rate factor, and how fast is this device? ──
    let encoded = 0;
    const totalFrames = seconds * fps, testParts = Math.min(wanted, count);
    /** The tests as a share of all the work, for the progress shown */
    const testShare = Math.min(testParts * TEST_FRAMES * TESTS.length / (totalFrames + testParts * TEST_FRAMES * TESTS.length), 0.3);
    const base = { rate, origin: first, fps };
    let asked = 0;
    const testFrames = Math.max(12, Math.min(TEST_FRAMES, Math.floor(seconds / count * fps)));
    const measured = TESTS.map(() => 0);
    let testWeight = 0, testMs = 0, tested = 0;
    pool.onFrames = n => { encoded += n; watch.onProgress?.(Math.min(encoded / (testParts * testFrames), 1) * testShare); };
    const testAt = (i: number) => Math.floor((i + 0.5) * count / testParts);
    await pool.run(() => {
      if (asked >= testParts) return null;
      const i = testAt(asked++), middle = (edges[i] + Math.min(edges[i + 1], end) - testFrames / fps) / 2;
      return { type: "part", index: i, start: snap(Math.max(middle, edges[i])), end: edges[i + 1], frames: testFrames, ...base, ...full, options: TESTS.map(crf => encoderOptions(10, crf, color)), sizesOnly: true };
    }, result => {
      if (result.frames < 2) return;
      const frames = (Math.min(edges[result.index + 1], end) - edges[result.index]) * fps;
      result.encodes.forEach((e, k) => { measured[k] += e.key + e.rest / (result.frames - 1) * (frames - 1); });
      testWeight += weights[result.index];
      testMs += result.encodeMs;
      tested += result.frames * TESTS.length;
    });
    if (!testWeight || measured.some(n => !(n > 0))) return null;

    // ── The plan ──
    const soundTrack = await sound;
    const room = targetBytes * 0.985 - (soundTrack?.bytes ?? 0) - totalFrames * FRAME_OVERHEAD - 2000;
    if (room <= 0) return null;
    const slope = Math.min(Math.max(Math.log(measured[0] / measured[1]) / (curve(TESTS[0]) - curve(TESTS[1])), 0.03), 0.2);
    let level = (Math.log(measured[0] / testWeight) - slope * curve(TESTS[0]) + Math.log(measured[1] / testWeight) - slope * curve(TESTS[1])) / 2;
    const allWeight = weights.reduce((a, b) => a + b, 0);
    /** Bytes of a unit of weight at the full size */
    const bytesAt = (crf: number) => Math.exp(level + slope * curve(crf));
    const crfFor = (bytesPerWeight: number) => uncurve((Math.log(bytesPerWeight) - level) / slope);

    const aimed = (shrunk: number) => fixed ?? crfFor(room / allWeight / shrunk);

    // The largest picture that fits, and that this device gets through in time
    const secondsAt = (share: number, encoders: number) => testMs / 1000 / tested * totalFrames * share / encoders * 1.5;
    let picture = full, share = 1, shrunk = 1, encoders = Math.min(wanted, count);
    for (const side of sides) {
      picture = sizeFor(side);
      share = picture.width * picture.height / (full.width * full.height);
      shrunk = share ** 0.75;
      encoders = Math.min(wanted, count);
      if (aimed(shrunk) <= COARSEST - 1 && secondsAt(share, encoders) <= PATIENCE[speed]) break;
    }
    const time = secondsAt(share, encoders);
    if (aimed(shrunk) > COARSEST || time > PATIENCE[speed] * 1.5) return null;
    const [preset, cost, bigger] = PRESETS.find((p, i) => time * p[1] <= COMFORT[speed][i ? 1 : 0]) ?? PRESETS.at(-1)!;
    level += Math.log(bigger);
    const planned = Math.min(Math.max(aimed(shrunk), FINEST), COARSEST);
    console.log(`[av1] ${picture.width}x${picture.height}${rate ? ` at ${rate} fps` : ""}, preset ${preset}, rate factor ${planned.toFixed(1)}, ${encoders} encoders, about ${Math.round(time * cost)} s`);

    // ── The encode: each part's rate factor follows from what the parts before it really took ──
    const results: (Done & { crf: number })[] = [];
    const sizeOf = (e: Av1Encode) => e.key + e.rest;
    const running = new Map<number, number>();
    const crfs = new Map<number, number>();
    const clamp = (crf: number) => Math.min(Math.max(crf, FINEST), COARSEST);
    const partFor = (i: number, crf: number): Av1Part => {
      crfs.set(i, crf);
      return { type: "part", index: i, start: edges[i], end: edges[i + 1], ...base, ...picture, options: [encoderOptions(preset, crf, color)] };
    };
    // Spread over the video, so the first ones speak for all of it
    const order = Array.from({ length: count }, (_, i) => i);
    const stride = Math.max(1, Math.round(count / encoders));
    order.sort((a, b) => a % stride - b % stride || a - b);
    encoded = 0;
    let goal = totalFrames;
    pool.onFrames = n => { encoded += n; watch.onProgress?.(testShare + (1 - testShare) * Math.min(encoded / goal, 1)); };
    const began = performance.now();
    let spent = 0, expected = 0;
    /** How the real sizes compare with the plan's, trusted more with every part that is done */
    const drift = () => { const doubt = bytesAt(planned) * shrunk * allWeight / count; return (spent + doubt) / (expected + doubt); };
    await pool.run(() => {
      const i = order.shift();
      if (i === undefined) return null;
      const open = [...running.values()].reduce((a, b) => a + b, 0) * drift();
      const left = weights[i] + order.reduce((n, k) => n + weights[k], 0);
      const crf = fixed ?? clamp(Math.min(Math.max(crfFor(Math.max(room - spent - open, 1) / left / shrunk / drift()), planned - 6), planned + 6));
      running.set(i, bytesAt(crf) * shrunk * weights[i]);
      return partFor(i, crf);
    }, result => {
      expected += running.get(result.index)!;
      running.delete(result.index);
      spent += sizeOf(result.encodes[0]);
      results[result.index] = { ...result, crf: crfs.get(result.index)! };
    });

    // ── Over the limit after all (short videos have no parts to learn from): the biggest parts once more ──
    const hardRoom = limit * 0.995 - (soundTrack?.bytes ?? 0) - totalFrames * FRAME_OVERHEAD - 2000;
    for (let round = 0; spent > hardRoom; round++) {
      if (round === 3) return null;
      watch.onStep?.("again");
      const over = spent - (hardRoom + room) / 2;
      const again: number[] = [];
      let saved = 0;
      // Each gives up to a third of its size
      for (const r of [...results].filter(r => r.crf < COARSEST - 0.2).sort((a, b) => sizeOf(b.encodes[0]) - sizeOf(a.encodes[0]))) {
        if (saved >= over) break;
        again.push(r.index);
        saved += sizeOf(r.encodes[0]) / 3;
      }
      if (!again.length) return null;
      const part = Math.max(1 - over / again.reduce((n, i) => n + sizeOf(results[i].encodes[0]), 0), 0.6);
      encoded = 0;
      goal = again.length * totalFrames / count;
      await pool.run(() => {
        const i = again.shift();
        return i === undefined ? null : partFor(i, clamp(uncurve(curve(results[i].crf) + Math.log(part * 0.97) / slope)));
      }, result => {
        spent += sizeOf(result.encodes[0]) - sizeOf(results[result.index].encodes[0]);
        results[result.index] = { ...result, crf: crfs.get(result.index)! };
      });
    }
    pool.close();

    // ── The file ──
    const { av1Config } = await import("./av1/config.ts");
    const output = new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target: new BufferTarget() });
    const pictures = new EncodedVideoPacketSource("av1");
    output.addVideoTrack(pictures, { rotation: await video.getRotation(), flip: await video.getFlip() });
    const sounds = soundTrack ? new EncodedAudioPacketSource(soundTrack.codec) : null;
    if (sounds) output.addAudioTrack(sounds);
    await output.start();
    const packets = results.flatMap(r => r.encodes[0].packets);
    const config = { ...av1Config(results.find(r => r.headers.length)!.headers, picture.width, picture.height), colorSpace: color };
    let heard = 0;
    for (let i = 0; i < packets.length; i++) {
      const { data, time, key } = packets[i];
      for (; sounds && heard < soundTrack!.packets.length && soundTrack!.packets[heard].timestamp <= time; heard++) await addSound(heard);
      const lasts = Math.max((packets[i + 1]?.time ?? Math.max(end, time + 1 / fps)) - time, 0.001);
      await pictures.add(new EncodedPacket(data, key ? "key" : "delta", time - origin, lasts), i ? undefined : { decoderConfig: config });
    }
    for (; sounds && heard < soundTrack!.packets.length; heard++) await addSound(heard);
    async function addSound(i: number) {
      const packet = soundTrack!.packets[i];
      // Sound that begins before the file does (an encoder's run-in) can't be placed
      if (packet.timestamp - origin < 0) return;
      await sounds!.add(packet.clone({ timestamp: packet.timestamp - origin }), soundTrack!.meta);
    }
    await output.finalize();
    signal?.throwIfAborted();
    const bytes = new Uint8Array((output.target as BufferTarget).buffer!);
    if (bytes.length > limit) return null;
    return { name: file.name.replace(/\.[^.]+$/, "") + ".mp4", bytes };
  } catch (e) {
    signal?.throwIfAborted();
    console.warn(`[av1] couldn't compress "${file.name}", using H.264:`, e);
    return null;
  } finally {
    pool?.close();
    signal?.removeEventListener("abort", closeInput);
    closeInput();
  }
}
