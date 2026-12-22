// ── Menu ──────────────────────────────────────────────────────────────────────
// Pop-up menus and small pop-up panels. They are put into the editor's page, so that
// they are visible in fullscreen too.

import { make } from './Dom.ts';

export interface MenuItem { label: string; run: () => void; checked?: boolean; disabled?: boolean; key?: string; id?: string }

let closeCurrent: (() => void) | null = null;

export function closeMenu(): boolean {
  if (!closeCurrent) return false;
  closeCurrent();
  return true;
}

export type Anchor = HTMLElement | { x: number; y: number };

/** Shows an element next to a button or a point. Opening it again at the same button closes it. */
export function openPopover(anchor: Anchor, content: HTMLElement, onClose?: () => void): void {
  const button = anchor instanceof HTMLElement ? anchor : null;
  const again = button?.getAttribute('aria-expanded') === 'true';
  closeMenu();
  if (again) return;
  const parent = (document.fullscreenElement as HTMLElement | null) ?? document.getElementById('editor-page')!;
  content.classList.add('ve-popover');
  parent.append(content);
  const from = button ? button.getBoundingClientRect() : new DOMRect((anchor as { x: number }).x, (anchor as { y: number }).y, 0, 0);
  const { width, height } = content.getBoundingClientRect();
  const left = Math.max(6, Math.min(from.left, innerWidth - width - 6));
  const below = from.bottom + 4, above = from.top - height - 4;
  content.style.left = `${left}px`;
  content.style.top = `${below + height <= innerHeight - 6 || above < 6 ? Math.max(6, Math.min(below, innerHeight - height - 6)) : above}px`;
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
  const back = document.activeElement as HTMLElement | null;
  closeCurrent = () => {
    closeCurrent = null;
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('keydown', escape, true);
    window.removeEventListener('blur', closeMenu);
    window.removeEventListener('resize', closeMenu);
    button?.setAttribute('aria-expanded', 'false');
    const hadFocus = content.contains(document.activeElement);
    content.remove();
    if (hadFocus) back?.focus({ preventScroll: true });
    onClose?.();
  };
  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('keydown', escape, true);
  window.addEventListener('blur', closeMenu);
  window.addEventListener('resize', closeMenu);
}

export function openMenu(anchor: Anchor, items: (MenuItem | '-')[]): void {
  const menu = make('div', 've-menu');
  menu.setAttribute('role', 'menu');
  for (const item of items) {
    if (item === '-') { menu.append(make('hr')); continue; }
    const b = make('button', '', make('span', '', item.label), item.key && make('kbd', '', item.key));
    b.type = 'button';
    b.setAttribute('role', item.checked === undefined ? 'menuitem' : 'menuitemradio');
    if (item.checked !== undefined) b.setAttribute('aria-checked', String(item.checked));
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
