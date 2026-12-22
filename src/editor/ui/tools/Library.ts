// ── Library ───────────────────────────────────────────────────────────────────
// The panels behind the first five buttons: files, filters, transitions, titles, stickers.

import type { Clip, Track } from '../../types.ts';
import { FILTERS, hasPreset, removeEffects, togglePreset } from '../../Filters.ts';
import { DEFAULT_TRANSITION_SECONDS, TRANSITIONS, clipBefore, drawTransition } from '../../Transitions.ts';
import { STICKERS, drawSticker, findSticker } from '../../Stickers.ts';
import { addTrack, cutsOf, findClip, settle } from '../../TimelineEdits.ts';
import { createTextClip, type TextClip } from '../../TextClip.ts';
import { applyTextPreset, type TextPreset } from '../../TextPresets.ts';
import { button, hint, make, row, slider } from '../Dom.ts';
import { drawCover, tileGrid } from '../Tiles.ts';
import type { Editor, Tool } from '../Editor.ts';
import { showInspector } from './Picture.ts';

// ── Files ─────────────────────────────────────────────────────────────────────

const length = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

export const files: Tool = {
  title: 'Import',
  groups: ['All files', 'Videos', 'Sounds'],
  render(body, editor, _, group) {
    body.append(row(button('Add files', () => editor.addFiles(), { name: 'plus', primary: true, id: 've-add-files' })));
    const shown = editor.media.filter(m => group === 'All files' || m.hasVideo === (group === 'Videos'));
    if (shown.length === 0) {
      body.append(hint(editor.media.length ? 'Nothing here yet.' : 'Add videos and sounds, or drop them here. They stay on your device.'));
      return;
    }
    body.append(hint('Click a file to add it to the timeline again.'));
    const grid = tileGrid('Files', shown.map((m, i) => ({
      id: String(i), label: m.file.name, title: `${m.file.name}, ${length(m.duration)}`,
      picture: m.hasVideo ? canvas => {
        const picture = editor.pictures.frame(m.file, Math.min(1, m.duration / 2));
        if (picture) drawCover(canvas, picture);
      } : undefined,
      icon: m.hasVideo ? undefined : 'trackAudio',
      run: () => editor.addToTimeline(m),
    })));
    grid.querySelectorAll('.ve-tile-picture').forEach((picture, i) => picture.append(make('span', 've-tile-time', length(shown[i].duration))));
    body.append(grid);
  },
};

// ── Filters ───────────────────────────────────────────────────────────────────

export const filters: Tool = {
  title: 'Filters',
  groups: ['All filters', 'Color', 'Light and blur', 'Stylized'],
  render(body, editor, _, group) {
    const { clip } = editor;
    if (clip?.effects.some(e => e.tag?.startsWith('filter:'))) {
      body.append(row(button('Remove all', () => editor.edit(() => removeEffects(clip, e => !!e.tag?.startsWith('filter:'))), { name: 'trash' })));
    }
    const base = editor.pictures.of(clip);
    body.append(tileGrid('Filters', FILTERS.filter(f => group === 'All filters' || f.group === group).map(f => ({
      id: f.id, label: f.label, on: !!clip && hasPreset(clip, `filter:${f.id}`),
      picture: canvas => drawCover(canvas, editor.pictures.withEffects(clip, `filter:${f.id}`, () => [f.create()]) ?? base),
      run: () => {
        const target = editor.target();
        if (target) editor.edit(() => togglePreset(target, f, 'filter', false));
        else editor.notify('Add a video clip first.');
      },
    }))));
  },
};

// ── Transitions ───────────────────────────────────────────────────────────────

let transitionSeconds = DEFAULT_TRANSITION_SECONDS;
let lastKind = 'dissolve';

/** The cut that a click applies to: the selected one, one beside the selected clip, or the one nearest to the playhead. */
function currentCut(editor: Editor): Clip | null {
  const { project, timeline } = editor;
  const marked = findClip(project, timeline.state.transition)?.clip;
  if (marked) return marked;
  const tracks = project.tracks.filter(t => t.kind === 'video');
  if (editor.clip) {
    const track = findClip(project, editor.clip.id)?.track as Track;
    if (clipBefore(track, editor.clip)) return editor.clip;
    const after = track.clips.find(c => clipBefore(track, c) === editor.clip);
    if (after) return after;
  }
  const time = editor.engine.time;
  return tracks.flatMap(cutsOf).sort((a, b) => Math.abs(a.timelineStart - time) - Math.abs(b.timelineStart - time))[0] ?? null;
}

