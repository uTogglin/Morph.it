/** "Write down speech": a recording or a file becomes text, with times if wanted */
import { formatFileSize } from "../../app/files.ts";
import { onSetting, settings } from "../../settings/store.ts";
import { peaksOf } from "../../speech-tool.ts";
import type { GenerateSubtitleOptions, SpokenLine } from "../../subtitle-generator.ts";
import { choice, dropFiles, dropdown, escapeHtml, html, note } from "../../ui/kit.ts";
import { icon } from "./icons.ts";
import { pictureOf, type SoundPicture } from "./sound-picture.ts";
import { clock, copyText, flash, readDownload, saveBlob, waitPanel, waveSvg, type WaitState } from "./shared.ts";

const engine = () => import("../../subtitle-generator.ts");
type Engine = Awaited<ReturnType<typeof engine>>;
let subtitles: Engine | null = null;

const root = document.getElementById("speech-write")!;
const picker = document.getElementById("speech-file-input") as HTMLInputElement;
const $ = <T extends HTMLElement>(selector: string) => root.querySelector<T>(selector)!;

/** What is listened to: a chosen file or a recording */
interface Source extends SoundPicture { file: File; recorded: boolean }
interface Part { name: string; recorded: boolean; video: boolean; duration: number; frame?: string }
interface Line extends SpokenLine { part: number }

const state = {
  view: "mic" as "mic" | "recording" | "file" | "writing" | "written",
  source: null as Source | null,
  /** The recording goes to the end of the text that is there */
  adding: false,
  parts: [] as Part[],
  lines: [] as Line[],
  /** The view that was picked by hand; until then videos open with their times */
  times: null as boolean | null,
  problem: null as { text: string; bad: boolean } | null,
};

// ── The choices ──
const SPOKEN: [string, string][] = [
  ["", "Find automatically"], ["en", "English"], ["es", "Spanish"], ["fr", "French"], ["de", "German"], ["it", "Italian"], ["pt", "Portuguese"], ["nl", "Dutch"],
  ["ru", "Russian"], ["ja", "Japanese"], ["ko", "Korean"], ["zh", "Chinese"], ["ar", "Arabic"], ["hi", "Hindi"], ["pl", "Polish"], ["sv", "Swedish"],
];
const MODELS: [string, string, string, string][] = [
  ["base", "Fastest", "Clear, close voices", "up to 150 MB"], ["small", "Fast", "Everyday recordings", "up to 490 MB"],
  ["medium", "Balanced", "Some noise, accents", "about 1 GB"], ["large-v3-turbo", "Best", "Difficult recordings", "up to 1.6 GB"],
];
const spoken = dropdown({ label: "Spoken language", options: SPOKEN, value: settings.sttLanguage, onChange: v => { settings.sttLanguage = v; } });
const models = choice({ label: "Fast or careful?", look: "list", options: MODELS.map(([v, name, what]) => [v, name, what] as const), value: settings.sttModel, onChange: v => { settings.sttModel = v; } });
models.el.classList.add("mods");
[...models.el.children].forEach((b, i) => b.querySelector("i")!.before(html(`<span>${MODELS[i][3]}</span>`)));
onSetting("sttLanguage", v => spoken.set(v));
onSetting("sttModel", v => models.set(v));
const choices = html(`<div class="opts"><h2>Which language is spoken?</h2><div class="lang"></div><h2>Fast or careful?</h2><div class="list"></div><p class="q"></p></div>`);
choices.querySelector(".lang")!.append(spoken.el);
choices.querySelector(".list")!.append(models.el);
onSetting("cacheModels", v => { choices.querySelector("p")!.textContent = v === "yes" ? "The size is what gets downloaded the first time." : "The size is what gets downloaded."; }, { now: true });

