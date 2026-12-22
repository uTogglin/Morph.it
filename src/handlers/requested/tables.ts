import CommonFormats from "src/CommonFormats.ts";
import { decodeText, defineHandler, escapeXML, format, parseCSV, result, toCSV } from "./util.ts";

/** Bank statements (upstream request #303). */

type Row = Record<string, string | number>;

const entities = (s: string) => s.replace(/&(amp|lt|gt|quot|apos|nbsp|#\d+);/g, (all, n) => ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " } as Record<string, string>)[n] ?? (+n.slice(1) <= 0x10ffff ? String.fromCodePoint(+n.slice(1)) : all)).trim();

/** OFX 1 is SGML, where values have no closing tag; OFX 2 is XML. One scanner reads both. */
function readOFX(bytes: Uint8Array): Row[] {
  let text = decodeText(bytes);
  const charset = text.match(/^CHARSET:\s*(\d+)/m)?.[1];
  if (charset && /^12[5-6]\d$/.test(charset) && !/^ENCODING:\s*(UTF-8|UNICODE)/mi.test(text)) text = new TextDecoder(`windows-${charset}`).decode(bytes);
  const start = text.search(/<OFX>/i);
  if (start < 0) throw new Error("This is not an OFX file.");
  const rows: Row[] = [], outer: Record<string, string> = {};
  let row: Row | null = null;
  const names: Record<string, string> = { DTPOSTED: "date", TRNTYPE: "type", TRNAMT: "amount", NAME: "name", MEMO: "memo", CHECKNUM: "check", FITID: "id", REFNUM: "reference", PAYEEID: "payee", DTUSER: "userDate", UNITS: "units", UNITPRICE: "unitPrice", TOTAL: "amount", DTTRADE: "date", UNIQUEID: "security" };
  for (const m of text.slice(start).matchAll(/<(\/?)([A-Z0-9.]+)>([^<]*)/gi)) {
    const [, close, tag, value] = m, name = tag.toUpperCase(), data = entities(value);
    if (/^(STMTTRN|(BUY|SELL)(DEBT|MF|OPT|OTHER|STOCK)|REINVEST|INCOME)$/.test(name)) {
      if (close) { if (row) rows.push(row); row = null; }
      else row = { date: "", type: name === "STMTTRN" ? "" : name, amount: "", name: "", memo: "", account: outer.ACCTID ?? "", currency: outer.CURDEF ?? "" };
    } else if (!close && data) {
      if (!row) outer[name] = data;
      else if (names[name]) row[names[name]] = name.startsWith("DT") ? data.replace(/^(\d{4})(\d\d)(\d\d).*$/, "$1-$2-$3") : /^(TRNAMT|TOTAL|UNITS|UNITPRICE)$/.test(name) ? data.replace(/^\+/, "").replace(/^(-?\d*),(\d+)$/, "$1.$2") : data;
    }
  }
  if (!rows.length) throw new Error("There are no transactions in this OFX file.");
  return rows;
}

function readQIF(bytes: Uint8Array): Row[] {
  const lines = decodeText(bytes).split(/\r\n|\r|\n/), rows: Row[] = [];
  if (!lines.some(l => /^!(Type|Account|Option)/i.test(l))) throw new Error("This is not a QIF file.");
  let type = "", account = "", fields: [string, string][] = [];
  const raw: { date: string; row: Row }[] = [];
  for (const line of lines) {
    if (line.startsWith("!")) { const m = line.match(/^!(Type:)?(.*)$/i)!; type = m[1] ? m[2].trim() : m[2].trim().toLowerCase() === "account" ? "Account" : type; fields = []; continue; }
    if (!line.startsWith("^")) { if (line) fields.push([line[0], line.slice(1).trim()]); continue; }
    const get = (k: string) => fields.filter(f => f[0] === k).map(f => f[1]).join(", "), amount = (v: string) => v.replace(/,(?=\d{3}(\D|$))/g, "").replace(/^(-?\d+),(\d{1,2})$/, "$1.$2");
    if (type === "Account") account = get("N");
    else if (!/^(Cat|Class|Memorized|Security|Prices|Tag)$/i.test(type) && fields.some(f => f[0] === "D")) {
      const splits = fields.filter(f => "SE$".includes(f[0])), row: Row = { date: "", amount: amount(get("T") || get("U")), payee: get("P"), memo: get("M"), category: get("L"), number: get("N"), cleared: get("C"), account, type };
      if (/^Invst/i.test(type)) Object.assign(row, { security: get("Y"), price: get("I"), quantity: get("Q"), commission: get("O") });
      if (splits.length) row.splits = splits.map(([k, v]) => k === "S" ? v : k === "E" ? `(${v})` : amount(v)).join(" ");
      raw.push({ date: get("D"), row });
    }
    fields = [];
  }
  // QIF doesn't say whether the day or the month comes first; a number above 12 tells
  const parts = raw.map(r => r.date.split(/[/\-.'\s]+/).filter(Boolean).map(Number)), dayFirst = parts.some(p => p[0] > 12 && p[0] <= 31) && !parts.some(p => p[1] > 12);
  raw.forEach(({ date, row }, i) => {
    let [a, b, c] = parts[i];
    if ([a, b, c].every(Number.isFinite)) {
      if (a > 31) row.date = `${a}-${String(b).padStart(2, "0")}-${String(c).padStart(2, "0")}`;
      else {
        if (c < 100) c += date.includes("'") || c < 70 ? 2000 : 1900;
        const [month, day] = dayFirst ? [b, a] : [a, b];
        row.date = `${c}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      }
    } else row.date = date;
    rows.push(row);
  });
  if (!rows.length) throw new Error("There are no transactions in this QIF file.");
  return rows;
}

/** A table with at least a date and an amount column becomes one bank account statement. */
async function writeOFX(text: string): Promise<string> {
  const rows = await parseCSV(text), columns = Object.keys(rows[0]);
  const column = (...names: string[]) => columns.find(c => names.includes(c.trim().toLowerCase())) ?? columns.find(c => names.some(n => c.toLowerCase().includes(n)));
  const date = column("date", "datum", "posted"), amount = column("amount", "value", "betrag"), debit = column("debit", "withdrawal", "paid out"), credit = column("credit", "deposit", "paid in");
  const name = column("name", "payee", "description", "merchant"), memo = column("memo", "note", "details"), account = column("account");
  if (!date || !(amount || debit || credit)) throw new Error("The table needs a date column and an amount column to become a bank statement.");
  const number = (v = "") => {
    let s = v.replace(/[^\d.,()+-]/g, "");
    if (/,\d{1,2}\)?$/.test(s)) s = s.replace(/\./g, "").replace(",", "."); else s = s.replace(/,/g, "");
    const n = parseFloat(s.replace(/[()]/g, ""));
    return s.startsWith("(") ? -n : n;
  };
  const dates = rows.map(r => r[date].trim()), parts = dates.map(d => d.split(/\D+/).filter(Boolean).map(Number));
  const dayFirst = parts.some(p => p[0] > 12 && p[0] <= 31) || dates.some(d => /^\d+\./.test(d));
  const seen = new Map<string, number>(), stamps: string[] = [];
  const items = rows.map((r, i) => {
    let [a, b, c] = parts[i];
    if (a > 31) [a, b, c] = [b, c, a]; else if (dayFirst) [a, b] = [b, a];
    if (c < 100) c += 2000;
    const value = amount ? number(r[amount]) : (number(credit && r[credit]) || 0) - Math.abs(number(debit && r[debit]) || 0);
    if (!(a >= 1 && a <= 12 && b >= 1 && b <= 31 && c > 1900) || !Number.isFinite(value)) throw new Error(`Row ${i + 2} has no readable date or amount.`);
    const day = `${c}${String(a).padStart(2, "0")}${String(b).padStart(2, "0")}`, key = `${day}${value.toFixed(2)}`, n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n); stamps.push(day);
    const field = (tag: string, v: string | undefined, max: number) => v?.trim() ? `<${tag}>${escapeXML(v.trim().slice(0, max))}</${tag}>` : "";
    return `<STMTTRN><TRNTYPE>${value < 0 ? "DEBIT" : "CREDIT"}</TRNTYPE><DTPOSTED>${day}120000</DTPOSTED><TRNAMT>${value.toFixed(2)}</TRNAMT><FITID>${key.replace(/\D/g, "")}${value < 0 ? "D" : "C"}${n}</FITID>${field("NAME", name && r[name], 32)}${field("MEMO", memo && r[memo], 255)}</STMTTRN>`;
  });
  stamps.sort();
  const currency = rows[0][column("currency") ?? ""]?.match(/^[A-Z]{3}$/)?.[0] ?? "USD", now = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
  const ok = "<STATUS><CODE>0</CODE><SEVERITY>INFO</SEVERITY></STATUS>";
  return `<?xml version="1.0" encoding="UTF-8" standalone="no"?>\n<?OFX OFXHEADER="200" VERSION="211" SECURITY="NONE" OLDFILEUID="NONE" NEWFILEUID="NONE"?>\n<OFX>\n<SIGNONMSGSRSV1><SONRS>${ok}<DTSERVER>${now}</DTSERVER><LANGUAGE>ENG</LANGUAGE></SONRS></SIGNONMSGSRSV1>\n<BANKMSGSRSV1><STMTTRNRS><TRNUID>1</TRNUID>${ok}<STMTRS><CURDEF>${currency}</CURDEF><BANKACCTFROM><BANKID>000000000</BANKID><ACCTID>${escapeXML((account && rows[0][account].trim()) || "1")}</ACCTID><ACCTTYPE>CHECKING</ACCTTYPE></BANKACCTFROM>\n<BANKTRANLIST><DTSTART>${stamps[0]}</DTSTART><DTEND>${stamps.at(-1)}</DTEND>\n${items.join("\n")}\n</BANKTRANLIST>\n<LEDGERBAL><BALAMT>0.00</BALAMT><DTASOF>${stamps.at(-1)}</DTASOF></LEDGERBAL></STMTRS></STMTTRNRS></BANKMSGSRSV1>\n</OFX>\n`;
}

export const statementWriter = defineHandler("bankstatementwriter", [
  CommonFormats.CSV.builder("csv").allowFrom(),
  format("Open Financial Exchange", "ofx", "ofx", "application/x-ofx", "data", "to")
], async (file, _input, output) => result(file, output, await writeOFX(decodeText(file.bytes))), { maxBytes: 64 * 1024 * 1024 });

export default defineHandler("bankstatement", [
  format("Open Financial Exchange", "ofx", "ofx", "application/x-ofx", "data", "from"),
  format("Quicken Financial Exchange", "qfx", "qfx", "application/vnd.intu.qfx", "data", "from", false, "ofx"),
  format("Quicken Interchange Format", "qif", "qif", "application/qif", "data", "from"),
  CommonFormats.CSV.builder("csv").allowTo(),
  CommonFormats.JSON.builder("json").allowTo()
], (file, input, output) => {
  const rows = input.internal === "ofx" ? readOFX(file.bytes) : readQIF(file.bytes);
  return result(file, output, output.internal === "csv" ? toCSV(rows) : JSON.stringify(rows, null, 2));
}, { maxBytes: 64 * 1024 * 1024 });
