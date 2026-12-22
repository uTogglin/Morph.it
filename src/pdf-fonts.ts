/**
 * Fonts for the PDF editor, without any interface: making sense of font names in a
 * PDF, the library of free fonts, similar fonts, and getting font files, whether from
 * the library or from the user. Files the user brings never leave the page.
 *
 * The library list is downloaded whole, and only names that are in it are requested:
 * what a PDF contains is compared with the list here and not sent anywhere.
 */
import { FONTSOURCE_API } from "./editor/FontPicker.ts";
import { cachedFetch } from "./cached-fetch.ts";
import { TrueTypeFont } from "./pdf-embed-font.ts";

export interface FontStyle { weight: number; bold: boolean; italic: boolean; }
/** What a font is for. Only text fonts can be replaced. */
export type FontUse = "text" | "symbols" | "formulas";

export type Category = "sans-serif" | "serif" | "monospace" | "display" | "handwriting";

/** One style of a font the user brought. */
export interface FontFile { weight: number; italic: boolean; load: () => Promise<TrueTypeFont>; }

/** A font that can be chosen. */
export interface FontChoice {
  id: string;
  family: string;
  category: Category;
  weights: number[];
  italic: boolean;
  /** Which letters it comes with, for library fonts. */
  subsets: string[];
  /** Installed with the system, so its file can't be read. */
  system?: boolean;
  /** Brought by the user. */
  files?: FontFile[];
}

/* ── Font names ── */

const squeeze = (name: string) => name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

const STYLE_WORDS: [RegExp, number | "italic" | ""][] = [
  [/^(?:extra|ultra)[ -]?light/i, 200], [/^(?:semi|demi)[ -]?light/i, 350], [/^(?:semi|demi)[ -]?bold/i, 600],
  [/^(?:extra|ultra)[ -]?bold/i, 800], [/^(?:thin|hairline)/i, 100], [/^light/i, 300], [/^medi(?!um)/i, 700], [/^medium/i, 500],
  [/^(?:bold|bd(?![a-z]))/i, 700], [/^demi/i, 600], [/^(?:black|heavy)/i, 900],
  [/^(?:italic|ital|oblique|obli|slanted|slant|inclined|it(?![a-z]))/i, "italic"], [/^(?:regular|regu|roman|normal|book|text(?![a-z])|psmt|ps|mt)/i, ""],
];

/** A font's full name in a PDF, without the differences in how programs write it. */
export const plainName = (name: string) => name.replace(/[\s,_-]+/g, "-");

/** Read words such as "BoldItalicMT"; null when it isn't only style words. */
function readStyle(words: string) {
  let weight = 0, italic = false, rest = words.replace(/^[\s,_-]+/, "");
  while (rest) {
    const found = STYLE_WORDS.find(([pattern]) => pattern.test(rest));
    if (!found) return null;
    if (found[1] === "italic") italic = true; else if (found[1]) weight = found[1];
    rest = rest.replace(found[0], "").replace(/^[\s,_-]+/, "");
  }
  return { weight, italic };
}

