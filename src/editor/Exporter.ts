// ── Exporter ──────────────────────────────────────────────────────────────────
// Renders the full timeline to an MP4 (H.264 + AAC) or WebM (VP9/VP8 + Opus)
// file. Load this module lazily, it pulls in mediabunny.
//
//   1. ClipFrames decodes the clips, EffectChain applies their effects.
//   2. ProjectAudio mixes the sound in chunks of a few seconds.
//   3. mediabunny encodes and muxes both, and slows the renderer down when the
//      encoders can't keep up. The file is collected in blobs, not in memory.
//
// If an encoder fails or hangs, the export starts over with the next one.

import {
  AudioBufferSource, BlobSource, CanvasSource, Input, MP4, Mp4OutputFormat, NullTarget, Output,
  Quality, WEBM, WebMOutputFormat, canEncodeAudio,
} from 'mediabunny';
import type { Project, Clip } from './types.ts';
import { clipActiveAt, clipSourceTime, adjustmentClipActiveAt, cloneProject } from './types.ts';
import { EffectChain } from './EffectChain.ts';
import { ClipFrames, ExportMedia, SourceError } from './ExportDecoder.ts';
import { ProjectAudio } from './AudioExport.ts';
import { BlobWriter } from './MediaFile.ts';
import { evaluateEffectParam } from './KeyframeEngine.ts';
import { TextRenderer } from './TextRenderer.ts';
import { textClipActiveAt } from './TextClip.ts';

export type ExportFormat  = 'mp4' | 'webm';
export type ExportQuality = 'high' | 'standard' | 'small';

export interface ExportOptions {
  /** Default: MP4 if the browser can encode it, otherwise WebM. */
  format?: ExportFormat;
  /** Default: 'standard'. */
  quality?: ExportQuality;
  /** Output size. Default: the project's. Odd sizes are rounded up, since video codecs need even ones. */
  width?: number;
  height?: number;
  /** Called with 0–1 progress. */
  onProgress?: (progress: number) => void;
  /** AbortSignal — reject and clean up if aborted. */
  signal?: AbortSignal;
  /** Called about anything the user should know, e.g. missing sound or GPU limits. */
  onWarning?: (msg: string) => void;
}

export interface ExportResult {
  blob:     Blob;
  mimeType: string;
  filename: string;
}

// ── Formats ───────────────────────────────────────────────────────────────────

type VideoCodec = 'avc' | 'vp9' | 'vp8';
interface VideoEncoderChoice {
  codec: VideoCodec;
  hardwareAcceleration: 'no-preference' | 'prefer-software';
}

/** In the order in which they are tried. */
const ENCODERS: Record<ExportFormat, VideoEncoderChoice[]> = {
  mp4: [
    { codec: 'avc', hardwareAcceleration: 'no-preference' },
    { codec: 'avc', hardwareAcceleration: 'prefer-software' },
  ],
  webm: [
    { codec: 'vp9', hardwareAcceleration: 'no-preference' },
    { codec: 'vp9', hardwareAcceleration: 'prefer-software' },
    { codec: 'vp8', hardwareAcceleration: 'prefer-software' },
  ],
};

/** Bits per pixel and frame. */
const BITS: Record<ExportFormat, Record<ExportQuality, number>> = {
  mp4:  { high: 0.2,  standard: 0.12, small: 0.06 },
  webm: { high: 0.14, standard: 0.07, small: 0.035 },
};

const AUDIO: Record<ExportFormat, { codec: 'aac' | 'opus'; bitrate: number }> = {
  mp4:  { codec: 'aac',  bitrate: 192_000 },
  webm: { codec: 'opus', bitrate: 160_000 },
};

const KEYFRAME_SECONDS = 2;

/** Give up on an encoder if nothing happens for this long (some hardware encoders hang). */
const STALL_SECONDS = 30;

const even = (n: number) => Math.max(2, Math.round(n) + Math.round(n) % 2);

export function videoBitrate(
  format: ExportFormat, quality: ExportQuality, width: number, height: number, frameRate: number,
): number {
  return Math.max(100_000, Math.round(width * height * frameRate * BITS[format][quality]));
}

