/**
 * The settings: a panel beside the page, so that background and accent are judged on the real thing.
 * Appearance first, then the settings of the open tool, then the rest. Everything applies at once.
 * What is in it comes from items.ts. Open it with openSettings() in open.ts.
 */
import "./panel.css";
import { log } from "../app/log.ts";
import { state } from "../app/state.ts";
import { clearAllSiteData, clearModelCache, getCacheStats } from "../cached-fetch.ts";
import { icon, type Icon } from "../ui/icons.ts";
import { escapeHtml as esc, focusable, html } from "../ui/kit.ts";
import { look, onBackground, PRESETS, THEMES, type Theme } from "../ui/look.ts";
import { menuInfoOf } from "../ui/tools.ts";
import { SECTIONS, standardOf, type Item, type OptionGroup, type Section, type SectionId } from "./items.ts";
import { onSetting, settings, type SettingName } from "./store.ts";

type PageId = SectionId | "tools" | "log";
const ONLINE = '<em class="st-on">Online</em>';
const ITEMS = SECTIONS.flatMap(s => s.items);
const itemOf = (id: string) => ITEMS.find(i => i.id === id)!;
const sectionOf = (id: string) => SECTIONS.find(s => s.id === id)!;
const hintOf = (i: Item) => typeof i.hint === "function" ? i.hint() : i.hint ?? "";
const hasStandard = (i: Item) => i.type !== "storage" && i.type !== "reset";
const isShown = (i: Item) => !i.when || i.when();
const changedIn = (s: Section) => s.items.filter(i => hasStandard(i) && isShown(i) && !i.isDefault()).length;

/** The section of the open tool */
const here = () => SECTIONS.find(s => state.activeTool && s.tools?.includes(state.activeTool));
/** The settings under "For this page", and the section they are from if it has more */
function forThisPage(): { items: Item[]; more?: Section } {
  if (state.activeTool === "editor") return { items: [itemOf("aiDevice"), itemOf("cacheModels")] };
  const section = here() ?? sectionOf("convert");
  const top = section.items.filter(i => i.top);
  return { items: top.length ? top : section.items, more: top.length && top.length < section.items.length ? section : undefined };
}
const otherTools = () => SECTIONS.filter(s => s.tools && s !== here());

// ── One setting ──
const labelled = (i: Item) => `aria-labelledby="st-l-${i.id}"`;
const optionsOf = (i: Item) => (typeof i.options === "function" ? i.options() : i.options ?? []) as readonly (readonly [string, string, string?] | OptionGroup)[];
const buttons = (i: Item, look: string) => `<div class="st-${look}"${i.columns ? ` style="--n:${i.columns}"` : ""} role="radiogroup" ${labelled(i)}>` +
  (optionsOf(i) as readonly (readonly [string, string, string?])[]).map(([value, name, note]) =>
    `<button class="st-b" role="radio" data-v="${esc(value)}"><b>${esc(name)}</b>${note ? (note === "Online" ? ONLINE : `<span>${esc(note)}</span>`) : ""}${look === "list" ? "<i></i>" : ""}</button>`).join("") + "</div>";
const selectOptions = (i: Item) => optionsOf(i).map(o => {
  const one = ([value, name]: readonly [string, string, string?]) => `<option value="${esc(value)}">${esc(name)}</option>`;
  return "group" in o ? `<optgroup label="${esc(o.group)}">${o.options.map(one).join("")}</optgroup>` : one(o);
}).join("");
const stepper = (i: Item) => `<div class="st-num"><button data-step="-1" aria-label="Less">${icon("minus")}</button><label><input data-in inputmode="decimal" maxlength="6" ${labelled(i)}><span>${i.unit}</span></label><button data-step="1" aria-label="More">${icon("plus")}</button></div>`;
const LIMITS: [name: string, sizes: number[]][] = [["Discord", [10, 50, 500]], ["X (Twitter)", [15, 512]]];

