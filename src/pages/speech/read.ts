/** "Read aloud": a text, a voice, and the player with the words that follow it */
import { onSetting, settings } from "../../settings/store.ts";
import { makeSpeech, spokenWeight, wavToMp3, type Speech } from "../../speech-tool.ts";
import { checkGpu, firstVoice, isSlowVoice, languageOfVoice, voiceDownload, voiceLanguages, voiceLists, voiceName } from "../../tts-voices.ts";
import { dropdown, note } from "../../ui/kit.ts";
import { downloadNote, flash, saveBlob, speechWait, startPlayer, waitPanel, waveHtml } from "./shared.ts";
import { chooseVoice, markVoice, voiceButton } from "./voices.ts";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(`speech-${id}`) as T;
const input = $<HTMLTextAreaElement>("tts-input"), start = $<HTMLButtonElement>("tts-generate"), problem = $("problem");
const speed = $<HTMLInputElement>("tts-speed"), voices = $("voices"), playing = $("playing");

// ── The text ──
const CJK = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g;
/** A guess from the letters: the voices say about 13 of them a second */
const LETTERS_A_SECOND = 13;

function count() {
  const words = input.value.split(/\s+/).filter(Boolean), signs = input.value.match(CJK)?.length ?? 0;
  const seconds = words.reduce((sum, w) => sum + spokenWeight(w), 0) / LETTERS_A_SECOND / settings.ttsSpeed;
  const minutes = Math.round(seconds / 60), number = (n: number) => n.toLocaleString("en-GB");
  // Chinese and Japanese don't show where a word ends
  const size = signs > words.length * 3 ? `${number(signs)} characters` : `${number(words.length)} ${words.length === 1 ? "word" : "words"}`;
  $("count").textContent = !words.length ? "" : `${size}, ${seconds < 50 ? "under a minute" : `about ${number(Math.max(1, minutes))} ${minutes > 1 ? "minutes" : "minute"}`} to listen to`;
  start.disabled = !words.length;
}
let counting = 0;
input.addEventListener("input", () => { clearTimeout(counting); if (input.value.length < 20_000) count(); else counting = window.setTimeout(count, 300); });

// ── The voice ──
const language = dropdown({
  label: "Language", options: voiceLanguages(), value: languageOfVoice(settings.ttsVoice),
  onChange: async v => { settings.ttsVoice = await firstVoice(v); },
});
$("language").append(language.el);

/** Three women and three men, or what there is */
function shortList(lang: string, current: string) {
  const lists = voiceLists(lang, current), all = lists.flatMap(l => l.voices);
  const quick = lists[0].title.startsWith("Quick") ? lists[0].voices.slice(0, 4) : [];
  const of = (title: string) => lists.find(l => l.title === title)?.voices ?? [];
  let six = [...new Set([...quick, ...of("Women").slice(0, 3), ...of("Men").slice(0, 3), ...all])].slice(0, 6);
  const chosen = all.find(v => v.id === current);
  if (chosen && !six.includes(chosen)) six = [chosen, ...six.slice(0, 5)];
  return { six, total: all.length };
}

function showVoices() {
  const id = settings.ttsVoice, lang = languageOfVoice(id), name = voiceName(id), { six, total } = shortList(lang, id);
  language.set(lang);
  const hadFocus = voices.contains(document.activeElement);
  const group = document.createElement("div");
  group.innerHTML = six.map(voiceButton).join("");
  voices.replaceChildren(...group.children);
  markVoice(voices, id);
  if (hadFocus) voices.querySelector<HTMLElement>("[aria-checked=true]")?.focus();
  const all = $("all-voices");
  all.querySelector(".now b")!.textContent = `${name}, ${voiceLanguages().find(([code]) => code === lang)?.[1]}`;
  all.querySelector(".many")!.textContent = total > 6 ? `All ${total} voices` : "All languages";
  const slow = isSlowVoice(id) ? `${name} may be slow on this device.` : "";
  $("download").textContent = [slow, downloadNote(voiceDownload(id), true)].filter(Boolean).join(" ");
}
voices.addEventListener("click", e => { const b = (e.target as HTMLElement).closest<HTMLElement>("[data-voice]"); if (b) settings.ttsVoice = b.dataset.voice!; });
voices.addEventListener("keydown", e => {
  const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key], all = [...voices.children] as HTMLElement[];
  if (!step) return;
  e.preventDefault();
  settings.ttsVoice = all[(all.indexOf(document.activeElement as HTMLElement) + step + all.length) % all.length].dataset.voice!;
});
onSetting(["ttsVoice", "aiDevice", "cacheModels"], showVoices);
showVoices();
void checkGpu().then(showVoices);
$("all-voices").addEventListener("click", () => chooseVoice());

