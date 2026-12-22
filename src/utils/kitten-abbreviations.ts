/**
 * Common abbreviations written out before eSpeak sees them. eSpeak spells most
 * of them ("Dr." → "D R"), and their dots would add pauses.
 *
 * Only unambiguous ones, matched with their dot and in any letter case.
 */
const TABLE: Record<string, Record<string, string>> = {
  da: { "dr.": "doktor", "prof.": "professor", "hr.": "herr", "bl.a.": "blandt andet", "f.eks.": "for eksempel", "ca.": "cirka", "osv.": "og så videre", "dvs.": "det vil sige", "nr.": "nummer" },
  de: { "dr.": "Doktor", "prof.": "Professor", "hr.": "Herr", "fr.": "Frau", "z.b.": "zum Beispiel", "d.h.": "das heißt", "u.a.": "unter anderem", "nr.": "Nummer", "ca.": "circa", "bzw.": "beziehungsweise", "usw.": "und so weiter", "st.": "Sankt" },
  es: { "dr.": "doctor", "dra.": "doctora", "sr.": "señor", "sra.": "señora", "srta.": "señorita", "prof.": "profesor", "ud.": "usted", "uds.": "ustedes", "p.ej.": "por ejemplo", "etc.": "etcétera", "ee.uu.": "Estados Unidos", "núm.": "número", "pág.": "página" },
  fi: { "prof.": "professori", "esim.": "esimerkiksi", "jne.": "ja niin edelleen", "ym.": "ynnä muuta", "nro.": "numero" },
  fr: { "dr.": "docteur", "prof.": "professeur", "p.ex.": "par exemple", "etc.": "et cetera" },
  hi: { "डॉ.": "डॉक्टर", "प्रो.": "प्रोफ़ेसर", "रु.": "रुपये" },
  it: { "dott.": "dottor", "dott.ssa": "dottoressa", "dr.": "dottor", "sig.": "signor", "sig.ra": "signora", "sig.na": "signorina", "prof.": "professor", "prof.ssa": "professoressa", "ecc.": "eccetera", "p.es.": "per esempio", "pag.": "pagina" },
  nl: { "dr.": "dokter", "prof.": "professor", "mevr.": "mevrouw", "dhr.": "de heer", "bijv.": "bijvoorbeeld", "o.a.": "onder andere", "enz.": "enzovoort", "d.w.z.": "dat wil zeggen", "nr.": "nummer", "ca.": "circa" },
  pt: { "dr.": "doutor", "dra.": "doutora", "sr.": "senhor", "sra.": "senhora", "prof.": "professor", "profa.": "professora", "p.ex.": "por exemplo", "etc.": "et cetera", "pág.": "página" },
  ru: { "проф.": "профессор", "т.е.": "то есть", "т.к.": "так как", "и т.д.": "и так далее", "и т.п.": "и тому подобное", "ул.": "улица", "руб.": "рублей", "напр.": "например", "д-р": "доктор" },
  sv: { "dr.": "doktor", "prof.": "professor", "bl.a.": "bland annat", "t.ex.": "till exempel", "osv.": "och så vidare", "dvs.": "det vill säga", "d.v.s.": "det vill säga", "ca.": "cirka", "nr.": "nummer" },
  sw: { "dkt.": "Daktari", "bi.": "Bibi", "bw.": "Bwana", "n.k.": "na kadhalika" },
  tr: { "dr.": "Doktor", "prof.": "Profesör", "sn.": "Sayın", "vb.": "ve benzeri", "vs.": "vesaire", "örn.": "örneğin" },
};

/** Abbreviations that can end a sentence, where the dot does double duty. */
const CLOSING = /^(usw|etc|ecc|osv|jne|ym|enz|vb|vs|n\.k|и т\.[дп])\.$/;

const compiled = new Map<string, RegExp>();

export function expandAbbreviations(text: string, lang: string): string {
  const table = TABLE[lang];
  if (!table) return text;
  let re = compiled.get(lang);
  if (!re) {
    const keys = Object.keys(table).sort((a, b) => b.length - a.length)
      // "z.B." is often written "z. B."
      .map((k) => k.replace(/\./g, "\\.\\s?").replace(/\\\.\\s\?$/, "\\.").replace(/ /g, "\\s"));
    re = new RegExp(`(?<![\\p{L}\\p{M}\\p{N}.])(?:${keys.join("|")})(?![\\p{L}\\p{M}])`, "giu");
    compiled.set(lang, re);
  }
  return text.replace(re, (found, at: number) => {
    const key = found.toLowerCase().replace(/\.\s/g, ".");
    const word = table[key] ?? table[found.toLowerCase()];
    if (!word) return found;
    const rest = text.slice(at + found.length);
    return !rest.trim() || (CLOSING.test(key) && /^\s+\p{Lu}/u.test(rest)) ? `${word}.` : word;
  });
}
