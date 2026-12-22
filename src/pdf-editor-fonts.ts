/**
 * The font controls of the PDF editor: the list to pick a font from, the panel that
 * replaces the fonts of a document, and the PDF's own fonts for editing its text.
 * What fonts are and how they are replaced is in pdf-fonts.ts and pdf-font-replace.ts.
 */
import type { PDFDocumentProxy } from "pdfjs-dist";
import type { PDFDocument } from "pdf-lib";
import { spaceFont, TrueTypeFont } from "./pdf-embed-font.ts";
import {
  addOwnFont, findFont, findLetters, isSimple, libraryNow, loadLibrary, matchFont, nearestStyle, ownFonts, plainName, readFontName, showFont,
  similarFonts, styleName, SYSTEM_FONTS, type FontChoice, type FontStyle,
} from "./pdf-fonts.ts";
import type { FamilyUse, FontJob, FontPlan, Replacement, RewriteCount, Survey } from "./pdf-font-replace.ts";
import { parsePageRange } from "./pdf-pages.ts";
import type { Page, Source } from "./pdf-editor-pages.ts";
import "./pdf-editor-fonts.css";

function make<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}
function button(text: string, action: () => void, className = "pde-match-btn") {
  const el = make("button", className, text);
  el.type = "button";
  el.addEventListener("click", action);
  return el;
}

/* ── Fonts of the PDF, for editing its text ── */

/** One of the fonts of the open PDFs. */
export interface PdfFace {
  /** What the browser knows it as, or "" when it isn't in the file or can't be used for editing. */
  css: string;
  label: string;
  base: string;
  style: FontStyle;
  kind: "serif" | "sans-serif" | "monospace";
  /** Its name in the PDF (see plainName). */
  name: string;
  glyphs: Map<number, number>;
}

/** The family that looks most like it, for letters it doesn't have. */
export const standIn = (face: PdfFace) => matchFont(face.base, face.kind, isInstalled);

const probe = () => (probeContext ??= document.createElement("canvas").getContext("2d")!);
let probeContext: CanvasRenderingContext2D | undefined;

/** How wide the spaces in these pieces of text are, going by what the letters leave over. In thousandths of the font size. */
function spaceWidth(css: string, items: any[]): number {
  const ctx = probe(), widths: number[] = [];
  ctx.font = `100px "${css}"`;
  for (const { str, width, transform: [a, b] } of items) {
    const spaces = str.trim().split(" ").length - 1, size = Math.hypot(a, b);
    if (!spaces || str !== str.trim() || !size) continue;
    widths.push((width / size - str.split(" ").reduce((n: number, word: string) => n + ctx.measureText(word).width / 100, 0)) / spaces);
    if (widths.length === 200) break;
  }
  widths.sort((x, y) => x - y);
  const middle = widths[widths.length >> 1] ?? 0.25;
  return Math.round(1000 * (middle > 0.1 && middle < 0.7 ? middle : 0.25));
}

/** Whether a family is installed on this computer. */
export function isInstalled(family: string): boolean {
  const ctx = probe(), width = (font: string) => { ctx.font = `60px ${font}`; return ctx.measureText("mmmMMwwliI10&").width; };
  return ["monospace", "serif"].some(base => Math.abs(width(`"${family}", ${base}`) - width(base)) > 0.5);
}

export class PdfFaces {
  private known = new Map<string, Promise<PdfFace>>();
  private faces: FontFace[] = [];
  readonly byCss = new Map<string, PdfFace>();
  private static count = 0;

  /** The fonts of a page's text by the names pdf.js gave them, which are only good until the file is closed. */
  async of(view: any, text: any): Promise<Map<string, PdfFace>> {
    const ids = [...new Set<string>(text.items.map((i: any) => i.fontName).filter(Boolean))];
    return new Map(await Promise.all(ids.map(async (id): Promise<[string, PdfFace]> => {
      const font = view.commonObjs.has(id) ? view.commonObjs.get(id) : null;
      const key = font?.data ? `${font.name}|${font.data.length}|${(font.data as Uint8Array).reduce((a, b) => (a * 31 + b) | 0, 7)}` : `${font?.name ?? id}`;
      if (!this.known.has(key)) this.known.set(key, this.load(font, text.styles?.[id]?.fontFamily, text.items.filter((i: any) => i.fontName === id)));
      return [id, await this.known.get(key)!];
    })));
  }

