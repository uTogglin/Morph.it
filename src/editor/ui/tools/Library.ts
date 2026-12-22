// ── Library ───────────────────────────────────────────────────────────────────
// Files, titles, stickers, filters and transitions: what is added with one click.

import type { Clip, Track } from '../../types.ts';
import { FILTERS, hasPreset, removeEffects, togglePreset } from '../../Filters.ts';
import { DEFAULT_TRANSITION_SECONDS, TRANSITIONS, clipBefore, drawTransition } from '../../Transitions.ts';
import { STICKERS, drawSticker, findSticker } from '../../Stickers.ts';
import { addTrack, cutsOf, findClip, settle } from '../../TimelineEdits.ts';
import { createTextClip, type TextClip } from '../../TextClip.ts';
import { applyTextPreset, type TextPreset } from '../../TextPresets.ts';
import { NO_CLIP, button, clock, groups, hint, make, need, show, slider, topRow } from '../Dom.ts';
import { drawCover, drawWhenSeen, shade, tileGrid } from '../Tiles.ts';
import { isPhone } from '../Menu.ts';
import type { Editor, MediaItem, View } from '../Editor.ts';

// ── Files ─────────────────────────────────────────────────────────────────────

/** The light area for the first files. It stays the same element, its events are set by the page. */
let start: HTMLElement | null = null;

export const media: View = {
  label: 'Media',
  render({ body }, editor) {
    if (editor.media.length === 0) {
      start ??= document.getElementById('ve-start')!;
      start.hidden = false;
      body.replaceWith(start);
      return;
    }
    const header = body.parentElement!.querySelector('header')!;
    const { el, now } = groups('media', ['Videos', 'Sounds'], () => editor.refresh());
    header.append(el, button('Add files', () => editor.addFiles(), { name: 'plus', className: 'v-adds', key: 'add' }));
    const files = editor.media.filter(m => now === 'All' || m.hasVideo === (now === 'Videos'));
    if (files.length === 0) { body.append(hint(now === 'Videos' ? 'No videos here yet.' : 'No sounds here yet.')); return; }
    body.append(make('div', 'mg', ...files.map(m => slide(m, editor))));
  },
};

function slide(item: MediaItem, editor: Editor): HTMLElement {
  const { file, duration, hasVideo } = item;
  const canvas = make('canvas');
  canvas.width = 300;
  canvas.height = 170;
  const element = make('button', 'slide', make('span', hasVideo ? 'win' : 'win snd', canvas), make('figcaption', '', make('b', '', file.name), make('span', '', clock(duration))));
  element.type = 'button';
  element.title = `${file.name}: add it to the timeline again`;
  element.dataset.key = `file-${editor.media.indexOf(item)}`;
  drawWhenSeen(canvas, () => {
    const ctx = canvas.getContext('2d')!;
    if (hasVideo) {
      const picture = editor.pictures.frame(file, Math.min(1, duration / 2));
      if (!picture) return;
      drawCover(canvas, picture);
      element.style.setProperty('--p', average(picture));
      return;
    }
    element.style.setProperty('--p', 'var(--snd2)');
    const id = `file-${editor.media.indexOf(item)}`;
    const peaks = editor.waves.getPeaks(id);
    if (!peaks) { editor.waves.requestDecode(id, file, () => { if (canvas.isConnected) bars(ctx, editor.waves.getPeaks(id)!); }, duration); return; }
    bars(ctx, peaks);
  });
  element.addEventListener('click', () => editor.addToTimeline(item));
  return element;
}

/** The loudness of a sound as a few thick bars. */
function bars(ctx: CanvasRenderingContext2D, peaks: Float32Array): void {
  const { width, height } = ctx.canvas, count = 30, step = width / count;
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = '#0b3d2b';
  const loud = Array.from({ length: count }, (_, i) => {
    let peak = 0;
    for (let j = Math.floor(i / count * peaks.length); j < (i + 1) / count * peaks.length; j++) peak = Math.max(peak, peaks[j]);
    return Math.sqrt(peak);
  });
  const top = Math.max(0.01, ...loud);
  ctx.beginPath();
  loud.forEach((v, i) => { const h = Math.max(5, v / top * height * 0.72); ctx.roundRect(i * step + step * 0.25, (height - h) / 2, step * 0.5, h, step / 4); });
  ctx.fill();
}