speed.addEventListener("input", () => { settings.ttsSpeed = parseFloat(speed.value); });
onSetting("ttsSpeed", v => {
  if (parseFloat(speed.value) !== v) speed.value = String(v);
  $("speed").textContent = `${+v.toFixed(1)}x`;
  speed.setAttribute("aria-valuetext", `${+v.toFixed(1)} times`);
  count();
}, { now: true });

// ── Recording it ──
let making: AbortController | null = null;
let speech: Speech | null = null, end: (() => void) | null = null;

function view(which: "text" | "making" | "playing") {
  $("text").hidden = which === "playing";
  $("choices").hidden = which === "making";
  $("making").hidden = which !== "making";
  playing.hidden = which !== "playing";
  input.readOnly = which === "making";
  input.closest(".paper")!.classList.toggle("busy", which === "making");
}

start.addEventListener("click", async () => {
  const text = input.value.trim();
  if (!text || making) return;
  problem.replaceChildren();
  const job = making = new AbortController(), voice = settings.ttsVoice, name = voiceName(voice).replace(/, quick$/, "");
  const wait = waitPanel(() => job.abort(new DOMException("Stopped", "AbortError")));
  wait.set({ title: `Getting ${name}’s voice`, part: null });
  $("making").replaceChildren(wait.el);
  view("making");
  wait.cancel.focus({ preventScroll: true });
  if (innerWidth <= 1100) $("making").scrollIntoView({ block: "nearest" });
  try {
    speech = await makeSpeech(text, { voice, signal: job.signal, onProgress: p => wait.set(speechWait(name, p)) });
    const player = $("player");
    player.querySelector("[data-wave]")!.innerHTML = waveHtml(speech.peaks);
    view("playing");
    end = startPlayer({ audio: $<HTMLAudioElement>("audio"), speech, text, view: $("say"), words: $("say").firstElementChild as HTMLElement, controls: player });
    if (playing.offsetWidth) window.scrollTo(0, 0);
    player.querySelector<HTMLElement>("[data-play]")!.focus({ preventScroll: true });
  } catch (err: any) {
    view("text");
    if (!job.signal.aborted) {
      console.error("[Speech] Reading aloud failed:", err);
      problem.append(note(`It didn’t work: ${err?.message || err}`, { bad: true }));
    }
    start.focus({ preventScroll: true });
  } finally {
    making = null;
  }
});

function back(): boolean {
  if (playing.hidden) return false;
  end?.();
  end = speech = null;
  view("text");
  input.focus({ preventScroll: true });
  return true;
}
$("back").addEventListener("click", back);

const mp3 = $<HTMLButtonElement>("mp3");
mp3.addEventListener("click", async () => {
  const label = mp3.querySelector("span")!, wav = speech?.wav;
  if (!wav || mp3.getAttribute("aria-busy") === "true") return;
  mp3.setAttribute("aria-busy", "true");
  label.dataset.was ??= label.textContent!;
  label.textContent = "Making the MP3";
  try {
    saveBlob(await wavToMp3(wav), "speech.mp3");
    flash(label, "Saved");
  } catch (err) {
    console.error("[Speech] MP3 failed:", err);
    flash(label, "That didn’t work");
  } finally {
    mp3.removeAttribute("aria-busy");
  }
});

export const reading = { back, pause: () => $<HTMLAudioElement>("audio").pause() };
