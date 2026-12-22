import type { PDFDocumentProxy } from "pdfjs-dist";
import { openPdf } from "./utils/pdfjs.ts";
import {
  buildPdf, cleanWatermarkText, inspectPdf, lockedMessage, measureWatermark, parsePageRange,
  PdfFileError, watermarkFontSize, type PageInfo,
} from "./pdf-pages.ts";
import "./pdf-pages-tool.css";

interface Source { name: string; bytes: Uint8Array; pages: PageInfo[]; }
interface Item { id: number; source: number; index: number; rotate: number; }

/** Longest side of a thumbnail, in CSS pixels. Matches --pdp-thumb in the stylesheet. */
const THUMB = 140;
const MAX_OPEN_DOCS = 3;

export function initPdfPagesTool() {
  const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const page = el("pdf-pages-page");
  const upload = el("pdp-upload"), workspace = el("pdp-workspace"), grid = el("pdp-grid"), scroller = el("pdp-scroll");
  const fileInput = el<HTMLInputElement>("pdp-file-input");
  const filesRow = el("pdp-files"), status = el("pdp-status"), errorBox = el("pdp-error"), count = el("pdp-count");
  const rangeInput = el<HTMLInputElement>("pdp-range");
  const undoBtn = el<HTMLButtonElement>("pdp-undo"), selectAllBtn = el<HTMLButtonElement>("pdp-select-all");
  const extractBtn = el<HTMLButtonElement>("pdp-extract"), saveBtn = el<HTMLButtonElement>("pdp-save");
  const markBtn = el<HTMLButtonElement>("pdp-mark-toggle"), markPanel = el("pdp-mark");
  const markText = el<HTMLInputElement>("pdp-mark-text"), markPages = el<HTMLInputElement>("pdp-mark-pages");
  const markColor = el<HTMLInputElement>("pdp-mark-color"), markSize = el<HTMLInputElement>("pdp-mark-size");
  const markOpacity = el<HTMLInputElement>("pdp-mark-opacity"), markDiagonal = el<HTMLInputElement>("pdp-mark-diagonal");
  const selectionButtons = [...page.querySelectorAll<HTMLButtonElement>("[data-pdp]")];

  let sources: Source[] = [];
  let items: Item[] = [];
  /** Source indices in the order their pages were last arranged. */
  let fileOrder: number[] = [];
  let history: { items: Item[]; fileOrder: number[] }[] = [];
  let nextId = 1;
  let busy = false;
  let focusId = 0;
  let anchorId = 0;
  const selected = new Set<number>();
  const tiles = new Map<number, HTMLElement>();

  /* ── Messages ── */
  const say = (message: string) => { status.textContent = message; };
  const fail = (message: string) => { errorBox.textContent = message; errorBox.hidden = !message; };
  const plural = (n: number) => `${n} page${n === 1 ? "" : "s"}`;

  function setBusy(on: boolean) {
    busy = on;
    page.setAttribute("aria-busy", String(on));
    refreshControls();
  }

  /* ── Adding files ── */
  el("pdp-drop-area").addEventListener("click", () => fileInput.click());
  el("pdp-add").addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", () => {
    const files = [...(fileInput.files ?? [])];
    fileInput.value = "";
    void addFiles(files);
  });
  const isFileDrag = (e: DragEvent) => !!e.dataTransfer?.types.includes("Files");
  page.addEventListener("dragover", e => { if (isFileDrag(e)) { e.preventDefault(); page.classList.add("drag-over"); } });
  page.addEventListener("dragleave", e => { if (!page.contains(e.relatedTarget as Node | null)) page.classList.remove("drag-over"); });
  page.addEventListener("drop", e => {
    e.preventDefault();
    page.classList.remove("drag-over");
    void addFiles([...(e.dataTransfer?.files ?? [])]);
  });

  async function addFiles(files: File[]) {
    if (busy || !files.length) return;
    setBusy(true);
    fail("");
    const problems: string[] = [];
    const added: Item[] = [];
    const addedSources: number[] = [];
    let signed = false;
    for (const file of files) {
      say(`Reading ${file.name}…`);
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const info = await readPdf(bytes, file.name);
        signed ||= info.signed;
        const source = sources.push({ name: file.name, bytes, pages: info.pages }) - 1;
        addedSources.push(source);
        info.pages.forEach((_, index) => added.push({ id: nextId++, source, index, rotate: 0 }));
      } catch (err) {
        console.warn("[PDF Pages] Could not add file:", err);
        problems.push(err instanceof PdfFileError ? err.message : `"${file.name}" couldn't be read. It may be damaged, or not a PDF.`);
      }
    }
    if (added.length) {
      if (items.length) remember();
      items = [...items, ...added];
      fileOrder = [...fileOrder, ...addedSources];
      upload.hidden = true;
      workspace.hidden = false;
      render();
      say(`Added ${plural(added.length)}.${signed ? " A digital signature was found; it won't carry over to the new file." : ""}`);
    } else say("");
    setBusy(false);
    fail(problems.join(" "));
  }

  /** Both PDF libraries have to agree on a file before it is accepted. */
  async function readPdf(bytes: Uint8Array, name: string) {
    let doc: PDFDocumentProxy;
    try {
      doc = await openPdf(bytes);
    } catch (err: any) {
      if (err?.name === "PasswordException") throw new PdfFileError(lockedMessage(name));
      throw err;
    }
    const total = doc.numPages;
    await doc.loadingTask.destroy();
    const info = await inspectPdf(bytes, name);
    if (info.pages.length !== total) throw new PdfFileError(`"${name}" is damaged: its pages can't be counted reliably.`);
    return info;
  }

  /* ── Changing the page list ── */
  function remember() {
    history.push({ items, fileOrder });
    if (history.length > 50) history.shift();
  }

  function change(next: Item[], message: string, order = fileOrder) {
    remember();
    items = next;
    fileOrder = order;
    render();
    say(message);
  }

  function undo() {
    const last = history.pop();
    if (!last) return;
    ({ items, fileOrder } = last);
    render();
    say("Undone.");
  }

  function clearAll() {
    sources = []; items = []; fileOrder = []; history = [];
    selected.clear();
    closeDocs();
    render();
    workspace.hidden = true;
    upload.hidden = false;
    fail(""); say("");
    el("pdp-drop-area").focus();
  }

  const picked = () => items.filter(i => selected.has(i.id));

  function rotate(by: number) {
    const n = picked().length;
    change(items.map(i => selected.has(i.id) ? { ...i, rotate: (i.rotate + by + 360) % 360 } : i),
      `Rotated ${plural(n)} ${by > 0 ? "right" : "left"}.`);
  }

  function remove() {
    const n = picked().length;
    const at = items.findIndex(i => selected.has(i.id));
    const next = items.filter(i => !selected.has(i.id));
    focusId = (next[at] ?? next[next.length - 1])?.id ?? 0;
    const hadFocus = grid.contains(document.activeElement);
    selected.clear();
    change(next, `Deleted ${plural(n)}. Undo brings ${n === 1 ? "it" : "them"} back.`);
    if (hadFocus) tiles.get(focusId)?.focus();
  }

  /** Move pages one place earlier or later, keeping gaps between them. */
  function nudge(ids: Set<number>, step: -1 | 1) {
    const next = [...items];
    const start = step < 0 ? 0 : next.length - 1;
    for (let i = start; next[i]; i -= step) {
      const other = next[i + step];
      if (ids.has(next[i].id) && other && !ids.has(other.id)) [next[i], next[i + step]] = [other, next[i]];
    }
    finishMove(next, ids);
  }

  /** Move pages together so they land before `beforeId`, or at the end when it is null. */
  function moveBefore(ids: Set<number>, beforeId: number | null) {
    let at = beforeId === null ? items.length : items.findIndex(i => i.id === beforeId);
    while (items[at] && ids.has(items[at].id)) at++;
    const free = (i: Item) => !ids.has(i.id);
    finishMove([...items.slice(0, at).filter(free), ...items.filter(i => ids.has(i.id)), ...items.slice(at).filter(free)], ids);
  }

  function finishMove(next: Item[], ids: Set<number>) {
    if (next.every((item, i) => item === items[i])) return;
    const place = next.findIndex(i => ids.has(i.id)) + 1;
    change(next, ids.size === 1 ? `Moved to position ${place} of ${next.length}.` : `Moved ${plural(ids.size)}; the first is now page ${place}.`);
  }

  function moveFile(position: number, step: number) {
    const shown = shownFiles();
    [shown[position], shown[position + step]] = [shown[position + step], shown[position]];
    const rank = new Map(shown.map((s, i) => [s, i]));
    change([...items].sort((a, b) => rank.get(a.source)! - rank.get(b.source)!), "Files reordered.", shown);
  }

  const shownFiles = () => {
    const present = new Set(items.map(i => i.source));
    return fileOrder.filter(s => present.has(s));
  };

  /* ── Rendering ── */
  function render() {
    const live = new Set(items.map(i => i.id));
    for (const id of [...selected]) if (!live.has(id)) selected.delete(id);
    for (const [id, tile] of tiles) if (!live.has(id)) { observer.unobserve(tile); dropThumb(tile); tiles.delete(id); }
    if (!live.has(focusId)) focusId = items[0]?.id ?? 0;

    const focused = document.activeElement;
    const several = shownFiles().length > 1;
    grid.replaceChildren(...items.map((item, i) => {
      let tile = tiles.get(item.id);
      if (!tile) {
        tile = makeTile(item);
        tiles.set(item.id, tile);
        observer.observe(tile);
      }
      const info = sources[item.source].pages[item.index];
      const [w, h] = item.rotate % 180 ? [info.height, info.width] : [info.width, info.height];
      const scale = THUMB / Math.max(w, h);
      const paper = tile.querySelector<HTMLElement>(".pdp-paper")!;
      paper.style.width = `${w * scale}px`;
      paper.style.height = `${h * scale}px`;
      tile.style.setProperty("--pdp-turn", `${item.rotate}deg`);
      tile.style.setProperty("--pdp-long", `${info.width * scale}px`);
      tile.querySelector(".pdp-num")!.textContent = String(i + 1);
      const from = `${sources[item.source].name}, page ${item.index + 1}`;
      tile.querySelector(".pdp-from")!.textContent = several ? `${sources[item.source].name} · ${item.index + 1}` : "";
      tile.title = from;
      tile.setAttribute("aria-label", `Page ${i + 1} of ${items.length}, from ${from}${item.rotate ? `, rotated ${item.rotate} degrees` : ""}`);
      return tile;
    }));
    if (focused instanceof HTMLElement && grid.contains(focused)) focused.focus({ preventScroll: true });
    renderFiles();
    refreshSelection();
    refreshWatermark();
  }

  function makeTile(item: Item) {
    const tile = document.createElement("div");
    tile.className = "pdp-tile";
    tile.setAttribute("role", "option");
    tile.dataset.id = String(item.id);
    tile.innerHTML = `<div class="pdp-frame"><div class="pdp-paper"><span class="pdp-stamp" hidden></span></div></div>
      <span class="pdp-grip" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><circle cx="9" cy="6" r="1.8"/><circle cx="15" cy="6" r="1.8"/><circle cx="9" cy="12" r="1.8"/><circle cx="15" cy="12" r="1.8"/><circle cx="9" cy="18" r="1.8"/><circle cx="15" cy="18" r="1.8"/></svg></span>
      <span class="pdp-num"></span><span class="pdp-from"></span>`;
    return tile;
  }

  function renderFiles() {
    const shown = shownFiles();
    filesRow.hidden = shown.length < 2;
    if (filesRow.hidden) { filesRow.replaceChildren(); return; }
    filesRow.replaceChildren(...shown.map((source, position) => {
      const { name } = sources[source];
      const chip = document.createElement("div");
      chip.className = "pdp-file";
      const button = (text: string, label: string, run: () => void, disabled = false) => {
        const b = document.createElement("button");
        b.textContent = text;
        b.title = label;
        b.setAttribute("aria-label", label);
        b.disabled = disabled;
        b.addEventListener("click", () => { if (!busy) run(); });
        chip.append(b);
        return b;
      };
      button("‹", `Move ${name} earlier`, () => moveFile(position, -1), position === 0);
      const own = items.filter(i => i.source === source);
      button(`${name} (${own.length})`, `Select the pages of ${name}`, () => {
        selected.clear();
        own.forEach(i => selected.add(i.id));
        refreshSelection();
      }).className = "pdp-file-name";
      button("›", `Move ${name} later`, () => moveFile(position, 1), position === shown.length - 1);
      button("×", `Remove ${name}`, () => change(items.filter(i => i.source !== source), `Removed ${name}.`));
      return chip;
    }));
  }

  function refreshSelection() {
    for (const [id, tile] of tiles) {
      tile.setAttribute("aria-selected", String(selected.has(id)));
      tile.tabIndex = id === focusId ? 0 : -1;
    }
    refreshControls();
  }

  function refreshControls() {
    const n = selected.size;
    count.textContent = n ? `${n} of ${items.length} selected` : plural(items.length);
    selectAllBtn.textContent = n && n === items.length ? "Select none" : "Select all";
    selectionButtons.forEach(b => { b.disabled = busy || !n; });
    extractBtn.disabled = busy || !n;
    saveBtn.disabled = busy || !items.length;
    undoBtn.disabled = busy || !history.length;
    el<HTMLButtonElement>("pdp-add").disabled = el<HTMLButtonElement>("pdp-clear").disabled = busy;
  }

  /* ── Thumbnails: drawn when near the viewport, freed when far from it ── */
  const openDocs = new Map<number, Promise<PDFDocumentProxy>>();
  const wanted = new Set<HTMLElement>();
  let drawing = false;

  const observer = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      const tile = target as HTMLElement;
      if (isIntersecting) wanted.add(tile);
      else { wanted.delete(tile); dropThumb(tile); }
    }
    void drawThumbs();
  }, { root: scroller, rootMargin: "400px 0px" });

  function dropThumb(tile: HTMLElement) {
    wanted.delete(tile);
    const canvas = tile.querySelector("canvas");
    if (canvas) { canvas.width = canvas.height = 0; canvas.remove(); }
  }

  function closeDocs() {
    for (const doc of openDocs.values()) void doc.then(d => d.loadingTask.destroy(), () => {});
    openDocs.clear();
  }

  function thumbDoc(source: number) {
    const open = openDocs.get(source) ?? openPdf(sources[source].bytes);
    openDocs.delete(source); // re-insert as the most recently used
    openDocs.set(source, open);
    if (openDocs.size > MAX_OPEN_DOCS) {
      const [oldest, doc] = openDocs.entries().next().value!;
      openDocs.delete(oldest);
      void doc.then(d => d.loadingTask.destroy(), () => {});
    }
    return open;
  }

  async function drawThumbs() {
    if (drawing) return;
    drawing = true;
    for (let tile = next(); tile; tile = next()) {
      wanted.delete(tile);
      const item = items.find(i => String(i.id) === tile!.dataset.id);
      if (!item || tile.querySelector("canvas")) continue;
      const canvas = document.createElement("canvas");
      try {
        const doc = await thumbDoc(item.source);
        const pdfPage = await doc.getPage(item.index + 1);
        const base = pdfPage.getViewport({ scale: 1 });
        const density = Math.min(window.devicePixelRatio || 1, 2);
        const viewport = pdfPage.getViewport({ scale: THUMB * density / Math.max(base.width, base.height) });
        canvas.width = Math.max(1, Math.round(viewport.width));
        canvas.height = Math.max(1, Math.round(viewport.height));
        await pdfPage.render({ canvas, viewport }).promise;
        pdfPage.cleanup();
        // It may have been removed or scrolled far away in the meantime.
        if (tile.isConnected && near(tile)) tile.querySelector(".pdp-paper")!.prepend(canvas);
        else canvas.width = canvas.height = 0;
      } catch (err) {
        canvas.width = canvas.height = 0;
        if (tile.isConnected) console.warn("[PDF Pages] Preview failed:", err);
      }
    }
    drawing = false;

    function next() { return wanted.values().next().value as HTMLElement | undefined; }
    function near(tile: HTMLElement) {
      const a = tile.getBoundingClientRect(), b = scroller.getBoundingClientRect();
      return a.bottom > b.top - 400 && a.top < b.bottom + 400;
    }
  }

  /* ── Selecting ── */
  const tileAt = (target: EventTarget | null) => (target as HTMLElement | null)?.closest?.<HTMLElement>(".pdp-tile") ?? null;
  const idOf = (tile: HTMLElement) => Number(tile.dataset.id);

  function toggle(id: number, extend: boolean) {
    const from = items.findIndex(i => i.id === anchorId), to = items.findIndex(i => i.id === id);
    if (extend && from >= 0) {
      items.slice(Math.min(from, to), Math.max(from, to) + 1).forEach(i => selected.add(i.id));
    } else if (!selected.delete(id)) selected.add(id);
    anchorId = focusId = id;
    refreshSelection();
  }

  let suppressClick = false;
  grid.addEventListener("click", e => {
    if (suppressClick) { suppressClick = false; return; }
    const tile = tileAt(e.target);
    if (!tile || busy) return;
    toggle(idOf(tile), e.shiftKey);
    tile.focus({ preventScroll: true });
  });

  function selectRange() {
    try {
      const wantedPages = parsePageRange(rangeInput.value, items.length);
      selected.clear();
      wantedPages.forEach(i => selected.add(items[i].id));
      fail("");
      rangeInput.removeAttribute("aria-invalid");
      refreshSelection();
      say(`Selected ${plural(wantedPages.length)}.`);
      tiles.get(items[wantedPages[0]].id)?.scrollIntoView({ block: "nearest" });
    } catch (err: any) {
      rangeInput.setAttribute("aria-invalid", "true");
      fail(err.message);
    }
  }
  el("pdp-range-form").addEventListener("submit", e => { e.preventDefault(); if (!busy && items.length) selectRange(); });
  selectAllBtn.addEventListener("click", () => {
    const all = selected.size === items.length;
    selected.clear();
    if (!all) items.forEach(i => selected.add(i.id));
    refreshSelection();
  });

  /* ── Keyboard ── */
  grid.addEventListener("keydown", e => {
    const tile = tileAt(e.target);
    if (!tile || busy || e.ctrlKey || e.metaKey || e.altKey) return;
    const id = idOf(tile);
    const at = items.findIndex(i => i.id === id);
    const top = tile.offsetTop;
    const columns = Math.max(1, [...grid.children].filter(c => (c as HTMLElement).offsetTop === top).length);
    const target = ({
      ArrowLeft: at - 1, ArrowRight: at + 1, ArrowUp: at - columns, ArrowDown: at + columns, Home: 0, End: items.length - 1,
    } as Record<string, number>)[e.key];

    if (target !== undefined) {
      e.preventDefault();
      const to = Math.max(0, Math.min(items.length - 1, target));
      if (e.shiftKey) {
        const next = [...items];
        next.splice(to, 0, ...next.splice(at, 1));
        finishMove(next, new Set([id]));
        tile.scrollIntoView({ block: "nearest" });
      } else {
        focusId = items[to].id;
        refreshSelection();
        tiles.get(focusId)!.focus();
      }
    } else if (e.key === " " || e.key === "Enter") {
      e.preventDefault();
      toggle(id, e.shiftKey);
    } else if (e.key === "Delete" || e.key === "Backspace") {
      e.preventDefault();
      if (!selected.size) selected.add(id);
      remove();
    } else if (e.key === "r" || e.key === "R") {
      e.preventDefault();
      if (!selected.size) selected.add(id);
      rotate(e.shiftKey ? -90 : 90);
    }
  });

  /* ── Dragging: pointer events, so it works with mouse, pen and touch ── */
  let drag: { id: number; x: number; y: number; pointer: number; moving: boolean; ids: Set<number>; before: number | null | undefined } | null = null;
  let scrollTimer = 0;

  grid.addEventListener("pointerdown", e => {
    const tile = tileAt(e.target);
    suppressClick = false;
    if (!tile || busy || drag || e.button !== 0) return;
    // A finger on the page itself scrolls the list; the grip is what drags.
    if (e.pointerType !== "mouse" && !(e.target as HTMLElement).closest(".pdp-grip")) return;
    const id = idOf(tile);
    drag = { id, x: e.clientX, y: e.clientY, pointer: e.pointerId, moving: false, ids: selected.has(id) ? new Set(selected) : new Set([id]), before: undefined };
  });

  window.addEventListener("pointermove", e => {
    if (!drag || e.pointerId !== drag.pointer) return;
    if (!drag.moving) {
      if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 6) return;
      drag.moving = true;
      grid.classList.add("pdp-dragging");
      drag.ids.forEach(id => tiles.get(id)?.classList.add("pdp-lifted"));
      scrollTimer = window.setInterval(autoScroll, 16);
    }
    drag.x = e.clientX; drag.y = e.clientY;
    markDrop();
  });

  function autoScroll() {
    if (!drag) return;
    const box = scroller.getBoundingClientRect();
    const speed = drag.y < box.top + 50 ? -12 : drag.y > box.bottom - 50 ? 12 : 0;
    if (speed) { scroller.scrollTop += speed; markDrop(); }
  }

  function markDrop() {
    if (!drag) return;
    const tile = tileAt(document.elementFromPoint(drag.x, drag.y));
    if (!tile) return;
    clearMarker();
    const box = tile.getBoundingClientRect();
    const after = drag.x > box.left + box.width / 2;
    tile.classList.add(after ? "pdp-drop-after" : "pdp-drop-before");
    const at = items.findIndex(i => i.id === idOf(tile)) + (after ? 1 : 0);
    drag.before = items[at]?.id ?? null;
  }

  function clearMarker() {
    grid.querySelectorAll(".pdp-drop-before, .pdp-drop-after").forEach(t => t.classList.remove("pdp-drop-before", "pdp-drop-after"));
  }

  function endDrag(e: PointerEvent, drop: boolean) {
    if (!drag || e.pointerId !== drag.pointer) return;
    const { moving, ids, before } = drag;
    drag = null;
    if (!moving) return;
    window.clearInterval(scrollTimer);
    clearMarker();
    grid.classList.remove("pdp-dragging");
    ids.forEach(id => tiles.get(id)?.classList.remove("pdp-lifted"));
    suppressClick = true;
    if (drop && before !== undefined && !busy) moveBefore(ids, before);
  }
  window.addEventListener("pointerup", e => endDrag(e, true));
  window.addEventListener("pointercancel", e => endDrag(e, false));

  /* ── Watermark ── */
  const watermarkOn = () => !markPanel.hidden && !!cleanWatermarkText(markText.value);

  function markedPages(): Set<number> {
    if (!markPages.value.trim()) return new Set(items.keys());
    return new Set(parsePageRange(markPages.value, items.length));
  }

  function refreshWatermark() {
    let marked = new Set<number>();
    const problem = el("pdp-mark-error");
    problem.hidden = true;
    markPages.removeAttribute("aria-invalid");
    if (watermarkOn() && items.length) {
      try { marked = markedPages(); } catch (err: any) {
        problem.textContent = err.message;
        problem.hidden = false;
        markPages.setAttribute("aria-invalid", "true");
      }
    }
    const text = cleanWatermarkText(markText.value);
    const perPoint = marked.size ? measureWatermark(text) : 1;
    const look = { size: Number(markSize.value), diagonal: markDiagonal.checked };
    items.forEach((item, i) => {
      const stamp = tiles.get(item.id)!.querySelector<HTMLElement>(".pdp-stamp")!;
      stamp.hidden = !marked.has(i);
      if (stamp.hidden) return;
      const info = sources[item.source].pages[item.index];
      const [w, h] = item.rotate % 180 ? [info.height, info.width] : [info.width, info.height];
      stamp.textContent = text;
      stamp.style.fontSize = `${watermarkFontSize(w, h, perPoint, look) * THUMB / Math.max(w, h)}px`;
      stamp.style.color = markColor.value;
      stamp.style.opacity = String(Number(markOpacity.value) / 100);
      stamp.style.setProperty("--pdp-angle", look.diagonal ? "-45deg" : "0deg");
    });
    el("pdp-mark-size-label").textContent = `${markSize.value}%`;
    el("pdp-mark-opacity-label").textContent = `${markOpacity.value}%`;
  }

  markBtn.addEventListener("click", () => {
    markPanel.hidden = !markPanel.hidden;
    markBtn.classList.toggle("active", !markPanel.hidden);
    markBtn.setAttribute("aria-expanded", String(!markPanel.hidden));
    refreshWatermark();
    if (!markPanel.hidden) markText.focus();
  });
  markPanel.addEventListener("input", refreshWatermark);

  /* ── Output ── */
  async function save(which: Item[], fileName: string) {
    if (busy || !which.length) return;
    fail(""); say("");
    let watermark;
    if (watermarkOn()) {
      try {
        const marked = markedPages();
        const positions = new Map(items.map((item, i) => [item.id, i]));
        watermark = {
          text: markText.value, color: markColor.value, opacity: Number(markOpacity.value) / 100,
          size: Number(markSize.value), diagonal: markDiagonal.checked,
          marked: new Set([...which.keys()].filter(i => marked.has(positions.get(which[i].id)!))),
        };
      } catch (err: any) {
        fail(`Watermark pages: ${err.message}`);
        return;
      }
    }
    setBusy(true);
    try {
      let stripMetadata = false;
      try { stripMetadata = localStorage.getItem("convert-privacy") === "true"; } catch { /* storage blocked */ }
      const bytes = await buildPdf(sources, which, { watermark, stripMetadata, onProgress: say });
      say("Checking the result…");
      const check = await openPdf(bytes);
      const total = check.numPages;
      await check.loadingTask.destroy();
      if (total !== which.length) throw new Error(`expected ${which.length} pages, got ${total}`);
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([bytes as BlobPart], { type: "application/pdf" }));
      a.download = fileName;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
      say(`Saved ${fileName}: ${plural(total)}, ${formatSize(bytes.length)}.`);
    } catch (err: any) {
      console.error("[PDF Pages] Export failed:", err);
      say("");
      fail(err instanceof PdfFileError ? err.message : `The PDF couldn't be saved: ${err?.message || "unknown error"}`);
    } finally {
      setBusy(false);
    }
  }

  const formatSize = (n: number) => n < 1e6 ? `${Math.max(1, Math.round(n / 1000))} KB` : `${(n / 1e6).toFixed(1)} MB`;
  const baseName = () => {
    const shown = shownFiles();
    return shown.length === 1 ? sources[shown[0]].name.replace(/\.pdf$/i, "") : "merged";
  };
  saveBtn.addEventListener("click", () => save(items, shownFiles().length === 1 ? `${baseName()}-edited.pdf` : "merged.pdf"));
  extractBtn.addEventListener("click", () => save(picked(), `${baseName()}-pages.pdf`));

  undoBtn.addEventListener("click", undo);
  el("pdp-clear").addEventListener("click", clearAll);
  const actions: Record<string, () => void> = {
    left: () => rotate(-90), right: () => rotate(90), delete: remove,
    earlier: () => nudge(new Set(selected), -1), later: () => nudge(new Set(selected), 1),
  };
  selectionButtons.forEach(b => b.addEventListener("click", actions[b.dataset.pdp!]));
  refreshControls();
}
