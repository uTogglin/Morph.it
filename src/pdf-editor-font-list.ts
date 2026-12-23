/**
 * The list to choose a font from in the PDF editor: for text on the page, or in place of a font of the PDF.
 * A choice is shown on the page at once; "Use this font" keeps it and the arrow at the top takes it back.
 */
import { lackingLetters } from "./pdf-editor-fonts.ts";
import { esc, icon, keepFocus, phone } from "./pdf-editor-ui.ts";
import { addOwnFont, findFont, libraryNow, loadLibrary, nearestStyle, ownFonts, showFont, SYSTEM_FONTS, WEIGHTS, type FontChoice } from "./pdf-fonts.ts";

const RECENT = "convert-pde-fonts";
function recentFonts(): string[] {
  try { return (JSON.parse(localStorage.getItem(RECENT) ?? "[]") as unknown[]).filter((f): f is string => typeof f === "string").slice(0, 5); } catch { return []; }
}
export function rememberFont(font: FontChoice) {
  if (font.files || font.id.startsWith("pdf:")) return; // not there next time
  try { localStorage.setItem(RECENT, JSON.stringify([font.family, ...recentFonts().filter(f => f !== font.family)].slice(0, 5))); } catch { /* storage blocked */ }
}

const KINDS = [["", "All"], ["sans-serif", "Plain"], ["serif", "Serif"], ["display", "Display"], ["handwriting", "Handwriting"], ["monospace", "Typewriter"]] as const;
const STEP = 60;

export interface ListOptions {
  /** Html of the heading */
  title: string;
  /** Name of the chosen font, "" for none */
  current: () => string;
  /** The text it is for */
  text: () => string;
  /** Show the choice on the page; null for the first entry, "Keep …". Rejects when it can't be loaded. */
  use: (font: FontChoice | null) => Promise<void> | void;
  /** Font that stays when nothing is chosen */
  keep?: string;
  inPdf?: () => FontChoice[];
  /** Families with the same letter widths */
  exact?: string[];
  /** Only fonts whose files can be put into a PDF */
  filesOnly?: boolean;
  style?: () => { weight: number; italic: boolean };
  setStyle?: (weight: number, italic: boolean) => void;
  /** Leave the list; false takes the choice back */
  done: (keep: boolean) => void;
  save: () => void;
}

/** Fonts of this computer, once the browser was allowed to list them. Only a chosen one is read. */
let local: { family: string; fonts: any[] }[] | null = null;

export interface FontList { close: () => void; refresh: () => void; /** To the search field, once the list is visible */ focus: () => void; }