const CONTROLS: Record<Exclude<Item["type"], "storage" | "reset">, (i: Item) => string> = {
  switch: i => `<button class="st-sw" role="switch" id="st-c-${i.id}" ${labelled(i)}><i></i></button>`,
  side: i => buttons(i, "side"),
  pick: i => buttons(i, "pick"),
  list: i => buttons(i, "list"),
  select: i => `<div class="st-sel"><select data-in ${labelled(i)}>${selectOptions(i)}</select>${icon("chev")}</div>`,
  number: stepper,
  size: i => `${stepper(i)}<div class="st-quick">${LIMITS.map(([name, sizes]) => `<div role="group" aria-label="${name} limits"><span>${name}</span>${sizes.map(mb =>
    `<button class="st-b" data-mb="${mb}" aria-label="${mb} MB, ${name}"><b>${mb}</b></button>`).join("")}</div>`).join("")}</div>`,
  range: i => `<input class="scale st-rate" data-in type="range" min="${i.min}" max="${i.max}" step="${i.step}" ${labelled(i)}><div class="st-ends" aria-hidden="true"><span>${i.min}x</span><span>${i.max}x</span></div>`,
  key: i => `<div class="st-key"><input data-in type="password" autocomplete="off" spellcheck="false" placeholder="Paste your key" ${labelled(i)}><button data-do="show" aria-pressed="false">Show</button></div><a class="st-link" href="${i.link![1]}" target="_blank" rel="noopener">${i.link![0]}</a>`,
  sides: () => `<div class="st-wh">${["Width", "Height"].map((name, n) => `<label><span>${name}</span><input data-wh="${n}" inputmode="numeric" maxlength="5" placeholder="Same"><span>px</span></label>`).join("")}</div>`,
};

function draw(i: Item, withGroup = true): string {
  if (i.type === "storage") return `<div class="st-it st-store" data-it="storage"><div class="st-lb"><h4>${i.label}</h4></div><p class="st-big" aria-live="polite">Counting…</p><div class="st-two"><button class="st-b" data-do="refresh"><b>Refresh</b></button><button class="st-b" data-do="clear" disabled><b>Clear downloaded files</b></button></div><p class="st-h" data-after>Your settings stay. AI models download again when you need them.</p></div>`;
  if (i.type === "reset") return `<div class="st-it st-reset" data-it="reset"><div class="st-lb"><h4>${i.label}</h4></div><p class="st-h">Puts every setting back to standard, deletes your saved colours, keys, recent files and downloaded files, and loads the page again.</p><div class="st-ask">${ASK}</div></div>`;
  const row = i.type === "switch" || i.type === "side" || i.type === "number";
  return `${withGroup && i.group ? `<h3 class="st-g">${i.group}</h3>` : ""}<div class="st-it ${row ? "st-row" : ""}" data-it="${i.id}"><div class="st-t"><div class="st-lb"><label id="st-l-${i.id}"${i.type === "switch" ? ` for="st-c-${i.id}"` : ""}>${i.label}</label>${i.online ? ONLINE : ""}${i.type === "range" ? "<output></output>" : ""}` +
    `<button class="st-undo" data-do="undo" aria-label="Put “${esc(i.label)}” back to standard" hidden>${icon("undo")}<span>${i.type === "switch" ? "Put back" : `Back to ${esc(standardOf(i))}`}</span></button></div>${i.hint || i.off ? '<p class="st-h" data-h></p>' : ""}</div>${CONTROLS[i.type](i)}</div>`;
}
const ASK = '<button class="st-b st-bad" data-do="ask"><b>Reset everything…</b></button>';

// ── Appearance ──
const BACKGROUNDS: Record<Theme, [name: string, colour: string]> = { black: ["Black", "#0b0b0c"], violet: ["Violet", "#2c2339"], light: ["Light", "#f3eefa"] };
type Hsv = [hue: number, strength: number, lightness: number];
let hsv: Hsv = [0, 0, 1];
const hexOf = ([h, s, v]: Hsv) => "#" + [5, 3, 1].map(n => {
  const k = (n + h / 60) % 6;
  return Math.round(255 * (v - v * s * Math.max(0, Math.min(k, 4 - k, 1)))).toString(16).padStart(2, "0");
}).join("");
function hsvOf(hex: string): Hsv {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255), max = Math.max(r, g, b), d = max - Math.min(r, g, b);
  const h = !d ? hsv[0] : max === r ? ((g - b) / d + 6) % 6 * 60 : max === g ? ((b - r) / d + 2) * 60 : ((r - g) / d + 4) * 60;
  return [h, max ? d / max : 0, max];
}
/** The colour picker is open, a colour is typed, a saved colour is about to be replaced */
let picking = false, typing = false, replacing = false;

