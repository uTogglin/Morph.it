// ── Stack ─────────────────────────────────────────────────────────────────────
// All effects of a clip in their order, each with its values and keyframes.

import type { ChromaKeyParams, Clip, Effect, EffectKind, LutParams } from '../../types.ts';
import {
  createBlurEffect, createChromaKeyEffect, createColorCorrectEffect, createConcealEffect, createCropEffect, createLookEffect,
  createLutEffect, createSharpenEffect, createTransformEffect, createVignetteEffect,
} from '../../types.ts';
import { FILTERS, GRADES, addPictureEffect, removeEffects } from '../../Filters.ts';
import { motionPreset } from '../../MotionPresets.ts';
import { LAYOUTS } from '../../Layouts.ts';
import { icon } from '../../../pages/video/icons.ts';
import { button, colours, labelled, make, row, select, show, topHint, topRow, two } from '../Dom.ts';
import { clipKeys, clipMoment, keyed, param, type Keyed, type Range } from '../Keyed.ts';
import { Curve } from '../Curve.ts';
import { openMenu } from '../Menu.ts';
import type { Editor, View } from '../Editor.ts';
import { COLOUR, LUT_STRENGTH, REGION_NAMES, chooseLut, colourSliders, fromHex, toHex } from './Picture.ts';

// ── Names and values ──────────────────────────────────────────────────────────

const KINDS: Record<EffectKind, [name: string, create: () => Effect]> = {
  colorCorrect: ['Adjust colour', createColorCorrectEffect], lut: ['Colour file', createLutEffect], chromaKey: ['Remove a colour', createChromaKeyEffect],
  transform: ['Move and size', createTransformEffect], crop: ['Crop', createCropEffect],
  blur: ['Blur', createBlurEffect], sharpen: ['Sharpen', createSharpenEffect], vignette: ['Vignette', createVignetteEffect],
  look: ['Stylise', createLookEffect], conceal: ['Hide or highlight', createConcealEffect],
};
const MENU: [string, EffectKind[]][] = [
  ['Colour', ['colorCorrect', 'lut', 'chromaKey']], ['Place', ['transform', 'crop']], ['Style', ['blur', 'sharpen', 'vignette', 'look', 'conceal']],
];
const TOOLS: Record<string, [name: string, find: (id: string) => { label: string } | undefined]> = {
  filter: ['Filter', id => FILTERS.find(p => p.id === id)], grade: ['Look', id => GRADES.find(p => p.id === id)],
  anim: ['Animation', id => motionPreset('anim', id)], pan: ['Pan and zoom', id => motionPreset('pan', id)], layout: ['Layout', id => LAYOUTS.find(p => p.id === id)],
};
function nameOf(effect: Effect): string {
  const [tool, id] = effect.tag?.split(':') ?? [];
  if (!tool || !TOOLS[tool]) return KINDS[effect.kind][0];
  const preset = TOOLS[tool][1](id);
  return preset ? `${TOOLS[tool][0]}: ${preset.label}` : TOOLS[tool][0];
}

const LOOKS = ['Mirror', 'Upside down', 'Pixels', 'Poster', 'Negative', 'Screen lines', 'Kaleidoscope', 'Sketch'];
const part = (id: string, label: string, min = 0, max = 1, step = 0.01): Range => [id, label, min, max, step, show.percent];
const pixels = (v: number) => `${Math.round(v)} px`;
const VALUES: Partial<Record<EffectKind, Range[]>> = {
  lut: [LUT_STRENGTH],
  blur: [['radius', 'Strength', 0, 50, 0.5, pixels]],
  sharpen: [part('amount', 'Strength', 0, 2)],
  vignette: [part('strength', 'Strength'), part('midpoint', 'Size'), part('roundness', 'Roundness'), part('feather', 'Softness')],
  transform: [
    ['x', 'Left or right', -3840, 3840, 1, pixels], ['y', 'Up or down', -2160, 2160, 1, pixels], part('scaleX', 'Width', 0.01, 4), part('scaleY', 'Height', 0.01, 4),
    ['rotation', 'Rotation', -180, 180, 0.5, show.degrees], part('opacity', 'Opacity'), part('anchorX', 'Turning point, across'), part('anchorY', 'Turning point, down'),
  ],
  crop: [part('left', 'Left', 0, 1, 0.005), part('right', 'Right', 0, 1, 0.005), part('top', 'Top', 0, 1, 0.005), part('bottom', 'Bottom', 0, 1, 0.005)],
  chromaKey: [part('similarity', 'How much around it'), part('smoothness', 'Soft edge'), part('spill', 'Clean the edges')],
  conceal: [part('amount', 'Strength'), part('x', 'Across'), part('y', 'Down'), part('w', 'Width', 0.02), part('h', 'Height', 0.02)],
  look: [part('amount', 'Strength')],
};

