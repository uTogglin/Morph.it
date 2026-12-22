// ── Dom ───────────────────────────────────────────────────────────────────────
// Small helpers to build the panels. Looks: ui/controls.css and pages/video/video.css.

import { icon, type IconName } from '../../pages/video/icons.ts';
import * as kit from '../../ui/kit.ts';

type Child = Node | string | null | undefined | false;

export function make<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', ...children: Child[]): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  element.append(...children.filter((c): c is Node | string => !!c));
  return element;
}

export interface ButtonOptions { name?: IconName; title?: string; id?: string; pressed?: boolean; disabled?: boolean; key?: string; className?: string }

/** A small button. Without a label it is only its icon, and `title` says what it does. */
export function button(label: string, run: (b: HTMLButtonElement) => void, { name, title, id, pressed, disabled, key, className = 'st-b sm' }: ButtonOptions = {}): HTMLButtonElement {
  const element = make('button', className);
  element.type = 'button';
  if (name) element.innerHTML = icon(name);
  if (label) element.append(label);
  if (title) { element.title = title; if (!label) element.setAttribute('aria-label', title); }
  if (id) element.id = id;
  if (pressed !== undefined) element.setAttribute('aria-pressed', String(pressed));
  element.disabled = !!disabled;
  element.dataset.key = key ?? `b-${label || title}`;
  element.addEventListener('click', () => run(element));
  return element;
}

export const hint = (text: string, className = '') => make('p', `v-hint ${className}`.trim(), text);
export const row = (...children: Child[]) => make('div', 'v-row', ...children);
/** Controls in two columns; what has the class "w" is as wide as both. */
export const two = (...children: Child[]) => make('div', 'v-two', ...children);
export const wide = <T extends HTMLElement>(element: T): T => { element.classList.add('w'); return element; };
/** Lets a small control sit at the bottom of its cell, in line with the slider beside it. */
export const low = (...children: Child[]) => make('div', 'v-low', ...children);
export const section = (title: string) => make('h3', 'v-sec', title);

/** A name above a control. */
export function labelled(label: string, control: HTMLElement, extra?: Child): HTMLElement {
  return make('div', '', make('div', 'v-l', make('span', '', label), extra), control);
}

// ── Numbers as people read them ───────────────────────────────────────────────

const signed = (v: number) => `${v > 0 ? '+' : ''}${Math.round(v)}`;
export const show = {
  percent: (v: number) => `${Math.round(v * 100)}%`,
  signed: (v: number) => signed(v * 100),
  degrees: (v: number) => `${Math.round(v * 10) / 10}°`,
  seconds: (v: number) => `${v.toFixed(1)} s`,
  times: (v: number) => `${v.toFixed(2).replace(/0$/, '')}×`,
  whole: (v: number) => String(Math.round(v)),
  decibels: (v: number) => `${v > 0 ? '+' : ''}${Math.round(v * 10) / 10} dB`,
  side: (v: number) => Math.abs(v) < 0.005 ? 'Middle' : `${v < 0 ? 'Left' : 'Right'} ${Math.round(Math.abs(v) * 100)}`,
};

