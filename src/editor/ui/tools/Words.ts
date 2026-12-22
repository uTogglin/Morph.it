// ── Words ─────────────────────────────────────────────────────────────────────
// The look of a title or a sticker.

import type { TextClip } from '../../TextClip.ts';
import { TEXT_PRESETS, applyTextPreset, type TextPreset } from '../../TextPresets.ts';
import { removeTextMotion } from '../../MotionPresets.ts';
import { fetchFontsourceList, loadFontsourceFont, type FontEntry } from '../../FontPicker.ts';
import { icon } from '../../../pages/video/icons.ts';
import { button, colours, hint, labelled, make, pick, select, show, slider, two } from '../Dom.ts';
import { closeMenu, openPopover } from '../Menu.ts';
import type { Editor, View } from '../Editor.ts';

const COLOURS = [['#ffffff', 'White'], ['#121214', 'Black'], ['#ffc93c', 'Yellow'], ['#ff5a5f', 'Red'], ['#4d96ff', 'Blue'], ['#2ee6d6', 'Turquoise']] as const;
const WEIGHTS: Record<number, string> = { 100: '100 Thin', 200: '200', 300: '300 Light', 400: '400 Regular', 500: '500 Medium', 600: '600', 700: '700 Bold', 800: '800', 900: '900 Black' };
const MOTIONS: Record<TextPreset, string> = {
  fadeIn: 'Fade in', fadeOut: 'Fade out', slideInLeft: 'In from the left', slideInRight: 'In from the right',
  slideOutLeft: 'Out to the left', slideOutRight: 'Out to the right', typewriter: 'Typewriter',
};

// ── Fonts ─────────────────────────────────────────────────────────────────────

const LOCAL = ['Instrument Sans', 'Arial', 'Georgia', 'Impact', 'Times New Roman', 'Trebuchet MS', 'Verdana', 'Courier New'];
let web: FontEntry[] = [];

/** Loads the font of a title from the web, if it isn't on the device. Each weight and style is a file of its own. */
export async function loadFont({ style: { fontFamily, fontWeight, fontStyle } }: TextClip): Promise<void> {
  if (LOCAL.includes(fontFamily)) return;
  const id = web.find(f => f.family.toLowerCase() === fontFamily.toLowerCase())?.id ?? fontFamily.toLowerCase().replace(/\s+/g, '-');
  try { await loadFontsourceFont(id, fontFamily, fontWeight, fontStyle); }
  catch { if (fontWeight !== 400 || fontStyle !== 'normal') await loadFontsourceFont(id, fontFamily).catch(() => {}); } // The browser imitates the rest
}

function fontMenu(anchor: HTMLElement, editor: Editor, text: TextClip): void {
  const input = make('input');
  input.placeholder = 'Search fonts';
  input.setAttribute('aria-label', 'Search fonts');
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-expanded', 'true');
  const search = make('div', 'find');
  search.innerHTML = icon('search');
  search.append(input);
  const list = make('div', 'fl');
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', 'Fonts');
  const say = make('p', 'v-hint', 'Loading more fonts…');

  const choose = (family: string) => {
    closeMenu();
    editor.edit(() => { text.style.fontFamily = family; });
    void loadFont(text).then(() => editor.live());
  };
  const fill = () => {
    const wanted = input.value.trim(), low = wanted.toLowerCase();
    const names = [...new Set([...LOCAL, ...web.map(f => f.family)])].filter(f => f.toLowerCase().includes(low));
    // Names that begin with the text come first
    if (low) names.sort((a, b) => Number(b.toLowerCase().startsWith(low)) - Number(a.toLowerCase().startsWith(low)));
    const option = (family: string, label = family) => {
      const b = make('button', '', label);
      b.type = 'button';
      b.setAttribute('role', 'option');
      b.setAttribute('aria-selected', String(family === text.style.fontFamily));
      if (LOCAL.includes(family)) b.style.fontFamily = `"${family}"`;
      b.addEventListener('click', () => choose(family));
      return b;
    };
    list.replaceChildren(...names.slice(0, 200).map(n => option(n)),
      ...(wanted && !names.some(n => n.toLowerCase() === low) ? [option(wanted, `Use “${wanted}”`)] : []));
    list.scrollTop = 0;
  };
  input.addEventListener('input', fill);
  const panel = make('div', 'v-fonts', search, list, say);
  panel.addEventListener('keydown', e => {
    e.stopPropagation();
    const all = [...list.children] as HTMLElement[], at = all.indexOf(document.activeElement as HTMLElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); (all[at + 1] ?? all[0])?.focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); (at > 0 ? all[at - 1] : input).focus(); }
    else if (e.key === 'Enter' && document.activeElement === input) { e.preventDefault(); all[0]?.click(); }
  });
  fill();
  panel.style.setProperty('--w', `${anchor.offsetWidth}px`);
  openPopover(anchor, panel);
  if (!panel.isConnected) return;
  if (matchMedia('(pointer: fine)').matches) input.focus({ preventScroll: true });
  if (web.length) { say.remove(); return; }
  fetchFontsourceList().then(entries => { web = entries; say.remove(); fill(); }, () => { say.textContent = 'More fonts need a connection to the internet.'; });
}

