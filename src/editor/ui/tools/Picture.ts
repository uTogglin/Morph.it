// ── Picture ───────────────────────────────────────────────────────────────────
// The tools that change the picture of one clip.

import type { ChromaKeyParams, Clip, ClipFraming, ConcealParams, Effect } from '../../types.ts';
import { CONCEAL_MODES, DEFAULT_FRAMING, createChromaKeyEffect, createConcealEffect } from '../../types.ts';
import { GRADES, addPictureEffect, hasPreset, removeEffects, togglePreset } from '../../Filters.ts';
import { clipEnd } from '../../Transitions.ts';
import { setSpeed, settle, splitItems } from '../../TimelineEdits.ts';
import { button, choice, hint, make, row, slider } from '../Dom.ts';
import { drawCover, tileGrid } from '../Tiles.ts';
import type { Rect } from '../Stage.ts';
import type { Editor, Tool } from '../Editor.ts';
import { NO_CLIP } from './Motion.ts';

const percent = (v: number) => `${Math.round(v * 100)} %`;

/** Shows the clip differently in the preview while a tool is open, except during playback. */
function viewClip(editor: Editor, clip: Clip, change: (clip: Clip) => Clip): void {
  editor.engine.view = c => c.id === clip.id && !editor.engine.playing ? change(c) : c;
  editor.engine.refresh();
}
function normalView(editor: Editor): void {
  editor.stage.hideRect();
  editor.stage.cancelPicking();
  if (!editor.engine.view) return;
  editor.engine.view = undefined;
  editor.engine.refresh();
}
const visibleNow = (editor: Editor, clip: Clip) => {
  const { time } = editor.engine;
  return time >= clip.timelineStart - 1e-6 && time < clipEnd(clip);
};
const withoutMoves = (clip: Clip): Clip => ({ ...clip, effects: clip.effects.filter(e => e.kind !== 'transform' && e.kind !== 'crop') });

// ── Color ─────────────────────────────────────────────────────────────────────

export const color: Tool = {
  title: 'Color Adjustments',
  tabs: ['Easy', 'Advanced'],
  render(body, editor, tab) {
    const { clip } = editor;
    if (tab === 1) {
      if (!clip) { body.append(hint(NO_CLIP)); return; }
      showInspector(body, editor, 'grading');
      return;
    }
    const base = editor.pictures.of(clip);
    body.append(tileGrid('Color Adjustments', GRADES.map(preset => ({
      id: preset.id, label: preset.label, on: !!clip && hasPreset(clip, `grade:${preset.id}`),
      picture: canvas => drawCover(canvas, editor.pictures.withEffects(clip, `grade:${preset.id}`, () => [preset.create()]) ?? base),
      run: () => {
        const target = editor.target();
        if (target) editor.edit(() => togglePreset(target, preset, 'grade', true));
        else editor.notify('Add a video clip first.');
      },
    }))));
  },
};

/** Puts one of the three original panels into a tool. */
export function showInspector(body: HTMLElement, editor: Editor, which: 'grading' | 'text' | 'audio'): void {
  void body;
  editor.inspectors[which].element.hidden = false;
}

export const properties: Tool = {
  title: 'Clip Properties',
  render(body, editor) {
    if (editor.text) { showInspector(body, editor, 'text'); return; }
    if (editor.clip) { showInspector(body, editor, 'grading'); return; }
    if (editor.soundClip) { showInspector(body, editor, 'audio'); return; }
    showInspector(body, editor, 'grading'); // Says that nothing is selected
  },
};

// ── Crop and rotate ───────────────────────────────────────────────────────────

const SHAPES: [string, string][] = [['free', 'Free'], ['16:9', '16:9'], ['9:16', '9:16'], ['4:3', '4:3'], ['1:1', '1:1']];
let shape = 'free';