  private async load(font: any, generic: string | undefined, items: any[]): Promise<PdfFace> {
    const read = readFontName(font?.name ?? "", { bold: font?.bold, italic: font?.italic }), style = styleName(read.style);
    const face: PdfFace = {
      css: "", name: plainName(font?.name ?? ""), base: read.family, style: read.style, glyphs: new Map(),
      label: style === "Regular" ? read.family : `${read.family} ${style}`,
      kind: font?.isMonospace || generic === "monospace" ? "monospace"
        : font?.isSerifFont || generic === "serif" || (/serif|roman|times/i.test(read.family) && !/sans/i.test(read.family)) ? "serif" : "sans-serif",
    };
    if (!font?.data || font.missingFile || font.isType3Font || font.vertical || read.use !== "text") return face;
    try {
      const bytes = new Uint8Array(font.data).slice(), css = `pdf-font-${++PdfFaces.count}`;
      face.glyphs = new TrueTypeFont(bytes, true).glyphs;
      const add = async (file: Uint8Array, options?: FontFaceDescriptors) => {
        const shown = new FontFace(css, file.buffer as ArrayBuffer, options);
        await shown.load();
        document.fonts.add(shown);
        this.faces.push(shown);
      };
      await add(bytes);
      if (!face.glyphs.has(32)) await add(spaceFont(spaceWidth(css, items)), { unicodeRange: "U+20" });
      this.byCss.set(css, face);
      face.css = css;
    } catch (err) {
      console.warn("[PDF Editor] A font of this PDF can't be used for editing:", err);
    }
    return face;
  }

  /** The font of the PDF in another style, if it has one with these letters. */
  sibling(face: PdfFace, weight: number, italic: boolean, text: string): PdfFace | undefined {
    return [...this.byCss.values()].find(f => f.base === face.base && f.style.italic === italic && f.style.weight === weight && PdfFaces.has(f, text));
  }

  /** Whether a font has every letter of a text, and really draws it. */
  static has(face: PdfFace | undefined, text: string): boolean {
    if (!face?.css || !isSimple(text)) return false;
    const ctx = probe();
    ctx.font = `100px "${face.css}"`;
    return [...new Set(text.replace(/[\r\n]/g, ""))].every(char => {
      if (char === " ") return true; // see spaceFont
      if (!face.glyphs.get(char.codePointAt(0)!)) return false;
      const m = ctx.measureText(char);
      return m.width > 0 && (char === "\u00a0" || m.actualBoundingBoxRight + m.actualBoundingBoxLeft > 0.01);
    });
  }

  clear() {
    this.faces.forEach(face => document.fonts.delete(face));
    this.faces = [];
    this.known.clear();
    this.byCss.clear();
  }
}

/* ── Picking a font ── */

const RECENT = "convert-pde-fonts";
function recentFonts(): string[] {
  try { return (JSON.parse(localStorage.getItem(RECENT) ?? "[]") as unknown[]).filter((f): f is string => typeof f === "string").slice(0, 5); } catch { return []; }
}
function rememberFont(font: FontChoice) {
  if (font.files || font.id.startsWith("pdf:")) return; // not there next time
  try { localStorage.setItem(RECENT, JSON.stringify([font.family, ...recentFonts().filter(f => f !== font.family)].slice(0, 5))); } catch { /* storage blocked */ }
}

const FILTERS = [["", "All"], ["sans-serif", "Plain"], ["serif", "Serif"], ["display", "Display"], ["handwriting", "Handwriting"], ["monospace", "Typewriter"]] as const;
const STEP = 60;

export interface PickerHost {
  input: HTMLInputElement;
  /** The list is put in here. */
  place: HTMLElement;
  current: () => string;
  pick: (font: FontChoice) => void;
  /** Fonts to show on top. */
  inPdf?: () => FontChoice[];
  /** Only fonts whose files can be put into a PDF. */
  filesOnly?: boolean;
  /** Text the font is for. */
  text?: () => string;
  closed?: () => void;
}

let lists = 0;

