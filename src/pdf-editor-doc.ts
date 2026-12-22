/**
 * The column of pages in the PDF editor. Every page near the visible part has a background
 * drawn by pdf.js and a Fabric canvas for what was added to it; pages further away are only
 * empty boxes of the right size, so long documents stay light.
 *
 * The editor owns the document; this module shows it and reports what happens through DocHost.
 */
import type { PDFDocumentProxy } from "pdfjs-dist";
import { loadMarks, marksToJson, SCENE, sceneMatrix, type Matrix } from "./pdf-editor-marks.ts";
import { pageSize, showStamp, type Page, type Source, type Stamp } from "./pdf-editor-pages.ts";

/** CSS pixels per point at 100% */
export const FULL_SIZE = 96 / 72;
/** Pages this far outside the visible part are kept ready, in CSS pixels */
const NEAR = 600;
/** Most pixels of one canvas */
const MOST = 16e6;

export interface DocHost {
  root: HTMLElement;
  fabric: any;
  pages: () => Page[];
  sources: () => Source[];
  marks: (id: number) => string | undefined;
  openSource: (source: number) => Promise<PDFDocumentProxy>;
  /** A page to draw in place of the original while fonts are tried out, or null. `previewKey` says which. */
  preview: (page: Page) => Promise<any | null>;
  previewKey: (page: Page) => string;
  stamp: () => Stamp | null;
  stamped: () => Set<number>;
  /** A page got its canvas: connect the tools. */
  setUp: (sheet: Sheet) => void;
  /** A page has its background and marks. */
  ready: (sheet: Sheet) => void;
  /** The page's marks have changed. */
  commit: (sheet: Sheet, json: string) => void;
  /** Its comments and other things on top */
  overlay: (sheet: Sheet) => void;
  /** Another page is in the middle now. */
  scrolled: (id: number) => void;
  zoomed: () => void;
  fail: (message: string) => void;
}

export class Sheet {
  readonly el = document.createElement("div");
  readonly stamps = document.createElement("div");
  readonly stamp = document.createElement("span");
  /** What pdf.js drew, and what it shows (see lookOf) */
  back: HTMLCanvasElement | null = null;
  look = "";
  failed = "";
  /** Its pixels per scene unit */
  pixels = 1;
  image: ImageData | null = null;
  /** The pdf.js page, once it was needed */
  view: any = null;
  scene: Matrix = [1, 0, 0, 1, 0, 0];
  fabric: any = null;
  /** The marks on the canvas: as in the state, and as the canvas gives them */
  json: string | undefined;
  saved = "";
  rotate = -1;
  source = -1;
  near = false;
  /** Size in points as displayed */
  width = 1;
  height = 1;

  constructor(readonly id: number) {
    this.el.className = "pw";
    this.el.dataset.id = String(id);
    this.el.setAttribute("role", "group");
    this.stamps.className = "stamps";
    this.stamp.className = "stamp";
    this.stamp.hidden = true;
    this.stamps.append(this.stamp);
    this.el.append(this.stamps);
  }

  get objects(): any[] { return this.fabric?.getObjects() ?? []; }

  serialise(): string {
    const { objects } = this;
    return marksToJson(objects, objects.length ? this.fabric.toObject().objects : [], this.rotate);
  }

  /** The background's pixels, for reading colours */
  readPixels(): { image: ImageData; scale: number } | null {
    if (!this.back?.width) return null;
    this.image ??= this.back.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, this.back.width, this.back.height);
    return { image: this.image, scale: this.pixels };
  }
}

const free = (canvas: HTMLCanvasElement | null) => { if (canvas) { canvas.width = canvas.height = 0; canvas.remove(); } };

