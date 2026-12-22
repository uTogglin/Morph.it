import type { ConvertPathNode, FileData, FileFormat, FormatHandler } from "../../FormatHandler.js";
import { formatFileSize } from "../../app/files.ts";
import { convertWithSettings, getSameFormatTool } from "../../convert-settings/run.ts";
import handlers from "../../handlers";
import { settings } from "../../settings/store.ts";
import { setSvgTraceTarget } from "../../svg-trace-options.ts";
import { getBrokenFileReason, needsIntactFile } from "../../utils/broken-file.ts";
import { categoriesOf, FinalError } from "../../utils/final-error.ts";
import { RouteAttempts } from "../../utils/route-attempts.ts";
import { yieldToPage } from "../../utils/yield-to-page.ts";
import { convertState } from "./state.ts";

const ui = {
  popupBox: document.querySelector("#popup") as HTMLDivElement,
  popupBackground: document.querySelector("#popup-bg") as HTMLDivElement,
};

let deadEndHashes: Set<string>;
/** What the routes tried for the current conversion have shown */
let _attempts = new RouteAttempts();

/** Failed routes and time (see RouteAttempts) after which a search ends without a result */
const MIN_FAILED_ROUTES = 20;
const SEARCH_LIMIT_MS = 30_000;
/** The same for files that no tool could read so far */
const UNREAD_LIMIT_MS = 6_000;

function isSearchOverLimit(): boolean {
  return _attempts.failures >= MIN_FAILED_ROUTES
    && _attempts.usedMs > (_attempts.inputWasRead ? SEARCH_LIMIT_MS : UNREAD_LIMIT_MS);
}

/** Least time between redraws while routes are tried, so that the buttons can be clicked */
const POPUP_REDRAW_MS = 200;
let _popupDrawnAt = 0;
let _popupTimer: ReturnType<typeof setTimeout> | undefined;

function drawProgressPopup(html: string) {
  clearTimeout(_popupTimer);
  const draw = () => {
    _popupDrawnAt = performance.now();
    ui.popupBox.innerHTML = html;
  };
  const wait = _popupDrawnAt + POPUP_REDRAW_MS - performance.now();
  if (wait <= 0) draw();
  else _popupTimer = setTimeout(draw, wait);
}

let _pageShownAt = 0;
/** Waits until the page has been redrawn, or just handles clicks if that was a moment ago */
async function letPageUpdate() {
  if (document.hidden || performance.now() - _pageShownAt < 100) return yieldToPage();
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  _pageShownAt = performance.now();
}
/** Number of routes tried in the last search — used for failure UI */
let _lastSearchRoutesTried = 0;
/** Such reasons since the last click on Convert */
export const _failureReasons = new Set<string>();

export function getFailureReasonsHtml(): string {
  return [..._failureReasons].slice(0, 5)
    .map(r => `<p>${r.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</p>`).join("");
}

/** Explain pairs that can only give an empty file, without trying every route */
export function getImpossibleReason(from: FileFormat, to: FileFormat): string | null {
  const listsFormat = (handlerName: string, format: FileFormat, direction: "from" | "to") =>
    !!window.supportedFormatCache.get(handlerName)
      ?.some(f => f[direction] && f.mime === format.mime && f.format === format.format);
  // Recordings, unlike MIDI and the like, hold no text
  if (!categoriesOf(from).includes("audio") || !listsFormat("FFmpeg", from, "from")) return null;
  const isDocument = listsFormat("pandoc", to, "to")
    && handlers.every(h => h.name === "pandoc" || h.name === "pdfToText" || !listsFormat(h.name, to, "to"));
  return isDocument
    ? `Audio has no text to put in a ${to.format.toUpperCase()} file. To write down what is said, use the Speech tool.`
    : null;
}

/** Hash a path prefix for O(1) dead-end lookups */
function hashPath(path: ConvertPathNode[], len: number): string {
  let h = "";
  for (let i = 0; i < len; i++) {
    const p = path[i];
    if (i > 0) h += "|";
    h += p.handler.name + ":" + p.format.mime + ":" + p.format.format;
  }
  return h;
}

