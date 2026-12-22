import CommonFormats from "src/CommonFormats.ts";
import type { FileData } from "../../FormatHandler.ts";
import { cleanHTML } from "./mail.ts";
import { decodeCharset, leaves, parseMime, toBase64, type MimePart } from "./mime.ts";
import { defineHandler, encodeText, format, result, safePath, zip } from "./util.ts";

/** Saved web pages: MHTML to one HTML file (#461) or an unpacked folder (#726). */

const extensions: Record<string, string> = { "text/html": "html", "text/css": "css", "image/jpeg": "jpg", "image/svg+xml": "svg", "image/x-icon": "ico", "font/woff2": "woff2", "font/woff": "woff", "text/javascript": "js", "application/javascript": "js" };

export default defineHandler("mhtml", [
  format("Web Page Archive", "mhtml", "mhtml", "multipart/related", ["document", "archive"], "from"),
  format("Web Page Archive", "mht", "mht", "multipart/related", ["document", "archive"], "from", false, "mhtml"),
  CommonFormats.HTML.supported("html", false, true, true),
  CommonFormats.ZIP.supported("zip", false, true, true)
], async (file, _input, output) => {
  const root = parseMime(file.bytes), parts = leaves(root).filter(p => p.type && p.body.length);
  const main = parts.find(p => p.type === "text/html" || p.type === "application/xhtml+xml");
  if (!main || !root.headers.has("content-type") && !root.headers.has("mime-version")) throw new Error("This file has no saved web page in it.");
  const location = (part: MimePart) => (part.headers.get("content-location") ?? "").trim();
  const byURL = new Map<string, MimePart>();
  for (const part of parts) {
    if (location(part)) byURL.set(location(part).split("#")[0], part);
    const id = (part.headers.get("content-id") ?? "").trim().replace(/^<|>$/g, "");
    if (id) byURL.set("cid:" + id, part);
  }
  const find = (reference: string, base: string): MimePart | undefined => {
    const clean = reference.trim().split("#")[0];
    if (!clean || /^data:/i.test(clean)) return;
    let url = clean;
    try { url = new URL(clean, base || undefined).href; } catch { /* not a full address */ }
    return byURL.get(clean) ?? byURL.get(url) ?? byURL.get(decodeURI(url.replace(/%(?![0-9a-f]{2})/gi, "%25")));
  };

  // Unpacked: the page next to its files, in folders that follow their addresses
  const unpack = output.internal === "zip", names = new Map<MimePart, string>();
  if (unpack) {
    const used = new Set<string>(["index.html"]);
    names.set(main, "index.html");
    for (const part of parts) {
      if (part === main) continue;
      let path = location(part);
      try { const url = new URL(path); path = url.protocol.startsWith("http") ? url.hostname + url.pathname : url.pathname; } catch { /* keep */ }
      try { path = decodeURIComponent(path); } catch { /* keep */ }
      path = safePath(path || `file-${names.size}`).slice(-150);
      const extension = extensions[part.type] ?? part.type.match(/^(?:image|audio|video|font)\/([a-z0-9]+)$/)?.[1];
      if (extension && !path.toLowerCase().endsWith("." + extension) && !(extension === "jpg" && /\.jpeg$/i.test(path))) path += "." + extension;
      let name = path;
      for (let i = 2; used.has(name.toLowerCase()); i++) name = path.replace(/(\.[^./]*)?$/, `-${i}$1`);
      used.add(name.toLowerCase());
      names.set(part, name);
    }
  }

  let total = 0;
  const done = new Map<MimePart, string | null>();
  /** Address to use for a part: a relative path in a folder, otherwise a data URL. */
  const address = (part: MimePart, from: MimePart): string | null => {
    if (unpack) {
      const up = names.get(from)!.split("/").length - 1;
      return "../".repeat(up) + names.get(part)!.split("/").map(encodeURIComponent).join("/");
    }
    if (!done.has(part)) {
      done.set(part, null); // files that include each other end here
      const bytes = part.type === "text/css" ? encodeText(css(decodeCharset(part.body, part.params.charset), part)) : part.type === "text/html" ? encodeText(html(part)) : part.body;
      done.set(part, `data:${part.type.replace(/[^\w/.+-]/g, "")};base64,${toBase64(bytes)}`);
    }
    const value = done.get(part)!;
    total += value?.length ?? 0;
    if (total > 400 * 1024 * 1024) throw new Error("The page is too large for one HTML file. Convert it to ZIP instead.");
    return value;
  };
  const css = (text: string, from: MimePart, base = location(from)): string => text
    .replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]*))\s*\)/gi, (all, a, b, c) => {
      const part = find(a ?? b ?? c ?? "", base), url = part && address(part, from);
      return url ? `url("${url}")` : all;
    })
    .replace(/@import\s+(?:"([^"]*)"|'([^']*)')/gi, (all, a, b) => {
      const part = find(a ?? b, base), url = part && address(part, from);
      return url ? `@import url("${url}")` : all;
    });
  const html = (from: MimePart): string => {
    const doc = new DOMParser().parseFromString(decodeCharset(from.body, from.params.charset), "text/html");
    let base = location(from);
    const declared = doc.querySelector("base[href]")?.getAttribute("href");
    if (declared) try { base = new URL(declared, base || undefined).href; } catch { /* keep */ }
    // Frames come back below, from the archive only
    const frames = [...doc.querySelectorAll("iframe[src],frame[src]")].map(frame => ({ frame, part: find(frame.getAttribute("src")!, base), next: document.createComment("") }));
    for (const f of frames) f.frame.replaceWith(f.next);
    cleanHTML(doc);
    for (const { frame, part, next } of frames) {
      const url = part && part !== from ? address(part, from) : null;
      if (!url) continue;
      for (const { name } of [...frame.attributes]) if (/^on|^srcdoc$/i.test(name)) frame.removeAttribute(name);
      frame.setAttribute("src", url);
      next.replaceWith(frame);
    }
    for (const element of doc.querySelectorAll("[src],[href],[poster],[background],[srcset],[style]")) {
      if (/^i?frame$/i.test(element.tagName)) continue;
      for (const name of ["src", "href", "poster", "background"]) {
        const value = element.getAttribute(name);
        if (value === null || name === "href" && /^(a|area)$/i.test(element.tagName) && !unpack) continue;
        const part = find(value, base), url = part && part !== from ? address(part, from) : null;
        if (url) element.setAttribute(name, url);
      }
      const set = element.getAttribute("srcset");
      if (set && !/data:/i.test(set)) element.setAttribute("srcset", set.split(/,\s+/).map(item => {
        const [ref, ...size] = item.trim().split(/\s+/), part = find(ref, base), url = part && address(part, from);
        return url ? [url, ...size].join(" ") : item;
      }).join(", "));
      const style = element.getAttribute("style");
      if (style?.includes("url(")) element.setAttribute("style", css(style, from, base));
    }
    for (const style of doc.querySelectorAll("style")) style.textContent = css(style.textContent ?? "", from, base);
    doc.querySelectorAll("meta[charset]").forEach(e => e.remove());
    const meta = doc.createElement("meta");
    meta.setAttribute("charset", "utf-8");
    doc.head.prepend(meta);
    return "<!DOCTYPE html>\n" + doc.documentElement.outerHTML;
  };

  if (!unpack) return result(file, output, html(main));
  const files: FileData[] = parts.map(part => ({
    name: names.get(part)!,
    bytes: part.type === "text/html" ? encodeText(html(part)) : part.type === "text/css" ? encodeText(css(decodeCharset(part.body, part.params.charset), part)) : part.body
  }));
  return result(file, output, await zip(files));
}, { maxBytes: 256 * 1024 * 1024 });