/** A search box with a list of fonts under it, each in its own look. */
export function initFontPicker(host: PickerHost) {
  const { input } = host, id = `pde-fonts-${++lists}`;
  const box = make("div", "pde-font-list"), filters = make("div", "pde-font-filters"), list = make("div", "pde-font-rows"), foot = make("div", "pde-font-foot");
  const note = make("p", "pde-prop-hint");
  note.setAttribute("role", "status");
  list.id = id;
  list.setAttribute("role", "listbox");
  list.setAttribute("aria-label", "Fonts");
  for (const [key, value] of Object.entries({ role: "combobox", "aria-expanded": "false", "aria-controls": id, "aria-autocomplete": "list", autocomplete: "off" })) input.setAttribute(key, value);
  let filter = "", options: [FontChoice, string][] = [], shownRows = 0, active = -1, open = false;

  for (const [value, name] of FILTERS) {
    const chip = button(name, () => { filter = value; mark(); render(); input.focus(); }, "pde-font-chip");
    chip.dataset.value = value;
    filters.append(chip);
  }
  const mark = () => filters.querySelectorAll<HTMLElement>("button").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.value === filter)));
  mark();

  const file = make("input");
  Object.assign(file, { type: "file", accept: ".ttf,.otf,.woff,.woff2", multiple: true, hidden: true });
  file.addEventListener("change", async () => {
    const files = [...file.files ?? []];
    file.value = "";
    let last: FontChoice | undefined;
    for (const f of files) {
      try { last = await addOwnFont(new Uint8Array(await f.arrayBuffer()), f.name); } catch (err: any) { say(err.message); return; }
    }
    if (last) choose(last);
  });
  foot.append(button("Add a font file…", () => file.click()), file);
  if ("queryLocalFonts" in window) foot.append(button("Fonts on this computer…", () => void installed()));
  foot.append(note);
  box.append(filters, list, foot);
  host.place.append(box);

  const say = (message: string, retry?: () => void) => {
    note.textContent = message;
    if (retry) note.append(" ", button("Try again", retry, "pde-link-btn"));
  };

  /** Installed fonts, once the browser has been allowed to list them. Only the chosen one is read. */
  let local: { family: string; fonts: any[] }[] | null = null;
  async function installed() {
    try {
      const all: any[] = await (window as any).queryLocalFonts();
      const families = new Map<string, any[]>();
      for (const font of all) families.set(font.family, [...families.get(font.family) ?? [], font]);
      if (!families.size) { say("Your browser didn't give access to the fonts on this computer."); return; }
      local = [...families].map(([family, fonts]) => ({ family, fonts }));
      filter = "";
      mark();
      render();
      say(`${local.length} families on this computer are now in the list.`);
    } catch {
      say("Your browser didn't give access to the fonts on this computer.");
    }
    input.focus();
  }
  async function readInstalled(font: FontChoice): Promise<FontChoice | null> {
    const found = local?.find(f => `local:${f.family}` === font.id);
    if (!found) return font;
    say(`Reading ${font.family}…`);
    let own: FontChoice | undefined, problem = "";
    for (const face of found.fonts) {
      try { own = await addOwnFont(new Uint8Array(await (await face.blob()).arrayBuffer()), face.fullName); } catch (err: any) { problem = err.message; }
    }
    say(own ? "" : problem || "This font couldn't be read.");
    return own ?? null;
  }

  /** Fonts load as they come into view, and only if they stay there for a moment. */
  const watch = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      const row = target as HTMLElement & { timer?: number };
      clearTimeout(row.timer);
      if (!isIntersecting) continue;
      row.timer = window.setTimeout(() => {
        const font = options[Number(row.dataset.at)]?.[0], name = row.firstElementChild as HTMLElement;
        watch.unobserve(row);
        if (!font || !row.isConnected) return;
        const { weight, italic } = nearestStyle(font, 400, false);
        const look = () => { name.style.fontFamily = `"${font.id.startsWith("pdf:") ? font.id.slice(4) : font.family}"`; name.style.fontWeight = String(weight); };
        if (font.id.startsWith("pdf:") || font.id.startsWith("local:")) look();
        else showFont(font, weight, italic).then(look, () => { /* stays in the plain look */ });
      }, 120);
    }
  }, { root: list, rootMargin: "80px" });

  function collect() {
    const words = input.value === host.current() || !open ? "" : input.value.trim().toLowerCase();
    const seen = new Set<string>(), out: [FontChoice, string][] = [];
    const add = (fonts: (FontChoice | undefined)[], group: string) => {
      for (const font of fonts) {
        if (!font || seen.has(font.family) || (host.filesOnly && font.system)) continue;
        if ((words && !font.family.toLowerCase().includes(words)) || (filter && font.category !== filter)) continue;
        seen.add(font.family);
        out.push([font, group]);
      }
    };
    if (host.inPdf) add(host.inPdf(), "In this PDF");
    add(ownFonts, "Your fonts");
    if (!words) add(recentFonts().map(findFont), "Recent");
    const all = [...SYSTEM_FONTS, ...libraryNow()], first = (f: FontChoice) => words !== "" && f.family.toLowerCase().startsWith(words);
    add([...all.filter(first), ...all.filter(f => !first(f))], "All fonts");
    add((local ?? []).map(({ family }): FontChoice => ({ id: `local:${family}`, family, category: "sans-serif", weights: [400], italic: false, subsets: [] })), "On this computer");
    return out;
  }

  function render() {
    watch.disconnect();
    options = collect();
    list.replaceChildren();
    list.scrollTop = 0;
    shownRows = 0;
    more();
    const at = options.findIndex(([f]) => f.family === host.current());
    activate(input.value === host.current() && (at >= 0 || !filter) ? at : options.length ? 0 : -1);
    if (!options.length) list.append(make("p", "pde-prop-hint", "No fonts found"));
  }

  function more() {
    const text = host.text?.() ?? "", greek = /\p{Script=Greek}/u.test(text), cyrillic = /\p{Script=Cyrillic}/u.test(text);
    for (const end = Math.min(options.length, shownRows + STEP); shownRows < end; shownRows++) {
      const [font, group] = options[shownRows];
      if (group !== options[shownRows - 1]?.[1]) list.append(make("div", "pde-font-group", group));
      const row = make("div", "pde-font-item");
      row.id = `${id}-${shownRows}`;
      row.dataset.at = String(shownRows);
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", String(font.family === host.current()));
      row.classList.toggle("active", font.family === host.current());
      row.append(make("span", "pde-font-name", font.family));
      const lacks = !font.system && !font.files && font.subsets.length ? greek && !font.subsets.includes("greek") ? "no Greek" : cyrillic && !font.subsets.includes("cyrillic") ? "no Cyrillic" : "" : "";
      const tag = lacks || (font.weights.length > 2 ? `${font.weights.length} weights` : "");
      if (tag) row.append(make("span", "pde-font-category", tag));
      list.append(row);
      watch.observe(row);
    }
  }
  list.addEventListener("scroll", () => { if (list.scrollTop + list.clientHeight > list.scrollHeight - 300) more(); });

  function activate(at: number) {
    list.querySelector(".cursor")?.classList.remove("cursor");
    active = at;
    while (at >= shownRows && shownRows < options.length) more();
    const row = at < 0 ? null : document.getElementById(`${id}-${at}`);
    row?.classList.add("cursor");
    row?.scrollIntoView({ block: "nearest" });
    if (row) input.setAttribute("aria-activedescendant", row.id); else input.removeAttribute("aria-activedescendant");
  }

  async function choose(font: FontChoice) {
    const real = font.id.startsWith("local:") ? await readInstalled(font) : font;
    if (!real) return;
    rememberFont(real);
    close();
    host.pick(real);
  }

  function show() {
    if (open) return;
    open = true;
    box.classList.add("open");
    input.setAttribute("aria-expanded", "true");
    input.select();
    // A click into text that is already selected sets the cursor after this
    setTimeout(() => { if (open && input.value === host.current()) input.select(); });
    say("");
    render();
    const load = () => loadLibrary().then(() => { say(""); if (open) render(); }, err => {
      if (open) say(`${err.message} Fonts on this computer and Arimo still work.`, () => { say("Loading fonts…"); void load(); });
    });
    void load();
  }
  function close() {
    if (!open) return;
    open = false;
    watch.disconnect();
    box.classList.remove("open");
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
    list.replaceChildren();
    input.value = host.current();
    host.closed?.();
  }

  box.addEventListener("mousedown", e => { if (e.target !== list) e.preventDefault(); }); // keeps the cursor in the search box
  list.addEventListener("click", e => {
    const row = (e.target as HTMLElement).closest<HTMLElement>("[data-at]");
    if (row) void choose(options[Number(row.dataset.at)][0]);
  });
  input.addEventListener("focus", show);
  input.addEventListener("click", show);
  input.addEventListener("input", () => { show(); render(); });
  input.addEventListener("keydown", e => {
    if (e.key === "Escape") { // would leave the editor otherwise
      e.stopPropagation();
      if (open) { e.preventDefault(); close(); }
      return;
    }
    if (!open && (e.key === "ArrowDown" || e.key === "Enter")) { e.preventDefault(); show(); return; }
    const step = { ArrowDown: 1, ArrowUp: -1, PageDown: 8, PageUp: -8 }[e.key];
    if (step && options.length) { e.preventDefault(); activate(Math.max(0, Math.min(options.length - 1, active + step))); }
    else if (e.key === "Enter" && options[active]) { e.preventDefault(); void choose(options[active][0]); }
    else if (e.key === "Tab") close();
  });
  document.addEventListener("mousedown", e => { if (open && e.target !== input && !box.contains(e.target as Node)) close(); });
  return { show, close, refresh: () => { if (!open) input.value = host.current(); } };
}

