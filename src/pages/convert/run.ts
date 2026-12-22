/**
 * Converts the files on the table. Each kind of file is a job with its own target and settings, and the
 * jobs run one after the other, so several kinds at once go through the same steps as each kind alone.
 */
import type { ConvertSettings } from "../../convert-settings/model.ts";
import type { ConvertPathNode, FileData } from "../../FormatHandler.js";
import { getBrokenFileReason, needsIntactFile } from "../../utils/broken-file.ts";
import { withUniqueNames } from "../../utils/file-utils.ts";
import { type CancelToken, convertFileDirectly, letPageUpdate, runConcurrent, watch } from "./engine.ts";
import { inputKey, type Option } from "./inputs.ts";
import { shortName, type Tab } from "./names.ts";
import { finishResults } from "./results.ts";
import { convertState } from "./state.ts";

export type Status = "waiting" | "converting" | "done" | "failed" | "skipped";

export interface Item {
  file: File;
  /** What the file is, or null if nothing is known about it */
  from: Option | null;
  kind: Tab;
  status: Status;
  /** From 0 to 1, or null while nobody knows */
  part: number | null;
  /** The first way did not work, so others are tried */
  isRetrying: boolean;
  results: FileData[];
  /** Why it failed */
  reason: string;
  /** What it was turned into */
  to: Option | null;
  token: CancelToken;
  /** The search for a route works on it, which is stopped in another way */
  isSearching: boolean;
}

export interface Job { items: Item[]; to: Option; settings: ConvertSettings | null }

export const newItem = (file: File, from: Option | null, kind: Tab): Item =>
  ({ file, from, kind, to: null, status: "waiting", part: null, isRetrying: false, results: [], reason: "", token: { cancelled: false }, isSearching: false });

/** Other files of a format that get a search of their own when the first one found no route */
const SEARCHES_PER_FORMAT = 2;
/** Files that get one when the route of the first one doesn't work for them */
const MAX_SECOND_TRIES = 3;

function byFormat(items: Item[]): Item[] {
  const groups = new Map<string, Item[]>();
  for (const item of items) {
    const key = item.from ? inputKey(item.from) : "";
    groups.set(key, [...groups.get(key) ?? [], item]);
  }
  return [...groups.values()].flat();
}

async function read(item: Item): Promise<FileData | null> {
  try {
    return { name: item.file.name, bytes: new Uint8Array(await item.file.arrayBuffer()) };
  } catch (e) {
    console.error(`${item.file.name} could not be opened:`, e);
    item.reason = `${item.file.name} could not be opened. It may have been moved, changed or deleted since you chose it, or be too big for this browser.`;
    item.status = "failed";
    return null;
  }
}

export function skip(item: Item) {
  item.token.cancelled = true;
  if (item.isSearching) window._skipCurrentFile();
  else item.token.stop?.();
  if (item.status === "waiting") item.status = "skipped";
}

export function cancelAll(jobs: Job[]) {
  window._cancelActiveConversion();
  for (const job of jobs) for (const item of job.items) {
    if (item.status === "converting" && !item.isSearching) skip(item);
  }
}

/** Looks for a route with this file, and converts it on the way. Returns the route. */
async function search(item: Item, to: Option, onChange: () => void): Promise<ConvertPathNode[] | null> {
  item.status = "converting";
  item.part = null;
  item.isSearching = true;
  onChange();
  await letPageUpdate();
  try {
    const data = await read(item);
    if (!data) return null;
    watch.onAttempt = failed => { if (item.isRetrying !== failed > 0) { item.isRetrying = failed > 0; onChange(); } };
    watch.onProgress = part => { item.part = part; onChange(); };
    if (item.token.cancelled || convertState.batchCancelled) { item.status = "skipped"; return null; }
    const output = await window.tryConvertByTraversing([data], item.from!, to);
    if (output) {
      item.results = output.files;
      item.status = "done";
      return output.path;
    }
    item.status = convertState.cancelled ? "skipped" : "failed";
    if (item.status === "failed") {
      item.reason = convertState.failure?.message
        ?? `No way was found to turn this ${shortName(item.from!.format)} into ${shortName(to.format)}.`;
      return convertState.failure?.path ?? null;
    }
  } catch (e) {
    console.error(`Failed to convert ${item.file.name}:`, e);
    item.status = "failed";
    item.reason = e instanceof Error ? e.message : String(e);
  } finally {
    item.isSearching = item.isRetrying = false;
    watch.onAttempt = watch.onProgress = undefined;
    onChange();
  }
  return null;
}

