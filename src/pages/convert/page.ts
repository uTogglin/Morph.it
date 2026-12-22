/**
 * The Convert page: choose files, choose what they become, watch, take the results.
 * The files on the table are in `items`; each kind of file (pictures, sounds...) has a target of its own.
 */
import { escapeHtml, formatFileSize, isMuchForMemory, onConversionComplete, triggerDownload } from "../../app/files.ts";
import { copyPicture, downloadFile } from "../../app/output-tray.ts";
import { clearRecentFiles, getRecentFiles, timeAgo } from "../../app/recent.ts";
import { openTool } from "../../app/shell.ts";
import { state } from "../../app/state.ts";
import { allSettings, hasSettings, settingsFor, shortOptions, type Target } from "../../convert-settings/fields.ts";
import type { FileData } from "../../FormatHandler.js";
import handlers from "../../handlers";
import { openSettings } from "../../settings/open.ts";
import { settings } from "../../settings/store.ts";
import { dropFiles, html, initStart, markChosen, openPopup } from "../../ui/kit.ts";
import { infoOf } from "../../ui/tools.ts";
import { prescanFiles } from "../../utils/detect-format.js";
import { cancelWarmUp, planWarmUp } from "../../warm-up.ts";
import { canTryWebCodecs, getImpossibleReason } from "./engine.ts";
import { formatsReady, getInputs, getOutputs, onFormats, outputsOf, search } from "./formats.ts";
import { icon } from "./icons.ts";
import { findInputOption, inputKey, type Option } from "./inputs.ts";
import { aboutOf, fullName, shortName, tabOf, TABS, tabsOf, WORDS, type Tab } from "./names.ts";
import { pack, PACKS, packName, zipOf, type Pack, type Packed } from "./pack.ts";
import { drawPile, fileAt, forgetResults, isWide, LOOSE, removeSlide, updatePile, type View } from "./pile.ts";
import { asFiles, nextTool } from "./results.ts";
import { cancelAll, newItem, runJobs, skip, type Item, type Job } from "./run.ts";
import { say } from "./say.ts";

const root = document.getElementById("cv")!;
const input = document.getElementById("file-input") as HTMLInputElement;
const folderInput = document.getElementById("folder-input") as HTMLInputElement;
const $ = <T extends HTMLElement = HTMLElement>(selector: string) => root.querySelector<T>(selector);

let view: View = "empty";
let items: Item[] = [];
let folder: string | null = null;
let isOpen = false;
/** The kind of file whose target is being chosen */
let kind: Tab = "pic";
let tab: Tab = "pic";
let query = "";
/** Beyond the best known formats, on small screens */
let isFull = false;
const targets = new Map<Tab, Option>();
/** What files should be read as, instead of what they seem to be */
const readAs = new Map<Tab, Option>();
/** Chosen on the empty page, for the files that come next */
let wanted: Option | null = null;
let packs: Pack[] = ["zip"];
let packed: Packed[] | null = null;
let packing = "";
let jobs: Job[] = [];
let startedAt = 0;
let took = 0;
let isStopping = false;
/** The name under which the results were saved, if they were */
let savedAs = "";
/** The ZIP with all results, once there is one */
let zipped: Uint8Array | null = null;

const count = (n: number, [one, many]: readonly [string, string] = ["file", "files"]) => `${n.toLocaleString("en")} ${n === 1 ? one : many}`;
const sizeOf = (files: { size: number }[]) => files.reduce((sum, f) => sum + f.size, 0);
const bytesOf = (files: FileData[]) => files.reduce((sum, f) => sum + f.bytes.length, 0);
const kindsOf = () => TABS.map(t => t[0]).filter(k => items.some(i => i.kind === k)).sort((a, b) => items.findIndex(i => i.kind === a) - items.findIndex(i => i.kind === b));
const ofKind = (k: Tab) => items.filter(i => i.kind === k);
const results = () => items.flatMap(i => i.results);
const it = (n = items.length) => n === 1 ? "it" : "them";
const isAdvanced = () => settings.formatList === "advanced";

// ── What becomes what ──

/** What a file is read as. A choice counts for all files like the first one of their kind. */
function fromOf(item: Item): Option | null {
  const chosen = readAs.get(item.kind);
  if (!chosen) return item.from;
  const first = ofKind(item.kind)[0];
  return !item.from || !first.from || inputKey(item.from) === inputKey(first.from) ? chosen : item.from;
}

/** Likely targets, the first that isn't what the files already are */
const USUAL: Record<string, string[]> = {
  pic: ["webp", "jpeg", "png"], vid: ["mp4", "webm"], snd: ["mp3", "wav"], doc: ["pdf", "docx"], code: ["json", "csv"],
  archive: ["zip", "7z"], font: ["woff2", "ttf"], model: ["glb", "obj"],
};
function usualTarget(k: Tab): Option | null {
  const own = ofKind(k), first = own[0]?.from?.format;
  // A program or a script has no obvious target, data has
  if (!first || (k === "code" && !/json|csv|xml|yaml|tsv|separated|toml/.test(first.mime + first.format))) return null;
  const group = k === "other" ? ["archive", "font", "model"].find(c => [first.category ?? []].flat().includes(c)) ?? "" : k;
  const list = k === "other" ? getOutputs() : outputsOf(k);
  for (const name of USUAL[group] ?? []) {
    const option = list.find(o => o.format.format === name);
    if (option && !own.every(i => i.from && inputKey(i.from) === inputKey(option))) return option;
  }
  return null;
}

function setTarget(k: Tab, option: Option) {
  targets.set(k, option);
}

const targetOf = (k: Tab): Target | null => {
  const to = targets.get(k), first = ofKind(k)[0];
  return to && first ? { group: k, from: fromOf(first)?.format ?? null, to: to.format, name: shortName(to.format) } : null;
};

