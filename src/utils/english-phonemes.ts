/**
 * English text → phonemes for Kitten TTS 2, step by step as in its reference
 * code: spoken form, misaki's dictionaries and rules, CMUdict for names, and a
 * tiny neural network for the words neither knows.
 *
 * misaki comes from misaki-js (Apache-2.0), a JavaScript port. Runs in a
 * worker. Files are pinned by version and the code by hash.
 */
import { normalizeEnglish, type NumberWords } from "./english-normalize.ts";
import { npmPackage, type Fetcher } from "./npm-files.ts";

const PACKAGE = "misaki-js@0.2.0";
const CODE: Record<string, string> = {
  "num2words-en": "be3ed14cddfd42cf0d144771cbadb501c0fd20ca0b4ebab00a6fcfc86a0451fe",
  lexicon: "be6a0986070d17cd47bb93e8793b304741487d3e62e7d1e84856fa26abca74b5", // imports num2words-en
  g2p: "f6014ab7d567b82958febbff19fdf9e4a10da69869dd23ad291b62e71c4ff4f2", // imports lexicon
  bart: "c1e94f9a839b5e1dd885218de4a63142baec45b250534a45dc6a67ad68dfe8cb",
  tagger: "53f93887d45898ace7350bdcf6732667b7919d4c0d7dd75bc8e4b798ad2c2031",
  tokenizer: "362b606c92cf2d6915bc02d8df10fe46cad7c7cb4195c4304f700de20c55f1e0",
};

const DIGITS = "zero one two three four five six seven eight nine".split(" ");
const LETTERS: Record<string, string> = {
  ø: "o", Ø: "O", ß: "ss", æ: "ae", Æ: "AE", œ: "oe", Œ: "OE", ł: "l", Ł: "L", đ: "d", Đ: "D", "’": "'",
};

export interface EnglishG2P { normalize(text: string): string; phonemize(text: string): string }

/** `cmuUrl` is the CMUdict file of the model's own repository. */
export async function loadEnglish(fetcher: Fetcher, cmuUrl: string): Promise<EnglishG2P> {
  const file = npmPackage(PACKAGE, fetcher);
  const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
  const json = async (name: string) => JSON.parse(text(await file(`data/${name}.json`)));
  const [code, gold, silver, bartManifest, bartWeights, tagger, rules, cmu] = await Promise.all([
    Promise.all(Object.entries(CODE).map(async ([name, hash]) => [name, text(await file(`src/${name}.js`, hash))])),
    json("us_gold"), json("us_silver"), json("bart-us"), file("data/bart-us.bin"), json("tagger"), json("spacy-tokenizer"),
    fetcher(cmuUrl).then((bytes): Record<string, string> => JSON.parse(text(bytes))),
  ]);

  // The modules import each other by relative path: point those at the checked copies.
  const urls: Record<string, string> = {};
  const modules: Record<string, any> = {};
  try {
    for (const [name, source] of code) {
      const linked = source.replace(/from '\.\/([\w-]+)\.js'/g, (_, dep) => `from '${urls[dep]}'`);
      urls[name] = URL.createObjectURL(new Blob([linked], { type: "text/javascript" }));
      modules[name] = await import(/* @vite-ignore */ urls[name]);
    }
  } finally {
    Object.values(urls).forEach((url) => URL.revokeObjectURL(url));
  }

  const guess = modules.bart.createBart(bartManifest, new Float32Array(bartWeights.slice().buffer));
  const known = new Set<string>([...bartManifest.config.grapheme_chars].slice(4));

  const lookUp = (word: string): string | undefined => {
    const w = word.toLowerCase();
    if (Object.hasOwn(cmu, w)) return cmu[w];
    const stem = w.endsWith("'s") && Object.hasOwn(cmu, w.slice(0, -2)) ? cmu[w.slice(0, -2)] : "";
    return stem ? stem + (/[ptkfθ]$/.test(stem) ? "s" : /[szʃʒʧʤ]$/.test(stem) ? "ᵻz" : "z") : undefined;
  };
  const sayWord = (word: string): string => lookUp(word)
    ?? (word.includes("-") ? word.split("-").filter(Boolean).map(sayWord).join(" ") : guess(word));

  /** Words misaki's dictionaries lack. */
  const fallback = (token: string): string | null => {
    const plain = token.replace(/[øØßæÆœŒłŁđĐ’]/g, (c) => LETTERS[c]).normalize("NFKD").replace(/\p{M}/gu, "");
    const out: string[] = [];
    let run = "";
    const flush = () => {
      const word = run.replace(/^['.-]+|['.-]+$/g, "");
      if (word) out.push(sayWord(word));
      run = "";
    };
    for (const c of plain) {
      if (/\d/.test(c)) { flush(); out.push(sayWord(DIGITS[+c])); }
      else if (known.has(c)) run += c;
      else flush();
    }
    flush();
    return out.filter(Boolean).join(" ") || null;
  };

  const tokenize = modules.tokenizer.createTokenizer(rules);
  const tag = modules.tagger.createTagger(tagger);
  const g2p = modules.g2p.createG2P({ lexicon: new modules.lexicon.Lexicon({ gold, silver, british: false }), fallback });
  return {
    normalize: (s) => normalizeEnglish(s, modules["num2words-en"] as NumberWords),
    phonemize: (s) => {
      const tokens: { text: string }[] = tokenize(s);
      const tags = tag(tokens.map((t) => t.text));
      return g2p(tokens.map((t, i) => ({ ...t, tag: tags[i] }))).phonemes;
    },
  };
}
