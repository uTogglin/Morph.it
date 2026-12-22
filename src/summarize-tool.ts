/** Making a text shorter, and getting the text out of files and web pages. The page itself is in pages/summarize. */
import JSZip from "jszip";
import { getCachePref } from "./cached-fetch.ts";
import { settings } from "./settings/store.ts";
import { checkGpu, hasGpu } from "./tts-voices.ts";
import { openPdf } from "./utils/pdfjs.ts";

export const wordsIn = (text: string) => text.split(/\s+/).filter(Boolean).length;

// ── The model ───────────────────────────────────────────────────────────────
/** Download in MB: [on the processor, on the graphics chip], from the file lists of the models */
const DOWNLOAD: Record<string, [number, number]> = {
  "distilbart-6-6": [270, 1080],
  "distilbart-12-6": [340, 1360],
  "bart-large-cnn": [440, 1750],
};
/** What the chosen model downloads the first time, in MB */
export async function modelDownload(): Promise<number> {
  await checkGpu();
  return (DOWNLOAD[settings.sumModel] ?? DOWNLOAD["distilbart-12-6"])[hasGpu() ? 1 : 0];
}

let worker: Worker | null = null;
/** The GPU failed once: the processor is used until the page is loaded again */
let gpuFailed = false;
class GpuError extends Error {}
/** The download failed. The message is for the person. */
export class ConnectionError extends Error {}

/** Settles when the worker is free: a stopped text ends a moment later than its request */
let free: Promise<void> = Promise.resolve();

interface ModelProgress { loaded: number; total: number; downloading: boolean }

async function ask(msg: { type: "load" | "summarize"; [key: string]: unknown }, signal?: AbortSignal, onProgress?: (p: ModelProgress) => void): Promise<any> {
  await free;
  signal?.throwIfAborted();
  const w = worker ??= new Worker(new URL("./summarize-worker.ts", import.meta.url), { type: "module" });
  return new Promise((resolve, reject) => {
    let done!: () => void;
    free = new Promise(resolve => { done = resolve; });
    const end = () => { signal?.removeEventListener("abort", stop); w.onmessage = w.onerror = null; done(); };
    const fail = (err: Error) => {
      end();
      w.terminate();
      if (worker === w) worker = null;
      reject(err);
    };
    // A download ends at once. Later the worker is asked to stop, so that the model stays loaded.
    const stop = () => {
      if (msg.type === "load") { fail(signal!.reason); return; }
      w.postMessage({ type: "cancel" });
      reject(signal!.reason);
    };
    signal?.addEventListener("abort", stop);
    w.onmessage = ({ data }: MessageEvent) => {
      if (data.type === "progress") onProgress?.(data);
      else if (data.type === "error") {
        fail(data.gpuFailed ? new GpuError(data.message)
          : data.network ? new ConnectionError("The download didn’t work. Check your connection, then try again.") : new Error(data.message));
      } else { end(); resolve(data); }
    };
    w.onerror = e => fail(new Error(e.message || "The summary worker failed to start"));
    w.postMessage(msg);
  });
}

// ── Long texts ──────────────────────────────────────────────────────────────
/** The models read 1024 tokens and leave out the rest without a word. This many words and letters stay below that. */
const PART_WORDS = 700, PART_LETTERS = 4000;