export function initDoc(host: DocHost) {
  const { root } = host;
  const sheets = new Map<number, Sheet>();
  /** 0 fits the page to the column */
  let wanted = 0, zoom = 1;
  const phone = matchMedia("(max-width: 700px)");

  const byId = (id: number) => host.pages().find(p => p.id === id);
  /** CSS pixels per scene unit */
  const unit = () => zoom * FULL_SIZE / SCENE;

  // ── Sizes ──
  function fitting(): number {
    const room = root.clientWidth - (phone.matches ? 24 : 12);
    const widest = Math.max(...host.pages().slice(0, 60).map(p => pageSize(host.sources()[p.source], p).width), 1);
    const typical = pageSize(host.sources()[host.pages()[0].source], host.pages()[0]).width;
    // Pages on their side fit too, but one very wide page doesn't make all others tiny
    return Math.min(phone.matches ? 1.5 : 0.85, room / (Math.min(widest, typical * 1.45) * FULL_SIZE));
  }

  function size(sheet: Sheet) {
    const page = byId(sheet.id)!, points = pageSize(host.sources()[page.source], page);
    let { width, height } = points;
    if (sheet.view && sheet.source === page.source) {
      const real = sheet.view.getViewport({ scale: 1, rotation: (sheet.view.rotate + page.rotate) % 360 });
      ({ width, height } = real);
    }
    sheet.width = width;
    sheet.height = height;
    const w = Math.max(1, Math.round(width * zoom * FULL_SIZE)), h = Math.max(1, Math.round(height * zoom * FULL_SIZE));
    sheet.el.style.width = `${w}px`;
    sheet.el.style.height = `${h}px`;
    if (sheet.fabric && (sheet.fabric.width !== w || sheet.fabric.height !== h || sheet.fabric.getZoom() !== unit())) {
      sheet.fabric.enableRetinaScaling = w * h * devicePixelRatio ** 2 <= MOST;
      sheet.fabric.setDimensions({ width: w, height: h });
      sheet.fabric.setZoom(unit());
    }
    showStamp(sheet.stamp, stampedIds.has(sheet.id) ? host.stamp() : null, { width, height }, zoom * FULL_SIZE);
    host.overlay(sheet);
  }
  let stampedIds = new Set<number>();

  /** Run a change of sizes so that the text in view stays where it is. */
  function steady(change: () => void) {
    const box = root.getBoundingClientRect(), line = box.top + root.clientHeight * 0.4;
    let at: Sheet | undefined, part = 0;
    for (const sheet of sheets.values()) {
      const r = sheet.el.getBoundingClientRect();
      if (r.top > line) continue;
      if (!at || r.top > at.el.getBoundingClientRect().top) { at = sheet; part = (line - r.top) / r.height; }
    }
    const across = root.scrollWidth > root.clientWidth ? (root.scrollLeft + root.clientWidth / 2) / root.scrollWidth : 0.5;
    change();
    if (at && part <= 1.1 && root.scrollTop > 0) {
      const r = at.el.getBoundingClientRect();
      hold();
      root.scrollTop += r.top + r.height * part - line;
    }
    root.scrollLeft = across * root.scrollWidth - root.clientWidth / 2;
  }

  function applyZoom() {
    if (!host.pages().length || !root.clientWidth) return;
    const next = Math.max(0.1, wanted || fitting());
    if (Math.abs(next - zoom) > 0.0005) steady(() => { zoom = next; for (const sheet of sheets.values()) size(sheet); });
    host.zoomed();
    clearTimeout(redraw);
    redraw = window.setTimeout(() => void work(), 120);
  }
  let redraw = 0;

  let lastWidth = 0;
  new ResizeObserver(() => {
    if (Math.abs(root.clientWidth - lastWidth) < 2) return;
    lastWidth = root.clientWidth;
    if (!wanted) applyZoom();
  }).observe(root);

  // ── Near and far pages ──
  const observer = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      const sheet = sheets.get(Number((target as HTMLElement).dataset.id));
      if (!sheet) continue;
      sheet.near = isIntersecting;
      if (!isIntersecting) rest(sheet);
    }
    void work();
  }, { root, rootMargin: `${NEAR}px 0px` });

  /** Free a page that is far away. One that is being worked on stays. */
  function rest(sheet: Sheet, always = false) {
    if (!always && sheet.fabric?.getActiveObject()) return;
    commit(sheet);
    if (running?.sheet === sheet) running.task.cancel();
    free(sheet.back);
    sheet.back = null;
    sheet.look = sheet.failed = "";
    sheet.image = null;
    dropFabric(sheet);
    const { view } = sheet;
    sheet.view = null;
    if (view && ![...sheets.values()].some(s => s.view === view)) try { view.cleanup(); } catch { /* still used by a thumbnail */ }
  }

  function dropFabric(sheet: Sheet) {
    const { fabric } = sheet;
    if (!fabric) return;
    sheet.fabric = null;
    sheet.json = undefined;
    sheet.saved = "";
    sheet.rotate = -1;
    const { lowerCanvasEl: lower, upperCanvasEl: upper } = fabric;
    void Promise.resolve(fabric.dispose()).catch(() => {}).then(() => { free(lower); free(upper); });
    lower.remove();
  }

  // ── Drawing ──
  function pixelsFor(sheet: Sheet) {
    const full = unit() * Math.min(window.devicePixelRatio || 1, 2);
    return Math.min(full, Math.sqrt(MOST / (sheet.width * sheet.height)) / SCENE);
  }
  const lookOf = (sheet: Sheet, page: Page) => `${page.source}|${page.index}|${page.rotate}|${pixelsFor(sheet).toFixed(3)}|${host.previewKey(page)}`;

  let working = false;
  let running: { sheet: Sheet; look: string; task: any } | null = null;

  /** Bring all near pages up to date, one after the other. */
  async function work(): Promise<void> {
    if (running) {
      const page = byId(running.sheet.id);
      if (!page || lookOf(running.sheet, page) !== running.look) running.task.cancel();
    }
    if (working) return idle;
    working = true;
    idle = (async () => {
      try {
        for (let sheet = next(); sheet; sheet = next()) await update(sheet);
      } finally { working = false; }
    })();
    return idle;
  }
  let idle: Promise<void> = Promise.resolve();

  const marksDiffer = (sheet: Sheet, page: Page) => !sheet.fabric || sheet.json !== host.marks(sheet.id) || sheet.rotate !== page.rotate;

  function next(): Sheet | undefined {
    const middle = root.getBoundingClientRect().top + root.clientHeight * 0.4;
    const distance = (s: Sheet) => { const r = s.el.getBoundingClientRect(); return r.top > middle ? r.top - middle : r.bottom < middle ? middle - r.bottom : 0; };
    let best: Sheet | undefined, least = Infinity;
    for (const sheet of sheets.values()) {
      const page = byId(sheet.id);
      if (!sheet.near || !page) continue;
      const look = lookOf(sheet, page);
      if (sheet.failed === look) continue;
      // Marks come first where there is a page to put them on: undo should be seen at once
      const quick = sheet.back && sheet.source === page.source && marksDiffer(sheet, page);
      if (!quick && sheet.look === look && !marksDiffer(sheet, page)) continue;
      const d = distance(sheet) - (quick ? 1e6 : 0);
      if (d < least) { least = d; best = sheet; }
    }
    return best;
  }

  async function update(sheet: Sheet) {
    const page = byId(sheet.id)!, look = lookOf(sheet, page);
    try {
      if (!sheet.view || sheet.source !== page.source) {
        const view = await (await host.openSource(page.source)).getPage(page.index + 1);
        if (!sheet.near || byId(sheet.id)?.source !== page.source) return;
        sheet.view = view;
        sheet.source = page.source;
        size(sheet);
      }
      const now = byId(sheet.id);
      if (!now) return;
      if (sheet.look && sheet.rotate === now.rotate && marksDiffer(sheet, now)) { await putMarks(sheet, now); if (sheet.fabric) host.ready(sheet); return; }
      if (sheet.look !== look && !await draw(sheet, page, look)) return;
      const after = byId(sheet.id);
      if (after && sheet.near && marksDiffer(sheet, after)) await putMarks(sheet, after);
      if (sheet.near && sheet.fabric && byId(sheet.id)) host.ready(sheet);
    } catch (err: any) {
      if (err?.name === "RenderingCancelledException" || !sheets.has(sheet.id) || !sheet.near) return;
      console.error("[PDF Editor] Page failed:", err);
      sheet.failed = look;
      host.fail(`Page ${host.pages().findIndex(p => p.id === sheet.id) + 1} couldn’t be shown: ${err?.message || "unknown error"}`);
    }
  }

  async function draw(sheet: Sheet, page: Page, look: string): Promise<boolean> {
    const { view } = sheet;
    const preview = host.previewKey(page) ? await host.preview(page) : null;
    if (!sheet.near || !sheets.has(sheet.id)) return false;
    const pixels = pixelsFor(sheet);
    const viewport = view.getViewport({ scale: pixels * SCENE, rotation: (view.rotate + page.rotate) % 360 });
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(viewport.width));
    canvas.height = Math.max(1, Math.round(viewport.height));
    const task = (preview ?? view).render({ canvas, canvasContext: canvas.getContext("2d")!, viewport });
    running = { sheet, look, task };
    try { await task.promise; } catch (err) { free(canvas); throw err; } finally { running = null; }
    if (!sheet.near || !sheets.has(sheet.id)) { free(canvas); return false; }
    free(sheet.back);
    sheet.el.prepend(canvas);
    Object.assign(sheet, { back: canvas, look, pixels, image: null, failed: "" });
    sheet.scene = sceneMatrix(view, page.rotate);
    return true;
  }

  /** Put the marks of the state on the page's canvas. */
  async function putMarks(sheet: Sheet, page: Page) {
    if (!sheet.fabric) {
      const el = document.createElement("canvas");
      sheet.stamps.before(el);
      sheet.fabric = new host.fabric.Canvas(el, { width: 1, height: 1 });
      sheet.fabric.wrapperEl.dataset.id = String(sheet.id);
      host.setUp(sheet);
      size(sheet);
    }
    const { fabric } = sheet, json = host.marks(sheet.id);
    sheet.scene = sceneMatrix(sheet.view, page.rotate);
    const objects = await loadMarks(host.fabric, json, sheet.view, page.rotate);
    if (sheet.fabric !== fabric) return;
    loading = true;
    try {
      fabric.discardActiveObject();
      fabric.remove(...fabric.getObjects());
      if (objects.length) fabric.add(...objects);
    } finally { loading = false; }
    fabric.renderAll();
    sheet.json = json;
    sheet.rotate = page.rotate;
    sheet.saved = sheet.serialise();
  }
  let loading = false;

  /** Hand changes on the canvas to the document. */
  function commit(sheet: Sheet) {
    if (loading || !sheet.fabric || sheet.rotate < 0 || holding) return;
    // Changed from outside in the meantime: the canvas is behind
    if (sheet.json !== host.marks(sheet.id)) return;
    const json = sheet.serialise();
    if (json === sheet.saved) return;
    sheet.saved = json;
    sheet.json = json || undefined;
    host.commit(sheet, json);
  }
  let holding = false;

  // ── Following the document ──
  function sync() {
    const pages = host.pages(), live = new Set(pages.map(p => p.id));
    stampedIds = new Set([...host.stamped()].map(i => pages[i]?.id));
    for (const [id, sheet] of sheets) if (!live.has(id)) {
      observer.unobserve(sheet.el);
      sheets.delete(id);
      sheet.fabric?.discardActiveObject();
      sheet.near = false;
      if (running?.sheet === sheet) running.task.cancel();
      free(sheet.back);
      sheet.back = null;
      dropFabric(sheet);
      sheet.el.remove();
    }
    if (!pages.length) return;
    const fresh = !sheets.size;
    if (fresh) zoom = Math.max(0.1, wanted || fitting());
    pages.forEach((page, i) => {
      let sheet = sheets.get(page.id);
      if (!sheet) sheets.set(page.id, sheet = new Sheet(page.id));
      sheet.el.setAttribute("aria-label", `Page ${i + 1}`);
      size(sheet);
      if (root.children[i] !== sheet.el) root.insertBefore(sheet.el, root.children[i] ?? null);
      observer.observe(sheet.el);
    });
    if (fresh) host.zoomed();
    void work();
  }

  // ── Scrolling ──
  let held = 0;
  /** The next scroll is ours and doesn't choose a page. */
  function hold() { clearTimeout(held); held = window.setTimeout(() => { held = 0; }, 160); }

  function show(id: number, scene?: { x: number; y: number }) {
    const sheet = sheets.get(id);
    if (!sheet) return;
    hold();
    const from = root.getBoundingClientRect(), box = sheet.el.getBoundingClientRect();
    if (!scene) { root.scrollTop += box.top - from.top - (phone.matches ? 6 : 38); return; }
    const y = box.top - from.top + scene.y * unit(), x = box.left - from.left + scene.x * unit();
    if (y < 40 || y > root.clientHeight - (phone.matches ? 320 : 110)) root.scrollTop += y - root.clientHeight * (phone.matches ? 0.2 : 0.35);
    if (x < 10 || x > root.clientWidth - 30) root.scrollLeft += x - root.clientWidth / 2;
  }

  root.addEventListener("scroll", () => {
    if (held) { hold(); return; }
    const line = root.getBoundingClientRect().top + root.clientHeight * 0.4;
    if (root.scrollTop + root.clientHeight >= root.scrollHeight - 4 && root.scrollTop > 0) return;
    let id = 0;
    for (const page of host.pages()) {
      const sheet = sheets.get(page.id);
      if (!sheet || sheet.el.getBoundingClientRect().top >= line) break;
      id = page.id;
    }
    if (id) host.scrolled(id);
  }, { passive: true });

  return {
    sheets, unit, sync, show, commit, work, applyZoom,
    sheet: (id: number) => sheets.get(id),
    idle: () => idle,
    zoom: () => zoom,
    /** A zoom, or 0 to fit */
    setZoom(value: number) { wanted = value; applyZoom(); },
    commitAll() { for (const sheet of sheets.values()) commit(sheet); },
    /** Several changes that belong together: one undo step */
    together(change: () => void, sheet: Sheet) { holding = true; try { change(); } finally { holding = false; } commit(sheet); },
    /** Marks of the canvas that look different without having changed, e.g. once their font has arrived */
    settle(sheet: Sheet, keep: (json: string) => void) {
      const json = sheet.serialise();
      if (json === sheet.saved) return;
      sheet.saved = json;
      sheet.json = json || undefined;
      keep(json);
    },
    /** Free what became far while it was being worked on */
    tidy() { for (const sheet of sheets.values()) if (!sheet.near && sheet.fabric) rest(sheet); },
    stampChanged() {
      const pages = host.pages();
      stampedIds = new Set([...host.stamped()].map(i => pages[i]?.id));
      for (const sheet of sheets.values()) showStamp(sheet.stamp, stampedIds.has(sheet.id) ? host.stamp() : null, sheet, zoom * FULL_SIZE);
    },
    reset() {
      for (const sheet of sheets.values()) { observer.unobserve(sheet.el); sheet.near = false; sheet.fabric?.discardActiveObject(); if (running?.sheet === sheet) running.task.cancel(); free(sheet.back); dropFabric(sheet); }
      sheets.clear();
      root.replaceChildren();
      root.scrollTop = 0;
      wanted = 0;
    },
  };
}
export type DocView = ReturnType<typeof initDoc>;
