import CommonFormats from "src/CommonFormats.ts";
import type { FileData } from "../../FormatHandler.ts";
import { getBaseName } from "../../utils/file-utils.ts";
import svgForeignObjectHandler from "../svgForeignObject.ts";
import { readCFB, type CfbEntry } from "./cfb.ts";
import { decodeCharset, decodeWords, headerParams, leaves, parseMime, toBase64, type MimePart } from "./mime.ts";
import { readRTF } from "./msgRtf.ts";
import { defineHandler, drawSVG, encodeText, escapeXML, format, fromLatin1, latin1, Reader, result, startsWith, zip } from "./util.ts";

/** E-mail files (upstream requests #527 and #116). */

interface Attachment { name: string; type: string; id: string; data: Uint8Array }
interface Mail { headers: [string, string][]; text?: string; html?: string; attachments: Attachment[] }

const SHOWN = ["From", "To", "Cc", "Date", "Subject"];

function fromPart(root: MimePart, depth = 0): Mail {
  const mail: Mail = { headers: [], attachments: [] };
  for (const name of [...SHOWN, "Reply-To", "Message-ID", "In-Reply-To", "References"]) {
    const value = root.headers.get(name.toLowerCase());
    if (value) mail.headers.push([name, decodeWords(value).replace(/\s+/g, " ").trim()]);
  }
  for (const part of leaves(root)) {
    const disposition = headerParams(part.headers.get("content-disposition") ?? "");
    const name = disposition.params.filename ?? part.params.name;
    const attached = disposition.value.toLowerCase() === "attachment" || !!name;
    if (!attached && part.type === "text/html") mail.html = (mail.html ?? "") + decodeCharset(part.body, part.params.charset);
    else if (!attached && part.type === "text/plain") mail.text = (mail.text ? mail.text + "\n" : "") + decodeCharset(part.body, part.params.charset);
    else if (part.body.length) {
      let fallback = part.type.startsWith("image/") ? `image.${part.type.slice(6).replace(/\W.*$/, "")}` : "attachment";
      if (part.type === "message/rfc822" && depth < 5) fallback = (fromPart(parseMime(part.body), depth + 1).headers.find(h => h[0] === "Subject")?.[1] ?? "message") + ".eml";
      mail.attachments.push({
        name: name ?? fallback, type: part.type, data: part.body,
        id: (part.headers.get("content-id") ?? "").trim().replace(/^<|>$/g, "")
      });
    }
  }
  return mail;
}

// ---- Outlook .msg ([MS-OXMSG]) ----

const codepages: Record<number, string> = { 932: "shift_jis", 936: "gbk", 949: "euc-kr", 950: "big5", 20127: "utf-8", 28591: "iso-8859-1", 65001: "utf-8", 50220: "iso-2022-jp", 20866: "koi8-r" };