/** Approximate size of the exported file in bytes. */
export function estimateSize(project: Project, format: ExportFormat, quality: ExportQuality, width: number, height: number): number {
  return (videoBitrate(format, quality, width, height, project.frameRate) + AUDIO[format].bitrate) / 8 * project.duration;
}

const encoderChecks = new Map<string, Promise<boolean>>();

/**
 * Whether an encoder works at this size. Browsers claim support for encoders
 * that then fail to start, so this really encodes a frame.
 */
function encoderWorks(choice: VideoEncoderChoice, width: number, height: number, bitrate: number, frameRate: number): Promise<boolean> {
  const key = [choice.codec, choice.hardwareAcceleration, width, height, bitrate].join();
  let check = encoderChecks.get(key);
  if (!check) {
    const run = async () => {
      const canvas = new OffscreenCanvas(width, height);
      canvas.getContext('2d')!.fillRect(0, 0, width, height);
      const output = new Output({
        format: choice.codec === 'avc' ? new Mp4OutputFormat({ fastStart: false }) : new WebMOutputFormat(),
        target: new NullTarget(),
      });
      let packets = 0;
      const source = new CanvasSource(canvas, {
        ...choice, quality: new Quality({ bitrate }), onEncodedPacket: () => packets++,
      });
      output.addVideoTrack(source, { frameRate });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          (async () => {
            await output.start();
            await source.add(0, 1 / frameRate);
            await output.finalize();
          })(),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), 8000); }),
        ]);
        return packets > 0;
      } catch (e) {
        console.info(`[Exporter] ${key} does not work:`, e);
        void output.cancel().catch(() => {});
        return false;
      } finally {
        clearTimeout(timer);
      }
    };
    encoderChecks.set(key, check = run());
    // It may only have been busy, so look again next time
    void check.then(works => { if (!works) encoderChecks.delete(key); });
  }
  return check;
}

async function workingEncoder(
  format: ExportFormat, quality: ExportQuality, width: number, height: number, frameRate: number, from = 0,
): Promise<number> {
  const bitrate = videoBitrate(format, quality, width, height, frameRate);
  for (let i = from; i < ENCODERS[format].length; i++) {
    if (await encoderWorks(ENCODERS[format][i], width, height, bitrate, frameRate)) return i;
  }
  return -1;
}

function audioConfig(format: ExportFormat, sampleRate: number) {
  const { codec, bitrate } = AUDIO[format];
  return { codec, quality: new Quality({ bitrate }), sampleRate, numberOfChannels: 2 };
}

/** The formats this browser can encode at this size, best first. */
export async function getExportFormats(
  project: Project, width = project.width, height = project.height, quality: ExportQuality = 'standard',
): Promise<ExportFormat[]> {
  if (typeof VideoEncoder === 'undefined') return [];
  const formats: ExportFormat[] = [];
  for (const format of ['mp4', 'webm'] as const) {
    const { codec, ...audio } = audioConfig(format, project.sampleRate);
    if (await canEncodeAudio(codec, audio) &&
        await workingEncoder(format, quality, even(width), even(height), project.frameRate) >= 0) formats.push(format);
  }
  return formats;
}

// ── Public API ────────────────────────────────────────────────────────────────

const aborted = () => new DOMException('Export aborted', 'AbortError');

