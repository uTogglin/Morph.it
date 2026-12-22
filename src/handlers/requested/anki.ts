import CommonFormats from "src/CommonFormats.ts";
import type { FileData } from "../../FormatHandler.ts";
import { fields } from "./protobuf.ts";
import { decodeText, defineHandler, encodeText, format, parseCSV, result, toCSV, unzip, zip } from "./util.ts";

/** Anki decks (upstream requests #265 and #88). */

interface Note { deck: string; type: string; names: string[]; values: string[]; tags: string }

let sqlite: Promise<any> | undefined;
export const database = () => sqlite ??= import("@sqlite.org/sqlite-wasm").then(m => m.default());

async function zstd(bytes: Uint8Array): Promise<Uint8Array> {
  const { Decompress } = await import("fzstd");
  const parts: Uint8Array[] = [];
  let size = 0;
  new Decompress(chunk => {
    if ((size += chunk.length) > 1024 ** 3) throw new Error("The deck is too large for the browser.");
    parts.push(chunk);
  }).push(bytes, true);
  const out = new Uint8Array(size);
  parts.reduce((at, p) => (out.set(p, at), at + p.length), 0);
  return out;
}
const isZstd = (b: Uint8Array) => b[0] === 0x28 && b[1] === 0xb5 && b[2] === 0x2f && b[3] === 0xfd;

async function readDeck(bytes: Uint8Array) {
  const archive = await unzip(bytes, "Anki deck");
  // New versions also store an old-format file that only says "please update"
  const name = ["collection.anki21b", "collection.anki21", "collection.anki2"].find(archive.has);
  if (!name) throw new Error("This is not an Anki deck.");
  let data = await archive.read(name);
  if (isZstd(data)) data = await zstd(data);
  const sql = await database(), db = new sql.oo1.DB(), notes: Note[] = [];
  try {
    db.checkRc(sql.capi.sqlite3_deserialize(db.pointer, "main", sql.wasm.allocFromTypedArray(data), data.length, data.length, sql.capi.SQLITE_DESERIALIZE_FREEONCLOSE));
    // Anki sorts names with its own rules; plain comparison is enough for reading
    sql.capi.sqlite3_create_collation(db.pointer, "unicase", sql.capi.SQLITE_UTF8, 0, () => 0);
    const all = (query: string): any[][] => db.exec({ sql: query, rowMode: "array", returnValue: "resultRows" });
    const tables = new Set(all("SELECT name FROM sqlite_master WHERE type='table'").map(r => r[0]));
    const types = new Map<string, { name: string; fields: string[] }>(), decks = new Map<string, string>();
    if (tables.has("notetypes")) {
      for (const [id, label] of all("SELECT CAST(id AS TEXT), name FROM notetypes")) types.set(id, { name: label, fields: [] });
      for (const [id, , label] of all("SELECT CAST(ntid AS TEXT), ord, name FROM fields ORDER BY +ntid, +ord")) types.get(id)?.fields.push(label);
      for (const [id, label] of all("SELECT CAST(id AS TEXT), name FROM decks")) decks.set(id, String(label).replace(/\x1f/g, "::"));
    } else {
      const [models, list] = all("SELECT models, decks FROM col")[0] ?? ["{}", "{}"];
      for (const [id, m] of Object.entries<any>(JSON.parse(models))) types.set(id, { name: m.name, fields: m.flds.map((f: any) => f.name) });
      for (const [id, d] of Object.entries<any>(JSON.parse(list))) decks.set(id, d.name);
    }
    for (const [type, values, tags, deck] of all("SELECT CAST(n.mid AS TEXT), n.flds, n.tags, (SELECT CAST(CASE WHEN c.odid THEN c.odid ELSE c.did END AS TEXT) FROM cards c WHERE c.nid = n.id ORDER BY c.ord LIMIT 1) FROM notes n ORDER BY n.id")) {
      const list = String(values).split("\x1f"), kind = types.get(type);
      notes.push({ deck: decks.get(deck) ?? "Default", type: kind?.name ?? "", names: list.map((_, i) => kind?.fields[i] ?? `Field ${i + 1}`), values: list, tags: String(tags).trim() });
    }
  } catch (error) {
    throw new Error(`The Anki deck can't be read (${error instanceof Error ? error.message : error}).`);
  } finally { db.close(); }
  if (!notes.length) throw new Error("This Anki deck has no notes.");
  return { archive, notes };
}

