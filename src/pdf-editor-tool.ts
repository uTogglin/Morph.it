// ── PDF Editor Tool ──────────────────────────────────────────────────────────
// Renders PDF pages with pdfjs-dist and lets users annotate them with Fabric.js.
// The page sidebar is in pdf-editor-pages.ts, saving in pdf-editor-save.ts.

import type { PDFDocumentProxy } from "pdfjs-dist";
import { loadPdfjs, openPdf } from "./utils/pdfjs.ts";
import { inspectPdf, lockedMessage, PdfFileError } from "./pdf-pages.ts";
import {
  apply, BASELINE, cssWeight, invert, loadMarks, marksToJson, paintMarks, restyleEdits, SCENE, sceneMatrix, weightOf,
  type Matrix, type PdfFontUse, type TextEdit,
} from "./pdf-editor-marks.ts";
import { initPagePanel, pageSize, plural, showStamp, stampedPages, type Page, type Place, type Source, type Stamp } from "./pdf-editor-pages.ts";
import { initFontPanel, initFontPicker, lackingLetters, PdfFaces, standIn, type PdfFace } from "./pdf-editor-fonts.ts";
import { findFont, loadLibrary, nearestStyle, showFont, styleName, WEIGHTS, type FontChoice } from "./pdf-fonts.ts";

type PdeTool = "select" | "text" | "draw" | "highlight" | "redact" | "image";
type HlMode = "pen" | "box";