/** Characters of a text that a font lacks. Says nothing about installed fonts, which can't be looked into. */
export async function lackingLetters(font: FontChoice, weight: number, italic: boolean, text: string): Promise<string[]> {
  if (font.system || font.id.startsWith("pdf:")) return [];
  const chars = [...new Set(text.replace(/\s/g, ""))], style = nearestStyle(font, weight, italic);
  const found = await findLetters(font, style.weight, style.italic, chars);
  return chars.filter(c => !found.has(c));
}

/* ── Replacing the fonts of a document ── */

export interface FontPanelHost {
  panel: HTMLElement;
  opener: HTMLElement;
  sources: () => Source[];
  pages: () => Page[];
  currentId: () => number;
  openSource: (source: number) => Promise<PDFDocumentProxy>;
  /** Show pages through this while the panel is open; null for as they are. */
  preview: (draw: ((page: Page) => Promise<any | null>) | null) => void;
  /** Put changed documents in place as one undo step. */
  replace: (changed: Map<number, Source | number>, message: string) => Promise<void>;
  /** True while pages must not change. False when that isn't possible now. */
  busy: (on: boolean) => boolean;
}

const percent = (share: number) => share >= 0.995 ? "All text" : share < 0.01 ? "Under 1% of the text" : `${Math.round(share * 100)}% of the text`;

