/** Small pieces of html that several parts of the PDF editor use. */
import { escapeHtml as esc } from "./ui/kit.ts";
import { icon } from "./pages/pdf/icons.ts";

export { esc, icon };

export const phone = matchMedia("(max-width: 700px)");
/** Focusing a text box on a touch screen would open the keyboard over the page. */
export const canType = () => !matchMedia("(pointer: coarse)").matches;

/** Indices as a page range: [0, 1, 2, 6] is "1-3, 7". */
export function formatRange(pages: Iterable<number>): string {
  const runs: number[][] = [];
  for (const p of [...pages].sort((a, b) => a - b)) {
    const run = runs.at(-1);
    if (run && run[1] >= p - 1) run[1] = p; else runs.push([p, p]);
  }
  return runs.map(([a, b]) => a === b ? `${a + 1}` : `${a + 1}-${b + 1}`).join(", ");
}

const NAMES: Record<string, string> = {
  none: "None", "#161618": "Black", "#27206e": "Blue", "#b3261e": "Red", "#1f6b4a": "Green", "#ffffff": "White",
  "#ffe600": "Yellow", "#7ee8a8": "Light green", "#8fd0ff": "Light blue", "#ffa8c9": "Pink", "#ffbe7a": "Orange",
  "#fff0a3": "Pale yellow", "#cfe4ff": "Pale blue", "#ffd3d0": "Pale red",
};
export const INK = ["#161618", "#27206e", "#b3261e", "#1f6b4a", "#ffffff"];
export const MARKER = ["#ffe600", "#7ee8a8", "#8fd0ff", "#ffa8c9", "#ffbe7a"];
export const FILL = ["none", "#ffffff", "#fff0a3", "#cfe4ff", "#ffd3d0"];

/** Colours to choose from, and any other one. The choice comes as an "input" or "click" with data-dots on the group. */
export function dots(name: string, value: string, list = INK, label = "Colour"): string {
  const shown = list.includes(value) ? list : [...list.slice(0, 4), value];
  return `<div class="dots" data-dots="${name}" role="radiogroup" aria-label="${label}">${shown.map(c =>
    `<button type="button" role="radio" data-colour="${c}" aria-checked="${c === value}" tabindex="${c === value ? 0 : -1}" aria-label="${NAMES[c] ?? c}" title="${NAMES[c] ?? c}" style="--c:${c}"><i></i></button>`).join("")
  }<label title="Any colour"><i>${icon("plus")}</i><input type="color" value="${value === "none" ? "#ffffff" : value}" aria-label="Any colour"></label></div>`;
}

export function slider(name: string, label: string, value: number, min: number, max: number, unit: string, step = 1): string {
  return `<div class="lb"><span>${label}</span><b>${value}${unit}</b></div>` +
    `<input class="scale" type="range" data-slide="${name}" data-unit="${unit}" min="${min}" max="${max}" step="${step}" value="${value}" aria-label="${label}">`;
}

/** The number beside a slider that is being moved */
export function showSlide(input: HTMLInputElement) {
  const shown = input.previousElementSibling?.querySelector("b");
  if (shown) shown.textContent = `${input.value}${input.dataset.unit ?? ""}`;
}

export const switchHtml = (label: string, on: boolean, data: string, disabled = false) =>
  `<button type="button" class="st-sw" role="switch" aria-checked="${on}" aria-label="${esc(label)}" ${data}${disabled ? " disabled" : ""}><i></i></button>`;

/** Redraw html without losing the keyboard's place: the same control has the focus afterwards. */
export function keepFocus(root: HTMLElement, draw: () => void) {
  const active = document.activeElement as HTMLElement | null;
  const inside = active && root.contains(active) ? active : null;
  const find = inside && (inside.id ? `#${CSS.escape(inside.id)}`
    : Object.entries(inside.dataset).map(([key, value]) => `[data-${key.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`)}="${CSS.escape(value ?? "")}"]`).join(""));
  const group = inside?.closest<HTMLElement>("[data-dots]")?.dataset.dots;
  const { selectionStart: from, selectionEnd: to } = (inside instanceof HTMLInputElement && inside.type === "text" || inside instanceof HTMLTextAreaElement ? inside : {}) as HTMLInputElement;
  draw();
  if (!inside || inside.isConnected) return;
  const scope = group ? root.querySelector(`[data-dots="${group}"]`) : root;
  const next = (find && scope?.querySelector<HTMLElement>(find)) || scope?.querySelector<HTMLElement>("[aria-checked=true]") || null;
  next?.focus({ preventScroll: true });
  if (from !== undefined && from !== null && (next instanceof HTMLTextAreaElement || next instanceof HTMLInputElement && next.type === "text")) next.setSelectionRange(from, to);
}

/** Arrow keys inside groups of radio buttons, for html that is drawn again and again */
export function radioKeys(root: HTMLElement) {
  root.addEventListener("keydown", e => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    const button = (e.target as HTMLElement).closest<HTMLElement>("[role=radio]"), group = button?.closest("[role=radiogroup]");
    if (!step || !button || !group) return;
    const all = [...group.querySelectorAll<HTMLButtonElement>("[role=radio]")].filter(b => !b.disabled);
    e.preventDefault();
    const next = all[(all.indexOf(button as HTMLButtonElement) + step + all.length) % all.length];
    next.focus();
    next.click();
  });
}

export const fileSize = (bytes: number) => bytes < 1e6 ? `${Math.max(1, Math.round(bytes / 1000))} KB` : `${(bytes / 1e6).toFixed(1)} MB`;