const one = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true })!;
function average(picture: ImageBitmap): string {
  one.drawImage(picture, 0, 0, 1, 1);
  const [r, g, b] = one.getImageData(0, 0, 1, 1).data;
  return `rgb(${r} ${g} ${b})`;
}

// ── Filters ───────────────────────────────────────────────────────────────────

export const filters: View = {
  label: 'Filters',
  render({ top, body }, editor) {
    const clip = editor.shown;
    if (!clip) { top.append(need(NO_CLIP)); return; }
    const { el, now } = groups('filters', ['Colour', 'Light and blur', 'Stylised'], () => editor.refresh());
    const any = clip.effects.some(e => e.tag?.startsWith('filter:'));
    top.append(topRow(el, any && button('Remove all', () => editor.edit(() => removeEffects(clip, e => !!e.tag?.startsWith('filter:'))), { name: 'bin' })));
    body.append(tileGrid('Filters', FILTERS.filter(f => now === 'All' || f.group === now).map(f => ({
      id: f.id, label: f.label, on: hasPreset(clip, `filter:${f.id}`),
      picture: canvas => drawCover(canvas, editor.pictures.withEffects(clip, `filter:${f.id}`, () => [f.create()]) ?? editor.pictures.of(clip)),
      run: () => { const target = editor.target(); if (target) editor.edit(() => togglePreset(target, f, 'filter', false)); },
    }))));
  },
};

// ── Transitions ───────────────────────────────────────────────────────────────

let transitionSeconds = DEFAULT_TRANSITION_SECONDS;
let lastKind = 'dissolve';
const NO_CUT = 'Transitions go between two clips that touch.';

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
  const { time } = editor.engine;
  return tracks.flatMap(cutsOf).sort((a, b) => Math.abs(a.timelineStart - time) - Math.abs(b.timelineStart - time))[0] ?? null;
}

function addToAllCuts(editor: Editor): void {
  const cuts = editor.project.tracks.filter(t => t.kind === 'video').flatMap(cutsOf);
  if (cuts.length === 0) { editor.notify(NO_CUT); return; }
  const all = cuts.every(c => c.transitionIn);
  editor.edit(() => { for (const c of cuts) if (all || !c.transitionIn) c.transitionIn = { kind: lastKind, duration: transitionSeconds }; });
  editor.notify(`Transitions added to ${cuts.length} ${cuts.length === 1 ? 'cut' : 'cuts'}.`);
}