// ── Drawing ──
function draw(focus = "") {
  const { view, problem } = state;
  root.innerHTML = { mic: micHtml, recording: micHtml, file: fileHtml, writing: fileHtml, written: writtenHtml }[view]();
  if (view === "mic" || view === "recording" || view === "file") $(".side").prepend(choices);
  if (problem && view !== "writing") $(".problem")?.append(note(problem.text, { bad: problem.bad }));
  if (view === "mic" || view === "recording") drawLevels();
  if (view === "writing") $(".side").append(wait.el);
  if (view === "written") { showSize(); growAll(); }
  if (view !== "writing") for (const el of root.querySelectorAll<HTMLElement>(".alt, .fs")) dropFiles(el, files => addFile(files[0]));
  if (focus) $(focus)?.focus({ preventScroll: true });
}
const go = (view: typeof state.view, focus: string, change: Partial<typeof state> = {}) => {
  Object.assign(state, { problem: null }, change, { view });
  draw(focus);
  if (root.offsetWidth) window.scrollTo(0, 0);
  // On a small screen the message is below the choices
  if (state.problem) root.querySelector(".act, .problem")?.scrollIntoView({ block: "nearest" });
};

const backLink = () => state.lines.length ? `<button type="button" class="st-link" data-do="result">Back to the text</button>` : "";

function micHtml() {
  const live = state.view === "recording";
  return `<div class="two mic"><div>
    <div class="rec ${live ? "live" : ""}"><canvas aria-hidden="true"></canvas>${live ? `<time role="timer">${clock(0)}</time><span class="st">Recording</span>` : ""}
      <button type="button" class="rb" data-do="${live ? "stop" : "record"}"><i>${icon(live ? "stop" : "mic")}</i>${live ? "Stop and write it down" : "Start recording"}</button></div>
    <div class="problem"></div>
    ${live ? `<div class="recn"><p class="q">You can still change the language and the speed.</p><button type="button" class="st-link" data-do="discard">Discard the recording</button></div>`
      : `<div class="alt"><div>Or use a recording <span>Sound or video</span></div><button type="button" class="st-b" data-do="pick">${icon("folder")}Choose a file</button></div>${backLink()}`}
  </div><div class="side"></div></div>`;
}

function slideHtml(s: Source) {
  const inside = s.frame ? `<img src="${s.frame}" alt="A moment from the video">`
    : `<div class="win snd">${s.peaks ? waveSvg(s.peaks, "", 170) : icon(s.video ? "video" : "speech")}</div>`;
  return `<figure class="slide" ${s.frame ? `style="--p:url(${s.frame})"` : ""}>${inside}<figcaption><b>${escapeHtml(s.recorded ? "Your recording" : s.file.name)}</b><span>${formatFileSize(s.file.size)}</span></figcaption></figure>`;
}

function fileHtml() {
  const busy = state.view === "writing";
  return `<div class="two mic"><div><div class="fs">${slideHtml(state.source!)}
    ${busy ? "" : `<div class="or"><button type="button" class="st-b" data-do="pick">Choose another file</button><button type="button" class="st-link" data-do="mic">Record with the microphone</button>${backLink()}</div>`}</div></div>
    <div class="side">${busy ? "" : `<div class="act dock"><div class="problem"></div><button type="button" class="go" data-do="write">${state.problem ? "Try again" : "Write it down"}</button></div>`}</div></div>`;
}

const showsTimes = () => state.times ?? state.parts[0].video;
const breaks = (i: number) => i > 0 && (state.lines[i].part !== state.lines[i - 1].part || subtitles!.startsParagraph(state.lines, i));
const plainText = () => subtitles!.toText(state.lines, breaks);
const total = () => state.parts.reduce((sum, p) => sum + p.duration, 0);