export class Exporter {
  /**
   * Render the project to a video file. Uses its own EffectChain and decoders,
   * so the live preview is unaffected.
   */
  static async export(project: Project, opts: ExportOptions = {}): Promise<ExportResult> {
    if (typeof VideoEncoder === 'undefined') throw new Error('This browser can\'t encode video (it has no WebCodecs).');
    if (!(project.duration > 0)) throw new Error('Project has no content to export.');
    const { signal, onWarning, quality = 'standard' } = opts;
    if (signal?.aborted) throw aborted();

    project = cloneProject(project); // The user may go on editing
    const width = even(opts.width ?? project.width), height = even(opts.height ?? project.height);
    const format = opts.format ?? (await getExportFormats(project, width, height, quality))[0];
    if (!format) throw new Error(`This browser can't encode video at ${width}×${height}.`);

    // Each warning only once, also when the export has to start over
    const warned = new Set<string>();
    const warn = (msg: string) => { if (!warned.has(msg)) { warned.add(msg); onWarning?.(msg); } };

    let lastError: unknown;
    for (let i = 0; (i = await workingEncoder(format, quality, width, height, project.frameRate, i)) >= 0; i++) {
      if (signal?.aborted) throw aborted();
      if (lastError) warn('The video encoder failed. Trying again with a more reliable one…');
      try {
        const blob = await runAttempt(project, { ...opts, format, quality, width, height, onWarning: warn }, ENCODERS[format][i]);
        const filename = `${sanitizeFilename(project.name)}.${format}`;
        return { blob, mimeType: blob.type, filename };
      } catch (e) {
        if (signal?.aborted) throw aborted();
        if (e instanceof SourceError) throw e;
        console.warn(`[Exporter] Failed with ${ENCODERS[format][i].codec}, ${ENCODERS[format][i].hardwareAcceleration}:`, e);
        lastError = e;
      }
    }
    if (signal?.aborted) throw aborted();
    if (!lastError) throw new Error(`This browser can't encode ${format.toUpperCase()} video at ${width}×${height}. Try another format or a smaller size.`);
    throw new Error(
      `The video encoder failed (${lastError instanceof Error ? lastError.message : lastError}). ` +
      'Try another format or a smaller size.', { cause: lastError });
  }
}

// ── One attempt ───────────────────────────────────────────────────────────────

type AttemptOptions = ExportOptions & { format: ExportFormat; quality: ExportQuality; width: number; height: number };

/** Runs a render, but stops waiting for it when it's cancelled or hangs. */
async function runAttempt(project: Project, opts: AttemptOptions, encoder: VideoEncoderChoice): Promise<Blob> {
  const { signal } = opts;
  const render = new Render(project, opts, encoder);
  let watchdog: ReturnType<typeof setInterval> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      render.run(),
      new Promise<never>((_, reject) => {
        onAbort = () => reject(aborted());
        signal?.addEventListener('abort', onAbort);
        if (signal?.aborted) onAbort();
        // Counts ticks instead of reading the clock, so that a sleeping computer isn't a stall
        let last = -1, idle = 0;
        watchdog = setInterval(() => {
          idle = render.activity === last ? idle + 1 : 0;
          last = render.activity;
          if (idle >= STALL_SECONDS) reject(new Error('it stopped responding'));
        }, 1000);
      }),
    ]);
  } finally {
    clearInterval(watchdog);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
    render.dispose();
  }
}

class Render {
  /** Changes whenever something was done. */
  activity = 0;

  private disposed = false;
  private media = new ExportMedia();
  private frames = new Map<string, ClipFrames>();
  private writer = new BlobWriter();
  private output: Output;
  private effectChain: EffectChain;
  private textRenderer: TextRenderer;
  /** Where the layers are composited, in project size. */
  private canvas: OffscreenCanvas;
  private ctx: OffscreenCanvasRenderingContext2D;