/** The tab in which the target of a kind is found */
function showTabOf(k: Tab) {
  const to = targets.get(k), tabs = to ? tabsOf(to.format) : [k];
  tab = tabs.includes(k) ? k : tabs[0];
  query = "";
  isFull = false;
}

/** After files came or went */
function settle() {
  const all = kindsOf();
  for (const k of all) {
    if (wanted) setTarget(k, wanted);
    else if (!targets.has(k)) { const usual = usualTarget(k); if (usual) setTarget(k, usual); }
  }
  for (const k of [...targets.keys()]) if (!all.includes(k)) targets.delete(k);
  for (const k of [...readAs.keys()]) if (!all.includes(k)) readAs.delete(k);
  wanted = null;
  if (!all.includes(kind) && all.length) { kind = all[0]; showTabOf(kind); }
  if (items.length <= LOOSE) isOpen = false;
}

/** Start loading what the chosen conversion needs */
function warmUp() {
  const from = ofKind(kind)[0] && fromOf(ofKind(kind)[0]), to = targets.get(kind);
  if (view !== "empty" && from && to && !getImpossibleReason(from.format, to.format)) planWarmUp(from, to, !isAdvanced(), handlers, canTryWebCodecs);
  else cancelWarmUp();
}

// ── Files come and go ──

const guessKind = (file: File): Tab => ({ image: "pic", video: "vid", audio: "snd", text: "doc" } as Record<string, Tab>)[file.type.split("/")[0]] ?? "other";

/** Adds files to the chosen ones, from the file picker, another tool, dropped or pasted */
export async function addFiles(files: File[], from: string | null = null) {
  if (!files.length) return;
  if (view === "work") return say("Wait until these files are done, or cancel first.");
  if (view === "done") clear();
  // Pre-scan files for magic-byte MIME detection
  await Promise.all([formatsReady, prescanFiles(files)]);
  if (["work", "done"].includes(view)) return;
  const keyOf = (f: File) => `${f.webkitRelativePath || f.name}|${f.size}`, known = new Set(items.map(i => keyOf(i.file)));
  const isFirst = !items.length;
  for (const file of files) {
    if (known.has(keyOf(file))) continue;
    const option = findInputOption(file);
    items.push(newItem(file, option, option ? tabOf(option.format) : guessKind(file)));
  }
  items.sort((a, b) => a.file.name === b.file.name ? 0 : a.file.name < b.file.name ? -1 : 1);
  folder = isFirst ? from : folder && from === folder ? folder : null;
  if (isFirst) {
    kind = kindsOf()[0];
    settle();
    showTabOf(kind);
  } else settle();
  if (view === "empty" || view === "settings") view = "choose";
  render();
  if (isFirst) focusTitle();
  warmUp();
}

function removeFile(file: File) {
  const at = items.findIndex(i => i.file === file);
  if (at < 0) return;
  forgetResults([items[at]]);
  items.splice(at, 1);
  removeSlide(file);
  if (!items.length) return startOver();
  settle();
  if (view === "settings" && !targets.has(kind)) view = "choose";
  render();
  const next = items[Math.min(at, items.length - 1)].file;
  [...root.querySelectorAll<HTMLElement>(".slide .rm")].find(b => fileAt(b) === next)?.focus();
}

function clear() {
  forgetResults(items);
  for (const { file } of items) removeSlide(file);
  items = [];
  jobs = [];
  folder = packed = zipped = null;
  isOpen = false;
  query = "";
  targets.clear();
  readAs.clear();
  cancelWarmUp();
  view = "empty";
}
function startOver() { clear(); render(); focusTitle(); }

input.addEventListener("change", () => {
  const files = [...input.files ?? []];
  input.value = ""; // so that the same file can be chosen again
  void addFiles(files);
});
folderInput.addEventListener("change", () => {
  const all = [...folderInput.files ?? []], name = all[0]?.webkitRelativePath.split("/")[0] || "Folder";
  folderInput.value = "";
  if (!all.length) return;
  // Without hidden and system files
  const files = all.filter(f => !/^[._]/.test(f.name));
  if (files.length) void addFiles(files, name);
  else openPopup(`<h2>This folder is empty</h2><p>There are no files in it that could be converted.</p><div class="acts"><button class="go" data-close>Choose something else</button></div>`);
});

// ── Drawing ──

const table = () => ({ view, items, isOpen, folder, packed, labelOf: (item: Item) => { const to = targets.get(item.kind); return to ? shortName(to.format) : ""; } });

function render() {
  root.className = `cv v-${view}`;
  const right = view === "empty" ? null : html({ choose: chooseView, settings: settingsView, work: workView, done: doneView, pack: packView }[view]());
  if (view === "empty") root.innerHTML = emptyView();
  else root.replaceChildren(drawPile(table()), right!);
  if (view === "empty") initStart($(".start")!);
  if (view === "choose") { drawList(); drawOptions(); }
  if (view === "settings") {
    const all = allSettings(targetOf(kind)!)!;
    $("#setb")!.append(all.el);
    focusField = all.focus;
    drawEnd();
  }
  setTitle();
}
let focusField: (field: string) => void = () => {};

function setTitle() {
  if (state.activeTool !== "convert") return;
  const done = items.filter(i => i.status === "done").length;
  document.title = `${view === "work" && !packing ? `${done} of ${items.length} done` : "Convert"} · Morph.it`;
}
function show(next: View, focus?: string) {
  view = next;
  render();
  scrollTo({ top: 0 });
  if (focus) $(focus)?.focus({ preventScroll: true });
  else focusTitle();
}
function focusTitle() {
  const title = $("h1");
  if (!title || state.activeTool !== "convert") return;
  title.tabIndex = -1;
  title.focus({ preventScroll: true });
}

const find = () => `<label class="find">${icon("search")}<input id="cv-q" placeholder="Search 700+ formats" aria-label="Search formats" autocomplete="off" spellcheck="false" value="${escapeHtml(query)}"><button data-do="wipe" ${query ? "" : "hidden"}>Clear</button></label>`;

