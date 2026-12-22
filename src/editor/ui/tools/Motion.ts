// ── Motion ────────────────────────────────────────────────────────────────────
// The tools "Animation", "Pan and Zoom" and "Picture in Picture".

import type { Clip, Effect, TransformParams } from '../../types.ts';
import { createTransformEffect } from '../../types.ts';
import type { TextClip } from '../../TextClip.ts';
import { keyframeTime } from '../../Compositor.ts';
import {
  ANIMATIONS, PANS, applyMotion, applyTextMotion, motionEffect, removeMotion, removeTextMotion, type MotionTool,
} from '../../MotionPresets.ts';
import { LAYOUTS, applyLayout, layoutEffect, removeLayout } from '../../Layouts.ts';
import { button, hint, row, slider } from '../Dom.ts';
import { KeyframeEditor, keyframeLength, type AnimatedProperty } from '../KeyframeEditor.ts';
import { drawCover, tileGrid } from '../Tiles.ts';
import type { Editor, Tool } from '../Editor.ts';

export const NO_CLIP = 'Select a video clip on the timeline first.';

function transformProperties(effect: Effect, { width, height }: { width: number; height: number }): AnimatedProperty[] {
  const p = effect.params as TransformParams;
  p.opacity ??= 1;
  const field = (name: keyof TransformParams, label: string, min: number, max: number, step: number): AnimatedProperty => ({
    property: `${effect.id}.${name}`, label, min, max, step, get: () => p[name] ?? 1, set: v => { p[name] = v; },
  });
  return [
    field('x', 'Left / right', -1.5 * width, 1.5 * width, 1),
    field('y', 'Up / down', -1.5 * height, 1.5 * height, 1),
    field('scaleX', 'Width', 0, 4, 0.01),
    field('scaleY', 'Height', 0, 4, 0.01),
    field('rotation', 'Rotation', -720, 720, 1),
    field('opacity', 'Opacity', 0, 1, 0.01),
  ];
}

function textProperties(clip: TextClip, { width, height }: { width: number; height: number }): AnimatedProperty[] {
  const own = (name: 'x' | 'y' | 'scaleX' | 'scaleY' | 'rotation', label: string, min: number, max: number, step: number): AnimatedProperty => ({
    property: name, label, min, max, step, get: () => clip[name], set: v => { clip[name] = v; },
  });
  return [
    own('x', 'Left / right', -width, 2 * width, 1),
    own('y', 'Up / down', -height, 2 * height, 1),
    own('scaleX', 'Width', 0, 4, 0.01),
    own('scaleY', 'Height', 0, 4, 0.01),
    own('rotation', 'Rotation', -720, 720, 1),
    { property: 'opacity', label: 'Opacity', min: 0, max: 1, step: 0.01, get: () => clip.style.opacity, set: v => { clip.style.opacity = v; } },
  ];
}

function motionTool(tool: MotionTool, title: string): Tool {
  let keyframes: KeyframeEditor | null = null;
  const shown: { property?: string } = {};
  const close = () => { keyframes?.close(); keyframes = null; };
  return {
    title,
    tabs: ['Easy', 'Advanced'],
    close,
    update: () => keyframes?.update(),
    render(body, editor, tab) {
      close();
      const text = tool === 'anim' ? editor.text : null;
      const clip = editor.clip;
      const current = text ? text.motion : clip && motionEffect(clip, tool)?.tag?.split(':')[1];
      const remove = () => editor.edit(() => { if (text) removeTextMotion(text); else if (clip) removeMotion(clip, tool); });
      const has = text ? text.keyframeTracks.length > 0 : !!current;

      if (tab === 0) {
        const presets = tool === 'anim' ? ANIMATIONS : PANS;
        const base = editor.pictures.of(clip);
        body.append(tileGrid(title, presets.map(p => ({
          id: p.id, label: p.label, svg: p.icon, on: current === p.id,
          picture: canvas => {
            drawCover(canvas, base);
            const ctx = canvas.getContext('2d')!;
            ctx.fillStyle = 'rgba(40, 44, 72, 0.4)'; // So that the white drawing stands out
            ctx.fillRect(0, 0, canvas.width, canvas.height);
          },
          run: () => {
            const { width, height } = editor.project;
            const target = text ?? editor.target();
            if (!target) { editor.notify(tool === 'anim' ? 'Add a clip or a title first.' : 'Add a video clip first.'); return; }
            if (current === p.id) { remove(); return; }
            editor.edit(() => {
              if (text) applyTextMotion(text, p.id, width, height);
              else applyMotion(target as Clip, tool, p.id, width, height);
            });
            // Ready to be played
            const { timelineStart } = target;
            if (!editor.engine.playing) editor.seek(timelineStart);
          },
        }))));
        if (has) body.prepend(row(button('Remove', remove, { name: 'trash' })));
        return;
      }

      const host = {
        commit: () => editor.commit(),
        live: () => editor.live(),
        seek: (t: number) => editor.seek(text ? text.timelineStart + t : clip ? clip.timelineStart + t / Math.abs(clip.speed) : t),
      };
      if (text) {
        keyframes = new KeyframeEditor(body, {
          keyframeTracks: text.keyframeTracks, properties: textProperties(text, editor.project), length: text.duration,
          time: () => editor.engine.time - text.timelineStart,
        }, host, shown);
      } else if (clip) {
        const effect = motionEffect(clip, tool);
        if (!effect) {
          body.append(hint('No keyframes yet. Choose a preset under "Easy", or start from nothing.'), row(button('Start', () => editor.edit(() => {
            const own = createTransformEffect();
            own.tag = `${tool}:custom`;
            const at = tool === 'pan' ? clip.effects.findIndex(e => /^(anim|layout):/.test(e.tag ?? '')) : -1;
            clip.effects.splice(at < 0 ? clip.effects.length : at, 0, own);
          }), { primary: true })));
          return;
        }
        keyframes = new KeyframeEditor(body, {
          keyframeTracks: clip.keyframeTracks, properties: transformProperties(effect, editor.project), length: keyframeLength(clip),
          time: () => keyframeTime(clip, editor.engine.time),
        }, host, shown);
      } else { body.append(hint(NO_CLIP)); return; }
      if (has) body.append(row(button('Remove', remove, { name: 'trash' })));
    },
  };
}