const appearance = () => `<section class="st-look" aria-label="Appearance"><div class="st-it"><div class="st-lb"><h4 id="st-bg">Background</h4></div><div class="st-bgs" role="radiogroup" aria-labelledby="st-bg">${THEMES.map(t =>
    `<button role="radio" data-bg="${t}"><i style="--s:${BACKGROUNDS[t][1]}"></i>${BACKGROUNDS[t][0]}</button>`).join("")}</div></div>
  <div class="st-it"><div class="st-lb"><h4 id="st-ac">Accent colour</h4><span class="st-now" aria-live="polite"></span></div>
  <div class="st-dots" role="group" aria-labelledby="st-ac">${PRESETS.map(([name, c]) => `<button class="st-dot" data-c="${c}" aria-label="${name}" title="${name}"><i></i></button>`).join("")}<button class="st-b st-own" data-do="own" aria-expanded="false" aria-controls="st-pk"><i></i><b>Your own colour</b>${icon("chev")}</button>${[0, 1, 2].map(n => `<button class="st-dot" data-slot="${n}"><i></i></button>`).join("")}</div>
  <div id="st-pk" hidden><div class="st-area" tabindex="0" role="slider" aria-label="Strength and lightness. Arrow keys left and right for strength, up and down for lightness." aria-valuemin="0" aria-valuemax="100"><i></i></div><input class="st-hue" type="range" min="0" max="359" aria-label="Hue"><div class="st-hexr"><label class="st-hex"><i></i><span>Hex</span><input maxlength="7" spellcheck="false" autocomplete="off" aria-label="Hex colour"></label><button class="st-b" data-do="keep"><b>Save colour</b></button></div></div><p class="st-h st-say" role="status" hidden></p></div></section>`;

function showAppearance() {
  const box = body.querySelector<HTMLElement>(".st-look");
  if (!box) return;
  const now = look.accent, theme = look.theme, saved = look.saved, shown = (c: string) => onBackground(c, theme).colour;
  const preset = PRESETS.find(p => p[1] === now);
  for (const b of all("[data-bg]", box)) {
    const on = b.dataset.bg === theme;
    b.setAttribute("aria-checked", String(on));
    b.tabIndex = on ? 0 : -1;
    b.querySelector("i")!.style.setProperty("--a", onBackground(now, b.dataset.bg as Theme).colour);
  }
  for (const b of all("[data-c]", box)) {
    b.style.setProperty("--c", shown(b.dataset.c!));
    b.setAttribute("aria-pressed", String(b.dataset.c === now));
  }
  all("[data-slot]", box).forEach((b, n) => {
    const c = saved[n];
    b.classList.toggle("empty", !c);
    b.classList.toggle("swap", replacing);
    b.querySelector("i")!.innerHTML = c ? "" : icon("plus");
    if (c) b.style.setProperty("--c", shown(c));
    b.setAttribute("aria-pressed", String(!!c && !preset && c === now && !replacing));
    b.title = replacing ? `Replace saved colour ${n + 1}, ${c}` : c ? `Saved colour ${c}` : "Save the current colour here";
    b.setAttribute("aria-label", b.title);
  });
  const ownColour = box.querySelector<HTMLElement>(".st-own")!;
  ownColour.style.setProperty("--c", shown(now));
  ownColour.classList.toggle("on", !preset && !saved.includes(now));
  ownColour.setAttribute("aria-expanded", String(picking));
  box.querySelector<HTMLElement>("#st-pk")!.hidden = !picking;
  box.querySelector(".st-now")!.textContent = preset ? preset[0] : shown(now) !== now ? (theme === "light" ? "Darkened to stay readable" : "Lightened to stay readable") : now;
  const say = box.querySelector<HTMLElement>(".st-say")!;
  say.hidden = !replacing;
  say.textContent = "All three places are full. Choose the saved colour to replace.";
  if (!picking) return;
  if (hexOf(hsv) !== now) hsv = hsvOf(now);
  const [h, s, v] = hsv, area = box.querySelector<HTMLElement>(".st-area")!, point = area.querySelector("i")!;
  area.style.setProperty("--h", String(h));
  area.style.setProperty("--c", now);
  point.style.left = `${s * 100}%`;
  point.style.top = `${(1 - v) * 100}%`;
  area.setAttribute("aria-valuenow", String(Math.round(s * 100)));
  area.setAttribute("aria-valuetext", `Strength ${Math.round(s * 100)}%, lightness ${Math.round(v * 100)}%`);
  const hue = box.querySelector<HTMLInputElement>(".st-hue")!;
  hue.value = String(h);
  hue.style.setProperty("--h", String(h));
  const field = box.querySelector<HTMLElement>(".st-hex")!;
  if (!typing) field.querySelector("input")!.value = now;
  field.style.setProperty("--c", now);
  const keep = box.querySelector<HTMLButtonElement>("[data-do=keep]")!;
  keep.disabled = saved.includes(now);
  keep.querySelector("b")!.textContent = keep.disabled ? "Saved" : "Save colour";
}

