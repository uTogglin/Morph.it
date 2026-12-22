// ── SidePanel ─────────────────────────────────────────────────────────────────
// The buttons at the far left, the list next to them, and the panel with the open tool.

import { icon, type IconName } from './Icons.ts';
import { make } from './Dom.ts';
import { tileGrid } from './Tiles.ts';
import type { Editor, Tool, ToolId } from './Editor.ts';
import { files, filters, stickers, titles, transitions } from './tools/Library.ts';
import { animation, pan, pip } from './tools/Motion.ts';
import { chroma, color, conceal, crop, properties, scenes, speed } from './tools/Picture.ts';
import { mixer, volume } from './tools/Sound.ts';

const LISTS: { label: string; tools: [ToolId, string, IconName][] }[] = [
  { label: 'Video Editing', tools: [
    ['color', 'Color Adjustments', 'color'], ['crop', 'Crop and Rotate', 'crop'], ['animation', 'Animation', 'animation'],
    ['pan', 'Pan and Zoom', 'pan'], ['pip', 'Picture in Picture', 'pip'], ['conceal', 'Highlight and Conceal', 'conceal'],
    ['chroma', 'Chroma Key', 'chroma'], ['speed', 'Slow Motion', 'slow'], ['scenes', 'Scene Detection', 'scenes'],
    ['properties', 'Clip Properties', 'properties'],
  ] },
  { label: 'Audio Editing', tools: [['volume', 'Volume and Fades', 'volume'], ['mixer', 'Mixer and Equalizer', 'mixer']] },
];

const all: Tool = {
  title: 'All Tools',
  render(body, editor) {
    for (const { label, tools } of LISTS) {
      body.append(make('h3', 've-group', label), tileGrid(label, tools.map(([id, name, iconName]) => ({
        id, label: name, icon: iconName, run: () => editor.openTool(id),
      }))));
    }
  },
};

const TOOLS: Record<ToolId, Tool> = {
  import: files, filters, transitions, titles, stickers,
  all, color, crop, animation, pan, pip, conceal, chroma, speed, scenes, properties, volume, mixer,
};

/** The buttons at the left; everything else belongs to the last one. */
export const RAIL: [ToolId, string, IconName][] = [
  ['import', 'Import', 'import'], ['filters', 'Filters', 'filters'], ['transitions', 'Transitions', 'transitions'],
  ['titles', 'Titles', 'titles'], ['stickers', 'Stickers', 'stickers'], ['animation', 'More tools', 'tools'],
];
const inRail = (id: ToolId) => RAIL.some(([r]) => r === id && r !== 'animation');

interface Elements { rail: HTMLElement; list: HTMLElement; panel: HTMLElement; title: HTMLElement; tabs: HTMLElement; body: HTMLElement }

export class SidePanel {
  tool: ToolId = 'import';
  private tab = 0;
  private group = '';
  /** The last tab of every tool, and the last of the "more tools". */
  private tabs = new Map<ToolId, number>();
  private lastTool: ToolId = 'animation';
  private closed = new Set<string>(['Audio Editing']);
  private content = make('div', 've-tool');
  private wanted = 0;

  constructor(private elements: Elements, private editor: Editor, private onOpen: (id: ToolId) => void) {
    for (const [id, label, name] of RAIL) {
      const b = make('button', 've-rail-button');
      b.type = 'button';
      b.innerHTML = icon(name);
      b.title = label;
      b.setAttribute('aria-label', label);
      b.dataset.tool = id;
      b.addEventListener('click', () => this.open(id === 'animation' ? this.lastTool : id));
      elements.rail.append(b);
    }
    elements.body.prepend(this.content);
  }

  open(id: ToolId, tab = this.tabs.get(id) ?? 0): void {
    if (id !== this.tool || tab !== this.tab) TOOLS[this.tool].close?.(this.editor);
    const tool = TOOLS[id];
    if (id !== this.tool || !tool.groups?.includes(this.group)) this.group = tool.groups?.[0] ?? '';
    const other = id !== this.tool || tab !== this.tab;
    this.tool = id;
    this.tab = tab;
    this.tabs.set(id, tab);
    if (!inRail(id)) this.lastTool = id;
    for (const { label, tools } of LISTS) if (tools.some(([t]) => t === id)) this.closed.delete(label);
    this.header();
    this.build();
    if (other) this.elements.body.scrollTop = 0;
    this.onOpen(id);
    this.elements.list.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest', inline: 'center' });
  }