// ── Nothing on the table ──

const emptyView = () => `<section class="start"><h1>What do you want <br>to convert?</h1>
  <p>${wanted ? `Drop files here to turn them into ${escapeHtml(shortName(wanted.format))}.` : "Drop files here, or paste them. Pictures, video, sound, documents, code and more."}<br>Nothing is uploaded.</p>
  <div class="ways"><button class="go" data-do="add">${icon("folder")}Choose files</button><button class="fo" data-do="folder">Open a folder</button></div></section>
  <section class="side"><h2>Is your format there?</h2>${find()}<div id="cv-list">${query.trim() ? foundOnEmpty() : recentFiles()}</div></section>`;

function recentFiles(): string {
  const files = getRecentFiles().slice(0, 5);
  if (!files.length) return "";
  return `<div id="recent-history"><div class="rch"><h2>Recent files</h2><button class="lk" data-do="forget">Clear</button></div><ul class="rc">${files.map(f => {
    const info = infoOf(f.tool), name = escapeHtml(f.name);
    return `<li><a href="#${info.hash}">${icon(info.icon)}<b class="nm" title="${name}">${name}</b><span>${info.name}</span><time datetime="${new Date(f.time).toISOString()}">${timeAgo(f.time)}</time></a></li>`;
  }).join("")}</ul><p class="q">Only the names are kept, on this device.</p></div>`;
}

function foundOnEmpty(): string {
  const found = search(getOutputs(), query).filter(isFirstOfFormat()), keys = new Set(found.map(inputKey));
  const only = search(getInputs(), query).filter(isFirstOfFormat()).filter(o => !keys.has(inputKey(o)));
  if (!found.length && !only.length) return noneFound();
  shown = found.slice(0, 40);
  return `<p class="q found" role="status">${count(found.length + only.length, ["format", "formats"])} found</p><div class="res">${found.length
    ? `<div class="fm" role="radiogroup" data-grid aria-label="Turn the next files into">${shown.map((o, i) => formatButton(o, i, !!wanted && inputKey(o) === inputKey(wanted))).join("")}</div>` : ""}${only.length
    ? `<h3 class="q">Can be converted into other formats</h3><ul class="only">${only.slice(0, 20).map(o => `<li><b>${escapeHtml(shortName(o.format))}</b><span>${escapeHtml(fullName(o.format))}</span></li>`).join("")}</ul>` : ""}</div>`;
}
/** Advanced mode lists a format once per tool */
const isFirstOfFormat = () => { const seen = new Set<string>(); return (o: Option) => !seen.has(inputKey(o)) && !!seen.add(inputKey(o)); };

// ── Choosing ──

/** The options behind the buttons that are shown */
let shown: Option[] = [];
const isChosen = (o: Option, to = targets.get(kind)) => !!to && inputKey(o) === inputKey(to) && (!isAdvanced() || o.handler === to.handler);

const formatButton = (o: Option, i: number, on: boolean) =>
  `<button role="radio" data-i="${i}" aria-checked="${on}" tabindex="${on ? 0 : -1}" title="${escapeHtml(o.format.name)}"><b>${escapeHtml(shortName(o.format))}</b><span>${escapeHtml(aboutOf(o.format, tab))}</span><i></i></button>`;
const noneFound = () => `<p class="no" role="status">No format matches “${escapeHtml(query.trim())}”.<button data-do="wipe">Show all formats</button></p>`;

function drawList() {
  const box = $("#cv-list")!, isSearch = !!query.trim();
  $(".find [data-do=wipe]")!.hidden = !query;
  root.querySelectorAll<HTMLElement>("[data-tab]").forEach(b => {
    const on = b.dataset.tab === tab && !isSearch;
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", String(on));
  });
  shown = isSearch ? search(getOutputs(), query, kind) : outputsOf(tab);
  if (!shown.length) box.innerHTML = noneFound();
  else if (isAdvanced()) {
    box.innerHTML = `<div class="adv" id="to-list" role="radiogroup" data-grid aria-label="Format and engine">${shown.map((o, i) => {
      const on = isChosen(o);
      return `<button role="radio" data-i="${i}" aria-checked="${on}" tabindex="${on ? 0 : -1}"><b>${escapeHtml(shortName(o.format))}</b><span>${escapeHtml(o.format.name)}<small>${escapeHtml(o.format.mime)}</small></span><em>${escapeHtml(o.handler.name)}</em><i></i></button>`;
    }).join("")}</div>`;
  } else {
    const more = shown.length - 10;
    box.innerHTML = `${isSearch ? `<p class="q found" role="status">${count(shown.length, ["format", "formats"])} found</p>` : ""}
      <div class="res ${isSearch ? "" : "by-tab"} ${more > 0 && !isFull && !isSearch ? "cut" : ""}"><div class="fm" id="to-list" role="radiogroup" data-grid aria-label="Format"><i class="sel2" aria-hidden="true"></i>${
        shown.map((o, i) => formatButton(o, i, isChosen(o))).join("")}</div></div>${
      more > 0 && !isFull && !isSearch ? `<button class="st-link more" data-do="full">Show all ${shown.length} formats</button>` : ""}`;
  }
  const buttons = [...box.querySelectorAll<HTMLElement>("[data-i]")];
  if (buttons.length && !buttons.some(b => b.tabIndex === 0)) buttons[0].tabIndex = 0;
  placeMark();
  const chosen = box.querySelector<HTMLElement>("[aria-checked=true]"), list = box.querySelector<HTMLElement>(".res, .adv");
  if (chosen && list) {
    const top = chosen.getBoundingClientRect().top - list.getBoundingClientRect().top;
    if (top + chosen.offsetHeight > list.clientHeight - 24) list.scrollTop += top - list.clientHeight / 2 + chosen.offsetHeight / 2;
  }
}