// ── The panel ──
const panel = html(`<aside id="st" role="dialog" aria-modal="true" aria-labelledby="st-title" tabindex="-1" inert><header><button class="st-ic" data-do="back" aria-label="Back" hidden>${icon("back")}</button><h2 id="st-title" tabindex="-1">Settings</h2><label class="st-find">${icon("search")}<input type="text" placeholder="Search" aria-label="Search settings"><button data-do="wipe" hidden>Clear</button></label><button class="st-ic" data-do="close" aria-label="Close settings">${icon("x")}</button></header><div class="st-body"></div></aside>`);
document.body.append(panel);
const one = <T extends HTMLElement = HTMLElement>(query: string, el: HTMLElement = panel) => el.querySelector<T>(query);
const all = (query: string, el: HTMLElement = panel) => [...el.querySelectorAll<HTMLElement>(query)];
const body = one(".st-body")!, search = one<HTMLInputElement>(".st-find input")!, title = one("#st-title")!;
let path: PageId[] = [], isOpen = false, opener: HTMLElement | null = null;

const PROBLEM_WORDS = "problems error log warnings copy report";
const problems = () => `<button class="st-all st-prob" data-go="log">Problems<span>${log.entries.length || "None"}</span></button>`;
const problemPage = () => {
  const shown = log.entries.slice(-100).reverse();
  return `<section class="st-log"><p class="st-h">${shown.length ? "What went wrong since you opened this page. It stays on this device. If you report a problem, copy this along." : "Nothing has gone wrong since you opened this page."}</p>${shown.length
    ? `<div class="st-two"><button class="st-b" data-do="copylog"><b>Copy all</b></button><button class="st-b" data-do="clearlog"><b>Clear</b></button></div><ul>${shown.map(e => `<li><b class="${e.level === "error" ? "bad" : ""}">${e.level === "error" ? "Error" : "Warning"}</b><time>${e.time}</time><p>${esc(e.msg.length > 600 ? e.msg.slice(0, 600) + "…" : e.msg)}</p></li>`).join("")}</ul>${log.entries.length > shown.length ? `<p class="st-h">And ${log.entries.length - shown.length} older ones, which are copied too.</p>` : ""}` : ""}</section>`;
};
const way = (id: string, picture: Icon, name: string, about: string) => `<button class="st-b st-go" data-go="${id}">${icon(picture)}<span class="st-nm"><b>${name}</b><span>${about}</span></span><em class="st-ch" data-ch="${id}"></em>${icon("fwd")}</button>`;
const wayTo = (s: Section) => way(s.id, s.icon, s.name, s.about);

