/**
 * All settings of the site, in one place. Every value is kept in localStorage under the key it always had.
 *
 *   settings.privacy                  read
 *   settings.privacy = true           save it, and tell everyone who listens
 *   onSetting("privacy", show)        run show(value) at every change, wherever it was made
 *   onSetting("privacy", show, { now: true })   the same, and once right away
 *   resetSetting("privacy"), isDefault("privacy")
 */
import type { BgModel } from "../bg-removal.ts";

interface Kind<T> { key: string; def: T; read: (saved: string) => T; write: (value: T) => string }

const flag = (key: string, def = false): Kind<boolean> =>
  ({ key, def, read: v => { try { return typeof JSON.parse(v) === "boolean" ? JSON.parse(v) : def; } catch { return def; } }, write: String });
const text = (key: string, def = ""): Kind<string> => ({ key, def, read: v => v, write: v => v });
const number = (key: string, def = 0): Kind<number> => ({ key, def, read: v => parseFloat(v) || def, write: String });
const choice = <T extends string>(key: string, def: T, ...others: T[]): Kind<T> =>
  ({ key, def, read: v => others.find(o => o === v) ?? def, write: v => v });

const kinds = {
  // Files
  autoDownload: flag("convert-auto-download", true),
  /** Several results become one ZIP */
  zipResults: flag("convert-archive-multi", true),
  /** Changes in the full image editor go to every loaded picture */
  applyAll: flag("convert-apply-all"),
  /** "simple": one entry per format. "advanced": one per format and tool, to pick the tool by hand */
  formatList: choice<"simple" | "advanced">("convert-format-list", "simple", "advanced"),

  // Pictures
  /** Cut the background out of converted pictures. The old key may still be "true" from before the switch was removed. */
  removeBg: flag("convert-remove-bg-batch"),
  bgMode: choice<"local" | "api">("convert-bg-mode", "local", "api"),
  bgApiKey: text("convert-bg-api-key"),
  /** "detail" is BiRefNet: finer hair and edges, needs a GPU */
  bgModel: choice<BgModel>("convert-bg-model", "fast", "detail"),
  /** Keep text and graphics on flat backgrounds */
  bgCorrection: flag("convert-bg-correction"),
  rescale: flag("convert-rescale"),
  rescaleWidth: number("convert-rescale-width"),
  rescaleHeight: number("convert-rescale-height"),
  rescaleLock: flag("convert-rescale-lock", true),
  inpaintModel: choice<"migan" | "lama">("convert-inpaint-model", "migan", "lama"),
  inpaintFeather: flag("convert-inpaint-feather"),
  openrouterKey: text("convert-openrouter-key"),

  // Privacy: no metadata in results, random file names for remove.bg
  privacy: flag("convert-privacy"),

  // Video
  /** In MB, 0 for none */
  compressTarget: number("convert-compress-target"),
  compressMode: choice<"auto" | "lossy">("convert-compress-mode", "auto", "lossy"),
  compressCodec: choice<"h264" | "h265" | "av1">("convert-compress-codec", "h264", "h265", "av1"),
  compressSpeed: choice<"fast" | "balanced" | "quality">("convert-compress-speed", "balanced", "fast", "quality"),
  compressWebm: flag("convert-compress-webm"),
  /** Used when there is no target size */
  compressQuality: choice<"small" | "balanced" | "best">("convert-compress-quality", "balanced", "small", "best"),

  // Speech and text
  ttsVoice: text("convert-tts-voice", "kitten:en:iris"),
  ttsSpeed: number("convert-tts-speed", 1),
  sttModel: text("convert-stt-model", "base"),
  /** "" finds the language by itself */
  sttLanguage: text("convert-stt-language"),
  sumModel: text("convert-sum-model", "distilbart-12-6"),
  sumWords: number("convert-sum-word-limit", 150),
  sumProxy: flag("convert-sum-cors-proxy"),
  ocrLanguage: text("convert-ocr-lang", "eng"),

  // PDF editor
  pdfBrush: number("convert-pde-brush", 3),
  pdfFont: number("convert-pde-font", 16),
  /** The signature for PDFs, see pdf-editor-sign.ts. It never leaves this browser. */
  pdfSignature: text("convert-pde-signature"),

  // This device
  aiDevice: choice<"auto" | "wasm">("convert-ai-device", "auto", "wasm"),
  /** "" until the question was answered */
  cacheModels: choice<"" | "yes" | "no">("convert-cache-models", "", "yes", "no"),
};

type Kinds = typeof kinds;
export type SettingName = keyof Kinds;
export type Settings = { -readonly [K in SettingName]: Kinds[K] extends Kind<infer T> ? T : never };
type Listener<K extends SettingName> = (value: Settings[K], name: K) => void;

const kindOf = (name: SettingName) => kinds[name] as Kind<unknown>;
const values: Record<string, unknown> = {};
const listeners = new Map<SettingName, Set<Listener<any>>>();
const names = Object.keys(kinds) as SettingName[];

function load(name: SettingName): unknown {
  const { key, def, read } = kindOf(name);
  try {
    const saved = localStorage.getItem(key);
    return saved === null ? def : read(saved);
  } catch { return def; }
}

function tell(name: SettingName) {
  for (const listener of [...listeners.get(name) ?? []]) listener(values[name] as never, name);
}

export const settings = {} as Settings;
for (const name of names) {
  values[name] = load(name);
  Object.defineProperty(settings, name, {
    enumerable: true,
    get: () => values[name],
    set(value: unknown) {
      try { localStorage.setItem(kindOf(name).key, kindOf(name).write(value)); } catch { /* storage blocked: it holds until the page closes */ }
      if (values[name] === value) return;
      values[name] = value;
      tell(name);
    },
  });
}

export const defaults = Object.fromEntries(names.map(name => [name, kindOf(name).def])) as Readonly<Settings>;

/** Run `listener` at every change of a setting (or of any in a list). Returns a function that stops it. */
export function onSetting<K extends SettingName>(name: K | readonly K[], listener: Listener<K>, { now = false } = {}): () => void {
  const all = (typeof name === "string" ? [name] : name) as K[];
  for (const n of all) {
    if (!listeners.has(n)) listeners.set(n, new Set());
    listeners.get(n)!.add(listener);
  }
  if (now) for (const n of all) listener(settings[n], n);
  return () => { for (const n of all) listeners.get(n)?.delete(listener); };
}

export const isDefault = (name: SettingName) => values[name] === kindOf(name).def;

/** Back to how it was before anything was chosen */
export function resetSetting(name: SettingName) {
  try { localStorage.removeItem(kindOf(name).key); } catch {}
  if (isDefault(name)) return;
  values[name] = kindOf(name).def;
  tell(name);
}

// Changed in another tab
if (typeof window !== "undefined") window.addEventListener("storage", e => {
  for (const name of names) {
    if (e.key !== null && e.key !== kindOf(name).key) continue;
    const value = load(name);
    if (value === values[name]) continue;
    values[name] = value;
    tell(name);
  }
});