export function openFontList(place: HTMLElement, options: ListOptions): FontList {
  let query = "", kind = "", more = false, failed = "", problem = "", wanted: string | null = null;
  let rows: [FontChoice, string][] = [], shown = 0, open = true, lacks: string[] = [];

  place.innerHTML = `<header><button type="button" class="ib" data-list="back" aria-label="Back, without changing">${icon("left")}</button><h2>${options.title}</h2>${phone.matches ? '<button type="button" class="go" data-list="ok">Done</button>' : ""}</header>` +
    `<label class="find">${icon("search")}<input type="text" placeholder="Search fonts" role="combobox" aria-expanded="true" aria-controls="pde-font-options" aria-autocomplete="list" aria-label="Search fonts" autocomplete="off" spellcheck="false"></label>` +
    `<div class="kinds" role="radiogroup" aria-label="Kind of font">${KINDS.map(([k, name]) => `<button type="button" class="st-b" role="radio" data-kind="${k}" aria-checked="${k === ""}" tabindex="${k === "" ? 0 : -1}">${name}</button>`).join("")}</div>` +
    `<div class="fl" id="pde-font-options" role="listbox" aria-label="Fonts"></div>` +
    `<button type="button" class="addf" data-list="file">${icon("plus")}Add a font file<span>Stays on this device</span></button>` +
    `<div class="ffoot">${phone.matches ? "" : '<div class="fa"><button type="button" class="st-b save" data-list="save">Save PDF</button><button type="button" class="go" data-list="ok">Use this font</button></div>'}</div>` +
    `<input type="file" accept=".ttf,.otf,.woff,.woff2" multiple hidden>`;
  const input = place.querySelector<HTMLInputElement>(".find input")!, list = place.querySelector<HTMLElement>(".fl")!;
  const file = place.querySelector<HTMLInputElement>("input[type=file]")!;

  // ── What is in the list ──
  function collect() {
    const words = query.trim().toLowerCase(), narrow = !!(words || kind), seen = new Set<string>(), out: [FontChoice, string][] = [];
    const add = (fonts: (FontChoice | undefined)[], group: string, most = Infinity) => {
      let left = 0;
      for (const font of fonts) {
        if (!font || seen.has(font.family) || (options.filesOnly && font.system)) continue;
        if ((words && !font.family.toLowerCase().includes(words)) || (kind && font.category !== kind)) continue;
        if (most-- <= 0) { left++; continue; }
        seen.add(font.family);
        out.push([font, group]);
      }
      return left;
    };
    add(ownFonts, "Your own");
    if (options.inPdf) add(options.inPdf(), "In this PDF");
    if (!words) add(recentFonts().map(findFont), "Recent");
    const device = [...SYSTEM_FONTS, ...(local ?? []).map(({ family }): FontChoice => ({ id: `local:${family}`, family, category: "sans-serif", weights: [400], italic: false, subsets: [] }))];
    const hidden = options.filesOnly
      ? add((local ?? []).map(({ family }): FontChoice => ({ id: `local:${family}`, family, category: "sans-serif", weights: [400], italic: false, subsets: [] })), "On this device")
      : add(device, "On this device", narrow || more || local ? Infinity : 4);
    const at = out.length, first = (f: FontChoice) => words !== "" && f.family.toLowerCase().startsWith(words), all = libraryNow();
    add([...all.filter(first), ...all.filter(f => !first(f))], "More fonts");
    return { out, at, hidden };
  }
  let deviceEnd = 0, hiddenOnes = 0;

  const isCurrent = (font: FontChoice) => font.family === (wanted ?? options.current());

  function draw() {
    if (!open) return;
    const top = list.scrollTop;
    watch.disconnect();
    ({ out: rows, at: deviceEnd, hidden: hiddenOnes } = collect());
    keepFocus(list, () => {
      list.replaceChildren();
      if (problem) list.insertAdjacentHTML("beforeend", `<p class="wn away" role="alert">${icon("warn")}<span>${esc(problem)}</span></p>`);
      if (options.keep && !query && !kind) {
        list.insertAdjacentHTML("beforeend", `<button type="button" class="r" role="option" tabindex="-1" data-at="keep" aria-selected="${!(wanted ?? options.current())}"><b>Keep ${esc(options.keep)}</b></button>`);
      }
      const until = shown;
      shown = 0;
      do grow(); while (shown < until && shown < rows.length);
      if (!rows.length) list.insertAdjacentHTML("beforeend", `<p class="rest">${query ? `No font called “${esc(query)}”. You can add it as a file.` : "No fonts here."}</p>`);
    });
    list.scrollTop = top;
    const chosen = list.querySelector("[aria-selected=true]");
    if (chosen?.id) input.setAttribute("aria-activedescendant", chosen.id); else input.removeAttribute("aria-activedescendant");
  }

  function deviceButtons() {
    if (query || kind) return "";
    return (hiddenOnes ? `<button type="button" class="more" data-list="more">${hiddenOnes} more</button>` : "") +
      (!local && "queryLocalFonts" in window ? '<button type="button" class="more" data-list="local">Look on this computer</button>' : "");
  }

  function grow() {
    const text = options.text(), greek = /\p{Script=Greek}/u.test(text), cyrillic = /\p{Script=Cyrillic}/u.test(text);
    let html = "";
    for (const end = Math.min(rows.length, shown + STEP); shown < end; shown++) {
      const [font, group] = rows[shown];
      if (shown === deviceEnd) html += deviceButtons();
      if (group !== rows[shown - 1]?.[1]) html += `<h3>${group}${group === "More fonts" ? ' <i class="st-on">Online</i>' : ""}</h3>`;
      const on = isCurrent(font), wrong = failed === font.family;
      const without = !font.system && !font.files && font.subsets.length ? greek && !font.subsets.includes("greek") ? "No Greek" : cyrillic && !font.subsets.includes("cyrillic") ? "No Cyrillic" : "" : "";
      const tag = wrong ? "" : without || (options.exact?.includes(font.family) ? `As wide as ${options.keep}` : font.weights.length > 1 ? `${font.weights.length} weights` : font.id.startsWith("local:") ? "" : "1 weight");
      html += `<button type="button" class="r${wrong ? " fail" : ""}" role="option" tabindex="-1" id="pde-font-${shown}" data-at="${shown}" aria-selected="${on}"><b>${esc(font.family)}</b><span>${esc(tag)}</span></button>`;
      if (wrong) html += `<div class="wts again" role="alert"><p>${esc(font.family)} couldn’t be downloaded. Check your connection.</p><button type="button" class="st-b" data-list="again" data-at="${shown}">Try again</button></div>`;
      else if (on) html += details(font);
    }
    if (shown >= rows.length && deviceEnd >= rows.length) html += deviceButtons();
    list.insertAdjacentHTML("beforeend", html);
    for (const row of list.querySelectorAll<HTMLElement>(".r:not([data-seen])")) { row.dataset.seen = "1"; watch.observe(row); }
  }
  list.addEventListener("scroll", () => { if (shown < rows.length && list.scrollTop + list.clientHeight > list.scrollHeight - 300) grow(); });

  /** Under the chosen font: letters it lacks, and its weights */
  function details(font: FontChoice): string {
    let html = "";
    if (lacks.length) html += `<p class="wn">${icon("warn")}<span>It has no ${esc(lacks.slice(0, 6).join(" "))}${lacks.length > 6 ? " …" : ""}. ${options.filesOnly ? `Words with ${lacks.length > 1 ? "them keep" : "it keep"} the old look.` : `Another font is used for ${lacks.length > 1 ? "them" : "it"}.`}</span></p>`;
    const now = options.style?.();
    if (now && options.setStyle && (font.weights.length > 1 || font.italic) && !font.id.startsWith("pdf:")) {
      const { weight, italic } = nearestStyle(font, now.weight, now.italic);
      html += `<div class="wchips" role="radiogroup" aria-label="Weight">${font.weights.map(w => `<button type="button" class="st-b" role="radio" data-weight="${w}" aria-checked="${w === weight}" tabindex="${w === weight ? 0 : -1}" style="font:${w} 15px '${esc(font.family)}'">${WEIGHTS[w] ?? w}</button>`).join("")}</div>`;
      if (font.italic) html += `<div class="wchips"><button type="button" class="st-b" data-italic aria-pressed="${italic}" style="font:italic 400 15px '${esc(font.family)}'">Italic</button></div>`;
    }
    return html && `<div class="wts">${html}</div>`;
  }

  /** Fonts load as they come into view, and only if they stay there for a moment. */
  const watch = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      const row = target as HTMLElement & { timer?: number };
      clearTimeout(row.timer);
      if (!isIntersecting) continue;
      row.timer = window.setTimeout(() => {
        const font = rows[Number(row.dataset.at)]?.[0], name = row.firstElementChild as HTMLElement;
        watch.unobserve(row);
        if (!font || !row.isConnected) return;
        const { weight, italic } = nearestStyle(font, 400, false);
        const look = () => { name.style.fontFamily = `"${font.id.startsWith("pdf:") ? font.id.slice(4) : font.family}"`; name.style.fontWeight = String(weight); };
        if (font.id.startsWith("pdf:") || font.id.startsWith("local:")) look();
        else showFont(font, weight, italic).then(look, () => { /* stays in the plain look */ });
      }, 120);
    }
  }, { root: list, rootMargin: "80px" });

  // ── Choosing ──
  let turn = 0;
  async function choose(font: FontChoice | null, see = false) {
    const mine = ++turn;
    wanted = font?.family ?? "";
    failed = "";
    mark();
    try {
      const real = font?.id.startsWith("local:") ? await readLocal(font) : font;
      if (mine !== turn || !open || (font && !real)) return;
      if (real && !real.system && !real.id.startsWith("pdf:")) {
        const style = nearestStyle(real, options.style?.().weight ?? 400, options.style?.().italic ?? false);
        await showFont(real, style.weight, style.italic, options.text());
      }
      if (mine !== turn || !open) return;
      await options.use(real);
      lacks = real ? await lackingLetters(real, options.style?.().weight ?? 400, options.style?.().italic ?? false, options.text()).catch(() => []) : [];
      if (mine !== turn || !open) return;
      if (real) used = real;
      wanted = null;
    } catch (err) {
      if (mine !== turn || !open) return;
      console.warn("[PDF Editor] Font failed:", err);
      failed = font?.family ?? "";
      wanted = null;
    }
    draw();
    if (see || failed) reveal();
  }
  let used: FontChoice | null = null;

  function mark() {
    for (const row of list.querySelectorAll<HTMLElement>(".r")) {
      const font = rows[Number(row.dataset.at)]?.[0];
      row.setAttribute("aria-selected", String(row.dataset.at === "keep" ? !(wanted ?? options.current()) : !!font && isCurrent(font)));
    }
  }

  function reveal() {
    const row = list.querySelector<HTMLElement>(".fail") ?? list.querySelector<HTMLElement>("[aria-selected=true]");
    if (!row) return;
    const last = row.nextElementSibling?.classList.contains("wts") ? row.nextElementSibling as HTMLElement : row;
    const from = row.offsetTop, to = last.offsetTop + last.offsetHeight;
    if (from < list.scrollTop + 34) list.scrollTop = from - 44;
    else if (to > list.scrollTop + list.clientHeight) list.scrollTop = to - list.clientHeight + 12;
  }

  async function findLocal() {
    try {
      const all: any[] = await (window as any).queryLocalFonts(), families = new Map<string, any[]>();
      for (const font of all) families.set(font.family, [...families.get(font.family) ?? [], font]);
      if (!families.size) throw new Error("none");
      local = [...families].map(([family, fonts]) => ({ family, fonts }));
      problem = "";
    } catch { problem = "Your browser didn’t give access to the fonts on this computer."; }
    draw();
    if (problem) list.scrollTop = 0;
  }

  async function readLocal(font: FontChoice): Promise<FontChoice | null> {
    const found = local?.find(f => `local:${f.family}` === font.id);
    let own: FontChoice | null = null, message = "";
    for (const face of found?.fonts ?? []) {
      try { own = await addOwnFont(new Uint8Array(await (await face.blob()).arrayBuffer()), face.fullName); } catch (err: any) { message = err.message; }
    }
    if (!own) { problem = message || `${font.family} couldn’t be read.`; wanted = null; draw(); list.scrollTop = 0; }
    return own;
  }

  file.addEventListener("change", async () => {
    const files = [...file.files ?? []];
    file.value = "";
    let last: FontChoice | null = null;
    problem = "";
    for (const f of files) {
      try { last = await addOwnFont(new Uint8Array(await f.arrayBuffer()), f.name); } catch (err: any) { problem = err.message; }
    }
    query = input.value = "";
    setKind("");
    draw();
    list.scrollTop = 0;
    if (last) void choose(last, true);
  });

  function setKind(next: string) {
    kind = next;
    for (const b of place.querySelectorAll<HTMLElement>("[data-kind]")) { b.setAttribute("aria-checked", String(b.dataset.kind === kind)); b.tabIndex = b.dataset.kind === kind ? 0 : -1; }
    shown = 0;
    list.scrollTop = 0;
  }

  function finish(keep: boolean) {
    if (keep && used) rememberFont(used);
    options.done(keep);
  }

  const click = (e: MouseEvent) => {
    const target = e.target as HTMLElement, act = target.closest<HTMLElement>("[data-list]"), at = target.closest<HTMLElement>("[data-at]")?.dataset.at;
    const kindOf = target.closest<HTMLElement>("[data-kind]"), weight = target.closest<HTMLElement>("[data-weight]")?.dataset.weight;
    if (act && act.dataset.list !== "again") {
      ({ back: () => finish(false), ok: () => finish(true), file: () => file.click(), more: () => { more = true; draw(); }, local: () => void findLocal(), save: () => { finish(true); options.save(); } })[act.dataset.list as "back"]?.();
    } else if (kindOf) { setKind(kindOf.dataset.kind!); draw(); }
    else if (weight || target.closest("[data-italic]")) {
      const now = options.style!();
      options.setStyle!(weight ? Number(weight) : now.weight, weight ? now.italic : !now.italic);
      draw();
    } else if (at === "keep") void choose(null);
    else if (at !== undefined) void choose(rows[Number(at)][0]);
  };
  place.addEventListener("click", click);

  let pause = 0;
  const keys = (e: KeyboardEvent) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); finish(false); return; }
    if (!(e.target as HTMLElement).matches(".find input, .r")) return;
    const step = { ArrowDown: 1, ArrowUp: -1, PageDown: 8, PageUp: -8 }[e.key], first = options.keep && !query && !kind ? -1 : 0;
    const at = rows.findIndex(([f]) => isCurrent(f)), now = at < 0 && first < 0 && !(wanted ?? options.current()) ? -1 : at;
    if (step && rows.length) {
      e.preventDefault();
      const to = now < first || (now < 0 && !first) ? 0 : Math.max(first, Math.min(rows.length - 1, now + step)), font = to < 0 ? null : rows[to][0];
      wanted = font?.family ?? "";
      while (to >= shown && shown < rows.length) grow();
      mark();
      reveal();
      clearTimeout(pause);
      pause = window.setTimeout(() => void choose(font, true), 160);
    } else if (e.key === "Enter") {
      e.preventDefault();
      clearTimeout(pause);
      const font = wanted !== null ? rows.find(([f]) => f.family === wanted)?.[0] : query && !rows.some(([f]) => isCurrent(f)) ? rows[0]?.[0] : undefined;
      if (font) void choose(font).then(() => { if (open && !failed) finish(true); }); else finish(true);
    }
  };
  place.addEventListener("keydown", keys);
  input.addEventListener("input", () => { query = input.value; shown = 0; list.scrollTop = 0; draw(); });

  const load = () => loadLibrary().then(() => { problem = ""; draw(); reveal(); }, err => {
    problem = `${err.message} Fonts from this device and those already downloaded still work.`;
    draw();
  });
  draw();
  void load();
  reveal();
  const focus = () => { reveal(); if (!phone.matches) input.focus({ preventScroll: true }); };
  focus();

  return {
    refresh: draw, focus,
    close() {
      open = false;
      clearTimeout(pause);
      watch.disconnect();
      place.removeEventListener("click", click);
      place.removeEventListener("keydown", keys);
    },
  };
}
