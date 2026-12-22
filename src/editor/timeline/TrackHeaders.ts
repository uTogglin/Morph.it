// ── TrackHeaders ──────────────────────────────────────────────────────────────
// The names at the left of the tracks, with buttons to hide and mute them.

import type { Project, Track } from '../types.ts';
import { soundOf } from '../TimelineEdits.ts';
import { icon, type IconName } from '../../pages/video/icons.ts';
import { trackLabel, type Row } from './TimelineLayout.ts';

interface HeadersHost {
  commit(): void;
  changed(): void;
  menu(anchor: HTMLElement, track: Track): void;
  add(anchor: HTMLElement): void;
}

interface Toggle { on: boolean; icons: [IconName, IconName]; labels: [string, string]; run: () => void }

export function trackToggles(project: Project, track: Track): Toggle[] {
  const sound = track.kind === 'audio' ? track : soundOf(project, track);
  const toggles: Toggle[] = [];
  if (track.kind !== 'audio') {
    toggles.push({ on: !track.muted, icons: ['eye', 'eyeoff'], labels: ['Hide track', 'Show track'], run: () => { track.muted = !track.muted; } });
  }
  if (sound) {
    toggles.push({ on: !sound.muted, icons: ['speech', 'mute'], labels: ['Mute track', 'Unmute track'], run: () => { sound.muted = !sound.muted; } });
  }
  return toggles;
}

export class TrackHeaders {
  private list = document.createElement('div');
  private shown = '';
  private project: Project | null = null;
  private add: HTMLElement;

  constructor(container: HTMLElement, private host: HeadersHost) {
    this.add = button('v-add', `${icon('plus')}<span>Add track</span>`, 'Add track', 'add-track', b => host.add(b));
    this.add.id = 've-add-track-btn';
    this.add.setAttribute('aria-haspopup', 'menu');
    container.append(this.list);
  }

  sync(project: Project, rows: Row[], scrollY: number): void {
    this.list.style.transform = `translateY(${-scrollY}px)`;
    // Rebuilt only if something changed, so that the focus stays. Undo replaces the project.
    const now = JSON.stringify([project.id, rows.map(r => [r.track.id, r.y, r.height, trackToggles(project, r.track).map(t => t.on)])]);
    if (now === this.shown && project === this.project) return;
    this.shown = now;
    this.project = project;
    const focused = (document.activeElement as HTMLElement | null)?.dataset.key;
    this.list.replaceChildren(...rows.map(row => this.header(project, row)), this.add);
    if (focused) this.list.querySelector<HTMLElement>(`[data-key="${focused}"]`)?.focus({ preventScroll: true });
  }

  private header(project: Project, { track, main, height, clipY, clipHeight }: Row): HTMLElement {
    const label = trackLabel(project, track);
    const header = document.createElement('div');
    // Low rows have their buttons beside the name
    header.className = `v-th${clipHeight < 60 && !main ? ' r' : ''}`;
    header.style.height = `${height}px`;
    header.style.paddingTop = `${main ? clipY - 24 : clipY}px`;
    header.dataset.track = track.id;
    const name = button('v-tn', label, `${label} track: options`, `${track.id}-menu`, b => this.host.menu(b, track));
    name.setAttribute('aria-haspopup', 'menu');
    header.addEventListener('contextmenu', e => { e.preventDefault(); this.host.menu(name, track); });
    const toggles = document.createElement('span');
    toggles.className = 'v-ti';
    trackToggles(project, track).forEach((toggle, i) => {
      const at = toggle.on ? 0 : 1;
      const b = button('', icon(toggle.icons[at]), toggle.labels[at], `${track.id}-${i}`, () => {
        this.host.commit();
        toggle.run();
        this.host.commit();
        this.host.changed();
      });
      b.setAttribute('aria-label', `${toggle.labels[at]}: ${label}`);
      b.setAttribute('aria-pressed', String(!toggle.on));
      b.dataset.toggle = toggle.icons[0];
      toggles.append(b);
    });
    header.append(name, toggles);
    return header;
  }
}

function button(className: string, html: string, title: string, key: string, run: (b: HTMLElement) => void): HTMLElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = className;
  b.innerHTML = html;
  b.title = title;
  b.dataset.key = key;
  b.addEventListener('click', () => run(b));
  return b;
}