const TEX: Record<string, [string, number, boolean]> = {
  R: ["", 400, false], RM: ["", 400, false], SL: ["", 400, true], TI: ["", 400, true], B: ["", 700, false], BX: ["", 700, false],
  BXTI: ["", 700, true], BXSL: ["", 700, true], BI: ["", 700, true], BL: ["", 700, true], SS: [" Sans", 400, false], SSI: [" Sans", 400, true], SI: [" Sans", 400, true],
  SSBX: [" Sans", 700, false], SX: [" Sans", 700, false], SSDC: [" Sans", 600, false], TT: [" Typewriter", 400, false],
  ITT: [" Typewriter", 400, true], IT: [" Typewriter", 400, true], SLTT: [" Typewriter", 400, true],
};
const FORMULAS = /^(?:(?:LM|NewCM|XITS|STIX\w*|Cambria|Libertinus|TeXGyre\w*|Latin ?Modern|Asana)[- ]?Math|CM(?:MI|SY|EX|MIB|BSY)|MS[AB]M|EU[FRSE][BMX]|RSFS|LASY|STMARY|WASY|BBM|BBOLD|MT-?(?:MI|SY|EX)|MTExtra|MTExtraTiger|(?:tx|px|nx|New)?(?:sy|ex|mi)[abc]?\d|(?:rtx|ntx|npx)?[tp]x(?:sy|ex|mi)|CMR\d+Math|esint|Euclid(?:Math|Symbol|Extra))/i;
const SYMBOLS = /^(?:symbol|wingdings|webdings|zapfdingbats|dingbats|marlett|bookshelfsymbol|monotypesorts|fontawesome|materialicons|materialsymbols|segoemdl|segoefluent|segoeuisymbol|segoeuiemoji|applecoloremoji|notocoloremoji|notoemoji|glyphicons|ionicons|octicons|feather|opensymbol|starsymbol|bootstrapicons|pifont|marvosym|bbding)|icons?$|icomoon|barcode|code39|code128/i;

/** The names as people write them. */
const SPELLING = new Map(([
  "Times New Roman", "Arial", "Arial Narrow", "Arial Black", "Arial Unicode MS", "Helvetica", "Helvetica Neue", "Courier New", "Courier", "Times",
  "Calibri", "Cambria", "Candara", "Consolas", "Constantia", "Corbel", "Aptos", "Segoe UI", "Tahoma", "Verdana", "Georgia", "Trebuchet MS",
  "Comic Sans MS", "Lucida Console", "Lucida Sans Unicode", "Palatino Linotype", "Book Antiqua", "Bookman Old Style", "Century Gothic",
  "Century Schoolbook", "Franklin Gothic", "Gill Sans", "Garamond", "Impact", "MS Gothic", "MS Mincho", "SF Pro", "DejaVu Sans", "DejaVu Serif",
  "DejaVu Sans Mono", "FreeSans", "FreeSerif", "FreeMono", "PT Sans", "PT Serif", "PT Mono", "IBM Plex Sans", "IBM Plex Serif", "IBM Plex Mono",
]).map(name => [squeeze(name), name]));
for (const [from, to] of [
  ["TimesNewRomanPS", "Times New Roman"], ["NimbusRomNo9L", "Nimbus Roman"], ["NimbusSanL", "Nimbus Sans"], ["NimbusMonL", "Nimbus Mono"],
  ["CourierNewPS", "Courier New"], ["Trebuchet", "Trebuchet MS"], ["ComicSans", "Comic Sans MS"], ["PalatinoLinotype", "Palatino Linotype"],
  ["URWPalladioL", "URW Palladio"], ["CenturySchL", "Century Schoolbook"], ["URWBookmanL", "URW Bookman"], ["SegoeUI", "Segoe UI"], ["TimesLTStd", "Times"],
  ["HelveticaLTStd", "Helvetica"], ["ArialUnicodeMS", "Arial Unicode MS"], ["LMRoman", "Latin Modern Roman"], ["LMSans", "Latin Modern Sans"],
  ["LMMono", "Latin Modern Mono"], ["CMUSerif", "CMU Serif"],
]) SPELLING.set(squeeze(from), to);

interface NameHints { family?: string; weight?: number; bold?: boolean; italic?: boolean; type3?: boolean; }