export function initPdfEditorTool() {
  /* ── DOM refs ── */
  const uploadSection = document.getElementById("pde-upload") as HTMLDivElement;
  const editorSection = document.getElementById("pde-editor") as HTMLDivElement;
  const dropArea = document.getElementById("pde-drop-area") as HTMLDivElement;
  const dropText = document.getElementById("pde-drop-text") as HTMLSpanElement;
  const fileInput = document.getElementById("pde-file-input") as HTMLInputElement;
  const imgInput = document.getElementById("pde-img-input") as HTMLInputElement;

  const canvasWrap = document.getElementById("pde-canvas-wrap") as HTMLDivElement;
  const bgCanvas = document.getElementById("pde-bg-canvas") as HTMLCanvasElement;
  let _bgImageData: ImageData | null = null;
  const fabricCanvasEl = document.getElementById("pde-fabric-canvas") as HTMLCanvasElement;

  const prevBtn = document.getElementById("pde-prev") as HTMLButtonElement;
  const nextBtn = document.getElementById("pde-next") as HTMLButtonElement;
  const pageInfo = document.getElementById("pde-page-info") as HTMLSpanElement;
  const zoomInBtn = document.getElementById("pde-zoom-in") as HTMLButtonElement;
  const zoomOutBtn = document.getElementById("pde-zoom-out") as HTMLButtonElement;
  const zoomLabel = document.getElementById("pde-zoom-label") as HTMLSpanElement;
  const downloadBtn = document.getElementById("pde-download") as HTMLButtonElement;
  const exportImagesBtn = document.getElementById("pde-export-images") as HTMLButtonElement;
  const fullscreenBtn = document.getElementById("pde-fullscreen") as HTMLButtonElement;
  const fsEnterIcon = document.getElementById("pde-fs-enter-icon") as HTMLElement;
  const fsExitIcon = document.getElementById("pde-fs-exit-icon") as HTMLElement;
  const pdfEditorPage = document.getElementById("pdf-editor-page") as HTMLElement;

  const undoBtn = document.getElementById("pde-undo") as HTMLButtonElement;
  const redoBtn = document.getElementById("pde-redo") as HTMLButtonElement;
  const deleteBtn = document.getElementById("pde-delete-obj") as HTMLButtonElement;

  const colorInput = document.getElementById("pde-color") as HTMLInputElement;
  const colorHex = document.getElementById("pde-color-hex") as HTMLSpanElement;
  const textProps = document.getElementById("pde-text-props") as HTMLDivElement;
  const drawProps = document.getElementById("pde-draw-props") as HTMLDivElement;
  const redactProps = document.getElementById("pde-redact-props") as HTMLDivElement;
  const redactColorInput = document.getElementById("pde-redact-color") as HTMLInputElement;
  const redactColorHex = document.getElementById("pde-redact-color-hex") as HTMLSpanElement;
  const highlightProps = document.getElementById("pde-highlight-props") as HTMLDivElement;
  const hlColorInput = document.getElementById("pde-hl-color") as HTMLInputElement;
  const hlColorHex = document.getElementById("pde-hl-color-hex") as HTMLSpanElement;
  const hlStrengthInput = document.getElementById("pde-hl-strength") as HTMLInputElement;
  const hlStrengthLabel = document.getElementById("pde-hl-strength-label") as HTMLSpanElement;
  const hlPenSizeGroup = document.getElementById("pde-hl-pen-size-group") as HTMLDivElement;
  const hlPenSizeInput = document.getElementById("pde-hl-pen-size") as HTMLInputElement;
  const hlPenSizeLabel = document.getElementById("pde-hl-pen-size-label") as HTMLSpanElement;
  const opacityGroup = document.getElementById("pde-opacity-group") as HTMLDivElement;
  const brushInput = document.getElementById("pde-brush-size") as HTMLInputElement;
  const brushLabel = document.getElementById("pde-brush-label") as HTMLSpanElement;
  const fontInput = document.getElementById("pde-font-size") as HTMLInputElement;
  const fontSearchInput = document.getElementById("pde-font-search") as HTMLInputElement;
  const fontNote = document.getElementById("pde-font-note") as HTMLParagraphElement;
  const weightSelect = document.getElementById("pde-font-weight") as HTMLSelectElement;
  const lineSpacingInput = document.getElementById("pde-line-spacing") as HTMLInputElement;
  const letterSpacingInput = document.getElementById("pde-letter-spacing") as HTMLInputElement;
  const boldBtn = document.getElementById("pde-bold") as HTMLButtonElement;
  const italicBtn = document.getElementById("pde-italic") as HTMLButtonElement;
  const underlineBtn = document.getElementById("pde-underline") as HTMLButtonElement;
  const strikeBtn = document.getElementById("pde-strikethrough") as HTMLButtonElement;
  const bulletBtn = document.getElementById("pde-bullet") as HTMLButtonElement;
  const matchTextBtn = document.getElementById("pde-match-text") as HTMLButtonElement;
  const alignBtns = document.querySelectorAll<HTMLButtonElement>("[data-pde-align]");
  const hlModePenBtn = document.getElementById("pde-hl-mode-pen") as HTMLButtonElement;
  const hlModeBoxBtn = document.getElementById("pde-hl-mode-box") as HTMLButtonElement;
  const opacityInput = document.getElementById("pde-opacity") as HTMLInputElement;
  const opacityLabel = document.getElementById("pde-opacity-label") as HTMLSpanElement;
  const stampEl = document.getElementById("pde-stamp") as HTMLSpanElement;
  const statusEl = document.getElementById("pde-status") as HTMLParagraphElement;
  const errorEl = document.getElementById("pde-error") as HTMLParagraphElement;

  /* ── State ── */
  /* ── State ── */
  /** Everything undo and redo restore. Never changed in place. */
  interface DocState {
    pages: Page[];
    /** Page id → what was added to it (see pdf-editor-marks.ts) */
    marks: Map<number, string>;
    stamp: Stamp | null;
  }
  const EMPTY: DocState = { pages: [], marks: new Map(), stamp: null };
  let state = EMPTY;
  /** Earlier states, each with the page its change was made on. */
  let undoStack: (DocState & { at: number })[] = [];
  let redoStack: (DocState & { at: number })[] = [];
  let sources: Source[] = [];
  let nextId = 1;
  let currentId = 0;
  let zoom = 1;
  /** Canvas pixels of the page per scene unit. More than the zoom on phones, to stay sharp and readable for OCR. */
  let pixels = 1;
  /** Each page is fitted to the width until the user zooms. Phones start this way. */
  let fitWidth = false;
  const phone = matchMedia("(max-width: 640px)");
  let activePdeTool: PdeTool = "select";
  let hlMode: HlMode = "pen";
  let fabricCanvas: any = null;
  let fabricModule: any = null;
  let opening = false;
  let saving = false;

  // The page on the canvas
  /** Its id once its marks are loaded, 0 while pages are being switched */
  let loadedId = 0;
  let currentView: any = null;
  let scene: Matrix = [1, 0, 0, 1, 0, 0];
  /** Its marks as last saved in `state` */
  let savedMarks = "";
  let holdHistory = false;
  let imageUrls: string[] = [];

  // Bullet point state
  const bulletedObjects = new WeakSet<any>();
  let bulletModeActive = false;
  let bulletGuard = false;

  // Text of each page by page id, for finding and matching existing text
  const pageTextContent: Map<number, any> = new Map();
  let textEditCounter = 0;

  const say = (message: string) => { statusEl.textContent = message; };
  function fail(message: string) {
    errorEl.textContent = message;
    errorEl.hidden = !message;
    if (message) errorEl.scrollIntoView({ block: "nearest" });
  }
  const pageById = (id: number) => state.pages.find(p => p.id === id);

  // OCR fallback state — tracks image-only pages where text was detected via OCR
  const ocrOverlay = document.getElementById("pde-ocr-overlay") as HTMLDivElement;
  const ocrStatus = document.getElementById("pde-ocr-status") as HTMLSpanElement;
  function showOcrOverlay(show: boolean) { ocrOverlay.classList.toggle("hidden", !show); }
  function updateOcrProgress(pct: number, msg: string) { ocrStatus.textContent = `${msg} (${pct}%)`; }

  // Redact tool state
  let redactDragStart: { x: number; y: number } | null = null;
  let redactDragRect: any = null;

  /* ── Fonts of added and edited text ── */
  /** `own` is a font of the PDF, used as long as it has all letters; the rest describes what stands in for it. */
  interface TextFont { family: string; weight: number; italic: boolean; own?: PdfFontUse; }
  /** For new text, and what the controls show. */
  let current: TextFont = { family: "Arial", weight: 400, italic: false };
  const faces = new PdfFaces();

  const isText = (obj: any) => obj?.type === "i-text" || obj?.type === "textbox" || obj?.type === "text";
  const activeText = () => { const obj = fabricCanvas?.getActiveObject(); return isText(obj) ? obj : null; };
  const useFace = (face: PdfFace): TextFont => {
    const look = { family: standIn(face), weight: face.style.weight, italic: face.style.italic };
    return face.css ? { ...look, own: { css: face.css, ...look } } : look;
  };
  function fontOf(obj: any): TextFont {
    const own: PdfFontUse | undefined = obj._pdeFont;
    if (own && obj.fontFamily === own.css) return { family: own.family, weight: own.weight, italic: own.italic, own };
    return { family: obj.fontFamily || "Arial", weight: weightOf(obj), italic: obj.fontStyle === "italic" };
  }
  const labelOf = ({ family, own }: TextFont) => (own && faces.byCss.get(own.css)?.label) || family;

  /** Give text a font. One of the PDF gives way to its stand-in when it lacks a letter. */
  function setTextFont(obj: any, font: TextFont, hint = "") {
    const own = font.own && PdfFaces.has(faces.byCss.get(font.own.css), obj.text) ? font.own : undefined;
    if (font.own) obj._pdeFont = font.own; else delete obj._pdeFont;
    obj.set(own ? { fontFamily: own.css, fontWeight: "normal", fontStyle: "normal" }
      : { fontFamily: font.family, fontWeight: cssWeight(font.weight), fontStyle: font.italic ? "italic" : "normal" });
    obj.setCoords();
    fabricCanvas.requestRenderAll();
    void showText(obj, hint);
  }

  /** Load what a piece of text needs, lay it out again, and say what its font can't do. */
  async function showText(obj: any, hint = "") {
    const { family, weight, italic, own } = fontOf(obj), text: string = obj.text;
    const isCurrent = () => obj.fontFamily === (own?.css ?? family) && obj.text === text;
    if (own) { note(hint); return; }
    if (obj._pdeFont) {
      const face = faces.byCss.get(obj._pdeFont.css), lacks = [...new Set(text.replace(/\s/g, ""))].filter(c => !PdfFaces.has(face, c));
      hint = `The font in this PDF has no ${lacks.slice(0, 8).join(" ") || "such letters"}, so this text is in ${family} instead.`;
    }
    try {
      let font = findFont(family);
      if (!font || (font.system && !obj._pdeFont)) { await loadLibrary().catch(() => {}); font = findFont(family); }
      if (font && !font.system) {
        const style = nearestStyle(font, weight, italic);
        await showFont(font, style.weight, style.italic, text);
        const lacks = await lackingLetters(font, style.weight, style.italic, text);
        if (lacks.length) hint = `${family} has no ${lacks.slice(0, 8).join(" ")}, so another font is used for ${lacks.length === 1 ? "it" : "them"}.`;
        relayout(obj, family);
      }
    } catch (err: any) {
      if (isCurrent()) note(`${family} couldn't be loaded. ${err.message}`, () => void showText(obj, hint));
      return;
    }
    if (isCurrent()) note(hint);
  }

  /** Measure text again once its font has arrived. That is no change of its own to undo. */
  function relayout(obj: any, family: string) {
    if (obj.fontFamily !== family || !fabricCanvas?.getObjects().includes(obj)) return;
    const clean = loadedId && serializeFabricState() === savedMarks, width = obj.width;
    (fabricModule.cache ?? fabricModule.default?.cache)?.clearFontCache(family);
    obj.initDimensions();
    obj.setCoords();
    if (clean && obj.width !== width) { savedMarks = serializeFabricState(); keepMarks(loadedId, savedMarks); }
    fabricCanvas.requestRenderAll();
  }

  function note(message: string, retry?: () => void) {
    fontNote.textContent = message;
    fontNote.hidden = !message;
    if (!retry) return;
    const again = document.createElement("button");
    again.type = "button";
    again.className = "pde-link-btn";
    again.textContent = "Try again";
    again.addEventListener("click", retry);
    fontNote.append(" ", again);
  }

  /** Use a font for the selected text, or for the next one. */
  function chooseFont(font: TextFont, hint = "") {
    current = font;
    const obj = activeText();
    if (obj) { setTextFont(obj, font, hint); current = fontOf(obj); } else note(hint);
    showCurrentFont();
    if (obj) commitMarks();
  }

  function chooseStyle(weight: number, italic: boolean) {
    const face = current.own && faces.byCss.get(current.own.css);
    const sibling = face && faces.sibling(face, weight, italic, activeText()?.text ?? "");
    if (sibling) { chooseFont(useFace(sibling)); return; }
    const font = findFont(current.family), style = font ? nearestStyle(font, weight, italic) : { weight, italic };
    const lacks = style.italic !== italic || (style.weight >= 600) !== (weight >= 600);
    chooseFont({ family: current.family, ...style }, lacks ? `${current.family} has no ${styleName({ weight, italic }).toLowerCase()} style.` : "");
  }

  function showCurrentFont() {
    const { weight, italic, family } = current, font = findFont(family);
    fontPicker.refresh();
    boldBtn.classList.toggle("active", weight >= 600);
    italicBtn.classList.toggle("active", italic);
    boldBtn.setAttribute("aria-pressed", String(weight >= 600));
    italicBtn.setAttribute("aria-pressed", String(italic));
    const weights = [...new Set([...(font?.weights ?? [400, 700]), weight])].sort((a, b) => a - b);
    weightSelect.replaceChildren(...weights.map(w => new Option(WEIGHTS[w] ?? String(w), String(w), false, w === weight)));
    weightSelect.disabled = weights.length < 2;
  }

  /** The fonts of the PDF seen so far, those of this page first. */
  function facesNow(): FontChoice[] {
    const here = [...(pageTextContent.get(currentId)?._faces as Map<string, PdfFace> | undefined)?.values() ?? []].filter(f => f.css);
    return [...here, ...faces.byCss.values()].filter((f, i, all) => all.findIndex(o => o.label === f.label) === i)
      .map(f => ({ id: `pdf:${f.css}`, family: f.label, category: f.kind, weights: [f.style.weight], italic: f.style.italic, subsets: [] }));
  }

  const fontPicker = initFontPicker({
    input: fontSearchInput, place: document.getElementById("pde-font-picker")!,
    current: () => labelOf(current),
    text: () => activeText()?.text ?? "",
    inPdf: facesNow,
    pick: font => {
      const face = font.id.startsWith("pdf:") && faces.byCss.get(font.id.slice(4));
      chooseFont(face ? useFace(face) : { family: font.family, ...nearestStyle(font, current.weight, current.italic) });
    },
  });
  showCurrentFont();

  function getDefaults() {
    const brush = (() => { try { return parseInt(localStorage.getItem("convert-pde-brush") ?? "3"); } catch { return 3; } })();
    const font = (() => { try { return parseInt(localStorage.getItem("convert-pde-font") ?? "16"); } catch { return 16; } })();
    return { brush, font };
  }

  /* ── Opening files ── */
  /** pdf.js documents, most recently used last. Only a few stay open. */
  const openDocs = new Map<number, Promise<PDFDocumentProxy>>();
  const MAX_OPEN_DOCS = 3;

  function openSource(source: number): Promise<PDFDocumentProxy> {
    const doc = openDocs.get(source) ?? openPdf(sources[source].bytes, true);
    openDocs.delete(source);
    openDocs.set(source, doc);
    trimDocs(source);
    return doc;
  }

  function trimDocs(keep?: number) {
    if (saving) return; // the export may be reading any of them
    for (const [source, doc] of openDocs) {
      if (openDocs.size <= MAX_OPEN_DOCS) return;
      if (source === keep || source === pageById(currentId)?.source) continue;
      openDocs.delete(source);
      void doc.then(d => d.loadingTask.destroy(), () => {});
    }
  }

  const isPicture = (file: File) => file.type.startsWith("image/");

  /** Read files, keeping the good ones. Problems are reported by name. */
  async function readFiles(files: File[], first: number, viewOnly: boolean) {
    const added: Source[] = [], problems: string[] = [];
    let signed = false;
    for (const file of files) {
      say(`Reading ${file.name}…`);
      try {
        if (isPicture(file)) {
          const { picturePage } = await import("./pdf-editor-save.ts");
          const { bytes, width, height } = await picturePage(file);
          added.push({ name: file.name, bytes, pages: [{ width, height }], made: true });
          continue;
        }
        const bytes = new Uint8Array(await file.arrayBuffer());
        let doc: PDFDocumentProxy;
        try { doc = await openPdf(bytes, true); } catch (err: any) {
          throw err?.name === "PasswordException" ? new PdfFileError(lockedMessage(file.name)) : err;
        }
        try {
          // Both PDF libraries have to agree on a file before it is accepted.
          const info = await inspectPdf(bytes, file.name);
          if (info.pages.length !== doc.numPages) throw new PdfFileError(`"${file.name}" is damaged: its pages can't be counted reliably.`);
          signed ||= info.signed;
          added.push({ name: file.name, bytes, pages: info.pages });
          const { missing } = info;
          if (missing.length) problems.push(`"${file.name}" is damaged: content is missing on page${missing.length > 1 ? "s" : ""} ${missing.join(", ")}. The rest can be edited and saved.`);
        } catch (err) {
          if (!viewOnly || added.length || !(err instanceof PdfFileError)) { await doc.loadingTask.destroy(); throw err; }
          const { width, height } = (await doc.getPage(1)).getViewport({ scale: 1 });
          added.push({ name: file.name, bytes, pages: Array(doc.numPages).fill({ width, height }), problem: err.message });
        }
        const source = first + added.length - 1;
        openDocs.set(source, Promise.resolve(doc));
        trimDocs(source);
      } catch (err) {
        console.warn("[PDF Editor] Could not read file:", err);
        problems.push(err instanceof PdfFileError ? err.message : `"${file.name}" couldn't be read. It may be damaged, or not a supported file.`);
      }
    }
    say("");
    return { added, problems, signed };
  }

  const pagesOf = (source: Source, index: number, which: Iterable<number> = source.pages.keys()): Page[] =>
    [...which].map(i => ({ id: nextId++, source: index, index: i, rotate: 0 }));

  /** Ask which pages of the sources from `first` on to use. Null when cancelled. */
  async function askPages(first: number, problems: string[], places: { value: string; label: string }[], place: string) {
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

  function closeSource(source: number) {
    void openDocs.get(source)?.then(d => d.loadingTask.destroy(), () => {});
    openDocs.delete(source);
  }

  /** Forget the sources from `first` on. */
  function dropSources(first: number) {
    for (const source of [...openDocs.keys()]) if (source >= first) closeSource(source);
    sources = sources.slice(0, first);
  }

  /** Open files as a new document. The first PDF can be view-only; it says so. */
  async function openFiles(files: File[]) {
    if (opening || saving || !files.length) return;
    opening = true;
    fail("");
    dropText.textContent = `Reading ${files[0].name}…`;
    try {
      closeDocument();
      const merging = files.length > 1;
      const { added, problems, signed } = await readFiles(files, 0, !merging);
      sources = added;
      const pages = merging ? (await askPages(0, problems.splice(0), [], ""))?.pages : added.flatMap((s, i) => pagesOf(s, i));
      if (pages?.length) {
        state = { ...EMPTY, pages };
        currentId = state.pages[0].id;
        uploadSection.classList.add("hidden");
        editorSection.classList.remove("hidden");
        await initFabric();
        fitWidth = phone.matches;
        updateUndoRedoButtons();
        panel.refresh();
        await renderPage();
        const { problem } = added[0];
        if (problem) problems.unshift(`${problem} You can look at it here, but changes can't be saved.`);
        if (signed) say("This PDF has a digital signature. Saving changes will remove it.");
      }
      if (merging) (pages ? document.getElementById("pde-pages-add")! : dropArea).focus();
      fail(problems.join(" "));
    } catch (err: any) {
      console.error("[PDF Editor] Failed to open:", err);
      fail(`This file couldn't be opened: ${err?.message || "unknown error"}`);
    } finally {
      opening = false;
      dropText.textContent = DROP_TEXT;
    }
  }

  /** Add the pages of more files, as one undo step. */
  async function addFiles(files: File[], place: Place) {
    if (!state.pages.length) { void openFiles(files); return; }
    if (opening || saving) return;
    opening = true;
    fail("");
    try {
      const before = typeof place === "number" ? state.pages[place - 1]?.id : 0;
      const first = sources.length;
      const { added, problems, signed } = await readFiles(files, first, false);
      if (!state.pages.length) return;
      sources = [...sources, ...added];
      const at = (value: string) => value === "start" ? 0 : value === "end" ? state.pages.length
        : state.pages.findIndex(p => p.id === (value === "after" ? currentId : before)) + 1;
      let pages: Page[] | undefined, where = String(place);
      if (files.every(isPicture)) pages = added.flatMap((s, i) => pagesOf(s, first + i));
      else {
        const places = [["start", "at the start"], ["after", `after this page (${at("after")})`], ["end", "at the end"]];
        if (before !== 0) {
          where = places.find(([value]) => at(value) === at(where))?.[0] ?? where;
          if (where === String(place)) places.push([where, `where dropped (after ${at(where)})`]);
        }
        const from = document.activeElement as HTMLElement | null;
        const picked = await askPages(first, problems.splice(0), places.map(([value, label]) => ({ value, label })), where);
        (from?.offsetParent && from !== document.body ? from : document.getElementById("pde-pages-add")!).focus({ preventScroll: true });
        if (picked) ({ pages, place: where } = picked);
      }
      if (pages?.length) insertPages(pages, at(where), signed ? " A digital signature was found; it won't carry over to the new file." : "");
      fail(problems.join(" "));
    } finally {
      opening = false;
    }
  }

  function insertPages(pages: Page[], at: number, note = "") {
    changePages([...state.pages.slice(0, at), ...pages, ...state.pages.slice(at)],
      `Added ${plural(pages.length)} ${at ? `after page ${at}` : "at the start"}.${note}`);
    showPage(pages[0].id);
  }

  async function addBlank(at: number) {
    const { blankPage } = await import("./pdf-editor-save.ts");
    const like = pageById(currentId);
    if (!like) return;
    const { width, height } = pageSize(sources[like.source], like);
    const source: Source = { name: "Blank page", bytes: await blankPage(width, height), pages: [{ width, height }], made: true, blank: true };
    sources = [...sources, source];
    insertPages(pagesOf(source, sources.length - 1), at);
  }

  /** Let go of the document and everything drawn from it. */
  function closeDocument() {
    turn++;
    renderTask?.cancel();
    loadedId = currentId = 0;
    currentView = null;
    _bgImageData = null;
    for (const doc of openDocs.values()) void doc.then(d => d.loadingTask.destroy(), () => {});
    openDocs.clear();
    imageUrls.forEach(url => URL.revokeObjectURL(url));
    imageUrls = [];
    sources = [];
    state = EMPTY;
    undoStack = [];
    redoStack = [];
    zoom = 1;
    fitWidth = false;
    pageTextContent.clear();
    faces.clear();
    fontPanel.reset();
    fontPreview = null;
    shownPreview = false;
    current = { family: "Arial", weight: 400, italic: false };
    showCurrentFont();
    note("");
    fabricCanvas?.clear();
    fabricCanvas?.setDimensions({ width: 1, height: 1 });
    bgCanvas.width = bgCanvas.height = 0;
    panel.reset();
    say("");
    fail("");
    editorSection.classList.add("hidden");
    uploadSection.classList.remove("hidden");
  }

  const DROP_TEXT = dropText.textContent!;
  dropArea.addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", () => {
    const files = [...(fileInput.files ?? [])];
    fileInput.value = "";
    void openFiles(files);
  });
  pdfEditorPage.addEventListener("dragover", (e) => {
    if (!e.dataTransfer?.types.includes("Files")) return;
    e.preventDefault();
    dropArea.classList.add("drag-over");
  });
  pdfEditorPage.addEventListener("dragleave", (e) => {
    if (!pdfEditorPage.contains(e.relatedTarget as Node | null)) dropArea.classList.remove("drag-over");
  });
  pdfEditorPage.addEventListener("drop", (e) => {
    e.preventDefault();
    e.stopPropagation();
    dropArea.classList.remove("drag-over");
    const files = [...(e.dataTransfer?.files ?? [])];
    if (files.length) void addFiles(files, "end");
  });

  /* ── Page sidebar ── */
  const panel = initPagePanel({
    sources: () => sources,
    pages: () => state.pages,
    currentId: () => currentId,
    stamp: () => state.stamp,
    show: showPage,
    change: changePages,
    setStamp,
    add: (files, place) => void addFiles(files, place),
    addBlank: at => void addBlank(at),
    extract: pages => void save(pages, `${baseName()}-pages.pdf`),
    close: () => {
      if (saving || opening) return;
      commitMarks();
      if (undoStack.length && !confirm("Close this PDF? Changes you haven't downloaded will be lost.")) return;
      closeDocument();
      dropArea.focus();
    },
    say, fail,
    look: page => `${page.source}|${page.rotate}|${lookIds.get(state.marks.get(page.id) ?? "") ?? numberLook(state.marks.get(page.id)!)}`,
    draw: drawThumb,
  });

  /** Short stand-ins for marks, so thumbnails can tell when they changed. */
  const lookIds = new Map<string, number>([["", 0]]);
  function numberLook(marks: string) {
    if (lookIds.size > 500) { lookIds.clear(); lookIds.set("", 0); }
    const id = nextLook++;
    lookIds.set(marks, id);
    return id;
  }
  let nextLook = 1;

  async function drawThumb(page: Page, canvas: HTMLCanvasElement, width: number) {
    const marks = state.marks.get(page.id);
    const view = await (await openSource(page.source)).getPage(page.index + 1);
    const rotation = (view.rotate + page.rotate) % 360;
    const base = view.getViewport({ scale: 1, rotation });
    const scale = width * Math.min(window.devicePixelRatio || 1, 2) / base.width;
    canvas.width = Math.max(1, Math.round(base.width * scale));
    canvas.height = Math.max(1, Math.round(base.height * scale));
    const ctx = canvas.getContext("2d")!;
    ctx.imageSmoothingQuality = "high";
    if (page.id === loadedId && !shownPreview) ctx.drawImage(bgCanvas, 0, 0, canvas.width, canvas.height);
    else {
      await view.render({ canvas, canvasContext: ctx, viewport: view.getViewport({ scale, rotation }) }).promise;
      if (view !== currentView) view.cleanup();
    }
    if (!marks) return;
    ctx.setTransform(scale / SCENE, 0, 0, scale / SCENE, 0, 0);
    paintMarks(ctx, await loadMarks(fabricModule, marks, view, page.rotate));
  }

  function changePages(pages: Page[], message: string) {
    commitMarks();
    remember();
    const at = state.pages.findIndex(p => p.id === currentId);
    const turned = pageById(currentId)?.rotate;
    state = { ...state, pages };
    const still = pageById(currentId);
    if (!still) currentId = pages[Math.min(at, pages.length - 1)].id;
    say(message);
    panel.refresh();
    fontPanel.pagesChanged();
    if (!still || still.rotate !== turned) void renderPage();
    else updatePageInfo();
  }

  let stampedAt = 0;
  function setStamp(stamp: Stamp | null) {
    commitMarks();
    // A drag of a slider or a typed word is one undo step.
    if (!stamp || !state.stamp || Date.now() - stampedAt > 1500) remember();
    stampedAt = stamp ? Date.now() : 0;
    state = { ...state, stamp };
    panel.refresh();
    updateStamp();
  }

  /** The watermark on the page being shown. */
  function updateStamp() {
    const page = pageById(currentId), at = state.pages.findIndex(p => p.id === currentId);
    let on = false;
    try { on = stampedPages(state.stamp, state.pages.length).has(at); } catch { /* the panel shows what's wrong */ }
    if (page) showStamp(stampEl, on ? state.stamp : null, pageSize(sources[page.source], page), SCENE * zoom);
  }

  /* ── Properties panel ── */
  function updatePropsPanel() {
    if (!fabricCanvas) return;
    const obj = fabricCanvas.getActiveObject();
    const isTextObj = isText(obj);
    const isHighlightTool = activePdeTool === "highlight";

    // Show/hide property sections
    textProps.style.display = (activePdeTool === "text" || isTextObj) ? "" : "none";
    drawProps.style.display = activePdeTool === "draw" ? "" : "none";
    redactProps.style.display = activePdeTool === "redact" ? "" : "none";
    highlightProps.style.display = isHighlightTool ? "" : "none";
    hlPenSizeGroup.style.display = (isHighlightTool && hlMode === "pen") ? "" : "none";

    // Hide standard color & opacity when highlight tools are active (they have their own)
    (colorInput.closest(".pde-prop-group") as HTMLElement).style.display = isHighlightTool ? "none" : "";
    // A see-through redaction would leave what it covers readable
    opacityGroup.style.display = isHighlightTool || activePdeTool === "redact" || obj?._pdeRedact ? "none" : "";

    // Populate text properties from selected object
    if (isTextObj) {
      current = fontOf(obj);
      showCurrentFont();
      fontInput.value = String(Math.round(obj.fontSize || 16));
      lineSpacingInput.value = String(Math.round((obj.lineHeight ?? 1.16) * 100) / 100);
      letterSpacingInput.value = String(Math.round((obj.charSpacing ?? 0) / 10));
      underlineBtn.classList.toggle("active", !!obj.underline);
      strikeBtn.classList.toggle("active", !!obj.linethrough);
      bulletBtn.classList.toggle("active", bulletedObjects.has(obj));
      alignBtns.forEach(b => b.classList.toggle("active", b.dataset.pdeAlign === (obj.textAlign || "left")));
      if (obj.fill && typeof obj.fill === "string") {
        colorInput.value = obj.fill;
        colorHex.textContent = obj.fill;
      }
    }

    // Opacity
    if (obj && !isHighlightTool) {
      const op = Math.round((obj.opacity ?? 1) * 100);
      opacityInput.value = String(op);
      opacityLabel.textContent = `${op}%`;
    } else if (!isHighlightTool) {
      opacityInput.value = "100";
      opacityLabel.textContent = "100%";
    }
  }

  /* ── Fabric.js initialization ── */
  async function initFabric() {
    fabricModule = await import("fabric");
    const FabricCanvas = fabricModule.Canvas || (fabricModule as any).default?.Canvas;

    await fabricCanvas?.dispose();

    fabricCanvas = new FabricCanvas(fabricCanvasEl, {
      isDrawingMode: false,
      selection: true,
    });

    const defaults = getDefaults();
    brushInput.value = String(defaults.brush);
    brushLabel.textContent = `${defaults.brush}px`;
    fontInput.value = String(defaults.font);

    // Explicitly create a PencilBrush for drawing/signing
    const PencilBrush = fabricModule.PencilBrush || (fabricModule as any).default?.PencilBrush;
    if (PencilBrush) {
      fabricCanvas.freeDrawingBrush = new PencilBrush(fabricCanvas);
      fabricCanvas.freeDrawingBrush.width = defaults.brush;
      fabricCanvas.freeDrawingBrush.color = colorInput.value;
    }

    // Track modifications for undo
    for (const change of ["object:added", "object:modified", "object:removed"]) fabricCanvas.on(change, commitMarks);

    // Selection state for delete button + properties panel
    fabricCanvas.on("selection:created", () => { deleteBtn.disabled = false; updatePropsPanel(); });
    fabricCanvas.on("selection:updated", () => { deleteBtn.disabled = false; updatePropsPanel(); });
    fabricCanvas.on("selection:cleared", () => {
      deleteBtn.disabled = true;
      lineSpacingInput.value = "1.16";
      letterSpacingInput.value = "0";
      updatePropsPanel();
    });

    // Letters the font lacks, or hasn't loaded yet
    fabricCanvas.on("text:changed", ({ target: obj }: any) => {
      if (!obj) return;
      const own: PdfFontUse | undefined = obj._pdeFont;
      if (own && (obj.fontFamily === own.css) !== PdfFaces.has(faces.byCss.get(own.css), obj.text)) {
        setTextFont(obj, { ...own, own });
        current = fontOf(obj);
        showCurrentFont();
      } else if (!own || obj.fontFamily !== own.css) void showText(obj);
    });

    // Auto-bullet on text changes
    fabricCanvas.on("text:changed", (opt: any) => {
      const obj = opt.target;
      if (!obj) return;
      if (!bulletedObjects.has(obj) || bulletGuard) return;
      bulletGuard = true;
      const lines = (obj.text as string).split("\n");
      let changed = false;
      for (let i = 0; i < lines.length; i++) {
        if (!lines[i].startsWith("• ") && lines[i] !== "•") {
          lines[i] = "• " + lines[i];
          changed = true;
        }
      }
      if (changed) {
        obj.set("text", lines.join("\n"));
        fabricCanvas.renderAll();
      }
      bulletGuard = false;
    });

    // Click to add or edit text
    fabricCanvas.on("mouse:down", (opt: any) => {
      if (activePdeTool === "text" && !opt.target) {
        const fabricMod = fabricModule as any;
        const IText = fabricMod.IText || fabricMod.default?.IText;
        const defaults = getDefaults();
        const pointer = fabricCanvas.getScenePoint(opt.e);

        // Check if clicking on existing PDF text
        const hit = findTextItemAtPoint(pointer.x, pointer.y);
        if (hit && !hasEdit(hit)) {
          const [cover, text] = createTextEdit(hit);
          holdHistory = true;
          fabricCanvas.add(cover, text);
          holdHistory = false;
          commitMarks();
          void showText(text);
          fabricCanvas.setActiveObject(text);
          text.enterEditing();
          text.selectAll();
          return;
        }

        // No existing text hit — create new text
        const initialText = bulletModeActive ? "• " : "Type here";
        const text = new IText(initialText, {
          left: pointer.x,
          top: pointer.y,
          fontSize: parseInt(fontInput.value) || defaults.font,
          fill: colorInput.value,
          lineHeight: Number(lineSpacingInput.value) || 1.16,
          charSpacing: (Number(letterSpacingInput.value) || 0) * 10,
          editable: true,
        });
        setTextFont(text, current);

        if (bulletModeActive) bulletedObjects.add(text);

        fabricCanvas.add(text);
        fabricCanvas.setActiveObject(text);
        text.enterEditing();
        if (!bulletModeActive) text.selectAll();
      } else if (activePdeTool === "highlight" && hlMode === "box" && !opt.target) {
        const fabricMod = fabricModule as any;
        const Rect = fabricMod.Rect || fabricMod.default?.Rect;
        const pointer = fabricCanvas.getScenePoint(opt.e);
        // Use highlight-specific color & strength
        const hex = hlColorInput.value;
        const r = parseInt(hex.slice(1, 3), 16);
        const g = parseInt(hex.slice(3, 5), 16);
        const b = parseInt(hex.slice(5, 7), 16);
        const hlAlpha = parseInt(hlStrengthInput.value) / 100;
        const rect = new Rect({
          left: pointer.x,
          top: pointer.y,
          width: 200,
          height: 30,
          fill: `rgba(${r}, ${g}, ${b}, ${hlAlpha})`,
          stroke: `rgba(${r}, ${g}, ${b}, ${Math.min(hlAlpha + 0.15, 1)})`,
          strokeWidth: 1,
        });
        fabricCanvas.add(rect);
        fabricCanvas.setActiveObject(rect);
      } else if (activePdeTool === "redact" && !opt.target) {
        // Start drag to draw redaction rect
        const pointer = fabricCanvas.getScenePoint(opt.e);
        redactDragStart = { x: pointer.x, y: pointer.y };
        const fabricMod = fabricModule as any;
        const Rect = fabricMod.Rect || fabricMod.default?.Rect;
        redactDragRect = new Rect({
          left: pointer.x,
          top: pointer.y,
          width: 0,
          height: 0,
          fill: redactColorInput.value,
          stroke: "transparent",
          strokeWidth: 0,
          selectable: false,
          evented: false,
          opacity: 1,
        });
        // An undo step once it has its final size
        redactDragRect._pdeRedact = true;
        fabricCanvas.add(redactDragRect);
      }
    });

    // Redact tool: drag to resize
    fabricCanvas.on("mouse:move", (opt: any) => {
      if (activePdeTool !== "redact" || !redactDragStart || !redactDragRect) return;
      const pointer = fabricCanvas.getScenePoint(opt.e);
      const left = Math.min(redactDragStart.x, pointer.x);
      const top = Math.min(redactDragStart.y, pointer.y);
      const width = Math.abs(pointer.x - redactDragStart.x);
      const height = Math.abs(pointer.y - redactDragStart.y);
      redactDragRect.set({ left, top, width, height });
      fabricCanvas.renderAll();
    });

    // Redact tool: finish drag
    fabricCanvas.on("mouse:up", () => {
      if (activePdeTool !== "redact" || !redactDragStart || !redactDragRect) return;
      const w = redactDragRect.width;
      const h = redactDragRect.height;
      if (w < 3 && h < 3) {
        fabricCanvas.remove(redactDragRect);
      } else {
        redactDragRect.set({ selectable: true, evented: true });
        fabricCanvas.setActiveObject(redactDragRect);
      }
      redactDragStart = null;
      redactDragRect = null;
      fabricCanvas.renderAll();
      commitMarks();
    });


    imgInput.onchange = async () => {
      if (!imgInput.files?.[0] || !fabricCanvas) return;
      const file = imgInput.files[0];
      imgInput.value = "";
      // The saved marks refer to this URL, so it stays valid until the document is closed.
      const url = URL.createObjectURL(file);
      imageUrls.push(url);
      const fabricMod = fabricModule as any;
      const FabricImage = fabricMod.FabricImage || fabricMod.Image || fabricMod.default?.FabricImage || fabricMod.default?.Image;
      if (FabricImage?.fromURL) {
        const img = await FabricImage.fromURL(url).catch(() => null);
        if (!img) { fail(`"${file.name}" couldn't be read as a picture.`); return; }
        // Scale to fit if too large
        const maxDim = Math.min(fabricCanvas.width!, fabricCanvas.height!) / 2 / zoom;
        if (img.width! > maxDim || img.height! > maxDim) {
          const scale = maxDim / Math.max(img.width!, img.height!);
          img.scale(scale);
        }
        img.set({ left: 50, top: 50 });
        fabricCanvas.add(img);
        fabricCanvas.setActiveObject(img);
      }
    };
    applyTool();
  }

  /* ── Existing text ── */
  /** A piece of the page's own text, placed in the scene. */
  interface PageText {
    item: any;
    /** Start of the baseline, and unit vectors along it and up from it */
    x: number; y: number;
    along: [number, number]; up: [number, number];
    angle: number;
    width: number;
    /** Font size in points */
    size: number;
    font: () => TextFont;
  }

  function* pageTexts(textContent: any): Generator<PageText> {
    const vt = textContent?._vpTransform;
    if (!vt) return;
    for (const item of textContent.items) {
      if (!item.str?.trim() || !item.transform) continue;
      const t = item.transform;
      const ax = vt[0] * t[0] + vt[2] * t[1], ay = vt[1] * t[0] + vt[3] * t[1];
      const length = Math.hypot(ax, ay), size = Math.hypot(t[2], t[3]) || Math.hypot(t[0], t[1]);
      if (!length || !size) continue;
      const along: [number, number] = [ax / length, ay / length];
      const [x, y] = apply(vt, t[4], t[5]);
      yield {
        item, x: x * SCENE, y: y * SCENE, along, up: [along[1], -along[0]],
        angle: Math.atan2(along[1], along[0]) * 180 / Math.PI,
        width: (item.width ?? 0) * SCENE, size, font: () => itemFont(item, textContent),
      };
    }
  }

  function itemFont(item: any, textContent: any): TextFont {
    // OCR-detected item — use visually matched font + OCR style flags
    if (item._ocrBold !== undefined) return { family: item._ocrFontFamily || "Arial", weight: item._ocrBold ? 700 : 400, italic: !!item._ocrItalic };
    const face: PdfFace | undefined = textContent._faces?.get(item.fontName);
    if (!face) return { family: "Arial", weight: 400, italic: false };
    const font = useFace(face);
    return PdfFaces.has(face, item.str) ? font : { ...font, own: undefined };
  }

  /** The page's pixels that text and background colors are read from. */
  let offscreen: { image: ImageData; zoom: number } | null = null;
  function pagePixels() {
    if (offscreen) return offscreen;
    _bgImageData ??= bgCanvas.getContext("2d")!.getImageData(0, 0, bgCanvas.width, bgCanvas.height);
    return { image: _bgImageData, zoom: pixels };
  }

  /** The darkest pixel in a grid over the start of the text, most likely the text itself. */
  function sampleTextColor({ x, y, along, up, size }: PageText): string {
    const { image, zoom: scale } = pagePixels();
    const glyphH = size * SCENE;
    let darkest = 200; // anything lighter is probably background
    let color = "#000000";
    for (let dy = 0.1; dy <= 0.6; dy += 0.12) {
      for (let dx = 0.2; dx <= 0.8; dx += 0.15) {
        const sx = Math.round((x + (along[0] * dx + up[0] * dy) * glyphH) * scale);
        const sy = Math.round((y + (along[1] * dx + up[1] * dy) * glyphH) * scale);
        if (sx < 0 || sy < 0 || sx >= image.width || sy >= image.height) continue;
        const [r, g, b] = image.data.subarray((sy * image.width + sx) * 4);
        const brightness = r * 0.299 + g * 0.587 + b * 0.114;
        if (brightness < darkest) { darkest = brightness; color = toHex(r, g, b); }
      }
    }
    return color;
  }

  const toHex = (...rgb: number[]) => "#" + rgb.map(c => Math.round(c).toString(16).padStart(2, "0")).join("");

  /** Average color just outside a box in the scene. */
  function sampleBgColor(x: number, y: number, w: number, h: number): string {
    const { image, zoom: scale } = pagePixels();
    const total = [0, 0, 0];
    let count = 0;
    for (const sx of [x - 3, x + w / 2, x + w + 3]) for (const sy of [y - 3, y + h / 2, y + h + 3]) {
      if (sx === x + w / 2 && sy === y + h / 2) continue; // the text itself
      const px = Math.round(sx * scale), py = Math.round(sy * scale);
      if (px < 0 || py < 0 || px >= image.width || py >= image.height) continue;
      const at = (py * image.width + px) * 4;
      for (let c = 0; c < 3; c++) total[c] += image.data[at + c];
      count++;
    }
    return count ? toHex(...total.map(c => c / count)) : "#ffffff";
  }

  function detectNearestFont(x: number, y: number) {
    let best: PageText | null = null, distance = 500;
    for (const text of pageTexts(pageTextContent.get(currentId))) {
      const d = Math.hypot(text.x - x, text.y - y);
      if (d < distance) { distance = d; best = text; }
    }
    if (!best) return null;
    return { font: best.font(), fontSize: Math.max(8, best.size * SCENE), color: sampleTextColor(best) };
  }

  function findTextItemAtPoint(px: number, py: number): PageText | null {
    for (const text of pageTexts(pageTextContent.get(currentId))) {
      const dx = px - text.x, dy = py - text.y, glyphH = text.size * SCENE;
      const across = dx * text.along[0] + dy * text.along[1], above = dx * text.up[0] + dy * text.up[1];
      if (across >= -2 && across <= text.width + 2 && above >= -glyphH * 0.3 - 2 && above <= glyphH + 2) return text;
    }
    return null;
  }

  const editFor = ({ item }: PageText, objects: any[]) => objects.find(o => o._pdeEdit
    && Math.abs(o._pdeEdit.x - item.transform[4]) < 1 && Math.abs(o._pdeEdit.y - item.transform[5]) < 1);
  const hasEdit = (text: PageText) => !!editFor(text, fabricCanvas.getObjects());

  /** A cover in the background color, and an editable copy of the text to go on top. */
  function createTextEdit(text: PageText): [any, any] {
    const { item, x, y, along, up, angle, size } = text, font = text.font(), { own } = font;
    const { IText, Rect } = fabricModule.IText ? fabricModule : fabricModule.default;
    const glyphH = size * SCENE;
    const ocr = item._ocrLineTop !== undefined;
    let left = x - along[0] + up[0] * glyphH, top = y - along[1] + up[1] * glyphH;
    const width = Math.max(text.width, 20) + 2;
    let height = glyphH * 1.3;
    if (ocr) {
      // Use the line's ink to fully hide the original; it was measured in canvas pixels
      const scale = pageTextContent.get(currentId)._zoom;
      top = item._ocrLineTop / scale - 1;
      height = (item._ocrLineBot - item._ocrLineTop) / scale + 1;
    }
    const far = [left + along[0] * width - up[0] * height, top + along[1] * width - up[1] * height];
    const background = item._ocrBgColor
      || sampleBgColor(Math.min(left, far[0]), Math.min(top, far[1]), Math.abs(far[0] - left), Math.abs(far[1] - top));
    const color = sampleTextColor(text);

    const id = `textedit-${Date.now().toString(36)}-${++textEditCounter}`;
    const cover = new Rect({
      left, top, width, height, angle, fill: background, strokeWidth: 0, selectable: false, evented: false,
      originX: "left", originY: "top",
    });
    if (!ocr) {
      left = x + up[0] * glyphH * BASELINE;
      top = y + up[1] * glyphH * BASELINE;
    }
    const look = own ? { family: own.css, weight: 400, bold: false, italic: false }
      : { family: font.family, weight: font.weight, bold: font.weight >= 600, italic: font.italic };
    const copy = new IText(item.str, {
      left, top, angle, fontSize: glyphH, fill: color, fontFamily: look.family,
      fontWeight: cssWeight(look.weight), fontStyle: look.italic ? "italic" : "normal", editable: true,
      originX: "left", originY: "top",
    });
    // Justified lines keep their length: a little space between the letters evens it out
    const pairs = item.str.length - 1, spacing = own && pairs > 5 ? Math.round((text.width - copy.width) / pairs / glyphH * 1000) : 0;
    if (Math.abs(spacing) <= 30 && spacing) { copy.set("charSpacing", spacing); Object.assign(look, { spacing }); }
    const t = item.transform, length = Math.hypot(t[0], t[1]);
    const edit: TextEdit = {
      str: item.str, x: t[4], y: t[5], direction: [t[0] / length, t[1] / length], width: item.width ?? 0, ocr,
      look: { ...look, size, color, at: apply(invert(scene), left, top) },
    };
    Object.assign(cover, { _pdeTextEditId: id, _pdeCoverRect: true, _pdeEdit: edit });
    copy._pdeTextEditId = id;
    if (own) copy._pdeFont = own;
    return [cover, copy];
  }

  function keepMarks(id: number, json: string) {
    const marks = new Map(state.marks);
    if (json) marks.set(id, json); else marks.delete(id);
    state = { ...state, marks };
  }

  /* ── Replacing the document's fonts ── */
  /** Shows the page on the canvas with the fonts being tried out. */
  let fontPreview: ((page: Page) => Promise<any | null>) | null = null;
  /** Whether the canvas shows such a preview now. */
  let shownPreview = false;
  /** Pages stay as they are while their fonts are being replaced. */
  let replacingFonts = false;

  const fontPanel = initFontPanel({
    panel: document.getElementById("pde-fonts-panel")!,
    opener: document.getElementById("pde-fonts-open")!,
    sources: () => sources,
    pages: () => state.pages,
    currentId: () => currentId,
    openSource,
    preview: draw => {
      fontPreview = draw;
      if (state.pages.length && (draw || shownPreview)) void renderPage();
    },
    replace: replaceSources,
    busy: on => {
      if (on && (saving || opening)) return false;
      if (on) commitMarks();
      saving = replacingFonts = on;
      for (const part of editorSection.querySelectorAll<HTMLElement>(".pde-toolbar, .pde-sidebar-left, .pde-main, .pde-mark")) part.inert = on;
      if (!on) trimDocs();
      return true;
    },
  });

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
      const text = await readText(view, page, false);
      marks.set(page.id, restyleEdits(json, (edit, shown) => textUnder(edit, shown, text, needed)));
    }
    await Promise.all(needed.map(({ family, weight, italic }) => {
      const font = findFont(family);
      return font && showFont(font, weight, italic).catch(() => { /* said when the text is selected */ });
    }));
    remember();
    state = { ...state, pages, marks };
    dropUnusedSources();
    say(message);
    panel.refresh();
    fontPreview = null;
    await renderPage();
  }

  /** The text that is now where an edit was made. */
  function textUnder(edit: TextEdit, shown: string, text: any, needed: TextFont[]) {
    let best: any = null, distance = edit.look.size * 0.6;
    for (const item of text?.items ?? []) {
      const d = item.str?.trim() ? Math.hypot(item.transform[4] - edit.x, item.transform[5] - edit.y) : Infinity;
      if (d < distance) { distance = d; best = item; }
    }
    if (!best) return null;
    const [a, b, c, d, x, y] = best.transform, { own, ...font } = itemFont(best, text), css = own && PdfFaces.has(faces.byCss.get(own.css), shown) ? own.css : "";
    if (!css) needed.push(font);
    return {
      ...font, x, y, width: best.str === edit.str ? best.width : edit.width, size: Math.hypot(c, d) || Math.hypot(a, b),
      css,
    };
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

  /* ── Width-calibrated font detection via pixel comparison ── */
  const FONT_CANDIDATES = [
    // Sans-serif
    "Arial", "Helvetica", "Verdana", "Tahoma", "Trebuchet MS", "Segoe UI",
    "Calibri", "Lucida Sans Unicode",
    // Serif
    "Times New Roman", "Georgia", "Palatino Linotype", "Garamond",
    "Book Antiqua", "Cambria",
    // Monospace
    "Courier New", "Consolas", "Lucida Console",
  ];

  /** Binary-search the fontSize where measureText(text).width ≈ targetW */
  function calibrateFontSize(
    ctx: CanvasRenderingContext2D, text: string, targetW: number,
    font: string, bold: boolean, italic: boolean,
  ): number {
    const weight = bold ? "bold" : "normal";
    const style = italic ? "italic" : "normal";
    let lo = 4, hi = targetW; // fontSize can't exceed targetW for any reasonable text
    for (let i = 0; i < 16; i++) {
      const mid = (lo + hi) / 2;
      ctx.font = `${style} ${weight} ${mid}px "${font}"`;
      if (ctx.measureText(text).width < targetW) lo = mid; else hi = mid;
    }
    return (lo + hi) / 2;
  }

  /**
   * Detect font + correct fontSize for an OCR line by:
   * 1. For each candidate font, calibrate fontSize so rendered width matches source width
   * 2. Render at calibrated size, compare pixel luminance against source
   * 3. Return the best-matching font and its calibrated pixel size
   */
  // Reusable canvases for font detection — avoids creating DOM elements per line
  let _fontDetectTmpCanvas: HTMLCanvasElement | null = null;
  let _fontDetectTmpCtx: CanvasRenderingContext2D | null = null;
  let _fontDetectCalCanvas: HTMLCanvasElement | null = null;
  let _fontDetectCalCtx: CanvasRenderingContext2D | null = null;

  function detectFontForLine(
    srcCanvas: HTMLCanvasElement, text: string,
    bbox: { x0: number; y0: number; x1: number; y1: number },
    bold: boolean, italic: boolean, candidates: string[],
  ): { font: string; fontSizePx: number } {
    const bw = Math.round(bbox.x1 - bbox.x0);
    const bh = Math.round(bbox.y1 - bbox.y0);
    const fallback = { font: "Arial", fontSizePx: bh * 0.92 };
    if (bw < 10 || bh < 8 || text.length < 2) return fallback;

    // Crop source luminance — use cached _bgImageData when srcCanvas is bgCanvas
    const srcLum = new Float32Array(bw * bh);
    const bx = Math.round(bbox.x0);
    const by = Math.round(bbox.y0);
    if (srcCanvas === bgCanvas && _bgImageData) {
      const fullData = _bgImageData.data;
      const fullW = _bgImageData.width;
      for (let row = 0; row < bh; row++) {
        for (let col = 0; col < bw; col++) {
          const srcIdx = ((by + row) * fullW + (bx + col)) * 4;
          srcLum[row * bw + col] = fullData[srcIdx] * 0.299 + fullData[srcIdx + 1] * 0.587 + fullData[srcIdx + 2] * 0.114;
        }
      }
    } else {
      const srcCtx = srcCanvas.getContext("2d")!;
      const srcData = srcCtx.getImageData(bx, by, bw, bh).data;
      for (let i = 0; i < bw * bh; i++) {
        srcLum[i] = srcData[i * 4] * 0.299 + srcData[i * 4 + 1] * 0.587 + srcData[i * 4 + 2] * 0.114;
      }
    }
    let srcMin = 255, srcMax = 0;
    for (let i = 0; i < srcLum.length; i++) {
      if (srcLum[i] < srcMin) srcMin = srcLum[i];
      if (srcLum[i] > srcMax) srcMax = srcLum[i];
    }
    const srcRange = srcMax - srcMin || 1;

    // Reuse persistent canvases, resizing only when needed
    if (!_fontDetectTmpCanvas || !_fontDetectTmpCtx) {
      _fontDetectTmpCanvas = document.createElement("canvas");
      _fontDetectTmpCtx = _fontDetectTmpCanvas.getContext("2d")!;
    }
    if (_fontDetectTmpCanvas.width !== bw || _fontDetectTmpCanvas.height !== bh) {
      _fontDetectTmpCanvas.width = bw;
      _fontDetectTmpCanvas.height = bh;
    }
    if (!_fontDetectCalCanvas || !_fontDetectCalCtx) {
      _fontDetectCalCanvas = document.createElement("canvas");
      _fontDetectCalCtx = _fontDetectCalCanvas.getContext("2d")!;
    }
    const tmpCtx = _fontDetectTmpCtx;
    const calCtx = _fontDetectCalCtx;

    let bestFont = "Arial";
    let bestSize = bh * 0.92;
    let bestScore = Infinity;
    const weight = bold ? "bold" : "normal";
    const style = italic ? "italic" : "normal";

    for (const font of candidates) {
      // Step 1: calibrate fontSize so rendered width matches source width
      const fontSize = calibrateFontSize(calCtx, text, bw, font, bold, italic);

      // Step 2: render at calibrated size, compare pixels
      tmpCtx.clearRect(0, 0, bw, bh);
      tmpCtx.fillStyle = "#ffffff";
      tmpCtx.fillRect(0, 0, bw, bh);
      tmpCtx.font = `${style} ${weight} ${fontSize}px "${font}"`;
      tmpCtx.fillStyle = "#000000";
      tmpCtx.textBaseline = "top";
      tmpCtx.fillText(text, 0, 0);

      const tmpData = tmpCtx.getImageData(0, 0, bw, bh).data;
      let diff = 0;
      for (let i = 0; i < bw * bh; i++) {
        const tLum = tmpData[i * 4] * 0.299 + tmpData[i * 4 + 1] * 0.587 + tmpData[i * 4 + 2] * 0.114;
        const s = (srcLum[i] - srcMin) / srcRange;
        const t = tLum / 255;
        diff += (s - t) * (s - t);
      }
      if (diff < bestScore) {
        bestScore = diff;
        bestFont = font;
        bestSize = fontSize;
      }
    }
    return { font: bestFont, fontSizePx: bestSize };
  }

  /** Sample background color for an OCR line by reading pixels around it and from page margins */
  function sampleOcrBgColor(srcCanvas: HTMLCanvasElement, bbox: { x0: number; y0: number; x1: number; y1: number }): string {
    const samples: [number, number, number][] = [];
    const w = bbox.x1 - bbox.x0;
    const midY = Math.round((bbox.y0 + bbox.y1) / 2);

    // Use cached image data when srcCanvas is bgCanvas, otherwise fall back to getImageData
    let cachedData: Uint8ClampedArray | null = null;
    let imgW = srcCanvas.width;
    let imgH = srcCanvas.height;
    if (srcCanvas === bgCanvas && _bgImageData) {
      cachedData = _bgImageData.data;
      imgW = _bgImageData.width;
      imgH = _bgImageData.height;
    } else if (srcCanvas === bgCanvas) {
      const ctx = srcCanvas.getContext("2d")!;
      _bgImageData = ctx.getImageData(0, 0, srcCanvas.width, srcCanvas.height);
      cachedData = _bgImageData.data;
      imgW = _bgImageData.width;
      imgH = _bgImageData.height;
    }

    const readPixel = cachedData
      ? (px: number, py: number) => {
          const idx = (py * imgW + px) * 4;
          return [cachedData![idx], cachedData![idx + 1], cachedData![idx + 2]] as [number, number, number];
        }
      : (px: number, py: number) => {
          const ctx = srcCanvas.getContext("2d")!;
          const pd = ctx.getImageData(px, py, 1, 1).data;
          return [pd[0], pd[1], pd[2]] as [number, number, number];
        };

    // Sample from 15px above and below the line (far enough to avoid anti-aliased text)
    for (const sy of [bbox.y0 - 15, bbox.y1 + 15]) {
      if (sy < 0 || sy >= imgH) continue;
      for (let i = 0; i < 10; i++) {
        const sx = Math.round(bbox.x0 + (w * i) / 9);
        if (sx < 0 || sx >= imgW) continue;
        const [r, g, b] = readPixel(sx, Math.round(sy));
        const brightness = r * 0.299 + g * 0.587 + b * 0.114;
        if (brightness > 200) samples.push([r, g, b]);
      }
    }
    // Sample from left/right page margins at the same Y level as the text
    for (const sx of [5, 15, srcCanvas.width - 15, srcCanvas.width - 5]) {
      if (sx < 0 || sx >= imgW) continue;
      const [r, g, b] = readPixel(sx, midY);
      const brightness = r * 0.299 + g * 0.587 + b * 0.114;
      if (brightness > 200) samples.push([r, g, b]);
    }

    if (samples.length > 0) {
      // Use the brightest samples (top half) to avoid any residual text influence
      samples.sort((a, b) => (b[0] + b[1] + b[2]) - (a[0] + a[1] + a[2]));
      const top = samples.slice(0, Math.max(1, Math.ceil(samples.length / 2)));
      let tR = 0, tG = 0, tB = 0;
      for (const [r, g, b] of top) { tR += r; tG += g; tB += b; }
      const r = Math.round(tR / top.length);
      const g = Math.round(tG / top.length);
      const b = Math.round(tB / top.length);
      return "#" + [r, g, b].map(c => c.toString(16).padStart(2, "0")).join("");
    }
    return "#ffffff";
  }

  /** Scan an OCR line's bbox to find the actual ink boundaries (dark pixel extents) */
  function findInkBounds(
    srcCanvas: HTMLCanvasElement,
    bbox: { x0: number; y0: number; x1: number; y1: number },
  ): { top: number; bottom: number; left: number; right: number } {
    const x = Math.max(0, Math.round(bbox.x0));
    const y = Math.max(0, Math.round(bbox.y0));
    const w = Math.min(Math.round(bbox.x1 - bbox.x0), srcCanvas.width - x);
    const h = Math.min(Math.round(bbox.y1 - bbox.y0), srcCanvas.height - y);
    if (w < 1 || h < 1) return { top: bbox.y0, bottom: bbox.y1, left: bbox.x0, right: bbox.x1 };

    let firstRow = h, lastRow = -1, firstCol = w, lastCol = -1;

    // Use cached image data when srcCanvas is bgCanvas to avoid per-line getImageData
    if (srcCanvas === bgCanvas && _bgImageData) {
      const fullData = _bgImageData.data;
      const fullW = _bgImageData.width;
      for (let row = 0; row < h; row++) {
        for (let col = 0; col < w; col++) {
          const srcIdx = ((y + row) * fullW + (x + col)) * 4;
          const brightness = fullData[srcIdx] * 0.299 + fullData[srcIdx + 1] * 0.587 + fullData[srcIdx + 2] * 0.114;
          if (brightness < 128) {
            if (row < firstRow) firstRow = row;
            if (row > lastRow) lastRow = row;
            if (col < firstCol) firstCol = col;
            if (col > lastCol) lastCol = col;
          }
        }
      }
    } else {
      const ctx = srcCanvas.getContext("2d")!;
      const data = ctx.getImageData(x, y, w, h).data;
      for (let row = 0; row < h; row++) {
        for (let col = 0; col < w; col++) {
          const i = (row * w + col) * 4;
          const brightness = data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114;
          if (brightness < 128) {
            if (row < firstRow) firstRow = row;
            if (row > lastRow) lastRow = row;
            if (col < firstCol) firstCol = col;
            if (col > lastCol) lastCol = col;
          }
        }
      }
    }

    if (lastRow < 0) return { top: bbox.y0, bottom: bbox.y1, left: bbox.x0, right: bbox.x1 };
    return {
      top: y + firstRow,
      bottom: y + lastRow + 1,
      left: x + firstCol,
      right: x + lastCol + 1,
    };
  }

  /* ── OCR fallback for image-only pages ── */
  async function runOcrForPage(pageNum: number, canvas: HTMLCanvasElement, currentZoom: number, pageCount: number) {
    try {
      showOcrOverlay(true);
      updateOcrProgress(0, "Loading OCR engine");
      const { chooseEngine, recognizeText } = await import("./ocr/index.ts");
      let lang = "eng";
      try { lang = localStorage.getItem("convert-ocr-lang") ?? lang; } catch {}
      const { lines } = await recognizeText(canvas, lang, await chooseEngine(lang, pageCount), (pct, msg) => updateOcrProgress(Math.round(pct / 2), msg));
      if (lines.length === 0) { showOcrOverlay(false); return; }

      const scale = currentZoom * 1.5; // must match renderPage scale
      const items: any[] = [];
      // Pre-cache full page image data to avoid per-line getImageData calls
      if (!_bgImageData && canvas === bgCanvas) {
        const ctx = canvas.getContext("2d")!;
        _bgImageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      }
      updateOcrProgress(50, "Detecting fonts");
      for (let li = 0; li < lines.length; li++) {
        const line = lines[li];
        const lineText = line.text?.trim();
        if (!lineText) continue;
        const { x0, y0, x1, y1 } = line.bbox;
        const lineH = y1 - y0;
        const lineW = x1 - x0;
        if (lineH < 4 || lineW < 4) continue;

        // Detect bold/italic from majority vote across words
        const lineWords: any[] = line.words || [];
        const boldCount = lineWords.filter((w: any) => w.is_bold).length;
        const italicCount = lineWords.filter((w: any) => w.is_italic).length;
        const lineBold = boldCount > lineWords.length / 2;
        const lineItalic = italicCount > lineWords.length / 2;

        // Find actual ink boundaries for precise cover rect and font matching
        const inkBounds = findInkBounds(canvas, line.bbox);
        const inkBbox = { x0: inkBounds.left, y0: inkBounds.top, x1: inkBounds.right, y1: inkBounds.bottom };
        const inkH = inkBounds.bottom - inkBounds.top;
        const inkW = inkBounds.right - inkBounds.left;

        // Width-calibrated font detection using tight ink bounds
        const { font: lineFont, fontSizePx } = lineText.length >= 2 && inkW >= 10 && inkH >= 8
          ? detectFontForLine(canvas, lineText, inkBbox, lineBold, lineItalic, FONT_CANDIDATES)
          : { font: "Arial", fontSizePx: inkH * 0.92 };
        const lineFontPt = fontSizePx / scale;

        // Pre-compute background color from above/below the line (avoids sampling text)
        const bgColor = sampleOcrBgColor(canvas, line.bbox);

        // Baseline: ink bottom minus ~20% of ink height (descender allowance)
        const baselinePx = inkBounds.bottom - inkH * 0.2;
        items.push({
          str: lineText,
          transform: [lineFontPt, 0, 0, lineFontPt, inkBounds.left / scale, baselinePx / scale],
          width: inkW / scale,
          fontName: "",
          _ocrBold: lineBold,
          _ocrItalic: lineItalic,
          _ocrFontFamily: lineFont,
          _ocrLineTop: inkBounds.top,
          _ocrLineBot: inkBounds.bottom,
          _ocrBgColor: bgColor,
        });
        if (li % 5 === 0) updateOcrProgress(50 + Math.round((li / lines.length) * 45), "Detecting fonts");
      }

      // Identity viewport transform — pdfX * scale = canvasX directly
      const syntheticTc = { items, styles: {}, _vpTransform: [1, 0, 0, 1, 0, 0] };
      pageTextContent.set(pageNum, syntheticTc);
      updateOcrProgress(100, "Done");
    } catch (err) {
      console.warn("[PDF Editor] OCR fallback failed:", err);
    } finally {
      showOcrOverlay(false);
    }
  }

  /* ── Showing a page ── */
  /** Counts page changes, so an outdated one can stop early. */
  let turn = 0;
  let renderTask: any = null;
  let renderQueue: Promise<void> = Promise.resolve();

  /** Draw the current page. Calls run one at a time, and only the last one counts. */
  function renderPage(): Promise<void> {
    commitMarks();
    loadedId = 0;
    const mine = ++turn;
    renderTask?.cancel();
    return renderQueue = renderQueue.then(async () => {
      if (mine === turn) await drawPage(mine);
    }).catch(err => {
      if (mine !== turn) return;
      console.error("[PDF Editor] Page failed:", err);
      fail(`This page couldn't be shown: ${err?.message || "unknown error"}`);
    });
  }

  function showPage(id: number) {
    if (!pageById(id)) return;
    commitMarks();
    currentId = id;
    void renderPage();
    panel.showCurrent();
  }

  function step(by: number) {
    const next = state.pages[state.pages.findIndex(p => p.id === currentId) + by];
    if (next) showPage(next.id);
  }

  async function drawPage(mine: number) {
    const page = pageById(currentId);
    if (!page || !fabricCanvas) return;
    updatePageInfo();
    const view = await (await openSource(page.source)).getPage(page.index + 1);
    if (mine !== turn) return;
    if (currentView && currentView !== view) currentView.cleanup();
    currentView = view;
    scene = sceneMatrix(view, page.rotate);
    const base = view.getViewport({ scale: SCENE, rotation: (view.rotate + page.rotate) % 360 }); // 1.5 base for quality
    if (fitWidth) {
      const { paddingLeft, paddingRight } = getComputedStyle(canvasWrap);
      zoom = Math.min(1, Math.max(50, canvasWrap.clientWidth - parseFloat(paddingLeft) - parseFloat(paddingRight)) / base.width);
    }
    pixels = phone.matches ? Math.max(1, zoom, Math.min(2, zoom * devicePixelRatio)) : zoom;
    const vp = base.clone({ scale: pixels * SCENE });
    updatePageInfo();

    // Size canvases
    const w = Math.round(base.width * zoom);
    const h = Math.round(base.height * zoom);
    _bgImageData = null;
    fabricCanvas.clear();
    bgCanvas.width = Math.round(vp.width);
    bgCanvas.height = Math.round(vp.height);
    bgCanvas.style.width = `${w}px`;
    bgCanvas.style.height = `${h}px`;
    fabricCanvas.setDimensions({ width: w, height: h });
    // Marks keep the same coordinates at every zoom level
    fabricCanvas.setZoom(zoom);
    updateStamp();

    // Render PDF page to background canvas
    const ctx = bgCanvas.getContext("2d")!;
    const preview = fontPreview && await fontPreview(page);
    if (mine !== turn) return;
    shownPreview = !!preview;
    renderTask = (preview || view).render({ canvas: bgCanvas, canvasContext: ctx, viewport: vp });
    await renderTask.promise;
    renderTask = null;
    if (mine !== turn) return;

    await showMarks(mine);
    if (mine !== turn) return;
    const known = pageTextContent.get(page.id);
    if (known && (known._rotate !== page.rotate || known._source !== page.source)) pageTextContent.delete(page.id);
    await readText(view, page);
    if (mine !== turn) return;
    if (activePdeTool === "text") await recognizeText(page);
  }

  /** Put the current page's marks on the canvas. */
  async function showMarks(mine: number) {
    const page = pageById(currentId)!, json = state.marks.get(page.id);
    const objects = await loadMarks(fabricModule, json, currentView, page.rotate);
    if (mine !== turn) return;
    fabricCanvas.clear();
    if (objects.length) fabricCanvas.add(...objects);
    fabricCanvas.renderAll();
    loadedId = page.id;
    savedMarks = serializeFabricState();
  }

  function updatePageInfo() {
    const at = state.pages.findIndex(p => p.id === currentId), total = state.pages.length;
    pageInfo.textContent = `Page ${at + 1} / ${total}`;
    prevBtn.disabled = at <= 0;
    nextBtn.disabled = at >= total - 1;
    zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
    updateStamp();
  }

  /** The page's own text, if it has any. */
  async function readText(view: any, page: Page, keep = true) {
    let text = keep && pageTextContent.get(page.id);
    if (text) return text;
    try {
      text = await view.getTextContent();
    } catch { return undefined; /* non-critical */ }
    if (!text.items?.some((it: any) => it.str?.trim())) return undefined;
    text._faces = await faces.of(view, text);
    text._vpTransform = view.getViewport({ scale: 1, rotation: (view.rotate + page.rotate) % 360 }).transform;
    text._rotate = page.rotate;
    text._source = page.source;
    if (keep) pageTextContent.set(page.id, text);
    return text;
  }

  /** Pages (and rotations) that OCR has already looked at. */
  const recognized = new Set<string>();

  /** Read the text of a scanned page, so it can be edited. */
  async function recognizeText(page: Page) {
    const key = `${page.id}|${page.rotate}`;
    if (pageTextContent.has(page.id) || recognized.has(key) || sources[page.source].blank) return;
    recognized.add(key);
    await runOcrForPage(page.id, bgCanvas, pixels, sources[page.source].pages.length);
    const text = pageTextContent.get(page.id);
    if (text) Object.assign(text, { _zoom: pixels, _rotate: page.rotate, _source: page.source });
  }

  /** The text tool needs to know where the page's text is. */
  function findText() {
    renderQueue = renderQueue.then(async () => {
      const page = pageById(currentId);
      if (page && loadedId === page.id) await recognizeText(page);
    }).catch(err => console.warn("[PDF Editor] Text recognition failed:", err));
    return renderQueue;
  }

  /* ── Undo/Redo ── */
  function serializeFabricState(): string {
    const objects = fabricCanvas.getObjects();
    return marksToJson(objects, objects.length ? fabricCanvas.toObject().objects : [], pageById(loadedId)?.rotate ?? 0);
  }

  /** Remember the state as it is, before something changes. */
  function remember() {
    undoStack.push({ ...state, at: currentId });
    if (undoStack.length > 50) undoStack.shift();
    redoStack = [];
    updateUndoRedoButtons();
  }

  /** Save the canvas to the state. A difference becomes an undo step. */
  function commitMarks() {
    if (!loadedId || holdHistory || redactDragRect) return;
    const json = serializeFabricState();
    if (json === savedMarks) return;
    remember();
    keepMarks(loadedId, json);
    savedMarks = json;
    panel.refresh();
  }

  function updateUndoRedoButtons() {
    undoBtn.disabled = undoStack.length <= 0;
    redoBtn.disabled = redoStack.length <= 0;
  }

  /** Go one step back or forward, and to the page where it happened. */
  async function restore(from: typeof undoStack, to: typeof undoStack) {
    const next = from.pop();
    if (!next || replacingFonts) { if (next) from.push(next); return; }
    const { at, ...restored } = next;
    to.push({ ...state, at });
    const before = pageById(currentId);
    loadedId = 0;
    state = restored;
    stampedAt = 0;
    if (pageById(at)) currentId = at;
    else if (!pageById(currentId)) currentId = state.pages[0].id;
    updateUndoRedoButtons();
    panel.refresh();
    panel.showCurrent();
    const page = pageById(currentId)!;
    fontPanel.pagesChanged();
    if (before?.id === page.id && before.source === page.source && before.rotate === page.rotate && !renderTask) {
      const mine = ++turn;
      renderQueue = renderQueue.then(() => mine === turn ? showMarks(mine) : undefined).catch(err => console.error("[PDF Editor] Undo failed:", err));
      updatePageInfo();
      await renderQueue;
    } else await renderPage();
  }

  undoBtn.addEventListener("click", () => { commitMarks(); void restore(undoStack, redoStack); });
  redoBtn.addEventListener("click", () => { commitMarks(); void restore(redoStack, undoStack); });

  // Color, font, size and similar changes to the selected object
  const commitSoon = () => setTimeout(commitMarks);
  document.querySelector(".pde-sidebar-right")!.addEventListener("change", commitSoon);
  document.querySelector(".pde-sidebar-right")!.addEventListener("click", commitSoon);

  /* ── Delete selected ── */
  deleteBtn.addEventListener("click", () => {
    const active = fabricCanvas?.getActiveObjects();
    if (active?.length) {
      active.forEach((obj: any) => fabricCanvas.remove(obj));
      fabricCanvas.discardActiveObject();
      fabricCanvas.renderAll();
    }
  });

  // Keyboard delete
  window.addEventListener("keydown", (e) => {
    if (!fabricCanvas || opening || replacingFonts || pdfEditorPage.classList.contains("hidden")) return;
    // Typing in a field; Fabric's own hidden one is not in the editor's markup
    if ((e.target as HTMLElement).closest?.("#pdf-editor-page input:not([type=range]):not([type=color]):not([type=checkbox])")) return;
    if (e.key === "Delete" || e.key === "Backspace") {
      // Don't delete while editing text
      const active = fabricCanvas.getActiveObject();
      if (active?.isEditing) return;
      const objs = fabricCanvas.getActiveObjects();
      if (objs?.length) {
        e.preventDefault();
        objs.forEach((obj: any) => fabricCanvas.remove(obj));
        fabricCanvas.discardActiveObject();
        fabricCanvas.renderAll();
      }
    }
    // Ctrl+Z / Ctrl+Y
    if (e.ctrlKey && e.key === "z") { e.preventDefault(); undoBtn.click(); }
    if (e.ctrlKey && e.key === "y") { e.preventDefault(); redoBtn.click(); }
  });

  /* ── Highlight pen brush helper ── */
  function applyHighlightPenBrush() {
    if (!fabricCanvas) return;
    if (!fabricCanvas.freeDrawingBrush && fabricModule) {
      const PencilBrush = fabricModule.PencilBrush || (fabricModule as any).default?.PencilBrush;
      if (PencilBrush) fabricCanvas.freeDrawingBrush = new PencilBrush(fabricCanvas);
    }
    if (fabricCanvas.freeDrawingBrush) {
      const hex = hlColorInput.value;
      const rr = parseInt(hex.slice(1, 3), 16);
      const gg = parseInt(hex.slice(3, 5), 16);
      const bb = parseInt(hex.slice(5, 7), 16);
      const alpha = parseInt(hlStrengthInput.value) / 100;
      fabricCanvas.freeDrawingBrush.width = parseInt(hlPenSizeInput.value) || 16;
      fabricCanvas.freeDrawingBrush.color = `rgba(${rr}, ${gg}, ${bb}, ${alpha})`;
    }
  }

  /* ── Tool switching ── */
  /** Set the canvas up for the active tool. */
  function applyTool() {
    const tool = activePdeTool;
    if (!fabricCanvas) return;
    if (tool === "draw") {
      // Ensure brush exists before enabling drawing mode
      if (!fabricCanvas.freeDrawingBrush && fabricModule) {
        const PencilBrush = fabricModule.PencilBrush || (fabricModule as any).default?.PencilBrush;
        if (PencilBrush) fabricCanvas.freeDrawingBrush = new PencilBrush(fabricCanvas);
      }
      if (fabricCanvas.freeDrawingBrush) {
        fabricCanvas.freeDrawingBrush.width = parseInt(brushInput.value) || 3;
        fabricCanvas.freeDrawingBrush.color = colorInput.value;
      }
      fabricCanvas.isDrawingMode = true;
    } else if (tool === "highlight" && hlMode === "pen") {
      applyHighlightPenBrush();
      fabricCanvas.isDrawingMode = true;
    } else {
      fabricCanvas.isDrawingMode = false;
    }
    if (tool === "select") {
      fabricCanvas.selection = true;
    }
    if (tool === "redact") {
      fabricCanvas.defaultCursor = "crosshair";
      fabricCanvas.selection = false;
    } else {
      fabricCanvas.defaultCursor = "default";
    }
  }

  const toolBtns = document.querySelectorAll<HTMLButtonElement>(".pde-tool-btn[data-pde-tool]");
  for (const btn of toolBtns) {
    btn.addEventListener("click", () => {
      const tool = btn.dataset.pdeTool as PdeTool;
      activePdeTool = tool;
      toolBtns.forEach(b => b.classList.toggle("active", b === btn));

      // Update properties panel visibility
      updatePropsPanel();

      applyTool();

      if (tool === "image") {
        imgInput.click();
      }
      if (tool === "text") {
        void findText();
        void loadLibrary().catch(() => { /* said where a font is needed */ });
      }
    });
  }

  /* ── Highlight mode toggle (Pen / Box) ── */
  function setHlMode(mode: HlMode) {
    hlMode = mode;
    hlModePenBtn.classList.toggle("active", mode === "pen");
    hlModeBoxBtn.classList.toggle("active", mode === "box");
    updatePropsPanel();
    if (fabricCanvas && activePdeTool === "highlight") {
      if (mode === "pen") {
        applyHighlightPenBrush();
        fabricCanvas.isDrawingMode = true;
      } else {
        fabricCanvas.isDrawingMode = false;
      }
    }
  }
  hlModePenBtn.addEventListener("click", () => setHlMode("pen"));
  hlModeBoxBtn.addEventListener("click", () => setHlMode("box"));

  /* ── Tool options ── */
  colorInput.addEventListener("input", () => {
    colorHex.textContent = colorInput.value;
    if (fabricCanvas?.freeDrawingBrush && fabricCanvas.isDrawingMode) {
      fabricCanvas.freeDrawingBrush.color = colorInput.value;
    }
    const obj = fabricCanvas?.getActiveObject();
    if (!obj) return;
    if (obj.type === "i-text" || obj.type === "textbox" || obj.type === "text") {
      obj.set("fill", colorInput.value);
      fabricCanvas.renderAll();
    } else if (obj.type === "rect") {
      obj.set("fill", colorInput.value);
      fabricCanvas.renderAll();
    }
  });

  brushInput.addEventListener("input", () => {
    brushLabel.textContent = `${brushInput.value}px`;
    if (fabricCanvas?.freeDrawingBrush && fabricCanvas.isDrawingMode) {
      fabricCanvas.freeDrawingBrush.width = parseInt(brushInput.value) || 3;
    }
  });

  // Font size
  fontInput.addEventListener("input", () => {
    const obj = fabricCanvas?.getActiveObject();
    if (obj && (obj.type === "i-text" || obj.type === "textbox" || obj.type === "text")) {
      obj.set("fontSize", parseInt(fontInput.value) || 16);
      fabricCanvas.renderAll();
    }
  });

  boldBtn.addEventListener("click", () => chooseStyle(current.weight >= 600 ? 400 : 700, current.italic));
  italicBtn.addEventListener("click", () => chooseStyle(current.weight, !current.italic));
  weightSelect.addEventListener("change", () => chooseStyle(Number(weightSelect.value), current.italic));

  // Spacing
  for (const [input, set] of [
    [lineSpacingInput, (value: number) => ({ lineHeight: Math.min(4, Math.max(0.5, value || 1.16)) })],
    [letterSpacingInput, (value: number) => ({ charSpacing: Math.min(100, Math.max(-20, value || 0)) * 10 })],
  ] as const) input.addEventListener("input", () => {
    const obj = activeText();
    if (!obj) return;
    obj.set(set(Number(input.value)));
    obj.setCoords();
    fabricCanvas.requestRenderAll();
  });

  // Underline
  underlineBtn.addEventListener("click", () => {
    const obj = fabricCanvas?.getActiveObject();
    if (obj && (obj.type === "i-text" || obj.type === "textbox" || obj.type === "text")) {
      obj.set("underline", !obj.underline);
      underlineBtn.classList.toggle("active", !!obj.underline);
      fabricCanvas.renderAll();
    }
  });

  // Strikethrough
  strikeBtn.addEventListener("click", () => {
    const obj = fabricCanvas?.getActiveObject();
    if (obj && (obj.type === "i-text" || obj.type === "textbox" || obj.type === "text")) {
      obj.set("linethrough", !obj.linethrough);
      strikeBtn.classList.toggle("active", !!obj.linethrough);
      fabricCanvas.renderAll();
    }
  });

  // Bullet toggle
  bulletBtn.addEventListener("click", () => {
    const obj = fabricCanvas?.getActiveObject();
    if (obj && (obj.type === "i-text" || obj.type === "textbox" || obj.type === "text")) {
      // Toggle bullets on existing selected text
      if (bulletedObjects.has(obj)) {
        // Remove bullets
        bulletedObjects.delete(obj);
        const lines = (obj.text as string).split("\n");
        const cleaned = lines.map((l: string) => l.startsWith("• ") ? l.slice(2) : l === "•" ? "" : l);
        obj.set("text", cleaned.join("\n"));
        bulletBtn.classList.remove("active");
      } else {
        // Add bullets
        bulletedObjects.add(obj);
        const lines = (obj.text as string).split("\n");
        const bulleted = lines.map((l: string) => l.startsWith("• ") ? l : "• " + l);
        obj.set("text", bulleted.join("\n"));
        bulletBtn.classList.add("active");
      }
      fabricCanvas.renderAll();
    } else {
      // No text selected — toggle bullet mode for next new text
      bulletModeActive = !bulletModeActive;
      bulletBtn.classList.toggle("active", bulletModeActive);
    }
  });

  // Alignment
  for (const btn of alignBtns) {
    btn.addEventListener("click", () => {
      const obj = fabricCanvas?.getActiveObject();
      if (obj && (obj.type === "i-text" || obj.type === "textbox" || obj.type === "text")) {
        obj.set("textAlign", btn.dataset.pdeAlign!);
        alignBtns.forEach(b => b.classList.toggle("active", b === btn));
        fabricCanvas.renderAll();
      }
    });
  }

  // Match surrounding text
  matchTextBtn.addEventListener("click", () => {
    const obj = fabricCanvas?.getActiveObject();
    if (!obj || (obj.type !== "i-text" && obj.type !== "textbox" && obj.type !== "text")) return;

    // Use the object's position to find the nearest PDF text
    const detected = detectNearestFont(obj.left ?? 0, obj.top ?? 0);
    if (!detected) return;

    obj.set({ fontSize: detected.fontSize, fill: detected.color });
    fontInput.value = String(Math.round(detected.fontSize));
    colorInput.value = detected.color;
    colorHex.textContent = detected.color;
    chooseFont(detected.font);

    fabricCanvas.renderAll();
    commitMarks();
  });

  // Redact color
  redactColorInput.addEventListener("input", () => {
    redactColorHex.textContent = redactColorInput.value;
    const obj = fabricCanvas?.getActiveObject();
    if (obj && obj._pdeRedact) {
      obj.set("fill", redactColorInput.value);
      fabricCanvas.renderAll();
    }
  });

  // Highlight color
  hlColorInput.addEventListener("input", () => {
    hlColorHex.textContent = hlColorInput.value;
    // Update highlighter pen brush color if active
    if (activePdeTool === "highlight" && hlMode === "pen" && fabricCanvas?.freeDrawingBrush) {
      const hex = hlColorInput.value;
      const rr = parseInt(hex.slice(1, 3), 16);
      const gg = parseInt(hex.slice(3, 5), 16);
      const bb = parseInt(hex.slice(5, 7), 16);
      const alpha = parseInt(hlStrengthInput.value) / 100;
      fabricCanvas.freeDrawingBrush.color = `rgba(${rr}, ${gg}, ${bb}, ${alpha})`;
    }
    // Update selected highlight rect fill
    const obj = fabricCanvas?.getActiveObject();
    if (obj && obj.type === "rect" && !obj._pdeRedact && activePdeTool === "highlight") {
      const hex = hlColorInput.value;
      const rr = parseInt(hex.slice(1, 3), 16);
      const gg = parseInt(hex.slice(3, 5), 16);
      const bb = parseInt(hex.slice(5, 7), 16);
      const alpha = parseInt(hlStrengthInput.value) / 100;
      obj.set("fill", `rgba(${rr}, ${gg}, ${bb}, ${alpha})`);
      obj.set("stroke", `rgba(${rr}, ${gg}, ${bb}, ${Math.min(alpha + 0.15, 1)})`);
      fabricCanvas.renderAll();
    }
  });

  // Highlight strength
  hlStrengthInput.addEventListener("input", () => {
    hlStrengthLabel.textContent = `${hlStrengthInput.value}%`;
    // Update highlighter pen brush opacity if active
    if (activePdeTool === "highlight" && hlMode === "pen" && fabricCanvas?.freeDrawingBrush) {
      const hex = hlColorInput.value;
      const rr = parseInt(hex.slice(1, 3), 16);
      const gg = parseInt(hex.slice(3, 5), 16);
      const bb = parseInt(hex.slice(5, 7), 16);
      const alpha = parseInt(hlStrengthInput.value) / 100;
      fabricCanvas.freeDrawingBrush.color = `rgba(${rr}, ${gg}, ${bb}, ${alpha})`;
    }
    // Update selected highlight rect
    const obj = fabricCanvas?.getActiveObject();
    if (obj && obj.type === "rect" && !obj._pdeRedact && activePdeTool === "highlight") {
      const hex = hlColorInput.value;
      const rr = parseInt(hex.slice(1, 3), 16);
      const gg = parseInt(hex.slice(3, 5), 16);
      const bb = parseInt(hex.slice(5, 7), 16);
      const alpha = parseInt(hlStrengthInput.value) / 100;
      obj.set("fill", `rgba(${rr}, ${gg}, ${bb}, ${alpha})`);
      obj.set("stroke", `rgba(${rr}, ${gg}, ${bb}, ${Math.min(alpha + 0.15, 1)})`);
      fabricCanvas.renderAll();
    }
  });

  // Highlight pen size
  hlPenSizeInput.addEventListener("input", () => {
    hlPenSizeLabel.textContent = `${hlPenSizeInput.value}px`;
    if (activePdeTool === "highlight" && hlMode === "pen" && fabricCanvas?.freeDrawingBrush) {
      fabricCanvas.freeDrawingBrush.width = parseInt(hlPenSizeInput.value) || 16;
    }
  });

  // Opacity
  opacityInput.addEventListener("input", () => {
    opacityLabel.textContent = `${opacityInput.value}%`;
    const obj = fabricCanvas?.getActiveObject();
    if (obj && !obj._pdeRedact) {
      obj.set("opacity", parseInt(opacityInput.value) / 100);
      fabricCanvas.renderAll();
    }
  });

  /* ── Page navigation ── */
  prevBtn.addEventListener("click", () => {
    step(-1);
  });
  nextBtn.addEventListener("click", () => {
    step(1);
  });

  /* ── Zoom ── */
  zoomInBtn.addEventListener("click", () => {
    fitWidth = false;
    zoom = Math.min(3, (Math.floor(zoom * 4) + 1) / 4);
    void renderPage();
  });
  zoomOutBtn.addEventListener("click", () => {
    fitWidth = false;
    zoom = Math.max(Math.min(zoom, 0.25), (Math.ceil(zoom * 4) - 1) / 4);
    void renderPage();
  });

  /* ── Fullscreen ── */
  fullscreenBtn.addEventListener("click", () => {
    if (document.fullscreenElement) {
      document.exitFullscreen();
    } else {
      pdfEditorPage.requestFullscreen();
    }
  });
  document.addEventListener("fullscreenchange", () => {
    if (!state.pages.length) return;
    const isFs = document.fullscreenElement === pdfEditorPage;
    fsEnterIcon.classList.toggle("hidden", isFs);
    fsExitIcon.classList.toggle("hidden", !isFs);
    fullscreenBtn.title = isFs ? "Exit Fullscreen" : "Fullscreen";
    // Re-render after layout change so canvas resizes correctly
    setTimeout(() => renderPage(), 50);
  });

  /* ── Saving ── */
  const baseName = () => sources[state.pages[0]?.source ?? 0].name.replace(/\.[^.]+$/, "");

  function download(blob: Blob, name: string) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
  }

  async function save(which: Page[], fileName: string) {
    if (!which.length || saving || opening) return;
    commitMarks();
    fail("");
    let privacy = false;
    try { privacy = localStorage.getItem("convert-privacy") === "true"; } catch { /* storage blocked */ }
    const [{ source }] = which, original = sources[source];
    const untouched = which.length === original.pages.length && which.every((p, i) => p.source === source && p.index === i && !p.rotate && !state.marks.has(p.id));
    if (untouched && !state.stamp && !original.fonts && !privacy) {
      // Nothing changed — just download the original
      download(new Blob([original.bytes as BlobPart], { type: "application/pdf" }), fileName);
      return;
    }
    const problem = which.map(p => sources[p.source].problem).find(Boolean);
    if (problem) { fail(problem); return; }

    saving = true;
    downloadBtn.classList.add("disabled");
    const label = downloadBtn.querySelector("span");
    if (label) label.textContent = "Exporting...";
    try {
      let watermark;
      if (state.stamp) {
        let marked: Set<number>;
        try { marked = stampedPages(state.stamp, state.pages.length); } catch (err: any) { throw new PdfFileError(`Watermark pages: ${err.message}`); }
        const order = new Map(state.pages.map((p, i) => [p.id, i]));
        watermark = { ...state.stamp, marked: new Set([...which.keys()].filter(i => marked.has(order.get(which[i].id)!))) };
      }
      const { savePdf } = await import("./pdf-editor-save.ts");
      const bytes = await savePdf({
        sources, pages: which.map(p => ({ ...p, marks: state.marks.get(p.id) })), watermark, privacy,
        fabric: fabricModule, pdfFonts: new Map([...faces.byCss].map(([css, face]) => [css, face.name])), openSource, onProgress: say,
        confirmSigned: () => confirm("This PDF has a digital signature. Changing the file makes the signature invalid, so it will be removed. Save anyway?"),
      });
      if (!bytes) { say("Not saved: the signed file is unchanged."); return; }
      download(new Blob([bytes as BlobPart], { type: "application/pdf" }), fileName);
      say(`Saved ${fileName}: ${plural(which.length)}, ${bytes.length < 1e6 ? `${Math.max(1, Math.round(bytes.length / 1000))} KB` : `${(bytes.length / 1e6).toFixed(1)} MB`}.`);
    } catch (err: any) {
      console.error("[PDF Editor] Export error:", err);
      say("");
      fail(err instanceof PdfFileError ? err.message : `The PDF couldn't be saved: ${err?.message || "unknown error"}`);
    } finally {
      saving = false;
      trimDocs();
      downloadBtn.classList.remove("disabled");
      if (label) label.textContent = "Download";
    }
  }
  downloadBtn.addEventListener("click", () => void save(state.pages, `${baseName()}-edited.pdf`));

  /* ── Export Images ── */
  exportImagesBtn.addEventListener("click", async () => {
    if (!state.pages.length || saving) return;
    saving = true; // keeps the source files open
    exportImagesBtn.classList.add("disabled");
    const label = exportImagesBtn.querySelector("span");
    if (label) label.textContent = "Exporting...";

    try {
      const { OPS } = await loadPdfjs();
      const A = OPS as any;
      // All image-painting operators (some missing from TS types)
      const namedOps = new Set([OPS.paintImageXObject, A.paintJpegImageXObject, A.paintImageMaskXObject].filter(Boolean));
      const inlineOps = new Set([A.paintInlineImageXObject, A.paintInlineImageXObjectGroup].filter(Boolean));
      const JSZip = (await import("jszip")).default;
      const zip = new JSZip();
      let imgCount = 0;
      const seen = new Set<string>(); // deduplicate by image object name within a file

      async function imgToBlob(imgObj: any): Promise<Blob | null> {
        const c = document.createElement("canvas");
        const ctx = c.getContext("2d")!;
        if (imgObj instanceof ImageBitmap) {
          c.width = imgObj.width; c.height = imgObj.height;
          ctx.drawImage(imgObj, 0, 0);
        } else if (imgObj instanceof HTMLImageElement) {
          c.width = imgObj.naturalWidth || imgObj.width;
          c.height = imgObj.naturalHeight || imgObj.height;
          ctx.drawImage(imgObj, 0, 0);
        } else if (imgObj.bitmap instanceof ImageBitmap) {
          c.width = imgObj.bitmap.width; c.height = imgObj.bitmap.height;
          ctx.drawImage(imgObj.bitmap, 0, 0);
        } else if (imgObj.data && imgObj.width && imgObj.height) {
          c.width = imgObj.width; c.height = imgObj.height;
          ctx.putImageData(new ImageData(new Uint8ClampedArray(imgObj.data), imgObj.width, imgObj.height), 0, 0);
        } else {
          return null;
        }
        if (c.width < 2 || c.height < 2) return null; // skip tiny masks/spacers
        return new Promise<Blob | null>(r => c.toBlob(r, "image/png"));
      }

      for (const [at, { source, index }] of state.pages.entries()) {
        const p = at + 1;
        const page = await (await openSource(source)).getPage(index + 1);
        const ops = await page.getOperatorList();

        for (let i = 0; i < ops.fnArray.length; i++) {
          const fn = ops.fnArray[i];

          try {
            if (namedOps.has(fn)) {
              // Named image object — look up from page.objs or page.commonObjs
              const imgName = ops.argsArray[i][0];
              if (seen.has(`${source} ${imgName}`)) continue;
              seen.add(`${source} ${imgName}`);

              const imgObj: any = await new Promise((resolve, reject) => {
                const timeout = setTimeout(() => reject(new Error("timeout")), 5000);
                // Try page.objs first, fall back to page.commonObjs
                try {
                  page.objs.get(imgName, (obj: any) => { clearTimeout(timeout); resolve(obj); });
                } catch {
                  page.commonObjs.get(imgName, (obj: any) => { clearTimeout(timeout); resolve(obj); });
                }
              });
              if (!imgObj) continue;

              const blob = await imgToBlob(imgObj);
              if (blob) { imgCount++; zip.file(`page${p}-img${imgCount}.png`, blob); }

            } else if (inlineOps.has(fn)) {
              // Inline image — data is directly in argsArray
              const imgObj: any = ops.argsArray[i][0];
              if (!imgObj) continue;

              const blob = await imgToBlob(imgObj);
              if (blob) { imgCount++; zip.file(`page${p}-img${imgCount}.png`, blob); }
            }
          } catch (_) {
            // Skip images that can't be extracted
          }
        }
        if (page !== currentView) page.cleanup();
      }

      if (imgCount === 0) {
        alert("No images found in this PDF.");
        return;
      }

      const blob = await zip.generateAsync({ type: "blob" });
      download(blob, `${baseName()}-images.zip`);
    } catch (err: any) {
      console.error("[PDF Editor] Export images error:", err);
      alert(`Export images failed: ${err?.message || "Unknown error"}`);
    } finally {
      saving = false;
      trimDocs();
      exportImagesBtn.classList.remove("disabled");
      if (label) label.textContent = "Export Images";
    }
  });
}