async function media(archive: Awaited<ReturnType<typeof unzip>>): Promise<FileData[]> {
  if (!archive.has("media")) return [];
  let list = await archive.read("media");
  const names: [string, string][] = [];
  if (isZstd(list)) {
    list = await zstd(list);
    let i = 0;
    for (const entry of fields(list)) if (entry.id === 1) { for (const f of fields(entry.bytes)) if (f.id === 1) names.push([String(i), decodeText(f.bytes)]); i++; }
  } else try { names.push(...Object.entries<string>(JSON.parse(decodeText(list) || "{}"))); } catch { /* no usable list */ }
  const files: FileData[] = [];
  for (const [key, name] of names) if (archive.has(key)) {
    const bytes = await archive.read(key);
    files.push({ name: `media/${name}`, bytes: isZstd(bytes) ? await zstd(bytes) : bytes });
  }
  return files;
}

/** Card text without HTML, keeping line breaks and the names of pictures and sounds. */
function plain(html: string): string {
  if (!/[<&]/.test(html)) return html;
  const doc = new DOMParser().parseFromString(html.replace(/<br\s*\/?>|<\/(p|div|li|tr)>(?=.)/gi, "\n"), "text/html");
  doc.querySelectorAll("script,style").forEach(e => e.remove());
  doc.querySelectorAll("img").forEach(e => e.replaceWith(`[${e.getAttribute("src") ?? "image"}]`));
  return (doc.body.textContent ?? "").replace(/\u00a0/g, " ").trim();
}
const record = (n: Note, clean: boolean) => ({ ...Object.fromEntries(n.names.map((name, i) => [name, clean ? plain(n.values[i]) : n.values[i]])), Tags: n.tags, Deck: n.deck, "Note Type": n.type });