export const animation = motionTool('anim', 'Animation');
export const pan = motionTool('pan', 'Pan and Zoom');

export const pip: Tool = {
  title: 'Picture in Picture',
  tabs: ['Easy', 'Advanced'],
  render(body, editor, tab) {
    const { clip } = editor;
    const { width, height } = editor.project;
    const effect = clip && layoutEffect(clip);
    if (tab === 0) {
      const base = editor.pictures.of(null), small = editor.pictures.of(clip, 'dusk');
      const onMain = clip && editor.project.tracks.find(t => t.kind === 'video')?.clips.includes(clip);
      if (effect) body.append(row(button('Remove', () => editor.edit(() => removeLayout(clip!)), { name: 'trash' })));
      else body.append(hint(onMain ? 'Drag a clip above the main track to show it over other clips.' : 'Choose where the clip is shown.'));
      body.append(tileGrid('Picture in Picture', LAYOUTS.map(l => ({
        id: l.id, label: l.label, on: effect?.tag === `layout:${l.id}`,
        picture: canvas => {
          drawCover(canvas, base);
          const ctx = canvas.getContext('2d')!;
          ctx.fillStyle = 'rgba(14, 15, 17, 0.55)';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          const w = canvas.width * l.scale, h = canvas.height * l.scale;
          const x = canvas.width * (0.5 + l.x) - w / 2, y = canvas.height * (0.5 + l.y) - h / 2;
          ctx.drawImage(small, x, y, w, h);
          ctx.strokeStyle = '#fff';
          ctx.lineWidth = 2;
          ctx.strokeRect(x, y, w, h);
        },
        run: () => {
          const target = editor.target();
          if (!target) { editor.notify('Add a video clip first.'); return; }
          editor.edit(() => { if (layoutEffect(target)?.tag === `layout:${l.id}`) removeLayout(target); else applyLayout(target, l.id, width, height); });
        },
      }))));
      return;
    }
    if (!clip) { body.append(hint(NO_CLIP)); return; }
    if (!effect) { body.append(hint('Choose a place under "Easy" first.')); return; }
    const p = effect.params as TransformParams;
    const percent = (v: number) => `${Math.round(v * 100)} %`;
    const change = (f: (v: number) => void) => (v: number) => { f(v); editor.live(); };
    body.append(
      slider({ label: 'Size', min: 0.05, max: 1.5, step: 0.01, value: p.scaleX, show: percent, key: 'pip-size', input: change(v => { p.scaleX = p.scaleY = v; }) }),
      slider({ label: 'Left / right', min: -0.75, max: 0.75, step: 0.005, value: p.x / width, show: percent, key: 'pip-x', input: change(v => { p.x = v * width; }) }),
      slider({ label: 'Up / down', min: -0.75, max: 0.75, step: 0.005, value: p.y / height, show: percent, key: 'pip-y', input: change(v => { p.y = v * height; }) }),
      slider({ label: 'Rotation', min: -180, max: 180, step: 1, value: p.rotation, show: v => `${v}°`, key: 'pip-rotation', input: change(v => { p.rotation = v; }) }),
      slider({ label: 'Opacity', min: 0, max: 1, step: 0.01, value: p.opacity ?? 1, show: percent, key: 'pip-opacity', input: change(v => { p.opacity = v; }) }),
    );
  },
};
