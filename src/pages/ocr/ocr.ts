import { triggerDownload } from "../../app/files.ts";
import { chooseEngine, recognizeText, type OcrQuad } from "../../ocr/index.ts";
import { onSetting, settings } from "../../settings/store.ts";
import { arrowKeys, initStart, markChosen, note, progressBar } from "../../ui/kit.ts";
import { icon } from "./icons.ts";
import type { Spoken } from "./listen.ts";
import { isPdf, openSource, type Source } from "./source.ts";
import { countText, editorFor, groupsIn, textOf, type Line, type LineId, type PageText } from "./text.ts";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const section = $("ocr-page"), windowEl = $("ocr-window"), thumbs = $("ocr-thumbs"), textEl = $("ocr-result"), spokenEl = $("ocr-spoken");

type View = "empty" | "pick" | "working" | "done" | "listen";
let view: View = "empty";
let source: Source | null = null;
/** The page of the file on screen */
let shown = 0;
/** What was read, one for each page. Empty until everything is. */
let pages: PageText[] = [];
let readIn = "eng";

const LANGUAGES = [
  ["eng", "English"], ["spa", "Spanish"], ["fra", "French"], ["deu", "German"], ["ita", "Italian"], ["por", "Portuguese"], ["pol", "Polish"], ["rus", "Russian"],
  ["jpn", "Japanese"], ["kor", "Korean"], ["chi_sim", "Chinese (Simplified)"], ["chi_tra", "Chinese (Traditional)"], ["ara", "Arabic"], ["hin", "Hindi"],
] as const;
/** What the readers download the first time, in MB */
const READER_SIZE = { ppocr: 36, tesseract: 6 };

