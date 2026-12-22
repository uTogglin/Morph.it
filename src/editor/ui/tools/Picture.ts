// ── Picture ───────────────────────────────────────────────────────────────────
// The tabs that change the picture of one clip.

import type { ChromaKeyParams, Clip, ClipFraming, ConcealParams, Effect, LutParams } from '../../types.ts';
import { CONCEAL_MODES, DEFAULT_FRAMING, createChromaKeyEffect, createColorCorrectEffect, createConcealEffect, createLutEffect } from '../../types.ts';
import { GRADES, addPictureEffect, hasPreset, removeEffects, togglePreset } from '../../Filters.ts';
import { clipEnd } from '../../Transitions.ts';
import { splitItems } from '../../TimelineEdits.ts';
import { loadCubeLutFile } from '../../LutParser.ts';
import { progressBar } from '../../../ui/kit.ts';
import { NO_CLIP, button, colours, hint, labelled, low, make, need, pick, row, section, show, slider, two, wide } from '../Dom.ts';
import { clipKeys, keyed, param, type Keyed, type Prop, type Range } from '../Keyed.ts';
import { drawCover, tileGrid } from '../Tiles.ts';
import type { Rect } from '../Stage.ts';
import type { Editor, View } from '../Editor.ts';

/** Shows the clip differently in the preview while a tab is open, except during playback. */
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

// ── Looks ─────────────────────────────────────────────────────────────────────

export const looks: View = {
  label: 'Looks',
  render({ top, body }, editor) {
    const clip = editor.shown;
    if (!clip) { top.append(need(NO_CLIP)); return; }
    body.append(tileGrid('Looks', GRADES.map(preset => ({
      id: preset.id, label: preset.label, on: hasPreset(clip, `grade:${preset.id}`),
      picture: canvas => drawCover(canvas, editor.pictures.withEffects(clip, `grade:${preset.id}`, () => [preset.create()]) ?? editor.pictures.of(clip)),
      run: () => { const target = editor.target(); if (target) editor.edit(() => togglePreset(target, preset, 'grade', true)); },
    }))));
  },
};

// ── Adjust ────────────────────────────────────────────────────────────────────

export const COLOUR: Range[] = [
  ['brightness', 'Brightness', -1, 1, 0.01, show.signed],
  ['contrast', 'Contrast', -1, 1, 0.01, show.signed],
  ['saturation', 'Colour strength', -1, 1, 0.01, show.signed],
  ['hue', 'Shift colours', -180, 180, 1, show.degrees],
  ['temperature', 'Cool to warm', -1, 1, 0.01, show.signed],
  ['tint', 'Green to pink', -1, 1, 0.01, show.signed],
];
const BANDS = [['lift', 'Shadows'], ['gamma', 'Midtones'], ['gain', 'Highlights']] as const;
type Band = typeof BANDS[number][0];
let band: Band = 'lift';

/** Midtones and highlights are factors around 1, but read like all the others: 0 changes nothing. */
const SCALES: Record<Band, Prop['scale']> = {
  lift: undefined,
  gamma: { from: v => v < 1 ? (v - 1) / 0.9 : (v - 1) / 3, to: v => v < 0 ? 1 + v * 0.9 : 1 + v * 3 },
  gain: { from: v => v < 1 ? v - 1 : (v - 1) / 3, to: v => v < 0 ? 1 + v : 1 + v * 3 },
};

/** The sliders of a colour correction, also for the list of effects. */
export function colourSliders(editor: Editor, clip: Clip, find: () => Effect | undefined, ensure?: () => void): { sliders: Keyed[]; elements: HTMLElement[] } {
  const target = clipKeys(editor, clip), make_ = (p: Prop) => keyed(p, target, editor);
  const basic = COLOUR.map(r => make_(param(r, find, { ensure })));
  const parts = [['R', 'Red'], ['G', 'Green'], ['B', 'Blue']].map(([c, name]) =>
    make_(param([band + c, name, -1, 1, 0.01, show.signed], find, { ensure, neutral: band === 'lift' ? 0 : 1, scale: SCALES[band] })));
  return {
    sliders: [...basic, ...parts],
    elements: [
      ...basic.map(s => s.el), wide(section('Tint one part of the light')),
      wide(pick('Part of the light', BANDS, band, v => { band = v; editor.refresh(); })), ...parts.map(s => s.el),
    ],
  };
}

