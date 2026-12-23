/** The small menus of the PDF editor. One is open at a time; Escape, Tab and a click elsewhere close it. */
import { canType, icon, phone } from "./pdf-editor-ui.ts";

let open: { el: HTMLElement; opener: HTMLElement | null } | null = null;

export const menuOpen = () => !!open;

/** Close the open menu. True if there was one. */
export function closeMenu(back = false): boolean {
  if (!open) return false;
  const { el, opener } = open;
  open = null;
  el.remove();
  opener?.setAttribute("aria-expanded", "false");
  if (back && opener?.isConnected) opener.focus({ preventScroll: true });
  return true;
}

export interface MenuOptions {
  className?: string;
  /** Position inside `host`, which must be positioned itself */
  style?: string;
  opener?: HTMLElement | null;
  /** Clicks on [data-menu] and other controls. Return false to leave the menu open. */
  onClick?: (what: string, target: HTMLElement) => boolean | void;
}

export function openMenu(host: HTMLElement, html: string, { className = "", style = "", opener = document.activeElement as HTMLElement, onClick }: MenuOptions = {}): HTMLElement {
  closeMenu();
  const el = document.createElement("div");
  el.className = `mn ${className}`;
  el.style.cssText = style;
  el.innerHTML = html;
  host.append(el);
  open = { el, opener };
  opener?.setAttribute("aria-expanded", "true");
  // Kept inside the window
  const box = el.getBoundingClientRect(), low = box.bottom - (window.innerHeight - 8);
  if (low > 0 && !phone.matches && el.style.top) el.style.top = `${parseFloat(el.style.top) - low}px`;
  el.addEventListener("click", e => {
    const target = (e.target as HTMLElement).closest<HTMLElement>("[data-menu]");
    if (target && onClick?.(target.dataset.menu!, target) !== false && open?.el === el) closeMenu();
  });
  el.addEventListener("keydown", e => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeMenu(true); return; }
    if (e.key === "Tab" && !el.querySelector("input, select")) { closeMenu(true); return; }
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (!step || (e.target as HTMLElement).matches("input, select, [role=radio]")) return;
    e.preventDefault();
    const all = [...el.querySelectorAll<HTMLButtonElement>("button.r")].filter(b => !b.disabled);
    all[(all.indexOf(document.activeElement as HTMLButtonElement) + step + all.length) % all.length]?.focus();
  });
  if (canType()) (el.querySelector<HTMLElement>("[aria-checked=true]") ?? el.querySelector<HTMLElement>("button:not(:disabled), input"))?.focus({ preventScroll: true });
  return el;
}

document.addEventListener("pointerdown", e => {
  const target = e.target as HTMLElement;
  if (open && !open.el.contains(target) && !open.opener?.contains(target)) closeMenu();
}, true);

export const menuItem = (what: string, name: Parameters<typeof icon>[0], text: string, extra = "", disabled = false) =>
  `<button type="button" class="r" data-menu="${what}"${disabled ? " disabled" : ""}>${icon(name)}${text}${extra && `<span>${extra}</span>`}</button>`;