function fromMsg(root: CfbEntry, top = true, depth = 0): Mail {
  const properties = (entry: CfbEntry, header: number) => {
    const fixed = new Map<number, Reader>(), data = entry.children.get("__properties_version1.0")?.data() ?? new Uint8Array(0);
    for (let at = header; at + 16 <= data.length; at += 16) {
      const r = new Reader(data, at);
      r.skip(2);
      fixed.set(r.u16(), new Reader(data, at + 8));
    }
    const stream = (id: number, type: string) => entry.children.get(`__substg1.0_${id.toString(16).toUpperCase().padStart(4, "0")}${type}`)?.data();
    return {
      fixed, bytes: (id: number) => stream(id, "0102"),
      text: (id: number) => {
        const wide = stream(id, "001F");
        if (wide) return new TextDecoder("utf-16le").decode(wide).replace(/\0+$/, "");
        const narrow = stream(id, "001E");
        return narrow && decodeCharset(narrow, charset).replace(/\0+$/, "");
      }
    };
  };
  let charset: string | undefined;
  const props = properties(root, top ? 32 : 24);
  const pageOf = (r?: Reader) => r ? r.view.getUint32(r.pos, true) : 0;
  const page = pageOf(props.fixed.get(0x3ffd)) || pageOf(props.fixed.get(0x3fde));
  if (page) charset = codepages[page] ?? `windows-${page}`;

  const people: Record<number, string[]> = {}, mail: Mail = { headers: [], attachments: [] };
  const person = (name?: string, address?: string) => address && name && name !== address ? `${/[,;<>"@]/.test(name) ? `"${name.replace(/"/g, "'")}"` : name} <${address}>` : address || name || "";
  for (const [name, entry] of root.children) {
    if (name.startsWith("__recip_version1.0_")) {
      const p = properties(entry, 8), kind = p.fixed.has(0x0c15) ? pageOf(p.fixed.get(0x0c15)) : 1;
      const address = p.text(0x39fe) ?? p.text(0x3003);
      (people[kind] ??= []).push(person(p.text(0x3001), address?.includes("@") ? address : undefined));
    } else if (name.startsWith("__attach_version1.0_")) {
      const p = properties(entry, 8), label = p.text(0x3707) || p.text(0x3704) || p.text(0x3001);
      const embedded = entry.children.get("__substg1.0_3701000D");
      if (embedded && depth < 5 && embedded.children.has("__properties_version1.0")) {
        const inner = fromMsg(embedded, false, depth + 1);
        mail.attachments.push({ name: (label ?? "message").replace(/\.msg$/i, "") + ".eml", type: "message/rfc822", id: "", data: writeEML(inner) });
      } else {
        const data = p.bytes(0x3701);
        if (data) mail.attachments.push({ name: label ?? "attachment", type: p.text(0x370e) ?? "application/octet-stream", id: p.text(0x3712) ?? "", data });
      }
    }
  }

  const original = props.text(0x007d);
  const known = original ? parseMime(encodeText(original.trim() + "\r\n\r\n")).headers : new Map<string, string>();
  const add = (name: string, value?: string) => { if (value?.trim()) mail.headers.push([name, value.replace(/\s+/g, " ").trim()]); };
  const sender = [props.text(0x5d01), props.text(0x5d02), props.text(0x0c1f)].find(a => a?.includes("@"));
  add("From", known.has("from") ? decodeWords(known.get("from")!) : person(props.text(0x0c1a) ?? props.text(0x0042), sender));
  add("To", people[1]?.join(", ") ?? props.text(0x0e04));
  add("Cc", people[2]?.join(", ") ?? props.text(0x0e03));
  const stamp = props.fixed.get(0x0039) ?? props.fixed.get(0x0e06);
  if (stamp) {
    // 100-nanosecond steps since 1601
    const ms = Number(stamp.view.getBigUint64(stamp.pos, true) / 10000n) - 11644473600000;
    if (Math.abs(ms) < 8.64e15) add("Date", new Date(ms).toUTCString().replace("GMT", "+0000"));
  }
  add("Subject", props.text(0x0037));
  add("Message-ID", props.text(0x1035));
  mail.text = props.text(0x1000)?.replace(/\r\n?/g, "\n");
  const html = props.bytes(0x1013);
  if (html) mail.html = decodeCharset(html, charset);
  else mail.html = props.text(0x1013);
  if (!mail.html && !mail.text?.trim()) {
    const rtf = props.bytes(0x1009);
    if (rtf) Object.assign(mail, readRTF(rtf));
  }
  return mail;
}

// ---- Writers ----

const wrap = (text: string) => text.replace(/.{76}/g, "$&\r\n");
function encodeHeader(name: string, value: string): string {
  if (/^[\x20-\x7e]*$/.test(value)) return `${name}: ${value.replace(/(.{60,}?) /g, "$1\r\n ")}`;
  // Encode only the parts that need it, so addresses stay readable
  return `${name}: ` + value.split(/("[^"]*"|<[^>]*>|, )/).map(piece => {
    if (/^[\x20-\x7e]*$/.test(piece)) return piece;
    const text = piece.replace(/^"|"$/g, "").trim(), words: string[] = [];
    const letters = [...text];
    for (let i = 0; i < letters.length; i += 12) words.push(`=?UTF-8?B?${toBase64(encodeText(letters.slice(i, i + 12).join("")))}?=`);
    return words.join("\r\n ") + (piece.endsWith(" ") ? " " : "");
  }).join("");
}
function writeEML(mail: Mail): Uint8Array {
  const id = `=_morphit_${mail.attachments.length}_${(mail.text ?? mail.html ?? "").length}`;
  const quote = (name: string) => /^[\x20-\x7e]*$/.test(name) ? `"${name.replace(/["\\]/g, "_")}"` : `"${`=?UTF-8?B?${toBase64(encodeText(name))}?=`}"`;
  const clean = (text: string) => text.replace(/[\r\n]+/g, " ");
  const text = (type: string, body: string) => `Content-Type: ${type}; charset="utf-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap(toBase64(encodeText(body)))}\r\n`;
  const bodies = [mail.text !== undefined && text("text/plain", mail.text), mail.html !== undefined && text("text/html", mail.html)].filter(b => b !== false);
  if (!bodies.length) bodies.push(text("text/plain", ""));
  const multi = (kind: string, tag: string, parts: string[]) => parts.length === 1 ? parts[0] :
    `Content-Type: multipart/${kind}; boundary="${id}${tag}"\r\n\r\n${parts.map(p => `--${id}${tag}\r\n${p}\r\n`).join("")}--${id}${tag}--\r\n`;
  const files = mail.attachments.map(a =>
    `Content-Type: ${clean(a.type)}; name=${quote(clean(a.name))}\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: ${a.id && mail.html?.includes("cid:" + a.id) ? "inline" : "attachment"}; filename=${quote(clean(a.name))}\r\n` +
    (a.id ? `Content-ID: <${clean(a.id)}>\r\n` : "") + `\r\n${wrap(toBase64(a.data))}\r\n`);
  return fromLatin1(mail.headers.map(([name, value]) => encodeHeader(name, clean(value)) + "\r\n").join("") + "MIME-Version: 1.0\r\n" +
    multi("mixed", "m", [multi("alternative", "a", bodies), ...files]));
}

