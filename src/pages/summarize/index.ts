import "../speech/shared.css"; // the sheet of paper, waiting and the player
import "./summarize.css";
import { formatFileSize } from "../../app/files.ts";
import { openTool, type Page } from "../../app/shell.ts";
import { onSetting, settings } from "../../settings/store.ts";
import { makeSpeech } from "../../speech-tool.ts";
import { asAddress, modelDownload, ReadError, readAddress, readFile, summarize, wordsIn, type SumProgress } from "../../summarize-tool.ts";
import { voiceName } from "../../tts-voices.ts";
import { choice, escapeHtml, html, initStart, note, progressBar, switchButton } from "../../ui/kit.ts";
import { copyText, downloading, downloadNote, flash, saveBlob, speechWait, startPlayer, waitPanel, waveHtml, type WaitState } from "../speech/shared.ts";
import { icon } from "./icons.ts";

const root = document.getElementById("sum-view")!;
const picker = document.getElementById("sum-file-input") as HTMLInputElement;
const audio = document.getElementById("sum-audio") as HTMLAudioElement;
const $ = <T extends HTMLElement>(selector: string) => root.querySelector<T>(selector)!;

const state = {
  view: "start" as "start" | "web" | "text" | "working" | "done",
  /** Where the text comes from: its name, and the file if it is one */
  name: "Your text",
  file: null as File | null,
  /** The first page of a PDF */
  picture: null as HTMLCanvasElement | null,
  /** null while a file is being read */
  text: "" as string | null,
  address: "",
  /** The page of the address was refused, or why it could not be read */
  refused: null as { blocked: boolean; text: string } | null,
  summary: "",
  problem: "",
};
const MIN = 50, MAX = 500, LEAST_LETTERS = 20;
const words = (n: number) => `${n.toLocaleString("en-GB")} ${n === 1 ? "word" : "words"}`;
const readingTime = (n: number) => {
  if (n < 170) return `${Math.max(10, Math.round(n / 40) * 10)} seconds to read`;
  const minutes = Math.round(n / 230);
  return `${minutes.toLocaleString("en-GB")} minute${minutes === 1 ? "" : "s"} to read`;
};
const clamp = (n: number) => Math.max(MIN, Math.min(MAX, Math.round(n) || 150));

let endPlayer: (() => void) | null = null;
/** Whatever is running: opening a page, making it shorter, or the voice */
let job: AbortController | null = null;
const stop = () => { job?.abort(new DOMException("Stopped", "AbortError")); job = null; };
const begin = () => { stop(); return job = new AbortController(); };

// ── Views ──
function go(view: typeof state.view, change: Partial<typeof state> = {}, focus = "[data-first]") {
  endPlayer?.();
  endPlayer = null;
  Object.assign(state, { problem: "" }, change, { view });
  root.innerHTML = { start: startHtml, web: webHtml, text: textHtml, working: workingHtml, done: doneHtml }[view]();
  ({ start: startStart, web: startWeb, text: startText, working: () => {}, done: () => {} })[view]();
  if (state.file) showPage();
  if (state.problem) $(".problem")?.append(note(state.problem, { bad: true }));
  if (!root.offsetWidth) return; // done while another tool is open
  $(focus)?.focus({ preventScroll: true });
  window.scrollTo(0, 0);
}
const again = () => { stop(); go("start", { file: null, picture: null, text: "", summary: "", refused: null, name: "Your text" }); };

const header = (link = true) => `<div class="from"><h2 title="${escapeHtml(state.name)}">${escapeHtml(state.name)}</h2><span class="size">${state.text ? words(wordsIn(state.text)) : ""}</span>` +
  `${link ? `<button type="button" class="st-link" data-do="again">Start again</button>` : ""}</div>`;
const longText = (fixed: boolean, look = "") => `<div class="paper long ${look}"><textarea id="sum-text" ${fixed ? "readonly" : ""} aria-label="The whole text">${escapeHtml(state.text ?? "")}</textarea></div>`;
const filePage = () => `<div class="docf"><figure class="slide"><div class="win" aria-hidden="true"></div><figcaption><b>${escapeHtml(state.name)}</b><span>${formatFileSize(state.file!.size)}</span></figcaption></figure></div>`;
/** The real first page of a PDF, or how the text begins */
function showPage() {
  const page = root.querySelector(".docf .win");
  if (!page) return;
  if (state.picture) page.replaceChildren(state.picture);
  else page.textContent = state.text?.slice(0, 1600) ?? "";
}