function start() {
  const { items, more } = forThisPage(), tool = state.activeTool && menuInfoOf(state.activeTool), others = otherTools();
  const general = SECTIONS.filter(s => !s.tools && !(items === s.items));
  return `${appearance()}<section aria-labelledby="st-here"><h3 class="st-g" id="st-here">For this page<span>${icon(tool ? tool.icon : "all")}${tool ? tool.name : "Home"}</span></h3>${items.map(i => draw(i, false)).join("")}` +
    `${more ? `<button class="st-b st-more" data-go="${more.id}"><b>All ${more.name} settings</b><em class="st-ch" data-ch="${more.id}"></em>${icon("fwd")}</button>` : ""}</section>` +
    `<section class="st-navs" aria-labelledby="st-rest"><h3 class="st-g" id="st-rest">Everything else</h3>${general.map(wayTo).join("")}${way("tools", "grid", "Other tools", `${others.slice(0, 2).map(s => s.name).join(", ")} and more`)}</section>${problems()}`;
}
const pageOf = (id: PageId) => id === "log" ? problemPage() : id === "tools" ? `<section class="st-navs">${otherTools().map(wayTo).join("")}</section>`
  : `<section>${sectionOf(id).items.map(i => draw(i)).join("")}<button class="st-all" data-do="undoall" hidden>${icon("undo")}Put all of these back to standard</button></section>`;

function results(query: string) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean), hit = (text: string) => words.every(w => text.toLowerCase().includes(w));
  const text = (i: Item, s: Section) => [i.label, hintOf(i), i.words, i.group, s.name, ...optionsOf(i).flatMap(o => "group" in o ? o.options.flat() : o)].join(" ");
  const found = SECTIONS.map(s => [s, s.items.filter(i => isShown(i) && hit(text(i, s)))] as const).filter(([, items]) => items.length);
  const looks = hit("background black violet light dark theme lights appearance") || hit("accent colour color purple blue green coral yellow pink red own hex saved appearance"), problem = hit(PROBLEM_WORDS);
  const count = found.reduce((sum, [, items]) => sum + items.length, 0) + +looks + +problem;
  return `<p class="st-h st-count" role="status">${count ? `${count} setting${count === 1 ? "" : "s"} found` : `Nothing matches “${esc(query)}”. Try a tool’s name, or a word like “download”.`}</p>` +
    `${looks ? `<h3 class="st-g">Appearance</h3>${appearance()}` : ""}${found.map(([s, items]) => `<section><h3 class="st-g"><button data-go="${s.id}">${s.name}${icon("fwd")}</button></h3>${items.map(i => draw(i, false)).join("")}</section>`).join("")}${problem ? problems() : ""}`;
}

/** Draws the page that is on top of the path. `from`: 1 slides it in from the right, -1 from the left. */
function show(from = 0) {
  const id = path.at(-1), query = search.value.trim();
  replacing = false;
  body.innerHTML = query && !id ? results(query) : id ? pageOf(id) : start();
  body.scrollTop = 0;
  title.textContent = !id ? "Settings" : id === "tools" ? "Other tools" : id === "log" ? "Problems" : sectionOf(id).name;
  one("[data-do=back]")!.hidden = !id;
  one(".st-find")!.hidden = !!id;
  one("[data-do=wipe]")!.hidden = !query;
  panel.classList.toggle("deep", !!id || !!query);
  if (from) {
    body.style.setProperty("--from", `${from * 28}px`);
    body.classList.remove("slide-in");
    void body.offsetWidth;
    body.classList.add("slide-in");
  }
  showValues();
  if (one("[data-it=storage]")) void countStorage();
}