/** Drops everything in a message that could run code or call home when it is opened. */
export function cleanHTML(doc: Document): void {
  doc.querySelectorAll("script,iframe,frame,object,embed,applet,base,meta[http-equiv],link:not([rel=stylesheet])").forEach(e => e.remove());
  for (const element of doc.querySelectorAll("*")) {
    for (const { name, value } of [...element.attributes]) {
      if (/^on/i.test(name) || /^\s*(javascript|vbscript):/i.test(value)) element.removeAttribute(name);
    }
  }
}
function bodyHTML(mail: Mail): string {
  if (!mail.html) return `<pre style="white-space:pre-wrap;font:inherit">${escapeXML(mail.text ?? "")}</pre>`;
  const doc = new DOMParser().parseFromString(mail.html, "text/html");
  cleanHTML(doc);
  const inline = new Map(mail.attachments.filter(a => a.id && /^image\/[\w.+-]+$/.test(a.type)).map(a => ["cid:" + a.id, a]));
  for (const element of doc.querySelectorAll("[src],[background],[srcset],[poster]")) {
    for (const name of ["src", "background", "srcset", "poster"]) {
      const value = element.getAttribute(name);
      if (value === null) continue;
      const image = inline.get(decodeURIComponentSafe(value.trim()));
      if (image) element.setAttribute(name, `data:${image.type};base64,${toBase64(image.data)}`);
      // Remote pictures would tell the sender that the mail was opened
      else if (!/^data:/i.test(value)) { element.removeAttribute(name); element.setAttribute("data-remote", value); }
    }
  }
  const styles = [...doc.querySelectorAll("head style")].map(s => s.outerHTML).join("");
  return (styles + doc.body.innerHTML).replace(/url\(\s*(["']|&quot;)?\s*(https?:)?\/\/[^)]*\)/gi, "none");
}
function decodeURIComponentSafe(text: string): string { try { return decodeURIComponent(text); } catch { return text; } }

const subject = (mail: Mail) => mail.headers.find(h => h[0] === "Subject")?.[1] ?? "(no subject)";
const shown = (mail: Mail) => mail.headers.filter(h => SHOWN.includes(h[0]));
const fileSize = (n: number) => n < 1024 ? `${n} bytes` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`;
/** Attachments a reader would see: pictures shown inside the message don't count. */
const listed = (mail: Mail) => mail.attachments.filter(a => !(a.id && mail.html?.includes("cid:" + a.id)));
const writeHTML = (mails: Mail[]) => `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>${escapeXML(subject(mails[0]))}</title></head>
<body style="font-family:sans-serif;margin:24px">
${mails.map(mail => `<table style="border-collapse:collapse;margin-bottom:16px">${shown(mail).map(([name, value]) =>
  `<tr><th style="text-align:left;padding:2px 12px 2px 0;vertical-align:top">${name}</th><td>${escapeXML(value)}</td></tr>`).join("")}${
  listed(mail).length ? `<tr><th style="text-align:left;padding:2px 12px 2px 0;vertical-align:top">Attachments</th><td>${listed(mail).map(a => `${escapeXML(a.name)} (${fileSize(a.data.length)})`).join(", ")}</td></tr>` : ""}</table>
<div>${bodyHTML(mail)}</div>`).join("\n<hr>\n")}
</body></html>
`;
function textOf(mail: Mail): string {
  if (mail.text?.trim() || !mail.html) return mail.text ?? "";
  const doc = new DOMParser().parseFromString(mail.html.replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, "$&\n"), "text/html");
  doc.querySelectorAll("script,style,title").forEach(e => e.remove());
  return (doc.body.textContent ?? "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}
const writeText = (mails: Mail[]) => mails.map(mail => `${shown(mail).map(h => h.join(": ")).join("\n")}${
  listed(mail).length ? `\nAttachments: ${listed(mail).map(a => a.name).join(", ")}` : ""}\n\n${textOf(mail)}\n`).join("\n" + "-".repeat(72) + "\n\n");

/** Splits a mailbox at its "From " lines and undoes the ">From " quoting. */
function splitMbox(bytes: Uint8Array): Uint8Array[] {
  const starts: number[] = startsWith(bytes, "From ") ? [0] : [];
  for (let i = bytes.indexOf(10); i >= 0; i = bytes.indexOf(10, i + 1)) {
    if (bytes[i + 1] === 70 && startsWith(bytes, "From ", i + 1) && (bytes[i - 1] === 10 || bytes[i - 1] === 13 && bytes[i - 2] === 10)) starts.push(i + 1);
  }
  if (!starts.length) throw new Error("This is not an mbox mailbox.");
  if (starts.length > 20_000) throw new Error("The mailbox has too many messages (limit: 20,000).");
  return starts.map((start, i) => fromLatin1(latin1(bytes.subarray(bytes.indexOf(10, start) + 1 || bytes.length, starts[i + 1])).replace(/^>(>*From )/gm, "$1")));
}

function checkEML(bytes: Uint8Array): MimePart {
  const part = parseMime(bytes);
  if (!["from", "to", "subject", "date", "received", "message-id", "mime-version"].some(h => part.headers.has(h))) throw new Error("This is not an e-mail message.");
  return part;
}

const targets = [
  CommonFormats.HTML.supported("html", false, true),
  CommonFormats.TEXT.supported("text", false, true),
  // Direct, so that a PDF shows the message as it looks instead of its plain text
  CommonFormats.PNG.supported("png", false, true),
  CommonFormats.ZIP.supported("zip", false, true)
];
const EML = (direction: "from" | "to") => format("E-mail Message", "eml", "eml", "message/rfc822", ["document", "text"], direction, direction === "to");

/** Draws a message the way a mail program shows it. Remote pictures stay out. */
async function drawMail(mail: Mail): Promise<Uint8Array> {
  const page = new DOMParser().parseFromString(writeHTML([mail]), "text/html").body.innerHTML;
  const { xml, bbox } = await svgForeignObjectHandler.normalizeHTML(`<div style="box-sizing:border-box;width:800px;padding:24px;background:#fff;color:#000;font:16px sans-serif;overflow:hidden;overflow-wrap:break-word">${page}</div>`);
  const width = 800, height = Math.ceil(bbox.height);
  if (height > 30_000) throw new Error("The message is too long for one picture. Convert it to HTML instead.");
  return drawSVG(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><foreignObject width="100%" height="100%">${xml}</foreignObject></svg>`);
}

async function convert(file: FileData, mails: Mail[], raw: Uint8Array[] | null, output: { internal: string; extension: string } & any): Promise<FileData | FileData[]> {
  if (output.internal === "html") return result(file, output, writeHTML(mails));
  if (output.internal === "text") return result(file, output, writeText(mails));
  const name = (mail: Mail, i: number) => mails.length === 1 ? getBaseName(file.name) : `${String(i + 1).padStart(String(mails.length).length, "0")} ${subject(mail).replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").slice(0, 80)}`;
  if (output.internal === "eml") return mails.map((mail, i) => ({ name: name(mail, i) + ".eml", bytes: raw?.[i] ?? writeEML(mail) }));
  if (output.internal === "png") {
    if (mails.length > 200) throw new Error("The mailbox has too many messages for pictures (limit: 200). Convert it to HTML instead.");
    const pages: FileData[] = [];
    for (const [i, mail] of mails.entries()) pages.push({ name: name(mail, i) + ".png", bytes: await drawMail(mail) });
    return pages;
  }
  // One folder per message when there are several
  const files = mails.flatMap((mail, i) => {
    const folder = mails.length === 1 ? "" : name(mail, i) + "/";
    return [{ name: folder + "message.html", bytes: encodeText(writeHTML([mail])) }, { name: folder + "message.txt", bytes: encodeText(writeText([mail])) },
      ...mail.attachments.map(a => ({ name: `${folder}attachments/${a.name.replace(/[\\/]/g, "_")}`, bytes: a.data }))];
  });
  return result(file, output, await zip(files));
}

export const emlHandler = defineHandler("eml", [EML("from"), ...targets],
  (file, _input, output) => convert(file, [fromPart(checkEML(file.bytes))], null, output), { maxBytes: 128 * 1024 * 1024 });

export const mailboxHandler = defineHandler("mailbox", [
  format("Outlook Message", "msg", "msg", "application/vnd.ms-outlook", ["document", "text"], "from"),
  format("Mailbox", "mbox", "mbox", "application/mbox", ["document", "text"], "from"),
  EML("to"), ...targets
], (file, input, output) => {
  if (input.internal === "msg") return convert(file, [fromMsg(readCFB(file.bytes))], null, output);
  const raw = splitMbox(file.bytes);
  return convert(file, raw.map(m => fromPart(parseMime(m))), raw, output);
}, { maxBytes: 128 * 1024 * 1024 });