/** Minutes and seconds, with hours if there are any. */
export function clock(seconds: number): string {
  const s = Math.floor(seconds + 1e-6), two = (n: number) => String(n).padStart(2, '0');
  return s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`;
}

// ── Sliders ───────────────────────────────────────────────────────────────────

export interface SliderOptions {
  label: string; min: number; max: number; step: number; value: number;
  show?: (v: number) => string;
  input: (v: number) => void;
  /** When the slider is let go. */
  done?: () => void;
  key?: string;
}

export type Slider = HTMLElement & { set: (v: number) => void; head: HTMLElement; range: HTMLInputElement };
let sliders = 0;

/** A slider with its name and value above it. `head` is that line. */
export function slider({ label, min, max, step, value, show: text = show.whole, input, done, key }: SliderOptions): Slider {
  const range = make('input', 'scale');
  range.type = 'range';
  range.min = String(min); range.max = String(max); range.step = String(step); range.value = String(value);
  range.id = `ve-slider-${sliders++}`;
  range.dataset.key = key ?? `s-${label}`;
  const name = make('label', '', label);
  name.htmlFor = range.id;
  const output = make('output', '', text(value));
  const say = (v: number) => { output.textContent = text(v); range.setAttribute('aria-valuetext', text(v)); };
  let held = false;
  const set = (v: number) => { if (held) return; range.value = String(v); say(v); };
  range.addEventListener('pointerdown', () => { held = true; });
  for (const type of ['pointerup', 'pointercancel', 'blur']) range.addEventListener(type, () => { held = false; });
  range.addEventListener('input', () => { const v = Number(range.value); say(v); input(v); });
  range.addEventListener('change', () => { held = false; done?.(); });
  say(value);
  const head = make('div', 'v-l', name, output);
  return Object.assign(make('div', 'v-sl', head, range), { set, head, range });
}

/** Tells the styles how much of a range is behind its thumb. */
export function fill(range: HTMLInputElement): void {
  const part = (Number(range.value) - Number(range.min)) / (Number(range.max) - Number(range.min) || 1);
  range.style.setProperty('--v', `${part * 100}%`);
}

// ── Choices ───────────────────────────────────────────────────────────────────

/** Buttons beside each other of which one is chosen. */
export function pick<T extends string | number>(label: string, options: readonly (readonly [T, string])[], value: T, run: (value: T) => void, columns = options.length): HTMLElement {
  const { el } = kit.choice({
    label, columns, value: String(value), options: options.map(([v, name]) => [String(v), name] as const),
    onChange: v => run(options.find(([o]) => String(o) === v)![0]),
  });
  for (const b of el.querySelectorAll<HTMLElement>('button')) b.dataset.key = `${label}-${b.dataset.v}`;
  return el;
}

export function select<T extends string | number>(label: string, options: readonly (readonly [T, string])[], value: T, run: (value: T) => void): HTMLElement {
  const { el, select: field } = kit.dropdown({
    label, value: String(value), options: options.map(([v, name]) => [String(v), name] as const),
    onChange: v => run(options.find(([o]) => String(o) === v)![0]),
  });
  field.dataset.key = `select-${label}`;
  return el;
}

/** Colours to click, and a field for any other. */
export function colours(label: string, value: string, presets: readonly (readonly [string, string])[], run: (colour: string, done: boolean) => void): HTMLElement {
  const place = make('div', 'v-sw');
  const mark = (now: string) => { for (const b of place.querySelectorAll<HTMLElement>('[data-c]')) b.setAttribute('aria-pressed', String(b.dataset.c === now.toLowerCase())); };
  for (const [colour, name] of presets) {
    const b = button('', () => { mark(colour); input.value = colour; run(colour, true); }, { title: name, className: 'v-dot', key: `${label}-${colour}` });
    b.style.setProperty('--c', colour);
    b.dataset.c = colour;
    place.append(b);
  }
  const input = make('input');
  input.type = 'color';
  input.value = value;
  input.dataset.key = `${label}-any`;
  input.setAttribute('aria-label', presets.length ? `${label}: any` : label);
  const any = make('label', presets.length ? 'v-any' : 'v-one', input);
  any.title = 'Any colour';
  const paint = () => { any.style.setProperty('--c', input.value); mark(input.value); };
  input.addEventListener('input', () => { paint(); run(input.value, false); });
  input.addEventListener('change', () => run(input.value, true));
  place.append(any);
  paint();
  return place;
}

// ── Rows above a panel's content ──────────────────────────────────────────────

const groupsOf = new Map<string, string>();

/** Buttons that show only a part of a grid. Returns the row and the part chosen, "All" at first. */
export function groups(id: string, names: readonly string[], changed: () => void): { el: HTMLElement; now: string } {
  const all = ['All', ...names];
  const now = groupsOf.get(id) ?? 'All';
  const el = make('div', 'v-gr');
  el.setAttribute('role', 'radiogroup');
  el.setAttribute('aria-label', 'Show');
  const buttons = all.map(name => {
    const b = make('button', '', name);
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.dataset.key = `group-${name}`;
    b.addEventListener('click', () => choose(b));
    return b;
  });
  const choose = (b: HTMLElement) => { groupsOf.set(id, b.textContent!); b.focus({ preventScroll: true }); changed(); };
  kit.markChosen(buttons, b => b.textContent === now);
  kit.arrowKeys(el, buttons, choose);
  el.append(...buttons);
  return { el, now };
}

export const topRow = (...children: Child[]) => make('div', 'v-top', ...children);
/** Text at the left of such a row. */
export const topHint = (text: string) => hint(text, 'grow');
/** Says what has to be chosen first. */
export const need = (text: string) => make('p', 'note', text);
export const NO_CLIP = 'Choose a video clip on the timeline first.';
