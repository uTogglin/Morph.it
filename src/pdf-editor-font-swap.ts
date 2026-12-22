/**
 * "Replace fonts" in the PDF editor: which fonts the document has, what each becomes, a preview on the
 * pages themselves, and the change of the whole document. How text is set in another font is in pdf-font-replace.ts.
 */
import type { PDFDocumentProxy } from "pdfjs-dist";
import type { PDFDocument } from "pdf-lib";
import { openFontList, rememberFont, type FontList } from "./pdf-editor-font-list.ts";
import { esc, formatRange, icon, keepFocus, phone, radioKeys, switchHtml } from "./pdf-editor-ui.ts";
import { loadLibrary, nearestStyle, showFont, similarFonts, styleName, type FontChoice } from "./pdf-fonts.ts";
import type { FamilyUse, FontJob, FontPlan, RewriteCount, Survey } from "./pdf-font-replace.ts";
import { parsePageRange } from "./pdf-pages.ts";
import type { Page, Source } from "./pdf-editor-pages.ts";

export interface SwapHost {
  /** The column it is shown in */
  place: HTMLElement;
  /** Holds the switch between before and after */
  compare: HTMLElement;
  sources: () => Source[];
  pages: () => Page[];
  currentId: () => number;
  openSource: (source: number) => Promise<PDFDocumentProxy>;
  /** Draw the pages again if their preview has changed. */
  redraw: () => void;
  /** Put changed documents in place as one undo step. */
  replace: (changed: Map<number, Source | number>, message: string) => Promise<void>;
  /** True while pages must not change. False when that isn't possible now. */
  busy: (on: boolean) => boolean;
  /** Name under which the browser knows a font of the PDF */
  cssOf: (family: string) => string;
  /** Point at the text in one of these families. */
  point: (families: string[], pages: number[]) => void;
  save: () => void;
  undo: () => void;
  /** The column was opened, closed, or has something to decide. */
  changed: () => void;
}

type Family = FamilyUse & { count: number; at: number[] };
const pagesText = (pages: number[]) => `${pages.length > 1 ? "pages" : "page"} ${formatRange(pages.map(p => p - 1))}`;
const share = (part: number) => part >= 0.995 ? "All" : part < 0.01 ? "Under 1%" : `${Math.round(part * 100)}%`;