export function showConversionFailedPopup(fromFmt: string, toFmt: string) {
  const routes = _lastSearchRoutesTried;
  window.showPopup(
    `<h2>Conversion failed</h2>` +
    (_failureReasons.size > 0
      ? getFailureReasonsHtml()
      : `<p>Could not find a working route from <b>${fromFmt}</b> to <b>${toFmt}</b>.</p>` + (routes > 0
      ? `<p>${routes.toLocaleString()} route${routes !== 1 ? "s" : ""} explored — all failed or led to dead ends.</p>`
      : `<p>No conversion routes exist between these formats.</p>`)) +
    `<p style="opacity:0.7;font-size:0.9em">Check the activity log in the top-right corner for details.</p>` +
    `<button onclick="window.hidePopup()">OK</button>`
  );
}

// ── Dynamic Memory Detection ──────────────────────────────────────────────
let _maxAllocSize: number | null = null;

/**
 * Estimate the browser's practical maximum ArrayBuffer size.
 * NOTE: We deliberately do NOT probe by allocating real buffers — calling
 * `new ArrayBuffer(mid)` with multi-GB sizes in a binary search commits huge
 * amounts of memory and freezes/crashes the tab (especially during video→gif
 * conversions). Instead we derive a conservative estimate from the reported
 * device memory, which is instant and allocation-free.
 */
function detectMaxAllocSize(): number {
  if (_maxAllocSize !== null) return _maxAllocSize;
  // navigator.deviceMemory is in GiB (rounded, capped at 8 by the spec).
  const deviceMemGiB = (navigator as any).deviceMemory as number | undefined;
  const gib = 1024 * 1024 * 1024;
  // Default to 4 GiB of system memory when unknown, then assume a single
  // ArrayBuffer can use ~25% of it before the browser refuses / thrashes.
  const totalBytes = (typeof deviceMemGiB === "number" && deviceMemGiB > 0
    ? deviceMemGiB
    : 4) * gib;
  _maxAllocSize = Math.max(256 * 1024 * 1024, Math.floor(totalBytes * 0.25));
  return _maxAllocSize;
}

/** Check whether files might exceed available memory; returns false if user declines */
export function checkMemoryForFiles(files: File[]): boolean {
  const totalSize = files.reduce((s, f) => s + f.size, 0);
  const maxAlloc = detectMaxAllocSize();
  // Conversion typically needs 2-3x the input size (input + output + intermediate)
  if (totalSize > maxAlloc * 0.4) {
    return confirm(
      `Warning: These files total ${formatFileSize(totalSize)}, which approaches ` +
      `your browser's memory limit (${formatFileSize(maxAlloc)}).\n\n` +
      `Large files may cause the conversion to fail or crash the tab.\n\nContinue anyway?`
    );
  }
  return true;
}

// ── Batch Progress UI ─────────────────────────────────────────────────────
export interface BatchFileState {
  file: File;
  inputOption: { format: FileFormat; handler: FormatHandler };
  status: "queued" | "converting" | "done" | "failed" | "skipped";
  result: FileData[] | null;
  cancelToken: CancelToken;
}
interface CancelToken {
  cancelled: boolean;
  /** Stops the step that is running, if its tool can do that */
  stop?: () => void;
}

// ── Parallel Conversion Utilities ─────────────────────────────────────────

/**
 * Run async tasks with a concurrency limit.
 * Returns when all tasks are settled (does not throw).
 */
export async function runConcurrent(
  tasks: (() => Promise<void>)[],
  concurrency: number
): Promise<void> {
  let nextIdx = 0;
  const worker = async () => {
    while (nextIdx < tasks.length) {
      const idx = nextIdx++;
      try { await tasks[idx](); } catch { /* errors handled by task */ }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, tasks.length) }, () => worker())
  );
}

/**
 * Convert a single file through a pre-found route without touching popup or
 * shared cancel state.  Each handler step is serialised per-handler so that
 * handlers with shared WASM instances (e.g. FFmpeg) don't collide.
 */
const _handlerChain = new Map<string, Promise<any>>();
/** What a handler has to finish first. Nothing if it can do several files at once. */
const getTurn = (handler: FormatHandler): Promise<any> =>
  (handler.parallel ? undefined : _handlerChain.get(handler.name)) ?? Promise.resolve();
/** Stops the conversions of these files, or of all, in handlers that do several at once. */
function stopParallel(files?: FileData[]) {
  for (const handler of handlers) if (handler.parallel) handler.cancel?.(files);
}