/** The frame that glides to the chosen format */
function placeMark() {
  const mark = $(".sel2"), chosen = $(".fm [aria-checked=true]");
  if (!mark) return;
  mark.style.cssText = !chosen || !chosen.offsetWidth ? "display:none"
    : `width:${chosen.offsetWidth}px;height:${chosen.offsetHeight}px;transform:translate(${chosen.offsetLeft}px,${chosen.offsetTop}px)`;
}
new ResizeObserver(placeMark).observe(root);

function drawOptions() {
  const box = $("#cv-opts"), target = targetOf(kind);
  if (!box) return;
  box.replaceChildren(target ? shortOptions(target, field => openFields(field)) : html(`<div class="opts plain"><p class="q">Choose what ${ofKind(kind).length === 1 ? "it" : "they"} should become.</p></div>`));
  drawEnd();
}
function openFields(field: string) {
  show("settings", ".chose");
  focusField(field);
}

function pick(option: Option) {
  if (view === "empty") {
    wanted = option;
    $(".start p")!.innerHTML = `Drop files here to turn them into ${escapeHtml(shortName(option.format))}.<br>Nothing is uploaded.`;
  } else {
    setTarget(kind, option);
    const small = $(`[data-kind="${kind}"] span`);
    if (small) small.textContent = `to ${shortName(option.format)}`;
    drawPile(table());
    drawOptions();
    warmUp();
  }
  markChosen([...root.querySelectorAll<HTMLElement>("#cv-list [data-i]")], b => shown[Number(b.dataset.i)] === option);
  placeMark();
}

const unclear = () => ofKind(kind).filter(i => !fromOf(i));
const missing = () => kindsOf().filter(k => !targets.has(k) || ofKind(k).every(i => !fromOf(i)));

/** The main button and what is known about the files */
function drawEnd() {
  const go = $<HTMLButtonElement>("#convert-button"), info = $("#cv-info");
  if (!go || !info) return;
  const n = items.length, kinds = kindsOf(), without = missing(), to = targets.get(kind);
  go.disabled = without.length > 0;
  go.textContent = kinds.length > 1 ? `Convert ${count(n)}` : `Convert ${n === 1 ? "" : count(n) + " "}${to ? `to ${shortName(to.format)}` : ""}`;
  const lines: string[] = [];
  const target = targetOf(kind);
  if (without.length && kinds.length > 1) lines.push(`Choose a format for the ${without.map(k => WORDS[k][ofKind(k).length === 1 ? 0 : 1]).join(" and ")}`);
  else if (target && kinds.length === 1 && !settingsFor(target, false) && items.every(i => { const from = fromOf(i); return from && inputKey(from) === inputKey(to!); })) {
    lines.push(`Already ${shortName(to!.format)}${hasSettings(target) ? ". Change its size or another setting" : ""}`);
  } else if (n > 1) lines.push(`${formatFileSize(sizeOf(items.map(i => i.file)))} in all`);
  if (settings.removeBg && kinds.some(k => { const t = targets.get(k); return t && tabOf(t.format) === "pic"; })) lines.push(`<button data-open-panel="image">Backgrounds are removed</button>`);
  info.innerHTML = lines.join("<br>");
}

const heads = () => {
  const kinds = kindsOf();
  return `<h1>What should ${items.length === 1 ? "it" : "they"} become?</h1>${kinds.length > 1 ? `<div class="kinds" role="radiogroup" data-grid aria-label="Which files">${kinds.map(k => {
    const to = targets.get(k);
    return `<button class="st-b" role="radio" data-kind="${k}" aria-checked="${k === kind}" tabindex="${k === kind ? 0 : -1}"><b>${count(ofKind(k).length, WORDS[k])}</b><span>${to ? `to ${escapeHtml(shortName(to.format))}` : "Choose a format"}</span></button>`;
  }).join("")}</div>` : ""}`;
};
const end = () => `<div class="end"><button class="go" id="convert-button" data-do="go"></button><p class="q" id="cv-info"></p>
  <p class="q pk">Or just pack ${it()}<br>${(["zip", "7z", "tar"] as const).map(p => `<button data-pack="${p}">${packName(p)}</button>`).join("")}</p></div>`;

function chooseView(): string {
  const lost = unclear().length > 0, adv = isAdvanced();
  return `<section class="${kindsOf().length > 1 ? "mix" : ""} ${adv ? "isadv" : ""}">${heads()}
    <div class="sr" role="group" aria-label="Kinds of formats">${TABS.map(([id, name]) => `<button data-tab="${id}">${name}</button>`).join("")}</div>
    ${find()}
    ${adv || lost ? `<div class="advh"><label class="q" for="cv-as">Read ${it(ofKind(kind).length)} as</label><div class="st-sel"><select id="cv-as">${readOptions(lost)}</select>${icon("chev")}</div>${
      adv ? `<button class="st-link" data-do="simple">Back to simple</button>` : ""}</div>` : ""}
    <div id="cv-list"></div><div id="cv-opts"></div>
    <div class="pkm"><span class="q">Or just pack ${it()}</span>${(["zip", "7z", "tar"] as const).map(p => `<button class="st-b" data-pack="${p}"><b>${packName(p)}</b></button>`).join("")}</div>
    ${end()}</section>`;
}

function readOptions(lost: boolean): string {
  const chosen = readAs.get(kind);
  const list = getInputs().map((o, i) => ({ o, i })).sort((a, b) => shortName(a.o.format).localeCompare(shortName(b.o.format)));
  return `<option value="">${lost ? "Not recognised. Choose what it is" : "What each file is"}</option>${list.map(({ o, i }) =>
    `<option value="${i}" ${chosen === o ? "selected" : ""}>${escapeHtml(`${shortName(o.format)}, ${isAdvanced() ? `${o.format.mime}, ${o.handler.name}` : fullName(o.format)}`)}</option>`).join("")}`;
}

