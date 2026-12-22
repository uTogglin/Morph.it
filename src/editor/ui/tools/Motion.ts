// ── Motion ────────────────────────────────────────────────────────────────────
// Animation, pan and zoom, layouts, and "Position" where all three are fine-tuned.

import type { Clip, Effect } from '../../types.ts';
import { createTransformEffect } from '../../types.ts';
import type { TextClip } from '../../TextClip.ts';
import {
  ANIMATIONS, PANS, applyMotion, applyTextMotion, motionEffect, removeMotion, removeTextMotion, type MotionTool,
} from '../../MotionPresets.ts';
import { LAYOUTS, applyLayout, layoutEffect, removeLayout } from '../../Layouts.ts';
import { icon } from '../../../pages/video/icons.ts';
import { NO_CLIP, button, groups, hint, make, need, pick, row, select, show, topHint, topRow, two, wide } from '../Dom.ts';
import { clipKeys, clipMoment, keyed, param, textKeys, type Keyed, type KeyTarget, type Prop, type Range } from '../Keyed.ts';
import { Curve } from '../Curve.ts';
import { drawCover, shade, tileGrid } from '../Tiles.ts';
import type { Editor, View } from '../Editor.ts';

type Move = MotionTool | 'layout';
/** What "Position" shows of a video clip. */
let what: Move = 'anim';

function fineTune(editor: Editor, move: Move): void {
  what = move;
  if (!editor.item) editor.target();
  editor.options(editor.text ? 1 : 2);
}
const fineButton = (editor: Editor, move: Move) => button('Fine-tune', () => fineTune(editor, move), { name: 'gear' });

// ── Presets ───────────────────────────────────────────────────────────────────

const IN = new Set(['slide-down', 'slide-up', 'slide-right', 'slide-left', 'vortex-in', 'zoom-in', 'fade-in']);
const OUT = new Set(['upward', 'vortex-out', 'zoom-out', 'fade-out']);
const groupOf = (id: string) => IN.has(id) ? 'In' : OUT.has(id) ? 'Out' : 'Whole clip';
const ORDER = ['In', 'Out', 'Whole clip'];

function presets(editor: Editor, tool: MotionTool, target: () => Clip | TextClip | null, current: string | undefined, remove: () => void, list: typeof PANS): HTMLElement {
  return tileGrid(tool === 'anim' ? 'Animation' : 'Pan and zoom', list.map(p => ({
    id: p.id, label: p.label, svg: p.icon, on: current === p.id,
    picture: canvas => drawCover(canvas, editor.pictures.of(editor.shown)),
    run: () => {
      const item = target();
      if (!item) return;
      if (current === p.id) { remove(); return; }
      const { width, height } = editor.project;
      editor.edit(() => {
        if ('content' in item) applyTextMotion(item, p.id, width, height);
        else applyMotion(item, tool, p.id, width, height);
      });
      // Ready to be played
      if (!editor.engine.playing) editor.seek(item.timelineStart);
    },
  })));
}

const effectId = (clip: Clip | null, tool: MotionTool) => clip && motionEffect(clip, tool)?.tag?.split(':')[1];

export const animation: View = {
  label: 'Animation',
  render({ top, body }, editor) {
    const { text, shown } = editor;
    if (!text && !shown) { top.append(need('Choose a clip or a title on the timeline first.')); return; }
    const has = text ? text.keyframeTracks.length > 0 : !!motionEffect(shown!, 'anim');
    const remove = () => editor.edit(() => { if (text) removeTextMotion(text); else removeMotion(shown!, 'anim'); });
    const { el, now } = groups('animation', ORDER, () => editor.refresh());
    top.append(topRow(el, has && button('Remove', remove, { name: 'bin' }), fineButton(editor, 'anim')));
    const list = ORDER.filter(g => now === 'All' || now === g).flatMap(g => ANIMATIONS.filter(p => groupOf(p.id) === g));
    body.append(presets(editor, 'anim', () => text ?? editor.target(), text ? text.motion : effectId(shown, 'anim') || undefined, remove, list));
  },
};

