// ── ExportDecoder ─────────────────────────────────────────────────────────────
// Delivers the video frames of one clip for export, in timeline order.
//
// Frames are decoded with mediabunny (WebCodecs) by timestamp, a few ahead of
// the renderer. If the browser can't decode a file that way, first its software
// decoder and then a seeked HTMLVideoElement are tried.

import { VideoSampleSink, type InputVideoTrack, type VideoSample } from 'mediabunny';
import { openMediaFile, type MediaFile } from './MediaFile.ts';
import { previewFile } from './ClipDecoder.ts';

/** A problem with a source file, which another video encoder wouldn't solve. */
export class SourceError extends Error {}

/** The source files of one export. Each is opened once, however many clips use it. */
export class ExportMedia {
  private files = new Map<File, Promise<MediaFile>>();

  open(file: File): Promise<MediaFile> {
    let media = this.files.get(file);
    if (!media) {
      this.files.set(file, media = openMediaFile(file).then(async m => {
        if (m.video) await matchPreviewColors(file, m.video).catch(e => console.warn('[Exporter] Color check failed:', e));
        return m;
      }));
    }
    return media;
  }

  dispose(): void {
    for (const media of this.files.values()) void media.then(m => m.input.dispose());
    this.files.clear();
  }
}

/**
 * If a file doesn't fully state its color space, media elements and WebCodecs guess
 * differently. Take the element's guess, so that the export looks like the preview.
 */
async function matchPreviewColors(file: File, track: InputVideoTrack): Promise<void> {
  const config = await track.getDecoderConfig();
  if (!config || (config.colorSpace?.primaries && config.colorSpace.transfer && config.colorSpace.matrix)) return;
  const video = document.createElement('video');
  try {
    video.muted = true;
    video.preload = 'auto';
    video.src = URL.createObjectURL(previewFile(file));
    await elementEvent(video, 'loadeddata');
    const frame = new VideoFrame(video);
    const { primaries, transfer, matrix, fullRange } = frame.colorSpace;
    frame.close();
    // mediabunny hands out the same config to its decoders
    if (primaries && transfer && matrix) config.colorSpace = { primaries, transfer, matrix, fullRange };
  } finally {
    releaseElement(video);
  }
}

function releaseElement(video: HTMLVideoElement): void {
  URL.revokeObjectURL(video.src);
  video.removeAttribute('src');
  video.load();
}

/** Container timestamps are often rounded to milliseconds, so frames may start slightly late. */
const TIMESTAMP_TOLERANCE = 0.005;

/** Frames of a reversed clip are decoded forwards in groups of this size, then shown backwards. */
const REVERSE_BATCH = 12;

const SEEK_TIMEOUT_MS = 10_000;

export class ClipFrames {
  private frames: AsyncIterator<VideoFrame> | null = null;
  private index = 0;
  private method = 0;
  private disposed = false;
  private element: HTMLVideoElement | null = null;

  /**
   * @param times Source time (seconds) of every frame that will be requested, in order.
   *   Must be either ascending or descending.
   */
  constructor(private media: ExportMedia, private file: File, private times: number[]) {}

  /** The next frame. The caller must close it. */
  async next(): Promise<VideoFrame> {
    const methods = [
      () => this.decode('no-preference'),
      () => this.decode('prefer-software'),
      () => this.seekElement(),
    ];
    for (;;) {
      try {
        this.frames ??= methods[this.method]();
        const { value, done } = await this.frames.next();
        if (done || !value) throw new Error('no frame');
        this.index++;
        return value;
      } catch (e) {
        if (this.disposed) throw e;
        console.warn(`[Exporter] "${this.file.name}" at ${this.times[this.index]} s, method ${this.method}:`, e);
        this.stop();
        if (++this.method === methods.length) {
          throw new SourceError(
            `"${this.file.name}" can't be decoded at ${(this.times[this.index] ?? 0).toFixed(1)} s. ` +
            'The file may be damaged, or use a format this browser does not support.');
        }
      }
    }
  }

  private stop(): void {
    void this.frames?.return?.()?.catch(() => {});
    this.frames = null;
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
    if (this.element) {
      releaseElement(this.element);
      this.element = null;
    }
  }

  // ── WebCodecs ───────────────────────────────────────────────────────────────

  private async *decode(hardwareAcceleration: 'no-preference' | 'prefer-software'): AsyncGenerator<VideoFrame> {
    const { video } = await this.media.open(this.file);
    if (!video) throw new Error('not decodable with WebCodecs');
    const sink = new VideoSampleSink(video, { hardwareAcceleration });
    const first = await video.getFirstTimestamp();
    // Show the first frame until it starts, like a media element does
    const times = this.times.slice(this.index).map(t => Math.max(t + TIMESTAMP_TOLERANCE, first));

    if (times.length < 2 || times[times.length - 1] >= times[0]) {
      for await (const sample of sink.samplesAtTimestamps(times)) {
        if (!sample) throw new Error('no frame at this time');
        yield toFrame(sample);
      }
      return;
    }

    for (let i = 0; i < times.length; i += REVERSE_BATCH) {
      const batch: (VideoSample | null)[] = [];
      try {
        for await (const sample of sink.samplesAtTimestamps(times.slice(i, i + REVERSE_BATCH).reverse())) {
          batch.push(sample);
        }
        while (batch.length > 0) {
          const sample = batch.pop();
          if (!sample) throw new Error('no frame at this time');
          yield toFrame(sample);
        }
      } finally {
        for (const sample of batch) sample?.close();
      }
    }
  }

  // ── HTMLVideoElement ────────────────────────────────────────────────────────

  private async *seekElement(): AsyncGenerator<VideoFrame> {
    const video = this.element = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.src = URL.createObjectURL(previewFile(this.file));
    await elementEvent(video, 'loadeddata');
    if (!video.videoWidth) throw new Error('no video');
    for (const t of this.times.slice(this.index)) {
      const target = Math.max(0, Math.min(t + TIMESTAMP_TOLERANCE, video.duration - 0.001));
      if (Math.abs(video.currentTime - target) > 1e-4) {
        const seeked = elementEvent(video, 'seeked');
        video.currentTime = target;
        await seeked;
      }
      yield new VideoFrame(video, { timestamp: Math.round(target * 1e6) });
    }
  }
}

function elementEvent(video: HTMLVideoElement, name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer);
      video.removeEventListener(name, onEvent);
      video.removeEventListener('error', onError);
      if (error) reject(error); else resolve();
    };
    const onEvent = () => finish();
    const onError = () => finish(new Error(video.error?.message || 'media element error'));
    const timer = setTimeout(() => finish(new Error(`timeout waiting for ${name}`)), SEEK_TIMEOUT_MS);
    video.addEventListener(name, onEvent);
    video.addEventListener('error', onError);
  });
}

/** Converts to an upright frame with square pixels, like the media element shows it, and closes the sample. */
function toFrame(sample: VideoSample): VideoFrame {
  try {
    const { displayWidth, displayHeight, visibleRect } = sample;
    if (!sample.rotation && !sample.flip && displayWidth === visibleRect.width && displayHeight === visibleRect.height) {
      return sample.toVideoFrame();
    }
    const canvas = new OffscreenCanvas(displayWidth, displayHeight);
    sample.draw(canvas.getContext('2d')!, 0, 0);
    return new VideoFrame(canvas, { timestamp: sample.microsecondTimestamp });
  } finally {
    sample.close();
  }
}