// ── All settings of a format ──

const settingsView = () => {
  const to = targets.get(kind)!;
  return `<section class="set">${heads()}<button class="chose" data-do="back"><b>${escapeHtml(shortName(to.format))}</b><span>${escapeHtml(aboutOf(to.format, tab))}</span><em>All formats</em>${icon("chev")}</button><div id="setb"></div>${end()}</section>`;
};

// ── Converting ──

const clock = () => { const s = Math.floor((Date.now() - startedAt) / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };

function workView(): string {
  const n = items.length;
  if (packing) return `<section class="wk"><h1>Packing ${count(n)}</h1><div class="allb"><div class="bar unknown" role="progressbar" aria-label="Packing"><i></i></div><p class="q"><span>${packing}</span></p></div></section>`;
  return `<section class="wk"><h1>Converting ${count(n)}</h1><div class="allb"><div class="bar" role="progressbar" aria-label="All files" aria-valuemin="0" aria-valuemax="${n}"><i></i></div><p class="q"><span id="cv-done" role="status"></span><time id="cv-time">0:00</time></p></div>
    <ul class="rows">${items.map((i, at) => `<li data-at="${at}"><i class="st"></i><b class="nm" title="${escapeHtml(i.file.name)}">${escapeHtml(i.file.name)}</b><span></span><button data-skip="${at}" aria-label="Skip ${escapeHtml(i.file.name)}">Skip</button></li>`).join("")}</ul>
    <div class="end"><button class="st-b big" data-do="cancel"><b>Cancel</b></button><p class="q">You can open another tab.<br>A sound tells you when it’s done.</p></div></section>`;
}

let updateTimer: ReturnType<typeof setTimeout> | undefined;
/** Not at every step, and without an animation frame, which a hidden tab doesn't get */
const update = () => { updateTimer ??= setTimeout(() => { updateTimer = undefined; if (view === "work" && !packing) drawWork(); }, 80); };

function drawWork() {
  const n = items.length, over = items.filter(i => i.status !== "waiting" && i.status !== "converting").length, done = items.filter(i => i.status === "done").length;
  const part = (over + items.reduce((sum, i) => sum + (i.status === "converting" ? i.part ?? 0 : 0), 0)) / n;
  const bar = $(".allb .bar")!, isUnknown = n === 1 && !part;
  bar.classList.toggle("unknown", isUnknown);
  bar.style.setProperty("--v", isUnknown ? "" : `${Math.max(2, part * 100)}%`);
  if (isUnknown) bar.removeAttribute("aria-valuenow"); else bar.setAttribute("aria-valuenow", String(over));
  const text = isStopping ? "Stopping…" : over === n ? "Finishing…" : `${done} of ${n} done`;
  if ($("#cv-done")!.textContent !== text) $("#cv-done")!.textContent = text;
  const rows = root.querySelectorAll<HTMLElement>(".rows li");
  let current: HTMLElement | undefined;
  items.forEach((item, i) => {
    const row = rows[i], { status } = item;
    if (status === "converting") current ??= row;
    if (row.className !== status) {
      row.className = status;
      row.querySelector(".st")!.innerHTML = status === "done" ? icon("ok") : status === "failed" ? icon("warn") : "";
      const button = row.querySelector("button")!;
      button.hidden = status !== "waiting" && status !== "converting";
      button.disabled = false;
    }
    const label = status === "done" ? formatFileSize(bytesOf(item.results)) : status === "failed" ? "Didn’t work" : status === "skipped" ? "Skipped"
      : status === "waiting" ? "Waiting" : item.token.cancelled ? "Stopping" : item.isRetrying ? "Trying another way" : item.part ? `${Math.min(99, Math.round(item.part * 100))}%` : "Converting";
    const place = row.querySelector("span")!;
    if (place.textContent !== label) place.textContent = label;
  });
  const list = $(".rows")!;
  if (current && list.scrollHeight > list.clientHeight && !list.matches(":hover, :focus-within")
    && (current.offsetTop < list.scrollTop + 60 || current.offsetTop > list.scrollTop + list.clientHeight - 110)) list.scrollTop = current.offsetTop - 170;
  updatePile(table());
  setTitle();
}

function start() {
  if (view === "work" || missing().length) return;
  // Pairs that can only give an empty file
  for (const k of kindsOf()) {
    const to = targets.get(k)!, own = ofKind(k);
    if (own.some(i => { const from = fromOf(i); return from && getImpossibleReason(from.format, to.format); })) return noWords(own.map(i => i.file), k, shortName(to.format));
  }
  if (isMuchForMemory(items.map(i => i.file))) return tooBig();
  void convert();
}

function noWords(files: File[], k: Tab, name: string) {
  const popup = openPopup(`<h2>Sound has no text to put in a ${escapeHtml(name)}</h2><p>To write down what is said in ${files.length === 1 ? escapeHtml(files[0].name) : "these recordings"}, use Text and speech.</p>
    <div class="acts"><button class="st-b" data-other><b>Choose another format</b></button><button class="go" data-speech>Go to Text and speech</button></div>`);
  popup.el.querySelector("[data-other]")!.addEventListener("click", () => {
    kind = k;
    showTabOf(k);
    popup.close();
    show("choose", "#cv-list [aria-checked=true]");
  });
  popup.el.querySelector("[data-speech]")!.addEventListener("click", () => { popup.close(); void openTool("speech", { files }); });
}
function tooBig() {
  const n = items.length, popup = openPopup(`<h2>${n > 1 ? "These files are very big" : "This file is very big"}</h2><p>${n > 1 ? "Together they are" : "It is"} ${formatFileSize(sizeOf(items.map(i => i.file)))}. Your browser may run out of memory and close this tab.</p>
    ${n > 1 ? `<p class="q">Fewer files at a time is safer.</p>` : ""}<div class="acts"><button class="st-b" data-close><b>Go back</b></button><button class="go" data-on>Convert anyway</button></div>`);
  popup.el.querySelector("[data-on]")!.addEventListener("click", () => { popup.close(); void convert(); });
}

/** Everything about an earlier conversion is forgotten */
function reset() {
  forgetResults(items);
  for (const item of items) Object.assign(item, newItem(item.file, item.from, item.kind));
  packed = zipped = null;
  savedAs = "";
  isStopping = false;
}

async function convert() {
  cancelWarmUp();
  reset();
  jobs = kindsOf().map(k => ({
    items: ofKind(k), to: targets.get(k)!, settings: settingsFor(targetOf(k)!, settings.removeBg),
  }));
  // Read as something else for this run only
  const own = new Map(items.map(i => [i, i.from]));
  for (const item of items) item.from = fromOf(item);
  startedAt = Date.now();
  isOpen = false;
  show("work");
  drawWork();
  const ticking = setInterval(() => { const time = $("#cv-time"); if (time) time.textContent = clock(); }, 1000);
  try {
    const finished = await runJobs(jobs, update);
    if (finished.length) await save(finished);
  } catch (e) {
    console.error(e);
    for (const item of items) if (!item.results.length) {
      item.status = "failed";
      item.reason ||= e instanceof Error ? e.message : String(e);
    }
  } finally {
    clearInterval(ticking);
    for (const [item, from] of own) item.from = from;
  }
  took = Date.now() - startedAt;
  const good = items.filter(i => i.status === "done").length;
  // Cancelled before anything was done
  if (!good && !items.some(i => i.status === "failed")) { reset(); return show("choose", "#convert-button"); }
  show("done");
  if (good) onConversionComplete(`${count(results().length)} converted`);
}

/** Puts the results into the tray, and saves them if that is switched on */
async function save(files: FileData[]) {
  if (files.length > 1 && settings.zipResults) {
    zipped = await zipOf(files);
    downloadFile(zipped, savedAs = "converted.zip", "convert");
  } else {
    for (const f of files) downloadFile(f.bytes, f.name, "convert");
    savedAs = files.length === 1 ? files[0].name : count(files.length);
  }
  if (!settings.autoDownload) savedAs = "";
}

// ── Done ──

const seconds = () => { const s = Math.max(1, Math.round(took / 1000)); return s < 60 ? `Took ${s} second${s === 1 ? "" : "s"}` : `Took ${Math.floor(s / 60)} min ${s % 60} s`; };
/** "a.jpg is damaged" becomes "It is damaged" where the name was just said */
const reasonOf = ({ file, reason }: Item) => reason.startsWith(`${file.name} is `) ? `It is ${reason.slice(file.name.length + 4)}` : reason;
/** Another copy of the file could help, another format wouldn't */
const isDamaged = (item: Item) => item.status === "failed" && /damaged|is empty|could not be opened/i.test(item.reason);

function failures(): string {
  const bad = items.filter(i => i.status === "failed"), good = items.length > bad.length;
  if (!bad.length) return "";
  const same = bad.every(i => i.reason === bad[0].reason), hurt = bad.filter(isDamaged);
  const text = bad.length === 1 ? `<b>${escapeHtml(bad[0].file.name)} could not be converted.</b> ${escapeHtml(reasonOf(bad[0]))}${good && items.length > 1 ? " The other files are not affected." : ""}`
    : `<b>${good ? count(bad.length) : `None of the ${bad.length} files`} could ${good ? "not " : ""}be converted.</b> ${same ? escapeHtml(bad[0].reason)
      : `</p><ul>${bad.slice(0, 4).map(i => `<li>${escapeHtml(i.reason.includes(i.file.name) ? i.reason : `${i.file.name}: ${i.reason}`)}</li>`).join("")}${bad.length > 4 ? `<li>And ${bad.length - 4} more</li>` : ""}</ul><p>`}`;
  return `<div class="note bad" role="alert">${icon("warn")}<div><p>${text}</p></div></div><div class="notea">${hurt.length === 1 ? `<button class="st-b" data-do="swap"><b>Choose another copy</b></button>` : ""}<button class="st-link" data-open-panel="log">See what went wrong</button></div>`;
}

const next = (action: string, name: string, title: string, text: string) =>
  `<button class="st-b st-go" data-do="${action}">${icon(name as "plus")}<span class="st-nm"><b>${title}</b><span>${text}</span></span>${icon("fwd")}</button>`;
const bars = (before: number, after: number, word: string) => {
  const top = Math.max(before, after, 1);
  return `<dl class="cmpr"><div><dt>Before</dt><dd><i style="--v:${Math.max(.5, before / top * 100)}%"></i></dd><dd class="n">${formatFileSize(before)}</dd></div><div class="now"><dt>${word}</dt><dd><i style="--v:${Math.max(.5, after / top * 100)}%"></i></dd><dd class="n">${formatFileSize(after)}</dd></div></dl>`;
};
const saved = () => savedAs ? `<p class="q saved">${savedAs === "converted.zip" ? "Already saved to your downloads as converted.zip." : "Already saved to your downloads."}${results().length > 1 ? ` ${seconds()}.` : ""}</p>` : "";

function doneView(): string {
  if (packed) {
    const n = packed.length;
    return `<section class="dn"><h1>${n === 1 && packed[0].kind !== "gz" ? "Your archive is ready" : `${count(packed.flatMap(p => p.files).length, ["archive", "archives"])} ${n === 1 && packed[0].files.length === 1 ? "is" : "are"} ready`}</h1>
      ${n === 1 ? bars(sizeOf(items.map(i => i.file)), bytesOf(packed[0].files), "Packed") : ""}
      <div class="end"><button class="go" data-do="save-packed">${n === 1 && packed[0].files.length === 1 ? "Download" : "Download all"}</button><p class="q">${seconds()}</p></div>${saved()}
      <div class="nx"><h2>What next?</h2>${next("again", "convert", items.length === 1 ? "Convert this file" : "Convert these files", items.length === 1 ? "It is still on the table" : "They are still on the table")}${next("over", "plus", "Start over", "Clear the table and choose new files")}</div></section>`;
  }
  const good = items.filter(i => i.status === "done"), files = results(), n = files.length, skipped = items.filter(i => i.status === "skipped").length;
  if (!n) return `<section class="dn"><h1>${items.length === 1 ? "This didn’t work" : "Nothing could be converted"}</h1>${failures()}${skipped ? `<p class="q sk">${count(skipped)} skipped</p>` : ""}
    <div class="end"><button class="go" data-do="again">Choose another format</button></div><div class="nx"><h2>What next?</h2>${next("over", "plus", "Start over", "Clear the table and choose new files")}</div></section>`;
  const tool = nextTool(files), one = n === 1;
  return `<section class="dn"><h1>${one ? "Your file is ready" : `${count(n)} are ready`}</h1>${failures()}${skipped ? `<p class="q sk">${count(skipped)} skipped</p>` : ""}
    ${bars(sizeOf(good.map(i => i.file)), bytesOf(files), "Now")}
    <div class="end"><button class="go" data-do="save">${one ? "Download" : `Download all ${n.toLocaleString("en")}`}</button><p class="q">${one ? seconds() : `Or all of them<br><button class="lk" data-do="zip">in one ZIP</button>`}</p></div>${saved()}
    <div class="nx"><h2>What next?</h2>${next("again", "convert", "Convert again", items.length === 1 ? "The same file, to another format" : "The same files, to another format")}
    ${tool === "image" ? next("tool", "image", one ? "Go on in Image tools" : "Go on in the image editor", one ? "With the new picture" : "With the new pictures")
      : tool === "compress" ? next("tool", "compress", "Go on in Compress", one ? "Make the new video smaller" : "Make the new videos smaller") : ""}
    ${next("over", "plus", "Start over", "Clear the table and choose new files")}</div></section>`;
}

function saveFile({ name, bytes }: FileData) {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: "application/octet-stream" }));
  triggerDownload(url, name);
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
/** A file that became several is saved as one ZIP */
async function saveItem(item: Item) {
  if (item.results.length === 1) return saveFile(item.results[0]);
  saveFile({ name: item.file.name.replace(/\.[^.]*$/, "") + ".zip", bytes: await zipOf(item.results) });
}