  close(): void {
    TOOLS[this.tool].close?.(this.editor);
  }

  /** Builds the open tool again, once per frame at most. */
  refresh(): void {
    if (this.wanted) return;
    this.wanted = requestAnimationFrame(() => { this.wanted = 0; this.build(); });
  }

  update(): void {
    TOOLS[this.tool].update?.(this.editor);
  }

  private build(): void {
    if (this.wanted) { cancelAnimationFrame(this.wanted); this.wanted = 0; }
    const { body } = this.elements;
    const { scrollTop } = body;
    const focused = body.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.key : undefined;
    for (const { element } of Object.values(this.editor.inspectors)) element.hidden = true;
    const content = make('div', 've-tool');
    this.content.replaceWith(content);
    this.content = content;
    TOOLS[this.tool].render(content, this.editor, this.tab, this.group);
    body.scrollTop = scrollTop;
    if (focused) body.querySelector<HTMLElement>(`[data-key="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
  }

  private header(): void {
    const { rail, list, panel, title, tabs } = this.elements;
    const tool = TOOLS[this.tool];
    for (const b of rail.querySelectorAll<HTMLElement>('.ve-rail-button')) {
      const on = inRail(this.tool) ? b.dataset.tool === this.tool : b.dataset.tool === 'animation';
      b.setAttribute('aria-pressed', String(on));
    }
    title.textContent = tool.title;
    panel.setAttribute('aria-label', tool.title);
    panel.dataset.tool = this.tool;
    tabs.hidden = !tool.tabs;
    tabs.replaceChildren(...(tool.tabs ?? []).map((label, i) => {
      const b = make('button', '', label);
      b.type = 'button';
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', String(i === this.tab));
      b.tabIndex = i === this.tab ? 0 : -1;
      b.addEventListener('click', () => this.open(this.tool, i));
      b.addEventListener('keydown', e => {
        if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
        e.preventDefault();
        e.stopPropagation();
        const count = tool.tabs!.length;
        this.open(this.tool, (i + (e.key === 'ArrowRight' ? 1 : count - 1)) % count);
        tabs.querySelector<HTMLElement>('[aria-selected="true"]')?.focus();
      });
      return b;
    }));

    const entry = (label: string, on: boolean, run: () => void, id?: string, name?: IconName) => {
      const b = make('button', 've-list-item');
      b.type = 'button';
      if (name) b.innerHTML = icon(name);
      b.append(label);
      if (id) b.dataset.tool = id;
      if (on) b.setAttribute('aria-current', 'true');
      b.addEventListener('click', run);
      return b;
    };
    if (tool.groups) {
      list.replaceChildren(...tool.groups.map(g => entry(g, g === this.group, () => { this.group = g; this.open(this.tool, 0); })));
      return;
    }
    if (inRail(this.tool)) {
      list.replaceChildren(...(tool.tabs ?? [tool.title]).map((label, i) => entry(label, i === this.tab, () => this.open(this.tool, i))));
      return;
    }
    list.replaceChildren(entry('All Tools', this.tool === 'all', () => this.open('all'), 'all', 'grid'), ...LISTS.flatMap(({ label, tools }) => {
      const open = !this.closed.has(label) || matchMedia('(max-width: 860px)').matches; // No headings there
      const heading = entry(label, false, () => {
        if (open) this.closed.add(label); else this.closed.delete(label);
        this.header();
        list.querySelector<HTMLElement>(`[data-list="${label}"]`)?.focus();
      }, undefined, 'chevron');
      heading.classList.add('ve-list-heading');
      heading.dataset.list = label;
      heading.setAttribute('aria-expanded', String(open));
      return [heading, ...(open ? tools.map(([id, name]) => entry(name, id === this.tool, () => this.open(id), id)) : [])];
    }));
  }
}