// ── Values onto the screen ──
function showValues() {
  showAppearance();
  for (const el of all("[data-it]")) {
    const i = itemOf(el.dataset.it!);
    if (!hasStandard(i)) continue;
    const value = i.get(), off = i.off?.() ?? "";
    el.hidden = !isShown(i);
    el.classList.toggle("off", !!off);
    const hint = one("[data-h]", el);
    if (hint) { hint.textContent = off || hintOf(i); hint.hidden = !hint.textContent; }
    one(".st-undo", el)!.hidden = i.isDefault();
    one(".st-sw", el)?.setAttribute("aria-checked", String(value));
    const choices = all("[data-v]", el), any = choices.some(b => b.dataset.v === value);
    choices.forEach((b, n) => {
      const on = b.dataset.v === value;
      b.setAttribute("aria-checked", String(on));
      b.tabIndex = on || !any && n === 0 ? 0 : -1;
    });
    for (const b of all("[data-mb]", el)) b.setAttribute("aria-pressed", String(+b.dataset.mb! === value));
    const field = one<HTMLInputElement | HTMLSelectElement>("[data-in]", el);
    if (field instanceof HTMLSelectElement && typeof i.options === "function") {
      const options = selectOptions(i);
      if (field.dataset.options !== options) { field.innerHTML = options; field.dataset.options = options; }
    }
    // Not while something is typed into it
    if (field && (document.activeElement !== field || field.type !== "text" && field.type !== "password")) field.value = String(value);
    for (const b of all("[data-step]", el) as HTMLButtonElement[]) b.disabled = +b.dataset.step! < 0 ? +value <= i.min! : +value >= i.max!;
    if (i.type === "range") one("output", el)!.textContent = `${(+value).toFixed(1).replace(".0", "")}x`;
    if (i.type === "sides") {
      const sides = String(value).split("x");
      (all("[data-wh]", el) as HTMLInputElement[]).forEach((side, n) => {
        if (document.activeElement !== side) side.value = sides[n] ?? "";
        side.placeholder = settings.rescaleLock && sides[1 - n] ? "Follows" : "Same";
      });
    }
  }
  for (const el of all("[data-ch]")) {
    const n = el.dataset.ch === "tools" ? otherTools().reduce((sum, s) => sum + changedIn(s), 0) : changedIn(sectionOf(el.dataset.ch!));
    el.textContent = n ? `${n} changed` : "";
  }
  const undoAll = one("[data-do=undoall]");
  if (undoAll) undoAll.hidden = changedIn(sectionOf(path.at(-1)!)) < 2;
}
/** Wherever a setting is changed, the panel shows it. Several changes at once are drawn once. */
let due = false;
const update = () => {
  if (!isOpen || due) return;
  due = true;
  queueMicrotask(() => { due = false; showValues(); });
};
onSetting(Object.keys(settings) as SettingName[], update);
look.onChange(update);
log.onChange(() => {
  const count = isOpen && one(".st-prob span");
  if (count) count.textContent = String(log.entries.length || "None");
});

async function set(i: Item, value: string | number | boolean) {
  await i.set(value);
  // With "Keep proportions" only one side counts
  if (i.id === "rescaleLock" && value && settings.rescaleWidth && settings.rescaleHeight) settings.rescaleHeight = 0;
  update();
}

const sizeText = (bytes: number) => {
  const units = ["B", "KB", "MB", "GB"], n = Math.min(bytes ? Math.floor(Math.log(bytes) / Math.log(1024)) : 2, 3), value = bytes / 1024 ** n;
  return `${value && value < 10 ? value.toFixed(1) : Math.round(value)} ${units[n]}`;
};
async function countStorage(after?: string) {
  const { totalSize, fileCount } = await getCacheStats();
  const el = one("[data-it=storage]");
  if (!el) return;
  one(".st-big", el)!.innerHTML = fileCount ? `<b>${sizeText(totalSize)}</b> in ${fileCount} file${fileCount === 1 ? "" : "s"}` : "<b>0 MB</b> nothing stored";
  (one("[data-do=clear]", el) as HTMLButtonElement).disabled = !fileCount;
  if (after) one("[data-after]", el)!.textContent = after;
}
// Switching the models off deletes them, a moment later
onSetting("cacheModels", () => { if (isOpen) setTimeout(() => void countStorage(), 300); });

// ── Open and close ──
export function openPanel(section?: PageId, from: HTMLElement | null = null) {
  if (!isOpen) {
    isOpen = true;
    opener = from;
    toggle();
  }
  path = section ? [section] : [];
  search.value = "";
  picking = false;
  show();
  title.focus({ preventScroll: true });
}
function toggle() {
  panel.inert = !isOpen;
  panel.classList.toggle("open", isOpen);
  for (const el of document.body.children) if (el !== panel && el instanceof HTMLElement && !/SCRIPT|STYLE/.test(el.tagName)) el.inert = isOpen;
  for (const b of document.querySelectorAll(".setb")) b.setAttribute("aria-expanded", String(isOpen));
}
function close() {
  if (!isOpen) return;
  isOpen = false;
  toggle();
  (opener?.isConnected && opener !== document.body ? opener : document.querySelector<HTMLElement>(".setb"))?.focus({ preventScroll: true });
}
document.addEventListener("pointerdown", e => {
  if (isOpen && !panel.contains(e.target as Node)) { e.preventDefault(); close(); }
});

