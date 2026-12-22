import { decodeText, fromLatin1, latin1 } from "./util.ts";

/** A small reader for MIME messages (RFC 2045 to 2047, 2231), shared by e-mail and MHTML. */
export interface MimePart {
  headers: Map<string, string>;
  type: string;
  params: Record<string, string>;
  /** Decoded body. Empty for multipart parts. */
  body: Uint8Array;
  parts: MimePart[];
}

const MAX_DEPTH = 20, MAX_PARTS = 20_000;

export function decodeCharset(bytes: Uint8Array, charset?: string): string {
  if (!charset || /^(utf-?8|us-ascii)$/i.test(charset)) return decodeText(bytes);
  try {
    return new TextDecoder(charset.toLowerCase().replace(/^cp-?(\d+)$/, "windows-$1")).decode(bytes);
  } catch {
    return decodeText(bytes);
  }
}

export function fromBase64(text: string): Uint8Array {
  const clean = text.replace(/[^A-Za-z0-9+/]/g, "");
  return fromLatin1(atob(clean.slice(0, clean.length - (clean.length % 4 === 1 ? 1 : 0))));
}
export function toBase64(bytes: Uint8Array): string { return btoa(latin1(bytes)); }

function fromQuotedPrintable(text: string): Uint8Array {
  return fromLatin1(text.replace(/[ \t]+(?=\r?\n|$)/g, "").replace(/=\r?\n/g, "").replace(/=([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))));
}

/** Decodes =?charset?B?...?= words in a header. */
export function decodeWords(value: string): string {
  const joined = value.replace(/(\?=)\s+(?==\?)/g, "$1");
  // Neighbouring words with one charset may split a character between them
  const text = joined.replace(/(?:=\?[^?\s]+\?[BbQq]\?[^?]*\?=)+/g, run => {
    let out = "", pending: number[] = [], charset = "";
    const flush = () => { if (pending.length) out += decodeCharset(Uint8Array.from(pending), charset); pending = []; };
    for (const [, set, kind, data] of run.matchAll(/=\?([^?\s]+)\?([BbQq])\?([^?]*)\?=/g)) {
      const name = set.split("*")[0];
      if (name !== charset) { flush(); charset = name; }
      for (const byte of kind.toUpperCase() === "B" ? fromBase64(data) : fromQuotedPrintable(data.replace(/_/g, " ").replace(/ $/, "=20"))) pending.push(byte);
    }
    flush();
    return out;
  });
  return /[\u0080-\u00ff]/.test(text) && !/[^\u0000-\u00ff]/.test(text) ? decodeText(fromLatin1(text)) : text;
}

/** Splits `value; a=b; c="d"` and joins RFC 2231 pieces. */
export function headerParams(header: string): { value: string; params: Record<string, string> } {
  const params: Record<string, string> = {}, pieces: Record<string, string[]> = {}, charsets: Record<string, string> = {};
  for (const m of header.matchAll(/;\s*([^\s=;]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]*))/g)) {
    let name = m[1].toLowerCase(), value = m[2] !== undefined ? m[2].replace(/\\(.)/g, "$1") : m[3].trim();
    const star = name.match(/^([^*]+)(?:\*(\d+))?(\*)?$/);
    if (star && (star[2] || star[3])) {
      name = star[1];
      if (star[3]) {
        const parts = value.split("'");
        if (parts.length > 2) { charsets[name] = parts[0]; value = parts.slice(2).join("'"); }
        value = value.replace(/%([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
      }
      (pieces[name] ??= [])[Math.min(+(star[2] ?? 0), 999)] = value;
    } else params[name] ??= decodeWords(value);
  }
  for (const name in pieces) params[name] = decodeCharset(fromLatin1(pieces[name].join("")), charsets[name]);
  return { value: header.split(";")[0].trim(), params };
}

export function parseMime(bytes: Uint8Array): MimePart {
  let count = 0;
  const parse = (raw: string, depth: number): MimePart => {
    if (++count > MAX_PARTS) throw new Error("The message has too many parts.");
    const split = raw.match(/\r?\n\r?\n/);
    const head = /^\r?\n/.test(raw) ? "" : split ? raw.slice(0, split.index) : raw;
    const rest = /^\r?\n/.test(raw) ? raw.replace(/^\r?\n/, "") : split ? raw.slice(split.index! + split[0].length) : "";
    const headers = new Map<string, string>();
    for (const line of head.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
      const m = line.match(/^([!-9;-~]+)\s*:\s*(.*)$/);
      if (m && !headers.has(m[1].toLowerCase())) headers.set(m[1].toLowerCase(), m[2]);
    }
    const { value, params } = headerParams(headers.get("content-type") ?? "text/plain");
    const part: MimePart = { headers, type: value.toLowerCase(), params, body: new Uint8Array(0), parts: [] };
    if (part.type.startsWith("multipart/") && params.boundary && depth < MAX_DEPTH) {
      const marker = "--" + params.boundary;
      let at = rest.startsWith(marker) ? 0 : rest.indexOf("\n" + marker) + 1;
      if (at === 0 && !rest.startsWith(marker)) return part;
      for (;;) {
        const from = rest.indexOf("\n", at);
        if (from < 0 || rest.startsWith("--", at + marker.length)) break;
        const next = rest.indexOf("\n" + marker, from);
        part.parts.push(parse(rest.slice(from + 1, next < 0 ? undefined : next).replace(/\r$/, ""), depth + 1));
        if (next < 0) break;
        at = next + 1;
      }
      return part;
    }
    const encoding = (headers.get("content-transfer-encoding") ?? "").trim().toLowerCase();
    part.body = encoding === "base64" ? fromBase64(rest) : encoding === "quoted-printable" ? fromQuotedPrintable(rest) : fromLatin1(rest);
    return part;
  };
  return parse(latin1(bytes), 0);
}

export const leaves = (part: MimePart): MimePart[] => part.parts.length ? part.parts.flatMap(leaves) : [part];