/** Whether {@link tryWebCodecs} covers this pair of formats. Loads the codecs only for media. */
export async function canTryWebCodecs(from: ConvertPathNode, to: ConvertPathNode): Promise<boolean> {
  if (![from, to].every(node => /^(video|audio)\//.test(node.format.mime ?? ""))) return false;
  // In advanced mode, respect the choice of another tool
  if (settings.formatList !== "simple" && to.handler.name !== "FFmpeg") return false;
  try {
    return (await import("../../webcodecs-convert.ts")).canTryWebCodecs(from.format, to.format);
  } catch (e) {
    console.warn("[webcodecs] could not load, using FFmpeg:", e);
    return false;
  }
}

/** FFmpeg's own entry of an output format */
function getDirectStep(to: ConvertPathNode): ConvertPathNode | null {
  const handler = handlers.find(h => h.name === "FFmpeg");
  const format = window.supportedFormatCache.get("FFmpeg")
    ?.find(f => f.to && f.mime === to.format.mime && f.format === to.format.format);
  return handler ? { handler, format: format ?? to.format } : null;
}

/** Convert video/audio with the browser's own codecs. Returns null if FFmpeg has to do it. */
async function tryWebCodecs(
  files: FileData[],
  from: ConvertPathNode,
  to: ConvertPathNode,
  isCancelled: () => boolean,
  onProgress?: (progress: number) => void
): Promise<FileData[] | null> {
  if (!await canTryWebCodecs(from, to)) return null;
  // Browsers can't read these, but their bytes can pass for an MP3
  if (["audio/x-ms-wma", "audio/x-dff"].includes(from.format.mime)) return null;
  const { convertWithWebCodecs } = await import("../../webcodecs-convert.ts");
  const results: FileData[] = [];
  for (const file of files) {
    const result = await convertWithWebCodecs(file, to.format, isCancelled, onProgress, undefined, convertState.settings ?? undefined);
    if (!result) return null;
    results.push(result);
  }
  return results.length > 0 ? results : null;
}

export async function convertFileDirectly(
  fileData: FileData,
  route: ConvertPathNode[],
  cancelToken: CancelToken
): Promise<FileData[] | null> {
  let files: FileData[] = [fileData];
  setSvgTraceTarget(route[route.length - 1].format);
  for (let i = 0; i < route.length - 1; i++) {
    if (cancelToken.cancelled || convertState.batchCancelled) return null;
    // Needs no other tool, so it neither starts one nor waits for one
    if (route.length === 2) {
      const isCancelled = () => cancelToken.cancelled || convertState.batchCancelled;
      const fast = await tryWebCodecs(files, route[0], route[1], isCancelled);
      if (fast) return fast;
      if (isCancelled()) return null;
    }
    const handler = route[i + 1].handler;
    if (!handler.ready) {
      await handler.init();
      if (!handler.ready) return null;
    }
    const supportedFormats = window.supportedFormatCache.get(handler.name);
    if (!supportedFormats) return null;
    const inputFormat = supportedFormats.find(c =>
      c.from && c.mime === route[i].format.mime && c.format === route[i].format.format
    );
    if (!inputFormat) return null;

    // Serialise calls to the same handler (e.g. FFmpeg shares a virtual FS)
    const isCancelled = () => cancelToken.cancelled || convertState.batchCancelled;
    cancelToken.stop = () => stopParallel(files);
    const inTurn = <T>(own: FormatHandler, run: () => Promise<T>): Promise<T> => {
      const turn = getTurn(own).catch(() => {}).then(() => {
        if (isCancelled()) throw new Error("Cancelled");
        return run();
      });
      _handlerChain.set(own.name, turn.catch(() => {}));
      return turn;
    };
    try {
      const result = convertState.settings && i === route.length - 2
        // Each tool that takes part is waited for by itself
        ? await convertWithSettings(handlers, handler, files, inputFormat, route[i + 1].format, convertState.settings, inTurn)
        : await inTurn(handler, () => handler.doConvert(files, inputFormat, route[i + 1].format));
      if (!result?.length || result.some(c => !c.bytes.length)) return null;
      files = result;
    } catch (e) {
      // Stopped by the user, so it didn't fail
      if (convertState.batchCancelled) cancelToken.cancelled = true;
      if (cancelToken.cancelled) return null;
      console.error(`[parallel] ${handler.name} error for ${fileData.name}:`, e);
      if (e instanceof FinalError && e.endsSearchFor(route.at(-1)!.format)) _failureReasons.add(e.message);
      return null;
    }
  }
  return files;
}

export function showBatchProgressPopup(states: BatchFileState[]) {
  const done = states.filter(s => s.status === "done").length;
  const failed = states.filter(s => s.status === "failed").length;
  const skipped = states.filter(s => s.status === "skipped").length;
  const total = states.length;

  let html = `<h2>Converting ${total} files...</h2>`;
  html += `<div class="batch-progress-list" style="max-height:220px;overflow-y:auto;margin:10px 0;text-align:left">`;

  for (let i = 0; i < states.length; i++) {
    const s = states[i];
    const icon = s.status === "done" ? "\u2713"
      : s.status === "failed" ? "\u2717"
      : s.status === "skipped" ? "\u2014"
      : s.status === "converting" ? "\u21BB"
      : "\u25CB";
    const statusClass = `batch-file-${s.status}`;

    const label = s.status === "converting" ? "converting\u2026"
      : s.status === "done" ? "done"
      : s.status === "failed" ? "failed"
      : s.status === "skipped" ? "skipped"
      : "queued";

    const skipBtn = (s.status === "queued" || s.status === "converting")
      ? ` <button class="batch-skip-btn" data-batch-skip="${i}">Skip</button>`
      : "";

    html += `<div class="batch-file-row ${statusClass}">`;
    html += `<span class="batch-file-icon">${icon}</span>`;
    html += `<span class="batch-file-name" title="${s.file.name}">${s.file.name}</span>`;
    html += `<span class="batch-file-status">${label}</span>`;
    html += skipBtn;
    html += `</div>`;
  }

  html += `</div>`;
  html += `<p style="font-size:0.9em;opacity:0.8">${done} done`;
  if (failed > 0) html += `, ${failed} failed`;
  if (skipped > 0) html += `, ${skipped} skipped`;
  html += ` / ${total} total</p>`;
  html += `<button onclick="window._cancelActiveConversion()">Cancel All</button>`;

  ui.popupBox.innerHTML = html;
  ui.popupBox.style.display = "block";
  ui.popupBackground.style.display = "block";

  // Attach skip handlers via event delegation
  ui.popupBox.querySelectorAll("[data-batch-skip]").forEach(btn => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const idx = parseInt((btn as HTMLElement).getAttribute("data-batch-skip")!);
      const state = states[idx];
      state.cancelToken.cancelled = true;
      if (state.status === "queued") {
        state.status = "skipped";
        showBatchProgressPopup(states);
      }
      state.cancelToken.stop?.();
      // For "converting" status: the cancelToken will cause convertFileDirectly
      // to bail out between handler steps; status updated when it returns.
    });
  });
}

