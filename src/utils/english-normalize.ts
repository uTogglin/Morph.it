/**
 * English text → the way it is spoken: dates, times, money, units, numbers and
 * abbreviations. A port of tts_norm.py from kittenml 0.9.9 (Apache-2.0), with
 * its rules and their order kept, since the model was trained on its output.
 */

export interface NumberWords {
  cardinal(n: number | bigint): string;
  ordinal(n: number | bigint): string;
  year(n: number): string;
}

const MONTHS = "January February March April May June July August September October November December".split(" ");
const UNITS: Record<string, string> = {
  km: "kilometres", mi: "miles", cm: "centimetres", mm: "millimetres", kg: "kilograms", lb: "pounds", lbs: "pounds",
  oz: "ounces", ml: "millilitres", l: "litres", ft: "feet", in: "inches", hr: "hours", hrs: "hours", min: "minutes",
  mins: "minutes", sec: "seconds", secs: "seconds", ms: "milliseconds", gb: "gigabytes", mb: "megabytes",
  kb: "kilobytes", tb: "terabytes", hz: "hertz", khz: "kilohertz", mhz: "megahertz", ghz: "gigahertz",
  kw: "kilowatts", mph: "miles per hour", kph: "kilometres per hour",
};
const MAGNITUDES: Record<string, string> = { k: "thousand", m: "million", b: "billion", t: "trillion" };
const FRACTIONS: Record<string, string> = {
  "1/2": "a half", "1/3": "a third", "2/3": "two thirds", "1/4": "a quarter", "3/4": "three quarters", "1/8": "an eighth",
};
const ABBREVIATIONS: Record<string, string> = {
  mr: "Mister", mrs: "Missus", ms: "Miss", dr: "Doctor", prof: "Professor", rev: "Reverend", hon: "Honourable",
  ext: "extension", approx: "approximately", vs: "versus", est: "estimated", dept: "department", univ: "university",
  fig: "figure", eq: "equation", ref: "reference", vol: "volume", incl: "including", excl: "excluding", min: "minimum",
  max: "maximum", avg: "average", mt: "mount", ft: "fort", appt: "appointment", pp: "pages", jr: "Junior",
  sr: "Senior", inc: "Incorporated", ltd: "Limited", corp: "Corporation", mins: "minutes", hrs: "hours", wks: "weeks",
  yrs: "years",
};
const DAYS_AND_MONTHS: Record<string, string> = {
  Mon: "Monday", Tue: "Tuesday", Tues: "Tuesday", Wed: "Wednesday", Weds: "Wednesday", Thu: "Thursday",
  Thur: "Thursday", Thurs: "Thursday", Fri: "Friday", Sat: "Saturday", Sun: "Sunday", Jan: "January",
  Feb: "February", Mar: "March", Apr: "April", Jun: "June", Jul: "July", Aug: "August", Sep: "September",
  Sept: "September", Oct: "October", Nov: "November", Dec: "December",
};
const SYMBOLS: Record<string, string> = {
  "%": " percent ", "&": " and ", "@": " at ", "+": " plus ", "=": " equals ", "×": " times ", "÷": " divided by ",
  "<": " less than ", ">": " greater than ", "~": " about ", "°": " degrees ", "€": " euros ", "£": " pounds ",
  "¥": " yen ", "©": " copyright ", "™": " trademark ", "§": " section ",
};
const ROMAN = ["", "i", "ii", "iii", "iv", "v", "vi", "vii", "viii", "ix", "x", "xi", "xii"];

