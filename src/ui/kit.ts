/** Shared parts of the tool pages. Their looks are in controls.css and kit.css. */
import { icon, type Icon } from "./icons.ts";
import { drawStart } from "./shapes.ts";

/** An element from html with one outer tag */
export function html<T extends HTMLElement = HTMLElement>(markup: string): T {
  const template = document.createElement("template");
  template.innerHTML = markup.trim();
  return template.content.firstElementChild as T;
}

export const escapeHtml = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// ── Start shape ──
const redraw = new ResizeObserver(entries => { for (const { target } of entries) drawStart(target as HTMLElement); });

/**
 * The light drop area of an empty page:
 *   <div class="start" id="x-start"><h2>…</h2><p>…</p><button class="go">{icon:folder}Choose files</button></div>
 * A click anywhere or the button opens the file picker of `input`, and dropped or chosen files go to `onFiles`.
 */
export function initStart(el: HTMLElement, { input, onFiles }: { input?: HTMLInputElement; onFiles?: (files: File[]) => void } = {}) {
  redraw.observe(el);
  if (input) {
    el.addEventListener("click", e => {
      if (!(e.target as HTMLElement).closest("a, input, select, textarea, button:not(.go)")) input.click();
    });
    input.addEventListener("change", () => {
      const files = [...input.files ?? []];
      input.value = ""; // so that the same file can be chosen again
      if (files.length) onFiles?.(files);
    });
  }
  if (onFiles) dropFiles(el, onFiles);
}

/** Files dropped on an element, which gets the class "over" while they hover above it */
export function dropFiles(el: HTMLElement, onFiles: (files: File[]) => void) {
  const over = (on: boolean) => el.classList.toggle("over", on);
  el.addEventListener("dragover", e => { e.preventDefault(); over(true); });
  el.addEventListener("dragleave", e => { if (!el.contains(e.relatedTarget as Node | null)) over(false); });
  el.addEventListener("drop", e => {
    e.preventDefault();
    e.stopPropagation(); // otherwise the page gets them once more
    over(false);
    const files = [...e.dataTransfer?.files ?? []];
    if (files.length) onFiles(files);
  });
}

// ── Popup ──
export interface Popup { el: HTMLElement; close(): void; closed: Promise<void> }

/**
 * A dialog in the middle of the screen, or a sheet from below on phones. Closes with Escape, a click
 * beside it, and any button with data-close. Focus stays inside and goes back afterwards.
 *   openPopup(`<h2>Export</h2>…<div class="acts"><button class="st-b" data-close>Cancel</button></div>`)
 */
export function openPopup(content: string | HTMLElement, { label = "", locked = false } = {}): Popup {
  const opener = document.activeElement as HTMLElement | null;
  const el = html(`<div class="pop"><div role="dialog" aria-modal="true" tabindex="-1"></div></div>`);
  const box = el.firstElementChild as HTMLElement;
  if (typeof content === "string") box.innerHTML = content; else box.append(content);
  const title = box.querySelector("h2");
  if (label || !title) box.setAttribute("aria-label", label);
  else { title.id ||= `pop-${Date.now().toString(36)}`; box.setAttribute("aria-labelledby", title.id); }

  let done!: () => void;
  const closed = new Promise<void>(resolve => { done = resolve; });
  const close = () => {
    if (!el.isConnected) return;
    el.remove();
    document.removeEventListener("keydown", onKey, true);
    if (opener?.isConnected) opener.focus({ preventScroll: true });
    done();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape" && !locked) { e.preventDefault(); e.stopPropagation(); close(); return; }
    if (e.key !== "Tab") return;
    const all = focusable(box), first = all[0], last = all.at(-1), now = document.activeElement;
    if (!first) { e.preventDefault(); return; }
    if (e.shiftKey ? now === first || !box.contains(now) || now === box : now === last || !box.contains(now)) {
      e.preventDefault();
      (e.shiftKey ? last! : first).focus();
    }
  };
  el.addEventListener("click", e => {
    if (e.target === el && !locked || (e.target as HTMLElement).closest("[data-close]")) close();
  });
  document.addEventListener("keydown", onKey, true);
  // In full screen only what is inside that part of the page can be seen
  const full = document.fullscreenElement;
  (full && !/^(IFRAME|VIDEO|CANVAS|IMG)$/.test(full.tagName) ? full : document.body).append(el);
  (box.querySelector<HTMLElement>("[autofocus]") ?? box).focus({ preventScroll: true });
  return { el: box, close, closed };
}

export const focusable = (el: HTMLElement) =>
  [...el.querySelectorAll<HTMLElement>("button, input, select, textarea, a[href], [tabindex='0']")]
    .filter(x => !(x as HTMLButtonElement).disabled && x.tabIndex >= 0 && x.getClientRects().length > 0);

// ── One choice out of several ──
export interface Choice<T extends string> { el: HTMLElement; value: T; set(value: T): void; disable(on: boolean): void }

/**
 * Buttons of which one is chosen: "pick" side by side, "list" below each other with a round mark, "side" small.
 * The arrow keys move the choice. `set` shows a value without calling onChange.
 *   choice({ label: "Quality", options: [["small", "Smaller"], …], value: settings.compressQuality, onChange: v => { … } })
 */