// ── The list ──────────────────────────────────────────────────────────────────

/** Ids of the effect that is open, and of its value whose curve is shown. */
let open = '';
let curveOf = '';
let sliders: Keyed[] = [];
let curve: Curve | null = null;
const close = () => { curve?.close(); curve = null; sliders = []; };

function add(editor: Editor, clip: Clip, kind: EffectKind): void {
  const effect = KINDS[kind][1]();
  open = effect.id;
  editor.edit(() => {
    // Movements come last, so that the others change the picture and not its surroundings
    if (kind === 'transform' || kind === 'crop') clip.effects.push(effect);
    else addPictureEffect(clip, effect);
  });
  if (clip.effects.length >= 6) editor.notify('With this many effects the preview may stutter. The exported video does not.');
}

function duplicate(clip: Clip, effect: Effect): void {
  const copy: Effect = { ...effect, id: crypto.randomUUID(), params: structuredClone(effect.params), tag: undefined };
  clip.effects.splice(clip.effects.indexOf(effect) + 1, 0, copy);
  clip.keyframeTracks.push(...clip.keyframeTracks.filter(t => t.property.startsWith(`${effect.id}.`))
    .map(t => ({ property: t.property.replace(effect.id, copy.id), keyframes: structuredClone(t.keyframes) })));
  open = copy.id;
}

function move(clip: Clip, from: number, to: number): void {
  const [effect] = clip.effects.splice(from, 1);
  clip.effects.splice(to, 0, effect);
}

export const stack: View = {
  label: 'Effects',
  close,
  update() { curve?.update(); for (const s of sliders) s.update(); },
  render({ top, body }, editor) {
    close();
    const { clip } = editor;
    if (!clip) return;
    const addButton = button('Add effect', b => openMenu(b, MENU.flatMap(([group, kinds], i) => [
      ...(i ? ['-' as const] : []), `#${group}` as const, ...kinds.map(kind => ({ label: KINDS[kind][0], run: () => add(editor, clip, kind) })),
    ])), { name: 'plus' });
    addButton.setAttribute('aria-haspopup', 'menu');
    top.append(topRow(topHint(clip.effects.length ? 'From top to bottom, in this order.' : 'No effects on this clip yet.'), addButton));
    const list = make('div', 'v-fx');
    list.append(...clip.effects.map((effect, i) => card(editor, clip, effect, i, list)));
    body.append(list);
  },
};

function card(editor: Editor, clip: Clip, effect: Effect, i: number, list: HTMLElement): HTMLElement {
  const name = nameOf(effect), isOpen = open === effect.id;
  const grip = button('', () => {}, { name: 'grip', title: `Move ${name}: drag it, or use the arrow keys`, className: 'gr', key: `grip-${effect.id}` });
  grip.addEventListener('keydown', e => {
    const to = i + ({ ArrowUp: -1, ArrowDown: 1 }[e.key] ?? 0);
    if (to === i) return;
    e.preventDefault();
    e.stopPropagation();
    if (to >= 0 && to < clip.effects.length) editor.edit(() => move(clip, i, to));
  });
  grip.addEventListener('pointerdown', e => drag(e, editor, clip, i, list));
  const title = button(name, () => { open = isOpen ? '' : effect.id; curveOf = ''; editor.refresh(); }, { className: 'nm', key: `open-${effect.id}` });
  title.setAttribute('aria-expanded', String(isOpen));
  title.insertAdjacentHTML('beforeend', icon('chev'));
  const element = make('div', `${isOpen ? 'open' : ''}${effect.enabled ? '' : ' offx'}`.trim(), make('div', 'v-fh', grip, title,
    button('', () => editor.edit(() => { effect.enabled = !effect.enabled; }), { name: effect.enabled ? 'eye' : 'eyeoff', title: `${effect.enabled ? 'Switch off' : 'Switch on'} ${name}`, className: ' ', key: `eye-${effect.id}` }),
    button('', () => editor.edit(() => duplicate(clip, effect)), { name: 'copy', title: `Duplicate ${name}`, className: ' ', key: `copy-${effect.id}` }),
    button('', () => editor.edit(() => removeEffects(clip, x => x === effect)), { name: 'x', title: `Remove ${name}`, className: ' ', key: `del-${effect.id}` }),
  ));
  if (isOpen) element.append(values(editor, clip, effect));
  return element;
}