/** The family, style and use behind a font name such as "ABCDEF+TimesNewRomanPS-BoldMT". */
export function readFontName(raw: string, hints: NameHints = {}): { family: string; style: FontStyle; use: FontUse } {
  let name = raw.replace(/^(?:[A-Z]{6}\+)+/, "").replace(/-Identity-[HV]$|-WinAnsi\w*$|-90ms\w*$/, "").replace(/#20/g, " ").trim();
  let weight = 0, italic = false, family: string;
  const tex = /^(?:CM|SF|EC|TC)([A-Z]+?)\d{1,4}$/.exec(name);
  if (FORMULAS.test(name)) return { family: name, style: { weight: 400, bold: false, italic: false }, use: "formulas" };
  if (tex && (TEX[tex[1]] || tex[1] === "CSC")) {
    const [suffix, w, i] = TEX[tex[1]] ?? [" Small Caps", 400, false];
    family = `Computer Modern${suffix}`;
    weight = w;
    italic = i;
  } else {
    // Generated names say nothing; the font may know better
    if ((/^(?:CIDFont|TT|T1|F|Font|T3|C2_|TrueType|Type)[+_-]?F?\d*(?:_\d+)?$/i.test(name) || !name) && hints.family) name = hints.family;
    const optical = name.replace(/^(LM[A-Z][a-z]+(?:[A-Z][a-z]+)*?)\d+/, "$1");
    const cut = /^(.+?)[-,_](.+)$/.exec(optical);
    const after = cut && readStyle(cut[2]);
    family = cut && after ? cut[1] : optical;
    if (after) ({ weight, italic } = after);
    if (!SPELLING.has(squeeze(family))) family = family.replace(/(?<=[a-z\d])(?:PSMT|PS|MT)$/, "");
    // Styles that are written on without a dash: "ArialBold", "Segoe UI Semibold"
    for (let at = 3; at < family.length; at++) {
      if (!/[\s,_-]/.test(family[at]) && !(/[A-Z]/.test(family[at]) && /[a-z\d\s]/.test(family[at - 1]))) continue;
      const style = readStyle(family.slice(at));
      const known = SPELLING.get(squeeze(family));
      if (!style || known) continue;
      weight ||= style.weight;
      italic ||= style.italic;
      family = family.slice(0, at);
      break;
    }
    family = SPELLING.get(squeeze(family)) ?? family.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_\s-]+/g, " ").trim();
  }
  weight ||= hints.weight && hints.weight >= 100 && hints.weight <= 900 ? hints.weight : hints.bold ? 700 : 400;
  const use = hints.type3 || SYMBOLS.test(squeeze(name)) ? "symbols" : "text";
  return { family: family || "Unnamed font", style: { weight, bold: weight >= 600, italic: italic || !!hints.italic }, use };
}

export const styleName = ({ weight, italic }: Pick<FontStyle, "weight" | "italic">) =>
  [weight === 400 && italic ? "" : WEIGHTS[Math.round(weight / 100) * 100] ?? String(weight), italic ? "Italic" : ""].filter(Boolean).join(" ");

export const WEIGHTS: Record<number, string> = {
  100: "Thin", 200: "Extra light", 300: "Light", 400: "Regular", 500: "Medium", 600: "Semibold", 700: "Bold", 800: "Extra bold", 900: "Black",
};

/* ── The library ── */

const system = (families: string, category: Category): FontChoice[] => families.split(",").map(family => (
  { id: `_${squeeze(family)}`, family, category, weights: [400, 700], italic: true, subsets: [], system: true }));

export const SYSTEM_FONTS: FontChoice[] = [
  ...system("Arial,Calibri,Helvetica,Impact,Segoe UI,Tahoma,Trebuchet MS,Verdana", "sans-serif"),
  ...system("Book Antiqua,Cambria,Garamond,Georgia,Palatino Linotype,Times New Roman", "serif"),
  ...system("Consolas,Courier New", "monospace"), ...system("Comic Sans MS", "handwriting"),
].sort((a, b) => a.family.localeCompare(b.family));