function startHtml() {
  return `<div class="begin"><div class="start"><h1>What should be shorter?</h1><div class="any"><textarea id="sum-any" aria-label="Text or web address" placeholder="Paste text or a web address" data-first></textarea></div>
    <div class="problem"></div><div class="orf"><button type="button" class="go" data-do="continue" hidden>Continue</button><button type="button" class="go" data-do="pick">${icon("folder")}Choose a file</button><p>PDF, Word, web page or plain text. Or drop it here.</p></div></div></div>`;
}
function startStart() {
  const field = $<HTMLTextAreaElement>("#sum-any");
  initStart($(".start"), { onFiles: files => void takeFile(files[0]) });
  field.addEventListener("input", e => {
    if ((e as InputEvent).inputType === "insertFromPaste") { take(field.value); return; }
    const empty = !field.value.trim();
    $("[data-do=continue]").hidden = empty;
    $("[data-do=pick]").hidden = $(".orf p").hidden = !empty;
  });
  field.addEventListener("keydown", e => {
    if (e.key === "Enter" && !e.isComposing && (asAddress(field.value) || e.ctrlKey || e.metaKey)) { e.preventDefault(); take(field.value); }
  });
}
function take(value: string) {
  if (!value.trim()) return;
  const address = asAddress(value);
  if (address) go("web", { address, refused: null });
  else go("text", { text: value.trim(), name: "Your text", file: null, picture: null });
}

// ── A file ──
picker.addEventListener("change", () => {
  const file = picker.files?.[0];
  picker.value = "";
  if (file) void takeFile(file);
});
async function takeFile(file: File) {
  const own = begin();
  go("text", { file, name: file.name, picture: null, text: null });
  const mine = () => !own.signal.aborted && state.file === file;
  try {
    const text = await readFile(file, canvas => { if (mine()) { state.picture = canvas; showPage(); } });
    if (!mine()) return;
    state.text = text;
    showPage();
    $(".size").textContent = words(wordsIn(text));
    showLength();
  } catch (err: any) {
    if (!mine()) return;
    if (!(err instanceof ReadError)) console.error("[Summarize] Could not read the file:", err);
    again();
    $(".problem").append(note(err instanceof ReadError ? err.message : `${file.name} can’t be read: ${err?.message || err}`,
      { bad: true, action: err instanceof ReadError && err.why === "scan" ? ["Open in OCR", () => void openTool("ocr", { files: [file] })] : undefined }));
  }
}

// ── How short ──
const lengthName = (n: number) => n < 100 ? "50" : n <= 250 ? "150" : "400";
let download = 0;
let showLength = () => {};