const ACTIONS: Record<string, (button: HTMLElement) => void> = {
  close,
  back() {
    const id = path.pop();
    show(-1);
    (one(`[data-go="${id}"]`) ?? title).focus();
  },
  wipe() { search.value = ""; show(); search.focus(); },
  undo(button) {
    const el = button.closest<HTMLElement>("[data-it]")!;
    itemOf(el.dataset.it!).reset();
    showValues();
    (one("[aria-checked=true], [role=switch], [data-in], [data-wh]", el) ?? panel).focus();
  },
  undoall() { for (const i of sectionOf(path.at(-1)!).items) if (hasStandard(i)) i.reset(); showValues(); title.focus(); },
  own() {
    picking = !picking;
    replacing = false;
    showAppearance();
    if (picking) one("#st-pk")!.scrollIntoView({ block: "nearest", behavior: "smooth" });
  },
  keep() {
    if (look.saved.length < 3) look.setSaved([...look.saved, look.accent]); else replacing = !replacing;
    showAppearance();
    if (replacing) one("[data-slot]")!.focus();
  },
  show(button) {
    const field = button.previousElementSibling as HTMLInputElement, hidden = field.type === "password";
    field.type = hidden ? "text" : "password";
    button.textContent = hidden ? "Hide" : "Show";
    button.setAttribute("aria-pressed", String(hidden));
  },
  refresh() { void countStorage("Counted again just now."); },
  async clear(button) {
    (button as HTMLButtonElement).disabled = true;
    await clearModelCache();
    await countStorage("Cleared. Your settings are still here.");
    one("[data-do=refresh]")?.focus();
  },
  ask(button) {
    button.parentElement!.innerHTML = '<p>Are you sure? This can’t be undone.</p><div class="st-two"><button class="st-b" data-do="no"><b>Keep everything</b></button><button class="st-b st-bad st-full" data-do="yes"><b>Yes, reset</b></button></div>';
    const no = one("[data-do=no]")!;
    no.focus();
    no.scrollIntoView({ block: "nearest" });
  },
  no(button) { button.closest(".st-ask")!.innerHTML = ASK; one("[data-do=ask]")!.focus(); },
  yes() { void clearAllSiteData(); },
  copylog(button) {
    navigator.clipboard.writeText(log.text).then(() => { button.innerHTML = '<b role="status">Copied</b>'; }, () => { button.innerHTML = "<b>Couldn’t copy</b>"; });
    setTimeout(() => { button.innerHTML = "<b>Copy all</b>"; }, 1600);
  },
  clearlog() { log.clear(); show(); title.focus(); },
};

panel.addEventListener("click", e => {
  const button = (e.target as HTMLElement).closest("button");
  if (!button) return;
  const d = button.dataset, el = button.closest<HTMLElement>("[data-it]"), i = el && itemOf(el.dataset.it!);
  if (d.do) ACTIONS[d.do](button);
  else if (d.go) { path.push(d.go as PageId); show(1); title.focus({ preventScroll: true }); }
  else if (d.bg) look.setTheme(d.bg as Theme);
  else if (d.c) { replacing = false; look.setAccent(d.c); }
  else if (d.slot) {
    const n = +d.slot, colour = look.saved[n];
    if (colour && !replacing) { look.setAccent(colour); return; }
    const saved = [...look.saved];
    if (colour) saved[n] = look.accent; else saved.push(look.accent);
    replacing = false;
    look.setSaved(saved);
  }
  else if (!i) return;
  else if (d.v !== undefined) void set(i, d.v);
  else if (d.mb) void set(i, +d.mb);
  else if (d.step) {
    // To the next full step
    const now = +i.get(), step = i.step!, next = (+d.step > 0 ? Math.floor(now / step) + 1 : Math.ceil(now / step) - 1) * step;
    void set(i, Math.max(i.min!, Math.min(i.max!, next)));
  }
  else if (button.classList.contains("st-sw")) void set(i, !i.get());
});