// ── Cancel / Skip Handlers ────────────────────────────────────────────────

/** Skip the current file in batch mode (cancel current conversion, continue batch) */
window._skipCurrentFile = () => {
  convertState.cancelled = true;
  window.traversionGraph.abortSearch();
  const handler = window._activeConversionHandler as any;
  if (handler?.cancel) handler.cancel();
};

/** Cancel everything — current conversion and entire batch */
window._cancelActiveConversion = () => {
  convertState.cancelled = true;
  convertState.batchCancelled = true;
  window.traversionGraph.abortSearch();
  const handler = window._activeConversionHandler as any;
  if (handler?.cancel) handler.cancel();
  stopParallel();
};

async function attemptConvertPath (files: FileData[], path: ConvertPathNode[]) {

  const pathString = path.map(c => c.format.format).join(" → ");

  // Exit early if any prefix of this path is a known dead end (O(1) per prefix length)
  for (let len = 2; len <= path.length; len++) {
    if (deadEndHashes.has(hashPath(path, len))) {
      console.warn(`Skipping ${pathString} due to known dead-end prefix.`);
      return null;
    }
  }

  // Show conversion popup with progress bar, elapsed timer, and cancel button
  const convertStartTime = Date.now();
  const cancelButtons = convertState.inBatch
    ? `<button onclick="window._skipCurrentFile()">Skip File</button> <button onclick="window._cancelActiveConversion()">Cancel All</button>`
    : `<button onclick="window._cancelActiveConversion()">Cancel</button>`;
  drawProgressPopup(`<h2>Converting...</h2>
    <p>Trying <b>${pathString}</b>...</p>
    <p id="convert-elapsed" class="search-status"></p>
    ${cancelButtons}`);

  const timerInterval = setInterval(() => {
    const el = document.getElementById("convert-elapsed");
    if (!el) return;
    const seconds = Math.floor((Date.now() - convertStartTime) / 1000);
    const min = Math.floor(seconds / 60);
    const sec = seconds % 60;
    el.textContent = `Elapsed: ${min}:${sec.toString().padStart(2, "0")}`;
  }, 1000);

  setSvgTraceTarget(path[path.length - 1].format);
  _attempts.startAttempt();
  // Start from the last step that an earlier route already did
  let firstStep = 0;
  for (let len = path.length - 1; len >= 2 && firstStep === 0; len--) {
    const known = _attempts.resultOf(hashPath(path, len));
    if (known) [files, firstStep] = [known, len - 1];
  }
  for (let i = firstStep; i < path.length - 1; i ++) {
    const handler = path[i + 1].handler;
    try {
      let supportedFormats = window.supportedFormatCache.get(handler.name);
      if (!handler.ready) {
        await handler.init();
        if (!handler.ready) throw `Handler "${handler.name}" not ready after init.`;
        if (handler.supportedFormats) {
          window.supportedFormatCache.set(handler.name, handler.supportedFormats);
          supportedFormats = handler.supportedFormats;
        }
      }
      if (!supportedFormats) throw `Handler "${handler.name}" doesn't support any formats.`;
      const inputFormat = supportedFormats.find(c =>
        c.from
        && c.mime === path[i].format.mime
        && c.format === path[i].format.format
      ) ?? (handler.supportAnyInput ? path[i].format : undefined)!;
      window._activeConversionHandler = handler;
      files = (await Promise.all([
        convertState.settings && i === path.length - 2
          ? convertWithSettings(handlers, handler, files, inputFormat, path[i + 1].format, convertState.settings, (other, run) => {
              if (convertState.cancelled) throw new Error("Cancelled");
              window._activeConversionHandler = other;
              return run();
            })
          : handler.doConvert(files, inputFormat, path[i + 1].format),
        // Ensure that we wait long enough for the UI to update
        letPageUpdate()
      ]))[0];
      window._activeConversionHandler = null;
      if (!files.length) throw "No files produced.";
      if (files.some(c => !c.bytes.length)) throw "Output is empty.";
      _attempts.stepDone(i, handler.name, path[i].format, path[i + 1].format);
      if (i < path.length - 2) _attempts.keep(hashPath(path, i + 2), files);
    } catch (e) {
      window._activeConversionHandler = null;
      clearInterval(timerInterval);
      clearTimeout(_popupTimer);
      _attempts.endAttempt();

      // If the user cancelled, don't register as a dead end
      if (convertState.cancelled) return null;

      if (e instanceof FinalError && e.endsSearchFor(path.at(-1)!.format)) {
        console.error(handler.name, e.message);
        convertState.failure = { message: e.message, path };
        _failureReasons.add(e.message);
        return null;
      }

      console.log(path.map(c => c.format.format));
      console.error(handler.name, `${path[i].format.format} → ${path[i + 1].format.format}`, e);

      // Dead ends are added both to the graph and to the attempt system.
      // The graph may still have old paths queued from before they were
      // marked as dead ends, so we catch that here.
      const deadEndPath = path.slice(0, i + 2);
      deadEndHashes.add(hashPath(deadEndPath, deadEndPath.length));
      window.traversionGraph.addDeadEndPath(deadEndPath);
      _attempts.failures++;

      const retryButtons = convertState.inBatch
        ? `<button onclick="window._skipCurrentFile()">Skip File</button> <button onclick="window._cancelActiveConversion()">Cancel All</button>`
        : `<button onclick="window._cancelActiveConversion()">Cancel</button>`;
      drawProgressPopup(`<h2>Finding conversion route...</h2>
        <p id="convert-search-status" class="search-status">Looking for a valid path...</p>
        ${retryButtons}`);
      await letPageUpdate();

      return null;

    }
  }

  clearInterval(timerInterval);
  clearTimeout(_popupTimer);
  return { files, path };

}