function textHtml() {
  return `<div class="pair"><section>${header()}${state.file ? filePage() : longText(false)}</section><section class="ch"><h1>How short?</h1><div class="len"></div>
    <div class="exact"><input class="scale" id="sum-slider" type="range" min="${MIN}" max="${MAX}" step="10" aria-label="Length in words"><div class="st-num"><button type="button" data-step="-10" aria-label="Ten words less">${icon("minus")}</button><label><input id="sum-words" inputmode="numeric" maxlength="3" autocomplete="off" aria-label="Number of words"><span>words</span></label><button type="button" data-step="10" aria-label="Ten words more">${icon("plus")}</button></div></div>
    <div class="marks" aria-hidden="true"></div><div class="act"><div class="problem"></div><button type="button" class="go" data-do="run" data-first>Make it shorter</button><p class="q"></p></div></section></div>`;
}
function startText() {
  const pick = choice({ label: "Length", value: lengthName(settings.sumWords), options: [["50", "Short", "A few sentences"], ["150", "Medium", "A few paragraphs"], ["400", "Long", "About a page"]] as const, onChange: v => { settings.sumWords = +v; } });
  $(".len").append(pick.el);
  const slider = $<HTMLInputElement>("#sum-slider"), number = $<HTMLInputElement>("#sum-words"), field = root.querySelector<HTMLTextAreaElement>("#sum-text");
  slider.addEventListener("input", () => { settings.sumWords = +slider.value; });
  number.addEventListener("input", () => { number.value = number.value.replace(/\D/g, ""); show(clamp(+number.value), true); });
  // A new number takes the place of the old one
  number.addEventListener("focus", () => { number.select(); addEventListener("mouseup", () => setTimeout(() => { if (document.activeElement === number) number.select(); }), { once: true }); });
  number.addEventListener("change", () => { settings.sumWords = clamp(+number.value); show(settings.sumWords); });
  number.addEventListener("keydown", e => {
    const step = { ArrowUp: 10, ArrowDown: -10 }[e.key];
    if (step) { e.preventDefault(); settings.sumWords = clamp(settings.sumWords + step); }
  });
  for (const b of root.querySelectorAll<HTMLElement>("[data-step]")) b.addEventListener("click", () => { settings.sumWords = clamp(settings.sumWords + +b.dataset.step!); });
  field?.addEventListener("input", () => {
    state.text = field.value;
    $(".size").textContent = words(wordsIn(field.value));
    showLength();
  });

  const show = (n: number, typing = false) => {
    const { text } = state, total = text === null ? 0 : wordsIn(text), few = text !== null && text.trim().length < LEAST_LETTERS, same = text !== null && total <= n;
    pick.set(lengthName(n) as "50");
    slider.value = String(n);
    if (!typing) number.value = String(n);
    $("[data-step='-10']").toggleAttribute("disabled", n <= MIN);
    $("[data-step='10']").toggleAttribute("disabled", n >= MAX);
    // One mark is ten words, or more for a long text, so that there are never more than 120
    const each = total > 1200 ? Math.ceil(total / 1200) * 10 : 10, all = text === null ? Math.round(n / each) : Math.ceil(total / each), chosen = Math.min(all, Math.max(1, Math.round(n / each)));
    const block = (big: string, small: string) => `<div><b>${big}</b><span>${small}</span></div>`;
    $(".marks").innerHTML = `<div class="cnt">${text === null ? "" : block(words(total), total ? readingTime(total) : "Nothing here yet")}${few ? "" : block(same ? words(total) : `About ${words(n)}`, readingTime(Math.min(n, total || n)))}</div>` +
      `<i class="k"></i>`.repeat(few ? 0 : chosen) + "<i></i>".repeat(few ? all : all - chosen);
    $<HTMLButtonElement>("[data-do=run]").disabled = few;
    $(".act>.q").textContent = text === null ? "Reading the file" : few ? "Paste some more text first" : same ? "This text is already that short, so it stays as it is."
      : `${download ? downloadNote(download) + " " : ""}Works best with English text.`;
  };
  showLength = () => show(clamp(settings.sumWords));
  showLength();
}
onSetting(["sumWords", "cacheModels"], () => { if (state.view === "text") showLength(); });
onSetting(["sumModel", "aiDevice"], () => void modelDownload().then(mb => { download = mb; if (state.view === "text") showLength(); }), { now: true });

// ── A web page ──
function webHtml() {
  const { refused } = state;
  return `<div class="web"><h1>Open this page?</h1><form class="adr"><label class="st-key"><input id="sum-address" type="text" inputmode="url" autocomplete="url" spellcheck="false" value="${escapeHtml(state.address)}" aria-label="Web address"></label><button class="go" data-first>${refused ? "Try again" : "Open page"}</button></form>
    <div class="opening" role="status"></div><div class="refused"></div><div class="els"><button type="button" class="st-link" data-do="again">Paste text or choose a file instead</button></div></div>`;
}
function startWeb() {
  const { refused } = state, box = $(".refused");
  if (refused?.blocked) {
    const say = () => refused.text || (settings.sumProxy ? "The helper service can get it for you. Press Try again." : "You can copy the text there and paste it here, or let a helper service get the page.");
    const card = html(`<section class="stopd" role="alert"><h2>This website doesn’t let other sites open its pages</h2><p></p><div class="st-row"><div class="st-t"><div class="st-lb"><span>Use a helper service</span><em class="st-on">Online</em></div>
      <p class="st-h">The address of the page is sent to allorigins.win or codetabs.com, which send the page back. Stays on until you turn it off.</p></div></div></section>`);
    const helper = switchButton({ label: "Use a helper service", value: settings.sumProxy, onChange: on => { settings.sumProxy = on; } });
    card.querySelector(".st-row")!.append(helper.el);
    card.querySelector("p")!.textContent = say();
    showHelper = on => { helper.set(on); refused.text = ""; card.querySelector("p")!.textContent = say(); };
    box.append(card);
  } else if (refused) box.append(note(refused.text, { bad: true }));
  $("form").addEventListener("submit", e => { e.preventDefault(); void openAddress(); });
}
let showHelper: (on: boolean) => void = () => {};
onSetting("sumProxy", on => { if (state.view === "web") showHelper(on); });

