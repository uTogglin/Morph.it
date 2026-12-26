/** What the settings panel shows: sections and their settings. The values live in store.ts. */
import { firstVoice, isSlowVoice, languageOfVoice, voiceGroups, voiceLanguages } from "../tts-voices.ts";
import type { Icon } from "../ui/icons.ts";
import type { Tool } from "../ui/tools.ts";
import { defaults, isDefault, resetSetting, settings, type SettingName, type Settings } from "./store.ts";

type Value = string | number | boolean;
type Option = readonly [value: string, name: string, note?: string];
export type OptionGroup = { group: string; options: readonly Option[] };

export interface Item {
  id: string;
  /** switch | side by side | big buttons | list | dropdown | number | number with limits of sites | slider | secret key | width and height | own block */
  type: "switch" | "side" | "pick" | "list" | "select" | "number" | "size" | "range" | "key" | "sides" | "storage" | "reset";
  label: string;
  hint?: string | (() => string);
  /** Heading above it */
  group?: string;
  /** In "For this page" when a section has more settings than fit there */
  top?: true;
  /** Something leaves the device */
  online?: true;
  /** More words that find it in the search */
  words?: string;
  /** Only shown while this is true */
  when?: () => boolean;
  /** Why it has no effect right now, or "" */
  off?: () => string;
  options?: readonly Option[] | (() => readonly (Option | OptionGroup)[]);
  columns?: number;
  min?: number; max?: number; step?: number; unit?: string;
  link?: readonly [text: string, address: string];
  get(): Value;
  set(value: Value): void | Promise<void>;
  isDefault(): boolean;
  reset(): void;
  /** The standard value in words, for the button that puts it back */
  standard?: string;
}

/** An item that is one setting of the store */
function of<K extends SettingName>(name: K, item: Omit<Item, "id" | "get" | "set" | "isDefault" | "reset"> & Partial<Item>): Item {
  return {
    id: name,
    get: () => settings[name] as Value,
    set: v => { settings[name] = v as Settings[K]; },
    isDefault: () => isDefault(name),
    reset: () => resetSetting(name),
    ...item,
  };
}
const own = (item: Partial<Item> & Pick<Item, "id" | "type" | "label">): Item =>
  ({ get: () => "", set() {}, isDefault: () => true, reset() {}, ...item });

const OCR_LANGUAGES: Option[] = [
  ["eng", "English"], ["spa", "Spanish"], ["fra", "French"], ["deu", "German"], ["ita", "Italian"], ["por", "Portuguese"],
  ["rus", "Russian"], ["jpn", "Japanese"], ["kor", "Korean"], ["chi_sim", "Chinese (Simplified)"], ["chi_tra", "Chinese (Traditional)"],
  ["ara", "Arabic"], ["hin", "Hindi"], ["pol", "Polish"],
];
const SPOKEN_LANGUAGES: Option[] = [
  ["", "Find automatically"], ["en", "English"], ["es", "Spanish"], ["fr", "French"], ["de", "German"], ["it", "Italian"], ["pt", "Portuguese"],
  ["nl", "Dutch"], ["ru", "Russian"], ["ja", "Japanese"], ["ko", "Korean"], ["zh", "Chinese"], ["ar", "Arabic"], ["hi", "Hindi"], ["pl", "Polish"], ["sv", "Swedish"],
];

/** The size to start with when "File size" is chosen */
let lastTarget = settings.compressTarget || 50;

export interface Section {
  id: "convert" | "privacy" | "ai" | "compress" | "image" | "speech" | "summarize" | "ocr" | "pdf";
  name: string;
  icon: Icon;
  about: string;
  /** Tools it is the "For this page" of. Sections without tools are listed first. */
  tools?: Tool[];
  items: Item[];
}
export type SectionId = Section["id"];

