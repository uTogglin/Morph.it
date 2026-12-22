/**
 * The PDF editor: the open document with its undo steps, the tools, and the shell's hooks.
 *
 *   pdf-editor-doc.ts        the column of pages          pdf-editor-pages.ts      the page list
 *   pdf-editor-side.ts       html of tools and options    pdf-editor-text.ts       text already on the pages
 *   pdf-editor-font-list.ts  choosing a font              pdf-editor-font-swap.ts  replacing the fonts of the PDF
 *   pdf-editor-comments.ts, -shapes.ts, -sign.ts          things to add
 *   pdf-editor-export.ts     questions before saving      pdf-editor-save.ts       writing the file
 */
import type { PDFDocumentProxy } from "pdfjs-dist";
import type { Page as ShellPage } from "./app/shell.ts";
import { initStart, progressBar } from "./ui/kit.ts";
import { look } from "./ui/look.ts";
import { settings } from "./settings/store.ts";
import { openPdf } from "./utils/pdfjs.ts";
import { inspectPdf, lockedMessage, PdfFileError } from "./pdf-pages.ts";
import {
  apply, cssWeight, hasRedaction, loadMarks, paintMarks, restyleEdits, SCENE, sceneMatrix, weightOf, type Matrix, type PdfFontUse,
} from "./pdf-editor-marks.ts";
import { initComments, paintNotes } from "./pdf-editor-comments.ts";
import { initDoc, type Sheet } from "./pdf-editor-doc.ts";
import { askClose, askSave, askSigned, showKeys, zipPictures, type SaveWhat } from "./pdf-editor-export.ts";
import { openFontList, type FontList } from "./pdf-editor-font-list.ts";
import { initFontSwap } from "./pdf-editor-font-swap.ts";
import { lackingLetters, PdfFaces } from "./pdf-editor-fonts.ts";
import { closeMenu, openMenu } from "./pdf-editor-menu.ts";
import { initPagePanel, PAGE_ACTS, pageSize, plural, stampedPages, type Page, type PageAct, type Place, type Source, type Stamp } from "./pdf-editor-pages.ts";
import { dress, keepOutline, makeShape, restyleShape, setAccent, type ShapeKind, type ShapeLook } from "./pdf-editor-shapes.ts";
import { colourMenuHtml, optionsHtml, spacingMenuHtml, toolsHtml, weightMenuHtml, type Kind, type SideState, type TextLook, type Tool } from "./pdf-editor-side.ts";
import { askSignature, placeSignature, readSignature, signatureHtml } from "./pdf-editor-sign.ts";
import { initPageText, useFace, type TextFont } from "./pdf-editor-text.ts";
import { dots, esc, fileSize, formatRange, icon, keepFocus, phone, radioKeys, showSlide } from "./pdf-editor-ui.ts";
import { findFont, loadLibrary, nearestStyle, showFont, styleName, type FontChoice } from "./pdf-fonts.ts";
import type { Note } from "./pdf-notes.ts";

/** Everything undo and redo restore. Never changed in place. */
interface DocState {
  pages: Page[];
  /** Page id → what was added to it (see pdf-editor-marks.ts) */
  marks: Map<number, string>;
  notes: Map<number, Note[]>;
  stamp: Stamp | null;
}
/** An earlier or later state, with the page its change was made on */
type Step = DocState & { at: number };
const EMPTY: DocState = { pages: [], marks: new Map(), notes: new Map(), stamp: null };
const PLACEHOLDER = "Type here";
const MAX_OPEN_DOCS = 3;

const isText = (obj: any) => obj?.type === "i-text" || obj?.type === "textbox" || obj?.type === "text";
const isPicture = (file: File) => file.type.startsWith("image/");
const bulleted = (text: string) => text.split("\n").every(line => line.startsWith("•"));

function kindOf(obj: any): Kind | null {
  if (!obj) return null;
  if (obj.type === "activeselection") return "several";
  if (isText(obj)) return "text";
  return obj._pdeRedact ? "redact" : obj._pdeShape ? "shape" : obj._pdeSign ? "sign" : obj._pdeHighlight ? "highlight" : obj.type === "image" ? "picture" : "draw";
}

/** "#rrggbb" and percent as a colour that lets the page through, and back */
const seeThrough = (hex: string, percent: number) => `rgba(${[1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)).join(", ")}, ${percent / 100})`;
function readColour(colour: string): { colour: string; strength: number } {
  const [r, g, b, a = 1] = (colour.match(/[\d.]+/g) ?? []).map(Number);
  return { colour: `#${[r, g, b].map(c => Math.round(c || 0).toString(16).padStart(2, "0")).join("")}`, strength: Math.round(a * 100) };
}