async function openAddress() {
  const typed = $<HTMLInputElement>("#sum-address").value.trim(), address = asAddress(typed) ?? asAddress(`https://${typed}`);
  state.address = typed;
  if (!address || !/\./.test(new URL(address).hostname) && new URL(address).hostname !== "localhost") {
    go("web", { refused: { blocked: false, text: "This is not a web address. It should look like https://example.com/page" } }, "#sum-address");
    return;
  }
  const own = begin(), bar = progressBar("Opening the page");
  bar.set(null);
  $(".refused").replaceChildren();
  $(".opening").replaceChildren(bar.el, html(`<p class="q">Opening the page</p>`));
  $<HTMLButtonElement>(".adr .go").disabled = true;
  try {
    const text = await readAddress(address, own.signal);
    if (own.signal.aborted) return;
    go("text", { text, name: new URL(address).hostname.replace(/^www\./, ""), file: null, picture: null, refused: null });
  } catch (err: any) {
    if (own.signal.aborted) return;
    if (!(err instanceof ReadError)) console.error("[Summarize] Could not open the page:", err);
    go("web", { address, refused: { blocked: err instanceof ReadError && err.why === "blocked", text: err instanceof ReadError ? err.message : `It didn’t work: ${err?.message || err}` } });
  }
}

// ── Making it shorter ──
const workingHtml = () => `<div class="pair"><section>${header(false)}${state.file ? filePage() : longText(true)}</section><section class="waits"></section></div>`;

function waitState(p: SumProgress): WaitState {
  if (p.step === "parts") {
    return { title: "Making it shorter", part: p.total > 1 ? p.done / p.total : null, line: p.total > 1 ? `Part ${p.done + 1} of ${p.total}` : "", hint: wordsIn(state.text!) > 1000 ? "A long text is read in parts" : "" };
  }
  // The first files are small, and say nothing about the big ones
  const known = p.downloading && p.total > 20 * 2 ** 20;
  return { title: "Getting ready to read", part: known ? p.loaded / p.total : null, ...(known ? downloading(p.loaded / 2 ** 20, p.total / 2 ** 20) : {}) };
}
async function run() {
  if ((state.text ?? "x".repeat(LEAST_LETTERS)).trim().length < LEAST_LETTERS || state.view !== "text") return;
  if (state.text === null) { // the file is still being read: go on as soon as it is there
    const { file } = state, button = $<HTMLButtonElement>("[data-do=run]");
    button.disabled = true;
    const timer = setInterval(() => {
      if (state.file !== file || state.view !== "text") clearInterval(timer);
      else if (state.text !== null) { clearInterval(timer); void run(); }
    }, 100);
    return;
  }
  const own = begin(), wait = waitPanel(() => { stop(); go("text", {}, "[data-do=run]"); });
  go("working");
  $(".waits").append(wait.el);
  wait.set({ title: "Getting ready to read", part: null });
  wait.cancel.focus({ preventScroll: true });
  try {
    const summary = await summarize(state.text, clamp(settings.sumWords), { signal: own.signal, onProgress: p => wait.set(waitState(p)) });
    if (!own.signal.aborted) go("done", { summary });
  } catch (err: any) {
    if (own.signal.aborted) return;
    console.error("[Summarize] Failed:", err);
    go("text", { problem: `It didn’t work: ${err?.message || err}` });
  }
}

