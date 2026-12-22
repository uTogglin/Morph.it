/**
 * Text-to-speech voices beyond the Kokoro ones, and the language + voice
 * pickers. The Kokoro voices (English) are listed in index.html, the Kitten
 * TTS 2 ones here: Mini voices have ids like "kitten:de:lena", Pico ones "pico:de:anna".
 *
 * Pico is a smaller model that is about 12x faster on the CPU. It is offered on
 * slow devices, for the languages where it was as accurate as Mini. A voice
 * always keeps its own model, so a picked voice never turns into another one.
 */
import { isSmallDevice } from "./utils/small-device.ts";

/** The voice until the user picks one, e.g. "af_heart" (Kokoro) or "kitten:en:eleanor". */
const DEFAULT_VOICE = "kitten:en:iris";

export function savedVoice(): string {
  try { return localStorage.getItem("convert-tts-voice") ?? DEFAULT_VOICE; } catch { return DEFAULT_VOICE; }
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
  try { if (localStorage.getItem("convert-ai-device") === "wasm") return true; } catch {}
  return noGpu || isSmallDevice();
}

const langOf = (id: string) => parseKittenVoice(id)?.lang ?? "en";

const kokoroVoices = new WeakMap<HTMLSelectElement, Node[]>();

function fillVoices(select: HTMLSelectElement, lang: string, current = "") {
  if (!kokoroVoices.has(select)) kokoroVoices.set(select, [...select.children]);
  const language = LANGUAGES[lang];
  const english = lang === "en";

  const group = (label: string, names: string, engine = "kitten") => {
    const el = document.createElement("optgroup");
    // English has two engines, so there the names say which one it is.
    el.label = english ? `Kitten: ${label}` : label;
    const suffix = !english ? "" : engine === "pico" ? " (Kitten, fast)" : " (Kitten)";
    el.append(...names.split(" ").map((n) => new Option(n + suffix, `${engine}:${lang}:${n.toLowerCase()}`)));
    return names ? [el] : [];
  };
  const pico = isSlowDevice() || current.startsWith("pico:") ? language.pico : undefined;
  select.replaceChildren(
    ...(english ? kokoroVoices.get(select)! : []),
    ...(pico ? [...group("Fast (Female)", pico.female, "pico"), ...group("Fast (Male)", pico.male, "pico")] : []),
    ...group("Female", language.female), ...group("Male", language.male),
    ...(language.shared ? [...group("English speakers (Female)", SHARED.female), ...group("English speakers (Male)", SHARED.male)] : []),
  );
}

const languageSelect = (voices: HTMLSelectElement) => document.getElementById(voices.dataset.lang ?? "") as HTMLSelectElement | null;

function updateNote(select: HTMLSelectElement) {
  const note = document.getElementById(select.dataset.note ?? "");
  if (note) note.hidden = !(parseKittenVoice(select.value)?.model === "mini" && isSlowDevice());
}

/** Rebuild the voice lists after the device changed (GPU check done, CPU chosen). */
export function refreshVoices() {
  for (const select of document.querySelectorAll<HTMLSelectElement>("select[data-lang]")) {
    if (kokoroVoices.has(select)) showVoice(select, select.value);
  }
}

/** Select a voice, switching the picker to its language first. */
export function showVoice(select: HTMLSelectElement, id: string) {
  const lang = langOf(id);
  const langSelect = languageSelect(select);
  if (langSelect) {
    if (!langSelect.options.length) {
      langSelect.append(...Object.entries(LANGUAGES).map(([code, l]) => new Option(l.label, code)));
      // Announce the new voice as if it had been picked, so it is saved too.
      langSelect.addEventListener("change", async () => {
        await checkGpu();
        fillVoices(select, langSelect.value);
        select.selectedIndex = 0;
        if (langSelect.value === langOf(DEFAULT_VOICE)) select.value = DEFAULT_VOICE;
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