/** Where the whole picture lies in the frame, as fractions. */
function pictureBounds(editor: Editor, clip: Clip): Rect {
  const { width, height } = editor.project;
  const size = editor.sizeOf(clip);
  const turned = clip.framing?.rotate === 90 || clip.framing?.rotate === 270;
  const [sw, sh] = turned ? [size.height, size.width] : [size.width, size.height];
  const scale = Math.min(width / sw, height / sh);
  const w = sw * scale / width, h = sh * scale / height;
  return { x: (1 - w) / 2, y: (1 - h) / 2, w, h };
}

const toRect = (f: ClipFraming, b: Rect): Rect => ({
  x: b.x + f.left * b.w, y: b.y + f.top * b.h, w: (1 - f.left - f.right) * b.w, h: (1 - f.top - f.bottom) * b.h,
});

function setCrop(clip: Clip, rect: Rect, b: Rect): void {
  const tidy = (v: number) => Math.max(0, Math.round(v * 1e4) / 1e4);
  clip.framing = {
    ...DEFAULT_FRAMING, ...clip.framing,
    left: tidy((rect.x - b.x) / b.w), right: tidy((b.x + b.w - rect.x - rect.w) / b.w),
    top: tidy((rect.y - b.y) / b.h), bottom: tidy((b.y + b.h - rect.y - rect.h) / b.h),
  };
}

function frameAspect(editor: Editor): number | undefined {
  if (shape === 'free') return undefined;
  const [w, h] = shape.split(':').map(Number);
  return w / h * editor.project.height / editor.project.width;
}

export function turn(clip: Clip, by: 90 | 270): void {
  const f = { ...DEFAULT_FRAMING, ...clip.framing };
  const { left, right, top, bottom } = f;
  Object.assign(f, by === 90
    ? { left: bottom, top: left, right: top, bottom: right }
    : { left: top, top: right, right: bottom, bottom: left });
  f.rotate = ((f.rotate + by) % 360) as ClipFraming['rotate'];
  // A mirrored picture stays mirrored the same way on the screen's other axis
  [f.flipX, f.flipY] = [f.flipY, f.flipX];
  clip.framing = f;
}

export const crop: Tool = {
  title: 'Crop and Rotate',
  close: normalView,
  update: editor => { if (editor.clip) placeCrop(editor, editor.clip); },
  render(body, editor) {
    const { clip } = editor;
    if (!clip) { normalView(editor); body.append(hint(NO_CLIP)); return; }
    const framing = { ...DEFAULT_FRAMING, ...clip.framing };
    const edit = (change: (f: ClipFraming) => void) => editor.edit(() => {
      const f = { ...DEFAULT_FRAMING, ...clip.framing };
      change(f);
      clip.framing = f;
    });
    body.append(
      row(
        button('Left', () => editor.edit(() => turn(clip, 270)), { name: 'undo', title: 'Rotate left' }),
        button('Right', () => editor.edit(() => turn(clip, 90)), { name: 'redo', title: 'Rotate right' }),
        button('Flip', () => edit(f => { f.flipX = !f.flipX; [f.left, f.right] = [f.right, f.left]; }), { name: 'flipX', title: 'Flip left and right' }),
        button('Flip', () => edit(f => { f.flipY = !f.flipY; [f.top, f.bottom] = [f.bottom, f.top]; }), { name: 'flipY', title: 'Flip top and bottom' }),
        button('Reset', () => { shape = 'free'; editor.edit(() => { clip.framing = undefined; }); }),
      ),
      choice('Crop shape', SHAPES, shape, value => {
        shape = value;
        const aspect = frameAspect(editor);
        if (!aspect) { editor.refreshTool(); return; }
        const b = pictureBounds(editor, clip);
        const w = Math.min(b.w, b.h * aspect), h = w / aspect;
        editor.edit(() => setCrop(clip, { x: b.x + (b.w - w) / 2, y: b.y + (b.h - h) / 2, w, h }, b));
      }),
      choice('In the frame', [['fit', 'Fit'], ['fill', 'Fill']], framing.fill ? 'fill' : 'fit', value => edit(f => { f.fill = value === 'fill'; })),
      slider({
        label: 'Straighten', min: -45, max: 45, step: 0.5, value: framing.straighten, show: v => `${v}°`, key: 'straighten',
        input: v => { clip.framing = { ...DEFAULT_FRAMING, ...clip.framing, straighten: v }; editor.live(); },
      }),
      hint('Drag the frame in the preview to crop. Play to see the result.'),
    );
    viewClip(editor, clip, c => {
      const plain = withoutMoves(c);
      return { ...plain, framing: { ...DEFAULT_FRAMING, ...c.framing, left: 0, right: 0, top: 0, bottom: 0, fill: false } };
    });
    placeCrop(editor, clip);
  },
};

