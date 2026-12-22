// ── Notices ───────────────────────────────────────────────────────────────────
// Short messages that disappear by themselves, and a list of the last ones.

import { icon } from '../../pages/video/icons.ts';
import { make } from './Dom.ts';
import { openPopover, type Anchor } from './Menu.ts';

const log: { text: string; at: Date }[] = [];
let shown: HTMLElement | null = null;

export function showToast(message: string, durationMs = 5000): void {
  shown?.remove();
  const close = make('button');
  close.type = 'button';
  close.innerHTML = icon('x');
  close.setAttribute('aria-label', 'Dismiss');
  const toast = shown = make('div', 'note v-toast', make('span', '', message), close);
  toast.setAttribute('role', 'status');
  close.addEventListener('click', () => toast.remove());
  ((document.fullscreenElement as HTMLElement | null) ?? document.getElementById('editor-page') ?? document.body).append(toast);
  setTimeout(() => toast.remove(), durationMs);

  log.unshift({ text: message, at: new Date() });
  log.length = Math.min(log.length, 30);
}

export function showNotices(anchor: Anchor): void {
  const list = make('ul', '', ...log.map(({ text, at }) => make('li', '', make('time', '', at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })), text)));
  const panel = make('div', '', make('div', 'pad', make('h3', '', 'Recent messages'), log.length ? list : make('p', 'v-hint', 'Nothing yet.')));
  panel.tabIndex = -1;
  openPopover(anchor, panel);
  panel.focus({ preventScroll: true });
}
