/**
 * The text-to-speech voices, and the language + voice pickers. Kokoro voices
 * (English) have ids like "af_heart". Of the Kitten TTS 2 ones, Mini voices have ids like "kitten:de:lena", Pico ones "pico:de:anna".
 *
 * Pico is a smaller model that is about 12x faster on the CPU. It is offered on
 * slow devices, for the languages where it was as accurate as Mini. A voice
 * always keeps its own model, so a picked voice never turns into another one.
 */
import { onSetting, settings } from "./settings/store.ts";
import { isSmallDevice } from "./utils/small-device.ts";

/** The voice until the user picks one, e.g. "af_heart" (Kokoro) or "kitten:en:eleanor". */
const DEFAULT_VOICE = "kitten:en:iris";

export function savedVoice(): string {
  return settings.ttsVoice;
}

interface Names { female: string; male: string }
interface Language extends Names { label: string; espeak: string; shared?: true; pico?: Names }

/** These English voices also speak some of the other languages. */
const SHARED = { female: "Eleanor Martha Serena Iris Grace Edith Diana", male: "Otis Vincent" };

const LANGUAGES: Record<string, Language> = {
  en: { label: "English", espeak: "", female: SHARED.female, male: `${SHARED.male} Max Danny`, pico: { female: "Eleanor Edith", male: "Otis Frank" } },
  da: { label: "Danish", espeak: "da", female: "Freja", male: "Mads Rasmus" },
  nl: { label: "Dutch", espeak: "nl", female: "Sanne Fenna", male: "Daan Bram Joris" },
  fi: { label: "Finnish", espeak: "fi", female: "Aino Helmi", male: "Eero Juho Ville" },
  fr: { label: "French", espeak: "fr", female: "Camille Chloe Manon", male: "Louis Antoine Julien Mathis Etienne", pico: { female: "Amelie Lea", male: "Theo Baptiste" } },
  de: { label: "German", espeak: "de", female: "Lena Greta", male: "Jonas Felix", shared: true, pico: { female: "Anna Mia", male: "Lukas Paul" } },
  hi: { label: "Hindi", espeak: "hi", female: "Priya Ananya", male: "Arjun Vikram" },
  it: { label: "Italian", espeak: "it", female: "Giulia Chiara", male: "Marco Luca", shared: true, pico: { female: "Francesca", male: "Alessandro Giorgio Davide" } },
  ko: { label: "Korean", espeak: "ko", female: "Seoyeon", male: "Minjun Jihoon" },
  pt: { label: "Portuguese (Brazil)", espeak: "pt-br", female: "Beatriz Camila", male: "Rafael Thiago", shared: true },
  ru: { label: "Russian", espeak: "ru", female: "Anastasia Natasha", male: "Dmitri Ivan", shared: true },
  es: { label: "Spanish", espeak: "es", female: "Lucia Carmen", male: "Javier Diego", shared: true, pico: { female: "Sofia Elena", male: "Pablo Mateo" } },
  sw: { label: "Swahili", espeak: "sw", female: "Zawadi Neema", male: "Baraka Juma" },
  sv: { label: "Swedish", espeak: "sv", female: "Astrid Elsa", male: "Oskar" },
  tr: { label: "Turkish", espeak: "tr", female: "Elif Zeynep", male: "" },
};

/** Kokoro voices, by the start of their ids */
const KOKORO: [label: string, id: string, names: string][] = [
  ["American (Female)", "af", "Heart Alloy Aoede Bella Jessica Kore Nicole Nova River Sarah Sky"],
  ["American (Male)", "am", "Adam Echo Eric Fenrir Liam Michael Onyx Puck Santa"],
  ["British (Female)", "bf", "Alice Emma Isabella Lily"],
  ["British (Male)", "bm", "Daniel Fable George Lewis"],
];

export interface KittenVoice { model: "mini" | "pico"; lang: string; label: string; espeak: string; key: string }

/** The Kitten voice behind an id, or null for a Kokoro voice. */
export function parseKittenVoice(id: string): KittenVoice | null {
  const [engine, lang, key] = id.split(":");
  const language = engine === "kitten" || engine === "pico" ? LANGUAGES[lang] : undefined;
  return language ? { model: engine === "pico" ? "pico" : "mini", lang, key, label: language.label, espeak: language.espeak } : null;
}

let gpuCheck: Promise<void> | undefined;
let noGpu = !("gpu" in navigator);
/** Find out once whether there is a usable GPU; a stuck driver must not block the picker. */
const checkGpu = () => gpuCheck ??= Promise.race([
  Promise.resolve((navigator as any).gpu?.requestAdapter()).catch(() => null).then((adapter) => { noGpu = !adapter; }),
  new Promise<void>((resolve) => setTimeout(resolve, 1000)),
]);
const updateForGpu = () => { if (!gpuCheck) void checkGpu().then(() => { if (noGpu) refreshVoices(); }); };