/** Lets the user choose a .cube file for an effect; `effect` may only be made then. */
export function chooseLut(editor: Editor, effect: () => Effect): void {
  const input = make('input');
  input.type = 'file';
  input.accept = '.cube';
  input.addEventListener('change', async () => {
    const file = input.files?.[0];
    if (!file) return;
    try {
      const { lutData, size } = await loadCubeLutFile(file);
      editor.edit(() => { Object.assign(effect().params, { lutData, size, name: file.name }); });
    } catch (e) {
      console.warn('[editor] could not read a colour file:', e);
      editor.notify(`“${file.name}” is not a colour file that can be read here.`);
    }
  });
  input.click();
}
export const LUT_STRENGTH: Range = ['opacity', 'Strength', 0, 1, 0.01, show.percent];

let adjusting: Keyed[] = [];
export const adjust: View = {
  label: 'Adjust',
  close: () => { adjusting = []; },
  update() { for (const s of adjusting) s.update(); },
  render({ top, body }, editor) {
    adjusting = [];
    const clip = editor.shown;
    if (!clip) { top.append(need(NO_CLIP)); return; }
    const find = () => clip.effects.find(e => e.kind === 'colorCorrect' && !e.tag);
    const { sliders, elements } = colourSliders(editor, clip, find, () => { if (!find()) addPictureEffect(clip, createColorCorrectEffect()); });
    adjusting = sliders;

    const lut = () => clip.effects.find(e => e.kind === 'lut' && !e.tag);
    const loaded = lut(), params = loaded?.params as LutParams | undefined;
    const choose = button(params?.size ? params.name ?? 'Another file' : 'Choose file', () => chooseLut(editor, () => {
      let effect = lut();
      if (!effect) addPictureEffect(clip, effect = createLutEffect());
      return effect;
    }), { name: 'folder', key: 'lut' });
    const strength = params?.size ? keyed(param(LUT_STRENGTH, lut, { neutral: 1 }), clipKeys(editor, clip), editor) : null;
    if (strength) adjusting.push(strength);
    body.append(two(...elements), section('Colour file'), two(
      make('div', '', hint('A .cube file with a look from another app.', 'gap'), row(choose, loaded && button('Remove', () => editor.edit(() => removeEffects(clip, e => e === loaded)), { name: 'bin', key: 'lut-off' }))),
      strength?.el,
    ));
  },
};

// ── Crop ──────────────────────────────────────────────────────────────────────

const SHAPES = [['free', 'Free'], ['16:9', '16:9'], ['9:16', '9:16'], ['4:3', '4:3'], ['1:1', '1:1']] as const;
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

export const crop: View = {
  label: 'Crop',
  close: normalView,
  update: editor => { if (editor.clip) placeCrop(editor, editor.clip); },
  render({ body }, editor) {
    const { clip } = editor;
    if (!clip) { normalView(editor); return; }
    const framing = { ...DEFAULT_FRAMING, ...clip.framing };
    const edit = (change: (f: ClipFraming) => void) => editor.edit(() => {
      const f = { ...DEFAULT_FRAMING, ...clip.framing };
      change(f);
      clip.framing = f;
    });
    const className = 'st-b v-sq';
    body.append(two(
      wide(labelled('Shape', pick('Crop shape', SHAPES, shape, value => {
        shape = value;
        const aspect = frameAspect(editor);
        if (!aspect) { editor.refresh(); return; }
        const b = pictureBounds(editor, clip);
        const w = Math.min(b.w, b.h * aspect), h = w / aspect;
        editor.edit(() => setCrop(clip, { x: b.x + (b.w - w) / 2, y: b.y + (b.h - h) / 2, w, h }, b));
      }))),
      labelled('Turn and flip', row(
        button('', () => editor.edit(() => turn(clip, 270)), { name: 'undo', title: 'Turn left', className }),
        button('', () => editor.edit(() => turn(clip, 90)), { name: 'redo', title: 'Turn right', className }),
        button('', () => edit(f => { f.flipX = !f.flipX; [f.left, f.right] = [f.right, f.left]; }), { name: 'flipx', title: 'Flip left and right', className, pressed: framing.flipX }),
        button('', () => edit(f => { f.flipY = !f.flipY; [f.top, f.bottom] = [f.bottom, f.top]; }), { name: 'flipy', title: 'Flip top and bottom', className, pressed: framing.flipY }),
      )),
      labelled('In the frame', pick('In the frame', [['fit', 'Fit'], ['fill', 'Fill']], framing.fill ? 'fill' : 'fit', value => edit(f => { f.fill = value === 'fill'; }))),
      slider({
        label: 'Straighten', min: -45, max: 45, step: 0.5, value: framing.straighten, show: show.degrees,
        input: v => { clip.framing = { ...DEFAULT_FRAMING, ...clip.framing, straighten: v }; editor.live(); },
      }),
      low(button('Reset', () => { shape = 'free'; editor.edit(() => { clip.framing = undefined; }); }, { name: 'undo', disabled: !clip.framing })),
      wide(hint('Drag the frame in the picture to crop. Play to see the result.')),
    ));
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
    done: () => { editor.commit(); editor.refresh(); },
  });
}

