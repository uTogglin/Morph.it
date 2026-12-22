/** The formats and the tools behind them: loaded once, listed by tab, searched. */
import { type DeadRoute, TraversionGraph } from "../../TraversionGraph.js";
import handlers from "../../handlers";
import { checkFFmpegCache, withFFmpegCacheKey } from "../../handlers/ffmpeg-cache.ts";
import requestedHandlers from "../../handlers/requested/index.ts";
import { onSetting, settings } from "../../settings/store.ts";
import { sortFormatCache } from "../../utils/handler-order.ts";
import { allOptions, inputKey, type Option } from "./inputs.ts";
import { aboutOf, fullName, rankOf, shortName, tabsOf, type Tab } from "./names.ts";

window.supportedFormatCache = new Map();
window.traversionGraph = new TraversionGraph();

window.printSupportedFormatCache = () => {
  const entries = [];
  for (const entry of window.supportedFormatCache) {
    entries.push(withFFmpegCacheKey(entry));
  }
  return JSON.stringify(entries, null, 2);
};

/** What can be chosen: one entry per format, or in advanced mode one per format and tool */
let outputs: Option[] = [];
let inputs: Option[] = [];

export const getOutputs = () => outputs;
export const getInputs = () => inputs;

export async function buildOptionList() {
  // Parallel init: initialize all uncached handlers concurrently
  const uninitializedHandlers = handlers.filter(h => !window.supportedFormatCache.has(h.name));
  if (uninitializedHandlers.length > 0) {
    await Promise.all(uninitializedHandlers.map(async (handler) => {
      console.warn(`Cache miss for formats of handler "${handler.name}".`);
      try {
        await handler.init();
        if (handler.supportedFormats) {
          window.supportedFormatCache.set(handler.name, handler.supportedFormats);
          console.info(`Updated supported format cache for "${handler.name}".`);
        }
      } catch (e) {
        console.warn(`Handler "${handler.name}" init failed:`, e);
      }
    }));
  }
  allOptions.length = 0;
  outputs = [];
  inputs = [];
  window.supportedFormatCache = sortFormatCache(window.supportedFormatCache, handlers, requestedHandlers);

  const seenInputs = new Set<string>(), seenOutputs = new Set<string>();
  const isSimple = settings.formatList === "simple";
  for (const handler of handlers) {
    const supportedFormats = window.supportedFormatCache.get(handler.name);
    if (!supportedFormats) {
      console.warn(`Handler "${handler.name}" doesn't support any formats.`);
      continue;
    }
    for (const format of supportedFormats) {
      if (!format.mime) continue;
      const option = { format, handler }, key = inputKey(option);
      allOptions.push(option);
      if (format.from && !(isSimple && seenInputs.has(key))) { seenInputs.add(key); inputs.push(option); }
      if (format.to && !(isSimple && seenOutputs.has(key))) { seenOutputs.add(key); outputs.push(option); }
    }
  }
  window.traversionGraph.init(window.supportedFormatCache, handlers, false, _deadRoutes);
}

/** The output formats of a tab, the best known ones first */
export function outputsOf(tab: Tab): Option[] {
  const place = (o: Option) => rankOf(o.format, tab);
  return outputs.filter(o => tabsOf(o.format).includes(tab)).sort((a, b) =>
    (place(a) === place(b) ? 0 : place(a) - place(b)) || shortName(a.format).localeCompare(shortName(b.format)));
}

/** Formats that fit the words: those that begin with them first, then those of the tab */
export function search(list: Option[], words: string, tab?: Tab): Option[] {
  const q = words.trim().replace(/^\*?\./, "").toLowerCase();
  if (!q) return [];
  const score = ({ format }: Option) => {
    const names = [shortName(format), format.format, format.extension ?? ""].map(n => n.toLowerCase());
    if (names.includes(q)) return 0;
    if (names.some(n => n.startsWith(q))) return 1;
    if (names.some(n => n.includes(q))) return 2;
    return `${fullName(format)} ${format.name} ${aboutOf(format)} ${format.mime}`.toLowerCase().includes(q) ? 3 : -1;
  };
  return list.map((option, i) => ({ option, i, score: score(option), other: tab && tabsOf(option.format).includes(tab) ? 0 : 1 }))
    .filter(x => x.score >= 0)
    .sort((a, b) => a.score - b.score || a.other - b.other
      || Math.min(...tabsOf(a.option.format).map(t => rankOf(a.option.format, t)), 99) - Math.min(...tabsOf(b.option.format).map(t => rankOf(b.option.format, t)), 99)
      || a.i - b.i)
    .map(x => x.option);
}

// Expose handlers for the dead-route discovery script
(window as any)._handlers = handlers;

let _deadRoutes: DeadRoute[] | undefined;
/** The lists are there. Formats of files can't be found before. */
export const formatsReady = (async () => {
  try {
    const [cacheRes, deadRes] = await Promise.all([
      fetch("cache.json").then(r => r.ok ? r.json() : null).catch(() => null),
      fetch("dead-routes.json").then(r => r.ok ? r.json() : null).catch(() => null),
    ]);
    if (cacheRes) {
      window.supportedFormatCache = new Map(cacheRes);
      checkFFmpegCache(cacheRes);
    }
    else console.warn("Missing supported format precache.\n\nConsider saving the output of printSupportedFormatCache() to cache.json.");
    if (deadRes) _deadRoutes = deadRes as DeadRoute[];
  } catch {
    console.warn("Error loading precache files.");
  } finally {
    await buildOptionList();
    console.log("Built initial format list.");
  }
})();

const listeners = new Set<() => void>();
/** Runs after the list was made again, because the mode was changed */
export const onFormats = (listener: () => void) => void listeners.add(listener);

onSetting("formatList", async () => {
  await formatsReady;
  await buildOptionList();
  for (const listener of listeners) listener();
});
