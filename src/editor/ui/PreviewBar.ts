// ── PreviewBar ────────────────────────────────────────────────────────────────
// Everything below the preview picture: position, playback, aspect ratio, volume,
// fullscreen and the separate window.

import type { Project } from '../types.ts';
import type { EngineState, PlaybackEngine } from '../PlaybackEngine.ts';
import { setFrameSize } from '../TimelineEdits.ts';
import { icon } from './Icons.ts';
import { fill, make, slider } from './Dom.ts';
import { openMenu, openPopover } from './Menu.ts';

export const ASPECTS: [string, number, number][] = [
  ['16:9', 1920, 1080], ['9:16', 1080, 1920], ['1:1', 1080, 1080], ['4:3', 1440, 1080], ['4:5', 1080, 1350], ['21:9', 2520, 1080],
];

interface Host {
  engine(): PlaybackEngine;
  project(): Project;
  edit(change: () => void): void;
  seek(time: number): void;
  notify(message: string): void;
}

const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const two = (n: number) => String(n).padStart(2, '0');

export class PreviewBar {
  private play = element<HTMLButtonElement>('editor-play-btn');
  private pause = element<HTMLButtonElement>('editor-pause-btn');
  private time = element('editor-current-time');
  private scrub = element<HTMLInputElement>('ve-scrub');
  private aspect = element<HTMLButtonElement>('ve-aspect-btn');
  private volume = element<HTMLButtonElement>('ve-volume-btn');
  private popOut = element<HTMLButtonElement>('ve-popout-btn');
  private level = 1;
  private window: HTMLVideoElement | null = null;
  private scrubbing = false;

  constructor(private host: Host, private canvas: HTMLCanvasElement, private area: HTMLElement) {
    this.play.addEventListener('click', () => { void host.engine().play(); });
    this.pause.addEventListener('click', () => host.engine().pause());
    element('ve-prev-btn').addEventListener('click', () => this.step(-1));
    element('ve-next-btn').addEventListener('click', () => this.step(1));
    this.scrub.addEventListener('pointerdown', () => { this.scrubbing = true; });
    for (const type of ['pointerup', 'pointercancel', 'blur']) this.scrub.addEventListener(type, () => { this.scrubbing = false; });
    this.scrub.addEventListener('input', () => { fill(this.scrub); host.seek(Number(this.scrub.value)); });
    this.aspect.addEventListener('click', () => {
      const { width, height } = host.project();
      openMenu(this.aspect, ASPECTS.map(([label, w, h]) => ({
        label, checked: Math.abs(w / h - width / height) < 0.01,
        run: () => host.edit(() => setFrameSize(host.project(), w, h)),
      })));
    });
    this.volume.addEventListener('click', () => {
      const panel = make('div', 've-popover-pad', slider({
        label: 'Preview volume', min: 0, max: 1, step: 0.01, value: this.level, show: v => `${Math.round(v * 100)} %`,
        input: v => { this.level = v; this.applyVolume(); },
      }));
      openPopover(this.volume, panel);
      panel.querySelector('input')?.focus({ preventScroll: true });
    });
    const full = element('editor-video-fs-btn');
    full.hidden = !document.fullscreenEnabled;
    full.addEventListener('click', () => {
      if (document.fullscreenElement === area) void document.exitFullscreen();
      else void area.requestFullscreen();
    });
    this.popOut.hidden = !document.pictureInPictureEnabled || !('captureStream' in canvas);
    this.popOut.addEventListener('click', () => { void this.togglePopOut(); });
  }

  step(frames: number): void {
    const engine = this.host.engine(), project = this.host.project();
    this.host.seek(Math.max(0, Math.min(project.duration, engine.time + frames / project.frameRate)));
  }

  setState(state: EngineState, exporting = false): void {
    const playing = state === 'playing';
    const focused = document.activeElement === this.play || document.activeElement === this.pause;
    this.play.hidden = playing;
    this.pause.hidden = !playing;
    this.play.disabled = playing || exporting;
    this.pause.disabled = !playing || exporting;
    if (focused) (playing ? this.pause : this.play).focus({ preventScroll: true });
  }

  setTime(time: number): void {
    const ms = Math.round(time * 1000), s = Math.floor(ms / 1000);
    this.time.firstChild!.nodeValue = `${two(Math.floor(s / 3600))}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
    this.time.lastChild!.textContent = `.${String(ms % 1000).padStart(3, '0')}`;
    if (!this.scrubbing) this.scrub.value = String(time);
    this.scrub.setAttribute('aria-valuetext', `${two(Math.floor(s / 60))}:${two(s % 60)}`);
    fill(this.scrub);
  }

  /** After an edit or with another project. */
  update(): void {
    const { width, height, duration } = this.host.project();
    this.scrub.max = String(duration || 1);
    this.scrub.disabled = duration === 0;
    if (!this.scrubbing) this.scrub.value = String(this.host.engine().time);
    fill(this.scrub);
    const known = ASPECTS.find(([, w, h]) => Math.abs(w / h - width / height) < 0.01);
    this.aspect.querySelector('span')!.textContent = known?.[0] ?? `${width}×${height}`;
    this.area.style.setProperty('--ratio', String(width / height));
    this.area.querySelector<HTMLElement>('.ve-stage')!.style.setProperty('--ratio', String(width / height));
  }

  applyVolume(): void {
    this.host.engine().audioMixer.setMasterVolume(this.level);
    this.volume.innerHTML = icon(this.level > 0 ? 'volume' : 'volumeOff');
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
      this.host.notify('This browser can\'t open the preview in its own window.');
    }
  }

  closePopOut(): void {
    if (this.window && document.pictureInPictureElement) void document.exitPictureInPicture();
  }
}
