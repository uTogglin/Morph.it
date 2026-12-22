// ── Notices ───────────────────────────────────────────────────────────────────
// Short messages that disappear by themselves, and a list of the last ones.

import { make } from './Dom.ts';
import { openPopover } from './Menu.ts';

const log: { text: string; at: Date }[] = [];
let bell: HTMLElement | null = null;

export function showToast(message: string, durationMs = 5000): void {
  const toast = make('div', 'editor-toast', message);
  toast.setAttribute('role', 'status');
  const close = make('button', '', '×');
  close.setAttribute('aria-label', 'Dismiss');
  close.addEventListener('click', () => toast.remove());
  toast.append(close);

  const parent = document.getElementById('editor-page') ?? document.body;
  const shown = parent.querySelectorAll('.editor-toast');
  if (shown.length >= 2) shown[0].remove();
  parent.append(toast);
  setTimeout(() => toast.remove(), durationMs);

  log.unshift({ text: message, at: new Date() });
  log.length = Math.min(log.length, 30);
  bell?.classList.add('ve-new');
}

export function initNotices(button: HTMLElement): void {
  bell = button;
  button.addEventListener('click', () => {
    button.classList.remove('ve-new');
    const list = make('ul', 've-notice-list', ...log.map(({ text, at }) => make('li', '',
      make('time', '', at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })), text)));
    openPopover(button, make('div', 've-popover-pad', log.length ? list : 'No notices yet.'));
  });
}
