// ── PlaybackEngine ─────────────────────────────────────────────────────────────
// Orchestrates the RAF loop: for each frame, finds active clips, pulls VideoFrames
// from ClipDecoder instances, composites them through EffectChain (bottom track
// first, top track last), and draws the result to the display canvas.
// Audio is routed through AudioMixer with video element sources.
//
// Fixes applied in this version:
//   C1  – _decoderStarting Set prevents concurrent seekTo+play races per clip
//   C4  – _rendering guard prevents concurrent renderFrame() calls
//   M2  – seekTo() restores to correct state ('paused' not always 'idle')
//   M3  – _registeredMixerTrackIds tracks known tracks; syncTracksToMixer removes stale ones
//   M4  – getOrCreate only called for clips that are active at currentTime
//   M7  – delta-time loop (capped at 200 ms) + visibilitychange handler for tab-backgrounding
//   L5  – applySolo() wired in syncTracksToMixer()

import type { Project, Track, Clip } from './types.ts';
import { clipActiveAt, clipSourceTime, clipTimelineDuration } from './types.ts';
import { EffectChain } from './EffectChain.ts';
import { clipsOf, compose, layersAt, sourceTimeAt, visibleRange } from './Compositor.ts';
import { clipGainAt } from './ClipGain.ts';
import { ClipDecoder, ClipDecoderPool } from './ClipDecoder.ts';
import type { TrackAudioConfig } from './AudioMixer.ts';
import { AudioMixer } from './AudioMixer.ts';
import { TextRenderer } from './TextRenderer.ts';

/** Clips that start within this time are opened, so that they don't appear late. */
const PRELOAD_SECONDS = 2;
/** Open files beyond those in use. Each costs memory, but opening one again takes time. */
const SPARE_DECODERS = 6;

export type EngineState = 'idle' | 'playing' | 'paused' | 'seeking';

export interface PlaybackEngineOptions {
  /** Called every frame with the current playhead time (seconds). */
  onTimeUpdate?: (time: number) => void;
  /** Called when playback reaches the end of the timeline. */
  onEnded?: () => void;
  /** Called when state changes. */
  onStateChange?: (state: EngineState) => void;
  /** Called when EffectChain encounters a GPU limitation (e.g. no RGBA16F support). */
  onWarning?: (msg: string) => void;
}

export class PlaybackEngine {
  private project: Project;
  private canvas: HTMLCanvasElement;
  private ctx2d: CanvasRenderingContext2D;
  private effectChain: EffectChain;
  private decoders: ClipDecoderPool;
  private mixer: AudioMixer;
  private opts: PlaybackEngineOptions;
  private _textRenderer: TextRenderer;

  private state: EngineState = 'idle';
  private currentTime = 0;            // seconds on timeline

  private _rafId: number | null = null;
  // M7: store the wall-clock timestamp of the previous RAF tick
  private _lastTickTime: number | null = null;

  // C1: guard against concurrent seekTo+play per clip ID
  private _decoderStarting = new Set<string>();

  // C4: guard against concurrent renderFrame() calls
  private _rendering = false;

  /** Changes how a clip is shown without changing the project, while a tool is open. */
  view: ((clip: Clip) => Clip) | undefined;
  /** Id of the title that is being typed in the preview. */
  typing: string | undefined;

  private _refreshWanted = false;
  private _refreshing    = false;

  // M3: track which track IDs have been registered with the mixer so stale ones can be removed
  private _registeredMixerTrackIds = new Set<string>();

  // M7: visibilitychange handler reference for cleanup
  private _onVisibilityChange: () => void;