// ── The result ──
const paragraphs = (text: string) => text.split(/\n\s*\n/).map(p => `<p>${escapeHtml(p)}</p>`).join("");
function doneHtml() {
  const short = wordsIn(state.summary), long = wordsIn(state.text!);
  return `<div class="done"><div class="pair"><section>${header()}${longText(true, "old")}</section><section><div class="from"><h2>${words(short)}</h2><span>${short < long ? `${Math.max(1, Math.round(short / long * 100))}% of the text, ${readingTime(short)}` : "It was already short enough"}</span><button type="button" class="st-b" data-do="length">Change length</button></div>
    <div class="paper short"><div class="tx" id="sum-result" tabindex="0" role="document" aria-label="Summary">${paragraphs(state.summary)}</div></div>
    <div class="acts3"><button type="button" class="go" data-do="copy" data-first>${icon("copy")}<span aria-live="polite">Copy</span></button><button type="button" class="st-b" data-do="save">${icon("down")}<span aria-live="polite">Download</span></button><button type="button" class="st-b" data-do="aloud">${icon("speech")}Read aloud</button></div>
    <div class="problem"></div><div class="pl" hidden></div></section></div></div>`;
}

async function readAloud() {
  const own = begin(), box = $(".pl"), button = $<HTMLButtonElement>("[data-do=aloud]"), name = voiceName(settings.ttsVoice).replace(/, quick$/, ""), text = state.summary;
  $(".done .problem").replaceChildren();
  const bar = progressBar(), cancel = html(`<button type="button" class="st-link">Cancel</button>`), line = html(`<p><b role="status"></b><span class="q"></span></p>`);
  box.replaceChildren(line, bar.el, cancel);
  box.hidden = false;
  button.hidden = true;
  const close = () => { box.hidden = true; button.hidden = false; button.focus({ preventScroll: true }); };
  cancel.addEventListener("click", () => { stop(); close(); });
  cancel.focus({ preventScroll: true });
  const set = (w: WaitState) => {
    if (line.firstChild!.textContent !== w.title) line.firstChild!.textContent = w.title;
    line.lastChild!.textContent = w.line ?? "";
    bar.set(w.part);
  };
  set({ title: `Getting ${name}’s voice`, part: null });
  try {
    const speech = await makeSpeech(text, { signal: own.signal, onProgress: p => set(speechWait(name, p)) });
    if (own.signal.aborted || state.view !== "done") return;
    box.innerHTML = `<div class="pc2"><button type="button" class="pp" data-play></button><button type="button" data-jump="-10" aria-label="Back 10 seconds">${icon("b10")}10</button><time data-now></time>${waveHtml(speech.peaks.filter((_, i) => i % 2 === 0), 46)}<time data-end></time><button type="button" data-jump="10" aria-label="Forward 10 seconds">10${icon("f10")}</button></div>`;
    const view = $("#sum-result");
    $(".done").classList.add("hear");
    $("[data-do=copy]").classList.replace("go", "st-b");
    endPlayer = startPlayer({ audio, speech, text, view, words: view, controls: box });
    box.querySelector<HTMLElement>("[data-play]")!.focus({ preventScroll: true });
  } catch (err: any) {
    if (own.signal.aborted) return;
    console.error("[Summarize] Reading aloud failed:", err);
    close();
    $(".done .problem").append(note(`It didn’t work: ${err?.message || err}`, { bad: true }));
  }
}

root.addEventListener("click", e => {
  const button = (e.target as HTMLElement).closest<HTMLElement>("[data-do]");
  switch (button?.dataset.do) {
    case "continue": take($<HTMLTextAreaElement>("#sum-any").value); break;
    case "pick": picker.click(); break;
    case "again": again(); break;
    case "run": void run(); break;
    case "length": stop(); go("text"); break;
    case "copy": void copyText(state.summary).then(ok => flash(button.querySelector("span")!, ok ? "Copied" : "Copying isn’t allowed here")); break;
    case "save": saveBlob(new Blob([state.summary], { type: "text/plain" }), "summary.txt"); flash(button.querySelector("span")!, "Saved"); break;
    case "aloud": void readAloud(); break;
  }
});

go("start");

export const page: Page = {
  show: () => { if (state.view === "start") $("#sum-any").focus({ preventScroll: true }); },
  hide: () => audio.pause(),
  addFiles: files => { if (state.view !== "working") void takeFile(files[0]); },
};