// ── Packing ──

function packView(): string {
  const n = items.length;
  return `<section class="pa_"><h1>Pack ${it()} as ${n === 1 ? "it is" : "they are"}</h1><p class="q lead">Nothing is converted. Choose one kind, or several.</p>
    <div class="packs" role="group" aria-label="Kind of archive">${PACKS.map(([id, ending, about]) => `<button class="st-b" data-p="${id}" aria-pressed="${packs.includes(id)}"><b>${ending}</b><span>${about}</span><i>${icon("ok")}</i></button>`).join("")}</div>
    <div class="end"><button class="go" id="create-archive-btn" data-do="pack" ${packs.length ? "" : "disabled"}>${packs.length === 1 ? packs[0] === "gz" && n > 1 ? `Pack ${count(n)} one by one` : `Pack ${count(n)} as ${packName(packs[0])}` : packs.length ? `Make ${packs.length} kinds of archives` : "Choose a kind"}</button>
    <p class="q">${formatFileSize(sizeOf(items.map(i => i.file)))} in all</p><p class="q"><button class="lk" data-do="again">Back to converting</button></p></div></section>`;
}

async function startPacking() {
  const kinds = PACKS.map(p => p[0]).filter(id => packs.includes(id));
  reset();
  startedAt = Date.now();
  packing = "Reading the files";
  show("work");
  try {
    const made = await pack(items.map(i => i.file), kinds, id => {
      packing = `Making the ${packName(id)}`;
      const line = $(".allb span");
      if (line) line.textContent = packing;
    });
    for (const file of made.flatMap(p => p.files)) downloadFile(file.bytes, file.name, "convert");
    savedAs = settings.autoDownload ? "all" : "";
    packed = made;
    took = Date.now() - startedAt;
    packing = "";
    show("done");
  } catch (e) {
    console.error("The archive could not be made:", e);
    packing = "";
    show("pack");
    openPopup(`<h2>The archive could not be made</h2><p>${escapeHtml(e instanceof Error ? e.message : String(e))}</p><div class="acts"><button class="st-b" data-open-panel="log" data-close><b>See what went wrong</b></button><button class="go" data-close>OK</button></div>`);
  }
}

