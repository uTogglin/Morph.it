/**
 * The popup that asks which pages of the added files to use, and where they go.
 */
import { parsePageRange, type PageInfo } from "./pdf-pages.ts";
import { plural } from "./pdf-editor-pages.ts";
import "./pdf-editor-picker.css";

export interface PickerFile { name: string; pages: PageInfo[]; }
export interface PickerOptions {
  files: PickerFile[];
  /** Messages about files that can't be used, or only partly. */
  problems: string[];
  /** Places the pages can go; empty when there is nothing to add to. */
  places: { value: string; label: string }[];
  place: string;
  draw: (file: number, page: number, canvas: HTMLCanvasElement, width: number) => Promise<void>;
}
/** `pages` has the chosen page indices of each file. */
export interface Picked { pages: number[][]; place: string; }

/** Widest and tallest a thumbnail gets, in CSS pixels. */
const WIDE = 104, HIGH = 140;

/** Indices as a page range: [0, 1, 2, 6] is "1-3, 7". */
function formatRange(pages: number[]): string {
  const runs: number[][] = [];
  for (const p of pages) {
    const run = runs.at(-1);
    if (run && run[1] === p - 1) run[1] = p; else runs.push([p, p]);
  }
  return runs.map(([a, b]) => a === b ? `${a + 1}` : `${a + 1}-${b + 1}`).join(", ");
}

function make<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  el.className = className;
  el.textContent = text;
  return el;
}

