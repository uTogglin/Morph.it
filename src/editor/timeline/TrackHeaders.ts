// ── TrackHeaders ──────────────────────────────────────────────────────────────
// The buttons at the left of each track: show, sound, link.

import type { Project, Track } from '../types.ts';
import { soundOf } from '../TimelineEdits.ts';
import { icon, type IconName } from '../ui/Icons.ts';
import type { Row } from './TimelineLayout.ts';

interface HeadersHost {
  commit(): void;
  changed(): void;
  menu(anchor: HTMLElement, track: Track): void;
}

interface Toggle { on: boolean; icons: [IconName, IconName]; labels: [string, string]; run: () => void }

export function trackToggles(project: Project, track: Track, main: boolean): Toggle[] {
  const sound = track.kind === 'audio' ? track : soundOf(project, track);
  const toggles: Toggle[] = [];
  if (track.kind !== 'audio') {
    toggles.push({ on: !track.muted, icons: ['eye', 'eyeOff'], labels: ['Hide track', 'Show track'], run: () => { track.muted = !track.muted; } });
  }
  if (sound) {
    toggles.push({ on: !sound.muted, icons: ['sound', 'soundOff'], labels: ['Mute track', 'Unmute track'], run: () => { sound.muted = !sound.muted; } });
  }
  if (!main) {
    toggles.push({
      on: !track.unlinked, icons: ['link', 'linkOff'],
      labels: ['Unlink from main track', 'Link to main track, clips move along with it'],
      run: () => { track.unlinked = !track.unlinked; },
    });
  }
  return toggles;
}

export class TrackHeaders {
  private list = document.createElement('div');
  private shown = '';
  private project: Project | null = null;

  constructor(container: HTMLElement, private host: HeadersHost) {
    container.append(this.list);
  }

  sync(project: Project, rows: Row[], scrollY: number): void {
    this.list.style.transform = `translateY(${-scrollY}px)`;
    // Rebuilt only if something changed, so that the focus stays. Undo replaces the project.
    const now = JSON.stringify([project.id, rows.map(r => [r.track.id, r.track.name, r.y, r.height, trackToggles(project, r.track, r.main).map(t => t.on)])]);
    if (now === this.shown && project === this.project) return;
    this.shown = now;
    this.project = project;
    const focused = (document.activeElement as HTMLElement | null)?.dataset.key;
    this.list.replaceChildren(...rows.map(row => this.header(project, row)));
    if (focused) this.list.querySelector<HTMLElement>(`[data-key="${focused}"]`)?.focus({ preventScroll: true });
  }

  private header(project: Project, { track, main, height }: Row): HTMLElement {
    const header = document.createElement('div');
    header.className = 've-track' + (main ? ' ve-track-main' : '');
    header.style.height = `${height}px`;
    header.dataset.track = track.id;
    const kind = document.createElement('button');
    kind.className = 've-track-kind';
    kind.title = `${track.name}: options`;
    kind.setAttribute('aria-label', kind.title);
    kind.setAttribute('aria-haspopup', 'menu');
    kind.dataset.key = `${track.id}-menu`;
    kind.innerHTML = icon(track.kind === 'text' ? 'trackText' : track.kind === 'audio' ? 'trackAudio' : 'trackVideo');
    kind.addEventListener('click', () => this.host.menu(kind, track));
    header.addEventListener('contextmenu', e => { e.preventDefault(); this.host.menu(kind, track); });
    const toggles = document.createElement('div');
    toggles.className = 've-track-toggles';
    trackToggles(project, track, main).forEach((toggle, i) => {
      const button = document.createElement('button');
      button.innerHTML = icon(toggle.icons[toggle.on ? 0 : 1]);
      button.title = toggle.labels[toggle.on ? 0 : 1];
      button.setAttribute('aria-label', `${button.title} (${track.name})`);
      button.classList.toggle('ve-off', !toggle.on);
      button.dataset.key = `${track.id}-${i}`;
      button.dataset.toggle = toggle.icons[0];
      button.addEventListener('click', () => {
        this.host.commit();
        toggle.run();
        this.host.commit();
        this.host.changed();
      });
      toggles.append(button);
    });
    header.append(kind, toggles);
    return header;
  }
}