const size = (bytes: number) => bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${+(bytes / 1024 / 1024).toFixed(1)} MB`;
const baseName = () => source!.file.name.replace(/\.[^.]+$/, "");
const canHover = matchMedia("(hover: hover)");

/** A message in the view that is open now, or none */
function tell(text = "", bad = false) {
  for (const place of section.querySelectorAll<HTMLElement>("[data-tell]")) {
    const here = text !== "" && place.dataset.tell === view;
    place.replaceChildren(...here ? [note(text, { bad })] : []);
    if (here && bad) place.scrollIntoView({ block: "nearest" });
  }
}

// ── The file ──
initStart($("ocr-start"), { input: $<HTMLInputElement>("ocr-file-input"), onFiles: addFiles });
$("ocr-swap").addEventListener("click", () => $("ocr-file-input").click());

let opening = 0;
/** One file at a time, from the file picker, another tool, dropped or pasted */
export async function addFiles(files: File[]) {
  if (view === "working") { tell("Another file can be opened when this is done."); return; }
  const file = files.find(f => isPdf(f) || f.type.startsWith("image/") || /\.(tiff?|hei[cf]|avif|bmp)$/i.test(f.name));
  if (!file) { tell(`${files[0].name} is not a picture or a PDF.`, true); return; }
  const turn = ++opening;
  section.setAttribute("aria-busy", "true");
  let next: Source;
  try {
    next = await openSource(file);
  } catch (error) {
    if (turn !== opening) return;
    console.warn("[OCR] Can't open the file:", error);
    tell((error as Error)?.name === "PasswordException" ? `${file.name} is locked with a password, so it can’t be read here.`
      : `${file.name} could not be opened. It may be damaged.`, true);
    return;
  } finally {
    if (turn === opening) section.removeAttribute("aria-busy");
  }
  // Another one was chosen, or the old one is being read by now
  if (turn !== opening || (view as View) === "working") { next.close(); return; }
  stopListening();
  source?.close();
  source = next;
  pages = [];
  $("ocr-name").textContent = $("ocr-name").title = file.name;
  $("ocr-size").textContent = `${next.pages > 1 ? `${next.pages} pages, ` : ""}${size(file.size)}`;
  section.classList.toggle("paged", next.pages > 1);
  drawThumbs();
  show("pick");
  tell(files.length > 1 ? "One file at a time. This is the first one." : "");
  await showPage(0);
}

// ── The page on screen ──
/** width / height of the picture on screen, 0 if it can't be shown */
let ratio = 0;
let drawing = 0;

async function showPage(number: number) {
  const from = source!, turn = ++drawing;
  shown = number;
  [...thumbs.children].forEach((b, i) => b.setAttribute("aria-current", String(i === number)));
  const thumb = thumbs.children[number] as HTMLElement | undefined;
  if (thumb) thumbs.scrollTo({ top: thumb.offsetTop - thumbs.clientHeight / 3, left: thumb.offsetLeft - thumbs.clientWidth / 3 });
  const canvas = await from.draw(number, 1200).catch(error => { console.warn("[OCR] Can't draw the page:", error); return null; });
  if (turn !== drawing) return;
  ratio = canvas ? canvas.width / canvas.height : 0;
  windowEl.replaceChildren();
  windowEl.scrollTop = 0;
  windowEl.classList.toggle("blank", !canvas);
  if (canvas) {
    const paper = document.createElement("div");
    paper.className = "oz-paper";
    paper.append(canvas, document.createElementNS("http://www.w3.org/2000/svg", "svg"));
    windowEl.append(paper);
    windowEl.setAttribute("aria-label", source!.pages > 1 ? `Page ${number + 1}` : "Your picture");
    lightFrom(canvas);
  } else {
    windowEl.innerHTML = "<p>This browser can’t show this picture. Its text may still be readable.</p>";
    $("ocr-slide").style.removeProperty("--p");
  }
  drawPlaces();
}

/** The picture lights the table. On a dark one the marks have to be light. */
function lightFrom(canvas: HTMLCanvasElement) {
  const small = document.createElement("canvas");
  small.width = 60;
  small.height = 80;
  const ctx = small.getContext("2d", { willReadFrequently: true })!;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, 60, 80);
  ctx.drawImage(canvas, 0, 0, canvas.width, Math.min(canvas.height, canvas.width * 1.4), 0, 0, 60, 80);
  $("ocr-slide").style.setProperty("--p", `url(${small.toDataURL("image/jpeg", .7)})`);
  const { data } = ctx.getImageData(0, 0, 60, 80);
  let light = 0;
  for (let i = 0; i < data.length; i += 4) light += data[i] * .3 + data[i + 1] * .59 + data[i + 2] * .11;
  windowEl.classList.toggle("dark", light / (data.length / 4) < 90);
}

const thumbSeen = new IntersectionObserver(entries => {
  for (const { isIntersecting, target } of entries) {
    if (!isIntersecting) continue;
    thumbSeen.unobserve(target);
    const from = source!, number = [...thumbs.children].indexOf(target);
    void from.draw(number, 176).then(canvas => { if (from === source && canvas) target.querySelector("i")!.append(canvas); }).catch(() => {});
  }
}, { root: thumbs, rootMargin: "300px" });

function drawThumbs() {
  thumbSeen.disconnect();
  thumbs.hidden = source!.pages < 2;
  thumbs.replaceChildren();
  if (thumbs.hidden) return;
  thumbs.innerHTML = Array.from({ length: source!.pages }, (_, i) => `<button type="button" aria-label="Page ${i + 1}"><i></i><span>${i + 1}</span></button>`).join("");
  for (const button of thumbs.children) thumbSeen.observe(button);
}
thumbs.addEventListener("click", e => {
  const button = (e.target as HTMLElement).closest("button");
  if (!button) return;
  const number = [...thumbs.children].indexOf(button);
  hit = null;
  void showPage(number);
  const heading = view === "done" && textEl.querySelector<HTMLElement>(`[data-page="${number}"]`);
  if (heading) scrollText(heading, "start");
});

// ── Places: which line of the text is where in the picture ──
/** The line that is marked now, in the text and in the picture */
let hit: LineId | null = null;
/** While a page is being read: the lines that were found on it */
let found: { page: number; places: OcrQuad[]; read: Set<number> } = { page: -1, places: [], read: new Set() };

/** A little room around the letters, so that the line of the mark isn't on them */
function grow([a, b, c, d]: OcrQuad): OcrQuad {
  const down = [(d[0] - a[0]) * .1, (d[1] - a[1]) * .1], length = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1, room = Math.hypot(down[0], down[1]) / length;
  const right = [(b[0] - a[0]) * room, (b[1] - a[1]) * room];
  const move = (p: typeof a, x: number, y: number): typeof a => [p[0] + x * right[0] + y * down[0], p[1] + x * right[1] + y * down[1]];
  return [move(a, -1, -1), move(b, 1, -1), move(c, 1, 1), move(d, -1, 1)];
}

const polygon = (place: OcrQuad, more = "") => `<polygon points="${place.map(([x, y]) => `${x.toFixed(5)},${y.toFixed(5)}`).join(" ")}"${more}/>`;

function drawPlaces() {
  const svg = windowEl.querySelector("svg");
  if (!svg) return;
  svg.setAttribute("viewBox", "0 0 1 1");
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("aria-hidden", "true");
  if (view === "working") {
    svg.innerHTML = found.page === shown ? found.places.map((place, i) => polygon(place, ` class="box${found.read.has(i) ? " got" : ""}"`)).join("")
      : (pages[shown]?.places ?? []).flat().map(place => polygon(place, ' class="box got"')).join("");
  } else {
    svg.innerHTML = (view === "pick" ? [] : pages[shown]?.places ?? []).map((places, i) => places.map(place => polygon(place, ` data-l="${shown}-${i}"`)).join("")).join("");
  }
  if (hit) markIn(windowEl, hit);
}

const markIn = (where: HTMLElement, id: LineId | null) => {
  for (const el of where.querySelectorAll(".hit")) el.classList.remove("hit");
  return id ? [...where.querySelectorAll<HTMLElement | SVGElement>(`[data-l="${id}"]`)].map(el => { el.classList.add("hit"); return el; }) : [];
};

/** Marks a line in the text and in the picture, and brings it into sight on the other side */
async function mark(id: LineId | null, from: "text" | "picture" | "voice" | "click" = "text") {
  if (id === hit && from !== "click") return;
  hit = id;
  const [line] = markIn(textEl, id);
  if (id && from !== "picture" && from !== "click") {
    const page = +id.split("-")[0];
    if (page !== shown) await showPage(page);
    if (hit !== id) return;
  }
  const [place] = markIn(windowEl, id);
  if (place && (from === "text" || from === "voice")) {
    const box = windowEl.getBoundingClientRect(), at = place.getBoundingClientRect();
    if (at.top < box.top + 12 || at.bottom > box.bottom - 12) windowEl.scrollBy({ top: (at.top + at.bottom - box.top - box.bottom) / 2, behavior: "smooth" });
  }
  if (from === "click" && line) scrollText(line as HTMLElement, "center");
}

/** On a phone the text is part of the page, otherwise it scrolls in its own box */
function scrollText(to: HTMLElement, block: "start" | "center") {
  if (textEl.scrollHeight > textEl.clientHeight + 1 && getComputedStyle(textEl).overflowY !== "visible") {
    const down = to.getBoundingClientRect().top - textEl.getBoundingClientRect().top;
    textEl.scrollBy({ top: down - (block === "start" ? 12 : textEl.clientHeight / 2), behavior: "smooth" });
  } else to.scrollIntoView({ block, behavior: "smooth" });
}

const lineAt = (e: Event) => (e.target as Element).closest<HTMLElement>("[data-l]")?.dataset.l;
windowEl.addEventListener("click", e => { const id = lineAt(e); if (id && view === "done") void mark(id, "click"); });
windowEl.addEventListener("mouseover", e => { const id = lineAt(e); if (id && view === "done" && canHover.matches) void mark(id, "picture"); });
textEl.addEventListener("mouseover", e => { const id = lineAt(e); if (id && canHover.matches) void mark(id); });
document.addEventListener("selectionchange", () => {
  if (view !== "done") return;
  const node = getSelection()?.anchorNode, el = node instanceof Element ? node : node?.parentElement;
  if (el && textEl.contains(el)) { const id = el.closest<HTMLElement>("[data-l]")?.dataset.l; if (id) void mark(id); }
});

// ── Language ──
const langs = $("ocr-langs"), langSelect = $<HTMLSelectElement>("ocr-lang");
langs.innerHTML = LANGUAGES.map(([value, name]) => `<button type="button" class="st-b" role="radio" data-v="${value}"><b>${name}</b><i></i></button>`).join("");
langSelect.innerHTML = LANGUAGES.map(([value, name]) => `<option value="${value}">${name}</option>`).join("");
const langButtons = [...langs.children] as HTMLElement[];
const chooseLanguage = (b: HTMLElement) => { settings.ocrLanguage = b.dataset.v!; };
langs.addEventListener("click", e => { const b = (e.target as HTMLElement).closest("button"); if (b) chooseLanguage(b); });
arrowKeys(langs, langButtons, chooseLanguage);
langSelect.addEventListener("change", () => { settings.ocrLanguage = langSelect.value; });
onSetting("ocrLanguage", language => {
  langSelect.value = language;
  markChosen(langButtons, b => b.dataset.v === language);
  void drawDownloadNote();
}, { now: true });

async function drawDownloadNote() {
  const engine = await chooseEngine(settings.ocrLanguage, source?.pages);
  $("ocr-download-note").innerHTML = `The first time, this downloads about ${READER_SIZE[engine]} MB.<br>Your file stays on this device.`;
}

// ── Reading ──
const bar = progressBar();
$("ocr-progress").append(bar.el);
let job: AbortController | null = null;

$("ocr-extract-btn").addEventListener("click", () => void read());
$("ocr-cancel").addEventListener("click", () => job?.abort());

/** What an engine says, in the words of this page */
function stepOf(message: string): [step: string, detail: string] {
  if (/recogni[sz]ing/i.test(message)) return ["Reading the words", ""];
  if (/finding/i.test(message)) return ["Finding the text", ""];
  return ["Getting the reader ready", message.match(/[\d.]+ \/ [\d.]+ MB/)?.[0] ?? ""];
}

async function read() {
  if (!source || view === "working") return;
  const { signal } = job = new AbortController(), from = source, count = from.pages, lang = settings.ocrLanguage;
  const done: PageText[] = [], before = pages;
  let far = 0;
  const progress = (part: number, step: string, detail: string, page: number) => {
    far = Math.max(far, part);
    bar.set(far);
    $("ocr-percent").innerHTML = `${Math.floor(far * 100)}<small>%</small>`;
    if ($("ocr-step").textContent !== step) $("ocr-step").textContent = step;
    $("ocr-which").textContent = detail || (count > 1 ? `Page ${page + 1} of ${count}` : from.file.name);
  };
  pages = done;
  hit = null;
  found = { page: -1, places: [], read: new Set() };
  $("ocr-work-title").textContent = from.pdf ? "Reading your PDF" : "Reading your picture";
  show("working");
  progress(0, "Getting the reader ready", "", 0);
  tell();
  scrollTo(0, 0);
  $("ocr-work-title").focus({ preventScroll: true });
  try {
    const engine = await chooseEngine(lang, count);
    for (let page = 0; page < count; page++) {
      signal.throwIfAborted();
      if (page !== shown || page === 0) void showPage(page);
      // One page at a time: a long document would not fit in memory at once
      const { image, width, height } = await from.toRead(page);
      const part = (quad: OcrQuad) => grow(quad).map(([x, y]) => [x / width, y / height]) as OcrQuad;
      const result = await recognizeText(image, lang, engine, (percent, message) => progress((page + percent / 100) / count, ...stepOf(message), page), {
        signal,
        onFound(quads) { if (signal.aborted) return; found = { page, places: quads.map(part), read: new Set() }; drawPlaces(); },
        onRead(numbers) { if (signal.aborted) return; for (const n of numbers) found.read.add(n); progress(far, "Reading the words", "", page); drawPlaces(); },
      });
      if (image instanceof HTMLCanvasElement) image.width = image.height = 0;
      done.push({ text: result.text, places: width ? result.places.map(line => line.map(part)) : [] });
      if (page === shown) drawPlaces();
    }
    readIn = lang;
    showText();
  } catch (error) {
    pages = before;
    show("pick");
    if (!signal.aborted) {
      console.error("[OCR] Error:", error);
      tell("The text could not be read. The file may be damaged, or the reader could not be downloaded.", true);
    }
    if (section.contains(document.activeElement) || document.activeElement === document.body) $("ocr-extract-btn").focus({ preventScroll: true });
  } finally {
    job = null;
  }
}

// ── The text ──
const allText = (between: (text: string, page: number) => string, gap: string) => pages.map((page, i) => between(page.text, i)).join(gap);

function showText() {
  textEl.replaceChildren();
  const many = pages.length > 1;
  pages.forEach((page, i) => {
    if (many) {
      const heading = document.createElement("h2");
      heading.dataset.page = String(i);
      heading.textContent = `Page ${i + 1}`;
      textEl.append(heading);
    }
    // All pages of a document are about the same shape. Only the size of headings depends on it.
    page.editor = editorFor(page, i, ratio || .7, `Text${many ? ` of page ${i + 1}` : ""}, you can change it`);
    page.editor.addEventListener("input", () => { page.text = textOf(groupsIn(page.editor!)); drawCount(); });
    textEl.append(page.editor);
  });
  textEl.scrollTop = 0;
  show("done");
  tell(pages.some(page => page.text) ? "" : "If there is text in it, a sharper or larger picture may help.");
  if (shown) void showPage(0); else drawPlaces();
  scrollTo(0, 0);
  if (!section.classList.contains("hidden")) $("ocr-title").focus({ preventScroll: true });
}

function drawCount() {
  const count = countText(allText(text => text, "\n"), readIn);
  $("ocr-title").textContent = view === "listen" ? "Reading aloud" : count || "No text found";
  for (const id of ["ocr-copy-btn", "ocr-download-btn", "ocr-read-aloud-btn"]) $<HTMLButtonElement>(id).disabled = !count || id === "ocr-read-aloud-btn" && !!making;
}

const backToPick = () => { stopListening(); show("pick"); scrollTo(0, 0); (langButtons.find(b => b.tabIndex === 0 && b.offsetParent) ?? langSelect).focus({ preventScroll: true }); };
$("ocr-again").addEventListener("click", backToPick);
$("ocr-return").addEventListener("click", () => { show("done"); $("ocr-title").focus({ preventScroll: true }); });

/** Another word on a button for a moment */
function say(button: HTMLElement, text: string) {
  const label = button.querySelector<HTMLElement>("span, b")!;
  label.dataset.was ??= label.textContent!;
  label.textContent = text;
  setTimeout(() => { label.textContent = label.dataset.was!; }, 1500);
}
function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  triggerDownload(url, name);
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

$("ocr-copy-btn").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(allText(text => text, "\n\n").trim());
    say($("ocr-copy-btn"), "Copied");
    tell();
  } catch {
    tell("This browser didn’t allow copying. You can select the text and copy it yourself.", true);
  }
});
$("ocr-download-btn").addEventListener("click", () => {
  const line = "━".repeat(40);
  const text = pages.length > 1 ? allText((t, i) => `${line}\n  Page ${i + 1}\n${line}\n\n${t}`, "\n\n\n") : pages[0].text;
  download(new Blob([text], { type: "text/plain" }), `${baseName()}.txt`);
  say($("ocr-download-btn"), "Downloaded");
});

// ── Reading aloud ──
const audio = new Audio(), seek = $<HTMLInputElement>("ocr-seek"), voiceRow = $("ocr-voice");
audio.preload = "auto";
const voiceBar = progressBar("Making the sound");
voiceRow.querySelector("span")!.after(voiceBar.el);
let listening: typeof import("./listen.ts") | null = null;
let spoken: Spoken | null = null, spokenKey = "", spokenUrl = "", word = -1;
/** The sound is being made */
let making: AbortController | null = null;

$("ocr-read-aloud-btn").addEventListener("click", () => void readAloud());
voiceRow.querySelector("button")!.addEventListener("click", stopMaking);

function stopMaking() {
  making?.abort();
  making = null;
  voiceRow.hidden = true;
  drawCount();
}

async function readAloud() {
  if (making) return;
  const { signal } = making = new AbortController();
  // Between two pages the voice says so
  const groups: Line[][] = [];
  pages.forEach((page, i) => {
    const own = groupsIn(page.editor!);
    if (own.length && groups.length) groups.push([{ id: null, text: `Moving to page ${i + 1}.` }]);
    groups.push(...own);
  });
  const step = (text: string, part: number) => {
    const status = voiceRow.querySelector("span")!;
    if (status.textContent !== text) status.textContent = text;
    voiceBar.set(part);
  };
  tell();
  step("Getting the voice", 0);
  voiceRow.hidden = false;
  drawCount();
  try {
    listening ??= await import("./listen.ts");
    signal.throwIfAborted();
    const key = listening.keyOf(groups);
    if (!spoken || key !== spokenKey) {
      const next = await listening.speak(groups, signal, step);
      forgetSound();
      spoken = next;
      spokenKey = key;
      spokenUrl = URL.createObjectURL(next.sound);
      audio.src = spokenUrl;
      drawSpoken();
    }
    stopMaking();
    startListening();
  } catch (error) {
    if (signal.aborted) return;
    console.error("[OCR] Reading aloud:", error);
    stopMaking();
    tell("The sound could not be made. The voice may not have been downloaded.", true);
  }
}

function forgetSound() {
  audio.pause();
  if (spokenUrl) { audio.removeAttribute("src"); audio.load(); URL.revokeObjectURL(spokenUrl); }
  spoken = null;
  spokenKey = spokenUrl = "";
}

function drawSpoken() {
  const { html, words, loudness } = spoken!;
  spokenEl.replaceChildren(html);
  const seconds = words.at(-1)?.end ?? 0;
  seek.max = String(seconds);
  $("ocr-length").textContent = listening!.formatTime(seconds);
  $("ocr-wave").innerHTML = loudness.map((loud, i) => { const h = 3 + 51 * loud; return `<rect x="${i * 4 + .8}" y="${28 - h / 2}" width="2.4" height="${h}" rx="1.2"/>`; }).join("");
}

function startListening() {
  show("listen");
  word = -1;
  audio.currentTime = 0;
  spokenEl.scrollTop = 0;
  followVoice();
  $("ocr-play-btn").focus({ preventScroll: true });
  audio.play().catch(() => {}); // some browsers want a click first
}

/** Marks the word that is spoken now, its sentence, and its line in the picture */
function followVoice() {
  if (view !== "listen" || !spoken) return;
  const { words, lines, sentences } = spoken, now = audio.currentTime, all = words.at(-1)?.end || 1;
  seek.value = String(now);
  seek.setAttribute("aria-valuetext", `${listening!.formatTime(now)} of ${listening!.formatTime(all)}`);
  $("ocr-now").textContent = listening!.formatTime(now);
  const bars = $("ocr-wave").children, upTo = now / all * bars.length;
  for (let i = 0; i < bars.length; i++) bars[i].classList.toggle("on", i < upTo);
  const next = listening!.findWordAtTime(words, now);
  if (next === word || next < 0) return;
  words[word]?.el.classList.remove("say");
  if (sentences[next] !== sentences[word]) {
    for (const el of spokenEl.querySelectorAll(".sen")) el.classList.remove("sen");
    for (let i = sentences.indexOf(sentences[next]); sentences[i] === sentences[next]; i++) words[i].el.classList.add("sen");
  }
  word = next;
  const { el } = words[word];
  el.classList.add("say");
  const box = spokenEl.getBoundingClientRect(), at = el.getBoundingClientRect();
  if (at.top < box.top + 10 || at.bottom > box.bottom - 60) spokenEl.scrollBy({ top: at.top - box.top - box.height / 3 });
  if (lines[word]) void mark(lines[word], "voice");
}
function follow() {
  followVoice();
  if (!audio.paused) requestAnimationFrame(follow);
}
const drawPlay = () => {
  $("ocr-play-btn").innerHTML = icon(audio.paused ? "play" : "pause");
  $("ocr-play-btn").setAttribute("aria-label", audio.paused ? "Play" : "Pause");
};
drawPlay();
audio.addEventListener("play", () => { drawPlay(); follow(); });
audio.addEventListener("pause", drawPlay);
for (const event of ["seeked", "timeupdate"]) audio.addEventListener(event, () => { if (audio.paused) followVoice(); });

const jump = (to: number) => { audio.currentTime = Math.max(0, Math.min(audio.duration || 0, to)); followVoice(); };
$("ocr-play-btn").addEventListener("click", () => { if (audio.paused) void audio.play().catch(() => {}); else audio.pause(); });
$("ocr-skip-back").addEventListener("click", () => jump(audio.currentTime - 10));
$("ocr-skip-forward").addEventListener("click", () => jump(audio.currentTime + 10));
seek.addEventListener("input", () => jump(+seek.value));
$("ocr-download-audio-btn").addEventListener("click", () => { download(spoken!.sound, `${baseName()}.wav`); say($("ocr-download-audio-btn"), "Downloaded"); });
$("ocr-tts-close").addEventListener("click", closeListening);

function closeListening() {
  audio.pause();
  show("done");
  $("ocr-read-aloud-btn").focus({ preventScroll: true });
}
/** Before another file or language */
function stopListening() {
  stopMaking();
  forgetSound();
}

// ── Moments ──
function show(next: View) {
  view = next;
  section.dataset.view = view;
  for (const part of section.querySelectorAll<HTMLElement>("[data-on]")) part.hidden = !part.dataset.on!.split(" ").includes(view);
  $("ocr-return").hidden = !pages.length;
  tell();
  if (view === "pick") void drawDownloadNote();
  if (view === "done" || view === "listen") drawCount();
  if (source) drawPlaces();
}
show("empty");

/** The page is left. Reading a file goes on, sound doesn't. */
export function hide() {
  if (making) stopMaking();
  audio.pause();
}
/** True if Escape closed something */
export function escape(): boolean {
  if (making) { stopMaking(); return true; }
  if (view !== "listen") return false;
  closeListening();
  return true;
}