function pageList(pages: number[]): string {
  const parts: string[] = [];
  for (let i = 0; i < pages.length; i++) {
    const from = pages[i];
    while (pages[i + 1] === pages[i] + 1) i++;
    parts.push(from === pages[i] ? String(from) : `${from}–${pages[i]}`);
  }
  return `page${pages.length > 1 ? "s" : ""} ${parts.length > 4 ? `${parts.slice(0, 3).join(", ")} and more` : parts.join(", ")}`;
}

export function initFontPanel(host: FontPanelHost) {
  const { panel } = host;
  let replacer: typeof import("./pdf-font-replace.ts") | null = null;
  let open = false, work: AbortController | null = null;
  /** The original documents, only while the panel is open. */
  const docs = new Map<number, PDFDocument>();
  /** By original source; what a file contains doesn't change. */
  const surveys = new Map<number, Survey>();
  const ready = new Map<number, FontJob["ready"]>();
  let families: (FamilyUse & { count: number; at: number[] })[] = [];
  /** What was chosen since the panel was opened; null puts the original back. */
  let choices = new Map<string, FontChoice | null>();
  let scope: "all" | "this" | "some" = "all", range = "", keepLengths = true;
  let previewDoc: PDFDocumentProxy | null = null, previewed = "";
  const rows = new Map<string, HTMLElement>();
  const lacks = new Map<string, Replacement>();

  const origin = (source: number) => host.sources()[source]?.fonts?.origin ?? source;
  const planOf = (source: number): FontPlan => host.sources()[source]?.fonts?.plan ?? new Map();
  const status = make("p", "pde-prop-hint"), apply = button("Apply", () => void run(false), "pde-font-apply"), restore = button("Put the original fonts back", () => void run(true));
  const cancel = button("Cancel", () => work?.abort());
  status.setAttribute("role", "status");
  const say = (message: string, retry?: () => void) => {
    status.textContent = message;
    if (retry) status.append(" ", button("Try again", retry, "pde-link-btn"));
  };

  /** Original sources of the pages in the document that hold text of their own. */
  const used = () => [...new Set(host.pages().filter(p => !host.sources()[p.source].made).map(p => origin(p.source)))];

  function chosenPages(): Set<number> {
    const pages = host.pages();
    if (scope === "this") return new Set([host.currentId()]);
    if (scope === "some") return new Set(parsePageRange(range, pages.length).map(i => pages[i].id));
    return new Set(pages.map(p => p.id));
  }

  /** The replacements of a source with the current choices added. */
  function nextPlan(source: number, put: Map<string, FontChoice | null>, on: Set<number>): FontPlan {
    const plan: FontPlan = new Map();
    for (const page of host.pages()) {
      if (origin(page.source) !== source) continue;
      const fonts = new Map(planOf(page.source).get(page.index));
      if (on.has(page.id)) for (const [key, font] of put) if (font) fonts.set(key, font); else fonts.delete(key);
      if (fonts.size) plan.set(page.index, fonts);
    }
    return plan;
  }

  const jobFor = (source: number, plan: FontPlan): FontJob => {
    if (!ready.has(source)) ready.set(source, new Map());
    return { name: host.sources()[source].name, plan, survey: surveys.get(source)!, keepLengths, ready: ready.get(source)! };
  };

  async function read() {
    work = new AbortController();
    const { signal } = work;
    foot.hidden = true;
    body.replaceChildren(status, cancel);
    say("Reading the fonts…");
    try {
      const { loadSource } = await import("./pdf-pages.ts");
      replacer ??= await import("./pdf-font-replace.ts");
      void loadLibrary().catch(() => {});
      for (const source of used()) {
        const { bytes, name } = host.sources()[source];
        if (!docs.has(source)) docs.set(source, await loadSource(bytes, name));
        if (!surveys.has(source)) surveys.set(source, await replacer.surveyFonts(docs.get(source)!, (page, total) => { if (total > 20) say(`Reading the fonts… page ${page} of ${total}`); }, signal));
        signal.throwIfAborted();
      }
      await loadLibrary().catch(() => {});
      if (!open) return;
      say("");
      collect();
      render();
      if (choices.size) changed();
    } catch (err: any) {
      if (signal.aborted) { toggle(false); return; }
      console.warn("[PDF Editor] Could not read the fonts:", err);
      foot.hidden = true;
      body.replaceChildren(status);
      say(err?.message || "The fonts of this PDF couldn't be read.");
    } finally {
      work = null;
    }
  }

  function collect() {
    const all = new Map<string, FamilyUse & { count: number; at: number[] }>();
    host.pages().forEach((page, i) => {
      for (const family of surveys.get(origin(page.source))?.families ?? []) {
        const count = family.pages.get(page.index);
        if (count === undefined) continue;
        const known = all.get(family.key);
        if (known) {
          known.count += count;
          known.at.push(i + 1);
          known.styles = new Map([...known.styles, ...family.styles]);
        } else all.set(family.key, { ...family, count, at: [i + 1] });
      }
    });
    families = [...all.values()].sort((a, b) => b.count - a.count);
  }

  /** What a family is now set in on the current page, or anywhere. */
  function nowSet(key: string): FontChoice | null {
    if (choices.has(key)) return choices.get(key)!;
    const pages = host.pages(), at = (p: Page) => planOf(p.source).get(p.index)?.get(key);
    const current = pages.find(p => p.id === host.currentId());
    return (current && at(current)) ?? pages.map(at).find(Boolean) ?? null;
  }

  /* ── What is shown ── */
  const body = make("div", "pde-font-panel-body");
  const foot = make("div", "pde-font-panel-foot"), head = make("div", "pde-font-panel-head");
  const title = make("h3", "", "Fonts in this PDF");
  const shut = button("×", () => toggle(false), "pde-icon-btn");
  shut.setAttribute("aria-label", "Close fonts");
  head.append(title, shut);
  panel.append(head, body, foot);
  foot.hidden = true;
  panel.addEventListener("keydown", e => { if (e.key === "Escape") { e.stopPropagation(); if (work) work.abort(); else toggle(false); } });

  const where = make("select", "pde-select"), some = make("input", "pde-size-input pde-font-range");
  where.append(new Option("All pages", "all"), new Option("This page", "this"), new Option("Some pages…", "some"));
  where.setAttribute("aria-label", "Pages to change");
  some.type = "text";
  some.placeholder = "1-3, 7";
  some.setAttribute("aria-label", "Page numbers");
  where.addEventListener("change", () => { scope = where.value as typeof scope; some.hidden = scope !== "some"; if (scope === "some") some.focus(); changed(); });
  some.addEventListener("change", () => { range = some.value; changed(); });
  const keepRow = make("label", "pde-font-keep"), box = make("input");
  box.type = "checkbox";
  box.addEventListener("change", () => { keepLengths = box.checked; changed(); });
  keepRow.append(box, "Keep line lengths");
  keepRow.title = "Fits the new text into the place of the old, with small changes of spacing and size";

  function picker(label: string, current: () => string, pick: (font: FontChoice) => void) {
    const wrap = make("div", "pde-font-picker"), input = make("input", "pde-font-search");
    input.type = "text";
    input.setAttribute("aria-label", label);
    input.placeholder = "Search fonts…";
    wrap.append(input);
    const made = initFontPicker({ input, place: wrap, current, pick, filesOnly: true });
    made.refresh();
    return wrap;
  }

  function render() {
    rows.clear();
    body.replaceChildren();
    foot.hidden = true;
    const text = families.filter(f => !f.skip), total = text.reduce((n, f) => n + f.count, 0);
    if (!text.length) {
      say(families.length ? "The fonts in this PDF can't be replaced: they are symbols, formulas or can't be read." : "There is no text here. Scanned pages are pictures, so they have no fonts.");
      body.append(status);
      return;
    }
    if (text.length > 1) {
      const all = make("div", "pde-font-family");
      all.append(make("strong", "", "Use one font for everything"), picker("One font for everything", () => {
        const set = text.map(f => nowSet(f.key));
        return set[0] && set.every(f => f?.id === set[0]!.id) ? set[0].family : "";
      }, font => { for (const f of text) choices.set(f.key, font); render(); changed(); }));
      body.append(all);
    }
    for (const family of text) {
      const row = make("div", "pde-font-family");
      rows.set(family.key, row);
      row.setAttribute("role", "group");
      row.setAttribute("aria-label", family.name);
      const styles = [...family.styles.values()].sort((a, b) => a.weight - b.weight || Number(a.italic) - Number(b.italic)).map(styleName);
      row.append(make("strong", "", family.name), make("p", "pde-prop-hint", `${percent(family.count / total)}, ${pageList(family.at)}. ${styles.join(", ")}`));
      const chips = make("div", "pde-font-chips"), now = nowSet(family.key);
      const chip = (name: string, on: boolean, action: () => void, hint = "") => {
        const b = button(name, action, "pde-font-chip");
        b.setAttribute("aria-pressed", String(on));
        b.title = hint;
        chips.append(b);
        return b;
      };
      const set = (font: FontChoice | null) => { choices.set(family.key, font); render(); rows.get(family.key)?.querySelector<HTMLElement>("[aria-pressed=true]")?.focus(); changed(); };
      chip("Keep", !now, () => set(null), "Leave this font as it is");
      const near = similarFonts(family.name, family.kind).map(({ font, exact }) => ({ font, hint: exact ? "Same letter widths" : "Similar look" }));
      if (now && !near.some(n => n.font.id === now.id)) near.unshift({ font: now, hint: "Chosen" });
      for (const { font, hint } of near) {
        const b = chip(font.family, now?.id === font.id, () => set(font), hint);
        const { weight, italic } = nearestStyle(font, 400, false);
        showFont(font, weight, italic).then(() => { b.style.fontFamily = `"${font.family}"`; }, () => {});
      }
      chip("Other…", false, () => {
        const other = picker(`Font instead of ${family.name}`, () => nowSet(family.key)?.family ?? "", set);
        chips.after(other);
        other.querySelector("input")!.focus();
      });
      row.append(chips);
      note(family.key, row);
      body.append(row);
    }

    where.value = scope;
    some.value = range;
    some.hidden = scope !== "some";
    box.checked = keepLengths;
    const skipped = [["symbols", "symbols"], ["formulas", "formulas"], ["unreadable", "can't be read"]].flatMap(([why, name]) => {
      const names = [...new Set(families.filter(f => f.skip === why).map(f => f.name))];
      return names.length ? [`${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""} (${name})`] : [];
    });
    const bare = host.pages().some(p => host.sources()[p.source].made !== true && surveys.get(origin(p.source))?.bare.includes(p.index));
    const form = used().some(s => docs.get(s)?.catalog.AcroForm());
    const left = [...skipped, ...(form ? ["form fields"] : []), ...(bare ? ["scanned pages"] : [])];
    if (left.length) body.append(make("p", "pde-prop-hint", `Left as they are: ${left.join(", ")}.`));
    foot.replaceChildren(where, some, keepRow, status, apply, restore);
    foot.hidden = false;
    buttons();
  }

  function note(key: string, row: HTMLElement) {
    row.querySelector(".pde-font-note")?.remove();
    const info = nowSet(key) && lacks.get(key);
    if (!info) return;
    const parts: string[] = [];
    for (const { wanted, used } of info.substitutes) parts.push(`${info.font.family} has no ${styleName(wanted)}, so ${styleName(used)} is used.`);
    if (info.missing.size) {
      const count = [...info.missing.values()].reduce((a, b) => a + b, 0), chars = [...info.missing.keys()];
      parts.push(`It lacks ${chars.slice(0, 6).join(" ")}${chars.length > 6 ? " …" : ""} (${count} time${count === 1 ? "" : "s"}); words with ${chars.length === 1 ? "it" : "them"} keep their look.`);
    }
    if (parts.length) row.append(make("p", "pde-prop-hint pde-font-note", parts.join(" ")));
  }

  const original = () => host.pages().every(p => host.sources()[p.source].fonts === undefined);
  function buttons() {
    apply.disabled = !choices.size;
    restore.hidden = original();
  }

  /* ── Preview ── */
  let timer = 0;
  function changed() {
    buttons();
    try { chosenPages(); say(""); } catch (err: any) { say(err.message); apply.disabled = true; return; }
    clearTimeout(timer);
    timer = window.setTimeout(() => { if (open) host.preview(preview); }, 150);
  }

  function dropPreview() {
    void previewDoc?.loadingTask.destroy();
    previewDoc = null;
    previewed = "";
  }

  /** The page with the fonts as chosen now, or null when that is how it is. */
  async function preview(page: Page): Promise<any | null> {
    if (!open || !choices.size || host.sources()[page.source].made) return null;
    const source = origin(page.source), doc = docs.get(source);
    let on: Set<number>;
    try { on = chosenPages(); } catch { return null; }
    if (!doc || !replacer || !on.has(page.id)) return null;
    const fonts = nextPlan(source, choices, on).get(page.index) ?? new Map<string, FontChoice>();
    const id = `${source} ${page.index} ${keepLengths} ${[...fonts].map(([k, f]) => `${k}>${f.id}`).join()}`;
    if (id !== previewed || !previewDoc) {
      try {
        say("Making the preview…");
        const job = jobFor(source, new Map([[page.index, fonts]]));
        const { bytes, count } = await replacer.previewPage(doc, page.index, job);
        const { openPdf } = await import("./utils/pdfjs.ts");
        const made = await openPdf(bytes);
        dropPreview();
        previewDoc = made;
        previewed = id;
        for (const [key] of fonts) {
          const found = await jobReady(job, key, fonts.get(key)!);
          if (found) lacks.set(key, found);
          const row = rows.get(key);
          if (row) note(key, row);
        }
        say(`Preview of this page.${keptNote(count)}`);
      } catch (err: any) {
        console.warn("[PDF Editor] Font preview failed:", err);
        say(err?.message || "The preview couldn't be made.", () => changed());
        return null;
      }
    }
    return previewDoc!.getPage(1);
  }
  const jobReady = (job: FontJob, key: string, font: FontChoice) => job.ready.get(replacer!.readyId(job, key, font));
  const keptNote = ({ kept }: RewriteCount) => kept ? ` ${kept} letter${kept === 1 ? "" : "s"} here keep their look.` : "";

  /* ── Applying ── */
  async function run(back: boolean) {
    if (work || !replacer) return;
    let on: Set<number>;
    const put = back ? new Map(families.map(f => [f.key, null])) : choices;
    try { on = back ? new Set(host.pages().map(p => p.id)) : chosenPages(); } catch (err: any) { say(err.message); return; }
    if (!host.busy(true)) return;
    work = new AbortController();
    const { signal } = work;
    apply.disabled = restore.disabled = true;
    for (const el of [body, where, keepRow]) el.inert = true;
    foot.append(cancel);
    try {
      const changes: Parameters<FontPanelHost["replace"]>[0] = new Map();
      const total: RewriteCount = { changed: 0, kept: 0, formulas: 0 }, same: number[] = [];
      for (const source of used()) {
        const plan = nextPlan(source, put, on);
        const now = host.pages().filter(p => origin(p.source) === source).map(p => p.source);
        if (!plan.size) {
          if (now.some(s => s !== source)) for (const s of new Set(now)) changes.set(s, source);
          continue;
        }
        const job = { ...jobFor(source, plan), onProgress: (message: string) => { say(message); }, signal };
        const { bytes, kept, count } = await replacer.replaceFonts(host.sources()[source].bytes, await host.openSource(source), job);
        for (const index of kept) plan.delete(index);
        total.changed += count.changed;
        total.kept += count.kept;
        same.push(...host.pages().flatMap((p, i) => origin(p.source) === source && kept.includes(p.index) ? [i + 1] : []));
        const old = host.sources()[source];
        const next: Source = { ...old, bytes, fonts: { origin: source, plan } };
        for (const s of new Set(now)) changes.set(s, next);
      }
      if (signal.aborted) throw signal.reason;
      const message = back ? "The original fonts are back."
        : `Fonts changed.${total.kept ? ` ${total.kept} letters keep their look because the new font lacks something in their word or it wouldn't fit.` : ""}${same.length ? ` On ${pageList(same)} the text couldn't be changed safely, so it is as before.` : ""}`;
      choices = new Map();
      await host.replace(changes, message);
      dropPreview();
      if (open) { render(); say(message); }
    } catch (err: any) {
      if (signal.aborted) say("Stopped. Nothing was changed.");
      else {
        console.error("[PDF Editor] Replacing fonts failed:", err);
        say(`Nothing was changed. ${err?.message || "The fonts couldn't be replaced."}`, () => void run(back));
      }
    } finally {
      host.busy(false);
      work = null;
      cancel.remove();
      for (const el of [body, where, keepRow]) el.inert = false;
      restore.disabled = false;
      buttons();
    }
  }

  function toggle(on: boolean) {
    if (on === open || (work && !on && body.inert)) return;
    open = on;
    panel.hidden = !on;
    panel.parentElement!.classList.toggle("fonts-open", on);
    host.opener.setAttribute("aria-expanded", String(on));
    if (on) {
      choices = new Map();
      lacks.clear();
      shut.focus();
      void read();
      return;
    }
    work?.abort();
    docs.clear();
    choices = new Map();
    host.preview(null);
    dropPreview();
    host.opener.focus();
  }
  host.opener.addEventListener("click", () => toggle(!open));

  return {
    /** Forget everything about the document. */
    reset() {
      if (open) { open = false; panel.hidden = true; panel.parentElement!.classList.remove("fonts-open"); host.opener.setAttribute("aria-expanded", "false"); }
      work?.abort();
      docs.clear();
      surveys.clear();
      ready.clear();
      choices = new Map();
      dropPreview();
    },
    /** Pages were added, removed, or undone. */
    pagesChanged() {
      if (!open || work) return;
      if (used().some(s => !surveys.has(s) || !docs.has(s))) void read(); else { collect(); render(); }
    },
  };
}