export function normalizeEnglish(text: string, { cardinal, ordinal, year }: NumberWords): string {
  const int = (digits: string) => cardinal(BigInt(digits || 0));
  const digitByDigit = (digits: string) => [...digits].map(int).join(" ");
  const nth = (digits: string | number) => ordinal(BigInt(digits));
  const yearWords = (y: number) => (y >= 1100 && y <= 2099 ? year(y) : cardinal(y));
  const decimal = (s: string) => {
    s = s.replace(/,/g, "");
    if (!/\d/.test(s)) return s;
    const dot = s.indexOf(".");
    return dot < 0 ? int(s) : `${int(s.slice(0, dot))} point ${digitByDigit(s.slice(dot + 1).replace(/\D/g, ""))}`;
  };
  /** "3:45pm." can swallow the full stop of the sentence: put it back. */
  const keepFinalDot = (match: string, rest: string, out: string) =>
    match.endsWith(".") && (!rest.trim() || /^\s+\p{Lu}/u.test(rest)) ? `${out}.` : out;

  let s = text.normalize("NFKC")
    .replace(/[’‘]/g, "'").replace(/[“”]/g, '"')
    .replace(/—/g, " - ").replace(/–/g, "-").replace(/…/g, "...")
    .replace(/https?:\/\/\S+|www\.\S+/g, " link ")
    .replace(/\b[\w.+-]+@[\w-]+\.[\w.]+\b/g, " email address ")
    .replace(/\be\.\s?g\./gi, "for example,")
    .replace(/\bi\.\s?e\./gi, "that is,")
    .replace(/\betc\./gi, "etcetera")
    .replace(/\bvs\.?\b/gi, "versus");

  // Dates
  const date = (match: string, y: number, m: number, d: number) =>
    m >= 1 && m <= 12 && d >= 1 && d <= 31 ? `${MONTHS[m - 1]} ${nth(d)}, ${yearWords(y)}` : match;
  s = s.replace(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/g, (all, y, m, d) => date(all, +y, +m, +d))
    .replace(/\b(\d{1,2})\/(\d{1,2})\/(\d{2,4})\b/g, (all, m, d, y) => date(all, +y < 100 ? +y + (+y < 50 ? 2000 : 1900) : +y, +m, +d))
    .replace(new RegExp(`\\b(${MONTHS.join("|")})\\s+(\\d{1,2}),?\\s+(\\d{4})\\b`, "gi"), (_, m, d, y) => `${m} ${nth(d)}, ${yearWords(+y)}`);

  // Times
  s = s.replace(/\b(\d{1,2}):(\d{2})(?:\s*([ap]\.?m\.?))?/gi, (all, hh, mm, ampm: string | undefined, at: number, whole: string) => {
    let h = +hh;
    if (h > 23 || +mm > 59) return all;
    let suffix = ampm ? (/^a/i.test(ampm) ? " AM" : " PM") : "";
    if (!ampm && h === 0) { h = 12; suffix = " AM"; }
    const hour = cardinal(h <= 12 || !suffix ? h : h - 12);
    const spoken = +mm === 0 ? (suffix ? hour : `${hour} o'clock`) : `${hour} ${+mm < 10 ? "oh " : ""}${int(mm)}`;
    return keepFinalDot(all, whole.slice(at + all.length), spoken + suffix);
  }).replace(/\b(\d{1,2})\s*([ap])\.?m\.?(?![a-z])/gi, (all, h, ap: string, at: number, whole: string) =>
    +h >= 1 && +h <= 12 ? keepFinalDot(all, whole.slice(at + all.length), `${int(h)} ${/a/i.test(ap) ? "AM" : "PM"}`) : all);

  // Phone numbers
  s = s.replace(/\b(?:\+?1[-.\s]?)?(?:\(\d{3}\)|\d{3})[-.\s]\d{3}[-.\s]?\d{0,4}\b/g, (all) => {
    const digits = all.replace(/\D/g, "");
    if (digits.length < 7 || digits.length > 11) return all;
    const i = digits.length === 11 && digits[0] === "1" ? 1 : 0;
    return [digits.slice(0, i), digits.slice(i, i + 3), digits.slice(i + 3, i + 6), digits.slice(i + 6)]
      .filter(Boolean).map(digitByDigit).join(", ");
  });

  // Money, versions, fractions, magnitudes
  const plural = (n: string, unit: string) => `${int(n)} ${unit}${BigInt(n) === 1n ? "" : "s"}`;
  s = s.replace(/\$\s?(\d[\d,]*(?:\.\d+)?)(?:\s?([KkMmBbTt])\b)?/g, (_, amount: string, suffix?: string) => {
    const [whole, cents] = amount.replace(/,/g, "").split(".");
    if (suffix) return `${int(whole)}${cents && +cents ? ` point ${digitByDigit(cents)}` : ""} ${MAGNITUDES[suffix.toLowerCase()]} dollars`;
    const c = cents ? `${cents}00`.slice(0, 2) : "0";
    return +c ? `${plural(whole, "dollar")} and ${plural(c, "cent")}` : plural(whole, "dollar");
  })
    .replace(/\b(\d+)\.(\d+)\.(\d+)\b/g, (_, a, b, c) => [a, b, c].map(int).join(" point "))
    .replace(/\b(\d{1,3})\/(\d{1,3})\b/g, (all, a, b) =>
      FRACTIONS[`${+a}/${+b}`] ?? (+b === 0 ? all : `${int(a)} ${nth(b)}${+a === 1 ? "" : "s"}`))
    .replace(/\b(\d[\d,]*(?:\.\d+)?)\s*([KMBT])\b/g, (_, n, m: string) => `${decimal(n)} ${MAGNITUDES[m.toLowerCase()]}`);

  // Units
  const units = Object.keys(UNITS).sort((a, b) => b.length - a.length).join("|");
  s = s.replace(new RegExp(`\\b(\\d[\\d,]*(?:\\.\\d+)?)\\s?(${units})\\b`, "gi"), (_, n: string, unit: string) => {
    const word = UNITS[unit.toLowerCase()];
    return `${decimal(n)} ${/^1(\.0)?$/.test(n.replace(/,/g, "")) ? word.replace(/s+$/, "") : word}`;
  }).replace(/([-−]?[\d.]+)\s?°\s?([CF])\b/g, (_, n: string, scale) =>
    `${/^[-−]/.test(n) ? "minus " : ""}${decimal(n.replace(/^[-−]/, ""))} degrees ${scale === "C" ? "Celsius" : "Fahrenheit"}`);

  // Abbreviations. "St. Paul" is Saint, "Paul St." is Street.
  s = s.replace(/\bSt\.\s+(?=[A-Z])/g, "Saint ").replace(/\bSt\.(?=\s*$)/g, "Street.")
    .replace(/\bSt\.(?=\s*["')])/g, "Street.").replace(/\bSt\.(?!\s+[A-Z])/g, "Street")
    .replace(/\bAve\./g, "Avenue").replace(/\bRd\./g, "Road").replace(/\bBlvd\./g, "Boulevard")
    .replace(/\bNo\.\s*(?=\d)/g, "number ").replace(/\bNos\.\s*(?=\d)/g, "numbers ")
    .replace(new RegExp(`\\b(${Object.keys(DAYS_AND_MONTHS).join("|")})\\.`, "g"), (_, w) => DAYS_AND_MONTHS[w])
    .replace(new RegExp(`\\b(${Object.keys(ABBREVIATIONS).join("|")})\\.`, "gi"), (_, w: string) => ABBREVIATIONS[w.toLowerCase()]);

  // Numerals and what is left of the numbers
  s = s.replace(/\b(chapter|section|part|volume|book|act|phase|appendix|world war|type|class|figure|table|step|stage)\s+([IVX]{1,4})\b/gi,
    (all, word, numeral: string) => { const n = ROMAN.indexOf(numeral.toLowerCase()); return n > 0 ? `${word} ${cardinal(n)}` : all; })
    .replace(/\b(\d+)(?:st|nd|rd|th)\b/gi, (_, n) => nth(n))
    .replace(/\b(\d+)\s?[-–—]\s?(\d+)\b/g, (_, a, b) => `${int(a)} to ${int(b)}`);
  for (const [symbol, words] of Object.entries(SYMBOLS)) s = s.replaceAll(symbol, words);
  s = s.replace(/(?<![\w.])[-−](\d)/g, "minus $1")
    .replace(/\b\d[\d,]*(?:\.\d+)?\b/g, (n) => (/^\d{4}$/.test(n) && +n >= 1100 && +n <= 2099 ? yearWords(+n) : decimal(n)));

  return s.replace(/:/g, ",").replace(/[_*`^|\\/[\]{}<>]/g, " ")
    .replace(/\s+([.,!?;])/g, "$1")
    .replace(/([.,!?;])(?=[^\s"',.!?;])/g, "$1 ")
    .replace(/\s{2,}/g, " ").trim();
}