const sentencesOf = (text: string) => text.split(/(?<=[.!?]["”’)\]]*)\s+|(?<=[。！？])/).filter(s => s.trim());

/** Cut a text into parts the model can read whole, at the end of a sentence where there is one */
export function splitText(text: string): string[] {
  const parts: string[] = [];
  let part: string[] = [], letters = 0;
  const flush = () => { if (part.length) parts.push(part.join(" ")); part = []; letters = 0; };
  for (const sentence of sentencesOf(text)) {
    let words = sentence.split(/\s+/).filter(Boolean);
    // A sentence without an end, such as a table or a list, or a word as long as a page
    words = words.flatMap(w => w.length > PART_LETTERS ? w.match(new RegExp(`.{1,${PART_LETTERS - 1}}`, "gs"))! : [w]);
    const length = words.reduce((sum, w) => sum + w.length + 1, 0);
    if (part.length + words.length > PART_WORDS || letters + length > PART_LETTERS) flush();
    for (const word of words) {
      if (part.length >= PART_WORDS || letters + word.length + 1 > PART_LETTERS) flush();
      part.push(word);
      letters += word.length + 1;
    }
  }
  flush();
  // A few words at the end are too little for a summary of their own; the part before has room to spare
  if (parts.length > 1 && wordsIn(parts.at(-1)!) < 40) parts.splice(-2, 2, parts.slice(-2).join(" "));
  return parts;
}

/**
 * The models write three or four sentences, whatever the text, and make things up when they have to go on.
 * So a longer summary is made of several: this cuts a text into `count` parts of about the same length.
 */
function splitEvenly(text: string, count: number): string[] {
  const sentences = sentencesOf(text), total = wordsIn(text), parts: string[][] = Array.from({ length: count }, () => []);
  let before = 0;
  for (const sentence of sentences) {
    const words = wordsIn(sentence);
    parts[Math.min(count - 1, Math.floor((before + words / 2) / total * count))].push(sentence.replace(/\s+/g, " "));
    before += words;
  }
  return parts.filter(p => p.length).map(p => p.join(" "));
}
const ONE_SUMMARY = 55;

function partsFor(text: string, limit: number): string[] {
  const whole = splitText(text), wanted = Math.round(limit / ONE_SUMMARY);
  if (whole.length >= wanted) return whole;
  const even = splitEvenly(text, wanted);
  return even.every(p => wordsIn(p) <= PART_WORDS && p.length <= PART_LETTERS) ? even : whole;
}

export type SumProgress = { step: "model" } & ModelProgress | { step: "parts"; done: number; total: number };

/** The models were trained on news with a space before every full stop */
function tidy(summary: string, limit: number): string {
  const text = summary.replace(/\s+/g, " ").replace(/ ([.,!?;:])(?=\s|$)/g, "$1").trim();
  if (!/[\p{L}\p{N}]$/u.test(text)) return text;
  // Cut off in the middle of a sentence when it got too long; otherwise only the full stop is missing
  const end = Math.max(...[". ", "! ", "? "].map(e => text.lastIndexOf(e)));
  return wordsIn(text) >= limit * .85 && end > text.length / 3 ? text.slice(0, end + 1) : `${text}.`;
}

/** A summary of about `limit` words. A text that is short enough comes back as it is. */
export async function summarize(text: string, limit: number, { onProgress, signal }: {
  onProgress?: (progress: SumProgress) => void; signal?: AbortSignal;
} = {}): Promise<string> {
  if (wordsIn(text) <= limit) return text.trim();
  const onGpu = settings.aiDevice !== "wasm" && !gpuFailed;
  try {
    await ask({ type: "load", modelKey: settings.sumModel, forceDevice: onGpu ? undefined : "wasm", cacheModels: getCachePref() === "yes" },
      signal, p => { if (!signal?.aborted) onProgress?.({ step: "model", ...p }); });

    for (let round = 1, rest = text; ; round++) {
      const parts = partsFor(rest, limit), summaries: string[] = [];
      for (const part of parts) {
        onProgress?.({ step: "parts", done: summaries.length, total: parts.length });
        // A part that is short already says what matters
        const words = wordsIn(part), most = Math.max(40, Math.round(limit / Math.min(parts.length, Math.max(1, Math.round(limit / ONE_SUMMARY)))));
        if (words <= 25) { summaries.push(part); continue; }
        const { summary } = await ask({ type: "summarize", text: part, maxLength: Math.round(most * 1.6), minLength: Math.min(Math.round(most * .7), Math.round(words * .6)) }, signal);
        summaries.push(tidy(summary, most * 1.6 / 1.3));
      }
      rest = summaries.join("\n\n");
      // Still too long: the summaries are read as a new text
      if (parts.length === 1 || wordsIn(rest) <= limit * 1.4 || round === 6) return rest;
    }
  } catch (err) {
    if (!(err instanceof GpuError) || !onGpu) throw err;
    console.warn("[Summarize] GPU failed, switching to CPU:", err.message);
    gpuFailed = true;
    return summarize(text, limit, { onProgress, signal });
  }
}

// ── Text from files ─────────────────────────────────────────────────────────
/** What went wrong with a file or a page. The message is for the person. */
export class ReadError extends Error {
  constructor(message: string, readonly why: "scan" | "blocked" | "other" = "other") { super(message); }
}

const PLAIN = /^(txt|md|csv|json|xml|log|yaml|yml|toml|ini|cfg|conf)$/;
const BLOCKS = "address,article,aside,blockquote,dd,div,dl,dt,fieldset,figcaption,figure,footer,form,h1,h2,h3,h4,h5,h6,header,hr,li,main,nav,ol,p,pre,section,table,tr,ul";

/** The text of a web page with its paragraphs. The menus around an article are left out. */
export function textFromHtml(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  if (!doc.body) return "";
  for (const el of doc.querySelectorAll("script, style, noscript, template, svg")) el.remove();
  for (const el of doc.querySelectorAll("br")) el.replaceWith("\n");
  for (const el of doc.querySelectorAll("td, th")) el.append(" ");
  for (const el of doc.querySelectorAll(BLOCKS)) { el.before("\n\n"); el.after("\n\n"); }
  const read = (el: Element) => (el.textContent ?? "").replace(/[^\S\n]+/g, " ").replace(/ ?\n ?/g, "\n").replace(/\n{2,}/g, "\n\n").trim();
  const articles = doc.querySelectorAll("article"), article = articles.length === 1 ? articles[0] : doc.querySelector("main, [role=main]");
  const text = article ? read(article) : "";
  if (wordsIn(text) >= 150) return text;
  const whole = read(doc.body);
  for (const el of doc.querySelectorAll("nav, footer, [role=navigation]")) el.remove();
  const rest = read(doc.body);
  return wordsIn(rest) >= 20 ? rest : whole;
}

async function textFromPdf(bytes: Uint8Array, showPage?: (canvas: HTMLCanvasElement) => void): Promise<string> {
  const pdf = await openPdf(bytes).catch(err => {
    throw new ReadError(err?.name === "PasswordException" ? "This PDF is locked with a password." : "This PDF can’t be read. It may be damaged.");
  });
  try {
    const pages: string[] = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      let text = "", lastY: number | null = null, lastHeight = 0;
      for (const item of (await page.getTextContent()).items as any[]) {
        if (typeof item.str !== "string") continue;
        if (item.str.trim()) {
          const y = item.transform[5], height = item.height || lastHeight;
          // A wide gap between two lines is a new paragraph
          if (lastY !== null && lastY - y > Math.max(height, lastHeight) * 1.9) text += "\n\n";
          lastY = y;
          lastHeight = height;
        }
        text += item.str + " ";
      }
      pages.push(text.replace(/[^\S\n]+/g, " ").replace(/ ?\n ?/g, "\n").trim());
      if (i === 1 && showPage) {
        const size = page.getViewport({ scale: 1 }), canvas = document.createElement("canvas");
        const viewport = page.getViewport({ scale: 720 / size.width });
        canvas.width = viewport.width;
        canvas.height = viewport.height;
        await page.render({ canvas, viewport }).promise.then(() => showPage(canvas), err => console.warn("[Summarize] No picture of the page:", err));
      }
      page.cleanup();
    }
    const text = pages.filter(Boolean).join("\n\n");
    if (!text) throw new ReadError("There is no text in this PDF, only pictures. OCR can read those.", "scan");
    return text;
  } finally {
    void pdf.loadingTask.destroy();
  }
}

async function textFromDocx(bytes: Uint8Array): Promise<string> {
  const xml = await JSZip.loadAsync(bytes).then(zip => zip.file("word/document.xml")?.async("text")).catch(() => undefined);
  if (!xml) throw new ReadError("This Word file can’t be read. It may be damaged.");
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  // One paragraph per w:p. Words are often cut into several w:t.
  const paragraphs = new Map<Element, string>();
  for (const el of doc.querySelectorAll("*")) {
    const add = el.nodeName === "w:t" ? el.textContent : el.nodeName === "w:tab" || el.nodeName === "w:br" ? " " : null;
    if (!add) continue;
    let p = el.parentElement, old = false;
    // Older Word versions get the same text box a second time
    for (let up = p; up; up = up.parentElement) if (up.nodeName === "mc:Fallback") old = true;
    while (p && p.nodeName !== "w:p") p = p.parentElement;
    if (p && !old) paragraphs.set(p, (paragraphs.get(p) ?? "") + add);
  }
  return [...paragraphs.values()].map(t => t.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n\n");
}

/** The text of a file. `showPage` gets a picture of the first page of a PDF. */
export async function readFile(file: File, showPage?: (canvas: HTMLCanvasElement) => void): Promise<string> {
  const ext = file.name.includes(".") ? file.name.split(".").pop()!.toLowerCase() : "";
  const bytes = new Uint8Array(await file.arrayBuffer());
  let text: string;
  if (PLAIN.test(ext) || (!ext && file.type.startsWith("text/"))) text = new TextDecoder().decode(bytes).replace(/\r\n?/g, "\n").trim();
  else if (ext === "html" || ext === "htm") text = textFromHtml(new TextDecoder().decode(bytes));
  else if (ext === "pdf") text = await textFromPdf(bytes, showPage);
  else if (ext === "docx") text = await textFromDocx(bytes);
  else throw new ReadError(`${ext ? `.${ext} files` : "Files like this"} can’t be read here. PDF, Word (.docx), web pages and plain text can.`);
  if (!text) throw new ReadError("There is no text in this file.");
  return text;
}

// ── Text from web pages ─────────────────────────────────────────────────────
/** A web address as people type it, or null */
export function asAddress(text: string): string | null {
  const t = text.trim();
  if (!/^(https?:\/\/|www\.)\S+$/i.test(t)) return null;
  try { return new URL(/^www\./i.test(t) ? `https://${t}` : t).href; } catch { return null; }
}

/** The page is fetched straight from its website. Only with "sumProxy" on, a helper service is asked if that is refused. */
export async function readAddress(url: string, signal?: AbortSignal): Promise<string> {
  const read = async (response: Response) => {
    if (/application\/pdf/i.test(response.headers.get("content-type") ?? "")) return textFromPdf(new Uint8Array(await response.arrayBuffer()));
    return textFromHtml(await response.text());
  };
  const timeout = () => AbortSignal.any([AbortSignal.timeout(20_000), ...(signal ? [signal] : [])]);
  let status = 0, opened = false;
  const attempt = async (address: string, own = false) => {
    try {
      const response = await fetch(address, { signal: timeout() });
      if (!response.ok) { if (own) status = response.status; return ""; }
      const text = await read(response);
      if (own) opened = true;
      return text;
    } catch (err) {
      signal?.throwIfAborted();
      if (err instanceof ReadError) throw err;
      return "";
    }
  };
  let text = await attempt(url, true);
  if (!text && settings.sumProxy) {
    text = await attempt(`https://api.allorigins.win/raw?url=${encodeURIComponent(url)}`)
      || await attempt(`https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(url)}`);
  }
  if (text) return text;
  if (!navigator.onLine) throw new ReadError("You are offline. Connect to the internet, then try again.");
  if (opened) throw new ReadError("There is no text on this page. It may only appear after the page has started.");
  if (status === 404 || status === 410) throw new ReadError("The website says that this page doesn’t exist. Check the address.");
  throw new ReadError(settings.sumProxy ? "The helper service couldn’t get this page either." : "", "blocked");
}