function writtenHtml() {
  const { parts: [first, ...more], lines } = state, times = showsTimes();
  const sheet = times
    ? `<div class="lines" role="group" aria-label="What was said, line by line">${lines.map((l, i) =>
      `${i && l.part !== lines[i - 1].part ? `<p class="cut">Recorded afterwards</p>` : ""}<label class="ln ${breaks(i) ? "para" : ""}"><time>${clock(l.start)}</time><textarea rows="1" data-line="${i}" aria-label="Line at ${clock(l.start)}" placeholder="Empty, left out">${escapeHtml(l.text)}</textarea></label>`).join("")}</div>`
    : `<div class="tx" tabindex="0" role="document" aria-label="What was said">${escapeHtml(plainText())}</div>`;
  const use = first.video
    ? `<h3>Where to use it</h3><p>${more.length ? `The part you recorded starts at ${clock(first.duration)}, when the video has ended, so those lines won’t show in it.`
      : "Keep the SRT file next to the video, with the same name. VLC and many players then show the subtitles by themselves."} On YouTube, add the SRT file under Subtitles. VTT is for web pages.</p>`
    : `<p>SRT is for video players and YouTube, VTT for web pages.${more.length ? " The times run on from one recording to the next, without a gap." : first.recorded ? " The times count from the start of your recording. The sound itself isn’t kept." : ""}</p>`;
  return `<div class="two written"><div class="lft"><div class="vw"><div class="st-pick" style="--n:2" role="radiogroup" aria-label="Show">
      ${["Text", "With times"].map((name, i) => `<button type="button" class="st-b" role="radio" aria-checked="${times === !!i}" tabindex="${times === !!i ? 0 : -1}" data-times="${i}"><b>${name}</b></button>`).join("")}</div>
      <p class="q">${times ? "You can change the words. The times stay." : "To change a word, open With times."}</p></div><div class="paper">${sheet}</div></div>
    <div class="side res"><div class="hd ${first.frame ? "pic" : ""}">${first.frame ? `<figure class="slide" style="--p:url(${first.frame})"><img src="${first.frame}" alt=""></figure>` : ""}<div><h2>Written down</h2><p class="src"></p></div></div>
      <button type="button" class="go" data-do="copy">${icon("copy")}<span aria-live="polite">Copy text</span></button>
      <div class="dl"><button type="button" class="st-b" data-save="txt">${icon("down")}<b aria-live="polite">Download text</b><em>TXT</em></button>
        <button type="button" class="st-b" data-save="srt">${icon("down")}<b aria-live="polite">Download subtitles</b><em>SRT</em></button>
        <button type="button" class="st-b" data-save="vtt" aria-label="Download subtitles as VTT"><b>VTT</b></button></div>
      <div class="use">${use}</div>
      <button type="button" class="st-b" data-do="more">${icon("mic")}<span><b>Record more</b><span>Added at the end, times go on from ${clock(total())}</span></span></button>
      <button type="button" class="st-b" data-do="pick">${icon("folder")}<span><b>Choose another file</b><span>Takes the place of this text</span></span></button></div></div>`;
}

// ── The result ──
function showSize() {
  const words = plainText().split(/\s+/).filter(Boolean).length, [first, ...more] = state.parts;
  $(".src").textContent = `${words.toLocaleString("en-GB")} ${words === 1 ? "word" : "words"} from ${first.recorded ? `your recording${more.length ? "s" : ""}` : first.name + (more.length ? " and your recording" : "")}`;
  for (const b of root.querySelectorAll<HTMLButtonElement>("[data-do=copy], [data-save]")) b.disabled = !words;
}
/** Every line as high as its words need, measured all at once: there can be thousands */
function growAll() {
  const fields = [...root.querySelectorAll<HTMLTextAreaElement>("[data-line]")];
  if (!fields.length || !fields[0].offsetWidth) return;
  for (const f of fields) f.style.height = "auto";
  const heights = fields.map(f => f.scrollHeight);
  fields.forEach((f, i) => { f.style.height = `${heights[i]}px`; });
}
let width = 0;
new ResizeObserver(() => { if (root.clientWidth !== width) { width = root.clientWidth; growAll(); } }).observe(root);
void document.fonts.ready.then(growAll);

function showTimes(on: boolean) {
  const old = $(".tx, .lines"), part = old.scrollTop / Math.max(1, old.scrollHeight - old.clientHeight);
  state.times = on;
  draw(`[data-times="${+on}"]`);
  const now = $(".tx, .lines");
  now.scrollTop = part * (now.scrollHeight - now.clientHeight);
}

function save(kind: string) {
  const { toSrt, toVtt } = subtitles!;
  const [type, content] = kind === "txt" ? ["text/plain", plainText() + "\n"] : kind === "srt" ? ["application/x-subrip", toSrt(state.lines)] : ["text/vtt", toVtt(state.lines)];
  const { name, recorded } = state.parts[0];
  saveBlob(new Blob([content], { type: `${type};charset=utf-8` }), `${recorded ? "recording" : name.replace(/\.[^.]+$/, "")}.${kind}`);
}