const ALL_SUBSETS = ["latin", "latin-ext", "greek", "greek-ext", "cyrillic", "cyrillic-ext", "vietnamese"];
/** Fonts with the letter widths of common ones. Known without the list; the first one's files are part of the app. */
const BUILT_IN: FontChoice[] = [
  { id: "arimo", family: "Arimo", category: "sans-serif", weights: [400, 500, 600, 700], italic: true, subsets: ALL_SUBSETS },
  { id: "tinos", family: "Tinos", category: "serif", weights: [400, 700], italic: true, subsets: ALL_SUBSETS },
  { id: "cousine", family: "Cousine", category: "monospace", weights: [400, 700], italic: true, subsets: ALL_SUBSETS },
  { id: "carlito", family: "Carlito", category: "sans-serif", weights: [400, 700], italic: true, subsets: ALL_SUBSETS },
  { id: "caladea", family: "Caladea", category: "serif", weights: [400, 700], italic: true, subsets: ["latin", "latin-ext"] },
  { id: "gelasio", family: "Gelasio", category: "serif", weights: [400, 500, 600, 700], italic: true, subsets: ["latin", "latin-ext", "vietnamese"] },
];

let library: FontChoice[] | null = null;
let loading: Promise<FontChoice[]> | null = null;

/** Library fonts, or an error with a message for the user. A failed download can be tried again. */
export function loadLibrary(): Promise<FontChoice[]> {
  loading ??= (async () => {
    const answer = await cachedFetch(FONTSOURCE_API);
    if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
    const data: any[] = await answer.json();
    library = data.filter(f => f.type !== "icons" && f.category !== "icons" && f.id && f.family).map(f => ({
      id: f.id, family: f.family, category: CATEGORIES.includes(f.category) ? f.category : f.category === "slab-serif" ? "serif" : "display",
      weights: f.weights?.length ? f.weights : [400], italic: !!f.styles?.includes("italic"), subsets: f.subsets ?? ["latin"],
    }));
    return library;
  })().catch(err => { loading = null; throw new Error(reason(err)); });
  return loading;
}

const CATEGORIES = ["sans-serif", "serif", "monospace", "display", "handwriting"];
export const libraryNow = () => library ?? BUILT_IN;

function reason(err: any) {
  return typeof navigator !== "undefined" && navigator.onLine === false ? "You are offline." : /^HTTP/.test(err?.message ?? "")
    ? `The font server answered with an error (${err.message}).` : "The font server couldn't be reached.";
}

/** Fonts the user opened, by family. */
export const ownFonts: FontChoice[] = [];

export function findFont(family: string): FontChoice | undefined {
  const key = squeeze(family), same = (f: FontChoice) => squeeze(f.family) === key;
  return ownFonts.find(same) ?? libraryNow().find(same) ?? SYSTEM_FONTS.find(same);
}

/* ── Similar fonts ── */

