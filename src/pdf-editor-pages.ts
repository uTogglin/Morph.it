/**
 * The page sidebar of the PDF editor: thumbnails, selecting, reordering, rotating,
 * deleting and adding pages, and the watermark. The editor owns the document and its
 * undo history; this module shows it and asks for changes through PanelHost.
 */
import {
  cleanWatermarkText, measureWatermark, parsePageRange, watermarkFontSize, type PageInfo, type Watermark,
} from "./pdf-pages.ts";
import type { FontChoice } from "./pdf-fonts.ts";
import "./pdf-editor-pages.css";

export interface Source {
  name: string;
  bytes: Uint8Array;
  pages: PageInfo[];
  /** A blank page or a picture made into a page. */
  made?: boolean;
  blank?: boolean;
  /** Why this file can be viewed but not saved. */
  problem?: string;
  /** Made from another source by replacing its fonts: page index → font family there → new font. */
  fonts?: { origin: number; plan: Map<number, Map<string, FontChoice>> };
}
export interface Page { id: number; source: number; index: number; rotate: number; }
/** `pages` is a range such as "1-3, 7", or empty for every page. */
export type Stamp = Watermark & { pages: string };

/** Where new pages go; a number is the position of the first one. */
export type Place = "start" | "after" | "end" | number;

export interface PanelHost {
  sources: () => Source[];
  pages: () => Page[];
  currentId: () => number;
  stamp: () => Stamp | null;
  show: (id: number) => void;
  /** Replace the page list as one undoable step. */
  change: (next: Page[], message: string) => void;
  setStamp: (stamp: Stamp | null) => void;
  add: (files: File[], place: Place) => void;
  /** `at` is the position of the new page. */
  addBlank: (at: number) => void;
  extract: (pages: Page[]) => void;
  close: () => void;
  say: (message: string) => void;
  fail: (message: string) => void;
  /** Changes whenever the page's thumbnail would look different. */
  look: (page: Page) => string;
  draw: (page: Page, canvas: HTMLCanvasElement, width: number) => Promise<void>;
}

/** Widest and tallest a thumbnail gets, in CSS pixels. */
const WIDE = 116, HIGH = 164;

export const plural = (n: number) => `${n} page${n === 1 ? "" : "s"}`;

/** Displayed size of a page, in points. */
export function pageSize(source: Source, { index, rotate }: Page): PageInfo {
  const { width, height } = source.pages[index];
  return rotate % 180 ? { width: height, height: width } : { width, height };
}

/** Positions of the pages that get the watermark. Throws on a bad range. */
export const stampedPages = (stamp: Stamp | null, total: number) => new Set(
  !stamp || !cleanWatermarkText(stamp.text) ? [] : stamp.pages.trim() ? parsePageRange(stamp.pages, total) : Array(total).keys());

/** Focusing a text box on a touch screen would open the keyboard over the page. */
const canType = () => !matchMedia("(pointer: coarse)").matches;

/** Style an element as the watermark of a page shown at `scale` pixels per point. */
export function showStamp(el: HTMLElement, stamp: Stamp | null, size: PageInfo, scale: number) {
  el.hidden = !stamp;
  if (!stamp) return;
  const text = cleanWatermarkText(stamp.text);
  el.textContent = text;
  el.style.fontSize = `${watermarkFontSize(size.width, size.height, measureWatermark(text), stamp) * scale}px`;
  el.style.color = stamp.color;
  el.style.opacity = String(stamp.opacity);
  el.style.transform = `translate(-50%, -50%) rotate(${stamp.diagonal ? -45 : 0}deg)`;
}

