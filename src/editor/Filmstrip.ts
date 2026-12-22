// ── Filmstrip ─────────────────────────────────────────────────────────────────
// Small pictures of video files at different moments, for the timeline and the tiles.
// They are made one at a time, only when asked for, and the oldest are dropped.

import { previewFile } from './ClipDecoder.ts';

const HEIGHT = 88;
const MAX_PICTURES = 320;
/** Requests that nobody has repeated for this many newer ones are outdated, e.g. after scrolling. */
const MAX_WAITING = 80;
const TIMEOUT_MS = 6000;

interface Request { key: string; file: File; time: number }

export class Filmstrip {
  /** In the order of their latest use. */
  private pictures = new Map<string, ImageBitmap>();
  private waiting = new Map<string, Request>();
  private failed = new Set<string>();
  private fileIds = new WeakMap<File, number>();
  private files = 0;
  private working = false;
  private video: HTMLVideoElement | null = null;
  private videoFile: File | null = null;
  private idle: ReturnType<typeof setTimeout> | undefined;

  /** Set while the preview needs the decoder for itself. */
  paused = false;

  constructor(private onReady: () => void) {}

  private key(file: File, time: number): string {
    let id = this.fileIds.get(file);
    if (id === undefined) this.fileIds.set(file, id = this.files++);
    return `${id}@${time.toFixed(2)}`;
  }

  /** The picture at this time if it's ready; otherwise it's made, and `onReady` called. */
  get(file: File, time: number): ImageBitmap | null {
    const key = this.key(file, time);
    const picture = this.pictures.get(key);
    if (picture) {
      this.pictures.delete(key);
      this.pictures.set(key, picture);
      return picture;
    }
    if (this.failed.has(key)) return null;
    this.waiting.delete(key);
    this.waiting.set(key, { key, file, time });
    if (this.waiting.size > MAX_WAITING) this.waiting.delete(this.waiting.keys().next().value!);
    if (!this.working) void this.work();
    return null;
  }

  /** Whether the picture is ready, without asking for it. */
  has(file: File, time: number): boolean {
    return this.pictures.has(this.key(file, time));
  }

  /** Resolves with the picture, or null if there is none. It may be closed later, so draw it right away. */
  async wait(file: File, time: number): Promise<ImageBitmap | null> {
    for (let i = 0; i < 100; i++) {
      const picture = this.get(file, time);
      if (picture || this.failed.has(this.key(file, time))) return picture;
      await new Promise(resolve => setTimeout(resolve, 60));
    }
    return null;
  }

  get size(): number { return this.pictures.size; }

  clear(): void {
    for (const picture of this.pictures.values()) picture.close();
    this.pictures.clear();
    this.waiting.clear();
    this.failed.clear();
    this.release();
  }

  private async work(): Promise<void> {
    this.working = true;
    clearTimeout(this.idle);
    while (this.waiting.size > 0) {
      if (this.paused) { await new Promise(resolve => setTimeout(resolve, 200)); continue; }
      // Finish one file before opening the next
      const next = [...this.waiting.values()].find(r => r.file === this.videoFile) ?? this.waiting.values().next().value!;
      this.waiting.delete(next.key);
      try {
        const picture = await this.capture(next.file, next.time);
        this.pictures.get(next.key)?.close();
        this.pictures.set(next.key, picture);
        while (this.pictures.size > MAX_PICTURES) {
          const [oldest, old] = this.pictures.entries().next().value!;
          this.pictures.delete(oldest);
          old.close();
        }
        this.onReady();
      } catch {
        this.failed.add(next.key);
        this.release();
      }
    }
    this.working = false;
    this.idle = setTimeout(() => { if (!this.working) this.release(); }, 5000);
  }

  private release(): void {
    if (!this.video) return;
    URL.revokeObjectURL(this.video.src);
    this.video.removeAttribute('src');
    this.video.load();
    this.video = null;
    this.videoFile = null;
  }

  private async capture(file: File, time: number): Promise<ImageBitmap> {
    if (this.videoFile !== file) {
      this.release();
      const video = this.video = document.createElement('video');
      this.videoFile = file;
      video.muted = true;
      video.playsInline = true;
      video.preload = 'auto';
      video.src = URL.createObjectURL(previewFile(file));
      await event(video, 'loadeddata');
    }
    const video = this.video!;
    if (!video.videoWidth) throw new Error('no video');
    const target = Math.max(0, Math.min(time, video.duration - 0.05));
    if (Math.abs(video.currentTime - target) > 0.001) {
      const seeked = event(video, 'seeked');
      video.currentTime = target;
      await seeked;
    }
    const width = Math.max(1, Math.round(HEIGHT * video.videoWidth / video.videoHeight));
    return createImageBitmap(video, { resizeWidth: width, resizeHeight: HEIGHT, resizeQuality: 'medium' });
  }
}

function event(video: HTMLVideoElement, name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = (error?: Error) => {
      clearTimeout(timer);
      video.removeEventListener(name, ok);
      video.removeEventListener('error', failed);
      if (error) reject(error); else resolve();
    };
    const ok = () => done(), failed = () => done(new Error('media error'));
    const timer = setTimeout(() => done(new Error('timeout')), TIMEOUT_MS);
    video.addEventListener(name, ok);
    video.addEventListener('error', failed);
  });
}