export const SECTIONS: Section[] = [
  { id: "convert", name: "Converting and saving", icon: "convert", about: "Simple or advanced, downloads, archives", items: [
    of("formatList", { type: "side", label: "Mode", hint: "Advanced shows every format and engine", options: [["simple", "Simple"], ["advanced", "Advanced"]], words: "expert codec" }),
    of("autoDownload", { type: "switch", label: "Download automatically", hint: "As soon as a file is done", words: "save" }),
    of("zipResults", { type: "switch", label: "Put several files into one ZIP", words: "archive pack 7z tar" }),
  ] },
  { id: "privacy", name: "Privacy and storage", icon: "shield", about: "Details in files, downloaded models", items: [
    of("privacy", { type: "switch", label: "Privacy mode", hint: "Removes place, camera, names and dates from saved files. Files for online services get a random name.", words: "metadata exif gps location" }),
    of("cacheModels", {
      type: "switch", label: "Keep downloaded AI models", hint: "They stay on this device, so they start faster next time", words: "cache offline",
      get: () => settings.cacheModels === "yes",
      set: v => { settings.cacheModels = v ? "yes" : "no"; },
      isDefault: () => settings.cacheModels !== "yes",
      reset: () => { settings.cacheModels = "no"; },
    }),
    own({ id: "storage", type: "storage", label: "Storage used", words: "cache clear delete space files downloaded refresh" }),
    own({ id: "reset", type: "reset", label: "Reset everything", words: "start over clear site data delete standard" }),
  ] },
  { id: "ai", name: "AI", icon: "chip", about: "Speed, key for making pictures", items: [
    of("aiDevice", { type: "list", label: "Speed", options: [["auto", "Automatic", "Uses your graphics card"], ["wasm", "Processor only", "Slower, but less lag"]], words: "gpu cpu webgpu graphics lag performance acceleration" }),
    of("openrouterKey", { type: "key", label: "OpenRouter key", online: true, hint: "For making and changing pictures. What you ask for is sent to OpenRouter.", link: ["Get a key", "https://openrouter.ai/settings/keys"], words: "api generate image prompt" }),
  ] },
  { id: "compress", name: "Compress", icon: "compress", about: "Video type, speed, target size", tools: ["compress"], items: [
    own({
      id: "aim", type: "pick", columns: 2, label: "Aim for", options: [["quality", "Quality"], ["size", "File size"]], words: "target", standard: "Quality",
      get: () => settings.compressTarget > 0 ? "size" : "quality",
      set: v => {
        if (settings.compressTarget > 0) lastTarget = settings.compressTarget;
        settings.compressTarget = v === "size" ? lastTarget : 0;
      },
      isDefault: () => settings.compressTarget === 0,
      reset: () => resetSetting("compressTarget"),
    }),
    of("compressQuality", { type: "pick", columns: 3, label: "Quality", options: [["small", "Smaller"], ["balanced", "Balanced"], ["best", "Best"]], when: () => settings.compressTarget === 0 }),
    of("compressTarget", {
      type: "size", label: "Largest size", min: .1, max: 9999, step: 10, unit: "MB", when: () => settings.compressTarget > 0, words: "discord x twitter target mb",
      isDefault: () => true, // "Aim for" puts it back
    }),
    of("compressSpeed", { type: "pick", columns: 3, label: "Speed", hint: "Slower makes a better picture at the same size", options: [["fast", "Fast"], ["balanced", "Balanced"], ["quality", "Best quality"]], words: "preset" }),
    of("compressCodec", { type: "pick", columns: 2, label: "Video type", options: [["h264", "Plays everywhere", "H.264"], ["h265", "Smaller files", "H.265"], ["av1", "Best picture", "AV1"]], off: () => settings.compressWebm ? "WebM is on, so this is only used if WebM doesn’t work" : "", words: "codec hevc avc av1 mp4" }),
    of("compressWebm", { type: "switch", label: "Save as WebM", hint: "For websites. Takes the place of the video type.", words: "vp9" }),
  ] },
  { id: "image", name: "Image tools", icon: "image", about: "Backgrounds, objects, resizing", tools: ["quick-image", "image"], items: [
    of("bgMode", { group: "Remove backgrounds", type: "list", label: "Where backgrounds are removed", top: true, options: [["local", "On this device", "Nothing is sent"], ["api", "remove.bg", "Online"]], words: "background removal api" }),
    of("bgApiKey", { type: "key", label: "remove.bg key", top: true, online: true, hint: "Your pictures are sent to remove.bg. The service is closing down and may stop working.", link: ["Get a key", "https://www.remove.bg/api"], when: () => settings.bgMode === "api", words: "api" }),
    of("bgModel", { type: "pick", columns: 2, label: "Model for backgrounds", top: true, hint: "Fine detail needs a strong graphics card", options: [["fast", "Fast", "120 MB"], ["detail", "Fine detail", "500 MB"]], when: () => settings.bgMode === "local", words: "download hair background" }),
    of("removeBg", { type: "switch", label: "Remove backgrounds when converting", top: true, hint: "Every file that becomes a picture" }),
    of("bgCorrection", { type: "switch", label: "Keep text and graphics", hint: "When they sit on a plain background", when: () => settings.bgMode === "local", words: "logo" }),
    of("inpaintModel", { group: "Remove objects", type: "pick", columns: 2, label: "Model for removing objects", options: [["migan", "Fast", "For small things"], ["lama", "Finer", "For large areas"]], words: "erase inpaint mi-gan migan lama" }),
    of("inpaintFeather", { type: "switch", label: "Soften edges", hint: "Of the places where something was removed", words: "feather blur" }),
    own({
      id: "resize", group: "Resize pictures", type: "sides", label: "New size", hint: "Already filled in when you open a picture. Leave a side empty to keep its size.", words: "width height pixels dimensions rescale", standard: "empty",
      get: () => settings.rescale ? `${settings.rescaleWidth || ""}x${settings.rescaleHeight || ""}` : "x",
      set: v => {
        const [w, h] = String(v).split("x").map(n => parseInt(n) || 0);
        settings.rescaleWidth = w;
        settings.rescaleHeight = h;
        settings.rescale = w > 0 || h > 0;
      },
      isDefault: () => !settings.rescale || !(settings.rescaleWidth || settings.rescaleHeight),
      reset: () => { resetSetting("rescaleWidth"); resetSetting("rescaleHeight"); resetSetting("rescale"); },
    }),
    of("rescaleLock", { type: "switch", label: "Keep proportions", hint: "Set one side and the other follows", words: "aspect ratio" }),
  ] },
  { id: "speech", name: "Text and speech", icon: "speech", about: "Voice, reading speed, writing down", tools: ["speech"], items: [
    own({
      id: "voiceLanguage", group: "Read text aloud", type: "select", label: "Voice language", top: true, options: voiceLanguages, words: "tts voice", standard: "English",
      get: () => languageOfVoice(settings.ttsVoice),
      set: async v => { settings.ttsVoice = await firstVoice(String(v)); },
    }),
    of("ttsVoice", {
      type: "select", label: "Voice", top: true, standard: "Iris", words: "tts iris heart bella emma george read aloud kokoro kitten",
      options: () => voiceGroups(languageOfVoice(settings.ttsVoice), settings.ttsVoice).map(g => ({ group: g.label, options: g.voices })),
      hint: () => isSlowVoice(settings.ttsVoice) ? "May be slow on this device" : "",
    }),
    of("ttsSpeed", { type: "range", label: "Reading speed", top: true, min: .5, max: 2, step: .1, words: "tts slow fast" }),
    of("sttModel", { group: "Write down speech", type: "list", label: "Model for writing down", top: true, options: [["base", "Fastest", "75 to 150 MB"], ["small", "Fast", "250 to 490 MB"], ["medium", "Balanced", "1 GB"], ["large-v3-turbo", "Best", "0.8 to 1.6 GB"]], words: "stt whisper transcribe download" }),
    of("sttLanguage", { type: "select", label: "Spoken language", top: true, options: SPOKEN_LANGUAGES, words: "stt transcribe" }),
  ] },
  { id: "summarize", name: "Summarize", icon: "sum", about: "Model, length, blocked pages", tools: ["summarize"], items: [
    of("sumModel", { type: "list", label: "Model", options: [["distilbart-6-6", "Fast", "270 MB to 1.1 GB"], ["distilbart-12-6", "Balanced", "340 MB to 1.4 GB"], ["bart-large-cnn", "Best", "440 MB to 1.8 GB"]], words: "download ai" }),
    of("sumWords", { type: "number", label: "Length", min: 50, max: 500, step: 10, unit: "words", words: "short long" }),
    of("sumProxy", { type: "switch", label: "Open blocked web pages", online: true, hint: "A helper service (allorigins.win or codetabs.com) gets the page’s address", words: "cors proxy link url" }),
  ] },
  { id: "ocr", name: "OCR", icon: "ocr", about: "Language of the text", tools: ["ocr"], items: [
    of("ocrLanguage", { type: "select", label: "Language in the picture", options: OCR_LANGUAGES, words: "scan read text" }),
  ] },
  { id: "pdf", name: "PDF editor", icon: "pdf", about: "Brush and text size", tools: ["pdf-editor"], items: [
    of("pdfBrush", { type: "number", label: "Brush size", min: 1, max: 20, step: 1, unit: "px", words: "draw pen" }),
    of("pdfFont", { type: "number", label: "Text size", min: 8, max: 72, step: 1, unit: "px", words: "font" }),
  ] },
];

/** The standard value of an item in words */
export function standardOf(item: Item): string {
  if (item.standard) return item.standard;
  const value = defaults[item.id as SettingName] as Value;
  if (Array.isArray(item.options)) return (item.options as readonly Option[]).find(o => o[0] === value)?.[1] ?? "";
  return value === "" ? "empty" : item.type === "range" ? `${value}x` : `${value}${item.unit ? ` ${item.unit}` : ""}`;
}
