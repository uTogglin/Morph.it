/**
 * Background (black, violet or light) and accent colour. buildPages.js also puts this file into the
 * <head>, so that both are there before the first paint; it can't import anything that runs.
 *
 *   look.theme, look.setTheme("light"), look.toggleLights()
 *   look.accent, look.setAccent("#00b894")
 *   look.saved, look.setSaved(["#00b894"])      up to three colours of the person's own
 *   look.onChange(fn)                           after any of these changed
 *
 * CSS gets: --r (accent, readable on the background), --on (text on it), --acc (light version, for
 * shapes), --ink-acc (dark version, for marks on white), --pale and --tint (nearly white).
 */
export type Theme = "black" | "violet" | "light";
export const THEMES: readonly Theme[] = ["black", "violet", "light"];
export const DEFAULT_ACCENT = "#bda2ff";
export const PRESETS: readonly [name: string, colour: string][] = [
  ["Purple", DEFAULT_ACCENT], ["Blue", "#0984e3"], ["Green", "#00b894"], ["Coral", "#e17055"],
  ["Yellow", "#fdcb6e"], ["Pink", "#e84393"], ["Red", "#ff6b6b"], ["Classic blue", "#1c77ff"],
];

const THEME_KEY = "convert-theme";
const ACCENT_KEY = "convert-accent";
const SAVED_KEYS = ["convert-custom-color-1", "convert-custom-color-2", "convert-custom-color-3"];
/** The purple from before, which was stored for everyone who never picked a colour */
const OLD_PURPLE = "#7c3aed";

const get = (key: string) => { try { return localStorage.getItem(key); } catch { return null; } };
const put = (key: string, value: string | undefined) => {
  try { if (value === undefined) localStorage.removeItem(key); else localStorage.setItem(key, value); } catch { /* storage blocked */ }
};
const isColour = (value: string | null | undefined): value is string => !!value && /^#[0-9a-f]{6}$/i.test(value);

// ── Colour maths (OKLCH: lightness, strength, hue) ──
const linear = (v: number) => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4;
const gamma = (v: number) => v <= .0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - .055;
const channels = (hex: string) => [1, 3, 5].map(i => linear(parseInt(hex.slice(i, i + 2), 16) / 255));

function toLch(hex: string): [number, number, number] {
  const [r, g, b] = channels(hex);
  const l = Math.cbrt(.4122214708 * r + .5363325363 * g + .0514459929 * b);
  const m = Math.cbrt(.2119034982 * r + .6806995451 * g + .1073969566 * b);
  const s = Math.cbrt(.0883024619 * r + .2817188376 * g + .6299787005 * b);
  const A = 1.9779984951 * l - 2.428592205 * m + .4505937099 * s, B = .0259040371 * l + .7827717662 * m - .808675766 * s;
  return [.2104542553 * l + .793617785 * m - .0040720468 * s, Math.hypot(A, B), Math.atan2(B, A)];
}
function fromLch(L: number, C: number, H: number) {
  const A = C * Math.cos(H), B = C * Math.sin(H);
  const l = (L + .3963377774 * A + .2158037573 * B) ** 3, m = (L - .1055613458 * A - .0638541728 * B) ** 3, s = (L - .0894841775 * A - 1.291485548 * B) ** 3;
  return [4.0767416621 * l - 3.3077115913 * m + .2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - .3413193965 * s, -.0041960863 * l - .7034186147 * m + 1.707614701 * s];
}
/** The strongest colour a screen can show with this lightness and hue, up to strength C */
function toHex(L: number, C: number, H: number): string {
  let v = fromLch(L, C, H);
  while (C > .001 && v.some(x => x < -.0005 || x > 1.0005)) { C *= .96; v = fromLch(L, C, H); }
  return "#" + v.map(x => Math.round(gamma(Math.max(0, Math.min(1, x))) * 255).toString(16).padStart(2, "0")).join("");
}
const luminance = (hex: string) => { const [r, g, b] = channels(hex); return .2126 * r + .7152 * g + .0722 * b; };
export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + .05) / (Math.min(x, y) + .05);
}

/** An accent as it looks on a background: hue and strength stay, lightness moves just enough to be readable */
export function onBackground(colour: string, theme: Theme): { colour: string; text: string } {
  const [L, C, H] = toLch(colour);
  const shown = theme === "light" ? toHex(Math.min(L, .54), C, H) : L >= .74 ? colour : toHex(.77, C, H);
  return { colour: shown, text: contrast(shown, "#ffffff") > 4.5 ? "#ffffff" : "#121214" };
}

// ── State ──
const readTheme = (): Theme => { const saved = get(THEME_KEY); return saved === "light" || saved === "violet" ? saved : "black"; };
const readAccent = () => {
  const saved = get(ACCENT_KEY)?.toLowerCase();
  return !isColour(saved) || saved === OLD_PURPLE ? DEFAULT_ACCENT : saved;
};
const readSaved = () => SAVED_KEYS.map(get).filter(isColour).map(c => c.toLowerCase());

let theme = readTheme();
let accent = readAccent();
let saved = readSaved();
/** The dark background to go back to when the lights go off */
let dark: Theme = theme === "light" ? "black" : theme;
const listeners = new Set<() => void>();

/** A colour with the accent's hue: lightness 0–1, and `strength` times its own */
export const accentAt = (lightness: number, strength: number) => { const [, C, H] = toLch(accent); return toHex(lightness, C * strength, H); };

function paint() {
  const root = document.documentElement, style = root.style;
  const { colour, text } = onBackground(accent, theme);
  root.dataset.theme = theme;
  style.setProperty("--r", colour);
  style.setProperty("--on", text);
  style.setProperty("--acc", onBackground(accent, "black").colour);
  style.setProperty("--ink-acc", onBackground(accent, "light").colour);
  style.setProperty("--pale", accentAt(.91, .2));
  style.setProperty("--tint", accentAt(.965, .07));
}
function changed() {
  paint();
  for (const listener of [...listeners]) listener();
}

export const look = {
  get theme() { return theme; },
  setTheme(value: Theme) {
    theme = value;
    if (value !== "light") dark = value;
    put(THEME_KEY, value);
    changed();
  },
  toggleLights() { look.setTheme(theme === "light" ? dark : "light"); },

  get accent() { return accent; },
  setAccent(value: string) {
    accent = value.toLowerCase();
    put(ACCENT_KEY, accent);
    changed();
  },

  get saved(): readonly string[] { return saved; },
  setSaved(colours: readonly string[]) {
    saved = colours.slice(0, SAVED_KEYS.length);
    SAVED_KEYS.forEach((key, i) => put(key, saved[i]));
    changed();
  },

  onChange(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
};

paint();
// Changed in another tab
window.addEventListener("storage", e => {
  if (e.key !== null && e.key !== THEME_KEY && e.key !== ACCENT_KEY && !SAVED_KEYS.includes(e.key)) return;
  [theme, accent, saved] = [readTheme(), readAccent(), readSaved()];
  changed();
});