/** Free fonts that look like well-known ones, the closest first. The ones before a bar have the same letter widths. */
const ALIKE: [RegExp, string][] = ([
  ["arial|helvetica|helveticaneue|nimbussans|liberationsans|freesans|arialunicodems|swiss721", "arimo|inter"],
  ["times|timesnewroman|nimbusroman|liberationserif|freeserif|texgyretermes", "tinos|stix-two-text"],
  ["courier|couriernew|nimbusmono|liberationmono|freemono|texgyrecursor", "cousine|courier-prime"],
  ["calibri", "carlito|lato"], ["cambria", "caladea|source-serif-4"], ["georgia", "gelasio|source-serif-4"], ["arialnarrow", "|archivo-narrow pt-sans-narrow"],
  ["arialblack", "|archivo-black arimo"], ["verdana|dejavusans|bitstreamverasans", "|dejavu-sans noto-sans"], ["tahoma", "|noto-sans open-sans"],
  ["segoeui", "|open-sans selawik"], ["aptos", "|figtree inter"], ["candara", "|lato open-sans"], ["corbel", "|lato source-sans-3"], ["constantia", "|source-serif-4 gelasio"],
  ["trebuchetms", "|fira-sans ubuntu"], ["comicsansms", "comic-relief|comic-neue"], ["impact", "|anton oswald"], ["garamond|agaramond|adobegaramond", "|eb-garamond cormorant-garamond"],
  ["palatino|palatinolinotype|bookantiqua|urwpalladio|texgyrepagella", "|crimson-pro libre-baskerville"], ["bookmanoldstyle|urwbookman", "|libre-baskerville gelasio"],
  ["centuryschoolbook", "|old-standard-tt gelasio"], ["centurygothic|avantgarde|urwgothic", "|questrial jost"], ["futura", "|jost questrial"], ["gillsans|gillsansmt", "|cabin lato"],
  ["franklingothic|franklingothicbook", "|libre-franklin public-sans"], ["baskerville", "|libre-baskerville baskervville"], ["bodoni|bodonimt", "|bodoni-moda libre-bodoni"],
  ["computermodern|latinmodernroman|cmr|newcomputermodern", "|stix-two-text source-serif-4"], ["computermodernsans|latinmodernsans", "|cmu-sans-serif source-sans-3"],
  ["computermoderntypewriter|latinmodernmono", "|cousine courier-prime"], ["consolas|lucidaconsole|menlo|monaco|dejavusansmono", "|inconsolata source-code-pro"],
  ["minionpro|minion", "|crimson-pro source-serif-4"], ["myriadpro|myriad", "|source-sans-3 pt-sans"], ["sfpro|sfprotext|sfprodisplay|sanfrancisco", "|inter figtree"],
  ["univers", "|inter arimo"], ["frutiger", "|open-sans noto-sans"], ["optima", "|marcellus lato"], ["lucidasans|lucidasansunicode|lucidagrande", "|noto-sans open-sans"],
  ["charter|bitstreamcharter|xcharter", "|source-serif-4 gelasio"], ["linuxlibertine|libertine", "|libertinus-serif crimson-pro"],
] as const).map(([names, fonts]) => [new RegExp(`^(?:${names})$`), fonts]);

const DEFAULTS = { serif: "source-serif-4 pt-serif", "sans-serif": "open-sans inter", monospace: "source-code-pro cousine" };

/** One or two library fonts that resemble a font from a PDF. `exact` means the same letter widths. */
export function similarFonts(family: string, kind: keyof typeof DEFAULTS, from = libraryNow()): { font: FontChoice; exact: boolean }[] {
  const key = squeeze(family), [same, near] = (ALIKE.find(([names]) => names.test(key))?.[1] ?? `|${DEFAULTS[kind]}`).split("|");
  const out: { font: FontChoice; exact: boolean }[] = [];
  const own = from.find(f => squeeze(f.family) === key);
  if (own) out.push({ font: own, exact: true });
  for (const [ids, exact] of [[same, true], [near, false]] as const) for (const id of ids.split(" ")) {
    const font = from.find(f => f.id === id);
    if (font && font !== own) out.push({ font, exact });
  }
  return out.slice(0, 2);
}

/** Which font to show text of a PDF family in, when the PDF's own can't be used. */
export function matchFont(family: string, kind: keyof typeof DEFAULTS, installed: (family: string) => boolean): string {
  const known = ownFonts.find(f => squeeze(f.family) === squeeze(family)) ?? libraryNow().find(f => squeeze(f.family) === squeeze(family));
  if (known) return known.family;
  const local = SYSTEM_FONTS.find(f => squeeze(f.family) === squeeze(family));
  if (local && installed(local.family)) return local.family;
  const near = similarFonts(family, kind)[0];
  const basic = { "arimo": "Arial", "tinos": "Times New Roman", "cousine": "Courier New" }[near?.font.id as "arimo"];
  if (basic && installed(basic)) return basic;
  return near?.font.family ?? { serif: "Times New Roman", "sans-serif": "Arial", monospace: "Courier New" }[kind];
}

/* ── Letters ── */

/** Text a PDF can show letter by letter; joined, combined and right-to-left scripts need shaping. */
export const isSimple = (text: string) =>
  /^[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Common}\s]*$/u.test(text) && !/[\p{M}\p{Cf}]/u.test(text);