export const pan: View = {
  label: 'Pan and zoom',
  render({ top, body }, editor) {
    const clip = editor.shown;
    if (!clip) { top.append(need(NO_CLIP)); return; }
    const remove = () => editor.edit(() => removeMotion(clip, 'pan'));
    top.append(topRow(topHint('A slow camera move inside the picture.'), motionEffect(clip, 'pan') && button('Remove', remove, { name: 'bin' }), fineButton(editor, 'pan')));
    body.append(presets(editor, 'pan', () => editor.target(), effectId(clip, 'pan') || undefined, remove, PANS));
  },
};

export const layout: View = {
  label: 'Layout',
  render({ top, body }, editor) {
    const clip = editor.shown;
    if (!clip) { top.append(need(NO_CLIP)); return; }
    const { width, height, tracks } = editor.project;
    const effect = layoutEffect(clip);
    const main = tracks.find(t => t.kind === 'video');
    const below = main?.clips.includes(clip) ? null : main?.clips.find(c => c.timelineStart <= clip.timelineStart + 0.01 && c.timelineStart + (c.sourceEnd - c.sourceStart) / c.speed > clip.timelineStart) ?? null;
    top.append(topRow(topHint(main?.clips.includes(clip) ? 'Drag a clip above the main track to show it over other clips.' : 'Where this clip sits over the one below.'),
      effect && button('Remove', () => editor.edit(() => removeLayout(clip)), { name: 'bin' }), effect && fineButton(editor, 'layout')));
    body.append(tileGrid('Layout', LAYOUTS.map(l => ({
      id: l.id, label: l.label, on: effect?.tag === `layout:${l.id}`,
      picture: canvas => {
        drawCover(canvas, editor.pictures.of(below));
        const ctx = shade(canvas, 0.55);
        const w = canvas.width * l.scale, h = canvas.height * l.scale;
        const x = canvas.width * (0.5 + l.x) - w / 2, y = canvas.height * (0.5 + l.y) - h / 2;
        ctx.drawImage(editor.pictures.of(clip, true), x, y, w, h);
        ctx.strokeStyle = '#fff';
        ctx.lineWidth = 3;
        ctx.strokeRect(x, y, w, h);
      },
      run: () => {
        const target = editor.target();
        if (target) editor.edit(() => { if (layoutEffect(target)?.tag === `layout:${l.id}`) removeLayout(target); else applyLayout(target, l.id, width, height); });
      },
    }))));
  },
};

// ── Position ──────────────────────────────────────────────────────────────────

const RANGES: Range[] = [
  ['x', 'Left or right', -1.5, 1.5, 0.005, show.percent],
  ['y', 'Up or down', -1.5, 1.5, 0.005, show.percent],
  ['scaleX', 'Width', 0, 4, 0.01, show.percent],
  ['scaleY', 'Height', 0, 4, 0.01, show.percent],
  ['rotation', 'Rotation', -720, 720, 1, show.degrees],
  ['opacity', 'Opacity', 0, 1, 0.01, show.percent],
];
const NEUTRAL: Record<string, number> = { scaleX: 1, scaleY: 1, opacity: 1 };
type Scale = Prop['scale'];

const effectOf = (clip: Clip, move: Move): Effect | undefined => move === 'layout' ? layoutEffect(clip) : motionEffect(clip, move);

function clipProps(clip: Clip, move: Move, { width, height }: { width: number; height: number }): Prop[] {
  const part = (size: number): Scale => ({ from: v => v / size, to: v => v * size });
  const find = () => effectOf(clip, move);
  const ensure = () => {
    if (find()) return;
    const effect = createTransformEffect();
    effect.tag = `${move}:custom`;
    // The camera moves over the picture, layouts and animations move the finished picture
    const later = move === 'pan' ? /^(anim|layout):/ : move === 'layout' ? /^anim:/ : null;
    const at = later ? clip.effects.findIndex(e => later.test(e.tag ?? '')) : -1;
    clip.effects.splice(at < 0 ? clip.effects.length : at, 0, effect);
  };
  const props = RANGES.map(r => param(r, find, { neutral: NEUTRAL[r[0]], ensure, scale: r[0] === 'x' ? part(width) : r[0] === 'y' ? part(height) : undefined }));
  if (move !== 'layout') return props;
  // A layout keeps the shape of the picture
  const [x, y, w, h, rotation, opacity] = props;
  return [{ ...w, label: 'Size', min: 0.05, max: 1.5, twin: h }, x, y, { ...rotation, min: -180, max: 180 }, opacity];
}