// ── Buttons ──

const ACTIONS: Record<string, (button: HTMLButtonElement) => void | Promise<void>> = {
  add: () => input.click(),
  folder: () => folderInput.click(),
  forget() { clearRecentFiles(); $("#cv-list")!.innerHTML = ""; $("#cv-q")!.focus(); },
  wipe() { query = ""; $<HTMLInputElement>("#cv-q")!.value = ""; showSearch(); $("#cv-q")!.focus(); },
  all() { isOpen = !isOpen; drawPile(table()); $("[data-do=all]")?.focus({ preventScroll: true }); },
  clear: startOver,
  over: startOver,
  full() { isFull = true; drawList(); $("#cv-list [data-i='10']")?.focus(); },
  simple() { settings.formatList = "simple"; },
  back: () => show("choose", "#cv-list [aria-checked=true]"),
  go: start,
  cancel(button) { isStopping = true; button.disabled = true; cancelAll(jobs); drawWork(); },
  again() {
    // A damaged file won't get better, unless there is no other
    const hurt = items.filter(isDamaged);
    reset();
    if (hurt.length < items.length) for (const { file } of hurt) { items = items.filter(i => i.file !== file); removeSlide(file); }
    settle();
    show("choose");
  },
  save() { for (const file of results()) saveFile(file); },
  async zip(button) {
    button.disabled = true;
    zipped ??= await zipOf(results());
    saveFile({ name: "converted.zip", bytes: zipped });
    button.disabled = false;
  },
  "save-packed"() { for (const file of packed!.flatMap(p => p.files)) saveFile(file); },
  swap() {
    const old = items.find(isDamaged)!, again = document.createElement("input");
    again.type = "file";
    again.addEventListener("change", () => {
      const file = again.files?.[0];
      if (!file) return;
      const rest = items.filter(i => i !== old);
      reset();
      items = rest;
      removeSlide(old.file);
      view = "choose";
      if (!items.length) kind = old.kind;
      const keep = targets.get(old.kind);
      void addFiles([file]).then(() => { if (keep && !targets.has(old.kind)) { setTarget(old.kind, keep); render(); } });
    });
    again.click();
  },
  pack: startPacking,
  tool() {
    const files = results(), tool = nextTool(files);
    if (tool) void openTool(tool === "image" && files.length === 1 ? "quick-image" : tool, { files: asFiles(files) });
  },
};