// ── Hide or highlight ─────────────────────────────────────────────────────────

export const REGION_NAMES = ['Blur', 'Pixels', 'Spotlight'];
/** The region that is being edited, if a clip has several. */
let region = '';
const regionsOf = (clip: Clip | null) => clip?.effects.filter(e => e.kind === 'conceal') ?? [];
const regionOf = (clip: Clip | null): Effect | undefined => regionsOf(clip).find(e => e.id === region) ?? regionsOf(clip).at(-1);

export const conceal: View = {
  label: 'Hide or highlight',
  close: normalView,
  update: editor => { if (editor.shown) placeRegion(editor, editor.shown); },
  render({ top, body }, editor) {
    const clip = editor.shown;
    if (!clip) { normalView(editor); top.append(need(NO_CLIP)); return; }
    const effect = regionOf(clip), regions = regionsOf(clip);
    const params = effect?.params as ConcealParams | undefined;
    body.append(tileGrid('Hide or highlight', CONCEAL_MODES.map((id, mode) => ({
      id: id.toLowerCase(), label: REGION_NAMES[mode], on: params?.mode === mode,
      picture: canvas => drawCover(canvas, editor.pictures.withEffects(clip, `conceal:${mode}`, () => {
        const example = createConcealEffect(mode);
        Object.assign(example.params, { w: 0.42, h: 0.6, round: 1, amount: 0.8 });
        return [example];
      }) ?? editor.pictures.of(clip)),
      run: () => {
        const target = editor.target();
        if (!target) return;
        const existing = regionOf(target);
        editor.edit(() => {
          if (existing) { (existing.params as ConcealParams).mode = mode; return; }
          const added = createConcealEffect(mode);
          region = added.id;
          addPictureEffect(target, added);
        });
      },
    }))));
    if (!effect || !params) {
      normalView(editor);
      body.append(hint('Covers a face or a number plate, or draws the eye to one place.', 'after'));
      return;
    }
    const controls = two(
      regions.length > 1 && wide(labelled('Which one', pick('Which one', regions.map((e, i) => [e.id, String(i + 1)] as const), effect.id, id => { region = id; editor.refresh(); }))),
      labelled('Shape', pick('Shape', [[0, 'Rectangle'], [1, 'Ellipse']], params.round > 0.5 ? 1 : 0, v => editor.edit(() => { params.round = v; }))),
      slider({ label: 'Strength', min: 0.1, max: 1, step: 0.01, value: params.amount, show: show.percent, key: 'conceal-amount', input: v => { params.amount = v; editor.live(); } }),
      wide(row(
        button('Add another', () => editor.edit(() => {
          const added = createConcealEffect(params.mode);
          region = added.id;
          addPictureEffect(clip, added);
        }), { name: 'plus' }),
        button('Remove', () => editor.edit(() => removeEffects(clip, e => e === effect)), { name: 'bin' }),
      )),
      wide(hint('Drag the frame in the picture. To follow something that moves, set keyframes under Effects in the clip’s options.')),
    );
    controls.classList.add('after');
    body.append(controls);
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

// ── Remove a colour ───────────────────────────────────────────────────────────

export const toHex = (p: ChromaKeyParams) => '#' + [p.r, p.g, p.b].map(v => Math.round(v * 255).toString(16).padStart(2, '0')).join('');
export const fromHex = (hex: string) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255);
const keyOf = (clip: Clip) => clip.effects.find(e => e.kind === 'chromaKey');

let keying: Keyed[] = [];
export const chroma: View = {
  label: 'Remove a colour',
  close: editor => { keying = []; normalView(editor); },
  update() { for (const s of keying) s.update(); },
  render({ top, body }, editor) {
    keying = [];
    const clip = editor.shown;
    if (!clip) { normalView(editor); top.append(need(NO_CLIP)); return; }
    const effect = keyOf(clip);
    const setColour = ([r, g, b]: number[]) => editor.edit(() => {
      let key = keyOf(clip);
      if (!key) clip.effects.unshift(key = createChromaKeyEffect()); // Before anything that changes colours
      Object.assign(key.params, { r, g, b });
    });
    const picking = button('Pick in the picture', b => {
      if (editor.stage.picking) { editor.stage.cancelPicking(); return; }
      if (editor.engine.playing) editor.engine.pause();
      if (!visibleNow(editor, clip)) editor.seek(clip.timelineStart);
      viewClip(editor, clip, c => ({ ...c, effects: [] })); // The colours as they are in the file
      b.setAttribute('aria-pressed', 'true');
      b.lastChild!.textContent = 'Click the colour in the picture';
      editor.stage.pickColor(setColour, () => {
        b.setAttribute('aria-pressed', 'false');
        b.lastChild!.textContent = 'Pick in the picture';
        normalView(editor);
      });
    }, { name: 'drop', key: 'pick', pressed: false });
    body.append(
      hint('Makes one colour see-through, so the track below shows. Made for green screens.', 'gap'),
      row(picking, button('Green', () => setColour([0.1, 0.8, 0.2])), button('Blue', () => setColour([0.1, 0.2, 0.9])),
        effect && button('Remove', () => editor.edit(() => removeEffects(clip, e => e === effect)), { name: 'bin' })),
    );
    if (!effect) return;
    const p = effect.params as ChromaKeyParams, target = clipKeys(editor, clip);
    keying = ([
      ['similarity', 'How much around it', 0, 0.8, 0.005, show.percent],
      ['smoothness', 'Soft edge', 0, 0.5, 0.005, show.percent],
      ['spill', 'Clean the edges', 0, 0.6, 0.005, show.percent],
    ] as Range[]).map(r => keyed(param(r, () => keyOf(clip)), target, editor));
    const swatch = colours('Colour', toHex(p), [], (hex, done) => {
      [p.r, p.g, p.b] = fromHex(hex);
      if (done) editor.commit();
      editor.live();
    });
    swatch.append(hint('Click it to change it'));
    const controls = two(labelled('Colour', swatch), ...keying.map(s => s.el));
    controls.classList.add('after');
    body.append(controls);
  },
};

// ── Scenes ────────────────────────────────────────────────────────────────────

let sensitivity = 0.5;
let search: AbortController | null = null;
let found: { clip: string; at: string; times: number[] } | null = null;

const placeOf = (clip: Clip) => JSON.stringify([clip.timelineStart, clip.sourceStart, clip.sourceEnd, clip.speed]);

export const scenes: View = {
  label: 'Scenes',
  close: () => { search?.abort(); search = null; },
  render({ body }, editor) {
    const { clip } = editor;
    if (!clip) return;
    search?.abort();
    search = null;
    const progress = progressBar('Looking for cuts');
    progress.el.hidden = true;
    progress.el.classList.add('w');
    const find = button('Find scenes', () => {
      if (search) { search.abort(); search = null; editor.refresh(); return; }
      const own = search = new AbortController();
      find.lastChild!.textContent = 'Cancel';
      result?.remove();
      progress.el.hidden = false;
      progress.set(0);
      import('../../SceneDetection.ts')
        .then(m => m.findScenes(clip, sensitivity, p => progress.set(p), own.signal))
        .then(times => { found = { clip: clip.id, at: placeOf(clip), times }; })
        .catch(e => { if (!own.signal.aborted) { console.warn('[editor] scene detection failed:', e); editor.notify('This video could not be read.'); } })
        .finally(() => { if (search === own) { search = null; editor.refresh(); } });
    }, { name: 'search', key: 'find' });
    const times = found?.clip === clip.id && found.at === placeOf(clip) ? found.times : null;
    const number = times && `${times.length} ${times.length === 1 ? 'cut' : 'cuts'} found`;
    const result = times && wide(times.length === 0 ? make('p', 'note', 'No cuts found. Try a higher sensitivity.') : make('div', '',
      make('p', 'note', make('span', '', make('b', '', number!))), row(
        button('Split the clip', () => {
          editor.edit(() => {
            let ids = [clip.id];
            for (const t of times) ids = splitItems(editor.project, ids, t);
          });
          editor.notify(`Split into ${times.length + 1} clips.`);
        }, { name: 'split' }),
        button('Add markers', () => {
          const { project } = editor;
          const free = times.filter(t => !project.markers?.some(m => Math.abs(m.t - t) < 0.02));
          editor.edit(() => { project.markers = [...project.markers ?? [], ...free.map(t => ({ id: crypto.randomUUID(), t }))].sort((a, b) => a.t - b.t); });
          editor.notify(`${free.length} ${free.length === 1 ? 'marker' : 'markers'} added.`);
        }, { name: 'flag' }),
      )));
    body.append(hint('Finds the cuts inside a video, for example in a recording of several scenes.', 'gap'), two(
      slider({ label: 'Sensitivity', min: 0, max: 1, step: 0.05, value: sensitivity, show: show.percent, input: v => { sensitivity = v; } }),
      low(find), progress.el, result,
    ));
  },
};