root.addEventListener("input", e => {
  const field = e.target as HTMLTextAreaElement;
  if (!field.dataset?.line) return;
  if (field.value.includes("\n")) {
    const at = field.selectionStart;
    field.value = field.value.replace(/\n/g, " ");
    field.setSelectionRange(at, at);
  }
  state.lines[+field.dataset.line].text = field.value;
  field.style.height = "auto";
  field.style.height = `${field.scrollHeight}px`;
  showSize();
});
root.addEventListener("keydown", e => {
  const el = e.target as HTMLElement;
  // Enter goes to the next line, with Shift to the one before
  if (e.key === "Enter" && el.dataset.line && !e.isComposing) {
    e.preventDefault();
    const next = root.querySelector<HTMLTextAreaElement>(`[data-line="${+el.dataset.line + (e.shiftKey ? -1 : 1)}"]`);
    next?.focus();
    next?.setSelectionRange(0, 0);
  }
  if (el.dataset.times && /^Arrow/.test(e.key)) { e.preventDefault(); showTimes(el.dataset.times === "0"); }
});

// ── Files ──
picker.addEventListener("change", () => {
  const file = picker.files?.[0];
  picker.value = "";
  if (file) void addFile(file);
});

/** Another file or recording than the one shown came meanwhile */
let latest = 0;
async function addFile(file: File | undefined) {
  if (!file || state.view === "writing") return;
  if (state.view === "recording" && !mayLeave()) return;
  if (/^(image|text)\//.test(file.type) || /\.(pdf|docx?|zip)$/i.test(file.name)) {
    state.problem = { text: `${file.name} is not a sound or video file.`, bad: true };
    if (state.view === "written") go("mic", "", { problem: state.problem }); else draw();
    return;
  }
  const at = ++latest, source: Source = { file, recorded: false, video: file.type.startsWith("video/") || /\.(mp4|mov|mkv|avi|wmv|m4v|mpe?g|flv)$/i.test(file.name) };
  go("file", "[data-do=write]", { source, adding: false });
  Object.assign(source, await pictureOf(file, source.video));
  if (at === latest && state.source === source) root.querySelector(".fs .slide")?.replaceWith(html(slideHtml(source)));
}

// ── The microphone ──
const microphone = {
  recorder: null as MediaRecorder | null, context: null as AudioContext | null, stream: null as MediaStream | null,
  /** The loudest moment of each ninth of a second */
  levels: [] as number[], started: 0, timer: 0, frame: 0, keep: true,
};
const BEATS = 9;

function closeMicrophone() {
  const m = microphone;
  clearInterval(m.timer);
  cancelAnimationFrame(m.frame);
  m.stream?.getTracks().forEach(t => t.stop());
  void m.context?.close().catch(() => {});
  m.recorder = m.context = m.stream = null;
}