export const ankiReader = defineHandler("anki", [
  format("Anki Deck Package", "apkg", "apkg", "application/x-apkg", ["data", "archive"], "from"),
  format("Anki Collection Package", "colpkg", "colpkg", "application/x-colpkg", ["data", "archive"], "from", false, "apkg"),
  CommonFormats.CSV.builder("csv").allowTo(),
  CommonFormats.JSON.builder("json").allowTo(),
  CommonFormats.TEXT.builder("text").allowTo(),
  CommonFormats.ZIP.builder("zip").allowTo()
], async (file, _input, output) => {
  const { archive, notes } = await readDeck(file.bytes);
  switch (output.internal) {
    case "csv": return result(file, output, toCSV(notes.map(n => record(n, true))));
    case "json": return result(file, output, JSON.stringify(notes.map(n => ({ deck: n.deck, noteType: n.type, tags: n.tags ? n.tags.split(/\s+/) : [], fields: Object.fromEntries(n.names.map((name, i) => [name, n.values[i]])) })), null, 2));
    // The text format Anki itself imports, with its HTML
    case "text": {
      const width = Math.max(...notes.map(n => n.values.length)), cell = (v: string) => /["\t\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
      return result(file, output, `#separator:tab\n#html:true\n#notetype column:1\n#deck column:2\n#tags column:${width + 3}\n` + notes.map(n => [n.type, n.deck, ...Array.from({ length: width }, (_, i) => n.values[i] ?? ""), n.tags].map(cell).join("\t")).join("\n") + "\n");
    }
  }
  return result(file, output, await zip([{ name: "notes.csv", bytes: encodeText(toCSV(notes.map(n => record(n, false)))) }, ...await media(archive)]));
});

const SCHEMA = `CREATE TABLE col (id integer primary key, crt integer not null, mod integer not null, scm integer not null, ver integer not null, dty integer not null, usn integer not null, ls integer not null, conf text not null, models text not null, decks text not null, dconf text not null, tags text not null);
CREATE TABLE notes (id integer primary key, guid text not null, mid integer not null, mod integer not null, usn integer not null, tags text not null, flds text not null, sfld integer not null, csum integer not null, flags integer not null, data text not null);
CREATE TABLE cards (id integer primary key, nid integer not null, did integer not null, ord integer not null, mod integer not null, usn integer not null, type integer not null, queue integer not null, due integer not null, ivl integer not null, factor integer not null, reps integer not null, lapses integer not null, left integer not null, odue integer not null, odid integer not null, flags integer not null, data text not null);
CREATE TABLE revlog (id integer primary key, cid integer not null, usn integer not null, ease integer not null, ivl integer not null, lastIvl integer not null, factor integer not null, time integer not null, type integer not null);
CREATE TABLE graves (usn integer not null, oid integer not null, type integer not null);
CREATE INDEX ix_notes_usn on notes (usn); CREATE INDEX ix_cards_usn on cards (usn); CREATE INDEX ix_revlog_usn on revlog (usn); CREATE INDEX ix_cards_nid on cards (nid); CREATE INDEX ix_cards_sched on cards (did, queue, due); CREATE INDEX ix_revlog_cid on revlog (cid); CREATE INDEX ix_notes_csum on notes (csum);`;

async function sha1(text: string): Promise<Uint8Array> { return new Uint8Array(await crypto.subtle.digest("SHA-1", encodeText(text) as BufferSource)); }
const hash32 = (h: Uint8Array) => new DataView(h.buffer).getUint32(0);

async function writeDeck(rows: Record<string, string>[], title: string): Promise<Uint8Array> {
  const special = /^(tags?|decks?|note ?type)$/i, columns = Object.keys(rows[0]).filter(k => !special.test(k) && k !== "__parsed_extra");
  const pick = (r: Record<string, string>, name: RegExp) => Object.entries(r).find(([k]) => name.test(k))?.[1]?.trim() ?? "";
  if (columns.length < 2) throw new Error("A deck needs at least two columns: one for the front and one for the back of each card.");
  if (rows.length > 100_000) throw new Error("The table has too many rows for a deck (limit: 100,000).");
  const now = Date.now(), seconds = Math.floor(now / 1000), names = columns.map((c, i) => c.replace(/[:"{}]/g, "").trim() || `Field ${i + 1}`).map((c, i, all) => all.indexOf(c) < i ? `${c} ${i + 1}` : c);
  // The same table always gives the same ids, so importing it again updates the cards
  const base = 1_400_000_000_000 + hash32(await sha1(title + "\x1f" + names.join("\x1f"))) * 10, model = base + 1, decks = new Map<string, number>();
  const deckId = (name: string) => { if (!decks.has(name)) decks.set(name, base + 100 + decks.size); return decks.get(name)!; };
  const html = (v = "") => /<(\/?(b|i|u|br|img|div|span|p|sub|sup|ul|ol|li|table|a|font|em|strong|code|pre)\b|!--)|&[a-z]+;|&#\d+;/i.test(v) ? v : v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\r?\n/g, "<br>");
  const sql = await database(), db = new sql.oo1.DB();
  try {
    db.exec(SCHEMA);
    const note = db.prepare("INSERT INTO notes VALUES (?,?,?,?,-1,?,?,?,?,0,'')"), card = db.prepare("INSERT INTO cards VALUES (?,?,?,0,?,-1,0,0,?,0,0,0,0,0,0,0,0,'')");
    try {
      let i = 0;
      db.exec("BEGIN");
      for (const row of rows) {
        const values = columns.map(c => html(row[c]).replace(/\x1f/g, " "));
        if (!values[0].trim()) continue;
        const id = now + i, first = plain(values[0]), guid = Array.from(await sha1(base + first), b => (b % 36).toString(36)).join("").slice(0, 10), tags = pick(row, /^tags?$/i);
        note.bind([id, guid, model, seconds, tags ? ` ${tags.split(/\s+/).join(" ")} ` : "", values.join("\x1f"), first, hash32(await sha1(first))]).stepReset();
        card.bind([id, id, deckId(pick(row, /^decks?$/i) || title), seconds, ++i]).stepReset();
      }
      db.exec("COMMIT");
      if (!i) throw new Error("The table has no usable rows.");
    } finally { note.finalize(); card.finalize(); }
    const field = (name: string, ord: number) => ({ name, ord, sticky: false, rtl: false, font: "Arial", size: 20, media: [] });
    const models = { [model]: {
      id: model, name: `${title} (${names.length} fields)`, type: 0, mod: seconds, usn: -1, sortf: 0, did: deckId([...decks.keys()][0]), tags: [], vers: [], req: [[0, "any", [0]]],
      flds: names.map(field), css: ".card { font-family: arial; font-size: 20px; text-align: center; color: black; background-color: white; }", latexPre: "\\documentclass[12pt]{article}\n\\begin{document}\n", latexPost: "\\end{document}",
      tmpls: [{ name: "Card 1", ord: 0, qfmt: `{{${names[0]}}}`, afmt: `{{FrontSide}}\n\n<hr id=answer>\n\n${names.slice(1).map(n => names.length > 2 ? `{{#${n}}}<div>{{${n}}}</div>{{/${n}}}` : `{{${n}}}`).join("\n")}`, bqfmt: "", bafmt: "", did: null }]
    } };
    const deck = (id: number, name: string) => ({ id, name, mod: seconds, usn: -1, desc: "", dyn: 0, collapsed: false, browserCollapsed: false, conf: 1, extendNew: 10, extendRev: 50, newToday: [0, 0], revToday: [0, 0], lrnToday: [0, 0], timeToday: [0, 0] });
    const all = Object.fromEntries([[1, deck(1, "Default")], ...[...decks].map(([name, id]) => [id, deck(id, name)])]);
    const options = { 1: { id: 1, name: "Default", mod: 0, usn: 0, maxTaken: 60, autoplay: true, timer: 0, replayq: true, dyn: false, new: { bury: true, delays: [1, 10], initialFactor: 2500, ints: [1, 4, 7], order: 1, perDay: 20, separate: true }, rev: { bury: true, ease4: 1.3, fuzz: 0.05, ivlFct: 1, maxIvl: 36500, minSpace: 1, perDay: 100 }, lapse: { delays: [10], leechAction: 0, leechFails: 8, minInt: 1, mult: 0 } } };
    const conf = { activeDecks: [1], addToCur: true, collapseTime: 1200, curDeck: 1, curModel: String(model), dueCounts: true, estTimes: true, newBury: true, newSpread: 0, nextPos: rows.length + 1, sortBackwards: false, sortType: "noteFld", timeLim: 0 };
    db.exec({ sql: "INSERT INTO col VALUES (1,?,?,?,11,0,0,0,?,?,?,?,'{}')", bind: [seconds, now, now, JSON.stringify(conf), JSON.stringify(models), JSON.stringify(all), JSON.stringify(options)] });
    return zip([{ name: "collection.anki2", bytes: sql.capi.sqlite3_js_db_export(db) }, { name: "media", bytes: encodeText("{}") }]);
  } finally { db.close(); }
}

export const ankiWriter = defineHandler("ankiwriter", [
  CommonFormats.CSV.builder("csv").allowFrom(),
  format("Anki Deck Package", "apkg", "apkg", "application/x-apkg", ["data", "archive"], "to")
], async (file, _input, output) => result(file, output, await writeDeck(await parseCSV(decodeText(file.bytes)), file.name.replace(/\.[^.]*$/, ""))), { maxBytes: 64 * 1024 * 1024 });
