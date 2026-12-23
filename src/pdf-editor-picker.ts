/** The popup that asks which pages of the added files to use, and where they go. */
import { parsePageRange, type PageInfo } from "./pdf-pages.ts";
import { plural } from "./pdf-editor-pages.ts";
import { esc, formatRange, icon } from "./pdf-editor-ui.ts";
import { choice, openPopup } from "./ui/kit.ts";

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

/** Ask which pages to add. Resolves to null when nothing should be added. */
export async function pickPages({ files, problems, places, place, draw }: PickerOptions): Promise<Picked | null> {
  const adding = places.length > 0, chosen = files.map(({ pages }) => new Set(pages.keys()));
  const acts = '<button type="button" class="st-b" data-close>Cancel</button><button type="button" class="go" data-ok></button>';
  const sections = files.map(({ name, pages }, f) => `<section class="pf" data-file="${f}"><header><h3>${esc(name)}<span role="status"></span></h3><div><label class="st-key"><input type="text" autocomplete="off" placeholder="1-3, 7" aria-label="Pages of ${esc(name)}"></label>` +
    `<button type="button" class="lk" data-every="1">All</button><button type="button" class="lk" data-every="">None</button></div></header><div class="grid" role="group" aria-label="Pages of ${esc(name)}">` +
    pages.map(({ width, height }, i) => `<button type="button" class="pk" role="checkbox" data-file="${f}" data-index="${i}" tabindex="${i ? -1 : 0}" aria-label="Page ${i + 1}"><span class="paper" style="--shape:${width} / ${height}"></span><span class="ck">${icon("ok")}</span>${i + 1}</button>`).join("") + "</div></section>").join("");
  const popup = openPopup(`<h2>${files.length ? `Which pages do you want${adding ? " to add" : ""}?` : "Nothing to add"}</h2>${problems.map(p => `<div class="note bad" role="alert"><span>${esc(p)}</span></div>`).join("")}` +
    (!files.length ? '<div class="acts"><button type="button" class="go" data-close>Close</button></div>'
      : adding ? `<div class="two"><div>${sections}</div><div class="side"><h3>Where should they go?</h3><div data-places></div><div class="acts">${acts}</div></div></div>`
        : `<div class="two one"><div>${sections}</div></div><div class="acts">${acts}</div>`));
  const box = popup.el, ok = box.querySelector<HTMLButtonElement>("[data-ok]");
  box.classList.add("pde-pop", ...(files.length ? ["pages"] : []));
  if (adding && files.length) box.querySelector("[data-places]")!.append(choice({
    label: "Where", look: "list", options: places.map(({ value, label }) => [value, label] as const), value: place, onChange: value => { place = value; },
  }).el);

  /** Show what is chosen. The field being typed in stays as it is. */
  function show(file: number, typing = false, wrong = "") {
    const section = box.querySelector<HTMLElement>(`.pf[data-file="${file}"]`)!, set = chosen[file], input = section.querySelector("input")!;
    section.querySelectorAll(".pk").forEach((tile, i) => tile.setAttribute("aria-checked", String(set.has(i))));
    section.querySelector("h3 span")!.textContent = wrong || (set.size || files.length < 2 ? `${set.size} of ${files[file].pages.length}` : "Skipped");
    if (!typing) input.value = formatRange(set);
    input.setAttribute("aria-invalid", String(!!wrong));
    const total = chosen.reduce((sum, s) => sum + s.size, 0);
    ok!.textContent = `${adding ? "Add" : "Open"} ${plural(total)}`;
    ok!.disabled = !total;
  }
  files.forEach((_, f) => show(f));

  // ── Thumbnails: drawn when near the visible part, freed when far from it ──
  const wanted = new Set<HTMLElement>(), near = new WeakSet<HTMLElement>();
  let drawing = false, closed = false;
  const observer = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      const tile = target as HTMLElement;
      if (isIntersecting) { near.add(tile); wanted.add(tile); } else { near.delete(tile); wanted.delete(tile); freeThumb(tile); }
    }
    void drawThumbs();
  }, { root: box, rootMargin: "300px 0px" });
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
      const canvas = document.createElement("canvas"), paper = tile.querySelector<HTMLElement>(".paper")!;
      try { await draw(Number(tile.dataset.file), Number(tile.dataset.index), canvas, paper.offsetWidth || 120); }
      catch (err) { if (!closed) console.warn("[PDF Editor] Preview failed:", err); }
      if (!closed && near.has(tile)) paper.append(canvas); else canvas.width = canvas.height = 0;
    }
    drawing = false;
  }
  for (const tile of box.querySelectorAll(".pk")) observer.observe(tile);

  // ── Choosing ──
  const anchors = files.map(() => 0);
  const tilesOf = (file: number) => [...box.querySelectorAll<HTMLElement>(`.pk[data-file="${file}"]`)];
  function focusTile(tiles: HTMLElement[], index: number) {
    tiles.forEach((tile, i) => { tile.tabIndex = i === index ? 0 : -1; });
    tiles[index].focus();
  }
  let result: Picked | null = null;
  box.addEventListener("click", e => {
    const target = e.target as HTMLElement, tile = target.closest<HTMLElement>(".pk"), every = target.closest<HTMLElement>("[data-every]");
    if (tile) {
      const file = Number(tile.dataset.file), index = Number(tile.dataset.index), set = chosen[file], anchor = anchors[file];
      // Shift gives the whole range the state of the page clicked before.
      const on = e.shiftKey ? set.has(anchor) : !set.has(index);
      const from = e.shiftKey ? Math.min(anchor, index) : index, to = e.shiftKey ? Math.max(anchor, index) : index;
      for (let i = from; i <= to; i++) if (on) set.add(i); else set.delete(i);
      if (!e.shiftKey) anchors[file] = index;
      focusTile(tilesOf(file), index);
      show(file);
    } else if (every) {
      const file = Number(every.closest<HTMLElement>(".pf")!.dataset.file);
      chosen[file] = new Set(every.dataset.every ? files[file].pages.keys() : []);
      show(file);
    } else if (target.closest("[data-ok]")) {
      result = { pages: chosen.map(set => [...set].sort((a, b) => a - b)), place };
      popup.close();
    }
  });
  box.addEventListener("input", e => {
    const input = e.target as HTMLInputElement, section = input.closest<HTMLElement>(".pf");
    if (!section) return;
    const file = Number(section.dataset.file);
    try {
      chosen[file] = new Set(input.value.trim() ? parsePageRange(input.value, files[file].pages.length) : []);
      show(file, true);
    } catch (err: any) {
      // Nothing can be added from a range that makes no sense.
      chosen[file] = new Set();
      show(file, true, err.message);
    }
  });
  box.addEventListener("keydown", e => {
    if (e.key === "Enter" && (e.target as HTMLElement).tagName === "INPUT") { ok?.click(); return; }
    const tile = (e.target as HTMLElement).closest<HTMLElement>(".pk");
    if (!tile || e.ctrlKey || e.metaKey || e.altKey) return;
    const tiles = tilesOf(Number(tile.dataset.file)), at = tiles.indexOf(tile);
    const next = tiles.findIndex(t => t.offsetTop > tiles[0].offsetTop + tiles[0].offsetHeight / 2), row = next < 0 ? tiles.length : next;
    const to = ({ ArrowLeft: at - 1, ArrowRight: at + 1, ArrowUp: at - row, ArrowDown: at + row, Home: 0, End: tiles.length - 1 } as Record<string, number>)[e.key];
    if (to === undefined) return;
    e.preventDefault();
    if (tiles[to]) focusTile(tiles, to);
  });

  await popup.closed;
  closed = true;
  observer.disconnect();
  box.querySelectorAll<HTMLElement>(".pk").forEach(freeThumb);
  return result;
}