/** Letters that may stand in for one another without anyone noticing. */
const SAME: Record<string, string> = { "\u2010": "-", "\u2011": "-", "\u00ad": "-", "\u00a0": " ", "\u2002": " ", "\u2003": " ", "\u2009": " ", "\u202f": " ", "µ": "μ", "μ": "µ", "Ω": "Ω", "∆": "Δ", "\u2215": "/", "ˉ": "¯", "∙": "·" };
export const glyphFor = (font: TrueTypeFont, char: string) => font.glyphs.get(char.codePointAt(0)!) || font.glyphs.get(SAME[char]?.codePointAt(0) ?? -1);

/** The ranges of Google's font subsets, which the library follows. */
const RANGES: Record<string, string> = {
  "latin": "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD",
  "latin-ext": "U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF",
  "vietnamese": "U+0102-0103,U+0110-0111,U+0128-0129,U+0168-0169,U+01A0-01A1,U+01AF-01B0,U+0300-0301,U+0303-0304,U+0308-0309,U+0323,U+0329,U+1EA0-1EF9,U+20AB",
  "greek": "U+0370-03FF", "greek-ext": "U+1F00-1FFF", "cyrillic": "U+0301,U+0400-045F,U+0490-0491,U+04B0-04B1,U+2116",
  "cyrillic-ext": "U+0460-052F,U+1C80-1C8A,U+20B4,U+2DE0-2DFF,U+A640-A69F,U+FE2E-FE2F",
};

/** The files of a library font that can hold a letter, most likely first. */
function subsetsFor(char: string, font: FontChoice) {
  const first = /\p{Script=Greek}/u.test(char) ? ["greek", "greek-ext"] : /\p{Script=Cyrillic}/u.test(char) ? ["cyrillic", "cyrillic-ext"]
    : ["latin", "latin-ext", "vietnamese", ...(char > "\u00ff" ? ["math", "symbols", "greek", "cyrillic"] : [])];
  return first.filter(s => font.subsets.includes(s));
}

/* ── Font files ── */

const LIBERATION: Record<string, () => URL> = {
  "400-normal": () => new URL("pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf", import.meta.url),
  "700-normal": () => new URL("pdfjs-dist/standard_fonts/LiberationSans-Bold.ttf", import.meta.url),
  "400-italic": () => new URL("pdfjs-dist/standard_fonts/LiberationSans-Italic.ttf", import.meta.url),
  "700-italic": () => new URL("pdfjs-dist/standard_fonts/LiberationSans-BoldItalic.ttf", import.meta.url),
};

const files = new Map<string, Promise<TrueTypeFont | null>>();

/** A font file, or null when the library doesn't have it. Other failures are errors for the user. */
function fontFile(url: string): Promise<TrueTypeFont | null> {
  let file = files.get(url);
  if (!file) {
    let timer: ReturnType<typeof setTimeout>;
    const late = new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error("timeout")), 20_000); });
    file = Promise.race([late, (async () => {
      const answer = await cachedFetch(url);
      if (answer.status === 404 || answer.status === 403) return null;
      if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
      return new TrueTypeFont(new Uint8Array(await answer.arrayBuffer()));
    })()]).catch(err => { files.delete(url); throw new Error(reason(err)); }).finally(() => clearTimeout(timer));
    files.set(url, file);
  }
  return file;
}

/** The nearest style a font has. */
export function nearestStyle(font: FontChoice, weight: number, italic: boolean) {
  const options = font.files?.length ? font.files.map(f => ({ weight: f.weight, italic: f.italic }))
    : font.weights.flatMap(w => [{ weight: w, italic: false }, ...(font.italic ? [{ weight: w, italic: true }] : [])]);
  const distance = (o: { weight: number; italic: boolean }) => Math.abs(o.weight - weight) + (o.italic === italic ? 0 : 1000)
    // Between two weights, light text goes to the lighter one and bold text to the bolder one
    + ((o.weight > weight) === (weight >= 500) ? 0 : 50);
  const best = options.reduce((a, b) => distance(b) < distance(a) ? b : a);
  return { ...best, exact: best.italic === italic && (best.weight >= 600) === (weight >= 600) };
}