function values(editor: Editor, clip: Clip, effect: Effect): HTMLElement {
  const target = clipKeys(editor, clip), find = () => effect;
  const own = effect.params as unknown as Record<string, number>;
  const kinds = effect.kind === 'look' ? LOOKS : effect.kind === 'conceal' ? REGION_NAMES : null;
  const kind = kinds && labelled('Kind', select('Kind', kinds.map((n, i) => [i, n] as const), own.mode, v => editor.edit(() => { own.mode = v; })));

  const ranges = effect.kind === 'colorCorrect' ? COLOUR : VALUES[effect.kind] ?? [];
  const showing = ranges.find(r => r[0] === curveOf);
  if (showing) {
    const place = make('div', 'v-fb');
    place.append(row(button('Back to the values', () => { curveOf = ''; editor.refresh(); }, { name: 'back' }), make('b', 'v-cn', showing[1])));
    curve = new Curve(place, param(showing, find, { neutral: 1 }), target, { commit: () => editor.commit(), live: () => editor.live(), seek: t => editor.seek(clipMoment(clip, t)) });
    return place;
  }
  let elements: (HTMLElement | null)[];
  if (effect.kind === 'colorCorrect') ({ sliders, elements } = colourSliders(editor, clip, find));
  else {
    sliders = ranges.map(r => keyed(param(r, find, { neutral: 1 }), target, editor, () => { curveOf = r[0]; editor.refresh(); }));
    elements = sliders.map(s => s.el);
  }
  const lut = effect.params as LutParams;
  const file = effect.kind === 'lut' && labelled('File', row(button(lut.size ? lut.name ?? 'Another file' : 'Choose file', () => chooseLut(editor, find), { name: 'folder' })));
  const key = effect.params as ChromaKeyParams;
  const colour = effect.kind === 'chromaKey' && labelled('Colour', colours('Colour', toHex(key), [], (hex, done) => {
    [key.r, key.g, key.b] = fromHex(hex);
    if (done) editor.commit();
    editor.live();
  }));
  const round = effect.kind === 'conceal' && labelled('Shape', select('Shape', [[0, 'Rectangle'], [1, 'Ellipse']], own.round > 0.5 ? 1 : 0, v => editor.edit(() => { own.round = v; })));
  const place = two(kind, file, colour, round, ...elements);
  place.classList.add('v-fb');
  return place;
}

/** Drags a card to another place in the list. */
function drag(e: PointerEvent, editor: Editor, clip: Clip, from: number, list: HTMLElement): void {
  if (e.button !== 0) return;
  const cards = [...list.children] as HTMLElement[], own = cards[from];
  const boxes = cards.map(c => c.getBoundingClientRect()), step = boxes[from].height + 8;
  const grip = e.currentTarget as HTMLElement;
  let to = from;
  grip.setPointerCapture(e.pointerId);
  const moving = (ev: PointerEvent) => {
    const by = ev.clientY - e.clientY, middle = boxes[from].top + boxes[from].height / 2 + by;
    own.classList.add('moving');
    own.style.transform = `translateY(${by}px)`;
    to = from;
    boxes.forEach((b, i) => {
      const passed = i > from ? middle > b.top + b.height / 2 : i < from && middle < b.top + b.height / 2;
      if (passed) to = i > from ? Math.max(to, i) : Math.min(to, i);
      if (i !== from) cards[i].style.transform = passed ? `translateY(${i > from ? -step : step}px)` : '';
    });
  };
  const end = (ev: Event) => {
    grip.removeEventListener('pointermove', moving);
    for (const type of ['pointerup', 'pointercancel']) grip.removeEventListener(type, end);
    own.classList.remove('moving');
    for (const c of cards) c.style.transform = '';
    if (ev.type === 'pointerup' && to !== from) editor.edit(() => move(clip, from, to));
  };
  grip.addEventListener('pointermove', moving);
  for (const type of ['pointerup', 'pointercancel']) grip.addEventListener(type, end);
}
