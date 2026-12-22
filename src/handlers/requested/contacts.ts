import CommonFormats from "src/CommonFormats.ts";
import { decodeText, defineHandler, format, parseCSV, result, toCSV } from "./util.ts";

/** Contacts (vCard, upstream request #106) and calendars (iCalendar). */

interface Line { name: string; params: Record<string, string>; value: string }

/** Lines of vCard and iCalendar files: folded lines joined, parameters split off. */
function* readLines(text: string): Generator<Line> {
  const rows = text.replace(/\r\n?/g, "\n").replace(/\n[ \t]/g, "").split("\n");
  for (let i = 0; i < rows.length; i++) {
    const m = /^(?:[\w-]+\.)?([\w-]+)((?:;(?:[^":;]|"[^"]*")*)*):(.*)$/.exec(rows[i]);
    if (!m) continue;
    const params: Record<string, string> = {};
    for (const p of m[2].match(/;(?:[^";]|"[^"]*")*/g) ?? []) {
      const [key, ...rest] = p.slice(1).split("="), name = rest.length ? key.toUpperCase() : /^(quoted-printable|base64)$/i.test(key) ? "ENCODING" : "TYPE", value = (rest.length ? rest.join("=") : key).replace(/"/g, "");
      params[name] = params[name] ? `${params[name]},${value}` : value;
    }
    let value = m[3];
    if (/quoted-printable/i.test(params.ENCODING ?? "")) {
      while (value.endsWith("=") && i + 1 < rows.length) value = value.slice(0, -1) + rows[++i];
      const raw = value.replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
      try { value = /[^\0-\xff]/.test(raw) ? raw : new TextDecoder(params.CHARSET || "utf-8").decode(Uint8Array.from(raw, c => c.charCodeAt(0))); } catch { value = raw; }
      value = value.replace(/\r?\n/g, "\\n");
    }
    yield { name: m[1].toUpperCase(), params, value };
  }
}
const unescape = (text: string) => text.replace(/\\([nN,;\\:])/g, (_, c) => c === "n" || c === "N" ? "\n" : c).trim();
/** Splits at a sign that isn't escaped. */
const split = (text: string, sign: string) => (text.match(new RegExp(`(?:\\\\.|[^\\\\${sign}])*(?:${sign}|$)`, "g")) ?? []).slice(0, -1).concat().map(p => unescape(p.endsWith(sign) && !p.endsWith(`\\${sign}`) ? p.slice(0, -1) : p));
const escape = (text: string) => text.replace(/\\/g, "\\\\").replace(/\r?\n/g, "\\n").replace(/([,;])/g, "\\$1");
/** Long lines are folded after 75 bytes, never inside a character. */
function fold(line: string): string {
  let out = "", size = 0;
  for (const c of line) { const n = new TextEncoder().encode(c).length; if (size + n > 74) { out += "\r\n "; size = 1; } out += c; size += n; }
  return out;
}

type Labelled = { type?: string; value: string };
interface Contact { name: string; prefix?: string; givenName?: string; middleName?: string; familyName?: string; suffix?: string; nickname?: string; organization?: string; department?: string; title?: string; birthday?: string; phones: Labelled[]; emails: Labelled[]; addresses: { type?: string; street?: string; city?: string; region?: string; postalCode?: string; country?: string }[]; urls: string[]; note?: string; categories?: string }

export function readContacts(text: string): Contact[] {
  const list: Contact[] = [];
  let c: Contact | null = null;
  const kind = (p: Record<string, string>) => (p.TYPE ?? "").toLowerCase().split(",").filter(t => t && !["internet", "pref", "voice", "x400"].includes(t)).join(" ") || undefined;
  for (const { name, params, value } of readLines(text)) {
    if (name === "BEGIN" && /^vcard$/i.test(value.trim())) { c = { name: "", phones: [], emails: [], addresses: [], urls: [] }; continue; }
    if (!c) continue;
    if (name === "END") {
      c.name ||= [c.prefix, c.givenName, c.middleName, c.familyName, c.suffix].filter(Boolean).join(" ") || c.organization || c.emails[0]?.value || "";
      list.push(c); c = null;
    }
    else if (name === "FN") c.name = unescape(value);
    else if (name === "N") { const [family, given, middle, prefix, suffix] = split(value, ";"); Object.assign(c, { prefix, givenName: given, middleName: middle, familyName: family, suffix }); }
    else if (name === "NICKNAME") c.nickname = unescape(value);
    else if (name === "ORG") [c.organization, c.department] = split(value, ";");
    else if (name === "TITLE") c.title = unescape(value);
    else if (name === "BDAY") c.birthday = value.replace(/^(\d{4})(\d\d)(\d\d).*$/, "$1-$2-$3").trim();
    else if (name === "TEL") c.phones.push({ type: kind(params), value: unescape(value).replace(/^tel:/i, "") });
    else if (name === "EMAIL") c.emails.push({ type: kind(params), value: unescape(value) });
    else if (name === "ADR") { const [box, extra, street, city, region, postalCode, country] = split(value, ";"); c.addresses.push({ type: kind(params), street: [street, extra, box].filter(Boolean).join(", "), city, region, postalCode, country }); }
    else if (name === "URL") c.urls.push(unescape(value));
    else if (name === "NOTE") c.note = unescape(value);
    else if (name === "CATEGORIES") c.categories = unescape(value);
  }
  if (!list.length) throw new Error("There are no contacts in this file.");
  return list;
}
function contactRow(c: Contact): Record<string, string> {
  const row: Record<string, string> = { Name: c.name, "Given Name": c.givenName ?? "", "Middle Name": c.middleName ?? "", "Family Name": c.familyName ?? "", Prefix: c.prefix ?? "", Suffix: c.suffix ?? "", Nickname: c.nickname ?? "", Organization: c.organization ?? "", Department: c.department ?? "", Title: c.title ?? "", Birthday: c.birthday ?? "" };
  c.phones.forEach((p, i) => { row[`Phone ${i + 1}`] = p.value; row[`Phone ${i + 1} Type`] = p.type ?? ""; });
  c.emails.forEach((p, i) => { row[`Email ${i + 1}`] = p.value; row[`Email ${i + 1} Type`] = p.type ?? ""; });
  c.addresses.forEach((a, i) => { const n = `Address ${i + 1}`; row[`${n} Street`] = a.street ?? ""; row[`${n} City`] = a.city ?? ""; row[`${n} Region`] = a.region ?? ""; row[`${n} Postal Code`] = a.postalCode ?? ""; row[`${n} Country`] = a.country ?? ""; });
  c.urls.forEach((u, i) => { row[c.urls.length > 1 ? `Website ${i + 1}` : "Website"] = u; });
  row.Note = c.note ?? ""; row.Categories = c.categories ?? "";
  return row;
}
/** A table without its empty columns. */
function sheet(rows: Record<string, string>[]): string {
  const order = [...new Set(rows.flatMap(r => Object.keys(r)))].filter(k => rows.some(r => r[k]));
  return toCSV(rows.map(r => Object.fromEntries(order.map(k => [k, r[k] ?? ""]))));
}
type Row = Record<string, string>;
/** First filled column whose title matches. */
const pick = (row: Row, pattern: RegExp) => Object.entries(row).find(([k, v]) => pattern.test(k.trim()) && v?.trim())?.[1].trim() ?? "";

function writeContact(row: Row): string[] {
  const g = (p: RegExp) => pick(row, p), given = g(/^(given|first) ?name$|^first$/i), family = g(/^(family|last) ?name$|^(last|surname)$/i), middle = g(/^(middle|additional) ?name$/i), prefix = g(/^(name )?prefix$/i), suffix = g(/^(name )?suffix$/i);
  const org = g(/^(organi[sz]ation( 1 - |.)?(name)?|company|org)$/i), name = g(/^(full ?|display ?)?name$|^fn$/i) || [prefix, given, middle, family, suffix].filter(Boolean).join(" ") || org;
  const out: string[] = [], many = (word: string, write: (value: string, type: string) => string) => {
    for (const [key, value] of Object.entries(row)) {
      const m = new RegExp(`^(?:(home|work|mobile|other|main|business|primary)\\b.*)?(?:${word})(?: address)?s?(?: ?(\\d*))?(?: - value)?$`, "i").exec(key.trim());
      if (!m || !value?.trim()) continue;
      const type = m[1] || row[`${key} Type`] || row[key.replace(/ - value$/i, " - Type")] || row[key.replace(/ - value$/i, " - Label")] || (/mobile|cell/i.test(key) ? "cell" : "");
      for (const v of value.split(/ ::: /)) out.push(write(escape(v.trim()), type.trim() ? `;TYPE=${type.trim().toLowerCase().replace(/^mobile$/, "cell").split(/\s+/).map(t => t.replace(/[^\w-]/g, "")).filter(Boolean).join(",")}` : ""));
    }
  };
  many("e-?mail", (v, t) => `EMAIL${t}:${v}`);
  many("(?:tele)?phone|tel|mobile|cell(?:phone)?", (v, t) => `TEL${t}:${v}`);
  const label = name || Object.values(row).find(v => v.includes("@")) || pick(row, /phone|mobile|tel/i);
  if (!label) return [];
  const places = new Set(Object.keys(row).map(k => /^(.*?)(street|city|region|state|postal ?code|zip( code)?|country)$/i.exec(k.trim())?.[1]).filter(p => p !== undefined));
  for (const p of places) {
    const at = (word: string) => { const m = new RegExp(`^${word}$`, "i"); return Object.entries(row).find(([k, v]) => k.trim().startsWith(p) && m.test(k.trim().slice(p.length)) && v?.trim())?.[1].trim() ?? ""; };
    const a = [at("street"), at("city"), at("region|state"), at("postal ?code|zip(?: code)?"), at("country")];
    if (a.some(Boolean)) out.push(`ADR:;;${a.map(escape).join(";")}`);
  }
  if (!places.size) { const a = g(/^((home|work) )?address( 1)?$/i); if (a) out.push(`ADR:;;${escape(a)};;;;`); }
  const add = (key: string, value: string) => { if (value) out.push(`${key}:${escape(value)}`); };
  if (org) out.push(`ORG:${[org, g(/^department$/i)].filter(Boolean).map(escape).join(";")}`);
  add("TITLE", g(/^(job )?title$|^position$/i)); add("NICKNAME", g(/^nickname$/i)); add("URL", g(/^(website|url|web ?page|homepage)( 1)?( - value)?$/i)); add("NOTE", g(/^notes?$/i));
  const birthday = g(/^(birthday|bday|date of birth)$/i);
  if (birthday) out.push(`BDAY:${birthday}`);
  const tags = g(/^categories$/i);
  if (tags) out.push(`CATEGORIES:${tags.split(",").map(t => escape(t.trim())).join(",")}`);
  // A name is needed in two forms; without parts, the last word is taken as the family name
  const words = label.split(/\s+/), parts = given || family ? [family, given, middle, prefix, suffix] : name && words.length > 1 && name !== org ? [words.at(-1)!, words.slice(0, -1).join(" "), "", "", ""] : ["", name === org ? "" : name, "", "", ""];
  return ["BEGIN:VCARD", "VERSION:3.0", `FN:${escape(label)}`, `N:${parts.map(escape).join(";")}`, ...out, "END:VCARD"].map(fold);
}

const VCARD = (d: "from" | "to") => format("vCard Contacts", "vcf", "vcf", "text/vcard", "data", d), ICS = (d: "from" | "to") => format("iCalendar", "ics", "ics", "text/calendar", "data", d);
const LIMIT = { maxBytes: 128 * 1024 * 1024 };
export const contactReader = defineHandler("contacts", [VCARD("from"), CommonFormats.CSV.builder("csv").allowTo(), CommonFormats.JSON.builder("json").allowTo()],
  (file, _input, output) => { const list = readContacts(decodeText(file.bytes)); return result(file, output, output.internal === "csv" ? sheet(list.map(contactRow)) : JSON.stringify(list, (_, v) => v === "" ? undefined : v, 2)); }, LIMIT);
export const contactWriter = defineHandler("contactwriter", [CommonFormats.CSV.builder("csv").allowFrom(), VCARD("to")], async (file, _input, output) => {
  const cards = (await parseCSV(decodeText(file.bytes))).map(writeContact).filter(c => c.length);
  if (!cards.length) throw new Error("No contacts found. The table needs a header row with columns such as Name, Email or Phone.");
  return result(file, output, `${cards.flat().join("\r\n")}\r\n`);
}, LIMIT);

// ---- Calendars ----

interface CalendarEvent { type: string; summary: string; start: string; end: string; allDay: boolean; timeZone?: string; location?: string; description?: string; repeat?: string; status?: string; categories?: string; organizer?: string; attendees?: string[]; url?: string; uid?: string }

function readCalendar(text: string): CalendarEvent[] {
  const list: CalendarEvent[] = [];
  let e: CalendarEvent | null = null, inside = 0, duration = "";
  const date = (v: string) => v.trim().replace(/^(\d{4})(\d\d)(\d\d)(?:T(\d\d)(\d\d)(\d\d)(Z?))?$/, (_, y, m, d, h, i, s, z) => h ? `${y}-${m}-${d}T${h}:${i}:${s}${z}` : `${y}-${m}-${d}`), mail = (v: string) => v.replace(/^mailto:/i, "");
  for (const { name, params, value } of readLines(text)) {
    if (name === "BEGIN") { if (e) inside++; else if (/^(VEVENT|VTODO|VJOURNAL)$/i.test(value.trim())) { e = { type: { VEVENT: "event", VTODO: "task", VJOURNAL: "note" }[value.trim().toUpperCase()]!, summary: "", start: "", end: "", allDay: false }; duration = ""; } continue; }
    if (!e) continue;
    if (name === "END") {
      if (inside) { inside--; continue; }
      const d = /^\+?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(duration);
      if (!e.end && d && e.start) { const [w, day, h, m, s] = d.slice(1).map(v => Number(v ?? 0)), at = Date.parse(e.start.replace(/Z$/, "") + (e.allDay ? "" : "Z")) + (((w * 7 + day) * 24 + h) * 60 + m) * 60000 + s * 1000; if (at === at) { const iso = new Date(at).toISOString(); e.end = e.allDay ? iso.slice(0, 10) : iso.slice(0, 19) + (e.start.endsWith("Z") ? "Z" : ""); } }
      list.push(e); e = null;
      continue;
    }
    // Alarms inside an event have their own fields
    if (inside) continue;
    if (name === "SUMMARY") e.summary = unescape(value);
    else if (name === "DTSTART") { e.start = date(value); e.allDay = e.start.length === 10; if (params.TZID) e.timeZone = params.TZID; }
    else if (name === "DTEND" || name === "DUE") e.end = date(value);
    else if (name === "DURATION") duration = value.trim();
    else if (name === "LOCATION") e.location = unescape(value);
    else if (name === "DESCRIPTION") e.description = unescape(value);
    else if (name === "RRULE") e.repeat = value.trim();
    else if (name === "STATUS") e.status = value.trim().toLowerCase();
    else if (name === "CATEGORIES") e.categories = [e.categories, unescape(value)].filter(Boolean).join(",");
    else if (name === "ORGANIZER") e.organizer = mail(value);
    else if (name === "ATTENDEE") (e.attendees ??= []).push(mail(value));
    else if (name === "URL") e.url = value.trim();
    else if (name === "UID") e.uid = value.trim();
  }
  if (!list.length) throw new Error("There are no events in this file.");
  return list;
}
const eventRow = (e: CalendarEvent): Row => ({ Summary: e.summary, Start: e.start.replace("T", " "), End: e.end.replace("T", " "), "All Day": e.allDay ? "yes" : "no", "Time Zone": e.start.endsWith("Z") ? "UTC" : e.timeZone ?? "", Location: e.location ?? "", Description: e.description ?? "", Repeat: e.repeat ?? "", Status: e.status ?? "", Categories: e.categories ?? "", Organizer: e.organizer ?? "", Attendees: e.attendees?.join(", ") ?? "", URL: e.url ?? "", Type: e.type === "event" ? "" : e.type, UID: e.uid ?? "" });

/** Reads "2026-03-01 14:30", "3/1/2026 2:30 PM" or "1.3.2026" as local or UTC time. */
function readDate(text: string, what: number): { day: string; time: string; utc: boolean } {
  let y: string, m: string, d: string;
  const iso = /(\d{4})-(\d{1,2})-(\d{1,2})/.exec(text), dots = /(\d{1,2})\.(\d{1,2})\.(\d{4})/.exec(text), slash = /(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(text), clock = /(\d{1,2}):(\d\d)(?::(\d\d))?\s*([ap]m)?/i.exec(text);
  if (iso) [, y, m, d] = iso; else if (dots) [, d, m, y] = dots; else if (slash) { [, m, d, y] = slash; if (Number(m) > 12) [m, d] = [d, m]; } else throw new Error(`Row ${what}: "${text}" is not a date.`);
  if (Number(m) < 1 || Number(m) > 12 || Number(d) < 1 || Number(d) > 31) throw new Error(`Row ${what}: "${text}" is not a date.`);
  const hour = clock ? clock[4] ? Number(clock[1]) % 12 + (/p/i.test(clock[4]) ? 12 : 0) : Number(clock[1]) : 0;
  return { day: y + m.padStart(2, "0") + d.padStart(2, "0"), time: clock ? `T${String(hour).padStart(2, "0")}${clock[2]}${clock[3] ?? "00"}` : "", utc: !!clock && /\d\s*Z$|UTC$/i.test(text.trim()) };
}

export const calendarReader = defineHandler("calendar", [ICS("from"), CommonFormats.CSV.builder("csv").allowTo(), CommonFormats.JSON.builder("json").allowTo()],
  (file, _input, output) => { const list = readCalendar(decodeText(file.bytes)); return result(file, output, output.internal === "csv" ? sheet(list.map(eventRow)) : JSON.stringify(list, null, 2)); }, LIMIT);
export const calendarWriter = defineHandler("calendarwriter", [CommonFormats.CSV.builder("csv").allowFrom(), ICS("to")], async (file, _input, output) => {
  const rows = await parseCSV(decodeText(file.bytes)), stamp = new Date().toISOString().replace(/[-:]|\.\d+/g, ""), out = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Morph.it//Calendar//EN"];
  rows.forEach((row, i) => {
    const g = (p: RegExp) => pick(row, p), summary = g(/^(summary|subject|title|event|name)$/i), first = [g(/^(start|start date|date|begin|dtstart|start ?time)$/i), g(/^start time$/i)];
    if (!summary && !first[0]) return;
    if (!first[0]) throw new Error("Each event needs a start. The table needs columns such as Summary, Start and End.");
    const zone = g(/^time ?zone$/i), start = readDate(first.join(" "), i + 2), endDay = g(/^(end|end date|finish|dtend)$/i), endTime = g(/^end time$/i), end = endDay || endTime ? readDate(`${endDay || first[0].replace(/\d{1,2}:.*$/, "")} ${endTime}`, i + 2) : null;
    const allDay = !start.time || /^(yes|true|1)$/i.test(g(/^all[ -]?day( event)?$/i));
    const line = (key: string, at: { day: string; time: string; utc: boolean }) => out.push(allDay ? `${key};VALUE=DATE:${at.day}` : zone && !/^utc$/i.test(zone) ? `${key};TZID=${zone.replace(/[;:"\r\n]/g, "")}:${at.day}${at.time || "T000000"}` : `${key}:${at.day}${at.time || "T000000"}${at.utc || /^utc$/i.test(zone) ? "Z" : ""}`);
    out.push("BEGIN:VEVENT", `UID:${g(/^uid$/i).replace(/[\r\n]/g, "") || crypto.randomUUID()}`, `DTSTAMP:${stamp}`);
    line("DTSTART", start);
    if (end) line("DTEND", end);
    out.push(`SUMMARY:${escape(summary || "Event")}`);
    for (const [key, p] of [["LOCATION", /^location$/i], ["DESCRIPTION", /^(description|notes?)$/i]] as const) { const v = g(p); if (v) out.push(`${key}:${escape(v)}`); }
    const tags = g(/^categor(y|ies)$/i), repeat = g(/^(repeat|rrule)$/i), url = g(/^url$/i);
    if (tags) out.push(`CATEGORIES:${tags.split(",").map(t => escape(t.trim())).join(",")}`);
    if (/^FREQ=[\w=;,+-]+$/i.test(repeat)) out.push(`RRULE:${repeat}`);
    if (/^https?:\/\/\S+$/i.test(url)) out.push(`URL:${url}`);
    out.push("END:VEVENT");
  });
  if (out.length === 3) throw new Error("No events found. The table needs a header row with columns such as Summary, Start and End.");
  return result(file, output, `${[...out, "END:VCALENDAR"].map(fold).join("\r\n")}\r\n`);
}, LIMIT);
