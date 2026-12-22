// ── WaveformCache ─────────────────────────────────────────────────────────────
// Lazily decodes audio from source Files and caches per-pixel peak amplitude
// data for timeline waveform drawing.
//
// Usage (from TimelinePainter):
//   const cache = new WaveformCache();
//   // In drawClip:
//   const peaks = cache.getPeaks(clip.id);
//   if (peaks) { /* draw */ }
//   else cache.requestDecode(clip.id, clip.sourceFile, redrawCallback);

/** Number of amplitude samples stored per file: at least this, for long files more. */
const PEAK_RESOLUTION = 2000;
const PEAKS_PER_SECOND = 25;
const MAX_PEAKS = 90_000;
/** Files that are read at the same time. */
const MAX_DECODES = 2;

type DecodeState =
  | { status: 'pending' }
  | { status: 'ready'; peaks: Float32Array; duration: number }
  | { status: 'error' };

export class WaveformCache {
  private _cache    = new Map<string, DecodeState>();
  /** Shared by all clips of a file, e.g. after splitting. */
  private _files    = new WeakMap<File, Promise<{ peaks: Float32Array; duration: number }>>();
  private _ctx: AudioContext | null = null;
  private _running = 0;
  private _waiting: (() => void)[] = [];

  private getAudioContext(): AudioContext {
    if (!this._ctx || this._ctx.state === 'closed') {
      this._ctx = new AudioContext();
    }
    return this._ctx;
  }

  /** Length in seconds of the audio that the peaks cover. */
  getDuration(clipId: string): number {
    const entry = this._cache.get(clipId);
    return entry?.status === 'ready' ? entry.duration : 0;
  }

  /**
   * Return cached peak data for the given clip ID, or null if not yet decoded.
   * The peaks cover the whole source file, not just the clip's part.
   */
  getPeaks(clipId: string): Float32Array | null {
    const entry = this._cache.get(clipId);
    if (entry?.status === 'ready') return entry.peaks;
    return null;
  }

  /**
   * Start async decoding for a clip if not already started.
   * `onReady` is called once the peaks are computed — typically triggers a redraw.
   */
  requestDecode(clipId: string, file: File, onReady: () => void, seconds = 0): void {
    if (this._cache.has(clipId)) return; // already decoding or done

    this._cache.set(clipId, { status: 'pending' });

    let decoding = this._files.get(file);
    if (!decoding) this._files.set(file, decoding = this._queue(file, seconds));
    decoding.then((result) => {
      this._cache.set(clipId, { status: 'ready', ...result });
      onReady();
    }).catch(() => {
      this._cache.set(clipId, { status: 'error' });
    });
  }

  /** Remove cached data for a clip (e.g. when clip is deleted). */
  evict(clipId: string): void {
    this._cache.delete(clipId);
  }

  /** Clear all cached data. */
  clear(): void {
    this._cache.clear();
  }

  dispose(): void {
    this._cache.clear();
    this._ctx?.close().catch(() => { /* ignore */ });
    this._ctx = null;
  }

  // ── Private: decode + compute peaks ─────────────────────────────────────────

  private async _queue(file: File, seconds: number): Promise<{ peaks: Float32Array; duration: number }> {
    while (this._running >= MAX_DECODES) await new Promise<void>(resolve => this._waiting.push(resolve));
    this._running++;
    try {
      return await this._decode(file, Math.min(MAX_PEAKS, Math.max(PEAK_RESOLUTION, Math.round(seconds * PEAKS_PER_SECOND))));
    } finally {
      this._running--;
      this._waiting.shift()?.();
    }
  }

  private async _decode(file: File, count: number): Promise<{ peaks: Float32Array; duration: number }> {
    // Streams the file. What mediabunny can't decode is left to the browser below.
    try {
      const { computeFilePeaks } = await import('./MediaFile.ts');
      const result = await computeFilePeaks(file, count);
      if (result) return result;
    } catch (e) {
      console.warn('[WaveformCache] Streaming decode failed:', e);
    }

    const audioCtx = this.getAudioContext();

    // Read file bytes
    const arrayBuffer = await file.arrayBuffer();

    // Decode audio — throws if not an audio/video file with audio
    let audioBuffer: AudioBuffer;
    try {
      audioBuffer = await audioCtx.decodeAudioData(arrayBuffer);
    } catch {
      throw new Error('WaveformCache: audio decode failed');
    }

    return { peaks: this._computePeaks(audioBuffer), duration: audioBuffer.duration };
  }

  /**
   * Reduce an AudioBuffer to PEAK_RESOLUTION peak-amplitude values.
   * Uses the first channel (mono mix) for simplicity.
   */
  private _computePeaks(buffer: AudioBuffer): Float32Array {
    // Mix down to mono: average all channels
    const numChannels = buffer.numberOfChannels;
    const length      = buffer.length;
    const monoData    = new Float32Array(length);

    for (let c = 0; c < numChannels; c++) {
      const channelData = buffer.getChannelData(c);
      for (let i = 0; i < length; i++) {
        monoData[i] += channelData[i] / numChannels;
      }
    }

    const peaks      = new Float32Array(PEAK_RESOLUTION);
    const blockSize  = Math.max(1, Math.floor(length / PEAK_RESOLUTION));

    for (let i = 0; i < PEAK_RESOLUTION; i++) {
      const start = i * blockSize;
      const end   = Math.min(start + blockSize, length);
      let   peak  = 0;
      for (let j = start; j < end; j++) {
        const abs = Math.abs(monoData[j]);
        if (abs > peak) peak = abs;
      }
      peaks[i] = peak;
    }

    return peaks;
  }
}
