// ── PreviewBar ────────────────────────────────────────────────────────────────
// Everything around the preview picture: position, playback, shape of the video, volume,
// full screen and the separate window.

import type { Project } from '../types.ts';
import type { EngineState, PlaybackEngine } from '../PlaybackEngine.ts';
import { setFrameSize } from '../TimelineEdits.ts';
import { icon } from '../../pages/video/icons.ts';
import { clock, fill, make, show, slider } from './Dom.ts';
import { openMenu, openPopover, type Anchor } from './Menu.ts';

export const ASPECTS: [shape: string, note: string, width: number, height: number][] = [
  ['16:9', 'wide', 1920, 1080], ['9:16', 'phone', 1080, 1920], ['1:1', 'square', 1080, 1080], ['4:3', '', 1440, 1080], ['4:5', 'portrait', 1080, 1350], ['21:9', 'cinema', 2520, 1080],
];

interface Host {
  engine(): PlaybackEngine;
  project(): Project;
  edit(change: () => void): void;
  seek(time: number): void;
  notify(message: string): void;
}

const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

export class PreviewBar {
  private play = element<HTMLButtonElement>('editor-play-btn');
  private time = element('editor-current-time');
  private length = element('editor-duration');
  private scrub = element<HTMLInputElement>('ve-scrub');
  private aspect = element<HTMLButtonElement>('ve-aspect-btn');
  private volume = element<HTMLButtonElement>('ve-volume-btn');
  private popOut = element<HTMLButtonElement>('ve-popout-btn');
  private glow = element<HTMLCanvasElement>('ve-glow').getContext('2d')!;
  private glowAt = 0;
  private level = 1;
  private window: HTMLVideoElement | null = null;
  private scrubbing = false;
  private state: EngineState | null = null;

  constructor(private host: Host, private canvas: HTMLCanvasElement, private area: HTMLElement) {
    this.play.addEventListener('click', () => this.toggle());
    element('ve-prev-btn').addEventListener('click', () => this.step(-1));
    element('ve-next-btn').addEventListener('click', () => this.step(1));
    this.scrub.addEventListener('pointerdown', () => { this.scrubbing = true; });
    for (const type of ['pointerup', 'pointercancel', 'blur']) this.scrub.addEventListener(type, () => { this.scrubbing = false; });
    this.scrub.addEventListener('input', () => { fill(this.scrub); host.seek(Number(this.scrub.value)); });
    this.aspect.addEventListener('click', () => {
      const { width, height } = host.project();
      openMenu(this.aspect, ASPECTS.map(([shape, note, w, h]) => ({
        label: note ? `${shape}, ${note}` : shape, checked: Math.abs(w / h - width / height) < 0.01,
        run: () => host.edit(() => setFrameSize(host.project(), w, h)),
      })));
    });
    this.volume.addEventListener('click', () => this.showVolume(this.volume));
    const full = element('editor-video-fs-btn');
    full.hidden = !document.fullscreenEnabled;
    full.addEventListener('click', () => {
      if (document.fullscreenElement === area) void document.exitFullscreen();
      else void area.requestFullscreen();
    });
    this.popOut.hidden = !document.pictureInPictureEnabled || !('captureStream' in canvas);
    this.popOut.addEventListener('click', () => { void this.togglePopOut(); });
  }

  toggle(): void {
    const engine = this.host.engine();
    if (engine.playing) engine.pause(); else void engine.play();
  }

  showVolume(anchor: Anchor): void {
    const panel = make('div', '', make('div', 'pad', slider({
      label: 'Preview volume', min: 0, max: 1, step: 0.01, value: this.level, show: show.percent,
      input: v => { this.level = v; this.applyVolume(); },
    })));
    openPopover(anchor, panel);
    panel.querySelector('input')?.focus({ preventScroll: true });
  }

  step(frames: number): void {
    const engine = this.host.engine(), project = this.host.project();
    this.host.seek(Math.max(0, Math.min(project.duration, engine.time + frames / project.frameRate)));
  }

  setState(state: EngineState, exporting = false): void {
    const playing = state === 'playing';
    this.play.disabled = exporting || this.host.project().duration === 0;
    if (!playing) this.spill();
    if (state === this.state) return;
    this.state = state;
    this.play.innerHTML = icon(playing ? 'pause' : 'play');
    this.play.title = playing ? 'Pause (Space)' : 'Play (Space)';
    this.play.setAttribute('aria-label', playing ? 'Pause' : 'Play');
  }

  setTime(time: number): void {
    this.time.textContent = clock(time);
    if (!this.scrubbing) this.scrub.value = String(time);
    this.scrub.setAttribute('aria-valuetext', clock(time));
    fill(this.scrub);
    this.spill();
  }

  /** The light that the picture throws on what is around it, twice a second at most. */
  private spill(): void {
    if (this.glowAt) return;
    this.glowAt = window.setTimeout(() => {
      this.glowAt = 0;
      const { width, height } = this.glow.canvas;
      this.glow.clearRect(0, 0, width, height);
      if (this.host.project().duration > 0 && this.canvas.width) this.glow.drawImage(this.canvas, 0, 0, width, height);
    }, 500);
  }

  /** After an edit or with another project. */
  update(): void {
    const { width, height, duration } = this.host.project();
    this.length.textContent = clock(duration);
    this.length.dataset.seconds = String(duration);
    this.scrub.max = String(duration || 1);
    this.scrub.disabled = duration === 0;
    for (const id of ['ve-prev-btn', 've-next-btn']) element<HTMLButtonElement>(id).disabled = duration === 0;
    this.play.disabled = duration === 0;
    if (!this.scrubbing) this.scrub.value = String(this.host.engine().time);
    fill(this.scrub);
    const known = ASPECTS.find(([, , w, h]) => Math.abs(w / h - width / height) < 0.01)?.[0] ?? `${width}×${height}`;
    this.aspect.querySelector('span')!.textContent = known;
    this.aspect.setAttribute('aria-label', `Shape of the video, ${known}`);
    this.area.style.setProperty('--rt', String(width / height));
    this.spill();
  }

  applyVolume(): void {
    this.host.engine().audioMixer.setMasterVolume(this.level);
    this.volume.innerHTML = icon(this.level > 0 ? 'speech' : 'mute');
  }

  /** Shows the preview in a small window that stays on top. */
  private async togglePopOut(): Promise<void> {
    if (document.pictureInPictureElement) { await document.exitPictureInPicture(); return; }
    const video = this.window = make('video');
    video.muted = true;
    video.srcObject = this.canvas.captureStream(30);
    const stop = () => { for (const track of (video.srcObject as MediaStream).getTracks()) track.stop(); video.srcObject = null; this.window = null; };
    try {
      this.host.engine().refresh(); // The stream starts with the next picture
      await video.play();
      await video.requestPictureInPicture();
      video.addEventListener('leavepictureinpicture', stop, { once: true });
    } catch (e) {
      console.warn('[editor] picture-in-picture failed:', e);
      stop();
      this.host.notify('This browser can’t open the preview in its own window.');
    }
  }

  closePopOut(): void {
    if (this.window && document.pictureInPictureElement) void document.exitPictureInPicture();
  }
}