  constructor(private project: Project, private opts: AttemptOptions, private encoder: VideoEncoderChoice) {
    const { width, height } = project;
    this.effectChain  = new EffectChain(width, height, opts.onWarning);
    this.textRenderer = new TextRenderer(width, height);
    this.canvas = new OffscreenCanvas(width, height);
    this.ctx    = this.canvas.getContext('2d')!;
    this.output = new Output({
      // Space for the index is reserved at the start, so that the file also plays while downloading
      format: opts.format === 'mp4' ? new Mp4OutputFormat({ fastStart: 'reserve' }) : new WebMOutputFormat(),
      target: this.writer.target(),
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const frames of this.frames.values()) frames.dispose();
    this.frames.clear();
    this.media.dispose();
    this.effectChain.dispose();
    if (this.output.state !== 'finalized') void this.output.cancel().catch(() => {});
  }

  private check(): void {
    if (this.disposed) throw aborted();
    this.activity++;
  }

  async run(): Promise<Blob> {
    const { project, output, opts: { format, quality, width, height, onProgress, onWarning } } = this;
    const { frameRate, duration, sampleRate } = project;
    // The tolerance keeps rounding errors from adding a frame
    const totalFrames = Math.max(1, Math.ceil(duration * frameRate - 1e-6));

    // ── Tracks ────────────────────────────────────────────────────────────────
    let target = this.canvas;
    let scale: OffscreenCanvasRenderingContext2D | null = null;
    if (width !== project.width || height !== project.height) {
      target = new OffscreenCanvas(width, height);
      scale  = target.getContext('2d')!;
      scale.imageSmoothingQuality = 'high';
    }
    let packets = 0;
    const video = new CanvasSource(target, {
      ...this.encoder,
      quality: new Quality({ bitrate: videoBitrate(format, quality, width, height, frameRate) }),
      keyFrameInterval: KEYFRAME_SECONDS,
      onEncodedPacket: () => { packets++; this.activity++; },
    });
    output.addVideoTrack(video, { frameRate, maximumPacketCount: totalFrames + 1 });

    const sound = await ProjectAudio.open(project, this.media, onWarning);
    this.check();
    let audio: AudioBufferSource | null = null;
    if (sound) {
      const { codec, quality } = audioConfig(format, sampleRate);
      audio = new AudioBufferSource({ codec, quality, onEncodedPacket: () => { this.activity++; } });
      output.addAudioTrack(audio, { maximumPacketCount: Math.ceil(duration * sampleRate / 512 * 1.1) + 16 });
    }
    await this.warnAboutCutOffFiles();
    await output.start();

    // ── Main loop ─────────────────────────────────────────────────────────────
    // The next chunk of sound is mixed while the frames before it are rendered
    const chunks = sound?.chunks();
    const mixNext = () => {
      const next = chunks!.next();
      next.catch(() => {}); // Reported when it's awaited
      return next;
    };
    let nextChunk = chunks && mixNext();
    let audioTime = 0;
    const addAudio = async (until: number) => {
      while (nextChunk && audioTime <= until) {
        const { value, done } = await nextChunk;
        this.check();
        if (done || !value) { nextChunk = undefined; break; }
        nextChunk = mixNext();
        await audio!.add(value);
        this.check();
        audioTime += value.duration;
      }
    };

    let lastYield = performance.now();
    for (let i = 0; i < totalFrames; i++) {
      const t = i / frameRate;
      await addAudio(t);
      await this.renderFrame(i, totalFrames);
      this.check();
      if (scale) scale.drawImage(this.canvas, 0, 0, width, height);
      await video.add(t, 1 / frameRate);
      this.check();
      onProgress?.((i + 1) / totalFrames * 0.99);

      if (performance.now() - lastYield > 40) {
        await yieldToMain();
        lastYield = performance.now();
        this.check();
      }
    }
    await addAudio(Infinity);
    audio?.close();
    video.close();
    await output.finalize();
    this.check();

    // ── Never hand out a broken file ──────────────────────────────────────────
    if (packets < totalFrames) throw new Error(`only ${packets} of ${totalFrames} frames were encoded`);
    const blob = this.writer.toBlob(`video/${format}`);
    await verify(blob, duration, !!audio);
    this.check();
    onProgress?.(1);
    return blob;
  }

  /** The browser believes the length in the header, even if a download stopped halfway. */
  private async warnAboutCutOffFiles(): Promise<void> {
    const ends = new Map<File, number>();
    for (const { sourceFile, sourceEnd } of this.project.tracks.filter(t => t.kind === 'video').flatMap(t => t.clips)) {
      ends.set(sourceFile, Math.max(sourceEnd, ends.get(sourceFile) ?? 0));
    }
    for (const [file, end] of ends) {
      const { input, video } = await this.media.open(file);
      const actual = video ? await input.computeDuration().catch(() => end) : end;
      if (actual < end - 0.5) this.opts.onWarning?.(`"${file.name}" is incomplete and ends at ${actual.toFixed(1)} s. Its last picture is shown after that.`);
    }
    this.check();
  }

  // ── Compositing (same steps as PlaybackEngine.renderFrame) ──────────────────

  private async renderFrame(i: number, totalFrames: number): Promise<void> {
    const { project, ctx, canvas, effectChain } = this;
    const { width, height, frameRate } = project;
    const t = i / frameRate;

    // Opaque black, since video has no transparency
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, width, height);

    // Phase 1 — video clips, bottom track first. All clips decode at the same time.
    const layers: { clip: Clip; srcTime: number; frame: Promise<VideoFrame> }[] = [];
    const inUse = new Set<string>();
    for (const track of project.tracks) {
      if (track.kind !== 'video' || track.muted) continue;
      for (const clip of track.clips) {
        if (!clipActiveAt(clip, t)) continue;
        inUse.add(clip.id);
        let frames = this.frames.get(clip.id);
        if (!frames) {
          const times: number[] = [];
          for (let j = i; j < totalFrames && clipActiveAt(clip, j / frameRate); j++) times.push(clipSourceTime(clip, j / frameRate));
          this.frames.set(clip.id, frames = new ClipFrames(this.media, clip.sourceFile, times));
        }
        layers.push({ clip, srcTime: clipSourceTime(clip, t), frame: frames.next() });
      }
    }
    for (const [id, frames] of this.frames) {
      if (!inUse.has(id)) { frames.dispose(); this.frames.delete(id); }
    }

    const results = await Promise.allSettled(layers.map(l => l.frame));
    try {
      this.check();
      for (let l = 0; l < layers.length; l++) {
        const result = results[l];
        if (result.status === 'rejected') throw result.reason;
        const { clip, srcTime } = layers[l];
        const bitmap = await effectChain.process(result.value, animate(clip.effects, clip, srcTime - clip.sourceStart));
        ctx.drawImage(bitmap, 0, 0, width, height);
        bitmap.close();
        this.check();
      }
    } finally {
      for (const result of results) if (result.status === 'fulfilled') result.value.close();
    }

    // Phase 2 — adjustment layers on the composited result
    const adjustments = project.tracks
      .filter(tr => tr.kind === 'adjustment' && !tr.muted)
      .flatMap(tr => tr.adjustmentClips ?? [])
      .filter(clip => adjustmentClipActiveAt(clip, t));
    for (const clip of adjustments) {
      const composite = await createImageBitmap(canvas);
      const bitmap = await effectChain.process(composite, animate(clip.effects, clip, t - clip.timelineStart));
      composite.close();
      ctx.drawImage(bitmap, 0, 0, width, height);
      bitmap.close();
      this.check();
    }

    // Phase 3 — text on top of everything
    for (const track of project.tracks) {
      if (track.kind !== 'text' || track.muted) continue;
      for (const clip of track.textClips ?? []) {
        if (!textClipActiveAt(clip, t)) continue;
        const bitmap = this.textRenderer.render(clip, t - clip.timelineStart);
        ctx.drawImage(bitmap, 0, 0);
        bitmap.close();
      }
    }

    // After a GPU reset the canvases silently stay black
    if (effectChain.contextLost || ctx.isContextLost?.()) throw new Error('the graphics driver was reset');
  }
}