// ── The tab ───────────────────────────────────────────────────────────────────

let place: { x: HTMLInputElement; y: HTMLInputElement } | null = null;

/** Moves a title together with its keyframes. */
function shift(text: TextClip, axis: 'x' | 'y', to: number): void {
  const by = to - text[axis];
  text[axis] = to;
  for (const track of text.keyframeTracks) if (track.property === axis) for (const k of track.keyframes) k.value += by;
}

export const words: View = {
  label: 'Words and look',
  close: () => { place = null; },
  update({ text }) {
    if (!text || !place) return;
    for (const axis of ['x', 'y'] as const) if (document.activeElement !== place[axis]) place[axis].value = String(Math.round(text[axis]));
  },
  render({ body }, editor) {
    const { text } = editor;
    if (!text) return;
    const { style } = text, sticker = !!text.shape;
    const again = () => void loadFont(text).then(() => editor.live());

    const area = make('textarea', 'v-ta');
    area.value = text.content;
    area.rows = Math.min(4, text.content.split('\n').length);
    area.dataset.key = 'words';
    area.setAttribute('aria-label', 'Words');
    area.addEventListener('input', () => {
      text.content = area.value;
      area.rows = Math.min(4, area.value.split('\n').length);
      const title = area.closest('.v-p')?.querySelector('h2');
      if (title) title.textContent = area.value.replace(/\s+/g, ' ') || 'Title';
      editor.live();
    });
    area.addEventListener('change', () => editor.commit());

    const font = button(style.fontFamily, b => fontMenu(b, editor, text), { className: 'st-b v-font', key: 'font' });
    font.setAttribute('aria-haspopup', 'listbox');
    font.setAttribute('aria-label', `Font: ${style.fontFamily}`);
    font.style.fontFamily = `"${style.fontFamily}", var(--font, sans-serif)`;
    font.insertAdjacentHTML('beforeend', icon('chev'));

    const field = (axis: 'x' | 'y', name: string) => {
      const input = make('input');
      input.inputMode = 'numeric';
      input.value = String(Math.round(text[axis]));
      input.dataset.key = `place-${axis}`;
      input.setAttribute('aria-label', `${name}, in pixels`);
      input.addEventListener('input', () => {
        const v = Number(input.value);
        if (!input.value.trim() || !Number.isFinite(v)) return;
        shift(text, axis, v);
        editor.live();
      });
      input.addEventListener('change', () => { input.value = String(Math.round(text[axis])); editor.commit(); });
      return input;
    };
    place = { x: field('x', 'Across'), y: field('y', 'Down') };

    const size = slider({ label: 'Size', min: 8, max: sticker ? 2000 : 400, step: 1, value: style.fontSize, show: show.whole, input: v => { style.fontSize = v; editor.live(); } });
    const colour = labelled('Colour', colours('Colour', style.color, COLOURS, (c, done) => { style.color = c; if (done) editor.commit(); editor.live(); }));
    const opacity = slider({ label: 'Opacity', min: 0, max: 1, step: 0.01, value: style.opacity, show: show.percent, input: v => { style.opacity = v; editor.live(); } });
    const where = labelled('Place in the picture', make('div', 'st-wh', make('label', '', make('span', '', 'Across'), place.x), make('label', '', make('span', '', 'Down'), place.y)));
    if (sticker) { body.append(two(size, colour, opacity, where, hint('Drag it in the picture to move it.', 'middle'))); return; }

    const italic = button('Italic', () => { editor.edit(() => { style.fontStyle = style.fontStyle === 'italic' ? 'normal' : 'italic'; }); again(); }, { className: 'st-b v-it', pressed: style.fontStyle === 'italic' });
    const weight = select('Weight', Object.entries(WEIGHTS).map(([w, name]) => [Number(w), name] as const), style.fontWeight, w => { editor.edit(() => { style.fontWeight = w; }); again(); });
    const preset = text.motion?.startsWith('text:') ? text.motion.slice(5) : text.motion ? 'other' : '';
    const motion = select('Animation', [['', 'None'], ...TEXT_PRESETS.map(p => [p, MOTIONS[p]] as const), ...(preset === 'other' ? [['other', 'Chosen under Moves'] as const] : [])], preset, v => {
      if (v === 'other') return;
      editor.edit(() => {
        removeTextMotion(text);
        if (v) { applyTextPreset(text, v as TextPreset, editor.project.width); text.motion = `text:${v}`; }
      });
    });
    body.append(two(
      labelled('Words', area), labelled('Font', font), size, colour,
      labelled('Weight', make('div', 'v-wt', weight, italic)),
      labelled('Align', pick('Align', [['left', 'Left'], ['center', 'Middle'], ['right', 'Right']], style.align, v => editor.edit(() => { style.align = v; }))),
      opacity, where, labelled('Animation', motion), hint('Double-click the words in the picture to type there.', 'middle'),
    ));
  },
};
