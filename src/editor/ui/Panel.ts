// ── Panel ─────────────────────────────────────────────────────────────────────
// The buttons at the far left and the panel beside them: what a button opens, or the options
// of the selected clip with a way back. On phones the panel is a sheet over the timeline.

import type { Clip } from '../types.ts';
import { isText, itemDuration } from '../TimelineEdits.ts';
import { icon, type IconName } from '../../pages/video/icons.ts';
import { button, clock, make } from './Dom.ts';
import { isPhone } from './Menu.ts';
import type { Editor, RailId, View } from './Editor.ts';
import { filters, media, stickers, titles, transitions } from './tools/Library.ts';
import { animation, layout, pan, position } from './tools/Motion.ts';
import { adjust, chroma, conceal, crop, looks, scenes } from './tools/Picture.ts';
import { clipSound, mixer, soundOptions } from './tools/Sound.ts';
import { stack } from './tools/Stack.ts';
import { words } from './tools/Words.ts';

/** What the panel says it works on, at the right of its name. */
type About = (editor: Editor) => string;
const onClip: About = ({ shown }) => shown ? `on ${shown.sourceFile.name}` : 'no clip chosen';
const onItem: About = editor => editor.text ? `on ${editor.text.content.replace(/\s+/g, ' ')}` : onClip(editor);

interface RailItem { id: RailId; icon: IconName; label: string; title?: string; views: View[]; about: About[] }
export const RAIL: RailItem[] = [
  { id: 'media', icon: 'folder', label: 'Media', title: 'On the table', views: [media], about: [() => ''] },
  { id: 'titles', icon: 'text', label: 'Titles', views: [titles, stickers], about: [() => 'added at the playhead'] },
  { id: 'effects', icon: 'fx', label: 'Effects', views: [filters, conceal], about: [onClip] },
  { id: 'moves', icon: 'moves', label: 'Moves', views: [transitions, animation, pan, layout], about: [() => 'between two clips', onItem, onClip, onClip] },
  { id: 'colour', icon: 'colour', label: 'Colour', views: [looks, adjust, chroma], about: [onClip] },
  { id: 'sound', icon: 'music', label: 'Sound', views: [mixer], about: [() => 'for a whole track'] },
];

type Kind = 'clip' | 'title' | 'sticker' | 'sound';
const OPTIONS: Record<Kind, { name: string; views: View[] }> = {
  clip: { name: 'Video clip', views: [clipSound, crop, position, stack, scenes] },
  title: { name: 'Title', views: [words, position] },
  sticker: { name: 'Sticker', views: [{ ...words, label: 'Look' }, position] },
  sound: { name: 'Sound clip', views: [soundOptions] },
};
/** Tabs of the clip's options. */
export const CROP_TAB = 1, POSITION_TAB = 2;

export class Panel {
  rail: RailId = 'media';
  /** Whether the options of the selection are open instead of the rail's panel. */
  showsOptions = false;
  private tabs = new Map<string, number>();
  private view: View | null = null;
  private kind: Kind | null = null;
  private wanted = 0;
  private built = '';

  constructor(private railPlace: HTMLElement, private element: HTMLElement, private page: HTMLElement, private editor: Editor, private onOpen: () => void) {
    for (const { id, icon: name, label } of RAIL) {
      const b = make('button');
      b.type = 'button';
      b.innerHTML = `<span class="ic">${icon(name)}</span>${label}`;
      b.dataset.rail = id;
      b.addEventListener('click', () => {
        if (isPhone() && this.sheet && this.rail === id && !this.showsOptions) { this.closeSheet(); return; }
        this.open(id);
      });
      railPlace.append(b);
    }
  }

  get sheet(): boolean { return this.page.classList.contains('sheet'); }

  // ── Opening ─────────────────────────────────────────────────────────────────

  open(rail: RailId, tab?: number): void {
    this.rail = rail;
    this.showsOptions = false;
    if (tab !== undefined) this.tabs.set(rail, tab);
    this.shown();
  }

  options(tab?: number): void {
    const kind = this.kindOf();
    if (!kind) return;
    this.showsOptions = true;
    if (tab !== undefined) this.tabs.set(kind, tab);
    this.shown();
  }

  back(): void {
    this.showsOptions = false;
    this.build();
    this.onOpen();
  }

  private shown(): void {
    this.page.classList.add('sheet');
    this.build();
    this.onOpen();
  }

  /** On small screens the timeline is free again. */
  closeSheet(): boolean {
    if (!this.sheet) return false;
    this.page.classList.remove('sheet');
    if (isPhone()) { this.leave(); this.markRail(); this.onOpen(); }
    return true;
  }

  /** Whether these options are open and in view. */
  isAt(tab: number): boolean {
    return this.showsOptions && this.tab === tab && (!isPhone() || this.sheet);
  }

  private leave(): void {
    this.view?.close?.(this.editor);
    this.view = null;
    this.built = '';
  }

  // ── Following the editor ────────────────────────────────────────────────────