export function initFontSwap(host: SwapHost) {
  const { place } = host;
  let replacer: typeof import("./pdf-font-replace.ts") | null = null;
  let open = false, work: AbortController | null = null, working: { message: string; part: number | null } | null = null;
  /** The original documents, only while this is open */
  const docs = new Map<number, PDFDocument>();
  /** By original source; what a file contains doesn't change */
  const surveys = new Map<number, Survey>();
  const ready = new Map<number, FontJob["ready"]>();
  let families: Family[] = [];
  /** What was chosen and not applied yet */
  let choices = new Map<string, FontChoice>();
  let mode: "each" | "one" = "each", scope: "all" | "this" | "some" = "all", range = "", keepLengths = true, before = false;
  let reading = "", problem = "", note = "";
  let done: { fonts: number; pages: number[]; more: string } | null = null;
  let list: FontList | null = null;

  const origin = (source: number) => host.sources()[source]?.fonts?.origin ?? source;
  const planOf = (source: number): FontPlan => host.sources()[source]?.fonts?.plan ?? new Map();
  const text = () => families.filter(f => !f.skip);
  /** Original sources of the pages in the document that hold text of their own */
  const used = () => [...new Set(host.pages().filter(p => !host.sources()[p.source].made).map(p => origin(p.source)))];
  const original = () => host.pages().every(p => host.sources()[p.source].fonts === undefined);

  function chosenPages(): Set<number> {
    const pages = host.pages();
    if (scope === "this") return new Set([host.currentId()]);
    if (scope === "some") return new Set(parsePageRange(range, pages.length).map(i => pages[i].id));
    return new Set(pages.map(p => p.id));
  }
  const scopeProblem = () => { try { chosenPages(); return ""; } catch (err: any) { return err.message as string; } };

  /** The replacements of a source with these choices added; null takes one back. */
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

  // ── Reading what is there ──
  async function read() {
    if (work) return;
    work = new AbortController();
    const { signal } = work;
    problem = "";
    reading = "Reading the fonts…";
    draw();
    try {
      const { loadSource } = await import("./pdf-pages.ts");
      replacer ??= await import("./pdf-font-replace.ts");
      void loadLibrary().catch(() => {});
      for (const source of used()) {
        const { bytes, name } = host.sources()[source];
        if (!docs.has(source)) docs.set(source, await loadSource(bytes, name));
        if (!surveys.has(source)) surveys.set(source, await replacer.surveyFonts(docs.get(source)!, (page, total) => {
          if (total <= 20) return;
          reading = `Reading the fonts… page ${page} of ${total}`;
          const shown = place.querySelector(".fbody .rest");
          if (shown) shown.textContent = reading;
        }, signal));
        signal.throwIfAborted();
      }
      await loadLibrary().catch(() => {});
      if (!open) return;
      collect();
    } catch (err: any) {
      if (signal.aborted) return;
      console.warn("[PDF Editor] Could not read the fonts:", err);
      problem = err?.message || "The fonts of this PDF couldn’t be read.";
    } finally {
      work = null;
      reading = "";
      if (open) { draw(); if (choices.size) host.redraw(); }
    }
  }

  function collect() {
    const all = new Map<string, Family>();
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

  /** The font a family already was replaced with, on this page or anywhere */
  function applied(key: string): FontChoice | null {
    const pages = host.pages(), at = (p: Page) => planOf(p.source).get(p.index)?.get(key);
    const current = pages.find(p => p.id === host.currentId());
    return (current && at(current)) ?? pages.map(at).find(Boolean) ?? null;
  }

  // ── What is shown ──
  const look = (font: FontChoice) => {
    const { weight, italic } = nearestStyle(font, 400, false);
    void showFont(font, weight, italic).catch(() => { /* its name stays in the plain look */ });
    return `style="font-family:'${esc(font.family)}'"`;
  };
  const drop = (key: string, font: FontChoice | null, name: string) => `<button type="button" class="st-b fnt${font ? " on" : ""}" data-swap="pick" data-key="${esc(key)}" aria-label="${esc(name)}: ${font ? `becomes ${esc(font.family)}` : "stays as it is"}. Change"><span ${font ? look(font) : 'class="kk"'}>${font ? esc(font.family) : key ? "Keep as it is" : "Choose a font"}</span>${icon("chev")}</button>`;
  const suggest = (key: string, near: { font: FontChoice; exact: boolean }[], name: string) => near.length ? `<div class="sug"><i>${key ? "Similar" : "Try"}</i>${near.map(({ font, exact }) =>
    `<button type="button" data-swap="set" data-key="${esc(key)}" data-id="${esc(font.id)}" ${look(font)}${exact ? ` title="As wide as ${esc(name)}, letter for letter"` : ""}>${esc(font.family.replace(/ \d$/, ""))}</button>`).join("")}</div>` : "";

  /** What the new font of a family can't do, once a preview has looked into it */
  const lacking = new Map<string, string>();
  async function lookInto(source: number, key: string, font: FontChoice) {
    const job = jobFor(source, new Map()), found = await job.ready.get(replacer!.readyId(job, key, font));
    if (!found) return;
    const parts = found.substitutes.map(({ wanted, used }) => `<span>${esc(font.family)} has no ${styleName(wanted).toLowerCase()}, so ${styleName(used).toLowerCase()} is used.</span>`);
    if (found.missing.size) {
      const chars = [...found.missing.keys()], count = [...found.missing.values()].reduce((a, b) => a + b, 0), one = chars.length === 1;
      parts.unshift(`<span class="wn">${icon("warn")}<span>${esc(font.family)} has no ${esc(chars.slice(0, 6).join(" "))}${chars.length > 6 ? " …" : ""}, used ${count === 1 ? "once" : `${count} times`} here. Words with ${one ? "it" : "them"} keep the old look.</span></span>`);
    }
    lacking.set(`${key} ${font.id}`, parts.join(""));
  }

  function row(family: Family, total: number) {
    const { key, name } = family, now = choices.get(key) ?? null, was = applied(key), shown = now ?? was, css = host.cssOf(name);
    const styles = [...family.styles.values()].sort((a, b) => a.weight - b.weight || Number(a.italic) - Number(b.italic)).map(styleName);
    const near = similarFonts(name, family.kind).filter(({ font }) => font.id !== shown?.id);
    const part = share(family.count / total);
    return `<div class="fr" role="group" aria-label="${esc(name)}"><button type="button" class="old" data-swap="point" data-key="${esc(key)}" title="Show it on the page"><b${css ? ` style="font-family:'${css}'"` : ""}>${esc(name)}</b><small>${styles.join(", ")}</small><small>${part} of the text, ${pagesText(family.at)}</small></button>` +
      `<span class="arw${shown ? " on" : ""}">${icon("to")}</span><div>${drop(key, shown, name)}` +
      (now ? `<div class="sug"><button type="button" class="un" data-swap="clear" data-key="${esc(key)}">Keep ${esc(was?.family ?? name)}</button></div>`
        : was ? `<div class="sug"><button type="button" class="un" data-swap="back" data-key="${esc(key)}">Put ${esc(name)} back</button></div>` : suggest(key, near, name)) +
      `</div><div class="fnotes">${(shown && lacking.get(`${key} ${shown.id}`)) ?? ""}</div></div>`;
  }

  function body(): string {
    if (reading) return `<p class="rest" role="status">${reading}</p>`;
    if (problem) return `<p class="rest" role="alert">${esc(problem)}</p>`;
    const all = text(), total = all.reduce((n, f) => n + f.count, 0);
    if (!all.length) return `<p class="rest">${families.length ? "The fonts in this PDF can’t be replaced: they are symbols, formulas or can’t be read." : "There is no text here. Scanned pages are pictures, so they have no fonts."}</p>`;
    let html = done ? `<div class="dn" role="status"><span class="tick">${icon("ok")}</span><div><span><b>${done.fonts === 1 ? "1 font" : `${done.fonts} fonts`} replaced</b>${done.pages.length ? ` on ${pagesText(done.pages)}` : ""}</span><button type="button" class="lk" data-swap="undo">Undo</button></div></div>${done.more ? `<p class="rest">${esc(done.more)}</p>` : ""}` : "";
    if (note) html += `<p class="rest" role="status">${esc(note)}</p>`;
    if (mode === "one") {
      const set = all.map(f => choices.get(f.key)), one = set[0] && set.every(f => f?.id === set[0]!.id) ? set[0] : null;
      const near = [...new Map([...similarFonts("Inter", "sans-serif"), ...similarFonts(all[0].name, all[0].kind)].map(n => [n.font.id, { font: n.font, exact: false }])).values()].slice(0, 2);
      const notes = one ? [...new Set(all.map(f => lacking.get(`${f.key} ${one.id}`)).filter(Boolean))].join("") : "";
      html += `<div class="fr first"><div class="old">${all.slice(0, 4).map(f => { const css = host.cssOf(f.name); return `<b${css ? ` style="font-family:'${css}'"` : ""}>${esc(f.name)}</b>`; }).join("")}${all.length > 4 ? `<small>and ${all.length - 4} more</small>` : ""}</div><span class="arw${one ? " on" : ""}">${icon("to")}</span>` +
        `<div>${drop("", one, "One font for everything")}${one ? '<div class="sug"><button type="button" class="un" data-swap="clear" data-key="">Clear</button></div>' : suggest("", near, "")}</div><div class="fnotes">${notes}</div></div><p class="rest">Bold stays bold and italic stays italic.</p>`;
    } else html += `<div class="fr fh"><span>In this PDF</span><span></span><span>Becomes</span></div>${all.map(f => row(f, total)).join("")}`;
    const left = leftAlone();
    if (left) html += `<p class="rest">Left as they are: ${esc(left)}.</p>`;
    return html;
  }

  /** What can't change its font */
  function leftAlone(): string {
    const skipped = [["symbols", "symbols"], ["formulas", "formulas"], ["unreadable", "can’t be read"]].flatMap(([why, name]) => {
      const names = [...new Set(families.filter(f => f.skip === why).map(f => f.name))];
      return names.length ? [`${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""} (${name})`] : [];
    });
    const bare = host.pages().flatMap((p, i) => !host.sources()[p.source].made && surveys.get(origin(p.source))?.bare.includes(p.index) ? [i + 1] : []);
    const form = used().some(s => docs.get(s)?.catalog.AcroForm());
    return [...skipped, ...(form ? ["form fields"] : []), ...(bare.length ? [`${pagesText(bare)} (no text, such as a scan)`] : [])].join(", ");
  }

  function settingsHtml(): string {
    const at = (value: typeof scope, name: string) => `<button type="button" class="st-b" role="radio" data-scope="${value}" aria-checked="${scope === value}" tabindex="${scope === value ? 0 : -1}"><b>${name}</b></button>`;
    return `<div class="fopt"><div class="pgr"><span id="pde-scope">Pages</span><div class="st-pick" style="--n:3" role="radiogroup" aria-labelledby="pde-scope">${at("all", "All")}${at("this", "This one")}${at("some", "Choose")}</div></div>` +
      (scope === "some" ? `<div class="st-key"><input type="text" data-range value="${esc(range)}" placeholder="1-3, 5" aria-label="Pages to change" autocomplete="off"></div><p class="wrong" role="alert" ${range && scopeProblem() ? "" : "hidden"}>${esc(range ? scopeProblem() : "")}</p>` : "") +
      `<div class="st-row"><div><b>Keep line lengths</b><p>${keepLengths ? "Wider text is made to fit its old line." : "Lines may run longer than before."}</p></div>${switchHtml("Keep line lengths", keepLengths, 'data-swap="lengths"')}</div></div>`;
  }

  function foot(): string {
    if (working) return `<div class="wk" role="status"><div><b>Replacing fonts</b><span>${esc(working.message)}</span></div><div class="bar${working.part === null ? " unknown" : ""}" role="progressbar" aria-label="Replacing fonts"><i style="--v:${(working.part ?? 0) * 100}%"></i></div><div class="fa"><button type="button" class="st-b" data-swap="stop">Cancel</button></div></div>`;
    const n = choices.size;
    return (!n && !original() ? `<button type="button" class="st-b wide back0" data-swap="all-back">${icon("undo")}Put the original fonts back</button>` : "") +
      `<div class="fa">${n ? `<button type="button" class="st-b save" data-swap="save">Save PDF</button><button type="button" class="go" data-swap="apply"${scopeProblem() ? " disabled" : ""}>Replace ${n === 1 ? "1 font" : `${n} fonts`}</button>` : '<button type="button" class="go save" data-swap="save">Save PDF</button>'}</div>`;
  }

  const compareHtml = () => choices.size && !working ? `<div class="ba" role="radiogroup" aria-label="Compare" title="Hold Before for a quick look"><button type="button" role="radio" data-before="1" aria-checked="${before}" tabindex="${before ? 0 : -1}">Before</button><button type="button" role="radio" data-before="0" aria-checked="${!before}" tabindex="${before ? -1 : 0}">After</button></div>` : "";

  function draw() {
    if (!open) return;
    host.compare.innerHTML = phone.matches ? "" : compareHtml();
    host.changed();
    if (list) return;
    const top = place.querySelector(".fbody")?.scrollTop ?? 0, small = phone.matches, usable = !!text().length && !reading && !problem;
    keepFocus(place, () => {
      place.className = working ? "busy" : "";
      const tab = (value: typeof mode, name: string) => `<button type="button" class="st-b" role="radio" data-mode="${value}" aria-checked="${mode === value}" tabindex="${mode === value ? 0 : -1}"><b>${name}</b></button>`;
      place.innerHTML = `<header><button type="button" class="ib" data-swap="close" aria-label="Back to the tools">${icon("left")}</button><h2 tabindex="-1">Replace fonts</h2>${small ? compareHtml() : ""}</header>` +
        (usable && text().length > 1 ? `<div class="st-pick md" style="--n:2" role="radiogroup" aria-label="How to replace">${tab("each", "Font by font")}${tab("one", "One for everything")}</div>` : "") +
        `<div class="fbody">${body()}${usable && small && choices.size ? settingsHtml() : ""}</div>` +
        `<div class="ffoot">${usable && !small && !working && (choices.size || original()) ? settingsHtml() : ""}${usable ? foot() : ""}</div>`;
      if (working) for (const b of place.querySelectorAll<HTMLButtonElement>(".md button, .fbody button, header .ib")) b.disabled = true;
    });
    const area = place.querySelector(".fbody");
    if (area) area.scrollTop = top;
  }

  // ── Preview ──
  const previews = new Map<string, Promise<PDFDocumentProxy>>();
  /** What a page looks like with the fonts chosen now, or "" when that is how it is */
  function previewKey(page: Page): string {
    if (!open || before || !choices.size || !replacer || host.sources()[page.source].made) return "";
    const source = origin(page.source), survey = surveys.get(source);
    if (!docs.has(source) || !survey) return "";
    try { if (!chosenPages().has(page.id)) return ""; } catch { return ""; }
    if (!survey.families.some(f => choices.has(f.key) && f.pages.has(page.index))) return "";
    const fonts = nextPlan(source, choices, new Set([page.id])).get(page.index) ?? new Map<string, FontChoice>();
    return `${source} ${page.index} ${keepLengths} ${[...fonts].map(([k, f]) => `${k}>${f.id}`).join()}`;
  }

  async function preview(page: Page): Promise<any | null> {
    const key = previewKey(page);
    if (!key || !replacer) return null;
    const source = origin(page.source), fonts = nextPlan(source, choices, new Set([page.id])).get(page.index) ?? new Map<string, FontChoice>();
    let made = previews.get(key);
    if (!made) {
      made = (async () => {
        const { bytes } = await replacer!.previewPage(docs.get(source)!, page.index, jobFor(source, new Map([[page.index, fonts]])));
        const { openPdf } = await import("./utils/pdfjs.ts");
        return openPdf(bytes);
      })();
      previews.set(key, made);
      for (const [old, doc] of previews) {
        if (previews.size <= 8) break;
        previews.delete(old);
        void doc.then(d => d.loadingTask.destroy(), () => {});
      }
    }
    try {
      const doc = await made;
      let news = false;
      for (const [k, font] of fonts) if (!lacking.has(`${k} ${font.id}`)) { await lookInto(source, k, font); news = true; }
      if (news || problem) { problem = ""; draw(); }
      return await doc.getPage(1);
    } catch (err: any) {
      previews.delete(key);
      console.warn("[PDF Editor] Font preview failed:", err);
      note = `The preview couldn’t be made. ${err?.message ?? ""}`;
      draw();
      return null;
    }
  }

  function dropPreviews() {
    for (const doc of previews.values()) void doc.then(d => d.loadingTask.destroy(), () => {});
    previews.clear();
  }

  let timer = 0;
  /** Something about the choice is different. */
  function update() {
    note = "";
    if (choices.size) done = null; else before = false;
    draw();
    clearTimeout(timer);
    timer = window.setTimeout(host.redraw, 120);
  }

  // ── Applying ──
  /** False when it was stopped or failed */
  async function run(put: Map<string, FontChoice | null>, everywhere = false): Promise<boolean> {
    if (work || !replacer) return false;
    const back = [...put.values()].every(f => !f);
    let on: Set<number>;
    try { on = everywhere ? new Set(host.pages().map(p => p.id)) : chosenPages(); } catch { return false; }
    if (!host.busy(true)) return false;
    work = new AbortController();
    const { signal } = work;
    before = false;
    note = "";
    const progress = (message: string) => {
      const [, page, total] = /(\d+) of (\d+)/.exec(message) ?? [];
      // Every page is changed, and then checked
      const part = page ? (Number(page) / Number(total) + (message.startsWith("Checking") ? 1 : 0)) / 2 : null;
      working = { message: page ? `${message.startsWith("Checking") ? "Checking page" : "Page"} ${page} of ${total}` : message, part };
      draw();
    };
    progress("Getting ready…");
    try {
      const changes: Parameters<SwapHost["replace"]>[0] = new Map();
      const total: RewriteCount = { changed: 0, kept: 0, formulas: 0 }, same: number[] = [];
      for (const source of used()) {
        const plan = nextPlan(source, put, on);
        const now = host.pages().filter(p => origin(p.source) === source).map(p => p.source);
        if (!plan.size) {
          if (now.some(s => s !== source)) for (const s of new Set(now)) changes.set(s, source);
          continue;
        }
        const job = { ...jobFor(source, plan), onProgress: progress, signal };
        const { bytes, kept, count } = await replacer.replaceFonts(host.sources()[source].bytes, await host.openSource(source), job);
        for (const index of kept) plan.delete(index);
        total.changed += count.changed;
        total.kept += count.kept;
        same.push(...host.pages().flatMap((p, i) => origin(p.source) === source && kept.includes(p.index) ? [i + 1] : []));
        const next: Source = { ...host.sources()[source], bytes, fonts: { origin: source, plan } };
        for (const s of new Set(now)) changes.set(s, next);
      }
      signal.throwIfAborted();
      const keys = new Set(put.keys());
      const pages = host.pages().flatMap((p, i) => on.has(p.id) && !same.includes(i + 1) && surveys.get(origin(p.source))?.families.some(f => keys.has(f.key) && !f.skip && f.pages.has(p.index)) ? [i + 1] : []);
      const more = [
        total.kept && !back ? `${total.kept} letters keep their look because the new font lacks something in their word or it wouldn’t fit.` : "",
        same.length ? `On ${pagesText(same)} the text couldn’t be changed safely, so it is as before.` : "",
      ].filter(Boolean).join(" ");
      for (const font of new Set(put.values())) if (font) rememberFont(font);
      const names = text().filter(f => keys.has(f.key)).map(f => f.name);
      const message = back ? names.length === 1 && !everywhere ? `${names[0]} is back.` : "The original fonts are back." : `Fonts changed.${more ? ` ${more}` : ""}`;
      choices = new Map();
      mode = "each";
      await host.replace(changes, message);
      dropPreviews();
      done = back ? null : { fonts: put.size, pages, more };
      return true;
    } catch (err: any) {
      if (signal.aborted) note = "Stopped. Nothing was changed.";
      else {
        console.error("[PDF Editor] Replacing fonts failed:", err);
        note = `Nothing was changed. ${err?.message || "The fonts couldn’t be replaced."}`;
      }
      return false;
    } finally {
      host.busy(false);
      work = null;
      working = null;
      draw();
      host.redraw();
    }
  }

  // ── Controls ──
  function pick(key: string) {
    const family = text().find(f => f.key === key), was = new Map(choices), keys = key ? [key] : text().map(f => f.key);
    list = openFontList(place, {
      title: family ? `${esc(family.name)} becomes` : "One font for everything",
      keep: family?.name, exact: family && similarFonts(family.name, family.kind).filter(n => n.exact).map(n => n.font.family),
      filesOnly: true,
      current: () => choices.get(keys[0])?.family ?? (key ? applied(key)?.family ?? "" : ""),
      text: () => text().filter(f => keys.includes(f.key)).flatMap(f => [...f.styles.values()].flatMap(s => [...s.chars.keys()])).join(""),
      use: font => {
        for (const k of keys) if (font) choices.set(k, font); else choices.delete(k);
        update();
      },
      done: leaveList = keep => {
        if (!keep) choices = was;
        closeList();
        update();
        place.querySelector<HTMLElement>(`[data-swap=pick][data-key="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
      },
      save: host.save,
    });
    place.className = "";
    host.changed();
  }
  let leaveList = (_keep: boolean) => {};
  function closeList() { list?.close(); list = null; }

  place.addEventListener("click", e => {
    if (!open || list) return;
    const target = (e.target as HTMLElement).closest<HTMLElement>("[data-swap], [data-mode], [data-scope]");
    if (!target) return;
    const { swap, key = "", id } = target.dataset;
    if (target.dataset.mode) { mode = target.dataset.mode as typeof mode; choices = new Map(); update(); return; }
    if (target.dataset.scope) {
      scope = target.dataset.scope as typeof scope;
      if (scope === "some" && !range) range = String(host.pages().findIndex(p => p.id === host.currentId()) + 1);
      update();
      if (scope === "some") place.querySelector<HTMLInputElement>("[data-range]")?.select();
      return;
    }
    const keys = key ? [key] : text().map(f => f.key);
    ({
      close: () => shut(), stop: () => work?.abort(), save: () => host.save(), undo: () => host.undo(), pick: () => pick(key),
      apply: () => void run(choices), "all-back": () => void run(new Map(families.map(f => [f.key, null])), true), back: () => void run(new Map([[key, null]]), true),
      lengths: () => { keepLengths = !keepLengths; update(); },
      clear: () => { keys.forEach(k => choices.delete(k)); update(); },
      set: () => {
        const font = similarFontsById(id!);
        if (font) { keys.forEach(k => choices.set(k, font)); update(); }
      },
      point: () => { const f = families.find(f => f.key === key)!; host.point([f.name, applied(key)?.family ?? "", choices.get(key)?.family ?? ""].filter(Boolean), f.at); },
    } as Record<string, () => void>)[swap!]?.();
  });
  const similarFontsById = (id: string) => [...similarFonts("Inter", "sans-serif"), ...text().flatMap(f => similarFonts(f.name, f.kind))].find(n => n.font.id === id)?.font;

  place.addEventListener("input", e => {
    const input = e.target as HTMLInputElement;
    if (list || input.dataset.range === undefined) return;
    range = input.value;
    update();
  });
  place.addEventListener("keydown", e => {
    if (!open || list || e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    escape();
  });
  radioKeys(place);

  /* A click on Before stays, holding it is a quick look */
  function compare(e: PointerEvent) {
    const button = (e.target as HTMLElement).closest<HTMLElement>("[data-before]");
    if (!button || !open) return;
    const on = button.dataset.before === "1", from = !before && on ? Date.now() : 0;
    setBefore(on);
    if (from) window.addEventListener("pointerup", () => { if (Date.now() - from > 450) setBefore(false); }, { once: true });
  }
  function setBefore(on: boolean) {
    if (before === on) return;
    before = on;
    for (const b of document.querySelectorAll<HTMLElement>("#pdf-editor-page [data-before]")) { b.setAttribute("aria-checked", String((b.dataset.before === "1") === on)); b.tabIndex = (b.dataset.before === "1") === on ? 0 : -1; }
    host.redraw();
  }
  for (const el of [host.compare, place]) {
    el.addEventListener("pointerdown", compare);
    el.addEventListener("click", e => { const b = (e.target as HTMLElement).closest<HTMLElement>("[data-before]"); if (b && !e.detail) setBefore(b.dataset.before === "1"); });
  }
  radioKeys(host.compare);

  function show() {
    if (open) return;
    open = true;
    choices = new Map();
    mode = "each";
    scope = "all";
    before = false;
    done = null;
    note = problem = "";
    draw();
    place.querySelector<HTMLElement>("h2")?.focus({ preventScroll: true });
    void read();
  }

  function shut() {
    if (!open || working) return;
    closeList();
    open = false;
    work?.abort();
    docs.clear();
    choices = new Map();
    dropPreviews();
    host.compare.innerHTML = "";
    place.replaceChildren();
    host.changed();
    host.redraw();
  }

  function escape() { if (working) work?.abort(); else if (list) leaveList(false); else shut(); }

  return {
    show, shut, escape, previewKey, preview,
    isOpen: () => open,
    /** Choices that are only a preview so far */
    pending: () => open && choices.size > 0,
    choosing: () => !!list,
    working: () => !!working,
    /** Apply what is shown. False when that failed. */
    settle: async () => {
      if (!open || !choices.size) return true;
      closeList();
      return run(choices);
    },
    redraw: draw,
    /** Pages were added, removed, or undone. */
    pagesChanged() {
      if (!open || work) return;
      done = null;
      if (used().some(s => !surveys.has(s) || !docs.has(s))) void read(); else { collect(); draw(); }
    },
    /** Forget everything about the document. */
    reset() {
      working = null;
      work?.abort();
      shut();
      surveys.clear();
      ready.clear();
      lacking.clear();
      dropPreviews();
      range = "";
      keepLengths = true;
    },
  };
}