export function addToAllCuts(editor: Editor): void {
  const cuts = editor.project.tracks.filter(t => t.kind === 'video').flatMap(cutsOf);
  if (cuts.length === 0) { editor.notify('Transitions go between two clips that touch.'); return; }
  const all = cuts.every(c => c.transitionIn);
  editor.edit(() => { for (const c of cuts) if (all || !c.transitionIn) c.transitionIn = { kind: lastKind, duration: transitionSeconds }; });
  editor.notify(`Transitions added to ${cuts.length} ${cuts.length === 1 ? 'cut' : 'cuts'}.`);
}

export const transitions: Tool = {
  title: 'Transitions',
  groups: ['All transitions', 'Fades', 'Wipes', 'Slides', 'Shapes'],
  render(body, editor, _, group) {
    const cut = currentCut(editor);
    const current = cut?.transitionIn;
    const from = cut && clipBefore(findClip(editor.project, cut.id)!.track, cut);
    const a = editor.pictures.of(from ?? null, 'day'), b = editor.pictures.of(cut, 'dusk');
    const bar = row(
      slider({
        label: 'Seconds', min: 0.2, max: 4, step: 0.1, value: current?.duration ?? transitionSeconds, show: v => v.toFixed(1), key: 'transition-seconds',
        input: v => { transitionSeconds = v; if (current) { current.duration = v; editor.live(); } },
      }),
      button('Add to all cuts', () => addToAllCuts(editor), { name: 'wizard' }),
      current && button('Remove', () => editor.edit(() => { cut!.transitionIn = undefined; }), { name: 'trash' }),
    );
    body.append(bar);
    if (!cut) body.append(hint('Transitions go between two clips that touch.'));
    const draw = (id: string) => (canvas: HTMLCanvasElement, p: number) => {
      const ctx = canvas.getContext('2d')!;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      drawTransition(ctx, id, a, b, p, canvas.width, canvas.height);
    };
    body.append(tileGrid('Transitions', TRANSITIONS.filter(t => group === 'All transitions' || t.group === group).map(t => ({
      id: t.id, label: t.label, on: current?.kind === t.id,
      picture: canvas => draw(t.id)(canvas, 0.45),
      animate: draw(t.id),
      run: () => {
        lastKind = t.id;
        const target = currentCut(editor);
        if (!target) { editor.notify('Transitions go between two clips that touch.'); return; }
        editor.edit(() => {
          target.transitionIn = target.transitionIn?.kind === t.id ? undefined : { kind: t.id, duration: target.transitionIn?.duration ?? transitionSeconds };
        });
        if (target.transitionIn && !editor.engine.playing) editor.seek(target.timelineStart);
      },
    }))));
  },
};

// ── Titles ────────────────────────────────────────────────────────────────────

interface TitleStyle {
  id: string; label: string; text: string;
  font: string; weight: number; italic?: boolean; size: number; color: string;
  /** Fraction of the frame. */
  x?: number; y?: number;
  motion?: TextPreset;
}

const TITLES: TitleStyle[] = [
  { id: 'plain', label: 'Plain', text: 'Text', font: 'Arial', weight: 400, size: 48, color: '#ffffff' },
  { id: 'headline', label: 'Headline', text: 'Headline', font: 'Arial', weight: 800, size: 150, color: '#ffffff' },
  { id: 'poster', label: 'Poster', text: 'POSTER', font: 'Impact', weight: 400, size: 190, color: '#ffc93c' },
  { id: 'elegant', label: 'Elegant', text: 'Elegant', font: 'Georgia', weight: 400, italic: true, size: 130, color: '#ffffff', motion: 'fadeIn' },
  { id: 'subtitle', label: 'Subtitle', text: 'Subtitle', font: 'Arial', weight: 600, size: 58, color: '#ffffff', y: 0.89 },
  { id: 'lower', label: 'Lower third', text: 'Name', font: 'Arial', weight: 700, size: 76, color: '#ffffff', x: 0.24, y: 0.78, motion: 'slideInLeft' },
  { id: 'corner', label: 'Corner', text: 'Place', font: 'Verdana', weight: 400, size: 44, color: '#ffffff', x: 0.86, y: 0.1 },
  { id: 'typewriter', label: 'Typewriter', text: 'Once upon a time', font: 'Courier New', weight: 700, size: 84, color: '#ffffff', motion: 'typewriter' },
  { id: 'credits', label: 'Credits', text: 'The end', font: 'Times New Roman', weight: 400, size: 110, color: '#e8e2d0', motion: 'fadeOut' },
  { id: 'bright', label: 'Bright', text: 'Bright', font: 'Trebuchet MS', weight: 800, size: 140, color: '#2ee6d6', motion: 'slideInRight' },
];