async function runJob({ items: all, to, settings }: Job, onChange: () => void) {
  convertState.settings = settings;
  // Files of one format stay together, in the order of their first ones
  const items = byFormat(all);
  for (const item of items) item.to = to;
  const target = inputKey(to);
  const isStopped = () => convertState.batchCancelled;

  for (const item of items) if (!item.from && item.status === "waiting") {
    item.status = "failed";
    item.reason = `It isn’t clear what kind of file ${item.file.name} is.`;
  }

  // ── Step 1: find a route per input format, using its first file ──
  // A route found for JPG may go through a tool that can't read TIFF.
  const routes = new Map<string, ConvertPathNode[] | null>();
  const searches = new Map<string, number>();
  /** Why no file of a format can be converted */
  const reasons = new Map<string, string>();
  for (const item of items) {
    if (isStopped()) break;
    if (item.status !== "waiting") continue;
    const key = inputKey(item.from!);
    if (!settings && key === target) {
      // Nothing to do
      const data = await read(item);
      if (data) { item.results = [data]; item.status = "done"; }
      onChange();
      continue;
    }
    if (routes.has(key)) continue;
    const route = await search(item, to, onChange);
    // One that was skipped says nothing about the others, so the next one takes its place
    if ((item.status as Status) === "skipped") continue;
    // A file at fault says nothing about the others, so they take the same route
    if (route) { routes.set(key, route); continue; }
    const count = (searches.get(key) ?? 0) + 1;
    searches.set(key, count);
    if (count >= SEARCHES_PER_FORMAT || convertState.failure) {
      routes.set(key, null);
      reasons.set(key, item.reason);
    }
  }

  // ── Step 2: convert the others in parallel, by the same route ──
  const secondTries: Item[] = [];
  await runConcurrent(items.filter(i => i.status === "waiting" && i.from && routes.get(inputKey(i.from))).map(item => async () => {
    if (isStopped() || item.token.cancelled) { item.status = "skipped"; onChange(); return; }
    item.status = "converting";
    onChange();
    const data = await read(item);
    if (data) {
      try {
        const results = await convertFileDirectly(data, routes.get(inputKey(item.from!))!, item.token, part => { item.part = part; onChange(); });
        if (results) { item.results = results; item.status = "done"; }
        else item.status = item.token.cancelled || isStopped() ? "skipped" : "failed";
      } catch (e) {
        console.error(`Failed to convert ${item.file.name}:`, e);
        item.status = "failed";
      }
      if ((item.status as Status) === "failed") {
        item.reason = item.token.reason ?? (needsIntactFile(item.from!.format) ? getBrokenFileReason([data], item.from!.format) : null) ?? "";
        if (!item.reason) secondTries.push(item);
      }
    }
    onChange();
  }), Math.min(navigator.hardwareConcurrency || 4, 6));

  // ── Step 3: other routes for the files that this one didn't suit, as if each was converted alone ──
  for (const [i, item] of secondTries.entries()) {
    if (i < MAX_SECOND_TRIES && !isStopped()) await search(item, to, onChange);
    else item.reason = `${item.file.name} could not be read like the other files of its kind. It may be damaged.`;
  }

  for (const item of items) if (item.status === "waiting") {
    const reason = reasons.get(inputKey(item.from!));
    item.status = reason && !isStopped() ? "failed" : "skipped";
    if (item.status === "failed") item.reason = reason!;
  }

  // ── Backgrounds, metadata ──
  const done = items.filter(i => i.status === "done");
  if (!done.length) return;
  try {
    const finished = await finishResults(done.flatMap(i => i.results));
    let at = 0;
    for (const item of done) item.results = finished.slice(at, at += item.results.length);
  } catch (e) {
    console.error(e);
    for (const item of done) {
      item.status = "failed";
      item.results = [];
      item.reason = e instanceof Error ? e.message : String(e);
    }
  } finally {
    window.hidePopup(); // removing backgrounds shows its progress there
  }
}

/** Runs all jobs. The results are in the items; their names are unique. */
export async function runJobs(jobs: Job[], onChange: () => void) {
  convertState.batchCancelled = false;
  try {
    for (const job of jobs) {
      if (convertState.batchCancelled) { for (const item of job.items) item.status = "skipped"; continue; }
      await runJob(job, onChange);
    }
  } finally {
    convertState.settings = null;
  }
  const done = jobs.flatMap(j => byFormat(j.items)).filter(i => i.results.length);
  const named = withUniqueNames(done.flatMap(i => i.results));
  let at = 0;
  for (const item of done) item.results = named.slice(at, at += item.results.length);
  return named;
}