function placeCrop(editor: Editor, clip: Clip): void {
  if (editor.engine.playing || !visibleNow(editor, clip)) { editor.stage.hideRect(); return; }
  const bounds = pictureBounds(editor, clip);
  editor.stage.showRect({
    rect: toRect({ ...DEFAULT_FRAMING, ...clip.framing }, bounds), bounds, aspect: frameAspect(editor), shade: true, label: 'Crop frame',
    change: rect => { setCrop(clip, rect, bounds); editor.live(); },
    done: () => editor.commit(),
  });
}

// ── Highlight and conceal ─────────────────────────────────────────────────────

const regionOf = (clip: Clip | null): Effect | undefined => clip?.effects.filter(e => e.kind === 'conceal')
  .find((e, i, all) => e.id === region || i === all.length - 1 && !all.some(o => o.id === region));
/** The region that is being edited, if a clip has several. */
let region = '';

export const conceal: Tool = {
  title: 'Highlight and Conceal',
  close: normalView,
  update: editor => { if (editor.clip) placeRegion(editor, editor.clip); },
  render(body, editor) {
    const { clip } = editor;
    const effect = regionOf(clip);
    const regions = clip?.effects.filter(e => e.kind === 'conceal') ?? [];
    const base = editor.pictures.of(clip);
    const params = effect?.params as ConcealParams | undefined;
    if (clip && regions.length > 1) {
      body.append(choice('Region', regions.map((e, i): [string, string] => [e.id, String(i + 1)]), effect!.id, id => { region = id; editor.refreshTool(); }));
    }
    body.append(tileGrid('Highlight and Conceal', CONCEAL_MODES.map((label, mode) => ({
      id: label.toLowerCase(), label, on: params?.mode === mode,
      picture: canvas => drawCover(canvas, editor.pictures.withEffects(clip, `conceal:${mode}`, () => {
        const example = createConcealEffect(mode);
        Object.assign(example.params, { w: 0.42, h: 0.6, round: 1, amount: 0.8 });
        return [example];
      }) ?? base),
      run: () => {
        const target = editor.target();
        if (!target) { editor.notify('Add a video clip first.'); return; }
        const existing = regionOf(target);
        editor.edit(() => {
          if (existing) { (existing.params as ConcealParams).mode = mode; return; }
          const added = createConcealEffect(mode);
          region = added.id;
          addPictureEffect(target, added);
        });
      },
    }))));
    if (!clip || !effect || !params) { normalView(editor); return; }
    const change = <K extends keyof ConcealParams>(key: K) => (v: number) => { params[key] = v; editor.live(); };
    body.append(
      choice('Shape', [[0, 'Rectangle'], [1, 'Ellipse']], params.round, v => editor.edit(() => { params.round = v; })),
      slider({ label: 'Strength', min: 0.1, max: 1, step: 0.01, value: params.amount, show: percent, key: 'conceal-amount', input: change('amount') }),
      row(
        button('Add region', () => editor.edit(() => {
          const added = createConcealEffect(params.mode);
          region = added.id;
          addPictureEffect(clip, added);
        }), { name: 'plus' }),
        button('Remove', () => editor.edit(() => removeEffects(clip, e => e === effect)), { name: 'trash' }),
      ),
      hint(`Drag the frame in the preview. To follow something, set keyframes for "${CONCEAL_MODES[params.mode]}" under Clip Properties.`),
    );
    viewClip(editor, clip, withoutMoves);
    placeRegion(editor, clip);
  },
};