  /** Builds the open panel again, once per frame at most. */
  refresh(): void {
    if (this.wanted) return;
    this.wanted = requestAnimationFrame(() => { this.wanted = 0; this.build(); });
  }

  selectionChanged(): void {
    const kind = this.kindOf();
    if (!this.showsOptions && this.rail === 'titles' && (kind === 'title' || kind === 'sticker') && !isPhone()) { this.options(0); return; }
    if (this.showsOptions && !kind) this.showsOptions = false;
    this.refresh();
  }

  private lastShown: Clip | null = null;
  update(): void {
    // Another clip came under the playhead
    if (this.editor.shown !== this.lastShown && !this.editor.engine.playing) { this.refresh(); return; }
    this.view?.update?.(this.editor);
  }

  // ── Building ────────────────────────────────────────────────────────────────

  private kindOf(): Kind | null {
    const { item, clip } = this.editor;
    if (!item) return null;
    return isText(item) ? (item.shape ? 'sticker' : 'title') : clip ? 'clip' : 'sound';
  }

  private get place(): string { return this.showsOptions ? this.kind! : this.rail; }
  private get tab(): number { return this.tabs.get(this.place) ?? 0; }

  private markRail(): void {
    for (const b of this.railPlace.querySelectorAll<HTMLElement>('button')) {
      const on = b.dataset.rail === this.rail && !this.showsOptions && (!isPhone() || this.sheet);
      b.classList.toggle('on', on);
      if (on) b.setAttribute('aria-current', 'true'); else b.removeAttribute('aria-current');
    }
  }

  private build(): void {
    if (this.wanted) { cancelAnimationFrame(this.wanted); this.wanted = 0; }
    const { editor, element } = this;
    this.kind = this.kindOf();
    if (!this.kind) this.showsOptions = false;
    this.lastShown = editor.shown;
    const railItem = RAIL.find(r => r.id === this.rail)!;
    this.markRail();
    // A closed sheet has nothing to show, and must not change the preview
    if (isPhone() && !this.sheet && !this.page.classList.contains('empty')) { this.leave(); return; }

    const views = this.showsOptions ? OPTIONS[this.kind!].views : railItem.views;
    const tab = Math.min(this.tab, views.length - 1), view = views[tab];
    const at = `${this.place} ${tab}`, same = at === this.built;
    if (this.view && (this.view !== view || !same)) this.view.close?.(editor);
    this.view = view;
    const scroll = same ? element.querySelector('.v-b')?.scrollTop ?? 0 : 0;
    const focused = element.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.key : undefined;
    this.built = at;

    const title = make('h2');
    const header = make('header');
    if (this.showsOptions) {
      const item = editor.item!;
      title.textContent = title.title = isText(item) ? item.content.replace(/\s+/g, ' ') || 'Title' : item.sourceFile.name;
      header.append(button(railItem.label, () => { this.back(); element.querySelector<HTMLElement>('[data-key], button')?.focus({ preventScroll: true }); }, { name: 'back', title: `Back to ${railItem.label}`, className: 'v-back', key: 'back' }),
        title, make('span', 'q', `${OPTIONS[this.kind!].name}, ${clock(Math.round(itemDuration(item)))}`));
      element.setAttribute('aria-label', 'Options of the chosen clip');
    } else {
      title.textContent = railItem.title ?? railItem.label;
      header.append(title);
      const about = (railItem.about[tab] ?? railItem.about[0])(editor);
      if (about) header.append(make('span', 'q', about));
      element.setAttribute('aria-label', railItem.label);
    }

    const tabs = views.length > 1 && make('div', 'v-tabs', ...views.map((v, i) => {
      const b = make('button', '', v.label);
      b.type = 'button';
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', String(i === tab));
      b.tabIndex = i === tab ? 0 : -1;
      b.dataset.key = `tab-${i}`;
      const go = (to: number) => {
        this.tabs.set(this.place, to);
        this.build();
        this.onOpen();
        element.querySelector<HTMLElement>('[aria-selected="true"]')?.focus({ preventScroll: true });
      };
      b.addEventListener('click', () => go(i));
      b.addEventListener('keydown', e => {
        if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
        e.preventDefault();
        e.stopPropagation();
        go((i + (e.key === 'ArrowRight' ? 1 : views.length - 1)) % views.length);
      });
      return b;
    }));
    if (tabs) tabs.setAttribute('role', 'tablist');

    const top = make('div', 'v-tops'), body = make('div', 'v-b');
    const close = button('', () => this.closeSheet(), { name: 'x', title: 'Close', className: 'v-x', key: 'close' });
    element.dataset.view = at;
    element.replaceChildren(header, ...(tabs ? [tabs] : []), top, body, close);
    view.render({ top, body }, editor);
    if (!top.childElementCount) top.remove();
    body.scrollTop = scroll;
    if (focused) element.querySelector<HTMLElement>(`[data-key="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
    if (!same) tabs && tabs.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
}