/** Ask which pages to add. Resolves to null when nothing should be added. */
export function pickPages({ files, problems, places, place, draw }: PickerOptions): Promise<Picked | null> {
  const dialog = make("dialog", "pde-pick");
  dialog.tabIndex = -1; // keeps the keyboard inside after a click on empty space
  const title = make("h2", "", files.length ? "Choose pages to add" : "Nothing to add");
  title.id = "pde-pick-title";
  dialog.setAttribute("aria-labelledby", title.id);
  const body = make("div", "pde-pick-body"), foot = make("div", "pde-pick-foot");
  const cancel = make("button", "pde-pick-cancel", "Cancel"), add = make("button", "pde-pick-add");
  const where = make("select");
  for (const { value, label } of places) where.add(new Option(label, value, false, value === place));
  if (files.length && places.length) {
    const label = make("label", "pde-pick-where", "Add");
    label.append(where);
    foot.append(label);
  }
  foot.append(cancel, add);
  for (const problem of problems) {
    const note = make("p", "pde-error", problem);
    note.setAttribute("role", "alert");
    body.append(note);
  }

  const chosen = files.map(({ pages }) => new Set(pages.keys()));
  const updateTotal = () => {
    const total = chosen.reduce((sum, set) => sum + set.size, 0);
    add.textContent = `Add ${plural(total)}`;
    add.disabled = !total;
  };

  /* ── Thumbnails: drawn when near the visible part, freed when far from it ── */
  const wanted = new Set<HTMLElement>();
  const near = new WeakSet<HTMLElement>();
  let drawing = false, closed = false;
  const observer = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      const tile = target as HTMLElement;
      if (isIntersecting) { near.add(tile); wanted.add(tile); } else { near.delete(tile); wanted.delete(tile); freeThumb(tile); }
    }
    void drawThumbs();
  }, { root: body, rootMargin: "300px 0px" });

  function freeThumb(tile: HTMLElement) {
    const canvas = tile.querySelector("canvas");
    if (canvas) { canvas.width = canvas.height = 0; canvas.remove(); }
  }

  async function drawThumbs() {
    if (drawing) return;
    drawing = true;
    for (let tile: HTMLElement | undefined; !closed && (tile = wanted.values().next().value);) {
      wanted.delete(tile);
      if (tile.querySelector("canvas")) continue;
      const canvas = make("canvas"), paper = tile.querySelector<HTMLElement>(".pde-pick-paper")!;
      try { await draw(Number(tile.dataset.file), Number(tile.dataset.index), canvas, parseFloat(paper.style.width)); }
      catch (err) { if (!closed) console.warn("[PDF Editor] Preview failed:", err); }
      if (!closed && near.has(tile)) paper.append(canvas); else canvas.width = canvas.height = 0;
    }
    drawing = false;
  }

  /* ── One section for each file ── */
  files.forEach(({ name, pages }, file) => {
    const set = chosen[file];
    const section = make("section", "pde-pick-file"), head = make("div", "pde-pick-head");
    const heading = make("h3"), fold = make("button", "pde-pick-name", name), count = make("span", "pde-pick-count");
    const range = make("input"), all = make("button", "", "Select all"), none = make("button", "", "Select none");
    const grid = make("div", "pde-pick-grid");
    fold.title = name;
    fold.setAttribute("aria-expanded", "true");
    fold.addEventListener("click", () => fold.setAttribute("aria-expanded", String(!(grid.hidden = !grid.hidden))));
    heading.append(fold);
    count.setAttribute("role", "status");
    range.type = "text";
    range.autocomplete = "off";
    range.placeholder = "1-3, 7, 10-";
    range.setAttribute("aria-label", `Pages of ${name}`);
    grid.setAttribute("role", "group");
    grid.setAttribute("aria-label", `Pages of ${name}`);
    const tools = make("div", "pde-pick-tools");
    tools.append(range, all, none);
    head.append(heading, count, tools);
    section.append(head, grid);

    const tiles = pages.map(({ width, height }, index) => {
      const tile = make("button", "pde-pick-page");
      tile.setAttribute("role", "checkbox");
      tile.setAttribute("aria-label", `Page ${index + 1}`);
      tile.dataset.file = String(file);
      tile.dataset.index = String(index);
      tile.tabIndex = index ? -1 : 0;
      const box = make("span", "pde-pick-box"), paper = make("span", "pde-pick-paper");
      box.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12l5 5L20 7"/></svg>';
      const scale = Math.min(WIDE / width, HIGH / height);
      paper.style.width = `${width * scale}px`;
      paper.style.height = `${height * scale}px`;
      tile.append(paper, box, make("span", "pde-pick-num", String(index + 1)));
      observer.observe(tile);
      return tile;
    });
    grid.append(...tiles);

    /** Show the selection; the range box is left alone while it is being typed in. */
    function show(typing = false) {
      tiles.forEach((tile, i) => tile.setAttribute("aria-checked", String(set.has(i))));
      count.textContent = set.size ? `${set.size} of ${pages.length}` : files.length > 1 ? "Skipped" : `0 of ${pages.length}`;
      if (!typing) range.value = formatRange([...set].sort((a, b) => a - b));
      range.removeAttribute("aria-invalid");
      range.title = "";
      updateTotal();
    }
    function replace(next: Iterable<number>, typing = false) {
      set.clear();
      for (const i of next) set.add(i);
      show(typing);
    }

    let anchor = 0;
    grid.addEventListener("click", e => {
      const index = tiles.indexOf((e.target as HTMLElement).closest<HTMLButtonElement>(".pde-pick-page")!);
      if (index < 0) return;
      // Shift gives the whole range the state of the page clicked before.
      const on = e.shiftKey ? set.has(anchor) : !set.has(index);
      const from = e.shiftKey ? Math.min(anchor, index) : index, to = e.shiftKey ? Math.max(anchor, index) : index;
      for (let i = from; i <= to; i++) if (on) set.add(i); else set.delete(i);
      if (!e.shiftKey) anchor = index;
      focusTile(index);
      show();
    });
    function focusTile(index: number) {
      tiles.forEach((tile, i) => { tile.tabIndex = i === index ? 0 : -1; });
      tiles[index].focus();
    }
    grid.addEventListener("keydown", e => {
      const at = tiles.indexOf(document.activeElement as HTMLButtonElement);
      if (at < 0 || e.ctrlKey || e.metaKey || e.altKey) return;
      const wide = tiles.findIndex(t => t.offsetTop > tiles[0].offsetTop), row = wide < 0 ? tiles.length : wide;
      const to = ({ ArrowLeft: at - 1, ArrowRight: at + 1, ArrowUp: at - row, ArrowDown: at + row, Home: 0, End: tiles.length - 1 } as Record<string, number>)[e.key];
      if (to === undefined) return;
      e.preventDefault();
      if (tiles[to]) focusTile(to);
    });
    all.addEventListener("click", () => replace(pages.keys()));
    none.addEventListener("click", () => replace([]));
    range.addEventListener("input", () => {
      try { replace(range.value.trim() ? parsePageRange(range.value, pages.length) : [], true); } catch (err: any) {
        // Nothing can be added from a range that makes no sense.
        replace([], true);
        range.setAttribute("aria-invalid", "true");
        range.title = count.textContent = err.message;
      }
    });
    range.addEventListener("change", () => { if (!range.hasAttribute("aria-invalid")) show(); });
    show();
    body.append(section);
  });
  updateTotal();

  dialog.append(title, body, foot);
  document.getElementById("pdf-editor-page")!.append(dialog);

  return new Promise(resolve => {
    let result: Picked | null = null;
    add.addEventListener("click", () => {
      result = { pages: chosen.map(set => [...set].sort((a, b) => a - b)), place: where.value };
      dialog.close();
    });
    cancel.addEventListener("click", () => dialog.close());
    // The backdrop counts as the dialog itself. Both ends of the click have to be on it, so selecting text can't close it.
    const outside = (e: MouseEvent) => {
      const box = dialog.getBoundingClientRect();
      return e.target === dialog && (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom);
    };
    let pressedOutside = false;
    dialog.addEventListener("pointerdown", e => { pressedOutside = outside(e); });
    dialog.addEventListener("click", e => { if (pressedOutside && outside(e)) dialog.close(); });
    dialog.addEventListener("keydown", e => {
      e.stopPropagation(); // the editor has shortcuts of its own
      if (e.key === "Enter" && (e.target as HTMLElement).tagName === "INPUT") add.click();
      if (e.key !== "Tab") return;
      const stops = [...dialog.querySelectorAll<HTMLElement>("button, input, select")]
        .filter(el => el.tabIndex >= 0 && el.offsetParent && !(el as HTMLButtonElement).disabled);
      const last = stops.length - 1, at = stops.indexOf(document.activeElement as HTMLElement);
      if (e.shiftKey ? at <= 0 : at === last) { e.preventDefault(); stops[e.shiftKey ? last : 0].focus(); }
    });
    dialog.addEventListener("close", () => {
      closed = true;
      observer.disconnect();
      wanted.clear();
      dialog.querySelectorAll<HTMLElement>(".pde-pick-page").forEach(freeThumb);
      dialog.remove();
      resolve(result);
    });
    dialog.showModal();
    (add.disabled ? cancel : add).focus();
  });
}