function placeRegion(editor: Editor, clip: Clip): void {
  const effect = regionOf(clip);
  if (!effect || editor.engine.playing || !visibleNow(editor, clip)) { editor.stage.hideRect(); return; }
  const p = effect.params as ConcealParams;
  editor.stage.showRect({
    rect: { x: p.x - p.w / 2, y: p.y - p.h / 2, w: p.w, h: p.h }, round: p.round > 0.5, label: 'Region',
    change: r => { Object.assign(p, { x: r.x + r.w / 2, y: r.y + r.h / 2, w: r.w, h: r.h }); editor.live(); },
    done: () => editor.commit(),
  });
}

// ── Chroma key ────────────────────────────────────────────────────────────────

const toHex = (p: ChromaKeyParams) => '#' + [p.r, p.g, p.b].map(v => Math.round(v * 255).toString(16).padStart(2, '0')).join('');

export const chroma: Tool = {
  title: 'Chroma Key',
  close: normalView,
  render(body, editor) {
    const { clip } = editor;
    if (!clip) { normalView(editor); body.append(hint(NO_CLIP)); return; }
    const effect = clip.effects.find(e => e.kind === 'chromaKey');
    const setColor = ([r, g, b]: number[]) => editor.edit(() => {
      let key = clip.effects.find(e => e.kind === 'chromaKey');
      if (!key) clip.effects.unshift(key = createChromaKeyEffect()); // Before anything that changes colors
      Object.assign(key.params, { r, g, b });
    });
    const pick = button('Pick color in the preview', () => {
      if (editor.stage.picking) { editor.stage.cancelPicking(); return; }
      if (editor.engine.playing) editor.engine.pause();
      if (!visibleNow(editor, clip)) editor.seek(clip.timelineStart);
      viewClip(editor, clip, c => ({ ...c, effects: [] })); // The colors as they are in the file
      pick.setAttribute('aria-pressed', 'true');
      editor.stage.pickColor(setColor, () => { pick.setAttribute('aria-pressed', 'false'); normalView(editor); });
    }, { name: 'picker', primary: !effect });
    pick.dataset.key = 'pick';
    body.append(hint('Makes one color transparent, so that the track below shows.'), row(pick, button('Green', () => setColor([0.1, 0.8, 0.2])), button('Blue', () => setColor([0.1, 0.2, 0.9]))));
    if (!effect) return;
    const p = effect.params as ChromaKeyParams;
    const input = make('input', 've-color');
    input.type = 'color';
    input.value = toHex(p);
    input.addEventListener('input', () => {
      [p.r, p.g, p.b] = [1, 3, 5].map(i => parseInt(input.value.slice(i, i + 2), 16) / 255);
      editor.live();
    });
    const change = <K extends keyof ChromaKeyParams>(key: K) => (v: number) => { p[key] = v; editor.live(); };
    body.append(
      make('label', 've-slider', make('span', 've-slider-label', 'Color'), input),
      slider({ label: 'Similarity', min: 0, max: 0.8, step: 0.005, value: p.similarity, show: percent, key: 'chroma-similarity', input: change('similarity') }),
      slider({ label: 'Smoothness', min: 0, max: 0.5, step: 0.005, value: p.smoothness, show: percent, key: 'chroma-smoothness', input: change('smoothness') }),
      slider({ label: 'Remove tint', min: 0, max: 0.6, step: 0.005, value: p.spill, show: percent, key: 'chroma-spill', input: change('spill') }),
      row(button('Remove', () => editor.edit(() => removeEffects(clip, e => e === effect)), { name: 'trash' })),
    );
  },
};