export function initPagePanel(host: PanelHost) {
  const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const panel = el("pde-pages-panel"), list = el("pde-thumbnails"), files = el("pde-merge-list"), count = el("pde-pages-count");
  const pdfInput = el<HTMLInputElement>("pde-merge-file-input"), imageInput = el<HTMLInputElement>("pde-page-img-input");
  const where = el<HTMLSelectElement>("pde-add-where"), rangeInput = el<HTMLInputElement>("pde-range");
  const markPanel = el("pde-mark");

  const selected = new Set<number>();
  let anchorId = 0;
  const tiles = new Map<number, HTMLElement>();
  const at = (id: number) => host.pages().findIndex(p => p.id === id);
  const picked = () => host.pages().filter(p => selected.has(p.id));

  /* ── Menus ── */
  const menus = [["pde-pages-add", "pde-add-menu"], ["pde-pages-more", "pde-more-menu"]].map(([b, m]) => ({ button: el(b), menu: el(m) }));
  function openMenu(button: HTMLElement | null) {
    for (const m of menus) {
      m.menu.hidden = m.button !== button || !m.menu.hidden;
      m.button.setAttribute("aria-expanded", String(!m.menu.hidden));
    }
  }
  for (const { button, menu } of menus) {
    button.addEventListener("click", () => {
      openMenu(button);
      if (!menu.hidden && canType()) menu.querySelector<HTMLElement>("button, input, select")?.focus();
    });
    menu.addEventListener("click", e => { if ((e.target as HTMLElement).closest("[data-page-act]")) openMenu(null); });
  }
  document.addEventListener("pointerdown", e => {
    if (!(e.target as HTMLElement).closest?.(".pde-menu, #pde-pages-add, #pde-pages-more")) openMenu(null);
  });
  panel.addEventListener("keydown", e => {
    const open = menus.find(m => !m.menu.hidden);
    if (e.key !== "Escape" || (!open && !panel.classList.contains("open"))) return;
    e.stopPropagation();
    if (open) { openMenu(null); open.button.focus(); } else toggleDrawer(false);
  });

  /* ── Slide-over on phones ── */
  function toggleDrawer(on: boolean) {
    panel.classList.toggle("open", on);
    el("pde-pages-toggle").setAttribute("aria-expanded", String(on));
    if (on) { void drawThumbs(); reveal(host.currentId()); } else if (panel.contains(document.activeElement)) el("pde-pages-toggle").focus();
  }
  el("pde-pages-toggle").addEventListener("click", () => toggleDrawer(!panel.classList.contains("open")));
  el("pde-pages-close").addEventListener("click", () => toggleDrawer(false));

  /* ── Adding ── */
  function insertAt() {
    if (where.value === "start") return 0;
    return where.value === "after" ? at(host.currentId()) + 1 : host.pages().length;
  }
  for (const input of [pdfInput, imageInput]) input.addEventListener("change", () => {
    const chosen = [...(input.files ?? [])];
    input.value = "";
    if (chosen.length) host.add(chosen, where.value as Place);
  });

  /* ── Page actions ── */
  function rotate(by: number) {
    const n = selected.size;
    host.change(host.pages().map(p => selected.has(p.id) ? { ...p, rotate: (p.rotate + by + 360) % 360 } : p),
      `Rotated ${plural(n)} ${by > 0 ? "right" : "left"}.`);
  }

  function remove() {
    const pages = host.pages(), next = pages.filter(p => !selected.has(p.id)), n = selected.size;
    if (!n) return;
    if (!next.length) { host.fail("A PDF needs at least one page, so the last ones can't be deleted."); return; }
    const hadFocus = list.contains(document.activeElement);
    selected.clear();
    host.change(next, `Deleted ${plural(n)}. Undo brings ${n === 1 ? "it" : "them"} back.`);
    if (hadFocus) tiles.get(host.currentId())?.focus();
  }

  /** Move pages one place up or down, keeping gaps between them. */
  function nudge(ids: Set<number>, step: -1 | 1) {
    const next = [...host.pages()];
    for (let i = step < 0 ? 0 : next.length - 1; next[i]; i -= step) {
      const other = next[i + step];
      if (ids.has(next[i].id) && other && !ids.has(other.id)) [next[i], next[i + step]] = [other, next[i]];
    }
    finishMove(next, ids);
  }

  /** Move pages together so they land at a position in the current order. */
  function moveTo(ids: Set<number>, position: number) {
    const pages = host.pages(), free = (p: Page) => !ids.has(p.id);
    finishMove([...pages.slice(0, position).filter(free), ...pages.filter(p => ids.has(p.id)), ...pages.slice(position).filter(free)], ids);
  }

  function finishMove(next: Page[], ids: Set<number>) {
    const pages = host.pages();
    if (next.every((p, i) => p === pages[i])) return;
    const place = next.findIndex(p => ids.has(p.id)) + 1;
    host.change(next, ids.size === 1 ? `Moved to position ${place} of ${next.length}.` : `Moved ${plural(ids.size)}; the first is now page ${place}.`);
  }

  const actions: Record<string, () => void> = {
    files: () => pdfInput.click(),
    images: () => imageInput.click(),
    blank: () => host.addBlank(insertAt()),
    left: () => rotate(-90), right: () => rotate(90), delete: remove,
    up: () => nudge(new Set(selected), -1), down: () => nudge(new Set(selected), 1),
    all: () => { host.pages().forEach(p => selected.add(p.id)); refreshSelection(); },
    extract: () => host.extract(picked()),
    watermark: () => { markPanel.hidden = false; toggleDrawer(false); if (!host.stamp()) host.setStamp(readStamp()); fillStamp(); if (canType()) el("pde-mark-text").focus(); },
    close: () => host.close(),
  };
  panel.addEventListener("click", e => {
    const act = (e.target as HTMLElement).closest<HTMLElement>("[data-page-act]")?.dataset.pageAct;
    if (act) actions[act]();
  });

  el("pde-range-form").addEventListener("submit", e => {
    e.preventDefault();
    const pages = host.pages();
    try {
      const wanted = parsePageRange(rangeInput.value, pages.length);
      selected.clear();
      wanted.forEach(i => selected.add(pages[i].id));
      host.fail("");
      rangeInput.removeAttribute("aria-invalid");
      refreshSelection();
      host.say(`Selected ${plural(wanted.length)}.`);
      openMenu(null);
      reveal(pages[wanted[0]].id);
    } catch (err: any) {
      rangeInput.setAttribute("aria-invalid", "true");
      host.fail(err.message);
    }
  });

  /* ── Showing the list ── */
  function refresh() {
    const pages = host.pages(), sources = host.sources(), current = host.currentId();
    const live = new Set(pages.map(p => p.id));
    for (const id of [...selected]) if (!live.has(id)) selected.delete(id);
    if (!selected.size && live.has(current)) selected.add(current);
    for (const [id, tile] of tiles) if (!live.has(id)) { observer.unobserve(tile); dropThumb(tile); tiles.delete(id); }

    const several = new Set(pages.map(p => p.source)).size > 1;
    let stamped = new Set<number>();
    const problem = el("pde-mark-error");
    problem.hidden = true;
    try { stamped = stampedPages(host.stamp(), pages.length); } catch (err: any) {
      problem.textContent = err.message;
      problem.hidden = false;
    }
    const focused = document.activeElement;
    const order = pages.map((page, i) => {
      let tile = tiles.get(page.id);
      if (!tile) {
        tiles.set(page.id, tile = makeTile(page.id));
        observer.observe(tile);
      }
      const source = sources[page.source], size = pageSize(source, page);
      const scale = Math.min(WIDE / size.width, HIGH / size.height);
      const paper = tile.querySelector<HTMLElement>(".pde-thumb-paper")!;
      paper.style.width = `${size.width * scale}px`;
      paper.style.height = `${size.height * scale}px`;
      showStamp(tile.querySelector(".pde-stamp")!, stamped.has(i) ? host.stamp() : null, size, scale);
      const from = source.made ? source.name : `${source.name}, page ${page.index + 1}`;
      tile.dataset.page = String(i + 1);
      tile.title = from;
      tile.setAttribute("aria-label", `Page ${i + 1} of ${pages.length}, from ${from}${page.rotate ? `, rotated ${page.rotate} degrees` : ""}`);
      tile.querySelector(".pde-thumb-num")!.textContent = String(i + 1);
      tile.querySelector(".pde-thumb-from")!.textContent = several ? source.made ? source.name : `${source.name} · ${page.index + 1}` : "";
      if (tile.dataset.look !== undefined && tile.dataset.look !== host.look(page)) wanted.add(tile);
      return tile;
    });
    if (order.length !== list.children.length || order.some((tile, i) => tile !== list.children[i])) {
      list.replaceChildren(...order);
      if (focused instanceof HTMLElement && list.contains(focused)) focused.focus({ preventScroll: true });
    }
    refreshSelection();
    renderFiles();
    void drawThumbs();
  }

  function makeTile(id: number) {
    const tile = document.createElement("div");
    tile.className = "pde-thumb";
    tile.setAttribute("role", "option");
    tile.dataset.id = String(id);
    tile.innerHTML = `<div class="pde-thumb-paper"><span class="pde-stamp" hidden></span></div>
      <span class="pde-thumb-check" title="Select" aria-hidden="true"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12l5 5L20 7"/></svg></span>
      <span class="pde-thumb-grip" title="Drag to reorder" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><circle cx="9" cy="6" r="1.8"/><circle cx="15" cy="6" r="1.8"/><circle cx="9" cy="12" r="1.8"/><circle cx="15" cy="12" r="1.8"/><circle cx="9" cy="18" r="1.8"/><circle cx="15" cy="18" r="1.8"/></svg></span>
      <span class="pde-thumb-num"></span><span class="pde-thumb-from"></span>`;
    return tile;
  }

  function refreshSelection() {
    const total = host.pages().length, current = host.currentId();
    for (const [id, tile] of tiles) {
      tile.setAttribute("aria-selected", String(selected.has(id)));
      tile.classList.toggle("active", id === current);
      tile.tabIndex = id === current ? 0 : -1;
    }
    panel.classList.toggle("several", selected.size > 1);
    count.textContent = selected.size > 1 ? `${selected.size} of ${total}` : plural(total);
  }

  function reveal(id: number) { tiles.get(id)?.scrollIntoView({ block: "nearest" }); }

  /** Merged files, so each can be selected, moved or removed as a whole. */
  function renderFiles() {
    const pages = host.pages(), sources = host.sources();
    const shown = [...new Set(pages.map(p => p.source))].filter(s => !sources[s].made);
    files.hidden = shown.length < 2;
    files.replaceChildren(...(files.hidden ? [] : shown).map((source, position) => {
      const { name } = sources[source], own = pages.filter(p => p.source === source);
      const row = document.createElement("div");
      row.className = "pde-merge-item";
      const button = (text: string, label: string, run: () => void) => {
        const b = document.createElement("button");
        b.className = "pde-merge-item-btn";
        b.textContent = text;
        b.title = label;
        b.setAttribute("aria-label", label);
        b.addEventListener("click", run);
        row.append(b);
        return b;
      };
      button(`${name} (${own.length})`, `Select the pages of ${name}`, () => {
        selected.clear();
        own.forEach(p => selected.add(p.id));
        refreshSelection();
        reveal(own[0].id);
      }).className = "pde-merge-item-name";
      const ids = new Set(own.map(p => p.id));
      if (position) button("▲", `Move ${name} before ${sources[shown[position - 1]].name}`,
        () => moveTo(ids, pages.findIndex(p => p.source === shown[position - 1])));
      button("×", `Remove all pages of ${name}`, () => { selected.clear(); own.forEach(p => selected.add(p.id)); remove(); });
      return row;
    }));
  }

  /* ── Thumbnails: drawn when near the visible part of the list, freed when far from it ── */
  const wanted = new Set<HTMLElement>();
  let drawing = false;

  const observer = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      const tile = target as HTMLElement;
      if (isIntersecting) { if (tile.dataset.look === undefined) wanted.add(tile); } else dropThumb(tile);
    }
    void drawThumbs();
  }, { root: list, rootMargin: "300px 0px" });

  function dropThumb(tile: HTMLElement) {
    wanted.delete(tile);
    delete tile.dataset.look;
    const canvas = tile.querySelector("canvas");
    if (canvas) { canvas.width = canvas.height = 0; canvas.remove(); }
  }

  async function drawThumbs() {
    if (drawing) return;
    drawing = true;
    for (let tile = next(); tile; tile = next()) {
      wanted.delete(tile);
      const page = host.pages().find(p => String(p.id) === tile!.dataset.id);
      if (!page) continue;
      const look = host.look(page);
      if (tile.dataset.look === look) continue;
      tile.dataset.look = look;
      const canvas = document.createElement("canvas");
      try {
        await host.draw(page, canvas, parseFloat(tile.querySelector<HTMLElement>(".pde-thumb-paper")!.style.width));
      } catch (err) {
        if (tile.isConnected) console.warn("[PDF Editor] Preview failed:", err);
      }
      const old = tile.querySelector("canvas");
      // It may have been removed or scrolled far away in the meantime.
      if (tile.isConnected && tile.dataset.look === look) {
        tile.querySelector(".pde-thumb-paper")!.prepend(canvas);
        if (old) { old.width = old.height = 0; old.remove(); }
      } else canvas.width = canvas.height = 0;
    }
    drawing = false;

    function next() { return wanted.values().next().value as HTMLElement | undefined; }
  }

  /* ── Selecting ── */
  const tileAt = (target: EventTarget | null) => (target as HTMLElement | null)?.closest?.<HTMLElement>(".pde-thumb") ?? null;
  const idOf = (tile: HTMLElement) => Number(tile.dataset.id);

  function choose(id: number, add: boolean, extend: boolean) {
    const pages = host.pages(), from = at(anchorId), to = at(id);
    if (extend && from >= 0) {
      if (!add) selected.clear();
      pages.slice(Math.min(from, to), Math.max(from, to) + 1).forEach(p => selected.add(p.id));
    } else if (add) {
      if (!selected.delete(id)) selected.add(id);
      if (!selected.size) selected.add(host.currentId());
      anchorId = id;
    } else {
      selected.clear();
      selected.add(id);
      anchorId = id;
      if (id !== host.currentId()) { host.show(id); return; }
    }
    refreshSelection();
  }

  let suppressClick = false;
  list.addEventListener("click", e => {
    if (suppressClick) { suppressClick = false; return; }
    const tile = tileAt(e.target);
    if (!tile) return;
    const check = !!(e.target as HTMLElement).closest(".pde-thumb-check");
    choose(idOf(tile), check || e.ctrlKey || e.metaKey, e.shiftKey);
    tile.focus({ preventScroll: true });
  });

  list.addEventListener("keydown", e => {
    const tile = tileAt(e.target), pages = host.pages();
    if (!tile || e.altKey) return;
    const id = idOf(tile), from = at(id), key = e.key.toLowerCase();
    if (e.ctrlKey || e.metaKey) {
      if (key === "a") { e.preventDefault(); actions.all(); }
      return;
    }
    const target = ({ arrowup: from - 1, arrowleft: from - 1, arrowdown: from + 1, arrowright: from + 1, home: 0, end: pages.length - 1 } as Record<string, number>)[key];
    if (target !== undefined) {
      const to = Math.max(0, Math.min(pages.length - 1, target));
      if (e.shiftKey) {
        const next = [...pages];
        next.splice(to, 0, ...next.splice(from, 1));
        finishMove(next, new Set([id]));
      } else choose(pages[to].id, false, false);
      const focus = tiles.get(e.shiftKey ? id : pages[to].id)!;
      focus.focus({ preventScroll: true });
      focus.scrollIntoView({ block: "nearest" });
    } else if (key === " " || key === "enter") choose(id, key === " ", e.shiftKey);
    else if (key === "delete" || key === "backspace") { if (!selected.has(id)) choose(id, false, false); remove(); }
    else if (key === "r") rotate(e.shiftKey ? -90 : 90);
    else return;
    e.preventDefault();
    e.stopPropagation(); // Delete also works on the canvas
  });

  /* ── Dragging: pointer events, so it works with mouse, pen and touch ── */
  let drag: { id: number; x: number; y: number; pointer: number; moving: boolean; ids: Set<number>; to?: number } | null = null;
  let scrollTimer = 0;

  list.addEventListener("pointerdown", e => {
    const tile = tileAt(e.target);
    suppressClick = false;
    if (!tile || drag || e.button !== 0) return;
    // A finger on the page itself scrolls the list; the grip is what drags.
    if (e.pointerType !== "mouse" && !(e.target as HTMLElement).closest(".pde-thumb-grip")) return;
    const id = idOf(tile);
    drag = { id, x: e.clientX, y: e.clientY, pointer: e.pointerId, moving: false, ids: selected.has(id) ? new Set(selected) : new Set([id]) };
  });

  window.addEventListener("pointermove", e => {
    if (!drag || e.pointerId !== drag.pointer) return;
    if (!drag.moving) {
      if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 6) return;
      drag.moving = true;
      list.classList.add("pde-dragging");
      drag.ids.forEach(id => tiles.get(id)?.classList.add("pde-thumb-dragging"));
      scrollTimer = window.setInterval(autoScroll, 16);
    }
    drag.x = e.clientX; drag.y = e.clientY;
    drag.to = markDrop(drag.x, drag.y) ?? drag.to;
  });

  function autoScroll() {
    if (!drag) return;
    const box = list.getBoundingClientRect();
    const speed = drag.y < box.top + 40 ? -10 : drag.y > box.bottom - 40 ? 10 : 0;
    if (speed) { list.scrollTop += speed; drag.to = markDrop(drag.x, drag.y) ?? drag.to; }
  }

  /** Show where a drop would land. Returns that position. */
  function markDrop(x: number, y: number) {
    const area = list.getBoundingClientRect();
    const tile = tileAt(document.elementFromPoint(area.left + area.width / 2, Math.max(area.top + 1, Math.min(area.bottom - 1, y))));
    if (!tile || !list.contains(tile) || x < area.left - 80 || x > area.right + 80) return undefined;
    clearMarker();
    const box = tile.getBoundingClientRect(), after = y > box.top + box.height / 2;
    tile.classList.add(after ? "pde-thumb-drop-below" : "pde-thumb-drop-above");
    return at(idOf(tile)) + (after ? 1 : 0);
  }

  function clearMarker() {
    list.querySelectorAll(".pde-thumb-drop-above, .pde-thumb-drop-below").forEach(t => t.classList.remove("pde-thumb-drop-above", "pde-thumb-drop-below"));
  }

  function endDrag(e: PointerEvent, drop: boolean) {
    if (!drag || e.pointerId !== drag.pointer) return;
    const { moving, ids, to } = drag;
    drag = null;
    if (!moving) return;
    window.clearInterval(scrollTimer);
    clearMarker();
    list.classList.remove("pde-dragging");
    ids.forEach(id => tiles.get(id)?.classList.remove("pde-thumb-dragging"));
    suppressClick = true;
    if (drop && to !== undefined) moveTo(ids, to);
  }
  window.addEventListener("pointerup", e => endDrag(e, true));
  window.addEventListener("pointercancel", e => endDrag(e, false));

  /* Files dropped on the list land where the marker is. */
  let dropAt: number | undefined;
  list.addEventListener("dragover", e => { dropAt = markDrop(e.clientX, e.clientY) ?? dropAt; });
  list.addEventListener("dragleave", e => { if (!list.contains(e.relatedTarget as Node | null)) { clearMarker(); dropAt = undefined; } });
  list.addEventListener("drop", e => {
    e.preventDefault();
    e.stopPropagation();
    clearMarker();
    const dropped = [...(e.dataTransfer?.files ?? [])];
    if (dropped.length) host.add(dropped, dropAt ?? "end");
    dropAt = undefined;
  });

  /* ── Watermark ── */
  const field = (name: string) => el<HTMLInputElement>(`pde-mark-${name}`);
  function readStamp(): Stamp {
    return {
      text: field("text").value, pages: field("pages").value, color: field("color").value,
      size: Number(field("size").value), opacity: Number(field("opacity").value) / 100, diagonal: field("diagonal").checked,
    };
  }
  function fillStamp() {
    const stamp = host.stamp();
    if (!stamp) { markPanel.hidden = true; return; }
    if (markPanel.contains(document.activeElement)) return;
    for (const key of ["text", "pages", "color"] as const) field(key).value = stamp[key];
    field("size").value = String(stamp.size);
    field("opacity").value = String(Math.round(stamp.opacity * 100));
    field("diagonal").checked = stamp.diagonal;
  }
  markPanel.addEventListener("input", () => host.setStamp(readStamp()));
  el("pde-mark-done").addEventListener("click", () => { markPanel.hidden = true; });
  el("pde-mark-remove").addEventListener("click", () => { host.setStamp(null); markPanel.hidden = true; });

  return {
    /** The page list, the watermark or a page's look changed. */
    refresh() { refresh(); fillStamp(); },
    /** Another page is shown now. */
    showCurrent() {
      const id = host.currentId();
      if (selected.size < 2) { selected.clear(); selected.add(id); anchorId = id; }
      refreshSelection();
      reveal(id);
    },
    reset() {
      for (const tile of tiles.values()) { observer.unobserve(tile); dropThumb(tile); }
      tiles.clear();
      selected.clear();
      list.replaceChildren();
      files.replaceChildren();
      markPanel.hidden = true;
      toggleDrawer(false);
    },
  };
}