/** Applies keyframes to the effects' parameters. */
function animate(effects: Clip['effects'], clip: Pick<Clip, 'keyframeTracks'>, time: number): Clip['effects'] {
  return effects.map(e =>
    clip.keyframeTracks.some(kt => kt.property.startsWith(e.id + '.'))
      ? { ...e, params: evaluateEffectParam(e, clip as Clip, time) }
      : e
  );
}

/** Reads the finished file back, and throws if something is missing. */
async function verify(blob: Blob, duration: number, hasAudio: boolean): Promise<void> {
  const input = new Input({ formats: [MP4, WEBM], source: new BlobSource(blob) });
  try {
    const video = await input.getPrimaryVideoTrack();
    const audio = await input.getPrimaryAudioTrack();
    if (!video || (hasAudio && !audio)) throw new Error('a track is missing in the finished file');
    const actual = await input.computeDuration();
    if (Math.abs(actual - duration) > 0.25) throw new Error(`the finished file is ${actual.toFixed(1)} s long instead of ${duration.toFixed(1)} s`);
  } finally {
    input.dispose();
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Lets the page update. Unlike timers, messages aren't slowed down in background tabs. */
function yieldToMain(): Promise<void> {
  return new Promise(resolve => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => { port1.close(); resolve(); };
    port2.postMessage(null);
  });
}

function sanitizeFilename(name: string): string {
  return name.replace(/[^\w\s.-]/g, '').replace(/\s+/g, '_').slice(0, 80) || 'export';
}