// ── Speed ─────────────────────────────────────────────────────────────────────

const SPEEDS = [0.25, 0.5, 0.75, 1, 1.5, 2, 4];

export const speed: Tool = {
  title: 'Slow Motion',
  render(body, editor) {
    const clip = editor.clip ?? editor.soundClip;
    if (!clip) { body.append(hint('Select a clip on the timeline first.')); return; }
    const set = (v: number) => { setSpeed(editor.project, clip, v); settle(editor.project); };
    const length = (v: number) => `${((clip.sourceEnd - clip.sourceStart) / v).toFixed(1)} s`;
    body.append(
      choice('Speed', SPEEDS.map((v): [number, string] => [v, `${v}×`]), clip.speed, v => editor.edit(() => set(v))),
      slider({
        label: 'Custom', min: 0.1, max: 4, step: 0.05, value: clip.speed, show: v => `${v.toFixed(2)}×, ${length(v)}`, key: 'speed',
        input: v => { set(v); editor.live(); }, done: () => editor.refreshTool(),
      }),
      hint('Below 1× is slow motion. The sound changes its speed too.'),
    );
  },
};

// ── Scene detection ───────────────────────────────────────────────────────────

let sensitivity = 0.5;
let search: AbortController | null = null;
let found: { clip: string; at: string; times: number[] } | null = null;

const placeOf = (clip: Clip) => JSON.stringify([clip.timelineStart, clip.sourceStart, clip.sourceEnd, clip.speed]);

export const scenes: Tool = {
  title: 'Scene Detection',
  close: () => { search?.abort(); search = null; },
  render(body, editor) {
    const { clip } = editor;
    if (!clip) { body.append(hint(NO_CLIP)); return; }
    if (search) return;
    const progress = make('progress', 've-progress');
    progress.max = 1;
    progress.hidden = true;
    const find = button('Find scenes', () => {
      if (search) { search.abort(); return; }
      const own = search = new AbortController();
      find.textContent = 'Cancel';
      progress.hidden = false;
      progress.value = 0;
      import('../../SceneDetection.ts')
        .then(m => m.findScenes(clip, sensitivity, p => { progress.value = p; }, own.signal))
        .then(times => { found = { clip: clip.id, at: placeOf(clip), times }; })
        .catch(e => { if (!own.signal.aborted) { console.warn('[editor] scene detection failed:', e); editor.notify('Could not read this video.'); } })
        .finally(() => { if (search === own || own.signal.aborted) { search = null; if (body.isConnected) editor.refreshTool(); } });
    }, { primary: true });
    body.append(
      hint('Finds the cuts inside a video, for example in a recording of several scenes.'),
      slider({ label: 'Sensitivity', min: 0, max: 1, step: 0.05, value: sensitivity, show: percent, key: 'sensitivity', input: v => { sensitivity = v; } }),
      row(find), progress,
    );
    if (found?.clip !== clip.id || found.at !== placeOf(clip)) return;
    const { times } = found;
    if (times.length === 0) { body.append(hint('No cuts found. Try a higher sensitivity.')); return; }
    body.append(
      make('p', 've-hint', `${times.length} ${times.length === 1 ? 'cut' : 'cuts'} found.`),
      row(
        button('Split the clip', () => editor.edit(() => {
          let ids = [clip.id];
          for (const t of times) ids = splitItems(editor.project, ids, t);
        }), { name: 'cut' }),
        button('Add markers', () => editor.edit(() => {
          const { project } = editor;
          const free = times.filter(t => !project.markers?.some(m => Math.abs(m.t - t) < 0.02));
          project.markers = [...project.markers ?? [], ...free.map(t => ({ id: crypto.randomUUID(), t }))].sort((a, b) => a.t - b.t);
        }), { name: 'marker' }),
      ),
    );
  },
};