let asking = false;
async function record() {
  if (asking) return;
  asking = true;
  try {
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") throw new DOMException("", "NotSupportedError");
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    if (state.view !== "mic" || !root.offsetWidth) { stream.getTracks().forEach(t => t.stop()); return; } // the page was left meanwhile
    const m = microphone, chunks: Blob[] = [];
    Object.assign(m, { stream, levels: [], started: performance.now(), keep: true });
    const recorder = m.recorder = new MediaRecorder(stream);
    recorder.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
    recorder.onstop = () => {
      const levels = m.levels, keep = m.keep;
      closeMicrophone();
      if (!keep || !chunks.length) { go("mic", "[data-do=record]", keep ? { problem: { text: "Nothing was recorded. Try again.", bad: true } } : {}); return; }
      const type = recorder.mimeType || chunks[0].type, ending = /webm/.test(type) ? "webm" : /mp4/.test(type) ? "mp4" : "ogg";
      latest++;
      state.source = { file: new File(chunks, `recording.${ending}`, { type }), recorded: true, video: false, peaks: squeeze(levels, 64) };
      void write();
    };
    const context = m.context = new AudioContext(), ear = context.createAnalyser(), values = new Float32Array(ear.fftSize = 2048);
    context.createMediaStreamSource(stream).connect(ear);
    let loudest = 0, beat = 0;
    m.timer = window.setInterval(() => {
      ear.getFloatTimeDomainData(values);
      for (const v of values) loudest = Math.max(loudest, Math.abs(v));
      const now = Math.floor((performance.now() - m.started) / 1000 * BEATS);
      if (now > beat) { while (beat < now) { m.levels.push(loudest); beat++; } loudest = 0; }
    }, 40);
    recorder.start(1000);
    m.started = performance.now();
    go("recording", "[data-do=stop]");
  } catch (err: any) {
    closeMicrophone();
    console.warn("[Speech] Microphone:", err);
    const text = ({
      NotAllowedError: "The browser isn’t allowed to use your microphone. Allow it in the address bar, then try again.",
      NotFoundError: "No microphone was found. Connect one, then try again.",
      NotReadableError: "The microphone is in use by another program. Close that, then try again.",
      NotSupportedError: "This browser can’t record here. You can still choose a file.",
    } as Record<string, string>)[err?.name] ?? `The microphone could not be used: ${err?.message || err}`;
    go("mic", "[data-do=record]", { problem: { text, bad: true } });
  } finally {
    asking = false;
  }
}

/** `values` as `count` bars, the loudest of all being 1 */
function squeeze(values: number[], count: number): number[] {
  const max = Math.max(...values, .01);
  return Array.from({ length: count }, (_, i) => {
    const from = Math.floor(i / count * values.length), to = Math.max(from + 1, Math.floor((i + 1) / count * values.length));
    return Math.max(0, ...values.slice(from, to)) / max;
  });
}

/** Dots while nothing is recorded; then the voice, newest on the right */
function drawLevels() {
  const canvas = $<HTMLCanvasElement>("canvas"), ctx = canvas.getContext("2d")!, m = microphone, live = state.view === "recording";
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const frame = () => {
    if (!canvas.isConnected) return;
    const w = canvas.clientWidth, h = canvas.clientHeight, dpr = devicePixelRatio, small = w < 500;
    if (w) {
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = getComputedStyle(canvas).color;
      const gap = small ? 9 : 13, bar = small ? 4 : 5, button = $(".rb>i").getBoundingClientRect();
      const y = button.top + button.height / 2 - canvas.getBoundingClientRect().top, hole = small ? (live ? 112 : 80) : live ? 146 : 112;
      const seconds = (performance.now() - m.started) / 1000, slip = live && !still ? seconds * BEATS % 1 : 0, count = Math.ceil(w / gap) + 1;
      for (let i = 0; i < count; i++) {
        const x = w - (i + slip) * gap, level = live ? m.levels[m.levels.length - 1 - i] ?? 0 : 0;
        if (Math.abs(x - w / 2) < hole) continue;
        // Speech is mostly quiet: the root makes it visible
        const high = Math.max(bar, h * (small ? .4 : .48) * Math.min(1, level * 1.4) ** .8);
        ctx.beginPath();
        ctx.roundRect(x, y - high / 2, bar, high, bar / 2);
        ctx.fill();
      }
      if (live) $(".rec time").textContent = clock(seconds);
    }
    if (live) m.frame = requestAnimationFrame(frame);
  };
  cancelAnimationFrame(m.frame);
  frame();
}
new ResizeObserver(() => { if (state.view === "mic" && root.querySelector("canvas")) drawLevels(); }).observe(root);
new MutationObserver(() => { if (state.view === "mic" && root.querySelector("canvas")) drawLevels(); }).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

function mayLeave(): boolean {
  if (state.view !== "recording") return true;
  if (!confirm("Stop recording? What you recorded so far will be lost.")) return false;
  discard();
  return true;
}
function discard() {
  microphone.keep = false;
  if (microphone.recorder && microphone.recorder.state !== "inactive") microphone.recorder.stop();
}

// ── Writing it down ──
let job: AbortController | null = null;
const wait = waitPanel(() => job?.abort(new DOMException("Stopped", "AbortError")));

