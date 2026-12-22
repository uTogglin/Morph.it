/**
 * The page list of the PDF editor: thumbnails, choosing, reordering, turning, copying,
 * deleting and adding pages. The editor owns the document and its undo history; this
 * module shows it and asks for changes through PanelHost.
 */
import { cleanWatermarkText, measureWatermark, parsePageRange, watermarkFontSize, type PageInfo, type Watermark } from "./pdf-pages.ts";
import type { FontChoice } from "./pdf-fonts.ts";
import { closeMenu, menuItem, openMenu } from "./pdf-editor-menu.ts";
import { esc, icon, phone } from "./pdf-editor-ui.ts";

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

export type PageAct = "left" | "right" | "up" | "down" | "copy" | "take" | "delete";
export const PAGE_ACTS: [PageAct, Parameters<typeof icon>[0], name: string, short: string, keys: string][] = [
  ["left", "turnl", "Turn left", "Turn left", "Shift R"], ["right", "turnr", "Turn right", "Turn right", "R"],
  ["up", "mup", "Move up", "Move up", "Shift ↑"], ["down", "mdn", "Move down", "Move down", "Shift ↓"],
  ["copy", "copy", "Copy", "Copy", ""], ["take", "take", "Take out as a new PDF", "Take out", ""], ["delete", "bin", "Delete", "Delete", "Del"],
];

export interface PanelHost {
  sources: () => Source[];
  pages: () => Page[];
  currentId: () => number;
  stamp: () => Stamp | null;
  stamped: () => Set<number>;
  show: (id: number) => void;
  /** Replace the page list as one undoable step. `show` is the page to go to. */
  change: (next: Page[], message: string, show?: number) => void;
  /** New pages with the same content, for these */
  copy: (pages: Page[]) => Page[];
  /** Choose pages of another PDF, or pictures */
  addFiles: (kind: "pdf" | "pictures", place: Place) => void;
  drop: (files: File[], place: Place) => void;
  /** `at` is the position of the new page. */
  addBlank: (at: number) => void;
  extract: (pages: Page[]) => void;
  /** Other entries of the menu of the whole file */
  menu: (what: string) => void;
  /** Another set of pages is chosen */
  chosen: () => void;
  fail: (message: string) => void;
  /** Changes whenever the page's thumbnail would look different. */
  look: (page: Page) => string;
  draw: (page: Page, canvas: HTMLCanvasElement, width: number) => Promise<void>;
}

export const plural = (n: number) => `${n} page${n === 1 ? "" : "s"}`;

/** Displayed size of a page, in points. */
export function pageSize(source: Source, { index, rotate }: Page): PageInfo {
  const { width, height } = source.pages[index];
  return rotate % 180 ? { width: height, height: width } : { width, height };
}