export interface Letter { font: TrueTypeFont; glyph: number; key: string; }

const fileUrl = (font: FontChoice, subset: string, weight: number, italic: boolean, type: "ttf" | "woff2") =>
  `https://cdn.jsdelivr.net/fontsource/fonts/${font.id}@latest/${subset}-${weight}-${italic ? "italic" : "normal"}.${type}`;

/** Where each of these characters comes from in a font; those it doesn't have are left out. */
export async function findLetters(font: FontChoice, weight: number, italic: boolean, chars: Iterable<string>): Promise<Map<string, Letter>> {
  const found = new Map<string, Letter>();
  const name = `${font.family.replace(/[^\w]/g, "") || "Font"}-${styleName({ weight, italic }).replace(/ (\w)/g, (_, c) => c.toUpperCase())}`;
  for (const char of chars) {
    const sources: [string, () => Promise<TrueTypeFont | null>][] = [];
    if (font.files) {
      for (const f of font.files) if (f.weight === weight && f.italic === italic) sources.push([font.id, f.load]);
    } else if (!font.system) {
      const own = font.id === "arimo" ? LIBERATION[`${weight}-${italic ? "italic" : "normal"}`]?.() : undefined;
      if (own) sources.push([own.href, () => fontFile(own.href)]); // part of the app, so it works offline
      for (const subset of subsetsFor(char, font)) {
        const url = fileUrl(font, subset, weight, italic, "ttf");
        sources.push([url, () => fontFile(url)]);
      }
    }
    for (const [key, load] of sources) {
      const file = await load();
      const glyph = file && glyphFor(file, char);
      if (glyph) { found.set(char, { font: file, glyph, key: `${name}|${key}` }); break; }
    }
  }
  return found;
}

/** The letters for text in a family of any kind, or null when some can't be had exactly. */
export async function lettersFor(family: string, weight: number, italic: boolean, chars: Set<string>): Promise<Map<string, Letter> | null> {
  let font = findFont(family);
  if (font?.system) font = similarFonts(family, "sans-serif").find(f => f.exact)?.font;
  if (!font) return null;
  const style = nearestStyle(font, weight, italic);
  if (style.weight !== weight || style.italic !== italic) return null; // the browser imitates it
  const letters = await findLetters(font, weight, italic, chars);
  return letters.size === chars.size ? letters : null;
}

/* ── Showing fonts on screen ── */

const shown = new Map<string, Promise<void>>();
/** Families the browser has been given, so their files are known too. */
export const isShown = (family: string) => shownFamilies.has(family);
const shownFamilies = new Set<string>();

/** Make one style of a font available to the page, with the letters of `text`. */
export async function showFont(font: FontChoice, weight = 400, italic = false, text = ""): Promise<void> {
  if (font.system || font.files) return;
  const wanted = new Set(["latin"].filter(s => font.subsets.includes(s)));
  for (const char of new Set(text)) if (char > "\u00ff") for (const s of subsetsFor(char, font)) if (RANGES[s]) wanted.add(s);
  if (!wanted.size && font.subsets[0]) wanted.add(font.subsets[0]);
  await Promise.all([...wanted].map(subset => {
    const url = fileUrl(font, subset, weight, italic, "woff2");
    let ready = shown.get(url);
    if (!ready) {
      ready = (async () => {
        let data: ArrayBuffer;
        try {
          const answer = await cachedFetch(url);
          if (answer.status === 404 && subset !== "latin") return;
          if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
          data = await answer.arrayBuffer();
        } catch (err) { throw new Error(reason(err)); }
        const face = new FontFace(font.family, data, { weight: String(weight), style: italic ? "italic" : "normal", unicodeRange: RANGES[subset] ?? "U+0-10FFFF" });
        await face.load();
        document.fonts.add(face);
        shownFamilies.add(font.family);
      })();
      ready.catch(() => shown.delete(url));
      shown.set(url, ready);
    }
    return ready;
  }));
}