panel.addEventListener("input", e => {
  const field = e.target as HTMLInputElement, el = field.closest<HTMLElement>("[data-it]"), i = el && itemOf(el.dataset.it!);
  if (field === search) { show(); return; }
  if (field.classList.contains("st-hue")) {
    // Grey has no hue to change
    hsv = [+field.value, hsv[1] < .05 ? .5 : hsv[1], hsv[2] < .1 ? .8 : hsv[2]];
    look.setAccent(hexOf(hsv));
    return;
  }
  if (field.closest(".st-hex")) {
    let value = field.value.trim().replace(/^#?/, "#");
    if (/^#[0-9a-f]{3}$/i.test(value) && field.value.length > 3) value = "#" + [...value.slice(1)].map(c => c + c).join("");
    const valid = /^#[0-9a-f]{6}$/i.test(value);
    field.setAttribute("aria-invalid", String(!valid));
    if (!valid) return;
    typing = true;
    look.setAccent(value);
    showAppearance();
    typing = false;
    return;
  }
  if (!i) return;
  if (field.dataset.wh) {
    field.value = field.value.replace(/\D/g, "");
    const sides = (all("[data-wh]", el) as HTMLInputElement[]).map(side => side.value);
    if (settings.rescaleLock && field.value) sides[1 - +field.dataset.wh] = "";
    void set(i, sides.join("x"));
    return;
  }
  if (i.type === "number" || i.type === "size") {
    field.value = field.value.replace(",", ".").replace(i.type === "size" ? /[^\d.]/g : /\D/g, "");
    const value = parseFloat(field.value);
    if (value >= i.min! && value <= i.max!) void set(i, value);
    return;
  }
  void set(i, field.type === "range" ? +field.value : i.type === "key" ? field.value.trim() : field.value);
});
// A value that can't be used goes back to the last good one when the field is left
panel.addEventListener("focusout", e => {
  if (!(e.target instanceof HTMLInputElement) || e.target === search) return;
  setTimeout(() => {
    if (!isOpen) return;
    for (const field of all("[aria-invalid=true]")) field.removeAttribute("aria-invalid");
    showValues();
  });
});

const within = (v: number) => Math.max(0, Math.min(1, v));
let dragging = false;
const pickAt = (e: PointerEvent) => {
  const r = one(".st-area")!.getBoundingClientRect();
  hsv = [hsv[0], within((e.clientX - r.left) / r.width), 1 - within((e.clientY - r.top) / r.height)];
  look.setAccent(hexOf(hsv));
};
panel.addEventListener("pointerdown", e => {
  const area = (e.target as HTMLElement).closest<HTMLElement>(".st-area");
  if (!area) return;
  e.preventDefault();
  area.focus();
  area.setPointerCapture(e.pointerId);
  dragging = true;
  pickAt(e);
});
panel.addEventListener("pointermove", e => { if (dragging) pickAt(e); });
for (const type of ["pointerup", "pointercancel"]) panel.addEventListener(type, () => { dragging = false; });

document.addEventListener("keydown", e => {
  if (!isOpen) return;
  const now = document.activeElement as HTMLElement;
  if (e.key === "Escape") { e.preventDefault(); close(); return; }
  if (e.key === "Tab") {
    const list = focusable(panel), first = list[0], last = list.at(-1)!;
    if (e.shiftKey ? now === first || !list.includes(now) : now === last) { e.preventDefault(); (e.shiftKey ? last : first).focus(); }
    return;
  }
  const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
  if (!step) return;
  if (now.classList.contains("st-area")) {
    e.preventDefault();
    const by = step * (e.shiftKey ? .1 : .02);
    hsv = e.key === "ArrowLeft" || e.key === "ArrowRight" ? [hsv[0], within(hsv[1] + by), hsv[2]] : [hsv[0], hsv[1], within(hsv[2] - by)];
    look.setAccent(hexOf(hsv));
  } else if (now.getAttribute("role") === "radio") {
    e.preventDefault();
    const list = all("[role=radio]", now.parentElement!), next = list[(list.indexOf(now) + step + list.length) % list.length];
    next.focus();
    next.click();
  }
});
