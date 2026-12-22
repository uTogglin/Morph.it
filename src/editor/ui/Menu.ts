// ── Menu ──────────────────────────────────────────────────────────────────────
// Menus and small panels beside a button, sheets from below on phones. They are put into
// the editor's page, so that they are visible in full screen too.

import { icon } from '../../pages/video/icons.ts';
import { openPopup, type Popup } from '../../ui/kit.ts';
import { make } from './Dom.ts';

export interface MenuItem { label: string; run: () => void; checked?: boolean; disabled?: boolean; key?: string; id?: string }
/** '-' is a line, '#Name' a heading. */
export type MenuEntry = MenuItem | '-' | `#${string}`;

let closeCurrent: (() => void) | null = null;
export const menuOpen = () => closeCurrent !== null;

export function closeMenu(): boolean {
  if (!closeCurrent) return false;
  closeCurrent();
  return true;
}

export type Anchor = HTMLElement | { x: number; y: number };
export const isPhone = () => matchMedia('(max-width: 700px)').matches;

/** Shows an element next to a button or a point. Opening it again at the same button closes it. */
export function openPopover(anchor: Anchor, content: HTMLElement, onClose?: () => void): void {
  const button = anchor instanceof HTMLElement ? anchor : null;
  const again = button?.getAttribute('aria-expanded') === 'true';
  closeMenu();
  if (again) return;
  const parent = (document.fullscreenElement as HTMLElement | null) ?? document.getElementById('editor-page')!;
  const scrim = make('div', 'v-scrim');
  content.classList.add('v-m');
  parent.append(scrim, content);
  const from = button ? button.getBoundingClientRect() : new DOMRect((anchor as { x: number }).x, (anchor as { y: number }).y, 0, 0);
  const { width, height } = content.getBoundingClientRect();
  const below = from.bottom + 6, above = from.top - height - 6;
  content.style.left = `${Math.max(8, Math.min(from.left, innerWidth - width - 8))}px`;
  content.style.top = `${below + height <= innerHeight - 8 || above < 8 ? Math.max(8, Math.min(below, innerHeight - height - 8)) : above}px`;
  button?.setAttribute('aria-expanded', 'true');

  const outside = (e: Event) => {
    const target = e.target as Node;
    if (!content.contains(target) && !button?.contains(target)) closeMenu();
  };
  const escape = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    closeMenu();
  };
  // The keyboard of a phone changes the height only
  const size = innerWidth, resized = () => { if (innerWidth !== size) closeMenu(); };
  const back = document.activeElement as HTMLElement | null;
  closeCurrent = () => {
    closeCurrent = null;
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('keydown', escape, true);
    window.removeEventListener('resize', resized);
    button?.setAttribute('aria-expanded', 'false');
    const hadFocus = content.contains(document.activeElement);
    content.remove();
    scrim.remove();
    if (hadFocus) back?.focus({ preventScroll: true });
    onClose?.();
  };
  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('keydown', escape, true);
  window.addEventListener('resize', resized);
}

export function openMenu(anchor: Anchor, items: MenuEntry[]): void {
  const menu = make('div');
  menu.setAttribute('role', 'menu');
  for (const item of items) {
    if (item === '-') { menu.append(make('hr')); continue; }
    if (typeof item === 'string') { menu.append(make('h3', '', item.slice(1))); continue; }
    const b = make('button', '', make('span', '', item.label), item.key && make('kbd', '', item.key));
    b.type = 'button';
    b.setAttribute('role', item.checked === undefined ? 'menuitem' : 'menuitemradio');
    if (item.checked !== undefined) b.setAttribute('aria-checked', String(item.checked));
    if (item.checked) b.insertAdjacentHTML('beforeend', icon('ok'));
    if (item.id) b.id = item.id;
    b.disabled = !!item.disabled;
    b.addEventListener('click', () => { closeMenu(); item.run(); });
    menu.append(b);
  }
  menu.addEventListener('keydown', e => {
    const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    e.stopPropagation(); // The editor's shortcuts wait
    if (e.key === 'Tab') { e.preventDefault(); closeMenu(); }
    if (!step) return;
    e.preventDefault();
    const all = [...menu.querySelectorAll('button:not(:disabled)')] as HTMLElement[];
    all[(all.indexOf(document.activeElement as HTMLElement) + step + all.length) % all.length]?.focus();
  });
  openPopover(anchor, menu);
  menu.querySelector<HTMLElement>('[aria-checked="true"], button:not(:disabled)')?.focus({ preventScroll: true });
}

/** A popup that is visible in full screen too. */
export function popup(content: string | HTMLElement, options: { label?: string; locked?: boolean; wide?: boolean } = {}): Popup {
  closeMenu();
  const shown = openPopup(content, options);
  const outer = shown.el.parentElement!;
  outer.classList.add('v-pop');
  if (options.wide) shown.el.classList.add('v-wide');
  if (document.fullscreenElement) {
    const focused = document.activeElement as HTMLElement | null;
    document.fullscreenElement.append(outer);
    focused?.focus({ preventScroll: true });
  }
  return shown;
}

/** Asks before something is lost. */
export async function confirmPopup(title: string, text: string, yes: string): Promise<boolean> {
  const box = make('div', '', make('h2', '', title), make('p', '', text));
  box.insertAdjacentHTML('beforeend', '<div class="acts"><button class="st-b" data-close autofocus>Cancel</button><button class="go"></button></div>');
  const go = box.querySelector<HTMLElement>('.go')!;
  go.textContent = yes;
  let sure = false;
  const shown = popup(box);
  go.addEventListener('click', () => { sure = true; shown.close(); });
  await shown.closed;
  return sure;
}