async function write() {
  const source = state.source!, own = job = new AbortController();
  let duration = 0;
  wait.set({ title: "Getting the sound", part: null });
  go("writing", ".wait .st-b");
  const progress = (stage: string, percent: number): WaitState => {
    if (percent < 10) return { title: "Getting the sound", part: null };
    if (percent < 55) return { title: "Getting ready to listen", ...readDownload(stage), part: /^Downloading/.test(stage) ? percent / 100 : null };
    // Up to half a minute is heard in one go, without word of how far it is
    if (duration <= 30) return { title: "Writing it down", part: percent < 90 ? null : 1 };
    const heard = Math.min(duration, (percent - 55) / 35 * duration);
    return { title: "Writing it down", part: percent / 90, line: `${clock(heard)} of ${clock(duration)}`, hint: duration > 300 ? "A long recording takes a few minutes" : "" };
  };
  try {
    subtitles ??= await engine();
    const { lines, duration: length } = await subtitles.listen(source.file, (stage, percent) => { if (!own.signal.aborted) wait.set(progress(stage, percent)); }, {
      language: settings.sttLanguage || undefined, model: settings.sttModel as GenerateSubtitleOptions["model"], signal: own.signal,
      onSound: samples => {
        duration = samples.length / 16000;
        if (source.frame || source.peaks || own.signal.aborted) return;
        source.peaks = peaksOf([samples], 64);
        root.querySelector(".slide")?.replaceWith(html(slideHtml(source)));
      },
    });
    if (own.signal.aborted) return;
    if (!lines.length) {
      go("file", "[data-do=write]", { problem: { text: `No speech was found in ${source.recorded ? "your recording" : "this file"}. If there is some, choose its language or a more careful way, then try again.`, bad: false } });
      return;
    }
    if (!state.adding) Object.assign(state, { parts: [], lines: [] });
    const offset = total(), part = state.parts.length;
    state.lines.push(...lines.map(l => ({ start: l.start + offset, end: l.end + offset, text: l.text, part })));
    state.parts.push({ name: source.file.name, recorded: source.recorded, video: source.video, duration: length, frame: source.frame });
    go("written", "[data-do=copy]", { adding: false });
    if (part) {
      const sheet = $(".tx, .lines"), cut = [...root.querySelectorAll<HTMLElement>(".cut")].at(-1);
      sheet.scrollTop = cut ? cut.offsetTop - 150 : sheet.scrollHeight;
    }
  } catch (err: any) {
    if (own.signal.aborted) return;
    console.error("[Speech] Writing down failed:", err);
    const text = subtitles && err instanceof subtitles.SoundError ? err.message
      : /network|failed to fetch|load failed/i.test(err?.message) ? "The download didn’t work. Check your connection, then try again."
      : `It didn’t work: ${err?.message || err}. A faster way may work, because it needs less memory.`;
    go("file", "[data-do=write]", { problem: { text, bad: true } });
  } finally {
    if (own.signal.aborted && state.view === "writing") go("file", "[data-do=write]");
    if (job === own) job = null;
  }
}

root.addEventListener("click", e => {
  const button = (e.target as HTMLElement).closest<HTMLElement>("button");
  if (!button) return;
  const { do: action, times, save: kind } = button.dataset;
  if (times) showTimes(times === "1");
  if (kind) { save(kind); flash(button.querySelector("b")!, "Saved"); }
  switch (action) {
    case "record": void record(); break;
    case "stop": microphone.recorder?.stop(); break;
    case "discard": discard(); break;
    case "pick": picker.click(); break;
    case "write": void write(); break;
    case "mic": go("mic", "[data-do=record]"); break;
    case "more": go("mic", "[data-do=record]", { adding: true }); break;
    case "result": go("written", "[data-do=copy]", { adding: false }); break;
    case "copy": void copyText(plainText()).then(ok => flash(button.querySelector("span")!, ok ? "Copied" : "Copying isn’t allowed here")); break;
  }
});

export const writing = {
  show() { if (!root.childElementCount) draw(); else growAll(); },
  mayLeave,
  addFile: (file: File) => void addFile(file),
};
