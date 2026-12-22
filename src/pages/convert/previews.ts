/**
 * What the slides show of a file: a small copy of a picture, a frame of a video, the shape of a sound, the first
 * words of a document. Made one after the other when a slide is seen, from as little of the file as possible.
 */
import { escapeHtml } from "../../app/files.ts";
import { html } from "../../ui/kit.ts";
import { icon } from "./icons.ts";
import type { Tab } from "./names.ts";
import { endingOf } from "./results.ts";

export type Preview = { url?: string; length?: string } & (
  | { type: "picture" | "film" } | { type: "sound"; bars?: number[] } | { type: "paper"; title: string; text: string }
  | { type: "code"; text: string } | { type: "font"; family: string } | { type: "plain" });

interface Entry { width: number; promise: Promise<Preview>; ready?: Preview; font?: FontFace; gone?: boolean; urls: string[] }
const entries = new WeakMap<File, Entry>();

const MB = 1024 * 1024;
const LIMIT = { picture: 80 * MB, svg: 4 * MB, zip: 15 * MB, pdf: 30 * MB, font: 8 * MB, sound: 8 * MB };

// ── One after the other, those on the table first ──
const queue: { run: () => Promise<void>; urgent: boolean }[] = [];
let running = 0;
function start() {
  while (running < 2 && queue.length) {
    const at = queue.findIndex(t => t.urgent);
    const [task] = queue.splice(Math.max(at, 0), 1);
    running++;
    void task.run().finally(() => { running--; start(); });
  }
}

export const readyPreview = (file: File) => entries.get(file)?.ready;

/** @param width How wide it is shown, in pixels of the screen */
export function getPreview(file: File, tab: Tab, width: number, urgent: boolean): Promise<Preview> {
  const old = entries.get(file);
  if (old && (old.width >= width || (old.ready && !["picture", "film"].includes(old.ready.type)))) return old.promise;
  // A smaller copy may still be in use somewhere
  const entry: Entry = { width, promise: null!, urls: old?.urls ?? [] };
  entry.promise = new Promise(resolve => {
    queue.push({ urgent, run: async () => {
      let made: Preview = { type: "plain" };
      if (!entry.gone) {
        try { made = await make(file, tab, width, entry); }
        catch { /* not every file has something to show */ }
      }
      if (made.url) entry.urls.push(made.url);
      if (entry.gone) {
        for (const url of entry.urls) URL.revokeObjectURL(url);
        made = { type: "plain" };
      }
      entry.ready = made;
      resolve(made);
    } });
  });
  entries.set(file, entry);
  start();
  return entry.promise;
}

export function forget(file: File) {
  const entry = entries.get(file);
  if (!entry) return;
  entry.gone = true;
  for (const url of entry.urls) URL.revokeObjectURL(url);
  if (entry.font) document.fonts.delete(entry.font);
  entries.delete(file);
}

function make(file: File, tab: Tab, width: number, entry: Entry): Promise<Preview> {
  const ending = endingOf(file.name);
  if (ending === "svg" || file.type === "image/svg+xml") return Promise.resolve(file.size > LIMIT.svg ? { type: "plain" }
    : { type: "picture", url: URL.createObjectURL(file.type ? file : new Blob([file], { type: "image/svg+xml" })) });
  if (ending === "pdf") return pdf(file, width);
  if (/^(docx|docm|odt|pptx)$/.test(ending)) return office(file, ending);
  if (/^(ttf|otf|woff2?)$/.test(ending)) return font(file, entry);
  if (tab === "pic") return picture(file, width);
  if (tab === "vid") return film(file, width);
  if (tab === "snd") return sound(file);
  if (tab === "doc") return paper(file, ending);
  if (tab === "code") return code(file);
  return Promise.resolve({ type: "plain" });
}

async function urlOf(source: ImageBitmap | HTMLVideoElement | HTMLCanvasElement, w: number, h: number, width: number): Promise<string> {
  const scale = Math.min(1, Math.max(width / w, width * .75 / h));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const context = canvas.getContext("2d")!;
  context.imageSmoothingQuality = "high";
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/webp", .86));
  if (!blob) throw new Error("empty picture");
  return URL.createObjectURL(blob);
}

async function picture(file: File, width: number): Promise<Preview> {
  if (file.size > LIMIT.picture) return { type: "plain" };
  // Big ones are made small while they are read
  const open = (blob: Blob) => createImageBitmap(blob, blob.size > 1.5 * MB ? { resizeWidth: Math.round(width * 1.5), resizeQuality: "medium" } : undefined);
  const bitmap = await open(file).catch(() => fromInside(file, open));
  if (!bitmap) return { type: "plain" };
  try { return { type: "picture", url: await urlOf(bitmap, bitmap.width, bitmap.height, width) }; }
  finally { bitmap.close(); }
}

