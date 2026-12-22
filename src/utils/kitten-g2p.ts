/**
 * Text → phoneme chunks for Kitten TTS 2. English gets its phonemes from
 * english-phonemes.ts; the other languages (Japanese is not supported) from eSpeak.
 *
 * The model only sounds right with the phoneme strings it was trained on, so
 * this follows the reference code step by step: kittenml 0.9.9
 * (phonemize_v2.py), misaki 0.9.4 (EspeakG2P) and phonemizer 3.4, all
 * Apache-2.0 / GPL-3.0. eSpeak NG must be 1.52 for the same reason.
 */

import type { EnglishG2P } from "./english-phonemes.ts";

/** Phonemes of one clause in IPA, with U+0361 joining the parts of one sound. */
export type EspeakFn = (clause: string) => string;

/** Longest phoneme string the model is given at once. */
const MAX_PHONEMES = 350;

const SENTENCE_END = /(?<=[.!?…।])\s+|(?<=[。！？])/;

// Punctuation is cut out, and put back between the phonemes. A dot or comma
// inside a number stays in.
const MARKS = /(?:\s*(?:[;:!?¡¿—…"«»“”(){}[\]]|(?<![0-9])[,.]|[,.](?![0-9]))+\s*)+/g;
const INLINE_MARK = /^[\s"«»“”‘’„‹›()[\]{}]+$/;

// Diphthongs and affricates are single symbols for this model.
const TIED: [string, string][] = [
  ["a^ɪ", "I"], ["a^ʊ", "W"], ["d^z", "ʣ"], ["d^ʒ", "ʤ"], ["e^ɪ", "A"], ["o^ʊ", "O"],
  ["s^s", "S"], ["t^s", "ʦ"], ["t^ʃ", "ʧ"], ["ɔ^ɪ", "Y"], ["ə^ʊ", "Q"],
];

// eSpeak symbols the model has no row for, folded onto the nearest one it has.
const FOLD: Record<string, string> = {
  "\u032a": "", "\u0329": "", "\u030d": "", "\u032f": "", "ɭ": "l", "ɫ": "l", "ɵ": "ø", "ε": "ɛ",
  "{": "", "}": "", "[": "", "]": "", "¿": "", "¡": "", "\u202f": " ", "\u2009": " ", "\t": " ",
  "«": "", "»": "", "‘": "", "’": "", "'": "", "~": "", "·": "", "#": "", "g": "ɡ",
};

function espeakClause(espeak: EspeakFn, clause: string): string {
  return espeak(clause)
    .trim().replace(/\n/g, " ").replace(/ {2}/g, " ").replace(/_+ /g, " ")
    .replace(/\(.+?\)/g, "")            // "(en)…(fr)" around foreign words
    .split(" ").map((w) => w.trim()).join(" ")
    .replace(/\u0361/g, "^");
}

const words = (s: string) => s.split(" ").filter(Boolean);

/** Phonemes of `text` with its punctuation kept in place. */
function withPunctuation(espeak: EspeakFn, text: string): string {
  const parts: { text: string; mark: boolean }[] = [];
  let at = 0;
  for (const m of text.matchAll(MARKS)) {
    if (m.index > at) parts.push({ text: text.slice(at, m.index), mark: false });
    parts.push({ text: m[0], mark: true });
    at = m.index + m[0].length;
  }
  if (at < text.length) parts.push({ text: text.slice(at), mark: false });
  const said = parts.map((p) => (p.mark ? p.text : espeakClause(espeak, p.text)));

  // Quotes and brackets don't end a clause: say the words on both sides
  // together, then put the marks back by counting words.
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].mark) continue;
    const group = [i];
    while (parts[i + 1]?.mark && INLINE_MARK.test(parts[i + 1].text) && parts[i + 2]) group.push((i += 2));
    if (group.length < 2) continue;
    const whole = words(espeakClause(espeak, group.map((g) => parts[g].text).join(" ")));
    const counts = group.map((g) => words(said[g]).length);
    if (counts.includes(0) || counts.reduce((a, b) => a + b) !== whole.length) continue;
    group.forEach((g, n) => { said[g] = whole.splice(0, counts[n]).join(" "); });
  }

  let out = "";
  said.forEach((s, i) => { out = parts[i].mark ? out.replace(/ $/, "") + s : out + s; });
  return out.trim();
}

function phonemize(espeak: EspeakFn, text: string, lang: string, vocab: Record<string, number>): string {
  if (lang === "hi") text = text.replace(/[।॥]/g, ".");
  // Round brackets survive as commas later; «» would be dropped.
  text = text.replace(/«/g, "“").replace(/»/g, "”").replace(/\(/g, "«").replace(/\)/g, "»");
  let ps = withPunctuation(espeak, text);
  for (const [from, to] of TIED) ps = ps.replaceAll(from, to);
  ps = ps.replace(/[\^-]/g, "").replace(/«/g, "(").replace(/»/g, ")").trim();
  ps = Array.from(ps, (c) => FOLD[c] ?? c).join("");
  if (lang === "hi") {
    // eSpeak writes the flap ड़ as "r.", which would read as a full stop.
    ps = ps.replaceAll("r.h", "ɽʰ").replace(/r\.(?=[^\s.,?!;:…])/g, "ɽ");
    if (/[\u095c\u095d]|[डढ]\u093c/.test(text)) ps = ps.replaceAll("r.", "ɽ");
  }
  return Array.from(ps).filter((c) => c in vocab).join("");
}

/** Phoneme strings short enough for the model, for every language but English. */
export const textToPhonemes = (espeak: EspeakFn, text: string, lang: string, vocab: Record<string, number>): string[] =>
  splitForModel((s) => phonemize(espeak, s, lang, vocab), text);

/** The same for English. */
export const englishToPhonemes = (english: EnglishG2P, text: string, vocab: Record<string, number>): string[] =>
  splitForModel((s) => Array.from(english.phonemize(s).trim(), (c) => FOLD[c] ?? c).filter((c) => c in vocab).join(""), english.normalize(text));

function splitForModel(toPhonemes: (text: string) => string, text: string): string[] {
  const whole = toPhonemes(text);
  if (whole.length <= MAX_PHONEMES) return whole ? [whole] : [];

  const chunks: string[] = [];
  let cur = "";
  const add = (ps: string) => {
    if (cur && cur.length + 1 + ps.length > MAX_PHONEMES) { chunks.push(cur); cur = ps; }
    else cur = `${cur} ${ps}`.trim();
  };
  for (const sentence of text.split(SENTENCE_END)) {
    if (!sentence.trim()) continue;
    let ps = toPhonemes(sentence);
    while (ps.length > MAX_PHONEMES) {
      const space = ps.lastIndexOf(" ", MAX_PHONEMES - 1);
      const cut = space > 0 ? space : MAX_PHONEMES;
      add(ps.slice(0, cut));
      ps = ps.slice(cut).trim();
    }
    if (ps) add(ps);
  }
  if (cur) chunks.push(cur);
  return chunks;
}