/** Positions of the pages that get the watermark. Throws on a bad range. */
export const stampedPages = (stamp: Stamp | null, total: number) => new Set(
  !stamp || !cleanWatermarkText(stamp.text) ? [] : stamp.pages.trim() ? parsePageRange(stamp.pages, total) : Array(total).keys());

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
  const editor = el("pde-editor"), shelf = el("pde-shelf"), list = el("pde-thumbnails"), title = el("pde-shelf-title"), acts = el("pde-page-acts");

  const selected = new Set<number>();
  let anchorId = 0;
  const tiles = new Map<number, HTMLElement>();
  const at = (id: number) => host.pages().findIndex(p => p.id === id);
  const picked = () => host.pages().filter(p => selected.has(p.id));

  // ── The list as a sheet on phones ──
  function toggleSheet(on: boolean) {
    if (editor.classList.contains("shelfopen") === on) return;
    editor.classList.toggle("shelfopen", on);
    if (on) { reveal(host.currentId()); void drawThumbs(); el("pde-shelf-close").focus({ preventScroll: true }); return; }
    if (selected.size > 1) only(host.currentId());
    editor.querySelector<HTMLElement>("[data-do=pages]")?.focus({ preventScroll: true });
  }

  // ── What can be done with the chosen pages ──
  function cant(act: PageAct): boolean {
    const pages = host.pages(), n = selected.size;
    return act === "delete" ? n >= pages.length : act === "up" ? pages.slice(0, n).every(p => selected.has(p.id))
      : act === "down" ? pages.slice(-n).every(p => selected.has(p.id)) : false;
  }

  function act(what: PageAct) {
    if (cant(what)) { if (what === "delete") host.fail("A PDF needs at least one page, so the last ones can’t be deleted."); return; }
    const pages = host.pages(), n = selected.size, ids = new Set(selected);
    if (what === "left" || what === "right") {
      host.change(pages.map(p => ids.has(p.id) ? { ...p, rotate: (p.rotate + (what === "left" ? 270 : 90)) % 360 } : p), `Turned ${plural(n)} ${what}.`);
    } else if (what === "delete") {
      const had = list.contains(document.activeElement);
      selected.clear();
      host.change(pages.filter(p => !ids.has(p.id)), `Deleted ${plural(n)}.`);
      if (had) tiles.get(host.currentId())?.focus();
    } else if (what === "copy") {
      const last = Math.max(...pages.map((p, i) => ids.has(p.id) ? i : -1)), made = host.copy(picked());
      selected.clear();
      made.forEach(p => selected.add(p.id));
      host.change([...pages.slice(0, last + 1), ...made, ...pages.slice(last + 1)], `Copied ${plural(n)}.`, made[0].id);
    } else if (what === "take") host.extract(picked());
    else nudge(ids, what === "up" ? -1 : 1);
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
    host.change(next, ids.size === 1 ? `Moved. It is now page ${place}.` : `Moved ${plural(ids.size)}. The first is now page ${place}.`);
  }

  /** Choose pages by numbers. Gives back what is wrong with them. */
  function chooseRange(text: string): string {
    const pages = host.pages();
    try {
      const wanted = parsePageRange(text, pages.length);
      selected.clear();
      wanted.forEach(i => selected.add(pages[i].id));
      refreshSelection();
      reveal(pages[wanted[0]].id);
      return "";
    } catch (err: any) { return err.message; }
  }

  function chooseAll() { host.pages().forEach(p => selected.add(p.id)); refreshSelection(); }
  function only(id: number) { selected.clear(); selected.add(id); anchorId = id; refreshSelection(); }

  // ── Menus ──
  function pageMenu(button: HTMLElement) {
    const id = idOf(tileAt(button)!);
    if (!selected.has(id) || selected.size < 2) choose(id, false, false);
    const small = phone.matches, tile = tiles.get(id)!.getBoundingClientRect(), box = shelf.getBoundingClientRect(), high = PAGE_ACTS.length * 44 + 24;
    openMenu(shelf, PAGE_ACTS.map(([what, name, text, , keys]) => menuItem(what, name, text, small ? "" : keys, cant(what))).join(""), {
      opener: button, style: `width:290px;${small ? "right:12px" : "left:20px"};top:${Math.max(8, Math.min(tile.bottom - box.top - (small ? 20 : 4), box.height - high - 10))}px`,
      onClick: what => act(what as PageAct),
    });
  }

  function fileMenu(button: HTMLElement) {
    const pages = host.pages(), sources = host.sources(), small = phone.matches, shown = filesOf();
    const inBar = !!button.closest(".mrow"), holder = inBar ? editor : shelf;
    const files = shown.length < 2 ? "" : `<hr><h3>All pages from one file</h3>${shown.map((source, i) => {
      const { name } = sources[source], n = pages.filter(p => p.source === source).length;
      return `<div class="file"><button type="button" class="r" data-menu="file" data-source="${source}" title="${esc(name)}"><em>${esc(name)}</em><span>${n}</span></button>` +
        (i ? `<button type="button" class="ib" data-menu="before" data-source="${source}" aria-label="Move ${esc(name)} before ${esc(sources[shown[i - 1]].name)}" title="Move before ${esc(sources[shown[i - 1]].name)}">${icon("mup")}</button>` : "") +
        `<button type="button" class="ib" data-menu="remove" data-source="${source}" aria-label="Remove all pages of ${esc(name)}" title="Remove its pages">${icon("x")}</button></div>`;
    }).join("")}`;
    const menu = openMenu(holder, `<form class="fld"><label for="pde-range">Choose pages</label><div class="st-key"><input type="text" id="pde-range" placeholder="1-3, 7, 10-" autocomplete="off"><button type="submit">Choose</button></div><p class="wrong" role="alert" hidden></p></form>` +
      menuItem("all", "pages", "All pages", small ? "" : "Ctrl A") + files + "<hr>" + menuItem("fonts", "aa", "Replace fonts") + menuItem("pictures", "image", "Save the pictures in it") +
      (small ? "" : menuItem("keys", "keys", "Keyboard shortcuts")) + menuItem("close", "x", "Close this PDF"), {
      opener: button, className: "long", style: small ? `right:12px;top:${inBar ? 54 : 56}px` : "left:0;top:68px;width:290px",
      onClick: (what, target) => {
        const source = Number(target.dataset.source), own = pages.filter(p => p.source === source), ids = new Set(own.map(p => p.id));
        if (what === "all") { if (small) toggleSheet(true); chooseAll(); }
        else if (what === "file" || what === "remove") {
          if (small && what === "file") toggleSheet(true);
          selected.clear();
          ids.forEach(id => selected.add(id));
          if (what === "remove") act("delete"); else { refreshSelection(); reveal(own[0].id); }
        } else if (what === "before") moveTo(ids, pages.findIndex(p => p.source === shown[shown.indexOf(source) - 1]));
        else host.menu(what);
      },
    });
    menu.querySelector("form")!.addEventListener("submit", e => {
      e.preventDefault();
      const wrong = menu.querySelector<HTMLElement>(".wrong")!, input = menu.querySelector("input")!;
      wrong.textContent = chooseRange(input.value);
      wrong.hidden = !wrong.textContent;
      input.setAttribute("aria-invalid", String(!wrong.hidden));
      if (wrong.hidden) { closeMenu(true); if (small) toggleSheet(true); }
    });
  }
  /** Sources that are files of their own, in the order of their first pages */
  const filesOf = () => [...new Set(host.pages().map(p => p.source))].filter(s => !host.sources()[s].made);

  let where: Place = "end";
  const insertAt = () => where === "start" ? 0 : where === "after" ? at(host.currentId()) + 1 : host.pages().length;
  function addMenu(button: HTMLElement) {
    const holder = button.closest<HTMLElement>(".adds")!;
    where = "end";
    const menu = openMenu(holder, menuItem("pdf", "pdf", "Another PDF") + menuItem("pictures", "image", "Pictures as pages") + menuItem("blank", "blank", "A blank page") +
      `<div class="fld"><label for="pde-add-where">Where</label><div class="st-sel"><select id="pde-add-where"><option value="after">After page ${at(host.currentId()) + 1}</option><option value="start">At the start</option><option value="end" selected>At the end</option></select>${icon("chev")}</div></div>`, {
      opener: button, style: "left:0;bottom:62px;width:260px",
      onClick: what => { if (what === "blank") host.addBlank(insertAt()); else host.addFiles(what as "pdf", where); },
    });
    menu.querySelector("select")!.addEventListener("change", e => { where = (e.target as HTMLSelectElement).value as Place; });
  }

  acts.addEventListener("click", e => {
    const what = (e.target as HTMLElement).closest<HTMLElement>("[data-act]")?.dataset.act;
    if (what) act(what as PageAct);
  });

  // ── Showing the list ──
  const wide = () => parseFloat(getComputedStyle(list.firstElementChild ?? list).getPropertyValue("--w")) || 196;

  function refresh() {
    const pages = host.pages(), sources = host.sources(), current = host.currentId();
    const live = new Set(pages.map(p => p.id));
    for (const id of [...selected]) if (!live.has(id)) selected.delete(id);
    if (!selected.size && live.has(current)) selected.add(current);
    for (const [id, tile] of tiles) if (!live.has(id)) { observer.unobserve(tile); dropThumb(tile); tiles.delete(id); }

    const several = new Set(pages.map(p => p.source)).size > 1, stamped = host.stamped();
    const focused = document.activeElement;
    const order = pages.map((page, i) => {
      let tile = tiles.get(page.id);
      if (!tile) {
        tiles.set(page.id, tile = makeTile(page.id));
        observer.observe(tile);
      }
      const source = sources[page.source], size = pageSize(source, page);
      // As wide as the list, but no taller than a page one and a half times that
      const fit = Math.min(1, 1.5 * size.width / size.height), paper = tile.querySelector<HTMLElement>(".paper")!;
      paper.style.setProperty("--fit", String(fit));
      paper.style.setProperty("--shape", `${size.width} / ${size.height}`);
      tile.dataset.fit = String(fit);
      const mark = tile.querySelector<HTMLElement>(".stamp")!;
      showStamp(mark, stamped.has(i) ? host.stamp() : null, size, 196 * fit / size.width);
      if (!mark.hidden) mark.style.fontSize = `calc(var(--w) * ${(parseFloat(mark.style.fontSize) / 196).toFixed(5)})`;
      const from = source.made ? source.name : `${source.name}, page ${page.index + 1}`;
      tile.dataset.page = String(i + 1);
      tile.title = from;
      tile.setAttribute("aria-label", `Page ${i + 1} of ${pages.length}, from ${from}${page.rotate ? `, turned ${page.rotate} degrees` : ""}`);
      tile.querySelector(".cap > div")!.innerHTML = `${i + 1}${several ? `<small>${esc(source.name.replace(/\.pdf$/i, ""))}</small>` : ""}`;
      tile.querySelector(".cap .ib")!.setAttribute("aria-label", `More for page ${i + 1}`);
      if (tile.dataset.look !== undefined && tile.dataset.look !== host.look(page)) wanted.add(tile);
      return tile;
    });
    if (order.length !== list.children.length || order.some((tile, i) => tile !== list.children[i])) {
      const top = list.scrollTop;
      list.replaceChildren(...order);
      list.scrollTop = top;
      if (focused instanceof HTMLElement && list.contains(focused)) focused.focus({ preventScroll: true });
    }
    refreshSelection();
    void drawThumbs();
  }

  function makeTile(id: number) {
    const tile = document.createElement("div");
    tile.className = "tn pde-thumb";
    tile.setAttribute("role", "option");
    tile.dataset.id = String(id);
    tile.innerHTML = `<span class="paper"><span class="stamp" hidden></span></span><span class="ck" title="Choose" aria-hidden="true">${icon("ok")}</span>` +
      `<div class="cap"><div></div><button type="button" class="ib" tabindex="-1" aria-haspopup="true">${icon("dots")}</button></div><span class="grip" aria-hidden="true">${icon("grip")}</span>`;
    return tile;
  }

  function refreshSelection() {
    const pages = host.pages(), n = selected.size, current = host.currentId();
    for (const [id, tile] of tiles) {
      tile.setAttribute("aria-selected", String(selected.has(id)));
      tile.classList.toggle("cur", id === current);
      tile.classList.toggle("pick", n > 1 && selected.has(id));
      tile.tabIndex = id === current ? 0 : -1;
    }
    shelf.classList.toggle("several", n > 1);
    const name = host.sources()[pages[0]?.source]?.name ?? "";
    title.textContent = phone.matches ? n > 1 ? `${n} of ${pages.length} chosen` : plural(pages.length) : name;
    title.title = name;
    for (const h of editor.querySelectorAll(".fname")) h.textContent = name;
    acts.innerHTML = PAGE_ACTS.map(([what, i, , short]) => `<button type="button" data-act="${what}"${cant(what) ? " disabled" : ""}>${icon(i)}${short}</button>`).join("");
    host.chosen();
  }
  phone.addEventListener("change", () => { if (host.pages().length) refresh(); });

  function reveal(id: number) {
    const tile = tiles.get(id);
    if (!tile) return;
    const top = tile.offsetTop, end = top + tile.offsetHeight;
    if (top < list.scrollTop || end > list.scrollTop + list.clientHeight) list.scrollTop = top - 20;
  }

  // ── Thumbnails: drawn when near the visible part of the list, freed when far from it ──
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
        await host.draw(page, canvas, Math.max(60, wide() * Number(tile.dataset.fit)));
      } catch (err) {
        if (tile.isConnected) console.warn("[PDF Editor] Preview failed:", err);
      }
      const old = tile.querySelector("canvas");
      // It may have been removed or scrolled far away in the meantime.
      if (tile.isConnected && tile.dataset.look === look) {
        tile.querySelector(".paper")!.prepend(canvas);
        if (old) { old.width = old.height = 0; old.remove(); }
      } else canvas.width = canvas.height = 0;
    }
    drawing = false;

    function next() { return wanted.values().next().value as HTMLElement | undefined; }
  }

  // ── Choosing ──
  const tileAt = (target: EventTarget | null) => (target as HTMLElement | null)?.closest?.<HTMLElement>(".tn") ?? null;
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
      host.show(id);
    }
    refreshSelection();
  }

  let suppressClick = false;
  list.addEventListener("click", e => {
    if (suppressClick) { suppressClick = false; return; }
    const target = e.target as HTMLElement, tile = tileAt(target);
    if (!tile) return;
    const more = target.closest<HTMLElement>(".cap .ib");
    if (more) { pageMenu(more); return; }
    choose(idOf(tile), !!target.closest(".ck") || e.ctrlKey || e.metaKey, e.shiftKey);
    tile.focus({ preventScroll: true });
  });

  list.addEventListener("keydown", e => {
    const tile = tileAt(e.target), pages = host.pages();
    if (!tile || e.target !== tile || e.altKey) return;
    const id = idOf(tile), from = at(id), key = e.key.toLowerCase();
    if (e.ctrlKey || e.metaKey) {
      if (key === "a") { e.preventDefault(); chooseAll(); }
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
    else if (key === "delete" || key === "backspace") { if (!selected.has(id)) choose(id, false, false); act("delete"); }
    else if (key === "r") act(e.shiftKey ? "left" : "right");
    else return;
    e.preventDefault();
    e.stopPropagation(); // Delete also works on the document
  });

  // ── Dragging: pointer events, so it works with mouse, pen and touch ──
  let drag: { id: number; x: number; y: number; dx: number; dy: number; pointer: number; ids: Set<number>; ghost?: HTMLElement; to?: number } | null = null;
  let scrollTimer = 0;
  const hole = document.createElement("div");
  hole.className = "hole";

  list.addEventListener("pointerdown", e => {
    const tile = tileAt(e.target), target = e.target as HTMLElement;
    suppressClick = false;
    if (!tile || drag || e.button !== 0 || target.closest("button")) return;
    // A finger on the page itself scrolls the list; the grip is what drags.
    if (e.pointerType !== "mouse" && !target.closest(".grip")) return;
    const id = idOf(tile), box = tile.getBoundingClientRect();
    drag = { id, x: e.clientX, y: e.clientY, dx: phone.matches ? 20 : e.clientX - box.left, dy: e.clientY - box.top, pointer: e.pointerId, ids: selected.has(id) ? new Set(selected) : new Set([id]) };
  });

  window.addEventListener("pointermove", e => {
    if (!drag || e.pointerId !== drag.pointer) return;
    if (!drag.ghost && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 6) return;
    drag.x = e.clientX;
    drag.y = e.clientY;
    if (!drag.ghost) lift();
    carry();
  });

  function lift() {
    const { id, ids } = drag!, tile = tiles.get(id)!, ghost = tile.cloneNode(true) as HTMLElement, from = tile.querySelector("canvas"), to = ghost.querySelector("canvas");
    if (from && to) to.getContext("2d")!.drawImage(from, 0, 0);
    ghost.classList.add("ghost");
    ghost.classList.remove("cur", "pick");
    ghost.style.width = `${phone.matches ? 170 : tile.offsetWidth}px`;
    if (ids.size > 1) ghost.insertAdjacentHTML("beforeend", `<b>${ids.size}</b>`);
    editor.append(ghost);
    drag!.ghost = ghost;
    ids.forEach(i => tiles.get(i)?.classList.add("lift"));
    scrollTimer = window.setInterval(() => {
      const box = list.getBoundingClientRect(), speed = drag!.y < box.top + 40 ? -10 : drag!.y > box.bottom - 40 ? 10 : 0;
      if (speed) { list.scrollTop += speed; carry(); }
    }, 16);
  }

  function carry() {
    const { ghost, ids, x, y, dx, dy } = drag!, box = editor.getBoundingClientRect();
    // Fixed inside an element that may be transformed or scrolled
    ghost!.style.left = `${x - dx}px`;
    ghost!.style.top = `${y - dy}px`;
    const to = position(x, y, box);
    if (to === undefined || to === drag!.to) return;
    drag!.to = to;
    markDrop(to, `Page ${host.pages().slice(0, to).filter(p => !ids.has(p.id)).length + 1}`);
  }

  /** Where in the list a drop at this point would land */
  function position(x: number, y: number, _box?: DOMRect): number | undefined {
    const area = list.getBoundingClientRect();
    if (x < area.left - 80 || x > area.right + 80) return undefined;
    // The gap that marks the place pushes the pages after it down
    const gap = hole.isConnected ? hole.offsetHeight + parseFloat(getComputedStyle(list).rowGap || "0") : 0, holeTop = hole.isConnected ? hole.getBoundingClientRect().top : Infinity;
    let to = 0;
    host.pages().forEach((page, i) => {
      const box = tiles.get(page.id)!.getBoundingClientRect();
      if (y > box.top - (box.top > holeTop ? gap : 0) + box.height / 2) to = i + 1;
    });
    return to;
  }

  function markDrop(to: number, text: string) {
    hole.textContent = text;
    list.insertBefore(hole, tiles.get(host.pages()[to]?.id) ?? null);
  }

  function endDrag(e: PointerEvent, drop: boolean) {
    if (!drag || e.pointerId !== drag.pointer) return;
    const { ghost, ids, to } = drag;
    drag = null;
    if (!ghost) return;
    window.clearInterval(scrollTimer);
    ghost.remove();
    hole.remove();
    ids.forEach(id => tiles.get(id)?.classList.remove("lift"));
    suppressClick = true;
    setTimeout(() => { suppressClick = false; });
    if (drop && to !== undefined) moveTo(ids, to);
  }
  window.addEventListener("pointerup", e => endDrag(e, true));
  window.addEventListener("pointercancel", e => endDrag(e, false));

  /* Files dropped on the list land where the gap is. */
  let dropAt: number | undefined;
  list.addEventListener("dragover", e => {
    if (!e.dataTransfer?.types.includes("Files")) return;
    e.preventDefault();
    const to = position(e.clientX, e.clientY);
    if (to === undefined || to === dropAt) return;
    dropAt = to;
    markDrop(to, "Drop here");
  });
  list.addEventListener("dragleave", e => { if (!list.contains(e.relatedTarget as Node | null)) { hole.remove(); dropAt = undefined; } });
  list.addEventListener("drop", e => {
    e.preventDefault();
    e.stopPropagation(); // the site takes files dropped elsewhere
    hole.remove();
    const files = [...(e.dataTransfer?.files ?? [])], to = dropAt ?? "end";
    dropAt = undefined;
    if (files.length) host.drop(files, to);
  });

  return {
    refresh, act, cant, chooseRange, chooseAll, addMenu, fileMenu, toggleSheet,
    picked,
    several: () => selected.size > 1,
    /** Only the page on screen stays chosen. */
    clear: () => only(host.currentId()),
    /** Another page is shown now. */
    showCurrent() {
      const id = host.currentId();
      if (selected.size < 2) { selected.clear(); selected.add(id); anchorId = id; }
      refreshSelection();
      reveal(id);
    },
    sheetOpen: () => editor.classList.contains("shelfopen"),
    reset() {
      for (const tile of tiles.values()) { observer.unobserve(tile); dropThumb(tile); }
      tiles.clear();
      selected.clear();
      list.replaceChildren();
      editor.classList.remove("shelfopen");
    },
  };
}