function textProps(text: TextClip, { width, height }: { width: number; height: number }): Prop[] {
  // Counts from the middle of the picture
  const part = (size: number): Scale => ({ from: v => v / size - 0.5, to: v => (v + 0.5) * size });
  return RANGES.map(([id, label, min, max, step, shown]) => ({
    id, label, min, max, step, show: shown, property: () => id,
    get: () => id === 'opacity' ? text.style.opacity : text[id as 'x'],
    set: v => { if (id === 'opacity') text.style.opacity = v; else text[id as 'x'] = v; },
    scale: id === 'x' ? part(width) : id === 'y' ? part(height) : undefined,
  }));
}

const MOVES = ['anim', 'pan', 'layout'] as const;
/** The clip that was here last. */
let seen = '';
let sliders: Keyed[] = [];
let curve: Curve | null = null;
let showsCurve = false;
let curveOf = 'x';
const close = () => { curve?.close(); curve = null; sliders = []; };

export const position: View = {
  label: 'Position',
  close,
  update() { curve?.update(); for (const s of sliders) s.update(); },
  render({ top, body }, editor) {
    close();
    const { text, clip } = editor;
    if (!text && !clip) return;
    let props: Prop[], target: KeyTarget;
    if (text) { props = textProps(text, editor.project); target = textKeys(editor, text); }
    else {
      // Another clip begins with the movement that it has
      if (seen !== clip!.id && !effectOf(clip!, what)) what = MOVES.find(m => effectOf(clip!, m)) ?? what;
      seen = clip!.id;
      props = clipProps(clip!, what, editor.project);
      target = clipKeys(editor, clip!, 'bezier', what !== 'layout');
    }
    const prop = props.find(p => p.id === curveOf) ?? props[0];
    const again = () => editor.refresh();
    const view = pick('View', [['', 'Values'], ['1', 'Curve']], showsCurve ? '1' : '', v => { showsCurve = !!v; again(); });
    view.classList.add('v-view');
    top.append(topRow(
      clip ? select('What to fine-tune', [['anim', 'Animation'], ['pan', 'Pan and zoom'], ['layout', 'Layout']], what, v => { what = v as Move; again(); }) : make('span'),
      showsCurve && select('Which value', props.map(p => [p.id, p.label] as const), prop.id, v => { curveOf = v; again(); }),
      view,
    ));
    const has = text ? text.keyframeTracks.length > 0 : !!effectOf(clip!, what);
    const remove = () => editor.edit(() => { if (text) removeTextMotion(text); else if (what === 'layout') removeLayout(clip!); else removeMotion(clip!, what); });
    if (showsCurve) {
      curve = new Curve(body, prop, target, {
        commit: () => editor.commit(), live: () => editor.live(),
        seek: t => editor.seek(text ? text.timelineStart + t : clipMoment(clip!, t)),
      });
      return;
    }
    sliders = props.map(p => keyed(p, target, editor, () => { showsCurve = true; curveOf = p.id; again(); }));
    const say = hint('');
    if (target.always) {
      say.innerHTML = `Moving a slider sets a keyframe ${icon('dia')} at the playhead.`;
      say.classList.add('v-say');
    } else say.textContent = 'The diamonds set keyframes at the playhead.';
    body.append(two(...sliders.map(s => s.el), wide(say),
      has && wide(row(button(what === 'layout' && !text ? 'Remove the layout' : 'Remove the movement', remove, { name: 'bin' })))));
  },
};