/** Camera files and Photoshop files carry a small JPEG, which browsers can show */
async function fromInside(file: File, open: (blob: Blob) => Promise<ImageBitmap>): Promise<ImageBitmap | null> {
  if (/^(heic|heif|tiff?|jxl)$/.test(endingOf(file.name))) return null;
  const bytes = new Uint8Array(await file.slice(0, 6 * MB).arrayBuffer());
  let best: ImageBitmap | null = null;
  for (let i = 0, tries = 0; i < bytes.length - 3 && tries < 4; i++) {
    if (bytes[i] !== 0xff || bytes[i + 1] !== 0xd8 || bytes[i + 2] !== 0xff) continue;
    tries++;
    const found = await open(file.slice(i, i + 12 * MB)).catch(() => null);
    if (!found) continue;
    if (best && best.width >= found.width) { found.close(); continue; }
    best?.close();
    best = found;
    if (best.width >= 600) break;
  }
  return best;
}

const clock = (seconds: number) => {
  const s = Math.round(seconds), two = (n: number) => String(n).padStart(2, "0");
  return s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`;
};

async function film(file: File, width: number): Promise<Preview> {
  const video = document.createElement("video"), source = URL.createObjectURL(file);
  video.muted = true;
  video.preload = "auto";
  const event = (name: string) => new Promise<void>((resolve, reject) => {
    video.addEventListener(name, () => resolve(), { once: true });
    video.addEventListener("error", () => reject(new Error("not playable here")), { once: true });
    setTimeout(() => reject(new Error("too slow")), 6000);
  });
  let length: string | undefined;
  try {
    const known = event("loadeddata");
    video.src = source;
    await known;
    if (Number.isFinite(video.duration)) length = clock(video.duration);
    const there = event("seeked");
    video.currentTime = Number.isFinite(video.duration) ? Math.min(video.duration * .15, 5) : 0;
    await there;
    if (!video.videoWidth) return { type: "film", length };
    return { type: "film", length, url: await urlOf(video, video.videoWidth, video.videoHeight, width) };
  } catch {
    return { type: "film", length };
  } finally {
    video.removeAttribute("src");
    video.load();
    URL.revokeObjectURL(source);
  }
}

const BARS = 26;
async function sound(file: File): Promise<Preview> {
  const context = new OfflineAudioContext(1, 1, 8000);
  const read = async (blob: Blob) => context.decodeAudioData(await blob.arrayBuffer());
  const start = /^(wav|aiff?)$/.test(endingOf(file.name)) ? 3 * MB : .5 * MB;
  let audio = await read(file.slice(0, start)).catch(() => null);
  if (!audio && file.size > start && file.size <= LIMIT.sound) audio = await read(file).catch(() => null);
  if (!audio) return { type: "sound" };
  const data = audio.getChannelData(0), step = Math.max(1, Math.floor(data.length / BARS));
  const bars = Array.from({ length: BARS }, (_, bar) => {
    let sum = 0;
    for (let i = bar * step; i < (bar + 1) * step; i++) sum += (data[i] ?? 0) ** 2;
    return Math.sqrt(sum / step);
  });
  const top = Math.max(...bars);
  return { type: "sound", bars: top > 0 ? bars.map(b => b / top) : undefined };
}

const tidy = (text: string) => text.replace(/\s+/g, " ").trim();
function page(lines: string[]): Preview {
  const [first = "", ...rest] = lines.map(tidy).filter(Boolean);
  if (!first) return { type: "plain" };
  return first.length <= 70 ? { type: "paper", title: first, text: rest.join(" ").slice(0, 500) }
    : { type: "paper", title: "", text: [first, ...rest].join(" ").slice(0, 560) };
}

async function office(file: File, ending: string): Promise<Preview> {
  if (file.size > LIMIT.zip) return { type: "plain" };
  const { default: JSZip } = await import("jszip");
  const zip = await JSZip.loadAsync(file);
  const [name, paragraph, words] = ending === "odt" ? ["content.xml", /<text:(?:p|h)[ >].*?<\/text:(?:p|h)>/gs, null]
    : ending === "pptx" ? ["ppt/slides/slide1.xml", /<a:p[ >].*?<\/a:p>/gs, /<a:t[^>]*>([^<]*)/g]
    : ["word/document.xml", /<w:p[ >].*?<\/w:p>/gs, /<w:t(?: [^>]*)?>([^<]*)/g];
  const xml = (await zip.file(name as string)?.async("string"))?.slice(0, 200_000) ?? "";
  const plain = (text: string) => new DOMParser().parseFromString(text, "text/html").body.textContent ?? "";
  return page([...xml.matchAll(paragraph as RegExp)].slice(0, 14)
    .map(([p]) => plain(words ? [...p.matchAll(words as RegExp)].map(m => m[1]).join("") : p.replace(/<[^>]+>/g, " "))));
}

const textOf = async (file: File, bytes: number) => {
  const start = new Uint8Array(await file.slice(0, bytes).arrayBuffer());
  const wide = start[0] === 0xff && start[1] === 0xfe ? "utf-16le" : start[0] === 0xfe && start[1] === 0xff ? "utf-16be" : "";
  if (!wide && start.includes(0)) return ""; // not a text
  return new TextDecoder(wide || "utf-8").decode(start);
};

async function paper(file: File, ending: string): Promise<Preview> {
  let text = await textOf(file, /^(html?|xhtml)$/.test(ending) ? 40_000 : 4000);
  if (/^(html?|xhtml)$/.test(ending)) {
    const doc = new DOMParser().parseFromString(text, "text/html");
    for (const el of doc.querySelectorAll("script, style, noscript, template")) el.remove();
    return page([doc.title, ...[...doc.querySelectorAll("h1, h2, h3, p, li, td")].slice(0, 20).map(el => el.textContent ?? "").filter(t => tidy(t) !== tidy(doc.title))]);
  }
  if (ending === "rtf") text = text.replace(/\{\\(?:fonttbl|colortbl|stylesheet|info|\*)[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/g, "").replace(/\\par\b/g, "\n").replace(/\\'[0-9a-f]{2}|\\[a-z]+-?\d* ?|[{}]/gi, "");
  else if (/^(md|markdown|mkd)$/.test(ending)) text = text.replace(/^---\n.*?\n---/s, "").replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/^\s*[#>*+-]+\s*|[*_`~]{1,3}/gm, "");
  return page(text.split("\n").slice(0, 40));
}

