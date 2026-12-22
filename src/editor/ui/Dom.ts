// ── Dom ───────────────────────────────────────────────────────────────────────
// Small helpers to build the panels.

import { icon, type IconName } from './Icons.ts';

type Child = Node | string | null | undefined | false;

export function make<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', ...children: Child[]): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  element.append(...children.filter((c): c is Node | string => !!c));
  return element;
}

export function button(label: string, run: () => void, { name, primary, title, id }: { name?: IconName; primary?: boolean; title?: string; id?: string } = {}): HTMLButtonElement {
  const element = make('button', 've-button' + (primary ? ' ve-button-primary' : ''));
  element.type = 'button';
  if (name) element.innerHTML = icon(name);
  if (label) element.append(label);
  if (title) { element.title = title; if (!label) element.setAttribute('aria-label', title); }
  if (id) element.id = id;
  element.addEventListener('click', run);
  return element;
}

export const hint = (text: string) => make('p', 've-hint', text);
export const row = (...children: Child[]) => make('div', 've-actions', ...children);

export interface SliderOptions {
  label: string; min: number; max: number; step: number; value: number;
  show?: (v: number) => string;
  input: (v: number) => void;
  /** When the slider is let go. */
  done?: () => void;
  key?: string;
}

/** A labelled slider. */
export function slider({ label, min, max, step, value, show = v => String(Math.round(v * 100) / 100), input, done, key }: SliderOptions): HTMLLabelElement & { set: (v: number) => void } {
  const range = make('input');
  range.type = 'range';
  range.min = String(min); range.max = String(max); range.step = String(step); range.value = String(value);
  if (key) range.dataset.key = key;
  const text = make('output', 've-slider-value', show(value));
  const set = (v: number) => { if (document.activeElement !== range || !held) range.value = String(v); text.textContent = show(v); fill(range); };
  let held = false;
  range.addEventListener('pointerdown', () => { held = true; });
  range.addEventListener('pointerup', () => { held = false; });
  range.addEventListener('input', () => { const v = Number(range.value); text.textContent = show(v); fill(range); input(v); });
  range.addEventListener('change', () => { held = false; done?.(); });
  const element = make('label', 've-slider', make('span', 've-slider-label', label), range, text);
  fill(range);
  return Object.assign(element, { set });
}

/** Colors the part of a slider left of its thumb. */
export function fill(range: HTMLInputElement): void {
  const part = (Number(range.value) - Number(range.min)) / (Number(range.max) - Number(range.min) || 1);
  range.style.setProperty('--part', `${part * 100}%`);
}

/** A row of buttons of which one is on. */
export function choice<T extends string | number>(label: string, options: [T, string][], value: T, pick: (value: T) => void): HTMLElement {
  const group = make('div', 've-choice');
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', label);
  for (const [id, text] of options) {
    const b = button(text, () => pick(id));
    b.setAttribute('aria-pressed', String(id === value));
    b.dataset.key = `${label}-${id}`;
    group.append(b);
  }
  return make('div', 've-field', make('span', 've-slider-label', label), group);
}