export function choice<T extends string>({ label, options, value, onChange, look = "pick", columns = options.length }: {
  label: string; options: readonly (readonly [value: T, name: string, note?: string])[]; value: T;
  onChange: (value: T) => void; look?: "pick" | "list" | "side"; columns?: number;
}): Choice<T> {
  const el = html(`<div class="st-${look}" role="radiogroup" aria-label="${escapeHtml(label)}"${look === "pick" ? ` style="--n:${columns}"` : ""}>` +
    options.map(([v, name, note]) => `<button type="button" class="st-b" role="radio" data-v="${escapeHtml(v)}"><b>${escapeHtml(name)}</b>` +
      `${note ? `<span>${escapeHtml(note)}</span>` : ""}${look === "list" ? "<i></i>" : ""}</button>`).join("") + "</div>");
  const buttons = [...el.children] as HTMLButtonElement[];
  const control: Choice<T> = {
    el, value,
    set(v) { control.value = v; markChosen(buttons, b => b.dataset.v === v); },
    disable(on) { for (const b of buttons) b.disabled = on; },
  };
  const pick = (b: HTMLButtonElement) => {
    if (b.dataset.v === control.value) return;
    control.set(b.dataset.v as T);
    onChange(control.value);
  };
  el.addEventListener("click", e => { const b = (e.target as HTMLElement).closest("button"); if (b) pick(b); });
  arrowKeys(el, buttons, pick);
  control.set(value);
  return control;
}

/** Shows which radio button is chosen, and leaves only that one in the tab order */
export function markChosen(buttons: HTMLElement[], isChosen: (b: HTMLElement) => boolean) {
  const any = buttons.some(isChosen);
  buttons.forEach((b, i) => {
    const on = isChosen(b);
    b.setAttribute("aria-checked", String(on));
    b.tabIndex = on || (!any && i === 0) ? 0 : -1;
  });
}

/** Arrow keys in a group of radio buttons that already exists in the page */
export function arrowKeys<T extends HTMLElement>(group: HTMLElement, buttons: T[], pick: (b: T) => void) {
  group.addEventListener("keydown", e => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    const at = buttons.indexOf(document.activeElement as T);
    if (!step || at < 0) return;
    e.preventDefault();
    const next = buttons[(at + step + buttons.length) % buttons.length];
    next.focus();
    pick(next);
  });
}

// ── Dropdown, switch ──
/** A native select in the site's look; `options` are [value, name], or groups of them */
export function dropdown({ label, options, value, onChange }: {
  label: string; options: readonly (readonly [value: string, name: string] | { group: string; options: readonly (readonly [string, string])[] })[];
  value: string; onChange: (value: string) => void;
}) {
  const one = ([v, name]: readonly [string, string]) => `<option value="${escapeHtml(v)}">${escapeHtml(name)}</option>`;
  const el = html(`<div class="st-sel"><select aria-label="${escapeHtml(label)}">${options.map(o => "group" in o
    ? `<optgroup label="${escapeHtml(o.group)}">${o.options.map(one).join("")}</optgroup>` : one(o)).join("")}</select>${icon("chev")}</div>`);
  const select = el.querySelector("select")!;
  select.value = value;
  select.addEventListener("change", () => onChange(select.value));
  return { el, select, set(v: string) { select.value = v; } };
}

export function switchButton({ label, value, onChange }: { label: string; value: boolean; onChange: (on: boolean) => void }) {
  const el = html<HTMLButtonElement>(`<button type="button" class="st-sw" role="switch" aria-label="${escapeHtml(label)}"><i></i></button>`);
  const set = (on: boolean) => el.setAttribute("aria-checked", String(on));
  el.addEventListener("click", () => { const on = el.getAttribute("aria-checked") !== "true"; set(on); onChange(on); });
  set(value);
  return { el, set };
}

// ── Progress, note ──
/** `set(0.4)` for 40%, `set(null)` while the end is unknown */
export function progressBar(label = "Progress") {
  const el = html(`<div class="bar" role="progressbar" aria-label="${escapeHtml(label)}" aria-valuemin="0" aria-valuemax="100"><i></i></div>`);
  const set = (part: number | null) => {
    el.classList.toggle("unknown", part === null);
    if (part === null) { el.removeAttribute("aria-valuenow"); return; }
    const percent = Math.max(0, Math.min(100, part * 100));
    el.style.setProperty("--v", `${percent}%`);
    el.setAttribute("aria-valuenow", String(Math.round(percent)));
  };
  set(0);
  return { el, set };
}

/** A quiet message in the page, with an optional button. `bad` for things that went wrong. */
export function note(text: string, { bad = false, icon: name, action }: { bad?: boolean; icon?: Icon; action?: [name: string, run: () => void] } = {}): HTMLElement {
  const el = html(`<div class="note${bad ? " bad" : ""}" role="${bad ? "alert" : "status"}">${name ? icon(name) : ""}<span>${escapeHtml(text)}</span></div>`);
  if (action) {
    const button = html<HTMLButtonElement>(`<button type="button">${escapeHtml(action[0])}</button>`);
    button.addEventListener("click", action[1]);
    el.append(button);
  }
  return el;
}