window.tryConvertByTraversing = async function (
  files: FileData[],
  from: ConvertPathNode,
  to: ConvertPathNode
) {
  deadEndHashes = new Set();
  window.traversionGraph.clearDeadEndPaths();
  convertState.cancelled = false;
  convertState.failure = null;
  _lastSearchRoutesTried = 0;
  _attempts = new RouteAttempts();
  _popupDrawnAt = 0;

  const impossible = getImpossibleReason(from.format, to.format);
  if (impossible) {
    convertState.failure = { message: impossible, path: null };
    _failureReasons.add(impossible);
    return null;
  }

  // Show initial search popup with cancel button
  const searchCancelButtons = convertState.inBatch
    ? `<button onclick="window._skipCurrentFile()">Skip File</button> <button onclick="window._cancelActiveConversion()">Cancel All</button>`
    : `<button onclick="window._cancelActiveConversion()">Cancel</button>`;
  ui.popupBox.innerHTML = `<h2>Finding conversion route...</h2>
    <p id="convert-search-status" class="search-status">Searching\u2026</p>
    <p id="convert-search-path" class="search-path"></p>
    ${searchCancelButtons}`;
  ui.popupBox.style.display = "block";
  ui.popupBackground.style.display = "block";

  // ── Fast path: video and audio via the browser's own codecs ──
  const fastFiles = await tryWebCodecs(files, from, to, () => convertState.cancelled, progress => {
    const el = document.getElementById("convert-search-status");
    if (el) el.textContent = `Converting with your browser's codecs\u2026 ${Math.min(Math.round(progress * 100), 99)}%`;
  });
  if (convertState.cancelled) return null;
  // The chosen format can be another tool's entry, but FFmpeg takes over if this fails for the next file
  const direct = getDirectStep(to);
  if (fastFiles) return { files: fastFiles, path: [from, direct ?? to] };
  // Otherwise FFmpeg converts between these formats in one step. The graph can miss that route,
  // or pick one that encodes twice.
  if (direct && await canTryWebCodecs(from, to)) {
    const converted = await attemptConvertPath(files, [from, direct]);
    if (converted || convertState.cancelled || convertState.failure) return converted;
  }

  // With settings, a file can also be rewritten in its own format
  if (convertState.settings && from.format.mime === to.format.mime && from.format.format === to.format.format) {
    if (convertState.settings.afterCutout) return { files, path: [from, to] };
    const tool = getSameFormatTool(handlers, to.format);
    return tool ? attemptConvertPath(files, [from, tool]) : null;
  }

  // Live listener: update popup with the path currently being explored
  let shownAt = 0;
  const searchListener = (state: string, path: ConvertPathNode[]) => {
    if (performance.now() - shownAt < 100) return;
    shownAt = performance.now();
    const pathEl = document.getElementById("convert-search-path");
    if (!pathEl) return;
    if (state === "searching") {
      pathEl.innerHTML = `Exploring <b>${path.map(p => p.format.format).join(" \u2192 ")}</b>\u2026`;
    } else if (state === "found") {
      pathEl.innerHTML = `Found route: <b>${path.map(p => p.format.format).join(" \u2192 ")}</b>`;
    }
  };
  window.traversionGraph.addPathEventListener(searchListener);

  let result = null;
  _lastSearchRoutesTried = 0;
  let firstPath: ConvertPathNode[] | null = null;
  const shouldStop = () => convertState.cancelled || isSearchOverLimit();
  for await (const path of window.traversionGraph.searchPath(from, to, shouldStop)) {
    // In advanced mode, skip paths whose final handler doesn't match the
    // user's selected output handler.
    if (settings.formatList !== "simple" && to.handler && path.at(-1)?.handler.name !== to.handler.name) continue;
    _lastSearchRoutesTried++;
    // Use exact output format if the target handler supports it
    if (path.at(-1)?.handler === to.handler) {
      path[path.length - 1] = to;
    }
    firstPath ??= path;
    const convertResult = await attemptConvertPath(files, path);
    if (convertState.cancelled || convertState.failure) break; // user cancelled, or no route can work
    if (convertResult) {
      result = convertResult;
      break;
    }
    if (_attempts.failures >= 3 && !_attempts.inputWasRead && needsIntactFile(from.format)) {
      const reason = getBrokenFileReason(files, from.format);
      if (reason) {
        // The first route is fine for other files
        convertState.failure = { message: reason, path: firstPath };
        break;
      }
    }
    if (isSearchOverLimit()) break;
    // Path failed — dead end is already registered by attemptConvertPath,
    // the running generator will respect it on subsequent expansions.
  }

  window.traversionGraph.removePathEventListener(searchListener);
  clearTimeout(_popupTimer);
  if (!result && !convertState.cancelled && !convertState.failure && _attempts.failures > 0 && !_attempts.inputWasRead) {
    let message = getBrokenFileReason(files, from.format);
    if (!message && _attempts.failures >= MIN_FAILED_ROUTES && needsIntactFile(from.format)) {
      message = files.length === 1
        ? `No tool could read ${files[0].name}. It may be damaged or protected with a password.`
        : "No tool could read these files. One of them may be damaged or protected with a password.";
    }
    if (message) convertState.failure = { message, path: firstPath };
  }
  if (convertState.failure) _failureReasons.add(convertState.failure.message);
  _attempts = new RouteAttempts(); // frees the kept files
  return result;
}
