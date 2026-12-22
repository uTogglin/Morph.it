/** Parts that "Text and speech" and "Summarize" have in common: waiting, the player, saving and copying. */
import { triggerDownload } from "../../app/files.ts";
import { settings } from "../../settings/store.ts";
import type { Speech, SpeechProgress } from "../../speech-tool.ts";
import { html, progressBar } from "../../ui/kit.ts";
import { buildTimings, findWordAtTime, type WordTiming } from "../../utils/tts-player.ts";
import { icon } from "./icons.ts";

export const clock = (seconds: number) => {
  const s = Math.floor(seconds), two = (n: number) => String(n).padStart(2, "0");
  return s < 3600 ? `${Math.floor(s / 60)}:${two(s % 60)}` : `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
};

/** 100 MB, 1.4 GB */
export const megabytes = (mb: number) => mb < 1000 ? `${Math.round(mb)} MB` : `${(mb / 1000).toFixed(1)} GB`;

const kept = () => settings.cacheModels === "yes";
/** What a button that may start a download says about it */
export const downloadNote = (mb: number, atMost = false) =>
  `${kept() ? "The first time, this" : "This"} downloads ${atMost ? "up to " : ""}${megabytes(mb)}.`;

// ── Waiting ──
export interface WaitState { title: string; /** 0 to 1, or null while the end is unknown */ part: number | null; line?: string; hint?: string }

/** Heading, progress bar and what is happening, with a way out */
export function waitPanel(onCancel: () => void) {
  const el = html(`<div class="wait"><h2 role="status"></h2><p></p><p class="q"></p><button type="button" class="st-b">Cancel</button></div>`);
  const [title, line, hint, cancel] = [...el.children] as HTMLElement[], bar = progressBar();
  title.after(bar.el);
  cancel.addEventListener("click", onCancel);
  const set = (state: WaitState) => {
    // Written again only when it changes, so that a screen reader doesn't repeat it
    if (title.textContent !== state.title) title.textContent = state.title;
    bar.set(state.part);
    line.textContent = state.line ?? "";
    hint.textContent = state.hint ?? "";
  };
  return { el, set, cancel };
}

/** The workers report a download as "Downloading … — 38 / 64 MB" */
export function readDownload(message: string): { line: string; hint: string } {
  const [, loaded, total] = /(\d+)(?: \/ (\d+))? MB/.exec(message) ?? [];
  if (!/^Downloading/.test(message) || !loaded) return { line: /retrying/.test(message) ? "The connection broke, trying again" : /CPU \(slower/.test(message) ? "The graphics chip can’t do it, so this takes longer" : "", hint: "" };
  return downloading(+loaded, total ? +total : 0);
}
export const downloading = (loaded: number, total: number) => ({
  line: total ? `${total < 1000 ? Math.round(loaded) : megabytes(loaded)} of ${megabytes(total)}` : megabytes(loaded),
  hint: kept() ? "Only needed the first time" : "To skip this next time, let the settings keep AI models",
});

export function speechWait(voice: string, p: SpeechProgress): WaitState {
  if (p.step === "voice") {
    const { line, hint } = readDownload(p.message);
    return { title: `Getting ${voice}’s voice`, part: line && hint ? p.percent / 200 : null, line, hint };
  }
  return p.total === 1
    ? { title: "Recording it", part: null }
    : { title: "Recording it", part: .5 + p.done / p.total / 2, line: `Part ${p.done + 1} of ${p.total}`, hint: "Keep this page open" };
}

// ── Saving, copying ──
export function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  triggerDownload(url, name);
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

export async function copyText(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* not allowed: the old way */ }
  const field = document.createElement("textarea");
  field.value = text;
  field.className = "unseen";
  document.body.append(field);
  field.select();
  const ok = document.execCommand("copy");
  field.remove();
  return ok;
}

/** Shows for a moment on a button what it did */
export function flash(label: Element, text: string) {
  const el = label as HTMLElement & { before?: string; back?: ReturnType<typeof setTimeout> };
  const was = el.dataset.was ??= el.textContent ?? "";
  el.textContent = text;
  clearTimeout(el.back);
  el.back = setTimeout(() => { el.textContent = was; }, 1500);
}

// ── Words that follow the voice ──
/**
 * Shows a text with one element per spoken word, with the paragraphs it had. The words come from the spoken
 * parts, because a very long one can be cut in two there.
 */
function layWords(el: HTMLElement, text: string, parts: Speech["parts"]) {
  const words: HTMLSpanElement[] = [], sentences: HTMLSpanElement[][] = [[]];
  let p = document.createElement("p"), at = 0;
  const all = [p];
  for (const word of parts.flatMap(part => part.text.split(/\s+/).filter(Boolean))) {
    const found = text.indexOf(word, at), gap = found < 0 ? " " : text.slice(at, found);
    if (found >= 0) at = found + word.length;
    if (gap.includes("\n") && p.childNodes.length) all.push(p = document.createElement("p"));
    else if (gap && p.childNodes.length) p.append(" ");
    const span = document.createElement("span");
    span.className = "w";
    span.textContent = word;
    p.append(span);
    if (gap.includes("\n\n") && sentences.at(-1)!.length) sentences.push([]);
    sentences.at(-1)!.push(span);
    words.push(span);
    if (/[.?!…。！？]["”’»)\]]*$/.test(word)) sentences.push([]);
  }
  el.replaceChildren(...all);
  return { words, sentenceOf: new Map(sentences.flatMap(s => s.map(w => [w, s] as const))) };
}

export const waveSvg = (peaks: number[], className = "", height = 62) => {
  const step = 6, middle = height / 2;
  return `<svg class="${className}" viewBox="0 0 ${peaks.length * step} ${height}" preserveAspectRatio="none" fill="currentColor" aria-hidden="true">` +
    peaks.map((v, i) => { const h = 3 + (height - 14) * v; return `<rect x="${i * step + 1}" y="${(middle - h / 2).toFixed(1)}" width="3.2" height="${h.toFixed(1)}" rx="1.6"/>`; }).join("") + "</svg>";
};

/** The mint wave with a slider on it */
export const waveHtml = (peaks: number[], height?: number) =>
  `<div class="wv2">${waveSvg(peaks, "b", height)}${waveSvg(peaks, "a", height)}<i></i><input type="range" min="0" max="1000" value="0" aria-label="Place in the text"></div>`;

/**
 * Plays a spoken text. `controls` holds [data-play], [data-jump="-10"], [data-now], [data-end] and a waveHtml();
 * `view` shows the words, scrolls along, and starts at a word that is clicked. Returns a function that ends it all.
 */
export function startPlayer({ audio, speech, text, view, words: target, controls }: {
  audio: HTMLAudioElement; speech: Speech; text: string; view: HTMLElement; words: HTMLElement; controls: HTMLElement;
}): () => void {
  const over = new AbortController(), signal = over.signal;
  const url = URL.createObjectURL(speech.wav);
  audio.src = url;
  const { words, sentenceOf } = layWords(target, text, speech.parts);
  const times: WordTiming[] = buildTimings(speech.parts, speech.sampleRate, words);
  const q = <T extends HTMLElement>(s: string) => controls.querySelector<T>(s)!;
  const play = q("[data-play]"), wave = q(".wv2"), slider = q<HTMLInputElement>(".wv2 input"), now = q("[data-now]");
  q("[data-end]").textContent = clock(speech.duration);
  const calm = matchMedia("(prefers-reduced-motion: reduce)");

  let current: HTMLElement | null = null, near: HTMLElement[] = [], handsOff = 0, frame = 0;
  const show = () => {
    const t = audio.currentTime, word = times[Math.max(0, findWordAtTime(times, t))]?.el ?? null;
    if (word !== current) {
      current?.classList.remove("cur");
      word?.classList.add("cur");
      const sentence = word ? sentenceOf.get(word as HTMLSpanElement)! : [];
      if (sentence !== near) {
        for (const w of near) w.classList.remove("near");
        for (const w of sentence) w.classList.add("near");
        near = sentence;
      }
      current = word;
      if (word && view.scrollHeight > view.clientHeight + 2 && performance.now() > handsOff) {
        const top = word.getBoundingClientRect().top - view.getBoundingClientRect().top + view.scrollTop - view.clientHeight * .36;
        if (Math.abs(top - view.scrollTop) > 20) view.scrollTo({ top, behavior: !audio.paused && !calm.matches ? "smooth" : "auto" });
      }
    }
    const part = Math.min(1, t / speech.duration);
    wave.style.setProperty("--p", `${part * 100}%`);
    slider.value = String(part * 1000);
    slider.setAttribute("aria-valuetext", `${clock(t)} of ${clock(speech.duration)}`);
    now.textContent = clock(t);
  };
  const run = () => { show(); frame = requestAnimationFrame(run); };
  const showButton = () => {
    cancelAnimationFrame(frame);
    play.innerHTML = icon(audio.paused ? "play" : "pause");
    play.setAttribute("aria-label", audio.paused ? "Play" : "Pause");
    if (audio.paused) show(); else run();
  };
  const to = (t: number) => { handsOff = 0; audio.currentTime = Math.max(0, Math.min(speech.duration - .05, t)); show(); };
  const on = (el: EventTarget, type: string, run: (e: any) => void, passive = false) => el.addEventListener(type, run, { signal, passive });

  on(play, "click", () => { if (audio.paused) void audio.play().catch(err => console.warn("[Speech] Could not play:", err)); else audio.pause(); });
  for (const type of ["play", "pause"]) on(audio, type, showButton);
  on(audio, "ended", () => { audio.currentTime = 0; showButton(); });
  on(audio, "seeked", show);
  on(slider, "input", () => to(+slider.value / 1000 * speech.duration));
  for (const b of controls.querySelectorAll<HTMLElement>("[data-jump]")) on(b, "click", () => to(audio.currentTime + +b.dataset.jump!));
  // The arrow keys move five seconds, whatever the length
  on(slider, "keydown", (e: KeyboardEvent) => {
    const step = { ArrowRight: 5, ArrowUp: 5, ArrowLeft: -5, ArrowDown: -5 }[e.key];
    if (step) { e.preventDefault(); to(audio.currentTime + step); }
  });
  const byElement = new Map(times.map(t => [t.el as HTMLElement, t.start]));
  on(target, "click", e => { const start = byElement.get((e.target as HTMLElement).closest<HTMLElement>(".w")!); if (start !== undefined) to(start); });
  // Whoever scrolls wants to read on alone for a while
  for (const type of ["wheel", "touchmove"]) on(view, type, () => { handsOff = performance.now() + 5000; }, true);
  showButton();
  return () => {
    over.abort();
    cancelAnimationFrame(frame);
    audio.pause();
    audio.removeAttribute("src");
    URL.revokeObjectURL(url);
  };
}