/* ── Fonts the user brings ── */

/** Unpack a font file to plain TrueType or OpenType. */
async function unpack(bytes: Uint8Array): Promise<Uint8Array> {
  const mark = String.fromCharCode(...bytes.subarray(0, 4));
  if (mark === "wOF2") {
    const { decompress } = await import("woff2-encoder");
    return new Uint8Array(await decompress(bytes));
  }
  if (mark === "wOFF") {
    const { unwrapWoff } = await import("./pdf-font-files.ts");
    return unwrapWoff(bytes);
  }
  return bytes;
}

/** Add a TTF, OTF, WOFF or WOFF2 file. It is only kept in this tab. Throws an error meant for the user. */
export async function addOwnFont(data: Uint8Array, fileName: string): Promise<FontChoice> {
  let bytes: Uint8Array, info: TrueTypeFont;
  try {
    bytes = await unpack(data);
    info = new TrueTypeFont(bytes, true);
    if (!info.axes.length) info = new TrueTypeFont(bytes);
    if (!info.glyphs.size) throw new Error("no letters");
  } catch (err) {
    console.warn("[PDF Editor] Could not read font:", err);
    throw new Error(`"${fileName}" couldn't be read. Choose a TTF, OTF, WOFF or WOFF2 font file.`);
  }
  if (info.locked) throw new Error(`The maker of "${fileName}" doesn't allow it to be put into documents.`);
  const named = info.names(), read = readFontName(named.family || fileName.replace(/\.\w+$/, ""));
  const { italic } = info, range = info.axes.find(a => a.tag === "wght");
  const files: FontFile[] = [];
  if (info.axes.length) {
    const weights = range ? Object.keys(WEIGHTS).map(Number).filter(w => w >= range.min && w <= range.max) : [];
    for (const weight of weights.length ? weights : [info.weight || 400]) {
      let font: Promise<TrueTypeFont> | undefined;
      files.push({ weight, italic, load: () => font ??= import("./pdf-font-files.ts").then(m => m.fixedStyle(bytes, info, weight)) });
    }
  } else {
    const font = Promise.resolve(info);
    files.push({ weight: info.weight || read.style.weight, italic, load: () => font });
  }
  const family = named.family || read.family;
  const id = `own:${family}`;
  let choice = ownFonts.find(f => f.id === id);
  if (!choice) {
    // A font with the name of a library font or of an installed one must not be mixed up with it
    const taken = libraryNow().concat(SYSTEM_FONTS).some(f => squeeze(f.family) === squeeze(family));
    choice = { id, family: taken ? `${family} (your file)` : family, category: info.fixed ? "monospace" : "sans-serif", weights: [], italic: false, subsets: [], files: [] };
    ownFonts.push(choice);
  }
  const shownAs = choice.family, style = italic ? "italic" : "normal";
  const show = async (file: Uint8Array, weight: string) => {
    const face = new FontFace(shownAs, file.slice().buffer as ArrayBuffer, { weight, style });
    await face.load();
    document.fonts.add(face);
  };
  try {
    // The browser would change letters with their size in a font made for that, so it gets each weight as it is embedded
    if (info.axes.some(a => a.tag === "opsz")) for (const f of files) await show((await f.load()).file(), String(f.weight));
    else await show(bytes, range ? `${range.min} ${range.max}` : String(files[0].weight));
  } catch {
    if (!choice.files!.length) ownFonts.splice(ownFonts.indexOf(choice), 1);
    throw new Error(`"${fileName}" is damaged, so the browser can't use it.`);
  }
  choice.files = [...choice.files!.filter(f => !files.some(n => n.weight === f.weight && n.italic === f.italic)), ...files];
  choice.weights = [...new Set(choice.files!.map(f => f.weight))].sort((a, b) => a - b);
  choice.italic = choice.files!.some(f => f.italic);
  return choice;
}