export const transitions: View = {
  label: 'Transitions',
  render({ top, body }, editor) {
    const cut = currentCut(editor);
    if (!cut) { top.append(need(NO_CUT)); return; }
    const current = cut.transitionIn;
    const from = clipBefore(findClip(editor.project, cut.id)!.track, cut);
    const { el, now } = groups('transitions', ['Fades', 'Wipes', 'Slides', 'Shapes'], () => editor.refresh());
    const length = slider({
      label: 'Length', min: 0.2, max: 4, step: 0.1, value: current?.duration ?? transitionSeconds, show: show.seconds, key: 'transition-seconds',
      input: v => { transitionSeconds = v; if (cut.transitionIn) { cut.transitionIn.duration = v; editor.live(); } },
    });
    length.classList.add('in');
    top.append(topRow(el), topRow(length,
      current && button('Remove', () => editor.edit(() => { cut.transitionIn = undefined; }), { name: 'bin' }),
      button('Add to all cuts', () => addToAllCuts(editor))));
    const draw = (id: string) => (canvas: HTMLCanvasElement, p: number) => {
      const ctx = canvas.getContext('2d')!;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      drawTransition(ctx, id, editor.pictures.of(from), editor.pictures.of(cut, true), p, canvas.width, canvas.height);
    };
    body.append(tileGrid('Transitions', TRANSITIONS.filter(t => now === 'All' || t.group === now).map(t => ({
      id: t.id, label: t.label, on: current?.kind === t.id,
      picture: canvas => draw(t.id)(canvas, 0.45),
      animate: draw(t.id),
      run: () => {
        lastKind = t.id;
        editor.edit(() => {
          cut.transitionIn = cut.transitionIn?.kind === t.id ? undefined : { kind: t.id, duration: cut.transitionIn?.duration ?? transitionSeconds };
        });
        if (cut.transitionIn && !editor.engine.playing) editor.seek(cut.timelineStart);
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

const PLAIN: TitleStyle = { id: 'plain', label: 'Plain', text: 'Text', font: 'Arial', weight: 400, size: 48, color: '#ffffff' };
const TITLES: TitleStyle[] = [
  { id: 'headline', label: 'Headline', text: 'Headline', font: 'Arial', weight: 800, size: 150, color: '#ffffff' },
  { id: 'poster', label: 'Poster', text: 'POSTER', font: 'Impact', weight: 400, size: 190, color: '#ffc93c' },
  { id: 'elegant', label: 'Elegant', text: 'Elegant', font: 'Georgia', weight: 400, italic: true, size: 130, color: '#ffffff', motion: 'fadeIn' },
  { id: 'subtitle', label: 'Subtitle', text: 'Subtitle', font: 'Arial', weight: 600, size: 58, color: '#ffffff', y: 0.89 },
  { id: 'lower', label: 'Name', text: 'Name', font: 'Arial', weight: 700, size: 76, color: '#ffffff', x: 0.24, y: 0.78, motion: 'slideInLeft' },
  { id: 'corner', label: 'Place', text: 'Place', font: 'Verdana', weight: 400, size: 44, color: '#ffffff', x: 0.86, y: 0.1 },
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
    if (style.motion) { applyTextPreset(clip, style.motion, width); clip.motion = `text:${style.motion}`; }
  });
  editor.options(0);
}

export const titles: View = {
  label: 'Titles',
  render({ top, body }, editor) {
    top.append(topRow(button('Plain text', () => {
      addTitle(editor, PLAIN);
      editor.notify('Text added. Double-click it in the picture to change the words.');
    }, { name: 'plus', id: 'editor-add-text-btn' })));
    body.append(tileGrid('Titles', TITLES.map(s => ({
      id: s.id, label: s.label, run: () => addTitle(editor, s),
      picture: canvas => {
        drawCover(canvas, editor.pictures.of(editor.shown, true));
        const ctx = shade(canvas, 0.58);
        const { width: w, height: h } = canvas;
        ctx.fillStyle = s.color;
        ctx.textBaseline = 'middle';
        const size = Math.max(24, s.size * 0.33);
        const font = (px: number) => `${s.italic ? 'italic ' : ''}${s.weight} ${px}px "${s.font}"`;
        ctx.font = font(size);
        ctx.font = font(Math.min(size, size * (w - 30) / ctx.measureText(s.text).width));
        const x = s.x ?? 0.5, edge = x < 0.4 ? 'left' : x > 0.6 ? 'right' : 'center';
        ctx.textAlign = edge;
        ctx.fillText(s.text, edge === 'left' ? 24 : edge === 'right' ? w - 22 : w / 2, (s.y ?? 0.5) * h);
      },
    }))));
  },
};

export const stickers: View = {
  label: 'Stickers',
  render({ top, body }, editor) {
    const { el, now } = groups('stickers', ['Shapes', 'Marks', 'Arrows', 'Nature'], () => editor.refresh());
    top.append(topRow(el));
    body.append(tileGrid('Stickers', STICKERS.filter(s => now === 'All' || s.group === now).map(s => ({
      id: s.id, label: s.label,
      picture: canvas => {
        const ctx = canvas.getContext('2d')!;
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.fillStyle = '#1d1d22';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.translate(canvas.width / 2, canvas.height / 2);
        drawSticker(ctx, s.id, 100, s.color);
        ctx.setTransform(1, 0, 0, 1, 0, 0);
      },
      run: () => {
        addTextItem(editor, findSticker(s.id).label, clip => {
          clip.shape = s.id;
          clip.style.color = s.color;
          clip.style.fontSize = Math.round(Math.min(editor.project.width, editor.project.height) * 0.35);
        });
        if (isPhone()) editor.notify('Sticker added. Drag it in the picture to move it.');
      },
    }))));
  },
};