  constructor(project: Project, canvas: HTMLCanvasElement, opts: PlaybackEngineOptions = {}) {
    this.project = project;
    this.canvas  = canvas;
    this.opts    = opts;

    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('PlaybackEngine: could not get 2D context from canvas');
    this.ctx2d = ctx;

    this.effectChain   = new EffectChain(project.width, project.height, opts.onWarning);
    this.decoders      = new ClipDecoderPool();
    this.mixer         = new AudioMixer();
    this._textRenderer = new TextRenderer(canvas.width, canvas.height);

    // Pre-register all tracks in the mixer
    this.syncTracksToMixer();

    // M7: reset timing anchor when tab becomes visible again to avoid a
    // giant delta-time burst that would skip the playhead forward seconds.
    this._onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        this._lastTickTime = null; // force delta reset on next tick
      }
    };
    document.addEventListener('visibilitychange', this._onVisibilityChange);
  }

  // ── Public API ─────────────────────────────────────────────────────────────

  get playing(): boolean        { return this.state === 'playing'; }
  get paused(): boolean         { return this.state === 'paused' || this.state === 'idle'; }
  get time(): number            { return this.currentTime; }
  get duration(): number        { return this.project.duration; }
  /** Expose mixer so external panels can update per-track settings in real-time. */
  get audioMixer(): AudioMixer  { return this.mixer; }

  /** Start or resume playback from the current time. */
  async play(): Promise<void> {
    if (this.state === 'playing') return;
    await this.mixer.resume();
    this._lastTickTime = null; // M7: reset so first tick delta is 0
    this.setState('playing');
    this.scheduleRAF();
  }

  /** Pause playback at the current time. */
  pause(): void {
    if (this.state !== 'playing') return;
    this.cancelRAF();
    this.decoders.pauseAll();
    this.setState('paused');
  }

  /**
   * Seek to a specific timeline position (seconds).
   * Returns when the frame at that position is rendered.
   * M2 fix: restores to 'paused' (not 'idle') when pre-seek state was 'paused'.
   */
  async seekTo(seconds: number): Promise<void> {
    const prevState = this.state;          // M2: remember state before seek
    if (prevState === 'playing') this.pause();

    this.currentTime = Math.max(0, Math.min(seconds, this.project.duration));
    this.setState('seeking');

    await this.seekDecoders();
    await this.renderFrame();
    this.opts.onTimeUpdate?.(this.currentTime);

    if (!this.is('seeking')) return; // Play was pressed meanwhile

    // M2 fix: restore to correct prior state
    if (prevState === 'playing' || prevState === 'paused') {
      this.setState('paused');
    } else {
      this.setState('idle');
    }
  }

  /**
   * Show the current frame again after an edit. Can be called as often as needed: calls
   * during a refresh lead to one more afterwards. Does nothing while playing.
   */
  refresh(): void {
    this._refreshWanted = true;
    if (!this._refreshing) void this.runRefresh();
  }

  /** The state may change during an await, which TypeScript doesn't expect. */
  private is(state: EngineState): boolean {
    return this.state === state;
  }

  private async runRefresh(): Promise<void> {
    this._refreshing = true;
    try {
      while (this._refreshWanted && !this.is('playing')) {
        this._refreshWanted = false;
        await this.seekDecoders();
        while (this._rendering) await new Promise(resolve => setTimeout(resolve, 5));
        if (!this.is('playing')) await this.renderFrame();
      }
    } finally {
      this._refreshing    = false;
      this._refreshWanted = false;
    }
  }

  /** Bring the clips under the playhead to their current frame. */
  private async seekDecoders(): Promise<void> {
    const clips = clipsOf(layersAt(this.project, this.currentTime));
    this.dropSpareDecoders(clips);
    await Promise.all(clips.map(async clip => {
      const decoder = this.decoders.getOrCreate(clip.id, clip.sourceFile);
      try {
        await decoder.ready;
        await decoder.seekTo(sourceTimeAt(clip, this.currentTime));
      } catch (e) {
        console.warn('[PlaybackEngine] seek failed:', e);
      }
    }));
  }

  /** Closes the files that were used longest ago. */
  private dropSpareDecoders(needed: Clip[]): void {
    const ids = new Set(needed.map(c => c.id));
    for (const decoder of this.decoders.closeSpare(ids, SPARE_DECODERS)) {
      this.mixer.disconnectVideoElement(decoder.videoElement);
      decoder.dispose();
    }
  }

  /** Hot-swap the project reference (e.g. after an edit). Does not restart playback. */
  updateProject(project: Project): void {
    this.project = project;
    this.syncTracksToMixer();
  }

  dispose(): void {
    this._refreshWanted = false;
    this.cancelRAF();
    document.removeEventListener('visibilitychange', this._onVisibilityChange);
    this.decoders.disposeAll();
    this.effectChain.dispose();
    this.mixer.dispose();
    this._decoderStarting.clear();
    this._registeredMixerTrackIds.clear();
  }

  // ── RAF loop ───────────────────────────────────────────────────────────────

  private scheduleRAF(): void {
    this._rafId = requestAnimationFrame((now) => this.tick(now));
  }

  private cancelRAF(): void {
    if (this._rafId !== null) {
      cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
  }

  /**
   * M7 fix: use delta-time rather than absolute wall-clock offset so that
   * backgrounding the tab (which pauses RAF) doesn't cause a time jump.
   * Delta is capped at 200 ms to handle occasional scheduler stalls.
   */
  private async tick(now: number): Promise<void> {
    if (this.state !== 'playing') return;

    const MAX_DELTA = 0.2; // seconds
    if (this._lastTickTime === null) {
      // First tick after play() or after tab re-focus: advance by zero
      this._lastTickTime = now;
    }
    const delta = Math.min((now - this._lastTickTime) / 1000, MAX_DELTA);
    this._lastTickTime = now;

    this.currentTime += delta;

    if (this.currentTime >= this.project.duration) {
      this.currentTime = this.project.duration;
      await this.renderFrame();
      this.pause();
      this.opts.onTimeUpdate?.(this.currentTime);
      this.opts.onEnded?.();
      return;
    }

    this.tickDecoders();

    await this.renderFrame();
    this.opts.onTimeUpdate?.(this.currentTime);

    if (this.state === 'playing') this.scheduleRAF();
  }

  // ── Decoder management ────────────────────────────────────────────────────

  private tickDecoders(): void {
    // The sound comes from the clips on the audio tracks, like in the export. While a video
    // clip and its audio clip are aligned, the video's element plays both. Other audio clips
    // get an element of their own.
    const t = this.currentTime;
    const audioClips = new Set(this.project.tracks.filter(tr => tr.kind === 'audio').flatMap(tr => tr.clips));
    const visible = new Set(clipsOf(layersAt(this.project, t)));
    const needed: Clip[] = [];

    for (const track of this.videoTracks()) {
      for (const clip of track.clips) {
        const partner = [...audioClips].find(a => playsTogether(a, clip));
        if (partner) audioClips.delete(partner);
        const audible = !!partner && clipActiveAt(clip, t);

        // A hidden track still has sound
        if (visible.has(clip) || audible) {
          needed.push(clip);
          const decoder = this.decoders.getOrCreate(clip.id, clip.sourceFile);

          // Connect audio synchronously — the video element exists immediately at
          // ClipDecoder construction; no need to await decoder.ready. Doing this
          // synchronously guarantees the Web Audio route is established before
          // the async seekTo+play chain below can start the video playing.
          decoder.videoElement.muted = !audible;
          if (partner) {
            this.mixer.connectVideoElement(decoder.videoElement, partner.trackId);
            this.mixer.setElementGain(decoder.videoElement, clipGainAt(partner, t - partner.timelineStart));
          }
          if (clip.speed > 0) decoder.setPlaybackRate(clip.speed);

          const srcTime = sourceTimeAt(clip, t);
          // Beyond the end of the file, its last picture stands still
          if (!clipActiveAt(clip, t) && srcTime < clipSourceTime(clip, t) - 1e-6 || clipSourceTime(clip, t) < 0) {
            if (decoder.playing) decoder.pause();
            if (!decoder.latestFrame) void decoder.ready.then(() => decoder.seekTo(srcTime)).catch(() => {});
            continue;
          }
          // C1 fix: guard against concurrent seekTo+play per decoder
          if (!decoder.playing && !this._decoderStarting.has(clip.id)) {
            this._decoderStarting.add(clip.id);
            decoder.ready.then(async () => {
              await decoder.seekTo(srcTime);
              // CR4 fix: only play if state is still 'playing' — the user may have
              // paused between when this async chain started and when seek finished.
              if (this.state === 'playing') await decoder.play();
            }).catch(() => { /* ignore */ }).finally(() => {
              this._decoderStarting.delete(clip.id);
            });
          }
        } else {
          // Clip not active — pause decoder to save resources
          const { from } = visibleRange(track, clip);
          if (from > t && from - t < PRELOAD_SECONDS) {
            needed.push(clip);
            const existing = this.decoders.get(clip.id);
            const decoder = existing ?? this.decoders.getOrCreate(clip.id, clip.sourceFile);
            if (decoder.playing) decoder.pause();
            else if (!existing) void decoder.ready.then(() => decoder.seekTo(sourceTimeAt(clip, from))).catch(() => {});
          } else {
            const decoder = this.decoders.get(clip.id);
            if (decoder?.playing) decoder.pause();
          }
        }
      }
    }

    for (const clip of audioClips) {
      if (!clipActiveAt(clip, t)) {
        const decoder = this.decoders.get(clip.id);
        if (decoder?.playing) decoder.pause();
        continue;
      }
      needed.push(clip);
      const decoder = this.decoders.getOrCreate(clip.id, clip.sourceFile);
      this.mixer.connectVideoElement(decoder.videoElement, clip.trackId);
      this.mixer.setElementGain(decoder.videoElement, clipGainAt(clip, t - clip.timelineStart));
      if (clip.speed > 0) decoder.setPlaybackRate(clip.speed);
      if (!decoder.playing && !this._decoderStarting.has(clip.id)) {
        this._decoderStarting.add(clip.id);
        decoder.ready.then(async () => {
          if (this.state === 'playing') await decoder.playFrom(clipSourceTime(clip, this.currentTime));
        }).catch(() => { /* ignore */ }).finally(() => {
          this._decoderStarting.delete(clip.id);
        });
      }
    }
    this.dropSpareDecoders(needed);
  }

  // ── Rendering ─────────────────────────────────────────────────────────────

  /**
   * Composite all active video clips onto the display canvas.
   * C4 fix: _rendering guard prevents overlapping async render calls.
   */
  private async renderFrame(): Promise<void> {
    if (this._rendering) {
      this.refresh(); // The frame being rendered may already be outdated
      return;
    }
    this._rendering = true;

    try {
      const { width, height } = this.project;
      // Guard: assigning canvas.width/height (even to the same value) clears the
      // backing store on most browsers — skip when dimensions haven't changed.
      if (this.canvas.width  !== width)  { this.canvas.width  = width;  this._textRenderer.resize(width, height); }
      if (this.canvas.height !== height) { this.canvas.height = height; this._textRenderer.resize(width, height); }
      this.ctx2d.clearRect(0, 0, width, height);

      const t = this.currentTime;
      await compose(
        this.ctx2d, this.project, t, layersAt(this.project, t),
        clip => this.decoders.get(clip.id)?.latestFrame,
        this.effectChain, this._textRenderer, { view: this.view, typing: this.typing },
      ).catch(e => console.warn('[PlaybackEngine] could not draw the frame:', e));
    } finally {
      this._rendering = false;
    }
  }

  // ── Helpers ────────────────────────────────────────────────────────────────

  private videoTracks(): Track[] {
    return this.project.tracks.filter(t => t.kind === 'video');
  }

  private setState(s: EngineState): void {
    if (this.state === s) return;
    this.state = s;
    this.opts.onStateChange?.(s);
  }

  /**
   * M3 fix: track registered IDs and remove stale ones when the project changes.
   * L5 fix: call applySolo() so solo state is reflected immediately.
   */
  private syncTracksToMixer(): void {
    const currentIds = new Set<string>();
    const soloConfigs = new Map<string, TrackAudioConfig>();

    for (const track of this.project.tracks) {
      currentIds.add(track.id);
      const config: TrackAudioConfig = {
        volume: track.volume,
        pan:    track.pan,
        muted:  track.muted,
        solo:   track.solo,
      };
      soloConfigs.set(track.id, config);
      this.mixer.addTrack(track.id, config);
      this.mixer.setVolume(track.id, track.volume);
      this.mixer.setPan(track.id, track.pan);
      this.mixer.setMuted(track.id, track.muted);
      this.mixer.setEQ(track.id, track.eq);
      this._registeredMixerTrackIds.add(track.id);
    }

    // M3 fix: remove tracks that no longer exist in the project
    for (const id of this._registeredMixerTrackIds) {
      if (!currentIds.has(id)) {
        this.mixer.removeTrack(id);
        this._registeredMixerTrackIds.delete(id);
      }
    }

    // L5 fix: apply solo state across all tracks
    this.mixer.applySolo(soloConfigs);
  }
}

/** Whether both clips show and play the same part of a file at the same time. */
function playsTogether(a: Clip, b: Clip): boolean {
  const same = (x: number, y: number) => Math.abs(x - y) < 0.01;
  return a.sourceFile === b.sourceFile && a.speed === b.speed && same(a.timelineStart, b.timelineStart) &&
    same(a.sourceStart, b.sourceStart) && same(a.sourceEnd, b.sourceEnd);
}

// ── Utility ────────────────────────────────────────────────────────────────────
export function computeTimelineDuration(project: Project): number {
  let max = 0;
  for (const track of project.tracks) {
    for (const clip of track.clips) {
      const end = clip.timelineStart + clipTimelineDuration(clip);
      if (end > max) max = end;
    }
  }
  return max;
}