export function initPdfEditor(): ShellPage {
  const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const root = $("pdf-editor-page"), start = $("pde-upload"), editor = $("pde-editor"), docEl = $("pde-doc"), step = $("pde-step");
  const toolList = $("pde-tool-list"), options = $("pde-options"), startText = $("pde-start-text"), START_TEXT = startText.textContent!;
  const addInput = $<HTMLInputElement>("pde-add-input"), pageInput = $<HTMLInputElement>("pde-page-img-input"), pictureInput = $<HTMLInputElement>("pde-img-input");

  // ── State ──
  let state = EMPTY, saved = EMPTY;
  let undoStack: Step[] = [], redoStack: Step[] = [];
  let sources: Source[] = [];
  let nextId = 1, currentId = 0;
  let fabric: any = null;
  let opening = false, saving = false;
  /** Pages stay as they are while their fonts are being replaced. */
  let replacing = false;
  let tool: Tool = "select";
  /** Whether the options are open on phones */
  let sheetOn = false;
  let imageUrls: string[] = [];
  const signatureUrls = new Map<string, string>();
  const faces = new PdfFaces();

  const O = {
    draw: { colour: "#27206e", width: settings.pdfBrush },
    highlight: { mode: "pen" as "pen" | "box", colour: "#ffe600", strength: 35, width: 16 },
    redact: { colour: "#161618" },
    shape: { kind: "rect" as ShapeKind, colour: "#b3261e", width: 3, fill: "none" },
    text: { size: settings.pdfFont, colour: "#161618", align: "left", opacity: 100, underline: false, strike: false, bullets: false, lines: 1.16, letters: 0 },
  };
  /** Font of the next new text */
  let current: TextFont = { family: "Arial", weight: 400, italic: false };

  const pageById = (id: number) => state.pages.find(p => p.id === id);
  const position = (id: number) => state.pages.findIndex(p => p.id === id);

  // ── Messages ──
  let hide = 0;
  function say(message: string, stay = false) {
    const el = $("pde-status");
    clearTimeout(hide);
    if (el.textContent !== message) el.innerHTML = `<span>${esc(message)}</span>`;
    el.hidden = !message;
    if (message && !stay) hide = window.setTimeout(() => { el.hidden = true; }, 6000);
  }
  function fail(message: string) {
    for (const [id, on] of [["pde-start-error", !start.hidden], ["pde-error", start.hidden]] as const) {
      const el = $(id);
      el.innerHTML = message && on ? `<span>${esc(message)}</span><button type="button" data-do="hush" aria-label="Close this message">${icon("x")}</button>` : "";
      el.hidden = !message || !on;
    }
  }

  // ── Reading files ──
  /** pdf.js documents, most recently used last. Only a few stay open. */
  const openDocs = new Map<number, Promise<PDFDocumentProxy>>();

  function openSource(source: number): Promise<PDFDocumentProxy> {
    const pdf = openDocs.get(source) ?? openPdf(sources[source].bytes, true);
    openDocs.delete(source);
    openDocs.set(source, pdf);
    trimDocs(source);
    return pdf;
  }

  function trimDocs(keep?: number) {
    if (saving) return; // may be reading any of them
    const shown = new Set([...doc.sheets.values()].filter(s => s.near).map(s => pageById(s.id)?.source));
    for (const [source, pdf] of openDocs) {
      if (openDocs.size <= MAX_OPEN_DOCS) return;
      if (source === keep || shown.has(source)) continue;
      openDocs.delete(source);
      void pdf.then(d => d.loadingTask.destroy(), () => {});
    }
  }
  function closeSource(source: number) {
    void openDocs.get(source)?.then(d => d.loadingTask.destroy(), () => {});
    openDocs.delete(source);
  }
  /** Forget the sources from `first` on. */
  function dropSources(first: number) {
    for (const source of [...openDocs.keys()]) if (source >= first) closeSource(source);
    sources = sources.slice(0, first);
  }

  /** Read files, keeping the good ones. Problems are reported by name. */
  async function readFiles(files: File[], first: number, viewOnly: boolean) {
    const added: Source[] = [], problems: string[] = [];
    let signed = false;
    for (const file of files) {
      if (start.hidden) say(`Reading ${file.name}…`, true); else startText.textContent = `Reading ${file.name}…`;
      try {
        if (isPicture(file)) {
          const { picturePage } = await import("./pdf-editor-save.ts");
          const { bytes, width, height } = await picturePage(file);
          added.push({ name: file.name, bytes, pages: [{ width, height }], made: true });
          continue;
        }
        const bytes = new Uint8Array(await file.arrayBuffer());
        let pdf: PDFDocumentProxy;
        try { pdf = await openPdf(bytes, true); } catch (err: any) {
          throw err?.name === "PasswordException" ? new PdfFileError(lockedMessage(file.name)) : err;
        }
        try {
          // Both PDF libraries have to agree on a file before it is accepted.
          const info = await inspectPdf(bytes, file.name);
          if (info.pages.length !== pdf.numPages) throw new PdfFileError(`“${file.name}” is damaged: its pages can’t be counted reliably.`);
          signed ||= info.signed;
          added.push({ name: file.name, bytes, pages: info.pages });
          const { missing } = info;
          if (missing.length) problems.push(`“${file.name}” is damaged: content is missing on page${missing.length > 1 ? "s" : ""} ${missing.join(", ")}. The rest can be edited and saved.`);
        } catch (err) {
          if (!viewOnly || added.length || !(err instanceof PdfFileError)) { await pdf.loadingTask.destroy(); throw err; }
          const { width, height } = (await pdf.getPage(1)).getViewport({ scale: 1 });
          added.push({ name: file.name, bytes, pages: Array(pdf.numPages).fill({ width, height }), problem: err.message });
        }
        const source = first + added.length - 1;
        openDocs.set(source, Promise.resolve(pdf));
        trimDocs(source);
      } catch (err) {
        console.warn("[PDF Editor] Could not read file:", err);
        problems.push(err instanceof PdfFileError ? err.message : `“${file.name}” couldn’t be read. It may be damaged, or not a supported file.`);
      }
    }
    say("");
    return { added, problems, signed };
  }

  const pagesOf = (source: Source, index: number, which: Iterable<number> = source.pages.keys()): Page[] =>
    [...which].map(i => ({ id: nextId++, source: index, index: i, rotate: 0 }));

  /** Ask which pages of the sources from `first` on to use. Null when cancelled. */
  async function askPages(first: number, problems: string[], places: { value: string; label: string }[], place: string) {
    if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
    const { pickPages } = await import("./pdf-editor-picker.ts");
    const picked = await pickPages({
      files: sources.slice(first), problems, places, place,
      draw: (file, index, canvas, width) => drawThumb({ id: -1, source: first + file, index, rotate: 0 }, canvas, width),
    });
    if (!picked) { dropSources(first); return null; }
    picked.pages.forEach((which, i) => { if (!which.length) closeSource(first + i); });
    // Skipped files keep their number, but not their data
    sources = sources.map((s, i) => i >= first && !picked.pages[i - first].length ? { ...s, bytes: new Uint8Array() } : s);
    return { pages: picked.pages.flatMap((which, i) => pagesOf(sources[first + i], first + i, which)), place: picked.place };
  }

  /** Open files as a new document. A PDF of its own can be view-only; it says so. */
  async function openFiles(files: File[]) {
    if (opening || saving || !files.length) return;
    opening = true;
    fail("");
    root.setAttribute("aria-busy", "true");
    try {
      if (!fabric) { const module: any = await import("fabric"); fabric = module.IText ? module : module.default; }
      const merging = files.length > 1;
      const { added, problems, signed } = await readFiles(files, 0, !merging);
      sources = added;
      const pages = merging ? (await askPages(0, problems.splice(0), [], ""))?.pages : added.flatMap((s, i) => pagesOf(s, i));
      if (pages?.length) {
        saved = state = { ...EMPTY, pages };
        currentId = pages[0].id;
        start.hidden = true;
        editor.hidden = false;
        sheetOn = false;
        setAccent(getComputedStyle(root).getPropertyValue("--ink-acc").trim());
        doc.sync();
        panel.refresh();
        drawSide();
        showSteps();
        showPosition();
        const { problem } = added[0];
        if (problem) problems.unshift(`${problem} You can look at it here, but changes can’t be saved.`);
        if (signed) say("This PDF has a digital signature. Saving changes will remove it.");
        docEl.focus({ preventScroll: true });
      }
      fail(problems.join(" "));
    } catch (err: any) {
      console.error("[PDF Editor] Failed to open:", err);
      fail(`This file couldn’t be opened: ${err?.message || "unknown error"}`);
    } finally {
      opening = false;
      startText.textContent = START_TEXT;
      root.removeAttribute("aria-busy");
    }
  }

  /** Add the pages of more files, as one undo step. */
  async function addFiles(files: File[], place: Place) {
    if (document.querySelector(".pop")) return; // a question is open
    if (!state.pages.length) { void openFiles(files); return; }
    if (opening || saving || !files.length) return;
    opening = true;
    fail("");
    try {
      const before = typeof place === "number" ? state.pages[place - 1]?.id : 0, first = sources.length;
      const { added, problems, signed } = await readFiles(files, first, false);
      sources = [...sources, ...added];
      const at = (value: string) => value === "start" ? 0 : value === "end" ? state.pages.length : position(value === "after" ? currentId : before) + 1;
      let pages: Page[] | undefined, where = String(place);
      if (files.every(isPicture)) pages = added.flatMap((s, i) => pagesOf(s, first + i));
      else {
        const places = [["after", `After page ${at("after")}`], ["start", "At the start"], ["end", "At the end"]];
        if (before !== 0) {
          where = places.find(([value]) => at(value) === at(where))?.[0] ?? where;
          if (where === String(place)) places.push([where, `Where you dropped it, after page ${at(where)}`]);
        }
        const picked = await askPages(first, problems.splice(0), places.map(([value, label]) => ({ value, label })), where);
        if (picked) ({ pages, place: where } = picked);
      }
      if (pages?.length) insertPages(pages, at(where), signed ? " It had a digital signature, which doesn’t carry over." : "");
      fail(problems.join(" "));
    } finally { opening = false; }
  }

  function insertPages(pages: Page[], at: number, note = "") {
    changePages([...state.pages.slice(0, at), ...pages, ...state.pages.slice(at)], `Added ${plural(pages.length)} ${at ? `after page ${at}` : "at the start"}.${note}`, pages[0].id);
  }

  async function addBlank(at: number) {
    const { blankPage } = await import("./pdf-editor-save.ts"), like = pageById(currentId);
    if (!like) return;
    const { width, height } = pageSize(sources[like.source], like);
    const source: Source = { name: "Blank page", bytes: await blankPage(width, height), pages: [{ width, height }], made: true, blank: true };
    sources = [...sources, source];
    insertPages(pagesOf(source, sources.length - 1), at);
  }

  /** Let go of the document and everything drawn from it. */
  function closeDocument() {
    closeMenu();
    leaveFonts(true);
    comments.reset();
    swap.reset();
    doc.reset();
    panel.reset();
    for (const source of [...openDocs.keys()]) closeSource(source);
    imageUrls.forEach(url => URL.revokeObjectURL(url));
    imageUrls = [];
    signatureUrls.clear();
    sources = [];
    saved = state = EMPTY;
    undoStack = [];
    redoStack = [];
    currentId = 0;
    text.clear();
    faces.clear();
    current = { family: "Arial", weight: 400, italic: false };
    fontNote = { text: "" };
    tool = "select";
    say("");
    editor.hidden = true;
    start.hidden = false;
    fail("");
  }

  async function askToClose() {
    if (saving || opening) return;
    comments.close();
    doc.commitAll();
    if (state !== saved && undoStack.length && !await askClose()) return;
    closeDocument();
    start.querySelector<HTMLElement>(".go")!.focus();
  }

  // ── Undo steps ──
  /** Remember the state as it is, before something changes. */
  function remember(at = currentId) {
    undoStack.push({ ...state, at });
    if (undoStack.length > 50) undoStack.shift();
    redoStack = [];
    showSteps();
  }
  function showSteps() {
    for (const b of editor.querySelectorAll<HTMLButtonElement>("[data-do=undo]")) b.disabled = !undoStack.length;
    for (const b of editor.querySelectorAll<HTMLButtonElement>("[data-do=redo]")) b.disabled = !redoStack.length;
  }
  function keepMarks(id: number, json: string) {
    const marks = new Map(state.marks);
    if (json) marks.set(id, json); else marks.delete(id);
    state = { ...state, marks };
  }

  /** Go one step back or forward, and to the page where it happened. */
  function restore(from: Step[], to: Step[]) {
    if (replacing || !from.length && !comments.isOpen()) return;
    comments.close();
    leaveFonts(true);
    doc.commitAll();
    const next = from.pop();
    if (!next) return;
    unselect();
    const { at, ...restored } = next;
    to.push({ ...state, at });
    state = restored;
    stampedAt = 0;
    if (pageById(at)) currentId = at;
    else if (!pageById(currentId)) currentId = state.pages[0].id;
    say("");
    refresh();
    const sheet = doc.sheet(currentId)?.el.getBoundingClientRect(), view = docEl.getBoundingClientRect();
    if (sheet && (sheet.bottom < view.top + 60 || sheet.top > view.bottom - 60)) doc.show(currentId);
  }
  const undo = () => { doc.commitAll(); restore(undoStack, redoStack); };
  const redo = () => { doc.commitAll(); restore(redoStack, undoStack); };

  /** Show the state after pages or several things at once have changed. */
  function refresh() {
    doc.sync();
    panel.refresh();
    swap.pagesChanged();
    comments.redrawAll();
    showSteps();
    showPosition();
    drawSide();
  }

  function changePages(pages: Page[], message: string, show?: number) {
    comments.close();
    doc.commitAll();
    unselect();
    remember();
    const at = position(currentId), was = currentId;
    state = { ...state, pages };
    if (show) currentId = show;
    else if (!pageById(currentId)) currentId = pages[Math.min(at, pages.length - 1)].id;
    say(message);
    refresh();
    if (show) panel.showCurrent();
    if (currentId !== was || position(currentId) !== at) doc.show(currentId);
  }

  // ── The pages ──
  const doc = initDoc({
    root: docEl, get fabric() { return fabric; },
    pages: () => state.pages, sources: () => sources, marks: id => state.marks.get(id),
    openSource, preview: page => swap.preview(page), previewKey: page => swap.previewKey(page),
    stamp: () => state.stamp, stamped,
    setUp, ready,
    commit(sheet, json) {
      if (freshStep && undoStack.at(-1) === freshStep && dropping) { undoStack.pop(); showSteps(); } else remember(sheet.id);
      keepMarks(sheet.id, json);
      panel.refresh();
    },
    overlay(sheet) { comments.overlay(sheet); drawLines(sheet); },
    scrolled: id => setCurrent(id),
    zoomed() { $("pde-zoom-label").textContent = `${Math.round(doc.zoom() * 100)}%`; comments.place(); },
    fail,
  });
  docEl.addEventListener("scroll", () => comments.place(), { passive: true });

  function setCurrent(id: number) {
    if (id === currentId || !pageById(id)) return;
    currentId = id;
    panel.showCurrent();
    showPosition();
    if (tool === "text") void readScan();
  }
  function showPage(id: number) { setCurrent(id); doc.show(id); }

  function showPosition() {
    const at = position(currentId), total = state.pages.length;
    $("pde-page-info").textContent = `${at + 1} / ${total}`;
    editor.querySelector<HTMLButtonElement>("[data-do=prev]")!.disabled = at <= 0;
    editor.querySelector<HTMLButtonElement>("[data-do=next]")!.disabled = at >= total - 1;
  }

  /** A page is drawn: read its text if it will be needed. */
  function ready(sheet: Sheet) {
    const page = pageById(sheet.id);
    if (!page || !sheet.view) return;
    if (tool === "text" || swap.isOpen()) void text.read(sheet.view, page).then(() => {
      drawLines(sheet);
      if (page.id === currentId && tool === "text") void readScan();
    });
  }

  // ── The page list ──
  const panel = initPagePanel({
    sources: () => sources, pages: () => state.pages, currentId: () => currentId,
    stamp: () => state.stamp, stamped, show: showPage, change: changePages,
    copy(pages) {
      comments.close();
      doc.commitAll();
      const marks = new Map(state.marks), notes = new Map(state.notes), made = pages.map(page => {
        const copy = { ...page, id: nextId++ }, json = marks.get(page.id), own = notes.get(page.id);
        if (json) marks.set(copy.id, json);
        if (own) notes.set(copy.id, own.map(n => ({ ...n, id: nextId++ })));
        return copy;
      });
      state = { ...state, marks, notes };
      return made;
    },
    addFiles(kind, place) { addPlace = place; (kind === "pdf" ? addInput : pageInput).click(); },
    drop: (files, place) => void addFiles(files, place),
    addBlank: at => void addBlank(at),
    extract: () => void save("some"),
    menu: what => ({ fonts: () => openSwap(), pictures: () => void save("pictures"), keys: () => void showKeys(), close: () => void askToClose() } as Record<string, () => void>)[what]?.(),
    chosen: () => drawSide(),
    fail,
    look: page => `${page.source}|${page.rotate}|${lookOf(state.marks.get(page.id))}|${lookOf(state.notes.get(page.id)?.map(n => `${n.x},${n.y}`).join())}`,
    draw: drawThumb,
  });
  let addPlace: Place = "end";
  for (const input of [addInput, pageInput]) input.addEventListener("change", () => {
    const files = [...input.files ?? []];
    input.value = "";
    if (files.length) void addFiles(files, addPlace);
  });

  /** Short stand-ins for marks, so thumbnails can tell when they changed. */
  const looks = new Map<string, number>();
  let nextLook = 1;
  function lookOf(marks = "") {
    if (!marks) return 0;
    if (looks.size > 500) looks.clear();
    if (!looks.has(marks)) looks.set(marks, nextLook++);
    return looks.get(marks)!;
  }

  const inUse = (view: any) => [...doc.sheets.values()].some(s => s.view === view);
  async function drawThumb(page: Page, canvas: HTMLCanvasElement, width: number) {
    const marks = state.marks.get(page.id), notes = state.notes.get(page.id);
    const view = await (await openSource(page.source)).getPage(page.index + 1), rotation = (view.rotate + page.rotate) % 360;
    const base = view.getViewport({ scale: 1, rotation }), scale = width * Math.min(window.devicePixelRatio || 1, 2) / base.width;
    canvas.width = Math.max(1, Math.round(base.width * scale));
    canvas.height = Math.max(1, Math.round(base.height * scale));
    const ctx = canvas.getContext("2d")!;
    await view.render({ canvas, canvasContext: ctx, viewport: view.getViewport({ scale, rotation }) }).promise;
    if (!inUse(view)) view.cleanup();
    const toScene = scale / SCENE;
    if (marks) {
      ctx.setTransform(toScene, 0, 0, toScene, 0, 0);
      paintMarks(ctx, await loadMarks(fabric, marks, view, page.rotate));
      ctx.resetTransform();
    }
    if (notes) paintNotes(ctx, notes, sceneMatrix(view, page.rotate).map(n => n * toScene) as Matrix);
  }

  // ── Watermark ──
  let stampedAt = 0;
  function stampProblem() { try { stampedPages(state.stamp, state.pages.length); return ""; } catch (err: any) { return err.message as string; } }
  function stamped(): Set<number> { try { return stampedPages(state.stamp, state.pages.length); } catch { return new Set(); } }
  function setStamp(stamp: Stamp | null) {
    doc.commitAll();
    // A drag of a slider or a typed word is one undo step.
    if (!stamp || !state.stamp || Date.now() - stampedAt > 1500) remember();
    stampedAt = stamp ? Date.now() : 0;
    state = { ...state, stamp };
    doc.stampChanged();
    panel.refresh();
    const wrong = document.getElementById("pde-mark-error");
    if (wrong) { wrong.textContent = stampProblem(); wrong.hidden = !wrong.textContent; $("pde-mark-pages").setAttribute("aria-invalid", String(!wrong.hidden)); }
  }
  const changeStamp = (change: Partial<Stamp>) => setStamp({ ...state.stamp ?? { text: "", pages: "", color: "#b3261e", size: 70, opacity: 0.25, diagonal: true }, ...change });

  // ── Comments ──
  const comments = initComments({
    middle: editor.querySelector<HTMLElement>(".mid")!,
    pages: () => state.pages, notes: () => state.notes, sheet: id => doc.sheet(id), unit: doc.unit, nextId: () => nextId++,
    change(page, own) {
      doc.commitAll();
      remember(page);
      const notes = new Map(state.notes);
      if (own.length) notes.set(page, own); else notes.delete(page);
      state = { ...state, notes };
      panel.refresh();
    },
    show(page, scene) { setCurrent(page); if (doc.sheet(page)?.view) doc.show(page, scene); else doc.show(page); },
    changed() { if (phone.matches && comments.isOpen()) sheetOn = true; drawSide(); if (phone.matches && comments.isOpen()) options.querySelector("textarea")?.focus({ preventScroll: true }); },
    canEdit: () => !replacing,
  });
  const pinAt = (e: Event) => (e.target as HTMLElement).closest<HTMLElement>(".cm");
  const sheetAt = (e: Event) => doc.sheet(Number((e.target as HTMLElement).closest<HTMLElement>(".pw")?.dataset.id));
  docEl.addEventListener("pointerdown", e => {
    const sheet = sheetAt(e), pin = pinAt(e);
    if (!sheet) { if (e.target === docEl && e.offsetX < docEl.clientWidth) { unselect(); comments.close(); } return; }
    if (panel.several()) panel.clear();
    setCurrent(sheet.id);
    if (pin) { unselect(); comments.pressed(e, sheet, pin); }
  }, true);
  docEl.addEventListener("click", e => { const sheet = sheetAt(e), pin = pinAt(e); if (sheet && pin) comments.pinClicked(sheet, pin); });

  // ── Text that is already there ──
  const text = initPageText({ fabric: () => fabric, faces, sources: () => sources, page: pageById, openSource });

  /** Outlines around the lines that were recognised on a scan */
  function drawLines(sheet: Sheet) {
    sheet.el.querySelector(".lines")?.remove();
    const page = pageById(sheet.id), lines = page && tool === "text" ? text.lines(page) : [];
    if (!lines.length) return;
    const unit = doc.unit(), box = document.createElement("div");
    box.className = "lines";
    box.innerHTML = lines.map(l => `<i class="line all" style="left:${l.x * unit}px;top:${l.y * unit}px;width:${l.width * unit}px;height:${l.height * unit}px"></i>`).join("");
    sheet.stamps.before(box);
  }

  let scanning = 0;
  /** Find the text of the current page if it is a scan, so that it can be edited. */
  async function readScan() {
    const page = pageById(currentId), sheet = doc.sheet(currentId);
    if (!page || !sheet?.view || scanning || tool !== "text") return;
    if (await text.read(sheet.view, page) || !text.needsReading(page) || scanning || tool !== "text" || !sheet.view) return;
    scanning = page.id;
    const box = document.createElement("div"), bar = progressBar("Reading the text on this scan");
    box.className = "read";
    box.setAttribute("role", "status");
    box.innerHTML = "<div><span>Reading the text on this scan</span><span></span></div>";
    box.append(bar.el);
    sheet.el.append(box);
    try {
      const view = await (await openSource(page.source)).getPage(page.index + 1);
      const count = await text.recognise(view, page, percent => { bar.set(percent / 100); box.querySelector("span + span")!.textContent = `${percent}%`; });
      if (pageById(page.id)) say(count ? "Done. Click a line to change it." : "No text was found on this page.");
      drawLines(sheet);
    } catch (err: any) {
      console.warn("[PDF Editor] Text recognition failed:", err);
      if (pageById(page.id)) fail(`The text on this scan couldn’t be read: ${err?.message || "unknown error"}`);
    } finally {
      box.remove();
      scanning = 0;
    }
    if (currentId !== page.id) void readScan();
  }

  // ── What is chosen on the pages ──
  function chosen(): { sheet: Sheet; obj: any } | null {
    for (const sheet of doc.sheets.values()) { const obj = sheet.fabric?.getActiveObject(); if (obj) return { sheet, obj }; }
    return null;
  }
  const chosenText = () => { const it = chosen(); return it && isText(it.obj) ? it : null; };
  function unselect() {
    for (const sheet of doc.sheets.values()) if (sheet.fabric?.getActiveObject()) { sheet.fabric.discardActiveObject(); sheet.fabric.requestRenderAll(); }
  }
  function removeChosen() {
    const it = chosen();
    if (!it) return;
    const all = it.sheet.fabric.getActiveObjects();
    it.obj.exitEditing?.();
    doc.together(() => { it.sheet.fabric.discardActiveObject(); it.sheet.fabric.remove(...all); }, it.sheet);
    it.sheet.fabric.requestRenderAll();
  }
  /** Change the chosen thing; it becomes an undo step with `keepChange`. */
  function restyle(change: (obj: any, sheet: Sheet) => void) {
    const it = chosen();
    if (!it) return;
    change(it.obj, it.sheet);
    it.obj.set("dirty", true);
    it.obj.setCoords();
    it.sheet.fabric.requestRenderAll();
  }
  const keepChange = () => { const it = chosen(); if (it && !fontList) doc.commit(it.sheet); };

  // ── The canvas of a page ──
  let press: { sheet: Sheet; x: number; y: number; at: { x: number; y: number }; target: boolean; editing: boolean } | null = null;
  let drag: { sheet: Sheet; from: { x: number; y: number }; obj: any } | null = null;
  /** The undo step before new text that nothing was written in yet */
  let freshStep: Step | null = null, dropping = false;

  function setUp(sheet: Sheet) {
    const canvas = sheet.fabric;
    canvas.targetFindTolerance = 8;
    canvas.freeDrawingBrush = new fabric.PencilBrush(canvas);
    equip(sheet);
    canvas.on("object:added", ({ target }: any) => { if (!target._pdeCoverRect) dress(fabric, target); if (!drag) doc.commit(sheet); });
    for (const change of ["object:modified", "object:removed"]) canvas.on(change, () => { if (!drag) doc.commit(sheet); });
    canvas.on("object:scaling", ({ target }: any) => keepOutline(target));
    canvas.on("before:path:created", ({ path }: any) => { if (tool === "highlight") path._pdeHighlight = true; });

    const selected = () => {
      const kind = kindOf(canvas.getActiveObject());
      canvas.uniformScaling = !(kind === "shape" || kind === "redact" || kind === "highlight");
      for (const other of doc.sheets.values()) if (other !== sheet && other.fabric?.getActiveObject()) { other.fabric.discardActiveObject(); other.fabric.requestRenderAll(); }
      if (kind === "several") dress(fabric, canvas.getActiveObject());
      comments.close();
      leaveFonts(true);
      if (kind !== "text") fontNote = { text: "" };
      if (phone.matches && !drag) sheetOn = true;
      drawSide();
    };
    canvas.on("selection:created", selected);
    canvas.on("selection:updated", selected);
    canvas.on("selection:cleared", () => {
      if (!fontList || !fontList.fresh) leaveFonts(true);
      closeMenu();
      fontNote = { text: "" };
      setTimeout(() => { doc.tidy(); if (!chosen() && state.pages.length) { if (phone.matches && tool === "select") sheetOn = false; drawSide(); } });
    });

    canvas.on("text:editing:entered", ({ target }: any) => { target._bullets = bulleted(target.text); });
    canvas.on("text:changed", ({ target }: any) => {
      if (!target) return;
      if (target._bullets) addBullets(target);
      const own: PdfFontUse | undefined = target._pdeFont;
      // Letters the font lacks, or hasn't loaded yet
      if (own && (target.fontFamily === own.css) !== PdfFaces.has(faces.byCss.get(own.css), target.text)) { setTextFont(sheet, target, { ...own, own }); drawSide(); }
      else if (!own || target.fontFamily !== own.css) void showText(sheet, target);
    });
    canvas.on("text:editing:exited", ({ target }: any) => {
      // New text that nothing was written in leaves no trace; emptied text of the page stays removed
      const empty = !target.text.replace(/[•\s]/g, "") || target._fresh && target.text === PLACEHOLDER;
      delete target._fresh;
      if (empty) setTimeout(() => {
        if (!canvas.getObjects().includes(target)) return;
        dropping = true;
        canvas.discardActiveObject();
        canvas.remove(target);
        dropping = false;
        canvas.requestRenderAll();
        freshStep = null;
      }); else freshStep = null;
    });

    canvas.on("mouse:down:before", () => { press = null; pressEditing = !!canvas.getActiveObject()?.isEditing; });
    canvas.on("mouse:down", ({ e, target }: any) => {
      const at = canvas.getScenePoint(e), { clientX: x, clientY: y } = e.touches?.[0] ?? e;
      press = { sheet, x, y, at, target: !!target, editing: pressEditing };
      if (target || e.button || replacing) return;
      if (tool === "redact" || tool === "shape") drag = { sheet, from: at, obj: null };
    });
    canvas.on("mouse:move", ({ e }: any) => {
      if (drag?.sheet !== sheet) return;
      const { from, obj } = drag, to = canvas.getScenePoint(e);
      if (obj) canvas.remove(obj);
      if (Math.abs(to.x - from.x) < 3 && Math.abs(to.y - from.y) < 3) { drag.obj = null; return; }
      if (tool === "shape") drag.obj = makeShape(fabric, O.shape.kind, from, to, O.shape);
      else {
        drag.obj = new fabric.Rect({
          left: Math.min(from.x, to.x), top: Math.min(from.y, to.y), width: Math.abs(to.x - from.x), height: Math.abs(to.y - from.y),
          fill: O.redact.colour, strokeWidth: 0, originX: "left", originY: "top",
        });
        drag.obj._pdeRedact = true;
      }
      canvas.add(drag.obj);
      canvas.requestRenderAll();
    });
    canvas.on("mouse:up", ({ e }: any) => {
      const was = press, { clientX: x, clientY: y } = e.changedTouches?.[0] ?? e;
      press = null;
      if (drag) {
        const { obj } = drag;
        drag = null;
        if (obj) { doc.commit(sheet); canvas.setActiveObject(obj); canvas.requestRenderAll(); }
        return;
      }
      if (!was || was.sheet !== sheet || e.button || replacing || canvas.isDrawingMode || Math.hypot(x - was.x, y - was.y) > 8) return;
      if (!was.target) void clicked(sheet, was.at, was.editing);
    });
    // The browser took over a touch to scroll: Fabric would wait for its end forever
    canvas.upperCanvasEl.addEventListener("touchcancel", () => {
      press = drag = null;
      const page = canvas.upperCanvasEl.ownerDocument;
      page.removeEventListener("touchend", canvas._onTouchEnd);
      page.removeEventListener("touchmove", canvas._onMouseMove);
      canvas._currentTransform = canvas._groupSelector = null;
      delete canvas.mainTouchId;
      canvas.clearContext(canvas.contextTop);
      canvas._onMouseDown && canvas.upperCanvasEl.addEventListener("mousedown", canvas._onMouseDown);
    });
  }
  let pressEditing = false;

  /** A click on an empty part of a page */
  async function clicked(sheet: Sheet, at: { x: number; y: number }, wasEditing: boolean) {
    const canvas = sheet.fabric, page = pageById(sheet.id);
    if (!canvas || !page) return;
    if (tool === "comment") { comments.add(sheet, at.x, at.y); return; }
    comments.close();
    if (tool === "text") {
      if (scanning === page.id) return;
      await text.read(sheet.view, page);
      const hit = text.at(page, at.x, at.y);
      if (hit && !text.hasEdit(hit, sheet.objects)) {
        const [cover, copy] = await text.edit(sheet, page, hit);
        if (sheet.fabric !== canvas || pageById(page.id) !== page) return;
        doc.together(() => canvas.add(cover, copy), sheet);
        void showText(sheet, copy);
        canvas.setActiveObject(copy);
        copy.enterEditing();
        copy.selectAll();
        return;
      }
      if (wasEditing) return; // it ended the writing
      const { size, colour, lines, letters, align, opacity, underline, strike, bullets } = O.text;
      const made = new fabric.IText(bullets ? "• " : PLACEHOLDER, {
        left: at.x, top: at.y, originX: "left", originY: "top", fontSize: size, fill: colour, lineHeight: lines, charSpacing: letters * 10, textAlign: align, opacity: opacity / 100,
        underline, linethrough: strike, editable: true,
      });
      made._fresh = true;
      setTextFont(sheet, made, current);
      canvas.add(made);
      freshStep = undoStack.at(-1) ?? null;
      canvas.setActiveObject(made);
      made.enterEditing();
      if (bullets) made.setSelectionStart(made.setSelectionEnd(2) ?? 2); else made.selectAll();
    } else if (tool === "highlight" && O.highlight.mode === "box") {
      const { colour, strength } = O.highlight, box = new fabric.Rect({
        left: at.x, top: at.y, width: 200, height: 30, originX: "left", originY: "top",
        fill: seeThrough(colour, strength), stroke: seeThrough(colour, Math.min(100, strength + 15)), strokeWidth: 1,
      });
      box._pdeHighlight = true;
      canvas.add(box);
      canvas.setActiveObject(box);
      canvas.requestRenderAll();
    } else if (tool === "sign") {
      const signature = readSignature();
      if (!signature) { void makeSignature(); return; }
      const obj = await placeSignature(fabric, signature, at, SCENE, pictureUrl);
      if (sheet.fabric !== canvas) return;
      canvas.add(obj);
      canvas.setActiveObject(obj);
      canvas.requestRenderAll();
    }
  }

  /** The marks refer to this address, so it stays valid until the document is closed. */
  async function pictureUrl(dataUrl: string): Promise<string> {
    if (!signatureUrls.has(dataUrl)) {
      const url = URL.createObjectURL(await (await fetch(dataUrl)).blob());
      imageUrls.push(url);
      signatureUrls.set(dataUrl, url);
    }
    return signatureUrls.get(dataUrl)!;
  }

  async function makeSignature() {
    if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
    const made = await askSignature();
    if (!made) return;
    unselect();
    let kept = false;
    try { kept = !!localStorage.getItem("convert-pde-signature"); } catch { /* storage blocked */ }
    if (!kept) say("Your browser has no room to keep this signature, so it is gone once you close this tab.");
    drawSide();
  }

  pictureInput.addEventListener("change", async () => {
    const file = pictureInput.files?.[0];
    pictureInput.value = "";
    if (!file || !state.pages.length) return;
    const url = URL.createObjectURL(file);
    imageUrls.push(url);
    const image = await fabric.FabricImage.fromURL(url).catch(() => null);
    if (!image?.width) { fail(`“${file.name}” couldn’t be read as a picture.`); return; }
    let sheet = doc.sheet(currentId);
    if (!sheet?.fabric) { doc.show(currentId); await doc.work(); sheet = doc.sheet(currentId); }
    if (!sheet?.fabric) return;
    // At most half the page, in the middle of what can be seen of it
    const width = sheet.width * SCENE, height = sheet.height * SCENE, unit = doc.unit(), box = sheet.el.getBoundingClientRect(), view = docEl.getBoundingClientRect();
    image.scale(Math.min(1, Math.min(width, height) / 2 / Math.max(image.width, image.height)));
    const h = image.getScaledHeight() / 2 + 10, middle = (Math.max(box.top, view.top) + Math.min(box.bottom, view.bottom)) / 2 - box.top;
    image.setPositionByOrigin(new fabric.Point(width / 2, Math.max(h, Math.min(height - h, middle / unit))), "center", "center");
    sheet.fabric.add(image);
    sheet.fabric.setActiveObject(image);
    sheet.fabric.requestRenderAll();
  });

  // ── Tools ──
  /** Set a page's canvas up for the tool. */
  function equip({ fabric: canvas }: Sheet) {
    if (!canvas) return;
    const { draw, highlight } = O, brush = canvas.freeDrawingBrush;
    canvas.isDrawingMode = tool === "draw" || tool === "highlight" && highlight.mode === "pen";
    if (tool === "draw") Object.assign(brush, { width: draw.width, color: draw.colour });
    else Object.assign(brush, { width: highlight.width, color: seeThrough(highlight.colour, highlight.strength) });
    canvas.selection = tool === "select" || tool === "picture" || tool === "watermark";
    canvas.defaultCursor = { redact: "crosshair", shape: "crosshair", highlight: "crosshair", text: "text", comment: "copy", sign: "copy" }[tool as string] ?? "default";
    // A finger scrolls the document unless the tool needs the drag
    canvas.allowTouchScrolling = !(canvas.isDrawingMode || tool === "redact" || tool === "shape");
    canvas.upperCanvasEl.style.touchAction = canvas.allowTouchScrolling ? "manipulation" : "none";
  }
  const equipAll = () => { for (const sheet of doc.sheets.values()) equip(sheet); };

  function setTool(next: Tool) {
    const same = next === tool;
    sheetOn = phone.matches && same && next !== "picture" ? !sheetOn : true;
    closeMenu();
    comments.close();
    doc.commitAll();
    tool = next;
    if (!same || !phone.matches || next === "text") unselect();
    if (panel.several()) panel.clear();
    fontNote = { text: "" };
    equipAll();
    drawSide();
    for (const sheet of doc.sheets.values()) if (sheet.near) { if (next === "text") ready(sheet); drawLines(sheet); }
    if (next === "picture") pictureInput.click();
    if (next === "text") void loadLibrary().catch(() => { /* said where a font is needed */ });
  }

  // ── Fonts of added and edited text ──
  let fontNote: { text: string; retry?: () => void } = { text: "" };
  function note(message: string, retry?: () => void) {
    if (fontNote.text === message && !retry && !fontNote.retry) return;
    fontNote = { text: message, retry };
    if (tool === "text" || chosenText()) drawSide();
  }

  function fontOf(obj: any): TextFont {
    const own: PdfFontUse | undefined = obj._pdeFont;
    if (own && obj.fontFamily === own.css) return { family: own.family, weight: own.weight, italic: own.italic, own };
    return { family: obj.fontFamily || "Arial", weight: weightOf(obj), italic: obj.fontStyle === "italic" };
  }
  const labelOf = ({ family, own }: TextFont) => (own && faces.byCss.get(own.css)?.label) || family;
  const fontNow = () => { const it = chosenText(); return it ? fontOf(it.obj) : current; };

  /** Give text a font. One of the PDF gives way to its stand-in when it lacks a letter. */
  function setTextFont(sheet: Sheet, obj: any, font: TextFont, hint = "") {
    const own = font.own && PdfFaces.has(faces.byCss.get(font.own.css), obj.text) ? font.own : undefined;
    if (font.own) obj._pdeFont = font.own; else delete obj._pdeFont;
    obj.set(own ? { fontFamily: own.css, fontWeight: "normal", fontStyle: "normal" }
      : { fontFamily: font.family, fontWeight: cssWeight(font.weight), fontStyle: font.italic ? "italic" : "normal" });
    obj.setCoords();
    sheet.fabric?.requestRenderAll();
    void showText(sheet, obj, hint);
  }

  /** Load what a piece of text needs, lay it out again, and say what its font can't do. */
  async function showText(sheet: Sheet, obj: any, hint = "") {
    const { family, weight, italic, own } = fontOf(obj), shown: string = obj.text;
    const isCurrent = () => obj.fontFamily === (own?.css ?? family) && obj.text === shown && chosen()?.obj === obj;
    if (own) { note(hint); return; }
    if (obj._pdeFont) {
      const face = faces.byCss.get(obj._pdeFont.css), lacks = [...new Set(shown.replace(/\s/g, ""))].filter(c => !PdfFaces.has(face, c));
      hint = `The font in this PDF has no ${lacks.slice(0, 8).join(" ") || "such letters"}, so this text is in ${family} instead.`;
    }
    try {
      let font = findFont(family);
      if (!font || (font.system && !obj._pdeFont)) { await loadLibrary().catch(() => {}); font = findFont(family); }
      if (font && !font.system) {
        const style = nearestStyle(font, weight, italic);
        await showFont(font, style.weight, style.italic, shown);
        const lacks = await lackingLetters(font, style.weight, style.italic, shown);
        if (lacks.length) hint = `${family} has no ${lacks.slice(0, 8).join(" ")}, so another font is used for ${lacks.length === 1 ? "it" : "them"}.`;
        relayout(sheet, obj, family);
      }
    } catch (err: any) {
      if (isCurrent()) note(`${family} couldn’t be loaded. ${err.message}`, () => void showText(sheet, obj, hint));
      return;
    }
    if (isCurrent()) note(hint);
  }

  /** Measure text again once its font has arrived. That is no change of its own to undo. */
  function relayout(sheet: Sheet, obj: any, family: string) {
    if (obj.fontFamily !== family || !sheet.objects.includes(obj)) return;
    const clean = sheet.serialise() === sheet.saved;
    fabric.cache?.clearFontCache(family);
    obj.initDimensions();
    obj.set("dirty", true);
    obj.setCoords();
    if (clean) doc.settle(sheet, json => keepMarks(sheet.id, json));
    sheet.fabric.requestRenderAll();
  }

  /** Use a font for the chosen text and the next one. */
  function chooseFont(font: TextFont, hint = "") {
    const it = chosenText();
    current = font;
    if (it) setTextFont(it.sheet, it.obj, font, hint); else note(hint);
    if (!fontList) { keepChange(); drawSide(); }
  }

  function chooseStyle(weight: number, italic: boolean) {
    const now = fontNow(), face = now.own && faces.byCss.get(now.own.css), sibling = face && faces.sibling(face, weight, italic, chosenText()?.obj.text ?? "");
    if (sibling) { chooseFont(useFace(sibling)); return; }
    const font = findFont(now.family), style = font ? nearestStyle(font, weight, italic) : { weight, italic };
    const lacks = style.italic !== italic || (style.weight >= 600) !== (weight >= 600);
    chooseFont({ family: now.family, ...style }, lacks ? `${now.family} has no ${styleName({ weight, italic }).toLowerCase()} style.` : "");
  }

  /** The fonts of the PDF seen so far, those of this page first. */
  function facesNow(): FontChoice[] {
    const here = text.facesOf(pageById(currentId)).filter(f => f.css);
    return [...here, ...faces.byCss.values()].filter((f, i, all) => all.findIndex(o => o.label === f.label) === i)
      .map(f => ({ id: `pdf:${f.css}`, family: f.label, category: f.kind, weights: [f.style.weight], italic: f.style.italic, subsets: [] }));
  }

  let fontList: (FontList & { fresh: boolean; done: (keep: boolean) => void }) | null = null;
  function openFonts() {
    const it = chosenText(), was = { font: fontNow(), note: fontNote, current };
    if (it?.obj.isEditing) it.obj.exitEditing();
    closeMenu();
    if (swap.isOpen()) swap.shut();
    const done = (keep: boolean) => {
      const list = fontList;
      if (!list) return;
      fontList = null;
      list.close();
      if (!keep) { current = was.current; if (it) setTextFont(it.sheet, it.obj, was.font); fontNote = was.note; }
      if (it && it.sheet.fabric) doc.commit(it.sheet);
      step.replaceChildren();
      layout();
      drawSide();
      options.querySelector<HTMLElement>("[data-do=font]")?.focus({ preventScroll: true });
    };
    const list = openFontList(step, {
      title: "Font", current: () => labelOf(fontNow()), text: () => it?.obj.text ?? "", inPdf: facesNow,
      style: () => fontNow(), setStyle: chooseStyle,
      use(font) {
        if (!font) return;
        const face = font.id.startsWith("pdf:") && faces.byCss.get(font.id.slice(4)), now = fontNow();
        chooseFont(face ? useFace(face) : { family: font.family, ...nearestStyle(font, now.weight, now.italic) });
      },
      done, save: () => void save("all"),
    });
    fontList = { ...list, done, fresh: !it };
    layout();
    list.focus();
  }
  function leaveFonts(keep: boolean) { fontList?.done(keep); }

  // ── Replacing the fonts of the whole PDF ──
  const swap = initFontSwap({
    place: step, compare: $("pde-compare"),
    sources: () => sources, pages: () => state.pages, currentId: () => currentId, openSource,
    redraw: () => { if (state.pages.length) void doc.work(); },
    replace: replaceSources,
    busy(on) {
      if (on && (saving || opening)) return false;
      if (on) { comments.close(); doc.commitAll(); unselect(); }
      saving = replacing = on;
      for (const part of editor.querySelectorAll<HTMLElement>(".mrow, .shelf, .mid")) part.inert = on;
      if (!on) trimDocs();
      return true;
    },
    cssOf: family => [...faces.byCss.values()].find(f => f.label === family || f.base === family)?.css || family,
    point: (families, pages) => void point(families, pages),
    save: () => void save("all"),
    undo,
    changed: () => layout(),
  });
  function openSwap() {
    leaveFonts(true);
    closeMenu();
    comments.close();
    unselect();
    panel.toggleSheet(false);
    if (panel.several()) panel.clear();
    swap.show();
    layout();
    for (const sheet of doc.sheets.values()) if (sheet.near) ready(sheet);
  }

  /** The wide column for fonts */
  function layout() {
    const on = !!fontList || swap.isOpen(), before = editor.classList.contains("step");
    step.hidden = !on;
    editor.classList.toggle("step", on);
    editor.classList.toggle("rep", !fontList && swap.isOpen() && !swap.choosing());
    editor.classList.toggle("pend", swap.pending());
    if (on !== before) doc.applyZoom();
    if (!on && before && state.pages.length) drawSide();
  }

  /** Outline the text in one of these families: on this page, or the next that has it. */
  async function point(families: string[], pages: number[]) {
    const here = position(currentId) + 1, page = state.pages[(pages.find(p => p >= here) ?? pages[0]) - 1];
    if (!page) return;
    if (page.id !== currentId) { showPage(page.id); await doc.work(); }
    const sheet = doc.sheet(page.id);
    if (!sheet?.view) return;
    const content = await text.read(sheet.view, page);
    docEl.querySelectorAll(".points").forEach(el => el.remove());
    if (!content?._faces) return;
    const matrix = sceneMatrix(sheet.view, page.rotate), unit = doc.unit(), box = document.createElement("div");
    let first: { x: number; y: number } | null = null;
    box.className = "points";
    for (const item of content.items) {
      const face = item.str?.trim() && content._faces.get(item.fontName);
      if (!face || !families.some(f => face.base === f || face.label === f)) continue;
      const [a, b, c, d, x, y] = item.transform, size = Math.hypot(c, d) || Math.hypot(a, b), [x0, y0] = apply(matrix, x, y), [x1, y1] = apply(matrix, x + a, y + b);
      const angle = Math.atan2(y1 - y0, x1 - x0), high = size * SCENE;
      first ??= { x: x0, y: y0 };
      box.insertAdjacentHTML("beforeend", `<i class="line" style="left:${(x0 + Math.sin(angle) * high * 0.8) * unit}px;top:${(y0 - Math.cos(angle) * high * 0.8) * unit}px;width:${item.width * SCENE * unit}px;height:${high * unit}px;transform:rotate(${angle}rad)"></i>`);
    }
    sheet.stamps.before(box);
    if (first) doc.show(page.id, first);
    setTimeout(() => box.remove(), 4000);
  }

  /** Swap whole documents under the pages, as one undo step. Edited text on them follows. */
  async function replaceSources(changed: Map<number, Source | number>, message: string) {
    if (!changed.size) { say(message); return; }
    const added = new Map<Source, number>();
    const pages = state.pages.map(page => {
      const next = changed.get(page.source);
      if (next === undefined) return page;
      if (typeof next === "number") return { ...page, source: next };
      if (!added.has(next)) { added.set(next, sources.length); sources = [...sources, next]; }
      return { ...page, source: added.get(next)! };
    });
    const marks = new Map(state.marks), needed: TextFont[] = [];
    for (const [i, page] of pages.entries()) {
      const json = marks.get(page.id);
      if (page === state.pages[i] || !json?.includes('"_pdeEdit"')) continue;
      const view = await (await openSource(page.source)).getPage(page.index + 1);
      await view.getOperatorList(); // brings its fonts
      const content = await text.read(view, page, false);
      marks.set(page.id, restyleEdits(json, (edit, shown) => text.under(edit, shown, content, needed)));
    }
    await Promise.all(needed.map(({ family, weight, italic }) => {
      const font = findFont(family);
      return font && showFont(font, weight, italic).catch(() => { /* said when the text is chosen */ });
    }));
    remember();
    state = { ...state, pages, marks };
    dropUnusedSources();
    say(message);
    doc.sync();
    panel.refresh();
  }

  /** Documents with replaced fonts that no undo step leads to are let go. */
  function dropUnusedSources() {
    const used = new Set([state, ...undoStack, ...redoStack].flatMap(s => s.pages.map(p => p.source)));
    sources = sources.map((s, i) => {
      if (!s.fonts || used.has(i) || !s.bytes.length) return s;
      closeSource(i);
      return { ...s, bytes: new Uint8Array() };
    });
  }

  // ── The tools column ──
  function textLook(): TextLook {
    const it = chosenText(), font = fontNow(), shown = { label: labelOf(font), css: font.own?.css ?? font.family, family: font.family, weight: font.weight, italic: font.italic, own: !!font.own };
    if (!it) return { ...shown, ...O.text };
    const { obj } = it;
    return {
      ...shown, size: Math.round(obj.fontSize * obj.scaleY), colour: typeof obj.fill === "string" ? obj.fill : "#161618", align: obj.textAlign || "left", opacity: Math.round(obj.opacity * 100),
      underline: !!obj.underline, strike: !!obj.linethrough, bullets: bulleted(obj.text), lines: Math.round(obj.lineHeight * 100) / 100, letters: Math.round(obj.charSpacing / 10),
    };
  }
  const shapeLook = (obj: any): ShapeLook & { kind: ShapeKind } => ({ kind: obj._pdeShape, colour: obj.stroke, width: obj.strokeWidth, fill: obj.fill || "none" });

  function sideState(): SideState {
    const obj = chosen()?.obj, kind = kindOf(obj), signature = readSignature();
    return {
      tool, kind, opacity: Math.round((obj?.opacity ?? 1) * 100),
      draw: kind === "draw" ? { ...O.draw, colour: obj.stroke } : O.draw,
      highlight: kind === "highlight" ? { ...O.highlight, ...readColour(obj.type === "path" ? obj.stroke : obj.fill), mode: obj.type === "path" ? "pen" : "box", width: obj.type === "path" ? obj.strokeWidth : O.highlight.width } : O.highlight,
      redact: kind === "redact" ? { colour: obj.fill } : O.redact,
      shape: kind === "shape" ? shapeLook(obj) : O.shape,
      text: textLook(), note: fontNote.text, retry: !!fontNote.retry,
      signature: signature ? signatureHtml(signature) : "",
      stamp: state.stamp, stampProblem: stampProblem(),
      comments: { title: comments.title(), list: comments.listHtml(), box: comments.boxHtml(), open: comments.isOpen() },
      undo: undoStack.length > 0, redo: redoStack.length > 0,
    };
  }

  /** A slider that is being dragged stays the same element. */
  let sliding = false;
  function drawSide() {
    if (!state.pages.length || sliding) return;
    const several = panel.several() && !phone.matches, scroll = toolList.scrollLeft, top = options.scrollTop, was = options.dataset.for;
    $("pde-tools-title").textContent = several ? `${panel.picked().length} pages chosen` : "Tools";
    toolList.classList.toggle("two", !several);
    keepFocus(toolList, () => {
      toolList.innerHTML = several ? PAGE_ACTS.map(([act, i, name]) => `<li><button type="button" data-act="${act}"${panel.cant(act) ? " disabled" : ""}><span class="ic">${icon(i)}</span>${name}</button></li>`).join("") : toolsHtml(tool);
    });
    toolList.scrollLeft = scroll;
    const on = toolList.querySelector<HTMLElement>(".on");
    if (on && phone.matches) {
      const left = on.parentElement!.offsetLeft, right = left + on.offsetWidth;
      if (right > scroll + toolList.clientWidth - 20 || left < scroll + 76) toolList.scrollLeft = left - toolList.clientWidth / 2 + 34;
    }
    const side = sideState(), about = several ? "pages" : `${tool}|${side.kind}|${side.comments.open}`;
    keepFocus(options, () => {
      options.innerHTML = several ? `<header><h2>Which pages</h2></header><form class="st-key" data-range><input type="text" id="pde-chosen" value="${formatRange(panel.picked().map(p => position(p.id)))}" aria-label="Chosen pages" autocomplete="off"><button type="submit">Choose</button></form>` +
        '<p class="wrong" role="alert" hidden></p><div class="two-links"><button type="button" class="lk" data-do="every">All pages</button><button type="button" class="lk" data-do="none">Back to the tools</button></div>' : optionsHtml(side);
    });
    options.dataset.for = about;
    options.scrollTop = about === was ? top : 0;
    options.hidden = phone.matches && (!sheetOn || panel.sheetOpen());
    editor.classList.toggle("sheetopen", phone.matches && !options.hidden);
    editor.dataset.tool = tool;
  }
  phone.addEventListener("change", () => { closeMenu(); comments.close(); if (state.pages.length) { drawSide(); doc.applyZoom(); } });

  // ── The controls of the options ──
  /** Another colour. `done` when it is not just passing by in the colour picker */
  function setColour(name: string, colour: string, done: boolean) {
    const kind = kindOf(chosen()?.obj);
    if (name === "stamp") changeStamp({ color: colour });
    else if (name === "text") { O.text.colour = colour; restyle(obj => obj.set("fill", colour)); }
    else if (name === "drawn") restyle(obj => obj.set("stroke", colour));
    else if (name === "shape" || name === "fill") setShape(name === "fill" ? { fill: colour } : { colour });
    else if (name === "redact") { O.redact.colour = colour; if (kind === "redact") restyle(obj => obj.set("fill", colour)); }
    else if (name === "highlight") { O.highlight.colour = colour; setHighlight(); }
    else if (name === "draw") O.draw.colour = colour;
    equipAll();
    if (!done) return;
    keepChange();
    const menu = editor.querySelector<HTMLElement>(`.mn [data-dots="${name}"]`);
    if (menu) { menu.outerHTML = dots(name, colour); editor.querySelector<HTMLElement>(`.mn [data-dots="${name}"] [aria-checked=true]`)?.focus(); }
    drawSide();
  }
  function setShape(change: Partial<ShapeLook>) {
    Object.assign(O.shape, change);
    restyle(obj => { if (obj._pdeShape) restyleShape(fabric, obj, { ...shapeLook(obj), ...change }); });
  }
  function setHighlight() {
    const { colour, strength } = O.highlight;
    restyle(obj => {
      if (!obj._pdeHighlight) return;
      if (obj.type === "path") obj.set("stroke", seeThrough(colour, strength));
      else obj.set({ fill: seeThrough(colour, strength), stroke: seeThrough(colour, Math.min(100, strength + 15)) });
    });
  }

  const slides: Record<string, (value: number) => void> = {
    draw: value => { O.draw.width = value; settings.pdfBrush = value; },
    shape: width => setShape({ width }),
    strength: value => { O.highlight.strength = value; const it = chosen(); if (it?.obj._pdeHighlight) O.highlight.colour = readColour(it.obj.type === "path" ? it.obj.stroke : it.obj.fill).colour; setHighlight(); },
    marker: value => { O.highlight.width = value; restyle(obj => { if (obj._pdeHighlight && obj.type === "path") { const middle = obj.getCenterPoint(); obj.set("strokeWidth", value); obj.setPositionByOrigin(middle, "center", "center"); } }); },
    opacity: value => { if (chosen()) restyle(obj => { if (!obj._pdeRedact) obj.set("opacity", value / 100); }); else O.text.opacity = value; },
    lines: value => { O.text.lines = value; restyle(obj => { if (isText(obj)) obj.set("lineHeight", value); }); },
    letters: value => { O.text.letters = value; restyle(obj => { if (isText(obj)) obj.set("charSpacing", value * 10); }); },
    "stamp-size": size => changeStamp({ size }),
    "stamp-opacity": value => changeStamp({ opacity: value / 100 }),
  };

  function setSize(size: number) {
    if (!(size > 0)) return;
    size = Math.min(400, Math.max(4, Math.round(size)));
    O.text.size = size;
    if (chosenText()) restyle(obj => obj.set("fontSize", size / obj.scaleY)); else settings.pdfFont = size;
  }

  function addBullets(obj: any) {
    const lines: string[] = obj.text.split("\n"), cursor = obj.selectionStart;
    let at = 0, moved = 0;
    const next = lines.map(line => {
      const has = line.startsWith("•");
      if (!has && at <= cursor) moved += 2;
      at += line.length + 1;
      return has ? line : `• ${line}`;
    }).join("\n");
    if (next === obj.text) return;
    obj.set("text", next);
    if (!obj.isEditing) return;
    obj.hiddenTextarea.value = next;
    obj.selectionStart = obj.selectionEnd = cursor + moved;
    obj._updateTextarea();
  }

  function textButton(what: string) {
    const it = chosenText(), now = textLook();
    if (what === "bigger" || what === "smaller") setSize(now.size + (what === "bigger" ? 1 : -1));
    else if (what === "bold") return chooseStyle(now.weight >= 600 ? 400 : 700, now.italic);
    else if (what === "italic") return chooseStyle(now.weight, !now.italic);
    else if (what === "underline" || what === "strike") {
      O.text[what] = !now[what];
      restyle(obj => obj.set(what === "strike" ? "linethrough" : what, !now[what]));
    } else if (what === "bullets") {
      if (!it) O.text.bullets = !now.bullets;
      else restyle(obj => {
        obj._bullets = !now.bullets;
        if (obj._bullets) addBullets(obj);
        else { obj.set("text", obj.text.split("\n").map((l: string) => l.replace(/^• ?/, "")).join("\n")); if (obj.isEditing) { obj.hiddenTextarea.value = obj.text; obj.selectionStart = obj.selectionEnd = obj.text.length; obj._updateTextarea(); } }
      });
    } else { O.text.align = what; restyle(obj => obj.set("textAlign", what)); }
    keepChange();
    drawSide();
  }

  async function matchText() {
    const it = chosenText(), page = it && pageById(it.sheet.id);
    if (!it || !page) return;
    await text.read(it.sheet.view, page);
    const found = await text.nearest(it.sheet, page, it.obj.left, it.obj.top);
    if (!found) { note("There is no text on this page to match."); return; }
    restyle(obj => obj.set({ fontSize: found.fontSize / obj.scaleY, fill: found.color }));
    O.text.size = Math.round(found.fontSize);
    O.text.colour = found.color;
    chooseFont(found.font);
  }

  function popMenu(button: HTMLElement, html: string, className: string, onClick?: (what: string) => boolean | void) {
    const top = button.getBoundingClientRect().bottom - editor.getBoundingClientRect().top + 8;
    openMenu(editor, html, { className, opener: button, style: phone.matches ? "" : `top:${top}px`, onClick });
  }

  // ── Clicks and keys ──
  const DO: Record<string, (button: HTMLElement) => void> = {
    undo, redo, hush: () => fail(""),
    in: () => doc.setZoom(Math.min(3, (Math.floor(doc.zoom() * 4 + 0.001) + 1) / 4)),
    out: () => doc.setZoom(Math.max(Math.min(doc.zoom(), 0.25), (Math.ceil(doc.zoom() * 4 - 0.001) - 1) / 4)),
    prev: () => showPage(state.pages[position(currentId) - 1]?.id), next: () => showPage(state.pages[position(currentId) + 1]?.id),
    full: () => void (document.fullscreenElement ? document.exitFullscreen() : root.requestFullscreen()),
    save: () => void save("all"),
    file: button => panel.fileMenu(button), "add-menu": button => panel.addMenu(button), "add-pdf": () => { addPlace = "end"; addInput.click(); },
    pages: () => { closeMenu(); comments.close(); panel.toggleSheet(true); drawSide(); }, shut: () => { panel.toggleSheet(false); drawSide(); },
    every: () => panel.chooseAll(), none: () => { panel.clear(); docEl.focus({ preventScroll: true }); },
    sheet: () => { comments.close(); sheetOn = false; drawSide(); },
    delete: () => { removeChosen(); docEl.focus({ preventScroll: true }); },
    signature: () => void makeSignature(),
    forget: () => { settings.pdfSignature = ""; say("Your signature is deleted from this browser."); drawSide(); },
    picture: () => pictureInput.click(),
    font: openFonts, fonts: openSwap, match: () => void matchText(), retry: () => { const { retry } = fontNote; note(""); retry?.(); },
    unstamp: () => { setStamp(null); drawSide(); }, slant: () => { changeStamp({ diagonal: !(state.stamp?.diagonal ?? true) }); drawSide(); },
    weight: button => popMenu(button, weightMenuHtml(textLook()), "weights", what => { const now = fontNow(); if (what === "italic") chooseStyle(now.weight, !now.italic); else chooseStyle(Number(what), now.italic); }),
    colour: button => popMenu(button, colourMenuHtml(textLook()), "small", () => false),
    spacing: button => popMenu(button, spacingMenuHtml(textLook()), "small", () => false),
  };
  root.addEventListener("click", e => {
    const target = (e.target as HTMLElement).closest<HTMLElement>("button");
    if (!target || (target as HTMLButtonElement).disabled) return;
    const { do: act, tool: next, act: pageAct, colour, shape, marker, text: style, goto, uncomment, page } = target.dataset;
    if (act) DO[act]?.(target);
    else if (next) setTool(next as Tool);
    else if (pageAct && toolList.contains(target)) panel.act(pageAct as PageAct);
    else if (colour) setColour(target.closest<HTMLElement>("[data-dots]")!.dataset.dots!, colour, true);
    else if (shape) { O.shape.kind = shape as ShapeKind; unselect(); drawSide(); }
    else if (marker) { O.highlight.mode = marker as "pen"; unselect(); equipAll(); drawSide(); }
    else if (style) textButton(style);
    else if (goto) comments.openNote(Number(page), Number(goto), true);
    else if (uncomment) comments.remove(Number(page), Number(uncomment));
    else if (target.dataset.comment) { if (options.contains(target)) comments.clicked(e); }
  });

  editor.addEventListener("input", e => {
    const input = e.target as HTMLInputElement, { slide, stamp } = input.dataset;
    if (slide) { sliding = true; showSlide(input); slides[slide]?.(Number(input.value)); equipAll(); }
    else if (input.type === "color") setColour(input.closest<HTMLElement>("[data-dots]")!.dataset.dots!, input.value, false);
    else if (stamp) { changeStamp({ [stamp]: input.value }); }
    else if (input.dataset.size !== undefined) { if (Number(input.value) >= 4) setSize(Number(input.value)); }
    else if (options.contains(input)) comments.typed(e);
  });
  editor.addEventListener("change", e => {
    const input = e.target as HTMLInputElement;
    if (input.dataset.slide) { sliding = false; keepChange(); drawSide(); }
    else if (input.type === "color") setColour(input.closest<HTMLElement>("[data-dots]")!.dataset.dots!, input.value, true);
    else if (input.dataset.size !== undefined) { setSize(Number(input.value)); keepChange(); drawSide(); }
    else if (input.dataset.stamp) drawSide();
  });
  options.addEventListener("submit", e => {
    e.preventDefault();
    const wrong = options.querySelector<HTMLElement>(".wrong")!, problem = panel.chooseRange(options.querySelector("input")!.value);
    if (problem) { wrong.textContent = problem; wrong.hidden = false; }
  });
  radioKeys(editor);

  const typing = (target: EventTarget | null) => (target as HTMLElement | null)?.closest?.("input:not([type=range]):not([type=color]), textarea:not([data-fabric]), select, [contenteditable]");
  window.addEventListener("keydown", e => {
    if (root.classList.contains("hidden") || !state.pages.length || opening || e.defaultPrevented || document.querySelector(".pop")) return;
    const target = e.target as HTMLElement, key = e.key.toLowerCase();
    if (target !== document.body && !root.contains(target) && !target.matches("[data-fabric]")) return; // settings and the menu of the site
    if ((e.ctrlKey || e.metaKey) && key === "s") { e.preventDefault(); void save("all"); return; }
    if (typing(target) || replacing) return;
    if ((e.ctrlKey || e.metaKey) && (key === "z" || key === "y")) {
      e.preventDefault();
      if (key === "y" || e.shiftKey) redo(); else undo();
    } else if (key === "delete" || key === "backspace") {
      const it = chosen();
      if (!it || it.obj.isEditing) return;
      e.preventDefault();
      removeChosen();
    } else if (target === docEl && !e.ctrlKey && (key === "pagedown" || key === "pageup")) {
      e.preventDefault();
      DO[key === "pagedown" ? "next" : "prev"](docEl);
    }
  });

  // ── Saving ──
  const baseName = () => sources[state.pages[0]?.source ?? 0].name.replace(/\.[^.]+$/, "");
  function download(blob: Blob, name: string) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
  }
  function busySaving(on: boolean) {
    saving = on;
    for (const b of editor.querySelectorAll<HTMLButtonElement>(".tools > .go, .mrow .go")) { b.disabled = on; b.textContent = on ? "Saving…" : "Save PDF"; }
    if (!on) trimDocs();
  }

  async function save(what: SaveWhat) {
    if (!state.pages.length || saving || opening || document.querySelector(".pop")) return;
    comments.close();
    closeMenu();
    leaveFonts(true);
    // Fonts that are only shown so far are put in first
    if (!await swap.settle()) return;
    doc.commitAll();
    fail("");
    const base = baseName(), names = { all: `${base}-edited.pdf`, some: `${base}-pages.pdf`, pictures: `${base}-images.zip` };
    const picked = panel.picked(), some = picked.length ? picked : [pageById(currentId)!];
    const choice = await askSave({
      names, total: state.pages.length, chosen: some.map(p => position(p.id)), what, clean: settings.privacy,
      redacted: state.pages.flatMap((p, i) => hasRedaction(state.marks.get(p.id)) ? [i] : []),
      notes: state.pages.flatMap((p, i) => (state.notes.get(p.id) ?? []).map(() => i)),
    });
    if (!choice || saving || opening) return;
    if (choice.what === "pictures") { await savePictures(names.pictures); return; }
    await write(choice.what === "all" ? state.pages : some, names[choice.what], choice.clean, choice.notes);
  }

  async function write(which: Page[], fileName: string, clean: boolean, withNotes: boolean) {
    const now = state, [{ source }] = which, original = sources[source], notesOf = (p: Page) => withNotes ? now.notes.get(p.id) : undefined;
    const done = (bytes: Uint8Array) => {
      download(new Blob([bytes as BlobPart], { type: "application/pdf" }), fileName);
      if (which.length === now.pages.length) saved = now;
      say(`Saved ${fileName}: ${plural(which.length)}, ${fileSize(bytes.length)}.`);
    };
    const untouched = which.length === original.pages.length && which.every((p, i) => p.source === source && p.index === i && !p.rotate && !now.marks.has(p.id) && !notesOf(p)?.length);
    // Nothing changed: the original as it is
    if (untouched && !now.stamp && !original.fonts && !clean) { done(original.bytes); return; }
    const problem = which.map(p => sources[p.source].problem).find(Boolean);
    if (problem) { fail(problem); return; }
    busySaving(true);
    try {
      let watermark;
      if (now.stamp) {
        let marked: Set<number>;
        try { marked = stampedPages(now.stamp, now.pages.length); } catch (err: any) { throw new PdfFileError(`Watermark pages: ${err.message}`); }
        const order = new Map(now.pages.map((p, i) => [p.id, i]));
        watermark = { ...now.stamp, marked: new Set([...which.keys()].filter(i => marked.has(order.get(which[i].id)!))) };
      }
      const { savePdf } = await import("./pdf-editor-save.ts");
      const bytes = await savePdf({
        sources, pages: which.map(p => ({ ...p, marks: now.marks.get(p.id), notes: notesOf(p) })), watermark, privacy: clean,
        fabric, pdfFonts: new Map([...faces.byCss].map(([css, face]) => [css, face.name])), openSource, onProgress: message => say(message, true),
        confirmSigned: askSigned,
      });
      if (bytes) done(bytes); else say("Not saved: the signed file is unchanged.");
    } catch (err: any) {
      console.error("[PDF Editor] Export error:", err);
      say("");
      fail(err instanceof PdfFileError ? err.message : `The PDF couldn’t be saved: ${err?.message || "unknown error"}`);
    } finally { busySaving(false); }
  }

  async function savePictures(fileName: string) {
    busySaving(true);
    try {
      const total = state.pages.length, made = await zipPictures(state.pages, openSource, inUse, page => say(`Looking for pictures… page ${page} of ${total}`, true));
      if (!made) { say("There are no pictures in this PDF."); return; }
      download(made.zip, fileName);
      say(`Saved ${fileName}: ${made.count} picture${made.count === 1 ? "" : "s"}.`);
    } catch (err: any) {
      console.error("[PDF Editor] Export images error:", err);
      say("");
      fail(`The pictures couldn’t be saved: ${err?.message || "unknown error"}`);
    } finally { busySaving(false); }
  }

  // ── The shell ──
  initStart($("pde-start"), { input: $<HTMLInputElement>("pde-file-input"), onFiles: files => void addFiles(files, "end") });
  look.onChange(() => {
    setAccent(getComputedStyle(root).getPropertyValue("--ink-acc").trim());
    for (const sheet of doc.sheets.values()) { for (const obj of sheet.objects) if (!obj._pdeCoverRect) dress(fabric, obj); sheet.fabric?.requestRenderAll(); }
  });

  return {
    show() { if (state.pages.length) doc.applyZoom(); },
    hide() {
      closeMenu();
      comments.close();
      leaveFonts(true);
      doc.commitAll();
      unselect();
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    },
    addFiles: files => void addFiles(files, "end"),
    escape() {
      if (document.fullscreenElement) { void document.exitFullscreen(); return true; }
      if (closeMenu(true)) return true;
      if (fontList) { leaveFonts(false); return true; }
      if (swap.isOpen()) { swap.escape(); return true; }
      if (panel.sheetOpen()) { panel.toggleSheet(false); drawSide(); return true; }
      if (comments.close()) return true;
      if (chosen()) { unselect(); return true; }
      if (panel.several()) { panel.clear(); return true; }
      return false;
    },
  };
}