function showSearch() {
  if (view === "empty") {
    $(".find [data-do=wipe]")!.hidden = !query;
    $("#cv-list")!.innerHTML = query.trim() ? foundOnEmpty() : recentFiles();
    const first = $("#cv-list [data-i]");
    if (first && !$("#cv-list [data-i][tabindex='0']")) first.tabIndex = 0;
  } else drawList();
}

root.addEventListener("click", async e => {
  const button = (e.target as HTMLElement).closest("button");
  if (!button || button.disabled) return;
  const { dataset } = button;
  if (dataset.do) await ACTIONS[dataset.do]?.(button);
  else if (dataset.i) pick(shown[Number(dataset.i)]);
  else if (dataset.tab) { tab = dataset.tab as Tab; query = ""; isFull = false; $<HTMLInputElement>("#cv-q")!.value = ""; drawList(); }
  else if (dataset.kind) {
    kind = dataset.kind as Tab;
    showTabOf(kind);
    view = "choose";
    render();
    $(`[data-kind="${kind}"]`)?.focus();
    warmUp();
  } else if (dataset.pack) { packs = [dataset.pack as Pack]; show("pack"); }
  else if (dataset.p) {
    const id = dataset.p as Pack;
    packs = packs.includes(id) ? packs.filter(p => p !== id) : [...packs, id];
    root.lastElementChild!.replaceWith(html(packView()));
    $(`[data-p="${id}"]`)!.focus();
  } else if (dataset.skip) { button.disabled = true; skip(items[Number(dataset.skip)]); drawWork(); }
  else if (dataset.packed) for (const file of packed![Number(dataset.packed)].files) saveFile(file);
  else if ("remove" in dataset) { const file = fileAt(button); if (file) removeFile(file); }
  else if ("get" in dataset) { const item = items.find(i => i.file === fileAt(button)); if (item) await saveItem(item); }
  else if ("copy" in dataset) {
    const [picture] = items.find(i => i.file === fileAt(button))!.results;
    say(await copyPicture(picture.bytes, picture.name) ? "The picture is copied" : "The picture could not be copied");
  }
});

root.addEventListener("input", e => {
  const el = e.target as HTMLInputElement;
  if (el.id === "cv-q") { query = el.value; showSearch(); }
});
root.addEventListener("change", e => {
  const el = e.target as HTMLSelectElement;
  if (el.id !== "cv-as") return;
  const option = getInputs()[Number(el.value)];
  if (el.value && option) readAs.set(kind, option); else readAs.delete(kind);
  if (!targets.has(kind) && option) {
    // Now that it is known, it can have a usual target too
    const first = ofKind(kind)[0], own = first.from;
    first.from = option;
    const usual = usualTarget(kind) ?? outputsOf(tabOf(option.format))[0];
    first.from = own;
    if (usual) setTarget(kind, usual);
    showTabOf(kind);
    render();
    $("#cv-as")?.focus();
  } else drawOptions();
  warmUp();
});
// Settings change what the button and the line beside it say
root.addEventListener("click", () => { if (view === "choose") drawEnd(); });

root.addEventListener("keydown", e => {
  const active = document.activeElement as HTMLElement, group = active.closest<HTMLElement>("[data-grid]");
  if (!group || active.getAttribute("role") !== "radio") return;
  const columns = getComputedStyle(active.parentElement!).gridTemplateColumns.split(" ").length;
  const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: columns, ArrowUp: -columns }[e.key];
  if (!step) return;
  e.preventDefault();
  const buttons = [...group.querySelectorAll<HTMLElement>("[role=radio]")].filter(b => b.offsetWidth), to = buttons[buttons.indexOf(active) + step];
  if (!to) return;
  to.focus();
  to.click();
});

dropFiles(root, files => void addFiles(files));
isWide.addEventListener("change", () => { if (view !== "empty") drawPile(table()); placeMark(); });

onFormats(() => {
  // The same formats, in the new list
  for (const map of [targets, readAs]) for (const [k, old] of map) {
    const list = map === targets ? getOutputs() : getInputs();
    const same = list.find(o => inputKey(o) === inputKey(old) && o.handler === old.handler) ?? list.find(o => inputKey(o) === inputKey(old));
    if (same) map.set(k, same); else map.delete(k);
  }
  for (const item of items) if (view !== "work") item.from = findInputOption(item.file);
  if (view === "choose" || view === "empty") render();
});

export function showPage() {
  if (view === "empty" || view === "choose") render(); // recent files, settings that were changed elsewhere
  setTitle();
}

/** True if it closed something */
export function escape(): boolean {
  if (view === "settings") { ACTIONS.back(null!); return true; }
  if (view === "pack") { show("choose"); return true; }
  if (query && (view === "choose" || view === "empty")) { ACTIONS.wipe(null!); return true; }
  return false;
}

render();