async function code(file: File): Promise<Preview> {
  const text = (await textOf(file, 1500)).replace(/^\uFEFF/, "").replace(/\t/g, "  ");
  return text.trim() ? { type: "code", text: text.split("\n").slice(0, 22).map(l => l.slice(0, 80)).join("\n") } : { type: "plain" };
}

async function pdf(file: File, width: number): Promise<Preview> {
  if (file.size > LIMIT.pdf) return { type: "plain" };
  const { openPdf } = await import("../../utils/pdfjs.ts");
  const doc = await openPdf(new Uint8Array(await file.arrayBuffer()));
  try {
    const first = await doc.getPage(1), size = first.getViewport({ scale: 1 });
    const viewport = first.getViewport({ scale: width / size.width }), canvas = document.createElement("canvas");
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.min(Math.round(viewport.height), Math.round(width * 1.6));
    await first.render({ canvas, viewport }).promise;
    return { type: "picture", url: await urlOf(canvas, canvas.width, canvas.height, width) };
  } finally {
    void doc.loadingTask.destroy();
  }
}

let fonts = 0;
async function font(file: File, entry: Entry): Promise<Preview> {
  if (file.size > LIMIT.font) return { type: "plain" };
  const family = `cv-font-${++fonts}`, face = new FontFace(family, await file.arrayBuffer());
  await face.load();
  if (entry.gone) return { type: "plain" };
  document.fonts.add(entry.font = face);
  return { type: "font", family };
}

// ── The picture in the slide ──

const wave = (bars: number[]) => `<svg viewBox="0 0 160 80" preserveAspectRatio="none" fill="currentColor" aria-hidden="true">${bars.map((b, i) => {
  const h = 5 + 75 * b, w = 160 / bars.length;
  return `<rect x="${(i * w + w * .22).toFixed(1)}" y="${((80 - h) / 2).toFixed(1)}" width="${(w * .56).toFixed(1)}" height="${h.toFixed(1)}" rx="${(w * .28).toFixed(1)}"/>`;
}).join("")}</svg>`;

/** `preview` is missing while it is being made */
export function drawPreview(preview: Preview | undefined, name: string, tab: Tab): HTMLElement {
  const ending = escapeHtml(endingOf(name).slice(0, 6).toUpperCase() || "?");
  if (preview?.type === "picture") return html(`<img src="${preview.url}" alt="" draggable="false">`);
  if (preview?.type === "film" || (!preview && tab === "vid")) {
    return html(`<div class="win film">${preview?.url ? `<img src="${preview.url}" alt="" draggable="false">` : `<div class="blank">${icon("video")}</div>`}${
      preview?.length ? `<b class="len">${preview.length}</b>` : ""}</div>`);
  }
  if (preview?.type === "sound" || tab === "snd") {
    return html(`<div class="win snd">${preview?.type === "sound" && preview.bars ? wave(preview.bars) : icon("music")}</div>`);
  }
  if (preview?.type === "paper") return html(`<div class="win pap"><div>${preview.title ? `<b>${escapeHtml(preview.title)}</b>` : ""}<p>${escapeHtml(preview.text)}</p></div></div>`);
  if (preview?.type === "code") return html(`<div class="win cod"><pre>${escapeHtml(preview.text)}</pre></div>`);
  if (preview?.type === "font") return html(`<div class="win typ" style="font-family:${preview.family}">Aa</div>`);
  return html(`<div class="win ext">${preview ? icon(tab === "pic" ? "image" : tab === "doc" ? "text" : "file") + `<b>${ending}</b>` : ""}</div>`);
}

/** The light that a slide throws on the table */
export const lightOf = (preview: Preview | undefined, tab: Tab) =>
  preview?.url ? `url(${preview.url})` : tab === "snd" ? "var(--snd2)" : tab === "doc" ? "#dcd8e4" : "#55555c";
