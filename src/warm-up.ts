/**
 * Starts loading the engine of a conversion once both formats are chosen, so there is
 * less to wait for after pressing Convert. Nothing depends on it: if it fails, the
 * conversion loads the engine itself.
 */
import { cdnUrlPreload } from "./cdn.ts";
import type { ConvertPathNode, FileFormat, FormatHandler } from "./FormatHandler.ts";

/** Wait this long after a click, for people who are still looking around. */
const PAUSE_MS = 400;
/** Give up on finding the route after this long. */
const SEARCH_MS = 200;

let timer: ReturnType<typeof setTimeout> | undefined;
/** The current plan. Older ones stop at their next step. */
let current: symbol | null = null;
let searching = false;
/** Handlers that were started here. Each gets one go. */
const started = new Set<FormatHandler>();

/** Not on slow connections, or for people who asked to save data. */
function mayDownload(): boolean {
  if (navigator.onLine === false || matchMedia("(prefers-reduced-data: reduce)").matches) return false;
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean, effectiveType?: string } }).connection;
  return !connection?.saveData && !/^(slow-)?2g$|^3g$/.test(connection?.effectiveType ?? "");
}

/** Whether a pair that the browser's own codecs cover will most likely end up with FFmpeg anyway. */
function needsFFmpeg(from: FileFormat, to: FileFormat): boolean {
  if (typeof VideoEncoder === "undefined" || typeof AudioEncoder === "undefined") return true;
  if (!/^(video\/(mp4|x-m4v|quicktime|3gpp2?|x-matroska|webm|mp2t)|audio\/(mp4|mpeg|wav|ogg|opus|flac|aac))$/.test(from.mime)) return true;
  // These can be encoded. Other sound is only copied, e.g. Vorbis within an Ogg file
  if (to.mime.startsWith("audio/") && !["aac", "opus", "wav", "qta"].includes(to.format)) {
    return !/^audio\/(ogg|opus)$/.test(from.mime) || !["ogg", "oga"].includes(to.format);
  }
  return false;
}

async function findHandlers(
  from: ConvertPathNode, to: ConvertPathNode, simpleMode: boolean,
  handlers: FormatHandler[], canTryWebCodecs: (from: ConvertPathNode, to: ConvertPathNode) => Promise<boolean>
): Promise<FormatHandler[]> {
  // This check also loads those codecs
  if (await canTryWebCodecs(from, to)) return needsFFmpeg(from.format, to.format) ? handlers.filter(h => h.name === "FFmpeg") : [];

  const graph = window.traversionGraph;
  const limit = setTimeout(() => graph.abortSearch(), SEARCH_MS);
  searching = true;
  try {
    for await (const path of graph.searchPath(from, to)) {
      if (simpleMode || path.at(-1)?.handler.name === to.handler.name) return path.slice(1).map(node => node.handler);
    }
  } finally {
    clearTimeout(limit);
    searching = false;
  }
  return [];
}

/** FFmpeg knows its formats without its engine, which each conversion then takes from the browser's cache */
async function downloadFFmpeg() {
  const script = await cdnUrlPreload("ffmpegCore");
  await Promise.all([script, script.replace(/\.js$/, ".wasm")].map(url => fetch(url).then(r => r.arrayBuffer())));
}

/** Whether something is loading that nobody is waiting for yet. */
export const isWarmingUp = () => current !== null;

/** Stop planning, when Convert is pressed or the choice changes. A download that already runs goes on. */
export function cancelWarmUp() {
  clearTimeout(timer);
  current = null;
  if (searching) window.traversionGraph.abortSearch();
}

export function planWarmUp(...[from, to, ...rest]: Parameters<typeof findHandlers>) {
  cancelWarmUp();
  if (from.format.mime === to.format.mime && from.format.format === to.format.format) return;
  if (!mayDownload()) return;
  timer = setTimeout(async () => {
    const plan = current = Symbol();
    try {
      for (const handler of await findHandlers(from, to, ...rest)) {
        if (current !== plan) return;
        if ((handler.ready && handler.name !== "FFmpeg") || started.has(handler)) continue;
        started.add(handler);
        if (!handler.ready) await handler.init();
        // As a conversion does, in case the list came from an older cache.json
        if (handler.ready && handler.supportedFormats) window.supportedFormatCache.set(handler.name, handler.supportedFormats);
        if (handler.name === "FFmpeg") await downloadFFmpeg();
      }
    } catch (e) {
      console.log("Could not load the engine early:", e);
    } finally {
      if (current === plan) current = null;
    }
  }, PAUSE_MS);
}