/** Puts a title or sticker at the playhead and selects it. */
function addTextItem(editor: Editor, content: string, change: (clip: TextClip) => void): TextClip {
  const { project, engine } = editor;
  let clip!: TextClip;
  editor.edit(() => {
    const track = project.tracks.find(t => t.kind === 'text' && !t.locked) ?? addTrack(project, 'text');
    clip = createTextClip(track.id, engine.time, 3, content);
    clip.x = project.width / 2;
    clip.y = project.height / 2;
    change(clip);
    (track.textClips ??= []).push(clip);
    settle(project);
  });
  editor.select(clip.id);
  return clip;
}

function addTitle(editor: Editor, style: TitleStyle): void {
  const { width, height } = editor.project;
  addTextItem(editor, style.text, clip => {
    clip.x = (style.x ?? 0.5) * width;
    clip.y = (style.y ?? 0.5) * height;
    Object.assign(clip.style, {
      fontFamily: style.font, fontWeight: style.weight, fontStyle: style.italic ? 'italic' : 'normal',
      fontSize: Math.round(style.size * Math.min(width / 1920 * 1.2, height / 1080)), color: style.color,
    });
    if (style.motion) applyTextPreset(clip, style.motion, width);
  });
  editor.openTool('titles', 1);
}

export const titles: Tool = {
  title: 'Titles',
  tabs: ['Styles', 'Edit'],
  render(body, editor, tab) {
    if (tab === 1) {
      if (editor.text) showInspector(body, editor, 'text');
      else body.append(hint('Select a title on the timeline, or add one under "Styles".'));
      return;
    }
    body.append(
      row(button('Add text', () => {
        addTitle(editor, TITLES[0]);
        editor.notify('Text added. Double-click it in the preview to change the words.');
      }, { name: 'plus', primary: true, id: 'editor-add-text-btn' })),
      tileGrid('Titles', TITLES.slice(1).map(s => ({
        id: s.id, label: s.label, run: () => addTitle(editor, s),
        picture: canvas => {
          const ctx = canvas.getContext('2d')!;
          drawCover(canvas, editor.pictures.of(null, 'dusk'));
          ctx.fillStyle = 'rgba(18, 20, 32, 0.6)';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.fillStyle = s.color;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          const font = (size: number) => `${s.italic ? 'italic ' : ''}${s.weight} ${size}px "${s.font}"`;
          ctx.font = font(40);
          ctx.font = font(Math.min(40, 40 * 230 / ctx.measureText(s.text).width));
          ctx.fillText(s.text, canvas.width / 2, canvas.height / 2);
        },
      }))),
    );
  },
};

export const stickers: Tool = {
  title: 'Stickers',
  tabs: ['Shapes', 'Edit'],
  groups: ['All stickers', 'Shapes', 'Marks', 'Arrows', 'Nature'],
  render(body, editor, tab, group) {
    if (tab === 1) {
      if (editor.text?.shape) showInspector(body, editor, 'text');
      else body.append(hint('Select a sticker on the timeline first.'));
      return;
    }
    body.append(tileGrid('Stickers', STICKERS.filter(s => group === 'All stickers' || s.group === group).map(s => ({
      id: s.id, label: s.label,
      picture: canvas => {
        const ctx = canvas.getContext('2d')!;
        ctx.fillStyle = '#232738';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.translate(canvas.width / 2, canvas.height / 2);
        drawSticker(ctx, s.id, 105, s.color);
        ctx.setTransform(1, 0, 0, 1, 0, 0);
      },
      run: () => {
        addTextItem(editor, findSticker(s.id).label, clip => {
          clip.shape = s.id;
          clip.style.color = s.color;
          clip.style.fontSize = Math.round(Math.min(editor.project.width, editor.project.height) * 0.35);
        });
      },
    }))));
  },
};