/** Mini runs on the CPU here, where it is slower than playback. */
function isSlowDevice(): boolean {
  return settings.aiDevice === "wasm" || noGpu || isSmallDevice();
}

const langOf = (id: string) => parseKittenVoice(id)?.lang ?? "en";

export { langOf as languageOfVoice };
export const voiceLanguages = () => Object.entries(LANGUAGES).map(([code, l]) => [code, l.label] as const);

export interface VoiceGroup { label: string; voices: (readonly [id: string, name: string])[] }

/** The voices of a language. `current` is always among them, also if this device wouldn't be offered it. */
export function voiceGroups(lang: string, current = ""): VoiceGroup[] {
  const language = LANGUAGES[lang], english = lang === "en";
  const group = (label: string, names: string, engine = "kitten"): VoiceGroup[] => {
    // English has two engines, so there the names say which one it is.
    const suffix = !english ? "" : engine === "pico" ? " (Kitten, fast)" : " (Kitten)";
    const voices = names.split(" ").map(n => [`${engine}:${lang}:${n.toLowerCase()}`, n + suffix] as const);
    return names ? [{ label: english ? `Kitten: ${label}` : label, voices }] : [];
  };
  const pico = isSlowDevice() || current.startsWith("pico:") ? language.pico : undefined;
  return [
    ...(english ? KOKORO.map(([label, id, names]) => ({ label: `Kokoro: ${label}`, voices: names.split(" ").map(n => [`${id}_${n.toLowerCase()}`, n] as const) })) : []),
    ...(pico ? [...group("Fast (Female)", pico.female, "pico"), ...group("Fast (Male)", pico.male, "pico")] : []),
    ...group("Female", language.female), ...group("Male", language.male),
    ...(language.shared ? [...group("English speakers (Female)", SHARED.female), ...group("English speakers (Male)", SHARED.male)] : []),
  ];
}

/** The voice to start with after another language was picked */
export async function firstVoice(lang: string): Promise<string> {
  await checkGpu();
  return lang === langOf(DEFAULT_VOICE) ? DEFAULT_VOICE : voiceGroups(lang)[0].voices[0][0];
}

/** It speaks slower than it is played here */
export const isSlowVoice = (id: string) => parseKittenVoice(id)?.model === "mini" && isSlowDevice();

const filled = new WeakSet<HTMLSelectElement>();

function fillVoices(select: HTMLSelectElement, lang: string, current = "") {
  filled.add(select);
  select.replaceChildren(...voiceGroups(lang, current).map(({ label, voices }) => {
    const el = document.createElement("optgroup");
    el.label = label;
    el.append(...voices.map(([id, name]) => new Option(name, id)));
    return el;
  }));
}

const languageSelect = (voices: HTMLSelectElement) => document.getElementById(voices.dataset.lang ?? "") as HTMLSelectElement | null;

function updateNote(select: HTMLSelectElement) {
  const note = document.getElementById(select.dataset.note ?? "");
  if (note) note.hidden = !isSlowVoice(select.value);
}

/** Rebuild the voice lists after the device changed (GPU check done, CPU chosen). */
export function refreshVoices() {
  for (const select of document.querySelectorAll<HTMLSelectElement>("select[data-lang]")) {
    if (filled.has(select)) showVoice(select, select.value);
  }
}

onSetting("aiDevice", refreshVoices);

/** Select a voice, switching the picker to its language first. */
export function showVoice(select: HTMLSelectElement, id: string) {
  const lang = langOf(id);
  const langSelect = languageSelect(select);
  if (langSelect) {
    if (!langSelect.options.length) {
      langSelect.append(...voiceLanguages().map(([code, label]) => new Option(label, code)));
      // Announce the new voice as if it had been picked, so it is saved too.
      langSelect.addEventListener("change", async () => {
        const voice = await firstVoice(langSelect.value);
        fillVoices(select, langSelect.value);
        select.value = voice;
        select.dispatchEvent(new Event("change"));
      });
      select.addEventListener("change", () => updateNote(select));
      select.addEventListener("focus", updateForGpu);
    }
    langSelect.value = lang;
  }
  fillVoices(select, lang, id);
  select.value = id;
  if (select.selectedIndex < 0) select.selectedIndex = 0;
  updateNote(select);
  if (parseKittenVoice(id)) updateForGpu();
}
