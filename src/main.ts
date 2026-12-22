import type { FileFormat, FileData, FormatHandler, ConvertPathNode } from "./FormatHandler.js";
import normalizeMimeType from "./normalizeMimeType.js";
import { prescanFiles, getCachedDetectedMime } from "./utils/detect-format.js";
import { pickInput } from "./utils/pick-input.js";
import handlers from "./handlers";
import requestedHandlers from "./handlers/requested/index.ts";
import { sortFormatCache } from "./utils/handler-order.ts";
import { TraversionGraph, type DeadRoute } from "./TraversionGraph.js";
import JSZip from "jszip";
import { gzip as pakoGzip } from "pako";
import { createTar } from "./handlers/archive.js";
import { withUniqueNames } from "./utils/file-utils.ts";
import { setSvgTraceTarget } from "./svg-trace-options.ts";
import { initSvgTracePanel } from "./svg-trace-panel.ts";
import { applyFileCompression, stripMetadataViaFFmpeg, QUALITY_PRESETS, type CompressQuality, type CompressionNote } from "./compress.js";

import { generateSubtitles } from "./subtitle-generator.js";
// The AI tools (speech, summarize, OCR, PDF editor, editor) and their heavy
// deps (e.g. @huggingface/transformers) are dynamically imported on first use
// via ensureToolInit() — see below — to keep them out of the initial bundle.
import { cachedFetch, requestPersistentStorage, showCachePrompt, clearModelCache, getCacheStats, clearAllSiteData } from "./cached-fetch.js";
import { cdnFetch } from "./cdn.js";
import { FinalError, categoriesOf } from "./utils/final-error.ts";
import { getBrokenFileReason, needsIntactFile } from "./utils/broken-file.ts";
import { RouteAttempts } from "./utils/route-attempts.ts";
import { yieldToPage } from "./utils/yield-to-page.ts";
import { removeBackgroundLocally, type BgModel } from "./bg-removal.ts";
import { refreshVoices, savedVoice, showVoice } from "./tts-voices.ts";
import { createImageEditor } from "./photocraft-editor.ts";
import { initConvertSettings } from "./convert-settings/panel.ts";
import { applyAfterCutout, convertWithSettings, getSameFormatTool } from "./convert-settings/run.ts";
import type { ConvertSettings } from "./convert-settings/model.ts";
import { checkFFmpegCache, withFFmpegCacheKey } from "./handlers/ffmpeg-cache.ts";
import { cancelWarmUp, planWarmUp } from "./warm-up.ts";
import "./load-errors.ts";

// ── In-app console log capture ─────────────────────────────────────────────
interface AppLogEntry { level: "error" | "warn" | "info"; msg: string; time: string; }
const appLogBuffer: AppLogEntry[] = [];

function _fmtArg(a: unknown): string {
  if (a instanceof Error) return `${a.message}${a.stack ? "\n" + a.stack : ""}`;
  if (typeof a === "object" && a !== null) { try { return JSON.stringify(a, null, 2); } catch { return String(a); } }
  return String(a);
}

let _errorCount = 0;
function _appendAppLog(level: AppLogEntry["level"], args: unknown[]) {
  const msg = args.map(_fmtArg).join(" ");
  const now = new Date();
  const time = [now.getHours(), now.getMinutes(), now.getSeconds()]
    .map(n => n.toString().padStart(2, "0")).join(":");
  const entry: AppLogEntry = { level, msg, time };
  appLogBuffer.push(entry);
  if (appLogBuffer.length > 1000) appLogBuffer.splice(0, appLogBuffer.length - 1000);
  if (level === "error") _errorCount++;
  const badge = document.getElementById("log-badge");
  if (badge) {
    badge.textContent = String(_errorCount);
    badge.classList.toggle("hidden", _errorCount === 0);
  }
  const list = document.getElementById("app-log-list");
  if (list) {
    // Prepend new entry instead of full rebuild
    const empty = list.querySelector(".app-log-empty");
    if (empty) empty.remove();
    const row = document.createElement("div");
    row.className = `app-log-row app-log-${entry.level}`;
    const timeEl = document.createElement("span"); timeEl.className = "app-log-time"; timeEl.textContent = entry.time;
    const lbl = document.createElement("span"); lbl.className = "app-log-level"; lbl.textContent = entry.level.toUpperCase();
    const msgEl = document.createElement("span"); msgEl.className = "app-log-msg"; msgEl.textContent = entry.msg;
    row.append(timeEl, lbl, msgEl);
    list.prepend(row);
  }
}

function _renderAppLogInto(list: HTMLElement) {
  list.innerHTML = "";
  if (appLogBuffer.length === 0) {
    const empty = document.createElement("p");
    empty.className = "app-log-empty";
    empty.textContent = "No activity logged yet.";
    list.appendChild(empty);
    return;
  }
  for (const entry of [...appLogBuffer].reverse()) {
    const row = document.createElement("div");
    row.className = `app-log-row app-log-${entry.level}`;
    const time = document.createElement("span"); time.className = "app-log-time"; time.textContent = entry.time;
    const lbl  = document.createElement("span"); lbl.className  = "app-log-level"; lbl.textContent = entry.level.toUpperCase();
    const msgEl = document.createElement("span"); msgEl.className = "app-log-msg"; msgEl.textContent = entry.msg;
    row.append(time, lbl, msgEl);
    list.appendChild(row);
  }
}

const _origConsoleError = console.error.bind(console);
const _origConsoleWarn  = console.warn.bind(console);
console.error = (...args: unknown[]) => { _origConsoleError(...args); _appendAppLog("error", args); };
console.warn  = (...args: unknown[]) => { _origConsoleWarn(...args);  _appendAppLog("warn",  args); };
// ──────────────────────────────────────────────────────────────────────────────

/** Read a setting from localStorage with JSON.parse, returning fallback on missing key or parse error */
function loadSetting<T>(key: string, fallback: T): T {
  try {
    const val = localStorage.getItem(key);
    if (val === null) return fallback;
    return JSON.parse(val) as T;
  } catch {
    return fallback;
  }
}

/** Files currently selected for conversion */
let selectedFiles: File[] = [];
/**
 * Whether to use "simple" mode.
 * - In **simple** mode, the input/output lists are grouped by file format.
 * - In **advanced** mode, these lists are grouped by format handlers, which
 *   requires the user to manually select the tool that processes the output.
 */
let simpleMode: boolean = true;

/** Auto-download: when true, files download immediately; when false, only appear in output tray */
let autoDownload: boolean = loadSetting("convert-auto-download", true);

/** Archive multi-file output: when true, multiple converted files are zipped; when false, downloaded separately */
let archiveMultiOutput: boolean = loadSetting("convert-archive-multi", true);

/** Apply edits to all files: when true, current settings are applied to every loaded file during processing */
let applyAll: boolean = loadSetting("convert-apply-all", false);

/** Remove background: when true, image outputs have their background removed */
// New key: the old one may still be "true" from before the switch was removed in March 2026
let removeBg: boolean = loadSetting("convert-remove-bg-batch", false);

/** Background removal mode: "local" runs on-device, "api" uses remove.bg */
let bgMode: "local" | "api" = (() => {
  try { return localStorage.getItem("convert-bg-mode") === "api" ? "api" : "local"; } catch { return "local" as const; }
})();

/** remove.bg API key */
let bgApiKey: string = (() => {
  try { return localStorage.getItem("convert-bg-api-key") ?? ""; } catch { return ""; }
})();

/** On-device model: "fast" (RMBG-1.4) or "detail" (BiRefNet, finer hair/edges, GPU only) */
let bgModel: BgModel = (() => {
  try { return localStorage.getItem("convert-bg-model") === "detail" ? "detail" : "fast"; } catch { return "fast" as const; }
})();

/** Correction: when true, preserves text/graphics on flat backgrounds during background removal */
let bgCorrection: boolean = loadSetting("convert-bg-correction", false);

/** Image rescaling settings */
let rescaleEnabled: boolean = loadSetting("convert-rescale", false);
let rescaleWidth: number = (() => {
  try { return parseInt(localStorage.getItem("convert-rescale-width") ?? "0") || 0; } catch { return 0; }
})();
let rescaleHeight: number = (() => {
  try { return parseInt(localStorage.getItem("convert-rescale-height") ?? "0") || 0; } catch { return 0; }
})();
let rescaleLockRatio: boolean = loadSetting("convert-rescale-lock", true);

/** Inpainting (object removal) settings */
let inpaintEnabled: boolean = loadSetting("convert-inpaint", false);
let inpaintFeather: boolean = loadSetting("convert-inpaint-feather", false);
let inpaintModel: "migan" | "lama" = (() => {
  try { const v = localStorage.getItem("convert-inpaint-model"); return v === "lama" ? "lama" : "migan"; } catch { return "migan" as const; }
})();

/** OpenRouter API key for AI image generation */
let openrouterApiKey: string = (() => {
  try { return localStorage.getItem("convert-openrouter-key") ?? ""; } catch { return ""; }
})();

/** Inpainting session state */
let inpaintSession: any = null;
let inpaintSessionModel: string = "";

/** Privacy mode: strips metadata and randomizes filenames for API calls */
let privacyMode: boolean = loadSetting("convert-privacy", false);

/** Compression: compress output files to fit a target size or re-encode for quality */
let compressEnabled: boolean = loadSetting("convert-compress", false);
let compressTargetMB: number = (() => {
  try { return parseFloat(localStorage.getItem("convert-compress-target") ?? "0") || 0; } catch { return 0; }
})();
let compressMode: "auto" | "lossy" = (() => {
  try { return localStorage.getItem("convert-compress-mode") === "lossy" ? "lossy" : "auto"; } catch { return "auto" as const; }
})();
let compressCodec: "h264" | "h265" = (() => {
  try {
    const v = localStorage.getItem("convert-compress-codec");
    return v === "h265" ? v : "h264";
  } catch { return "h264" as const; }
})();
let compressSpeed: "fast" | "balanced" | "quality" = (() => {
  try {
    const v = localStorage.getItem("convert-compress-speed");
    if (v === "fast" || v === "balanced" || v === "quality") return v;
    return "balanced";
  } catch { return "balanced" as const; }
})();
let compressWebmMode: boolean = loadSetting("convert-compress-webm", false);
/** Quality preset, used when no target size is set */
let compressQuality: CompressQuality = (() => {
  try {
    const v = localStorage.getItem("convert-compress-quality");
    return v === "small" || v === "best" ? v : "balanced";
  } catch { return "balanced" as const; }
})();
/** What to tell the user about the last compression run */
let compressionNotes: CompressionNote[] = [];
/** Default TTS voice */
let ttsVoiceDefault: string = savedVoice();

/** Default TTS speed */
let ttsSpeedDefault: string = (() => {
  try { return localStorage.getItem("convert-tts-speed") ?? "1"; } catch { return "1"; }
})();

/** Default STT model */
let sttModelDefault: string = (() => {
  try { return localStorage.getItem("convert-stt-model") ?? "base"; } catch { return "base"; }
})();

/** Default STT language */
let sttLanguageDefault: string = (() => {
  try { return localStorage.getItem("convert-stt-language") ?? ""; } catch { return ""; }
})();

/** Default summarize word limit */
let sumWordLimitDefault: string = (() => {
  try { return localStorage.getItem("convert-sum-word-limit") ?? "150"; } catch { return "150"; }
})();

/** Queue for mixed-category batch conversion */
let conversionQueue: File[][] = [];
let currentQueueIndex = 0;
/** True when all uploaded files share the same media category */
let isSameCategoryBatch = false;
/** All files from the original upload (before queue splitting) */
let allUploadedFiles: File[] = [];

/** Name of the folder picked via "Open Folder", or null if files were added individually */
let activeFolderName: string | null = null;

/** Image tools state */
let imgToolFiles: File[] = [];
let imgActiveIndex: number = 0;
let imgProcessedData: Map<number, FileData> = new Map();
let imgOriginalUrls: Map<number, string> = new Map();
let imgProcessedUrls: Map<number, string> = new Map();
let imgShowAfter: boolean = false;
let miniPaintReady: boolean = false;


/** Returns the broad media category from a file's MIME type.
 *  Prefers magic-byte detected MIME when available. */
function getMediaCategory(file: File): string {
  const detectedMime = getCachedDetectedMime(file);
  const mime = detectedMime || file.type;
  return mime.split("/")[0] || "unknown";
}

/** Finds the matching allOptions entry for a file. */
function findInputOption(file: File): { format: FileFormat; handler: FormatHandler } | null {
  return pickInput(allOptions, file, getCachedDetectedMime(file));
}

/** Identifies an input format, for the conversion routes kept per format */
const inputKey = (o: { format: FileFormat }) => `${o.format.mime}|${o.format.format}`;

/** Input format of each file in a group: the selected one for files like the first, their own for the others */
function getGroupInputOptions(files: File[], selected: { format: FileFormat; handler: FormatHandler }) {
  const own = files.map(findInputOption);
  return new Map(files.map((file, i) => {
    const option = own[i];
    return [file, option && own[0] && inputKey(option) !== inputKey(own[0]) ? option : selected];
  }));
}

/** Handlers that support conversion from any formats. */
const conversionsFromAnyInput: ConvertPathNode[] = handlers
.filter(h => h.supportAnyInput && h.supportedFormats)
.flatMap(h => h.supportedFormats!
  .filter(f => f.to)
  .map(f => ({ handler: h, format: f})))

const ui = {
  fileInput: document.querySelector("#file-input") as HTMLInputElement,
  fileSelectArea: document.querySelector("#file-area") as HTMLDivElement,
  convertButton: document.querySelector("#convert-button") as HTMLButtonElement,
  modeToggleButton: document.querySelector("#mode-button") as HTMLButtonElement,
  inputList: document.querySelector("#from-list") as HTMLDivElement,
  outputList: document.querySelector("#to-list") as HTMLDivElement,
  inputSearch: document.querySelector("#search-from") as HTMLInputElement,
  outputSearch: document.querySelector("#search-to") as HTMLInputElement,
  popupBox: document.querySelector("#popup") as HTMLDivElement,
  popupBackground: document.querySelector("#popup-bg") as HTMLDivElement,
  archivePanel: document.querySelector("#archive-panel") as HTMLDivElement,
  archiveFmtBtns: document.querySelectorAll(".archive-fmt-btn") as NodeListOf<HTMLButtonElement>,
  createArchiveBtn: document.querySelector("#create-archive-btn") as HTMLButtonElement,
  themeToggle: document.querySelector("#theme-toggle") as HTMLButtonElement,
  logsToggle: document.querySelector("#logs-toggle") as HTMLButtonElement,
  logsPopout: document.querySelector("#logs-popout") as HTMLDivElement,
  logsOverlay: document.querySelector("#logs-overlay") as HTMLDivElement,
  settingsToggle: document.querySelector("#settings-toggle") as HTMLButtonElement,
  settingsModal: document.querySelector("#settings-modal") as HTMLDivElement,
  settingsOverlay: document.querySelector("#settings-overlay") as HTMLDivElement,
  accentColors: document.querySelectorAll(".color-dot") as NodeListOf<HTMLButtonElement>,
  customAccent: document.querySelector("#custom-accent") as HTMLInputElement,
  autoDownloadToggle: document.querySelector("#auto-download-toggle") as HTMLButtonElement,
  archiveMultiToggle: document.querySelector("#archive-multi-toggle") as HTMLButtonElement,
  removeBgToggle: document.querySelector("#remove-bg-toggle") as HTMLButtonElement,
  bgModeToggle: document.querySelector("#bg-mode-toggle") as HTMLButtonElement,
  bgModelRow: document.querySelector("#bg-model-row") as HTMLDivElement,
  bgModelSelect: document.querySelector("#bg-model-select") as HTMLSelectElement,
  bgCorrectionToggle: document.querySelector("#bg-correction-toggle") as HTMLButtonElement,
  bgApiKeyRow: document.querySelector("#bg-api-key-row") as HTMLDivElement,
  bgApiKeyInput: document.querySelector("#bg-api-key") as HTMLInputElement,
  rescaleToggle: document.querySelector("#rescale-toggle") as HTMLButtonElement,
  rescaleOptions: document.querySelector("#rescale-options") as HTMLDivElement,
  rescaleWidthInput: document.querySelector("#rescale-width") as HTMLInputElement,
  rescaleHeightInput: document.querySelector("#rescale-height") as HTMLInputElement,
  rescaleLockInput: document.querySelector("#rescale-lock-ratio") as HTMLInputElement,
  privacyToggle: document.querySelector("#privacy-toggle") as HTMLButtonElement,
  cacheModelsToggle: document.querySelector("#cache-models-toggle") as HTMLButtonElement,
  cacheTotalSize: document.querySelector("#cache-total-size") as HTMLSpanElement,
  cacheFileCount: document.querySelector("#cache-file-count") as HTMLSpanElement,
  cacheRefreshBtn: document.querySelector("#cache-refresh-btn") as HTMLButtonElement,
  cacheClearBtn: document.querySelector("#cache-clear-btn") as HTMLButtonElement,
  cacheClearAllBtn: document.querySelector("#cache-clear-all-btn") as HTMLButtonElement,
  aiDeviceSelect: document.querySelector("#sm-ai-device") as HTMLSelectElement,
  compressOptions: document.querySelector("#compress-options") as HTMLDivElement,
  compressTargetInput: document.querySelector("#compress-target-mb") as HTMLInputElement,
  compressPresetSelect: document.querySelector("#compress-preset-select") as HTMLSelectElement,
  codecPresetBtns: document.querySelectorAll(".codec-preset-btn") as NodeListOf<HTMLButtonElement>,
  codecHint: document.querySelector("#codec-hint") as HTMLParagraphElement,
  speedPresetBtns: document.querySelectorAll(".speed-preset-btn") as NodeListOf<HTMLButtonElement>,
  webmModeToggle: document.querySelector("#webm-mode-toggle") as HTMLButtonElement,
  webmHint: document.querySelector("#webm-hint") as HTMLParagraphElement,
  outputTray: document.querySelector("#output-tray") as HTMLDivElement,
  outputTrayGrid: document.querySelector("#output-tray-grid") as HTMLDivElement,
  downloadAllBtn: document.querySelector("#download-all-btn") as HTMLButtonElement,
  clearOutputBtn: document.querySelector("#clear-output-btn") as HTMLButtonElement,
  homePage: document.querySelector("#home-page") as HTMLElement,
  backToHome: document.querySelector("#back-to-home") as HTMLButtonElement,
  // Image tools UI
  imgDropZone: document.querySelector("#img-drop-zone") as HTMLDivElement,
  imgFrame: document.querySelector("#minipaint-frame") as HTMLIFrameElement,
  imgEditorContainer: document.querySelector("#img-editor-container") as HTMLDivElement,
  imgFileInput: document.querySelector("#img-file-input") as HTMLInputElement,
  imgInpaintModelToggle: document.querySelector("#inpaint-model-toggle") as HTMLButtonElement,
  imgInpaintFeatherToggle: document.querySelector("#inpaint-feather-toggle") as HTMLButtonElement,
  openrouterApiKeyInput: document.querySelector("#openrouter-api-key") as HTMLInputElement,
  // Quick Image Editor UI
  qiDropZone: document.querySelector("#qi-drop-zone") as HTMLDivElement,
  qiUrlInput: document.querySelector("#qi-url-input") as HTMLInputElement,
  qiUrlLoad: document.querySelector("#qi-url-load") as HTMLButtonElement,
  qiPasteBtn: document.querySelector("#qi-paste-btn") as HTMLButtonElement,
  qiWorkspace: document.querySelector("#qi-workspace") as HTMLDivElement,
  qiCanvas: document.querySelector("#qi-canvas") as HTMLCanvasElement,
  qiDimensions: document.querySelector("#qi-dimensions") as HTMLDivElement,
  qiResizeW: document.querySelector("#qi-resize-w") as HTMLInputElement,
  qiResizeH: document.querySelector("#qi-resize-h") as HTMLInputElement,
  qiLockRatio: document.querySelector("#qi-lock-ratio") as HTMLInputElement,
  qiResizeApply: document.querySelector("#qi-resize-apply") as HTMLButtonElement,
  qiRemoveBg: document.querySelector("#qi-remove-bg") as HTMLButtonElement,
  qiBgMode: document.querySelector("#qi-bg-mode") as HTMLButtonElement,
  qiOpenEditor: document.querySelector("#qi-open-editor") as HTMLButtonElement,
  qiAiPrompt: document.querySelector("#qi-ai-prompt") as HTMLInputElement,
  qiAiEdit: document.querySelector("#qi-ai-edit") as HTMLButtonElement,
  qiAiGenPrompt: document.querySelector("#qi-ai-gen-prompt") as HTMLInputElement,
  qiAiGenerate: document.querySelector("#qi-ai-generate") as HTMLButtonElement,
  qiDownload: document.querySelector("#qi-download") as HTMLButtonElement,
  qiReset: document.querySelector("#qi-reset") as HTMLButtonElement,
  qiFileInput: document.querySelector("#qi-file-input") as HTMLInputElement,
  qiSettingsToggle: document.querySelector("#qi-settings-toggle") as HTMLButtonElement,
  qiSettingsPanel: document.querySelector("#qi-settings-panel") as HTMLDivElement,
  qiBgApiKey: document.querySelector("#qi-bg-api-key") as HTMLInputElement,
  qiOpenrouterKey: document.querySelector("#qi-openrouter-key") as HTMLInputElement,

  applyAllToggle: document.querySelector("#apply-all-toggle") as HTMLButtonElement,
  // Speech settings panel
  smTtsVoice: document.querySelector("#sm-tts-voice") as HTMLSelectElement,
  smTtsSpeed: document.querySelector("#sm-tts-speed") as HTMLInputElement,
  smTtsSpeedLabel: document.querySelector("#sm-tts-speed-label") as HTMLSpanElement,
  smSttModel: document.querySelector("#sm-stt-model") as HTMLSelectElement,
  smSttLanguage: document.querySelector("#sm-stt-language") as HTMLSelectElement,
  // Summarize settings panel
  smSumModel: document.querySelector("#sm-sum-model") as HTMLSelectElement,
  smSumWordLimit: document.querySelector("#sm-sum-word-limit") as HTMLInputElement,
  smSumCorsProxy: document.querySelector("#sm-sum-cors-proxy") as HTMLButtonElement,
  // Compress tool UI
  compressDropZone: document.querySelector("#compress-drop-zone") as HTMLDivElement,
  compressWorkspace: document.querySelector("#compress-workspace") as HTMLDivElement,
  compressFileList: document.querySelector("#compress-file-list") as HTMLDivElement,
  compressFileInput: document.querySelector("#compress-file-input") as HTMLInputElement,
};

// ── Page transition helper ───────────────────────────────────────────────────
function animatePageIn(el: HTMLElement) {
  el.classList.remove("page-enter");
  void el.offsetWidth; // force reflow so re-adding class restarts animation
  el.classList.add("page-enter");
  el.addEventListener("animationend", () => el.classList.remove("page-enter"), { once: true });
}

// ── Recent file history ─────────────────────────────────────────────────────
interface RecentEntry { name: string; tool: string; time: number; }
const RECENT_KEY = "convert-recent-files";
const RECENT_MAX = 10;

function getRecentFiles(): RecentEntry[] {
  try { return JSON.parse(localStorage.getItem(RECENT_KEY) || "[]"); } catch { return []; }
}
function saveRecentFile(name: string, tool: string) {
  const list = getRecentFiles();
  list.unshift({ name, tool, time: Date.now() });
  // Deduplicate by name+tool, keep latest
  const seen = new Set<string>();
  const deduped = list.filter(e => {
    const key = e.name + "|" + e.tool;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(deduped.slice(0, RECENT_MAX))); } catch {}
}

const toolLabels: Record<string, string> = {
  convert: "Convert", compress: "Compress", image: "Image Tools",
  speech: "Text & Speech", summarize: "Summarize",
  ocr: "OCR", "pdf-editor": "PDF Editor",
};
const toolIcons: Record<string, string> = {
  convert: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 3 21 3 21 8"/><line x1="4" y1="20" x2="21" y2="3"/><polyline points="21 16 21 21 16 21"/><line x1="15" y1="15" x2="21" y2="21"/><line x1="4" y1="4" x2="9" y2="9"/></svg>',
  compress: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="4" y1="6" x2="20" y2="6"/><line x1="6" y1="10" x2="18" y2="10"/><line x1="8" y1="14" x2="16" y2="14"/><line x1="10" y1="18" x2="14" y2="18"/></svg>',
  image: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>',

  speech: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="23"/><line x1="8" y1="23" x2="16" y2="23"/></svg>',
  summarize: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
  ocr: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><circle cx="17.5" cy="17.5" r="3.5"/><line x1="22" y1="22" x2="20" y2="20"/></svg>',
  "pdf-editor": '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>',
};

function renderRecentFiles() {
  const container = document.getElementById("recent-history")!;
  const list = document.getElementById("recent-list")!;
  const entries = getRecentFiles();
  if (entries.length === 0) { container.classList.add("hidden"); return; }
  container.classList.remove("hidden");
  list.innerHTML = "";
  for (const entry of entries) {
    const btn = document.createElement("button");
    btn.className = "recent-item";
    const ago = formatTimeAgo(entry.time);
    btn.innerHTML = `
      <div class="recent-item-icon">${toolIcons[entry.tool] || toolIcons.convert}</div>
      <div class="recent-item-info">
        <div class="recent-item-name">${escapeHtml(entry.name)}</div>
        <div class="recent-item-meta">${escapeHtml(toolLabels[entry.tool] || entry.tool)}</div>
      </div>
      <span class="recent-item-time">${ago}</span>`;
    btn.addEventListener("click", () => showToolView(entry.tool as any));
    list.appendChild(btn);
  }
}

function escapeHtml(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function formatTimeAgo(ts: number) {
  const diff = Date.now() - ts;
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "Just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(ts).toLocaleDateString();
}

// ── Home page / tool navigation ──────────────────────────────────────────────
/** Which tool view is active, or null when on the home page */
let activeTool: "convert" | "compress" | "image" | "quick-image" | "speech" | "summarize" | "ocr" | "pdf-editor" | "editor" | null = null;
let ocrTool: { stopTts: () => void } | undefined;
let speechTool: { stopTts: () => void } | undefined;

const compressPage = document.querySelector("#compress-page") as HTMLElement;
const imagePage = document.querySelector("#image-page") as HTMLElement;
const quickImagePage = document.querySelector("#quick-image-page") as HTMLElement;
const speechPage = document.querySelector("#speech-page") as HTMLElement;
const summarizePage = document.querySelector("#summarize-page") as HTMLElement;
const ocrPage = document.querySelector("#ocr-page") as HTMLElement;
const pdfEditorPage = document.querySelector("#pdf-editor-page") as HTMLElement;
const editorPage    = document.querySelector("#editor-page")     as HTMLElement;

// ── Lazy AI-tool initialization ──────────────────────────────────────────────
// Each tool module (and its heavy deps) is imported and initialized the first
// time its view is opened, then memoized. This keeps speech/summarize/OCR/PDF/
// editor code out of the initial bundle for users who never open those tools.
const toolInitPromises = new Map<string, Promise<void>>();
function ensureToolInit(tool: string): Promise<void> {
  const existing = toolInitPromises.get(tool);
  if (existing) return existing;
  let p: Promise<void>;
  switch (tool) {
    case "speech":
      p = import("./speech-tool.js").then(m => { speechTool = m.initSpeechTool(); });
      break;
    case "summarize":
      p = import("./summarize-tool.js").then(m => { m.initSummarizeTool(); });
      break;
    case "ocr":
      p = import("./ocr-tool.js").then(m => { ocrTool = m.initOcrTool(); });
      break;
    case "pdf-editor":
      p = import("./pdf-editor-tool.js").then(m => { m.initPdfEditorTool(); });
      break;
    case "editor":
      p = import("./editor-page.js").then(m => { m.initEditorPage(); });
      break;
    default:
      return Promise.resolve();
  }
  // On failure, drop the memo so a later open can retry.
  p = p.catch(err => { console.error(`[${tool}] init failed:`, err); toolInitPromises.delete(tool); });
  toolInitPromises.set(tool, p);
  return p;
}

function showHomePage() {
  if (activeTool === "image" && !imageEditor.mayLeave()) return;
  // Clean up tool state when navigating away
  if (activeTool === "compress") compressResetState();
  if (activeTool === "image") imgResetState();
  if (activeTool === "quick-image") qiResetState();
  if (activeTool === "ocr") ocrTool?.stopTts();
  if (activeTool === "speech") speechTool?.stopTts();
  activeTool = null;
  document.body.classList.add("tool-view-hidden");
  document.body.removeAttribute("data-tool");
  ui.homePage.classList.remove("hidden");
  ui.backToHome.classList.add("hidden");
  compressPage.classList.add("hidden");
  imagePage.classList.add("hidden");
  quickImagePage.classList.add("hidden");
  speechPage.classList.add("hidden");
  summarizePage.classList.add("hidden");
  ocrPage.classList.add("hidden");
  pdfEditorPage.classList.add("hidden");
  editorPage.classList.add("hidden");
  animatePageIn(ui.homePage);
  renderRecentFiles();
}

function showToolView(tool: "convert" | "compress" | "image" | "quick-image" | "speech" | "summarize" | "ocr" | "pdf-editor" | "editor") {
  if (activeTool === "image" && tool !== "image" && !imageEditor.mayLeave()) return;
  // Clean up tool state when switching away
  if (activeTool === "compress" && tool !== "compress") compressResetState();
  if (activeTool === "image" && tool !== "image") imgResetState();
  if (activeTool === "quick-image" && tool !== "quick-image") qiResetState();
  if (activeTool === "ocr" && tool !== "ocr") ocrTool?.stopTts();
  if (activeTool === "speech" && tool !== "speech") speechTool?.stopTts();
  activeTool = tool;
  // Lazily load+init the tool module on first open (no-op for non-AI tools).
  void ensureToolInit(tool);
  document.body.classList.remove("tool-view-hidden");
  document.body.setAttribute("data-tool", tool);
  ui.homePage.classList.add("hidden");
  ui.backToHome.classList.remove("hidden");

  compressPage.classList.add("hidden");
  imagePage.classList.add("hidden");
  quickImagePage.classList.add("hidden");
  speechPage.classList.add("hidden");
  summarizePage.classList.add("hidden");
  ocrPage.classList.add("hidden");
  pdfEditorPage.classList.add("hidden");
  editorPage.classList.add("hidden");

  let pageEl: HTMLElement | null = null;
  if (tool === "compress") {
    compressPage.classList.remove("hidden");
    pageEl = compressPage;
    // Auto-enable compression — always on for compress tool
    if (!compressEnabled) {
      compressEnabled = true;
      try { localStorage.setItem("convert-compress", "true"); } catch {}
    }
    // Show drop zone, hide workspace (fresh state)
    ui.compressDropZone?.classList.remove("hidden");
    ui.compressWorkspace?.classList.add("hidden");
  } else if (tool === "image") {
    imagePage.classList.remove("hidden");
    pageEl = imagePage;
    syncImageSettingsUI();
  } else if (tool === "quick-image") {
    quickImagePage.classList.remove("hidden");
    pageEl = quickImagePage;
  } else if (tool === "speech") {
    speechPage.classList.remove("hidden");
    pageEl = speechPage;
  } else if (tool === "summarize") {
    summarizePage.classList.remove("hidden");
    pageEl = summarizePage;
  } else if (tool === "ocr") {
    ocrPage.classList.remove("hidden");
    pageEl = ocrPage;
  } else if (tool === "pdf-editor") {
    pdfEditorPage.classList.remove("hidden");
    pageEl = pdfEditorPage;
  } else if (tool === "editor") {
    editorPage.classList.remove("hidden");
    pageEl = editorPage;
  } else if (tool === "convert") {
    pageEl = document.getElementById("file-area");
  }
  if (pageEl) animatePageIn(pageEl);
  updateProcessButton();
}

// Start on the home page
document.body.classList.add("tool-view-hidden");
renderRecentFiles();

// Clear recent history
document.getElementById("recent-clear")?.addEventListener("click", () => {
  try { localStorage.removeItem(RECENT_KEY); } catch {}
  renderRecentFiles();
});

// Back button
ui.backToHome.addEventListener("click", showHomePage);

// Home card clicks — sub-buttons get priority, otherwise fall through to card's data-tool
for (const card of document.querySelectorAll<HTMLButtonElement>(".home-card")) {
  card.addEventListener("click", (e) => {
    // Check if a sub-button was clicked
    const sub = (e.target as HTMLElement).closest(".home-card-sub") as HTMLElement | null;
    if (sub && sub.dataset.tool) {
      e.stopPropagation();
      const tool = sub.dataset.tool as "convert" | "compress" | "image" | "quick-image" | "speech" | "summarize" | "ocr" | "pdf-editor" | "editor";
      showToolView(tool);
      return;
    }
    const tool = card.dataset.tool as "convert" | "compress" | "image" | "quick-image" | "speech" | "summarize" | "ocr" | "pdf-editor" | "editor";
    if (tool) showToolView(tool);
  });
}

// Clicking logo goes home
document.querySelector("#logo")?.addEventListener("click", showHomePage);

// Apply caching preference early — before any AI model is loaded.
requestPersistentStorage();

// On first visit, ask user if they want to cache models locally.
showCachePrompt();

// Speech, summarize, OCR and PDF-editor tools are initialized lazily on first
// open via ensureToolInit() in showToolView() — no eager init at startup.

// ── Speech settings panel ───────────────────────────────────────────────────
// Restore saved values into settings selects
if (ui.smTtsVoice) showVoice(ui.smTtsVoice, ttsVoiceDefault);
if (ui.smTtsSpeed) { ui.smTtsSpeed.value = ttsSpeedDefault; if (ui.smTtsSpeedLabel) ui.smTtsSpeedLabel.textContent = `${parseFloat(ttsSpeedDefault).toFixed(1)}x`; }
if (ui.smSttModel) ui.smSttModel.value = sttModelDefault;
if (ui.smSttLanguage) ui.smSttLanguage.value = sttLanguageDefault;

ui.smTtsVoice?.addEventListener("change", () => {
  ttsVoiceDefault = ui.smTtsVoice.value;
  try { localStorage.setItem("convert-tts-voice", ttsVoiceDefault); } catch {}
  const el = document.getElementById("speech-tts-voice") as HTMLSelectElement | null;
  if (el) showVoice(el, ttsVoiceDefault);
});
ui.smTtsSpeed?.addEventListener("input", () => {
  ttsSpeedDefault = ui.smTtsSpeed.value;
  if (ui.smTtsSpeedLabel) ui.smTtsSpeedLabel.textContent = `${parseFloat(ttsSpeedDefault).toFixed(1)}x`;
  try { localStorage.setItem("convert-tts-speed", ttsSpeedDefault); } catch {}
  const el = document.getElementById("speech-tts-speed") as HTMLInputElement | null;
  const lbl = document.getElementById("speech-tts-speed-label") as HTMLSpanElement | null;
  const disp = document.getElementById("speech-tts-speed-display") as HTMLSpanElement | null;
  const val = `${parseFloat(ttsSpeedDefault).toFixed(1)}x`;
  if (el) el.value = ttsSpeedDefault;
  if (lbl) lbl.textContent = val;
  if (disp) disp.textContent = val;
});
ui.smSttModel?.addEventListener("change", () => {
  sttModelDefault = ui.smSttModel.value;
  try { localStorage.setItem("convert-stt-model", sttModelDefault); } catch {}
  const mic = document.getElementById("speech-stt-mic-model") as HTMLSelectElement | null;
  const file = document.getElementById("speech-stt-file-model") as HTMLSelectElement | null;
  if (mic) mic.value = sttModelDefault;
  if (file) file.value = sttModelDefault;
});
ui.smSttLanguage?.addEventListener("change", () => {
  sttLanguageDefault = ui.smSttLanguage.value;
  try { localStorage.setItem("convert-stt-language", sttLanguageDefault); } catch {}
  const mic = document.getElementById("speech-stt-lang") as HTMLSelectElement | null;
  const file = document.getElementById("speech-stt-file-lang") as HTMLSelectElement | null;
  if (mic) mic.value = sttLanguageDefault;
  if (file) file.value = sttLanguageDefault;
});

// ── Summarize settings panel ─────────────────────────────────────────────────
// Model selector
const sumModelDefault = (() => { try { return localStorage.getItem("convert-sum-model") ?? "distilbart-12-6"; } catch { return "distilbart-12-6"; } })();
if (ui.smSumModel) ui.smSumModel.value = sumModelDefault;
ui.smSumModel?.addEventListener("change", () => {
  try { localStorage.setItem("convert-sum-model", ui.smSumModel.value); } catch {}
});

if (ui.smSumWordLimit) ui.smSumWordLimit.value = sumWordLimitDefault;
ui.smSumWordLimit?.addEventListener("change", () => {
  sumWordLimitDefault = ui.smSumWordLimit.value;
  try { localStorage.setItem("convert-sum-word-limit", sumWordLimitDefault); } catch {}
  const toolInput = document.getElementById("sum-word-limit") as HTMLInputElement | null;
  if (toolInput) toolInput.value = sumWordLimitDefault;
});

// CORS proxy toggle
let sumCorsProxy: boolean = loadSetting("convert-sum-cors-proxy", false);
if (ui.smSumCorsProxy) {
  ui.smSumCorsProxy.classList.toggle("active", sumCorsProxy);
  ui.smSumCorsProxy.addEventListener("click", () => {
    sumCorsProxy = !sumCorsProxy;
    ui.smSumCorsProxy.classList.toggle("active", sumCorsProxy);
    try { localStorage.setItem("convert-sum-cors-proxy", String(sumCorsProxy)); } catch {}
    // Notify summarize-tool module
    window.dispatchEvent(new CustomEvent("sum-cors-proxy-change", { detail: sumCorsProxy }));
  });
}

// ── OCR settings panel ──────────────────────────────────────────────────────
const smOcrLang = document.querySelector("#sm-ocr-lang") as HTMLSelectElement;
const ocrLangDefault = (() => { try { return localStorage.getItem("convert-ocr-lang") ?? "eng"; } catch { return "eng"; } })();
if (smOcrLang) smOcrLang.value = ocrLangDefault;
smOcrLang?.addEventListener("change", () => {
  try { localStorage.setItem("convert-ocr-lang", smOcrLang.value); } catch {}
  const toolSelect = document.getElementById("ocr-lang") as HTMLSelectElement | null;
  if (toolSelect) toolSelect.value = smOcrLang.value;
});

// ── PDF Editor settings panel ──────────────────────────────────────────────
const smPdeBrushSize = document.querySelector("#sm-pde-brush-size") as HTMLInputElement;
const smPdeFontSize = document.querySelector("#sm-pde-font-size") as HTMLInputElement;
const pdeBrushDefault = (() => { try { return localStorage.getItem("convert-pde-brush") ?? "3"; } catch { return "3"; } })();
const pdeFontDefault = (() => { try { return localStorage.getItem("convert-pde-font") ?? "16"; } catch { return "16"; } })();
if (smPdeBrushSize) smPdeBrushSize.value = pdeBrushDefault;
if (smPdeFontSize) smPdeFontSize.value = pdeFontDefault;
smPdeBrushSize?.addEventListener("change", () => {
  try { localStorage.setItem("convert-pde-brush", smPdeBrushSize.value); } catch {}
});
smPdeFontSize?.addEventListener("change", () => {
  try { localStorage.setItem("convert-pde-font", smPdeFontSize.value); } catch {}
});

// ── Settings modal ──────────────────────────────────────────────────────────
const smNavBtns = document.querySelectorAll<HTMLButtonElement>(".sm-nav-btn");
const smPanels = document.querySelectorAll<HTMLDivElement>(".sm-panel");

function openSettings(panel?: string) {
  const sidebar = ui.settingsModal.querySelector(".sm-sidebar") as HTMLElement;
  if (activeTool) {
    // On a tool page: hide sidebar, show only that tool's panel + general
    sidebar.classList.add("hidden");
    ui.settingsModal.classList.add("sm-no-sidebar");
    // Build a simple tab bar for the two panels
    const toolPanel = activeTool === "compress" ? "compress" : activeTool === "image" ? "image" : activeTool === "speech" ? "speech" : activeTool === "summarize" ? "summarize" : activeTool === "ocr" ? "ocr" : activeTool === "pdf-editor" ? "pdf-editor" : "convert";
    switchSettingsPanel(panel || toolPanel);
    // Show only relevant nav items
    smNavBtns.forEach(b => {
      const p = b.dataset.panel;
      b.classList.toggle("hidden", p !== toolPanel && p !== "convert");
    });
  } else {
    // Home page: show full sidebar
    sidebar.classList.remove("hidden");
    ui.settingsModal.classList.remove("sm-no-sidebar");
    smNavBtns.forEach(b => b.classList.remove("hidden"));
    if (panel) switchSettingsPanel(panel);
  }
  ui.settingsModal.classList.remove("hidden");
  ui.settingsOverlay.classList.remove("hidden");
  refreshCacheStats();
}

function closeSettings() {
  ui.settingsModal.classList.add("hidden");
  ui.settingsOverlay.classList.add("hidden");
}

function switchSettingsPanel(panelName: string) {
  smNavBtns.forEach(b => b.classList.toggle("active", b.dataset.panel === panelName));
  smPanels.forEach(p => {
    // General panel stays visible alongside the active tool panel
    const isGeneral = p.dataset.panel === "convert";
    const isActive = p.dataset.panel === panelName;
    const showAsSecondary = isGeneral && activeTool !== null && panelName !== "convert";
    p.classList.toggle("active", isActive || showAsSecondary);
    p.classList.toggle("sm-general-secondary", showAsSecondary);
  });
}

// Nav button clicks
for (const btn of smNavBtns) {
  btn.addEventListener("click", () => {
    if (btn.dataset.panel) switchSettingsPanel(btn.dataset.panel);
  });
}

// Close on overlay click, close button, or Escape
ui.settingsOverlay.addEventListener("click", closeSettings);
document.getElementById("settings-close-btn")?.addEventListener("click", closeSettings);
window.addEventListener("keydown", e => {
  if (e.key === "Escape") {
    // Priority 1: close settings / logs modals
    if (!ui.settingsModal.classList.contains("hidden")) { closeSettings(); return; }
    if (!ui.logsPopout.classList.contains("hidden")) { closeLogs(); return; }
    // Priority 2: close TTS overlay (back to tool page)
    const ocrTtsOverlay = document.getElementById("ocr-tts-overlay");
    const speechTtsOverlay = document.getElementById("speech-tts-overlay");
    if (activeTool === "ocr" && ocrTtsOverlay && !ocrTtsOverlay.classList.contains("hidden")) { ocrTool?.stopTts(); return; }
    if (activeTool === "speech" && speechTtsOverlay && !speechTtsOverlay.classList.contains("hidden")) { speechTool?.stopTts(); return; }
    // Priority 3: go back to home from any tool page
    if (activeTool !== null) { showHomePage(); return; }
  }
  // Enter key triggers Convert button (unless typing in an input/textarea)
  if (e.key === "Enter" && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const tag = (e.target as HTMLElement)?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if (activeTool !== null) return; // don't trigger on tool pages
    if (!ui.convertButton.className.includes("disabled")) {
      ui.convertButton.click();
    }
  }
});

// "Configure settings" links on tool pages
for (const link of document.querySelectorAll<HTMLButtonElement>("[data-open-panel]")) {
  link.addEventListener("click", (e) => {
    e.preventDefault();
    openSettings(link.dataset.openPanel!);
  });
}

/** Active category filter for input and output lists */
let inputCategoryFilter = "all";
let outputCategoryFilter = "all";

/** Maps a format's category field to a filter group */
function getCategoryGroup(cat: string | string[] | undefined): string {
  const cats = Array.isArray(cat) ? cat : cat ? [cat] : [];
  for (const c of cats) {
    const lc = c.toLowerCase();
    if (lc === "image" || lc === "vector") return "image";
    if (lc === "video") return "video";
    if (lc === "data" || lc === "text") return "code";
  }
  if (cats.length === 0) return "other";
  return "other";
}

/** Applies both text search and category filter to a format list */
function applyCombinedFilter(list: HTMLDivElement, isInput: boolean) {
  const searchStr = (isInput ? ui.inputSearch : ui.outputSearch).value.trim().replace(/^\*?\./, "").toLowerCase();
  const activeCat = isInput ? inputCategoryFilter : outputCategoryFilter;

  for (const button of Array.from(list.children)) {
    if (!(button instanceof HTMLButtonElement)) continue;
    const formatIndex = button.getAttribute("format-index");

    // Text match
    let textMatch = true;
    if (searchStr) {
      let hasExtension = false;
      if (formatIndex) {
        const format = allOptions[parseInt(formatIndex)];
        hasExtension = format?.format.extension.toLowerCase().includes(searchStr);
      }
      const hasText = button.textContent!.toLowerCase().includes(searchStr);
      textMatch = hasExtension || hasText;
    }

    // Category match
    let catMatch = true;
    if (activeCat !== "all" && formatIndex) {
      const opt = allOptions[parseInt(formatIndex)];
      catMatch = getCategoryGroup(opt?.format.category) === activeCat;
    }

    button.style.display = (textMatch && catMatch) ? "" : "none";
  }
}

/**
 * Filters a list of butttons to exclude those not matching a substring.
 * @param list Button list (div) to filter.
 * @param string Substring for which to search.
 */
const filterButtonList = (list: HTMLDivElement, _string: string) => {
  const isInput = list === ui.inputList;
  applyCombinedFilter(list, isInput);
}

/**
 * Handles search box input by filtering its parent container.
 * @param event Input event from an {@link HTMLInputElement}
 */
const searchHandler = (event: Event) => {
  const target = event.target;
  if (!(target instanceof HTMLInputElement)) return;

  const targetParentList = target.parentElement?.querySelector(".format-list");
  if (!(targetParentList instanceof HTMLDivElement)) return;

  const isInput = targetParentList === ui.inputList;
  applyCombinedFilter(targetParentList, isInput);
};

// Assign search handler to both search boxes
ui.inputSearch.oninput = searchHandler;
ui.outputSearch.oninput = searchHandler;

// Map clicks in the file selection area to the file input element
ui.fileSelectArea.onclick = () => {
  ui.fileInput.click();
};

/** Reset UI back to the initial upload prompt state */
function resetToUploadPrompt() {
  selectedFiles = [];
  allUploadedFiles = [];
  conversionQueue = [];
  currentQueueIndex = 0;
  ui.fileSelectArea.classList.remove("has-file");
  ui.fileSelectArea.innerHTML = `
    <h2>Drop files here</h2>
    <p><span id="drop-hint-text">or </span>click to browse</p>
    <button class="browse-btn" onclick="document.getElementById('file-input').click(); event.stopPropagation();">Browse files</button>
  `;
  activeFolderName = null;
  ui.archivePanel.classList.remove("visible");
  appendFolderButton();
  // Clear format selections
  const prevInput = ui.inputList.querySelector(".selected");
  if (prevInput) prevInput.className = "";
  const prevOutput = ui.outputList.querySelector(".selected");
  if (prevOutput) prevOutput.className = "";
  ui.convertButton.className = "disabled";
  ui.convertButton.textContent = "Convert";
  ui.convertButton.removeAttribute("data-process-mode");
  ui.inputSearch.value = "";
  ui.outputSearch.value = "";
  inputCategoryFilter = "all";
  outputCategoryFilter = "all";
  // Reset active states on category pills
  for (const btn of Array.from(document.querySelectorAll(".category-filter-btn"))) {
    btn.classList.toggle("active", btn.textContent === "All");
  }
  filterButtonList(ui.inputList, "");
  filterButtonList(ui.outputList, "");
}

/**
 * Renders thumbnail previews for all selected files inside the upload card.
 * Images show a real thumbnail; other file types show an extension badge.
 */
const renderFilePreviews = (files: File[]) => {
  ui.fileSelectArea.classList.add("has-file");
  ui.fileSelectArea.innerHTML = "";

  const header = document.createElement("div");
  header.className = "file-preview-header";

  const countLabel = document.createElement("span");
  if (conversionQueue.length > 1) {
    countLabel.textContent = `Group ${currentQueueIndex + 1} of ${conversionQueue.length} — ${files.length} file${files.length !== 1 ? "s" : ""}`;
  } else {
    countLabel.textContent = files.length === 1
      ? "1 file selected"
      : `${files.length} files selected`;
  }

  const addMoreBtn = document.createElement("button");
  addMoreBtn.className = "browse-btn";
  addMoreBtn.textContent = "+ Add more";
  addMoreBtn.onclick = (e) => {
    e.stopPropagation();
    ui.fileInput.click();
  };

  header.appendChild(countLabel);
  header.appendChild(addMoreBtn);
  ui.fileSelectArea.appendChild(header);

  const grid = document.createElement("div");
  grid.className = "file-preview-grid";

  for (const file of files) {
    const item = document.createElement("div");
    item.className = "file-preview-item";

    const thumb = document.createElement("div");
    thumb.className = "file-preview-thumb";

    if (file.type.startsWith("image/")) {
      const img = document.createElement("img");
      const url = URL.createObjectURL(file);
      img.onload = img.onerror = () => URL.revokeObjectURL(url);
      img.src = url;
      img.alt = file.name;
      thumb.appendChild(img);
    } else {
      const badge = document.createElement("div");
      badge.className = "file-ext-badge";
      badge.textContent = file.name.split(".").pop()?.toUpperCase() ?? "?";
      thumb.appendChild(badge);
    }

    const nameEl = document.createElement("div");
    nameEl.className = "file-preview-name";
    nameEl.textContent = file.name;
    nameEl.title = file.name;

    // Remove button
    const removeBtn = document.createElement("button");
    removeBtn.className = "file-remove-btn";
    removeBtn.textContent = "\u00D7";
    removeBtn.title = "Remove file";
    removeBtn.onclick = (e) => {
      e.stopPropagation();
      const idx = selectedFiles.indexOf(file);
      if (idx !== -1) selectedFiles.splice(idx, 1);
      const allIdx = allUploadedFiles.indexOf(file);
      if (allIdx !== -1) allUploadedFiles.splice(allIdx, 1);

      // Also update conversionQueue if active
      if (conversionQueue.length > 1) {
        conversionQueue[currentQueueIndex] = selectedFiles;
        if (selectedFiles.length === 0) {
          conversionQueue.splice(currentQueueIndex, 1);
          if (conversionQueue.length === 0) {
            resetToUploadPrompt();
            return;
          }
          if (currentQueueIndex >= conversionQueue.length) currentQueueIndex = conversionQueue.length - 1;
          presentQueueGroup(currentQueueIndex);
          return;
        }
      }

      if (selectedFiles.length === 0) {
        resetToUploadPrompt();
      } else {
        renderFilePreviews(selectedFiles);
        autoSelectInputFormat(selectedFiles[0]);
      }
    };

    item.appendChild(removeBtn);
    item.appendChild(thumb);
    item.appendChild(nameEl);
    grid.appendChild(item);
  }

  ui.fileSelectArea.appendChild(grid);
  ui.archivePanel.classList.add("visible");

  // Show folder indicator when in folder mode
  if (activeFolderName) {
    const indicator = document.createElement("div");
    indicator.className = "folder-indicator";
    indicator.innerHTML = `&#128193; <strong>${escapeHtml(activeFolderName)}</strong> &mdash; ${allUploadedFiles.length} file${allUploadedFiles.length !== 1 ? "s" : ""}`;
    header.insertBefore(indicator, header.firstChild);
  }
};

/**
 * Validates and stores user selected files. Works for both manual
 * selection and file drag-and-drop.
 * @param event Either a file input element's "change" event,
 * or a "drop" event.
 */
const fileSelectHandler = async (event: Event) => {

  let inputFiles;

  if (event instanceof DragEvent) {
    inputFiles = event.dataTransfer?.files;
    if (inputFiles) event.preventDefault();
  } else if (event instanceof ClipboardEvent) {
    const clipFiles = getClipboardFiles(event);
    if (clipFiles.length === 0) return;
    event.preventDefault();
    inputFiles = clipFiles as unknown as FileList;
  } else {
    const target = event.target;
    if (!(target instanceof HTMLInputElement)) return;
    inputFiles = target.files;
  }

  if (!inputFiles) return;
  const newFiles = Array.from(inputFiles);
  if (newFiles.length === 0) return;

  // Append to existing files if any, deduplicating by name+size
  const existing = new Set(allUploadedFiles.map(f => `${f.name}|${f.size}`));
  const merged = [...allUploadedFiles, ...newFiles.filter(f => !existing.has(`${f.name}|${f.size}`))];
  merged.sort((a, b) => a.name === b.name ? 0 : (a.name < b.name ? -1 : 1));
  const files = merged;
  allUploadedFiles = files;

  // Pre-scan files for magic-byte MIME detection before categorization
  await prescanFiles(files);

  // Determine if all files share the same media category
  const categories = new Set(files.map(f => getMediaCategory(f)));
  isSameCategoryBatch = categories.size === 1;

  if (isSameCategoryBatch) {
    // Same category: show all files, auto-select input format from first file
    conversionQueue = [];
    currentQueueIndex = 0;
    selectedFiles = files;
    renderFilePreviews(files);
    autoSelectInputFormat(files[0]);
  } else {
    // Mixed categories: group by media category and start queue
    const groupMap = new Map<string, File[]>();
    for (const file of files) {
      const cat = getMediaCategory(file);
      if (!groupMap.has(cat)) groupMap.set(cat, []);
      groupMap.get(cat)!.push(file);
    }
    conversionQueue = Array.from(groupMap.values());
    currentQueueIndex = 0;
    presentQueueGroup(currentQueueIndex);
  }
  updateProcessButton();

  // Reset file input so re-selecting the same file triggers change
  ui.fileInput.value = "";
};

/** Auto-select the input format button for a given file. */
function autoSelectInputFormat(file: File) {
  const buttons = Array.from(ui.inputList.children)
    .filter(button => button instanceof HTMLButtonElement && button.hasAttribute("format-index"))
    .map(button => ({ button: button as HTMLButtonElement, ...allOptions[Number(button.getAttribute("format-index"))] }));
  const match = pickInput(buttons, file, getCachedDetectedMime(file));

  if (match) {
    match.button.click();
    ui.inputSearch.value = match.format.mime;
  } else {
    // Don't keep the format of an earlier file
    const previous = ui.inputList.querySelector(".selected");
    if (previous) previous.className = "";
    if (!isSameCategoryBatch || allUploadedFiles.length < 2) ui.convertButton.className = "disabled";
    ui.inputSearch.value = file.name.split(".").pop()?.toLowerCase() || "";
  }
  filterButtonList(ui.inputList, ui.inputSearch.value);
}

/** Present a specific queue group for conversion */
function presentQueueGroup(index: number) {
  const group = conversionQueue[index];
  selectedFiles = group;
  renderFilePreviews(group);
  autoSelectInputFormat(group[0]);

  // Clear output selection
  const prevOutput = ui.outputList.querySelector(".selected");
  if (prevOutput) prevOutput.className = "";
  ui.convertButton.className = "disabled";
  updateProcessButton();
}

// Add the file selection handler to both the file input element and to
// the window as a drag-and-drop event, and to the clipboard paste event.
ui.fileInput.addEventListener("change", fileSelectHandler);
window.addEventListener("drop", (e) => {
  // On dedicated tool pages, let those tools handle drops
  if (activeTool === "compress" || activeTool === "image" || activeTool === "speech" || activeTool === "summarize" || activeTool === "ocr" || activeTool === "pdf-editor") return;
  fileSelectHandler(e);
});
window.addEventListener("dragover", e => e.preventDefault());
/** Extract File objects from a ClipboardEvent, checking both items and files.
 *  Renames generic clipboard image names (e.g. "image.png") to timestamped
 *  names so users can distinguish multiple pastes. */
function getClipboardFiles(e: ClipboardEvent): File[] {
  const files: File[] = [];
  const items = e.clipboardData?.items;
  if (items) {
    for (const item of items) {
      if (item.kind === "file") {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
  }
  // Fall back to clipboardData.files if items yielded nothing
  if (files.length === 0 && e.clipboardData?.files.length) {
    files.push(...Array.from(e.clipboardData.files));
  }
  // Rename generic clipboard image names like "image.png"
  return files.map(f => {
    if (/^image\.\w+$/.test(f.name)) {
      const ext = f.name.split(".").pop();
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      return new File([f], `clipboard-${stamp}.${ext}`, { type: f.type, lastModified: f.lastModified });
    }
    return f;
  });
}

window.addEventListener("paste", (e) => {
  // Don't intercept paste if the user is typing in an input, textarea, or
  // contentEditable element — let the browser handle normal text paste
  const active = document.activeElement;
  if (active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA" || (active as HTMLElement).isContentEditable)) {
    return;
  }

  const pastedFiles = getClipboardFiles(e);

  // On image page, redirect paste to image tools
  if (activeTool === "image" && pastedFiles.length > 0) {
    e.preventDefault();
    imgLoadFiles(pastedFiles);
    return;
  }

  fileSelectHandler(e);
});

// ── Folder input via hidden webkitdirectory input ──

/** Hidden input element for folder selection (works on all browsers) */
const folderInput = document.createElement("input");
folderInput.type = "file";
folderInput.setAttribute("webkitdirectory", "");
folderInput.style.display = "none";
document.body.appendChild(folderInput);

folderInput.addEventListener("change", async () => {
  const fileList = folderInput.files;
  if (!fileList || fileList.length === 0) return;

  // Filter out hidden/system files
  const files: File[] = [];
  for (let i = 0; i < fileList.length; i++) {
    const f = fileList[i];
    if (f.name.startsWith(".") || f.name.startsWith("_")) continue;
    files.push(f);
  }

  if (files.length === 0) {
    window.showPopup(
      `<h2>Empty folder</h2>` +
      `<p>No supported files found in this folder.</p>` +
      `<button onclick="window.hidePopup()">OK</button>`
    );
    folderInput.value = "";
    return;
  }

  // Extract folder name from webkitRelativePath (format: "FolderName/file.ext")
  const firstPath = (fileList[0] as any).webkitRelativePath as string || "";
  activeFolderName = firstPath.split("/")[0] || "Folder";

  // Sort alphabetically for consistency
  files.sort((a, b) => a.name.localeCompare(b.name));

  // Pre-scan files for magic-byte MIME detection before categorization
  await prescanFiles(files);

  // Feed into the existing pipeline
  allUploadedFiles = files;
  const categories = new Set(files.map(f => getMediaCategory(f)));
  isSameCategoryBatch = categories.size === 1;

  if (isSameCategoryBatch) {
    conversionQueue = [];
    currentQueueIndex = 0;
    selectedFiles = files;
    renderFilePreviews(files);
    autoSelectInputFormat(files[0]);
  } else {
    const groupMap = new Map<string, File[]>();
    for (const file of files) {
      const cat = getMediaCategory(file);
      if (!groupMap.has(cat)) groupMap.set(cat, []);
      groupMap.get(cat)!.push(file);
    }
    conversionQueue = Array.from(groupMap.values());
    currentQueueIndex = 0;
    presentQueueGroup(currentQueueIndex);
  }
  updateProcessButton();
  folderInput.value = "";
});

/** Append the "Open Folder" button to the file area */
function appendFolderButton() {
  const btn = document.createElement("button");
  btn.className = "browse-btn folder-btn";
  btn.textContent = "Open Folder";
  btn.onclick = (e) => {
    e.stopPropagation();
    folderInput.click();
  };
  ui.fileSelectArea.appendChild(btn);
}

// Inject the folder button on initial load
appendFolderButton();

/**
 * Display an on-screen popup.
 * @param html HTML content of the popup box.
 */
window.showPopup = function (html: string) {
  ui.popupBox.innerHTML = html;
  ui.popupBox.style.display = "block";
  ui.popupBackground.style.display = "block";
}
/** The button that had focus last outside the popup, to return to when it closes */
let popupOpener: HTMLButtonElement | null = null;
document.addEventListener("focusin", ({ target }) => {
  if (target instanceof Node && ui.popupBox.contains(target)) return;
  popupOpener = target instanceof HTMLButtonElement ? target : null;
});
/**
 * Hide the on-screen popup.
 */
window.hidePopup = function () {
  const wasOpen = ui.popupBox.style.display === "block";
  ui.popupBox.style.display = "none";
  ui.popupBackground.style.display = "none";
  if (wasOpen) popupOpener?.focus({ preventScroll: true });
}

const allOptions: Array<{ format: FileFormat, handler: FormatHandler }> = [];

window.supportedFormatCache = new Map();
window.traversionGraph = new TraversionGraph();

window.printSupportedFormatCache = () => {
  const entries = [];
  for (const entry of window.supportedFormatCache) {
    entries.push(withFFmpegCacheKey(entry));
  }
  return JSON.stringify(entries, null, 2);
}


/** Renders category filter pill buttons above a format list */
function renderCategoryFilters(container: HTMLDivElement, listEl: HTMLDivElement, isInput: boolean) {
  // Remove existing filter row if any
  container.querySelector(".category-filters")?.remove();

  const row = document.createElement("div");
  row.className = "category-filters";

  const categories = [
    { label: "All", value: "all" },
    { label: "Image", value: "image" },
    { label: "Video", value: "video" },
    { label: "Code", value: "code" },
    { label: "Other", value: "other" },
  ];

  for (const cat of categories) {
    const btn = document.createElement("button");
    btn.className = "category-filter-btn" + ((isInput ? inputCategoryFilter : outputCategoryFilter) === cat.value ? " active" : "");
    btn.textContent = cat.label;
    btn.type = "button";
    btn.onclick = () => {
      if (isInput) inputCategoryFilter = cat.value;
      else outputCategoryFilter = cat.value;
      // Update active states
      for (const b of Array.from(row.children) as HTMLButtonElement[]) {
        b.classList.remove("active");
      }
      btn.classList.add("active");
      applyCombinedFilter(listEl, isInput);
    };
    row.appendChild(btn);
  }

  // Insert between search input and the format-list div
  const formatList = container.querySelector(".format-list");
  if (formatList) {
    container.insertBefore(row, formatList);
  } else {
    container.appendChild(row);
  }
}

/** Start loading what the chosen conversion needs */
function warmUpSelection() {
  const [from, to] = [ui.inputList, ui.outputList].map(list => {
    const button = list.querySelector(".selected");
    return button ? allOptions[Number(button.getAttribute("format-index"))] : null;
  });
  if (selectedFiles.length && from && to && !getImpossibleReason(from.format, to.format)) {
    planWarmUp(from, to, simpleMode, handlers, canTryWebCodecs);
  } else cancelWarmUp();
}

async function buildOptionList () {

  allOptions.length = 0;
  ui.inputList.innerHTML = "";
  ui.outputList.innerHTML = "";

  // Track already-added formats for O(1) dedup in simple mode
  const seenInputs = new Set<string>();
  const seenOutputs = new Set<string>();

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
  window.supportedFormatCache = sortFormatCache(window.supportedFormatCache, handlers, requestedHandlers);

  for (const handler of handlers) {
    const supportedFormats = window.supportedFormatCache.get(handler.name);
    if (!supportedFormats) {
      console.warn(`Handler "${handler.name}" doesn't support any formats.`);
      continue;
    }
    for (const format of supportedFormats) {

      if (!format.mime) continue;

      allOptions.push({ format, handler });

      // In simple mode, display each input/output format only once
      let addToInputs = true, addToOutputs = true;
      if (simpleMode) {
        const key = `${format.mime}|${format.format}`;
        addToInputs = !seenInputs.has(key);
        addToOutputs = !seenOutputs.has(key);
        if ((!format.from || !addToInputs) && (!format.to || !addToOutputs)) continue;
        if (format.from && addToInputs) seenInputs.add(key);
        if (format.to && addToOutputs) seenOutputs.add(key);
      }

      const newOption = document.createElement("button");
      newOption.setAttribute("format-index", (allOptions.length - 1).toString());
      newOption.setAttribute("mime-type", format.mime);

      const formatDescriptor = format.format.toUpperCase();
      if (simpleMode) {
        // Hide any handler-specific information in simple mode
        const cleanName = format.name
          .split("(").join(")").split(")")
          .filter((_, i) => i % 2 === 0)
          .filter(c => c != "")
          .join(" ");
        newOption.appendChild(document.createTextNode(`${formatDescriptor} - ${cleanName} (${format.mime})`));
      } else {
        newOption.appendChild(document.createTextNode(`${formatDescriptor} - ${format.name} (${format.mime}) ${handler.name}`));
      }

      const clickHandler = (event: Event) => {
        if (!(event.target instanceof HTMLButtonElement)) return;

        // Restore queue grouping if archive mode had suspended it
        if (archiveSuspendedQueue) {
          // Deselect archive buttons
          ui.archiveFmtBtns.forEach(b => b.classList.remove("selected"));
          ui.createArchiveBtn.className = "disabled";
          restoreQueueFromArchive();
        }

        const targetParent = event.target.parentElement;
        const previous = targetParent?.getElementsByClassName("selected")?.[0];
        if (previous) previous.className = "";
        event.target.className = "selected";
        const inputSelected = ui.inputList.querySelector(".selected");
        // In same-category batch mode with mixed exact formats, only output selection is needed
        const outputSelected = ui.outputList.querySelector(".selected");
        if (isSameCategoryBatch && allUploadedFiles.length > 1 && outputSelected) {
          ui.convertButton.className = "";
          ui.convertButton.textContent = "Convert";
          ui.convertButton.removeAttribute("data-process-mode");
        } else if (inputSelected && outputSelected) {
          ui.convertButton.className = "";
          ui.convertButton.textContent = "Convert";
          ui.convertButton.removeAttribute("data-process-mode");
        } else {
          ui.convertButton.className = "disabled";
        }
        updateProcessButton();
        warmUpSelection();
      };

      if (format.from && addToInputs) {
        const clone = newOption.cloneNode(true) as HTMLButtonElement;
        clone.onclick = clickHandler;
        ui.inputList.appendChild(clone);
      }
      if (format.to && addToOutputs) {
        const clone = newOption.cloneNode(true) as HTMLButtonElement;
        clone.onclick = clickHandler;
        ui.outputList.appendChild(clone);
      }

    }
  }
  window.traversionGraph.init(window.supportedFormatCache, handlers, false, _deadRoutes);

  // Render category filters above each format list
  const inputContainer = ui.inputList.parentElement as HTMLDivElement;
  const outputContainer = ui.outputList.parentElement as HTMLDivElement;
  if (inputContainer) renderCategoryFilters(inputContainer, ui.inputList, true);
  if (outputContainer) renderCategoryFilters(outputContainer, ui.outputList, false);

  // Reset category filters on rebuild
  inputCategoryFilter = "all";
  outputCategoryFilter = "all";

  filterButtonList(ui.inputList, ui.inputSearch.value);
  filterButtonList(ui.outputList, ui.outputSearch.value);

  window.hidePopup();

}

// Expose handlers for the dead-route discovery script
(window as any)._handlers = handlers;

let _deadRoutes: DeadRoute[] | undefined;
(async () => {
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

ui.modeToggleButton.addEventListener("click", () => {
  simpleMode = !simpleMode;
  if (simpleMode) {
    ui.modeToggleButton.textContent = "Advanced mode";
    document.body.style.setProperty("--highlight-color", "#1C77FF");
  } else {
    ui.modeToggleButton.textContent = "Simple mode";
    document.body.style.setProperty("--highlight-color", "#FF6F1C");
  }
  buildOptionList();
});

// ──── Theme Toggle ────
function applyTheme(theme: string) {
  document.documentElement.classList.add("theme-transitioning");
  document.documentElement.setAttribute("data-theme", theme);
  try { localStorage.setItem("convert-theme", theme); } catch {}
  setTimeout(() => document.documentElement.classList.remove("theme-transitioning"), 350);
}
try {
  const savedTheme = localStorage.getItem("convert-theme");
  if (savedTheme) {
    applyTheme(savedTheme);
  } else {
    applyTheme(window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
  }
} catch { applyTheme("dark"); }

if (ui.themeToggle) {
  ui.themeToggle.addEventListener("click", () => {
    const current = document.documentElement.getAttribute("data-theme");
    applyTheme(current === "dark" ? "light" : "dark");
    applyMiniPaintTheme();
  });
}

// ──── Settings Modal Toggle ────
if (ui.settingsToggle) {
  ui.settingsToggle.addEventListener("click", () => {
    if (ui.settingsModal.classList.contains("hidden")) {
      // Auto-select panel matching current tool page
      const panel = activeTool === "compress" ? "compress"
                  : activeTool === "image" ? "image"
                  : activeTool === "speech" ? "speech"
                  : activeTool === "summarize" ? "summarize"
                  : activeTool === "ocr" ? "ocr"
                  : activeTool === "pdf-editor" ? "pdf-editor"
                  : undefined;
      openSettings(panel);
    } else {
      closeSettings();
    }
  });
}

// ──── Logs Modal Toggle ────
function openLogs() {
  ui.logsPopout.classList.remove("hidden");
  ui.logsOverlay.classList.remove("hidden");
  const list = document.getElementById("app-log-list");
  if (list) _renderAppLogInto(list);
}
function closeLogs() {
  ui.logsPopout.classList.add("hidden");
  ui.logsOverlay.classList.add("hidden");
}
if (ui.logsToggle) {
  ui.logsToggle.addEventListener("click", () => {
    if (ui.logsPopout.classList.contains("hidden")) {
      openLogs();
    } else {
      closeLogs();
    }
  });
}
if (ui.logsOverlay) {
  ui.logsOverlay.addEventListener("click", closeLogs);
}
const logsPopoutClose = document.getElementById("logs-popout-close");
if (logsPopoutClose) {
  logsPopoutClose.addEventListener("click", closeLogs);
}
document.getElementById("logs-close-mobile")?.addEventListener("click", closeLogs);

// ──── Accent Color Picker ────
const customSlot1 = document.getElementById("custom-slot-1") as HTMLButtonElement;
const customSlot2 = document.getElementById("custom-slot-2") as HTMLButtonElement;
const customSlot3 = document.getElementById("custom-slot-3") as HTMLButtonElement;
const saveCustomBtn = document.getElementById("save-custom-color") as HTMLButtonElement;
let nextCustomSlot = 1;

function updateNextSlotIndicator() {
  [customSlot1, customSlot2, customSlot3].forEach((el, i) => {
    el?.classList.toggle("custom-slot-next", i + 1 === nextCustomSlot);
  });
}

function applyAccent(color: string) {
  document.documentElement.style.setProperty("--accent", color);
  document.documentElement.style.setProperty("--highlight-color", color);
  try { localStorage.setItem("convert-accent", color); } catch {}
  ui.accentColors.forEach(dot => {
    dot.classList.toggle("active", dot.getAttribute("data-color") === color);
  });
  if (ui.customAccent) ui.customAccent.value = color;
}

function restoreCustomSlots() {
  try {
    const slots = [
      { key: "convert-custom-color-1", el: customSlot1 },
      { key: "convert-custom-color-2", el: customSlot2 },
      { key: "convert-custom-color-3", el: customSlot3 },
    ];
    for (const { key, el } of slots) {
      const c = localStorage.getItem(key);
      if (c && el) {
        el.style.setProperty("background", c, "important");
        el.setAttribute("data-color", c);
        el.classList.add("has-color");
      }
    }
  } catch {}
}
restoreCustomSlots();
updateNextSlotIndicator();

try {
  const savedAccent = localStorage.getItem("convert-accent") || "#7C3AED";
  applyAccent(savedAccent);
} catch { applyAccent("#7C3AED"); }

ui.accentColors.forEach(dot => {
  dot.addEventListener("click", () => {
    const color = dot.getAttribute("data-color");
    if (color) applyAccent(color);
    const slot = (dot as HTMLButtonElement).dataset["slot"];
    if (slot) {
      nextCustomSlot = parseInt(slot, 10);
      updateNextSlotIndicator();
    }
  });
});
if (ui.customAccent) {
  ui.customAccent.addEventListener("input", () => {
    applyAccent(ui.customAccent.value);
  });
}
if (saveCustomBtn) {
  saveCustomBtn.addEventListener("click", () => {
    const color = ui.customAccent?.value;
    if (!color) return;
    const slot = nextCustomSlot === 1 ? customSlot1 : nextCustomSlot === 2 ? customSlot2 : customSlot3;
    const key = `convert-custom-color-${nextCustomSlot}`;
    if (slot) {
      slot.style.setProperty("background", color, "important");
      slot.setAttribute("data-color", color);
      slot.classList.add("has-color");
    }
    try { localStorage.setItem(key, color); } catch {}
    applyAccent(color);
    nextCustomSlot = nextCustomSlot >= 3 ? 1 : nextCustomSlot + 1;
    updateNextSlotIndicator();
  });
}

// ──── Error Log Buttons ────
const copyLogBtn = document.getElementById("copy-log-btn");
if (copyLogBtn) {
  copyLogBtn.addEventListener("click", () => {
    const text = appLogBuffer
      .map(e => `[${e.time}] ${e.level.toUpperCase()} ${e.msg}`)
      .join("\n");
    if (!text) return;
    navigator.clipboard.writeText(text).then(() => {
      (copyLogBtn as HTMLButtonElement).textContent = "Copied!";
      setTimeout(() => { (copyLogBtn as HTMLButtonElement).textContent = "Copy log"; }, 2000);
    }).catch(() => {});
  });
}
const clearLogBtn = document.getElementById("clear-log-btn");
if (clearLogBtn) {
  clearLogBtn.addEventListener("click", () => {
    appLogBuffer.length = 0;
    const list = document.getElementById("app-log-list");
    if (list) _renderAppLogInto(list);
    const badge = document.getElementById("log-badge");
    if (badge) { badge.textContent = "0"; badge.classList.add("hidden"); }
  });
}

// ──── Auto-download Toggle ────
if (ui.autoDownloadToggle) {
  ui.autoDownloadToggle.classList.toggle("active", autoDownload);
  ui.autoDownloadToggle.addEventListener("click", () => {
    autoDownload = !autoDownload;
    ui.autoDownloadToggle.classList.toggle("active", autoDownload);
    try { localStorage.setItem("convert-auto-download", String(autoDownload)); } catch {};
  });
}

// ──── Archive Multi-file Output Toggle ────
if (ui.archiveMultiToggle) {
  ui.archiveMultiToggle.classList.toggle("active", archiveMultiOutput);
  ui.archiveMultiToggle.addEventListener("click", () => {
    archiveMultiOutput = !archiveMultiOutput;
    ui.archiveMultiToggle.classList.toggle("active", archiveMultiOutput);
    try { localStorage.setItem("convert-archive-multi", String(archiveMultiOutput)); } catch {}
  });
}

// ──── Remove Background Toggles ────
function updateBgUI() {
  // Correction only applies to local mode
  const correctionRow = ui.bgCorrectionToggle?.closest(".sm-switch-row");
  if (correctionRow) (correctionRow as HTMLElement).classList.toggle("hidden", bgMode === "api");
  if (ui.bgModelRow) ui.bgModelRow.classList.toggle("hidden", bgMode === "api");
  if (ui.bgModelSelect) ui.bgModelSelect.value = bgModel;
  // API key only shown in API mode
  if (ui.bgApiKeyRow) ui.bgApiKeyRow.classList.toggle("hidden", bgMode !== "api");
}

if (ui.removeBgToggle) {
  ui.removeBgToggle.classList.toggle("active", removeBg);
  ui.removeBgToggle.addEventListener("click", () => {
    removeBg = !removeBg;
    ui.removeBgToggle.classList.toggle("active", removeBg);
    updateBgUI();
    try { localStorage.setItem("convert-remove-bg-batch", String(removeBg)); } catch {}
    syncImageSettingsUI();
    updateProcessButton();
  });
}
updateBgUI();

if (ui.bgModeToggle) {
  ui.bgModeToggle.textContent = bgMode === "local" ? "Mode: Local" : "Mode: remove.bg API";
  ui.bgModeToggle.addEventListener("click", () => {
    bgMode = bgMode === "local" ? "api" : "local";
    ui.bgModeToggle.textContent = bgMode === "local" ? "Mode: Local" : "Mode: remove.bg API";
    updateBgUI();
    try { localStorage.setItem("convert-bg-mode", bgMode); } catch {}
    syncImageSettingsUI();
  });
}

ui.bgModelSelect?.addEventListener("change", () => {
  bgModel = ui.bgModelSelect.value === "detail" ? "detail" : "fast";
  try { localStorage.setItem("convert-bg-model", bgModel); } catch {}
});

if (ui.bgCorrectionToggle) {
  ui.bgCorrectionToggle.classList.toggle("active", bgCorrection);
  ui.bgCorrectionToggle.addEventListener("click", () => {
    bgCorrection = !bgCorrection;
    ui.bgCorrectionToggle.classList.toggle("active", bgCorrection);
    try { localStorage.setItem("convert-bg-correction", String(bgCorrection)); } catch {}
    syncImageSettingsUI();
  });
}

if (ui.bgApiKeyInput) {
  ui.bgApiKeyInput.value = bgApiKey;
  ui.bgApiKeyInput.addEventListener("input", () => {
    bgApiKey = ui.bgApiKeyInput.value.trim();
    try { localStorage.setItem("convert-bg-api-key", bgApiKey); } catch {}
    syncImageSettingsUI();
  });
}
if (ui.openrouterApiKeyInput) {
  ui.openrouterApiKeyInput.value = openrouterApiKey;
  ui.openrouterApiKeyInput.addEventListener("input", () => {
    openrouterApiKey = ui.openrouterApiKeyInput.value.trim();
    try { localStorage.setItem("convert-openrouter-key", openrouterApiKey); } catch {}
  });
}
updateBgUI();

// ──── Image Rescale Toggle ────
if (ui.rescaleToggle) {
  ui.rescaleToggle.classList.toggle("active", rescaleEnabled);
  if (ui.rescaleOptions) ui.rescaleOptions.classList.toggle("hidden", !rescaleEnabled);
  ui.rescaleToggle.addEventListener("click", () => {
    rescaleEnabled = !rescaleEnabled;
    ui.rescaleToggle.classList.toggle("active", rescaleEnabled);
    if (ui.rescaleOptions) ui.rescaleOptions.classList.toggle("hidden", !rescaleEnabled);
    try { localStorage.setItem("convert-rescale", String(rescaleEnabled)); } catch {}
    syncImageSettingsUI();
    updateProcessButton();
  });
}
function updateRescalePlaceholders() {
  if (!ui.rescaleWidthInput || !ui.rescaleHeightInput) return;
  if (rescaleLockRatio) {
    ui.rescaleWidthInput.placeholder = rescaleWidth > 0 ? "" : "auto";
    ui.rescaleHeightInput.placeholder = rescaleHeight > 0 ? "" : "auto";
  } else {
    ui.rescaleWidthInput.placeholder = "";
    ui.rescaleHeightInput.placeholder = "";
  }
}
if (ui.rescaleWidthInput) {
  if (rescaleWidth > 0) ui.rescaleWidthInput.value = String(rescaleWidth);
  ui.rescaleWidthInput.addEventListener("input", () => {
    rescaleWidth = parseInt(ui.rescaleWidthInput.value) || 0;
    if (rescaleLockRatio && rescaleWidth > 0 && ui.rescaleHeightInput) {
      rescaleHeight = 0;
      ui.rescaleHeightInput.value = "";
      try { localStorage.setItem("convert-rescale-height", "0"); } catch {}
    }
    updateRescalePlaceholders();
    try { localStorage.setItem("convert-rescale-width", String(rescaleWidth)); } catch {}
    syncImageSettingsUI();
    updateProcessButton();
  });
}
if (ui.rescaleHeightInput) {
  if (rescaleHeight > 0) ui.rescaleHeightInput.value = String(rescaleHeight);
  ui.rescaleHeightInput.addEventListener("input", () => {
    rescaleHeight = parseInt(ui.rescaleHeightInput.value) || 0;
    if (rescaleLockRatio && rescaleHeight > 0 && ui.rescaleWidthInput) {
      rescaleWidth = 0;
      ui.rescaleWidthInput.value = "";
      try { localStorage.setItem("convert-rescale-width", "0"); } catch {}
    }
    updateRescalePlaceholders();
    try { localStorage.setItem("convert-rescale-height", String(rescaleHeight)); } catch {}
    syncImageSettingsUI();
    updateProcessButton();
  });
}
if (ui.rescaleLockInput) {
  ui.rescaleLockInput.checked = rescaleLockRatio;
  ui.rescaleLockInput.addEventListener("change", () => {
    rescaleLockRatio = ui.rescaleLockInput.checked;
    if (rescaleLockRatio && rescaleWidth > 0 && rescaleHeight > 0) {
      // When locking with both set, keep width and clear height
      rescaleHeight = 0;
      if (ui.rescaleHeightInput) ui.rescaleHeightInput.value = "";
      try { localStorage.setItem("convert-rescale-height", "0"); } catch {}
    }
    updateRescalePlaceholders();
    try { localStorage.setItem("convert-rescale-lock", String(rescaleLockRatio)); } catch {}
    syncImageSettingsUI();
  });
}
updateRescalePlaceholders();

// ──── Privacy Mode Toggle ────
if (ui.privacyToggle) {
  ui.privacyToggle.classList.toggle("active", privacyMode);
  ui.privacyToggle.addEventListener("click", () => {
    privacyMode = !privacyMode;
    ui.privacyToggle.classList.toggle("active", privacyMode);
    try { localStorage.setItem("convert-privacy", String(privacyMode)); } catch {}
  });
}

// ──── Cache Management ────
function formatCacheSize(bytes: number): string {
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const val = bytes / Math.pow(1024, i);
  return `${val < 10 ? val.toFixed(2) : val < 100 ? val.toFixed(1) : Math.round(val)} ${units[i]}`;
}

async function refreshCacheStats() {
  if (ui.cacheTotalSize) ui.cacheTotalSize.textContent = "…";
  if (ui.cacheFileCount) ui.cacheFileCount.textContent = "…";
  const stats = await getCacheStats();
  if (ui.cacheTotalSize) ui.cacheTotalSize.textContent = formatCacheSize(stats.totalSize);
  if (ui.cacheFileCount) ui.cacheFileCount.textContent = String(stats.fileCount);
}

if (ui.cacheModelsToggle) {
  const cacheOn = (() => { try { return localStorage.getItem("convert-cache-models") === "yes"; } catch { return false; } })();
  ui.cacheModelsToggle.classList.toggle("active", cacheOn);
  ui.cacheModelsToggle.addEventListener("click", () => {
    const wasOn = ui.cacheModelsToggle.classList.contains("active");
    const nowOn = !wasOn;
    ui.cacheModelsToggle.classList.toggle("active", nowOn);
    try { localStorage.setItem("convert-cache-models", nowOn ? "yes" : "no"); } catch {}
    if (nowOn) {
      requestPersistentStorage();
      refreshCacheStats();
    } else {
      clearModelCache().then(() => refreshCacheStats());
    }
  });
}

if (ui.cacheRefreshBtn) {
  ui.cacheRefreshBtn.addEventListener("click", () => refreshCacheStats());
}

if (ui.cacheClearBtn) {
  ui.cacheClearBtn.addEventListener("click", async () => {
    await clearModelCache();
    await refreshCacheStats();
  });
}

if (ui.cacheClearAllBtn) {
  ui.cacheClearAllBtn.addEventListener("click", () => {
    if (confirm("This will clear all settings, cached files, and reload the page. Continue?")) {
      clearAllSiteData();
    }
  });
}

// ──── AI Acceleration Setting ────
if (ui.aiDeviceSelect) {
  try { const saved = localStorage.getItem("convert-ai-device"); if (saved) ui.aiDeviceSelect.value = saved; } catch {}
  ui.aiDeviceSelect.addEventListener("change", () => {
    try { localStorage.setItem("convert-ai-device", ui.aiDeviceSelect.value); } catch {}
    refreshVoices();
  });
}

// ──── Compression Settings ────

// Compression is always enabled on the compress tool page (no toggle needed)

/** Show the current settings in the pills on the compress page */
function updateCompressPills() {
  const set = (id: string, text: string) => { const el = document.getElementById(id); if (el) el.textContent = text; };
  set("cq-codec", compressWebmMode ? "WebM" : compressCodec === "h265" ? "H.265" : "H.264");
  set("cq-speed", { fast: "Fast", balanced: "Balanced", quality: "Quality" }[compressSpeed]);
  set("cq-target", compressTargetMB > 0 ? `${compressTargetMB} MB` : { small: "Smaller file", balanced: "Balanced", best: "Best quality" }[compressQuality]);
}
updateCompressPills();

if (ui.compressTargetInput) {
  if (compressTargetMB > 0) ui.compressTargetInput.value = String(compressTargetMB);
  ui.compressTargetInput.addEventListener("input", () => {
    compressTargetMB = parseFloat(ui.compressTargetInput.value) || 0;
    if (ui.compressPresetSelect) ui.compressPresetSelect.value = compressTargetMB > 0 ? "" : compressQuality;
    updateCompressPills();
    try { localStorage.setItem("convert-compress-target", String(compressTargetMB)); } catch {}
    updateProcessButton();
  });
}

if (ui.compressPresetSelect) {
  // Restore saved preset value
  if (compressTargetMB > 0) {
    const opts = Array.from(ui.compressPresetSelect.options);
    const match = opts.find(o => parseFloat(o.value) === compressTargetMB);
    ui.compressPresetSelect.value = match ? match.value : "";
  } else {
    ui.compressPresetSelect.value = compressQuality;
  }
  ui.compressPresetSelect.addEventListener("change", () => {
    const picked = ui.compressPresetSelect.value;
    if (picked in QUALITY_PRESETS) {
      compressQuality = picked as CompressQuality;
      try { localStorage.setItem("convert-compress-quality", compressQuality); } catch {}
    }
    const size = parseFloat(picked) || 0;
    compressTargetMB = size;
    updateCompressPills();
    if (ui.compressTargetInput) ui.compressTargetInput.value = size > 0 ? String(size) : "";
    try { localStorage.setItem("convert-compress-target", String(compressTargetMB)); } catch {}
    updateProcessButton();
  });
}

// Codec selection (H.264 / H.265)
const codecHints: Record<string, string> = {
  h264: "",
  h265: "H.265 produces ~50% smaller files but may not play on older devices. Falls back to H.264 if encoding stalls.",
};
function updateCodecHint() {
  if (ui.codecHint) {
    const hint = codecHints[compressCodec] ?? "";
    ui.codecHint.textContent = hint;
    ui.codecHint.classList.toggle("hidden", !hint);
  }
}
ui.codecPresetBtns.forEach(btn => {
  const codec = btn.getAttribute("data-codec") ?? "h264";
  btn.classList.toggle("selected", codec === compressCodec);
  btn.addEventListener("click", () => {
    compressCodec = codec as "h264" | "h265";
    ui.codecPresetBtns.forEach(b => b.classList.toggle("selected", b.getAttribute("data-codec") === codec));
    updateCodecHint();
    updateCompressPills();
    try { localStorage.setItem("convert-compress-codec", compressCodec); } catch {}
  });
});
updateCodecHint();

// Encoder speed preset
ui.speedPresetBtns.forEach(btn => {
  const speed = btn.getAttribute("data-speed") ?? "balanced";
  btn.classList.toggle("selected", speed === compressSpeed);
  btn.addEventListener("click", () => {
    compressSpeed = speed as "fast" | "balanced" | "quality";
    ui.speedPresetBtns.forEach(b => b.classList.toggle("selected", b.getAttribute("data-speed") === speed));
    updateCompressPills();
    try { localStorage.setItem("convert-compress-speed", compressSpeed); } catch {}
  });
});

// WebM mode toggle
if (ui.webmModeToggle) {
  ui.webmModeToggle.classList.toggle("active", compressWebmMode);
  if (ui.webmHint) ui.webmHint.classList.toggle("hidden", !compressWebmMode);
  ui.webmModeToggle.addEventListener("click", () => {
    compressWebmMode = !compressWebmMode;
    updateCompressPills();
    ui.webmModeToggle.classList.toggle("active", compressWebmMode);
    if (ui.webmHint) ui.webmHint.classList.toggle("hidden", !compressWebmMode);
    try { localStorage.setItem("convert-compress-webm", String(compressWebmMode)); } catch {}
  });
}

// ──── Output Tray: Download All / Clear ────
if (ui.downloadAllBtn) {
  ui.downloadAllBtn.addEventListener("click", () => {
    for (const item of Array.from(ui.outputTrayGrid.children)) {
      if (!(item instanceof HTMLElement)) continue;
      const url = item.getAttribute("data-blob-url");
      const name = item.getAttribute("data-file-name");
      if (url && name) triggerDownload(url, name);
    }
  });
}
if (ui.clearOutputBtn) {
  ui.clearOutputBtn.addEventListener("click", () => {
    for (const url of outputTrayUrls) URL.revokeObjectURL(url);
    outputTrayUrls.length = 0;
    ui.outputTrayGrid.innerHTML = "";
    ui.outputTray.classList.remove("visible");
  });
}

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

/** Why the last file can't be converted by any route, and the route that showed it (fine for other files) */
let _finalFailure: { message: string, path: ConvertPathNode[] | null } | null = null;
/** Such reasons since the last click on Convert */
const _failureReasons = new Set<string>();

function getFailureReasonsHtml(): string {
  return [..._failureReasons].slice(0, 5)
    .map(r => `<p>${r.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</p>`).join("");
}

/** Explain pairs that can only give an empty file, without trying every route */
function getImpossibleReason(from: FileFormat, to: FileFormat): string | null {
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

function showConversionFailedPopup(fromFmt: string, toFmt: string) {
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

let _conversionCancelled = false;
let _batchCancelled = false;
/** Settings of the conversion that is running, or null if they are all on Auto */
let _convertSettings: ConvertSettings | null = null;
let _inBatchMode = false;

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
function checkMemoryForFiles(files: File[]): boolean {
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
interface BatchFileState {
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
async function runConcurrent(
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
async function canTryWebCodecs(from: ConvertPathNode, to: ConvertPathNode): Promise<boolean> {
  if (![from, to].every(node => /^(video|audio)\//.test(node.format.mime ?? ""))) return false;
  // In advanced mode, respect the choice of another tool
  if (!simpleMode && to.handler.name !== "FFmpeg") return false;
  try {
    return (await import("./webcodecs-convert.ts")).canTryWebCodecs(from.format, to.format);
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
  const { convertWithWebCodecs } = await import("./webcodecs-convert.ts");
  const results: FileData[] = [];
  for (const file of files) {
    const result = await convertWithWebCodecs(file, to.format, isCancelled, onProgress, undefined, _convertSettings ?? undefined);
    if (!result) return null;
    results.push(result);
  }
  return results.length > 0 ? results : null;
}

async function convertFileDirectly(
  fileData: FileData,
  route: ConvertPathNode[],
  cancelToken: CancelToken
): Promise<FileData[] | null> {
  let files: FileData[] = [fileData];
  setSvgTraceTarget(route[route.length - 1].format);
  for (let i = 0; i < route.length - 1; i++) {
    if (cancelToken.cancelled || _batchCancelled) return null;
    // Needs no other tool, so it neither starts one nor waits for one
    if (route.length === 2) {
      const isCancelled = () => cancelToken.cancelled || _batchCancelled;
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
    const isCancelled = () => cancelToken.cancelled || _batchCancelled;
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
      const result = _convertSettings && i === route.length - 2
        // Each tool that takes part is waited for by itself
        ? await convertWithSettings(handlers, handler, files, inputFormat, route[i + 1].format, _convertSettings, inTurn)
        : await inTurn(handler, () => handler.doConvert(files, inputFormat, route[i + 1].format));
      if (!result?.length || result.some(c => !c.bytes.length)) return null;
      files = result;
    } catch (e) {
      // Stopped by the user, so it didn't fail
      if (_batchCancelled) cancelToken.cancelled = true;
      if (cancelToken.cancelled) return null;
      console.error(`[parallel] ${handler.name} error for ${fileData.name}:`, e);
      if (e instanceof FinalError && e.endsSearchFor(route.at(-1)!.format)) _failureReasons.add(e.message);
      return null;
    }
  }
  return files;
}

function showBatchProgressPopup(states: BatchFileState[]) {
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
  _conversionCancelled = true;
  window.traversionGraph.abortSearch();
  const handler = window._activeConversionHandler as any;
  if (handler?.cancel) handler.cancel();
};

/** Cancel everything — current conversion and entire batch */
window._cancelActiveConversion = () => {
  _conversionCancelled = true;
  _batchCancelled = true;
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
  const cancelButtons = _inBatchMode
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
        _convertSettings && i === path.length - 2
          ? convertWithSettings(handlers, handler, files, inputFormat, path[i + 1].format, _convertSettings, (other, run) => {
              if (_conversionCancelled) throw new Error("Cancelled");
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
      if (_conversionCancelled) return null;

      if (e instanceof FinalError && e.endsSearchFor(path.at(-1)!.format)) {
        console.error(handler.name, e.message);
        _finalFailure = { message: e.message, path };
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

      const retryButtons = _inBatchMode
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
  _conversionCancelled = false;
  _finalFailure = null;
  _lastSearchRoutesTried = 0;
  _attempts = new RouteAttempts();
  _popupDrawnAt = 0;

  const impossible = getImpossibleReason(from.format, to.format);
  if (impossible) {
    _finalFailure = { message: impossible, path: null };
    _failureReasons.add(impossible);
    return null;
  }

  // Show initial search popup with cancel button
  const searchCancelButtons = _inBatchMode
    ? `<button onclick="window._skipCurrentFile()">Skip File</button> <button onclick="window._cancelActiveConversion()">Cancel All</button>`
    : `<button onclick="window._cancelActiveConversion()">Cancel</button>`;
  ui.popupBox.innerHTML = `<h2>Finding conversion route...</h2>
    <p id="convert-search-status" class="search-status">Searching\u2026</p>
    <p id="convert-search-path" class="search-path"></p>
    ${searchCancelButtons}`;
  ui.popupBox.style.display = "block";
  ui.popupBackground.style.display = "block";

  // ── Fast path: video and audio via the browser's own codecs ──
  const fastFiles = await tryWebCodecs(files, from, to, () => _conversionCancelled, progress => {
    const el = document.getElementById("convert-search-status");
    if (el) el.textContent = `Converting with your browser's codecs\u2026 ${Math.min(Math.round(progress * 100), 99)}%`;
  });
  if (_conversionCancelled) return null;
  // The chosen format can be another tool's entry, but FFmpeg takes over if this fails for the next file
  const direct = getDirectStep(to);
  if (fastFiles) return { files: fastFiles, path: [from, direct ?? to] };
  // Otherwise FFmpeg converts between these formats in one step. The graph can miss that route,
  // or pick one that encodes twice.
  if (direct && await canTryWebCodecs(from, to)) {
    const converted = await attemptConvertPath(files, [from, direct]);
    if (converted || _conversionCancelled || _finalFailure) return converted;
  }

  // With settings, a file can also be rewritten in its own format
  if (_convertSettings && from.format.mime === to.format.mime && from.format.format === to.format.format) {
    if (_convertSettings.afterCutout) return { files, path: [from, to] };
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
  const shouldStop = () => _conversionCancelled || isSearchOverLimit();
  for await (const path of window.traversionGraph.searchPath(from, to, shouldStop)) {
    // In advanced mode, skip paths whose final handler doesn't match the
    // user's selected output handler.
    if (!simpleMode && to.handler && path.at(-1)?.handler.name !== to.handler.name) continue;
    _lastSearchRoutesTried++;
    // Use exact output format if the target handler supports it
    if (path.at(-1)?.handler === to.handler) {
      path[path.length - 1] = to;
    }
    firstPath ??= path;
    const convertResult = await attemptConvertPath(files, path);
    if (_conversionCancelled || _finalFailure) break; // user cancelled, or no route can work
    if (convertResult) {
      result = convertResult;
      break;
    }
    if (_attempts.failures >= 3 && !_attempts.inputWasRead && needsIntactFile(from.format)) {
      const reason = getBrokenFileReason(files, from.format);
      if (reason) {
        // The first route is fine for other files
        _finalFailure = { message: reason, path: firstPath };
        break;
      }
    }
    if (isSearchOverLimit()) break;
    // Path failed — dead end is already registered by attemptConvertPath,
    // the running generator will respect it on subsequent expansions.
  }

  window.traversionGraph.removePathEventListener(searchListener);
  clearTimeout(_popupTimer);
  if (!result && !_conversionCancelled && !_finalFailure && _attempts.failures > 0 && !_attempts.inputWasRead) {
    let message = getBrokenFileReason(files, from.format);
    if (!message && _attempts.failures >= MIN_FAILED_ROUTES && needsIntactFile(from.format)) {
      message = files.length === 1
        ? `No tool could read ${files[0].name}. It may be damaged or protected with a password.`
        : "No tool could read these files. One of them may be damaged or protected with a password.";
    }
    if (message) _finalFailure = { message, path: firstPath };
  }
  if (_finalFailure) _failureReasons.add(_finalFailure.message);
  _attempts = new RouteAttempts(); // frees the kept files
  return result;
}

/** Track blob URLs for cleanup */
const outputTrayUrls: string[] = [];
const OUTPUT_TRAY_MAX = 100;

/** Image extensions eligible for background removal */
const bgRemovalExts = new Set(["png", "webp", "avif", "tiff", "tif", "gif", "jpg", "jpeg", "bmp"]);

/** Extensions that support transparency — others get forced to PNG */
const alphaExts = new Set(["png", "webp", "avif", "tiff", "tif", "gif"]);

/** Strip metadata from an image by re-encoding through canvas */
async function stripImageMetadata(bytes: Uint8Array, ext: string): Promise<Uint8Array> {
  const blob = new Blob([bytes as BlobPart], { type: "image/" + ext });
  const url = URL.createObjectURL(blob);
  const img = new Image();
  await new Promise<void>((res, rej) => { img.onload = () => res(); img.onerror = rej; img.src = url; });
  URL.revokeObjectURL(url);

  const canvas = document.createElement("canvas");
  canvas.width = img.width;
  canvas.height = img.height;
  const ctx = canvas.getContext("2d")!;
  ctx.drawImage(img, 0, 0);

  const outMime = (ext === "webp") ? "image/webp" : (ext === "jpg" || ext === "jpeg") ? "image/jpeg" : "image/png";
  const outBlob = await new Promise<Blob>((res) => canvas.toBlob(b => res(b!), outMime, 1));
  return new Uint8Array(await outBlob.arrayBuffer());
}

/** Image formats a canvas can faithfully re-encode (lossless metadata strip) */
const canvasStripExts = new Set(["png", "jpg", "jpeg", "webp"]);

/** OOXML (ZIP-based Office) formats whose docProps hold metadata */
const ooxmlExts = new Set(["docx", "xlsx", "pptx", "docm", "xlsm", "pptm"]);

/** OpenDocument (ZIP-based) formats whose meta.xml holds metadata */
const odfExts = new Set(["odt", "ods", "odp", "odg", "ott", "ots", "otp"]);

/** Minimal empty OOXML core properties — replaces docProps/core.xml */
const EMPTY_OOXML_CORE =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n` +
  `<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ` +
  `xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" ` +
  `xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"></cp:coreProperties>`;

/** Minimal empty ODF document metadata — replaces meta.xml */
const EMPTY_ODF_META =
  `<?xml version="1.0" encoding="UTF-8"?>\n` +
  `<office:document-meta xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ` +
  `xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0" ` +
  `xmlns:dc="http://purl.org/dc/elements/1.1/" office:version="1.2"><office:meta/></office:document-meta>`;

/** Strip PDF Info dictionary + XMP metadata via pdf-lib */
async function stripPdfMetadata(bytes: Uint8Array): Promise<Uint8Array> {
  const { PDFDocument, PDFName } = await import("pdf-lib");
  // updateMetadata:false stops pdf-lib from re-stamping its own Producer/ModDate
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  doc.setTitle("");
  doc.setAuthor("");
  doc.setSubject("");
  doc.setKeywords([]);
  doc.setProducer("");
  doc.setCreator("");
  const epoch = new Date(0);
  doc.setCreationDate(epoch);
  doc.setModificationDate(epoch);
  // Drop the XMP metadata stream from the catalog if present
  try { doc.catalog.delete(PDFName.of("Metadata")); } catch {}
  return await doc.save();
}

/** Strip OOXML metadata: clear docProps/core.xml, drop custom.xml, blank app.xml identity fields */
async function stripOoxmlMetadata(bytes: Uint8Array): Promise<Uint8Array> {
  const zip = await JSZip.loadAsync(bytes);
  if (zip.file("docProps/core.xml")) zip.file("docProps/core.xml", EMPTY_OOXML_CORE);
  zip.remove("docProps/custom.xml");
  const app = zip.file("docProps/app.xml");
  if (app) {
    let xml = await app.async("string");
    xml = xml
      .replace(/<Company>[\s\S]*?<\/Company>/g, "<Company></Company>")
      .replace(/<Manager>[\s\S]*?<\/Manager>/g, "<Manager></Manager>");
    zip.file("docProps/app.xml", xml);
  }
  return await zip.generateAsync({ type: "uint8array" });
}

/** Strip ODF metadata: replace meta.xml, rebuilding so "mimetype" stays first and uncompressed */
async function stripOdfMetadata(bytes: Uint8Array): Promise<Uint8Array> {
  const src = await JSZip.loadAsync(bytes);
  const out = new JSZip();
  const mt = src.file("mimetype");
  if (mt) out.file("mimetype", await mt.async("uint8array"), { compression: "STORE" });
  for (const name of Object.keys(src.files)) {
    if (name === "mimetype") continue;
    const entry = src.files[name];
    if (entry.dir) { out.folder(name); continue; }
    if (name === "meta.xml") { out.file("meta.xml", EMPTY_ODF_META); continue; }
    out.file(name, await entry.async("uint8array"));
  }
  return await out.generateAsync({ type: "uint8array" });
}

/** Apply metadata stripping to image and document files if privacy mode is on */
async function applyMetadataStrip(files: FileData[]): Promise<FileData[]> {
  if (!privacyMode) return files;
  const result: FileData[] = [];
  for (const f of files) {
    const ext = f.name.split(".").pop()?.toLowerCase() ?? "";
    try {
      if (canvasStripExts.has(ext)) {
        result.push({ name: f.name, bytes: await stripImageMetadata(f.bytes, ext) });
      } else if (bgRemovalExts.has(ext)) {
        // gif/avif/tiff/bmp: a canvas can't faithfully re-encode these (it would
        // fall back to PNG under the wrong extension), so remux through FFmpeg
        // (-map_metadata -1, -c copy) to strip metadata without corruption.
        result.push({ name: f.name, bytes: await stripMetadataViaFFmpeg(f.bytes, ext) });
      } else if (ext === "pdf") {
        result.push({ name: f.name, bytes: await stripPdfMetadata(f.bytes) });
      } else if (ooxmlExts.has(ext)) {
        result.push({ name: f.name, bytes: await stripOoxmlMetadata(f.bytes) });
      } else if (odfExts.has(ext)) {
        result.push({ name: f.name, bytes: await stripOdfMetadata(f.bytes) });
      } else {
        result.push(f);
      }
    } catch (e) {
      console.warn(`Could not strip metadata from "${f.name}"; leaving file intact.`, e);
      result.push(f);
    }
  }
  return result;
}

/** Remove background via remove.bg API */
async function removeBgViaApi(fileBytes: Uint8Array, ext: string): Promise<Uint8Array> {
  if (!bgApiKey) throw new Error("No remove.bg API key provided. Add your key in Settings → Processing.");
  const sendBytes = privacyMode ? await stripImageMetadata(fileBytes, ext) : fileBytes;
  const fileName = privacyMode ? crypto.randomUUID().substring(0, 8) + "." + ext : "image." + ext;
  const formData = new FormData();
  formData.append("image_file", new Blob([sendBytes as BlobPart], { type: "image/" + ext }), fileName);
  formData.append("size", "auto");
  const resp = await fetch("https://api.remove.bg/v1.0/removebg", {
    method: "POST",
    headers: { "X-Api-Key": bgApiKey },
    body: formData,
    referrerPolicy: "no-referrer",
  });
  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`remove.bg API error (${resp.status}): ${errText}`);
  }
  return new Uint8Array(await resp.arrayBuffer());
}

/** MIME types of image extensions whose name differs from the subtype */
const imageMimeSubtypes: Record<string, string> = { jpg: "jpeg", tif: "tiff" };

/** Remove background on this device. Returns PNG bytes. */
async function removeBgLocal(f: FileData, ext: string, onProgress?: (msg: string) => void): Promise<Uint8Array> {
  let { bytes } = f;
  let mime = "image/" + (imageMimeSubtypes[ext] ?? ext);
  if (mime === "image/tiff") {
    // Most browsers can't decode TIFF
    bytes = await transcodeImage(bytes, "png");
    mime = "image/png";
  }
  return removeBackgroundLocally(bytes, mime, { model: bgModel, keepGraphics: bgCorrection, onProgress });
}

/** Give a PNG cutout the extension's real encoding, or fall back to a .png name */
async function finishCutout(png: Uint8Array, name: string, ext: string): Promise<FileData> {
  if (ext === "png") return { name, bytes: png };
  if (alphaExts.has(ext)) {
    try {
      return { name, bytes: await transcodeImage(png, ext) };
    } catch (e) {
      console.warn(`Could not encode the cutout as .${ext}; saving PNG instead.`, e);
    }
  }
  return { name: name.replace(/\.[^.]+$/, "") + ".png", bytes: png };
}

/** Apply background removal to image files if the toggle is on */
async function applyBgRemoval(files: FileData[]): Promise<FileData[]> {
  if (!removeBg) return files;
  const eligible = files.filter(f => {
    const ext = f.name.split(".").pop()?.toLowerCase() ?? "";
    return bgRemovalExts.has(ext);
  });
  if (eligible.length === 0) return files;

  const isApi = bgMode === "api";
  window.showPopup(
    `<h2>Removing background...</h2>` +
    `<p>${isApi ? "Sending" : "Processing"} ${eligible.length} image${eligible.length !== 1 ? "s" : ""}${isApi ? " to remove.bg" : ". This may take a moment on first run"}.</p>` +
    `<p id="bg-progress"></p>`
  );
  let done = 0;
  const showProgress = (msg: string) => {
    const el = document.querySelector("#bg-progress");
    if (el) el.textContent = eligible.length > 1 ? `Image ${done + 1} of ${eligible.length}: ${msg}` : msg;
  };
  await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

  const result: FileData[] = [];
  const failures: string[] = [];
  for (const f of files) {
    const ext = f.name.split(".").pop()?.toLowerCase() ?? "";
    if (!bgRemovalExts.has(ext)) {
      result.push(f);
      continue;
    }

    try {
      let outBytes = isApi
        ? await removeBgViaApi(f.bytes, ext)
        : await removeBgLocal(f, ext, showProgress);
      // Auto-resize remove.bg API output back to original dimensions
      if (isApi) outBytes = await resizeToMatch(outBytes, f.bytes);
      result.push(await finishCutout(outBytes, f.name, ext));
    } catch (e: any) {
      // One bad file must not discard the finished ones; keep it as it was.
      if (eligible.length === 1) throw e;
      console.error(`Background removal failed for "${f.name}":`, e);
      failures.push(`${f.name}: ${e?.message || e}`);
      result.push(f);
    }
    done++;
  }
  // Nothing succeeded (e.g. missing API key): fail the whole job as one error
  if (failures.length === eligible.length) throw new Error(`Background removal failed.\n${failures.join("\n")}`);
  if (failures.length > 0) {
    alert(`These images were kept with their background:\n${failures.join("\n")}`);
  }
  return result;
}

/** Resize a PNG to match the dimensions of a reference image */
async function resizeToMatch(imgBytes: Uint8Array, refBytes: Uint8Array): Promise<Uint8Array> {
  const [imgDims, refDims] = await Promise.all([
    getImageDimensions(imgBytes, "png"),
    getImageDimensions(refBytes, ""),
  ]);
  if (imgDims.w === refDims.w && imgDims.h === refDims.h) return imgBytes;
  return resizeImageBytes(imgBytes, "png", refDims.w, refDims.h);
}

/** Lazy-init ImageMagick WASM (called once, cached) */
let magickReady: Promise<void> | null = null;
async function ensureMagick() {
  if (!magickReady) {
    magickReady = (async () => {
      const { initializeImageMagick } = await import("@imagemagick/magick-wasm");
      const wasmResponse = await cdnFetch("magickWasm");
      const wasmBytes = new Uint8Array(await wasmResponse.arrayBuffer());
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await initializeImageMagick(wasmBytes as any);
    })();
  }
  await magickReady;
}

/** Get dimensions of an image from its bytes via ImageMagick */
async function getImageDimensions(bytes: Uint8Array, _ext: string): Promise<{ w: number; h: number }> {
  await ensureMagick();
  const { ImageMagick } = await import("@imagemagick/magick-wasm");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return ImageMagick.read(bytes as any, (img: any) => {
    return { w: img.width as number, h: img.height as number };
  });
}

/** Re-encode image bytes as another format via ImageMagick, keeping their size */
function transcodeImage(bytes: Uint8Array, ext: string): Promise<Uint8Array> {
  return resizeImageBytes(bytes, ext);
}

/** Resize image bytes to target dimensions via ImageMagick (lossless) */
async function resizeImageBytes(bytes: Uint8Array, ext: string, w?: number, h?: number): Promise<Uint8Array> {
  await ensureMagick();
  const { ImageMagick, MagickFormat } = await import("@imagemagick/magick-wasm");
  const extToMagickFormat: Record<string, typeof MagickFormat[keyof typeof MagickFormat]> = {
    png: MagickFormat.Png, webp: MagickFormat.WebP, avif: MagickFormat.Avif,
    tiff: MagickFormat.Tiff, tif: MagickFormat.Tiff, gif: MagickFormat.Gif,
    jpg: MagickFormat.Jpeg, jpeg: MagickFormat.Jpeg, bmp: MagickFormat.Bmp,
    ico: MagickFormat.Ico, svg: MagickFormat.Svg,
  };
  const fmt = extToMagickFormat[ext] ?? MagickFormat.Png;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return ImageMagick.read(bytes as any, (img: any) => {
    if (w && h) img.resize(w, h);
    img.quality = 100;
    return img.write(fmt, (out: any) => new Uint8Array(out));
  });
}

/** Image extensions eligible for rescaling */
const rescaleExts = new Set(["png", "webp", "avif", "tiff", "tif", "gif", "jpg", "jpeg", "bmp", "ico", "svg"]);

/** Inpainting model URLs */
const MIGAN_MODEL_URL = "https://huggingface.co/andraniksargsyan/migan/resolve/main/migan_pipeline_v2.onnx";
const LAMA_MODEL_URL = "https://huggingface.co/Carve/LaMa-ONNX/resolve/main/lama_fp32.onnx";

/**
 * MI-GAN's mask bounding-box and blending reductions. The WebGPU runtime miscomputes them for many
 * image sizes, which garbles the filled area, so they run on the CPU. The network
 * itself stays on the GPU.
 */
const MIGAN_CPU_NODES = ([["/ReduceMax", 12], ["/ReduceMin", 8], ["/ReduceSum", 2], ["/ReduceMean", 2]] as const)
  .flatMap(([name, count]) => Array.from({ length: count }, (_, i) => i ? `${name}_${i}` : name));

/** Lazy-load ONNX Runtime session for the selected inpainting model */
async function ensureInpaintSession() {
  const wanted = inpaintModel;
  // Re-create session if model selection changed
  if (inpaintSession && inpaintSessionModel === wanted) return inpaintSession;
  if (inpaintSession) { try { inpaintSession.release(); } catch {} inpaintSession = null; }

  const ort = await import("onnxruntime-web/webgpu");
  // Derived from the installed version so the JS glue and WASM can't drift apart
  ort.env.wasm.wasmPaths = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ort.env.versions.web}/dist/`;
  const url = wanted === "lama" ? LAMA_MODEL_URL : MIGAN_MODEL_URL;
  const modelResp = await cachedFetch(url);
  const modelBytes = new Uint8Array(await modelResp.arrayBuffer());
  // LaMa's Fourier convolutions (FFC) are incompatible with WebGPU — force WASM
  const providers: any[] = [];
  let forcedCpu = false;
  try { forcedCpu = localStorage.getItem("convert-ai-device") === "wasm"; } catch {}
  if (wanted !== "lama" && !forcedCpu && "gpu" in navigator && navigator.gpu) {
    providers.push({ name: "webgpu", forceCpuNodeNames: MIGAN_CPU_NODES });
  }
  providers.push("wasm");
  inpaintSession = await ort.InferenceSession.create(modelBytes.buffer, {
    executionProviders: providers,
  });
  inpaintSessionModel = wanted;
  return inpaintSession;
}

/** Run MI-GAN pipeline inpainting — accepts arbitrary resolution, uint8 in/out */
async function runMiganInpainting(imageBytes: Uint8Array, ext: string, maskImageData: ImageData): Promise<Uint8Array> {
  const ort = await import("onnxruntime-web/webgpu");
  const session = await ensureInpaintSession();

  // Load image to canvas at original size
  const blob = new Blob([imageBytes as BlobPart], { type: "image/" + ext });
  const blobUrl = URL.createObjectURL(blob);
  const img = new Image();
  await new Promise<void>((res, rej) => { img.onload = () => res(); img.onerror = rej; img.src = blobUrl; });
  URL.revokeObjectURL(blobUrl);

  const W = img.width, H = img.height;

  // Get image RGBA pixel data
  const imgCanvas = document.createElement("canvas");
  imgCanvas.width = W; imgCanvas.height = H;
  const imgCtx = imgCanvas.getContext("2d")!;
  imgCtx.drawImage(img, 0, 0);
  const imgData = imgCtx.getImageData(0, 0, W, H);

  // Convert image HWC RGBA → CHW RGB uint8
  const imgCHW = new Uint8Array(3 * H * W);
  for (let h = 0; h < H; h++) {
    for (let w = 0; w < W; w++) {
      const srcIdx = (h * W + w) * 4;
      imgCHW[0 * H * W + h * W + w] = imgData.data[srcIdx];     // R
      imgCHW[1 * H * W + h * W + w] = imgData.data[srcIdx + 1]; // G
      imgCHW[2 * H * W + h * W + w] = imgData.data[srcIdx + 2]; // B
    }
  }

  // Scale mask to image dimensions if needed
  const maskCanvas = document.createElement("canvas");
  maskCanvas.width = W; maskCanvas.height = H;
  const maskCtx = maskCanvas.getContext("2d")!;
  if (maskImageData.width !== W || maskImageData.height !== H) {
    const tmpCanvas = document.createElement("canvas");
    tmpCanvas.width = maskImageData.width; tmpCanvas.height = maskImageData.height;
    tmpCanvas.getContext("2d")!.putImageData(maskImageData, 0, 0);
    maskCtx.drawImage(tmpCanvas, 0, 0, W, H);
  } else {
    maskCtx.putImageData(maskImageData, 0, 0);
  }
  const maskData = maskCtx.getImageData(0, 0, W, H);

  // Convert mask: our drawn overlay alpha → MI-GAN convention (0=hole, 255=known)
  const maskCHW = new Uint8Array(1 * H * W);
  for (let i = 0; i < H * W; i++) {
    maskCHW[i] = maskData.data[i * 4 + 3] > 30 ? 0 : 255;
  }

  const imageTensor = new ort.Tensor("uint8", imgCHW, [1, 3, H, W]);
  const maskTensor = new ort.Tensor("uint8", maskCHW, [1, 1, H, W]);

  const feeds: Record<string, any> = {};
  feeds[session.inputNames[0]] = imageTensor;
  feeds[session.inputNames[1]] = maskTensor;

  const results = await session.run(feeds);
  const outTensor = results[session.outputNames[0]];
  const rawData = outTensor.data;
  const isFloat = outTensor.type === "float32";

  // Convert output CHW RGB → canvas RGBA (handle both uint8 and float32)
  const outCanvas = document.createElement("canvas");
  outCanvas.width = W; outCanvas.height = H;
  const outCtx = outCanvas.getContext("2d")!;
  const outImgData = outCtx.createImageData(W, H);
  const size = H * W;
  for (let h = 0; h < H; h++) {
    for (let w = 0; w < W; w++) {
      const dstIdx = (h * W + w) * 4;
      const r = rawData[0 * size + h * W + w] as number;
      const g = rawData[1 * size + h * W + w] as number;
      const b = rawData[2 * size + h * W + w] as number;
      outImgData.data[dstIdx] = isFloat ? Math.max(0, Math.min(255, Math.round(r))) : r;
      outImgData.data[dstIdx + 1] = isFloat ? Math.max(0, Math.min(255, Math.round(g))) : g;
      outImgData.data[dstIdx + 2] = isFloat ? Math.max(0, Math.min(255, Math.round(b))) : b;
      outImgData.data[dstIdx + 3] = imgData.data[dstIdx + 3]; // keep existing transparency
    }
  }
  outCtx.putImageData(outImgData, 0, 0);

  const outBlob = await new Promise<Blob>((res) => outCanvas.toBlob(b => res(b!), "image/png", 1));
  return new Uint8Array(await outBlob.arrayBuffer());
}

/** Run LaMa inpainting — fixed 512x512, float32, composited back to original resolution */
async function runLamaInpainting(imageBytes: Uint8Array, ext: string, maskImageData: ImageData): Promise<Uint8Array> {
  const ort = await import("onnxruntime-web/webgpu");
  const session = await ensureInpaintSession();

  const blob = new Blob([imageBytes as BlobPart], { type: "image/" + ext });
  const blobUrl = URL.createObjectURL(blob);
  const img = new Image();
  await new Promise<void>((res, rej) => { img.onload = () => res(); img.onerror = rej; img.src = blobUrl; });
  URL.revokeObjectURL(blobUrl);

  const origW = img.width, origH = img.height;

  // Resize image to 512x512
  const imgCanvas = document.createElement("canvas");
  imgCanvas.width = 512; imgCanvas.height = 512;
  const imgCtx = imgCanvas.getContext("2d")!;
  imgCtx.drawImage(img, 0, 0, 512, 512);
  const imgData = imgCtx.getImageData(0, 0, 512, 512);

  // Resize mask to 512x512 (process mask first so we can zero out masked image pixels)
  const maskCanvas = document.createElement("canvas");
  maskCanvas.width = maskImageData.width; maskCanvas.height = maskImageData.height;
  maskCanvas.getContext("2d")!.putImageData(maskImageData, 0, 0);
  const mask512 = document.createElement("canvas");
  mask512.width = 512; mask512.height = 512;
  const mask512Ctx = mask512.getContext("2d")!;
  mask512Ctx.drawImage(maskCanvas, 0, 0, 512, 512);
  const maskData = mask512Ctx.getImageData(0, 0, 512, 512);

  if (inpaintFeather) applyGaussianBlur(maskData, 512, 512, 5);

  // Binary mask tensor [1, 1, 512, 512]
  const maskTensor = new Float32Array(512 * 512);
  for (let i = 0; i < 512 * 512; i++) {
    maskTensor[i] = maskData.data[i * 4 + 3] > 30 ? 1.0 : 0.0;
  }

  // Image tensor [1, 3, 512, 512] float32 normalized to [0, 1]
  // LaMa expects masked image: zero out pixels in the masked region so the model
  // knows those areas need to be reconstructed (standard LaMa convention)
  const imgTensor = new Float32Array(3 * 512 * 512);
  for (let i = 0; i < 512 * 512; i++) {
    const keep = 1.0 - maskTensor[i]; // 0 for masked pixels, 1 for known pixels
    imgTensor[i] = (imgData.data[i * 4] / 255.0) * keep;
    imgTensor[512 * 512 + i] = (imgData.data[i * 4 + 1] / 255.0) * keep;
    imgTensor[2 * 512 * 512 + i] = (imgData.data[i * 4 + 2] / 255.0) * keep;
  }

  const inputNames = session.inputNames;
  const imgInputName = inputNames.find((n: string) => n.includes("image") || n === "image") ?? inputNames[0];
  const maskInputName = inputNames.find((n: string) => n.includes("mask") || n === "mask") ?? inputNames[1];

  const feeds: Record<string, any> = {};
  feeds[imgInputName] = new ort.Tensor("float32", imgTensor, [1, 3, 512, 512]);
  feeds[maskInputName] = new ort.Tensor("float32", maskTensor, [1, 1, 512, 512]);

  const results = await session.run(feeds);
  const outputData = results[session.outputNames[0]].data as Float32Array;

  // Detect output range: if max value > 2 the model outputs [0,255], otherwise [0,1]
  let maxVal = 0;
  for (let i = 0; i < outputData.length; i++) {
    if (outputData[i] > maxVal) maxVal = outputData[i];
  }
  const scale = maxVal > 2.0 ? 1.0 : 255.0;

  // Render 512x512 result
  const outCanvas = document.createElement("canvas");
  outCanvas.width = 512; outCanvas.height = 512;
  const outCtx = outCanvas.getContext("2d")!;
  const outImgData = outCtx.createImageData(512, 512);
  for (let i = 0; i < 512 * 512; i++) {
    outImgData.data[i * 4] = Math.max(0, Math.min(255, Math.round(outputData[i] * scale)));
    outImgData.data[i * 4 + 1] = Math.max(0, Math.min(255, Math.round(outputData[512 * 512 + i] * scale)));
    outImgData.data[i * 4 + 2] = Math.max(0, Math.min(255, Math.round(outputData[2 * 512 * 512 + i] * scale)));
    outImgData.data[i * 4 + 3] = 255;
  }
  outCtx.putImageData(outImgData, 0, 0);

  // Composite into original at full resolution — only replace masked pixels
  const finalCanvas = document.createElement("canvas");
  finalCanvas.width = origW; finalCanvas.height = origH;
  const finalCtx = finalCanvas.getContext("2d")!;
  finalCtx.drawImage(img, 0, 0);

  const maskOrigCanvas = document.createElement("canvas");
  maskOrigCanvas.width = origW; maskOrigCanvas.height = origH;
  maskOrigCanvas.getContext("2d")!.drawImage(maskCanvas, 0, 0, origW, origH);
  const maskOrigData = maskOrigCanvas.getContext("2d")!.getImageData(0, 0, origW, origH);

  const inpaintScaled = document.createElement("canvas");
  inpaintScaled.width = origW; inpaintScaled.height = origH;
  inpaintScaled.getContext("2d")!.drawImage(outCanvas, 0, 0, origW, origH);

  const finalData = finalCtx.getImageData(0, 0, origW, origH);
  const inpaintedData = inpaintScaled.getContext("2d")!.getImageData(0, 0, origW, origH);

  for (let i = 0; i < origW * origH; i++) {
    const a = maskOrigData.data[i * 4 + 3] / 255;
    if (a > 0.01) {
      finalData.data[i * 4] = Math.round(finalData.data[i * 4] * (1 - a) + inpaintedData.data[i * 4] * a);
      finalData.data[i * 4 + 1] = Math.round(finalData.data[i * 4 + 1] * (1 - a) + inpaintedData.data[i * 4 + 1] * a);
      finalData.data[i * 4 + 2] = Math.round(finalData.data[i * 4 + 2] * (1 - a) + inpaintedData.data[i * 4 + 2] * a);
    }
  }
  finalCtx.putImageData(finalData, 0, 0);

  const outBlob = await new Promise<Blob>((res) => finalCanvas.toBlob(b => res(b!), "image/png", 1));
  return new Uint8Array(await outBlob.arrayBuffer());
}

/** Run inpainting using the selected model */
async function runInpainting(imageBytes: Uint8Array, ext: string, maskImageData: ImageData): Promise<Uint8Array> {
  return inpaintModel === "lama"
    ? runLamaInpainting(imageBytes, ext, maskImageData)
    : runMiganInpainting(imageBytes, ext, maskImageData);
}

/** Separable box-blur approximation of Gaussian blur on ImageData alpha channel (O(n·r) per pass) */
function applyGaussianBlur(data: ImageData, w: number, h: number, radius: number) {
  const pixels = data.data;
  const size = w * h;
  const alphas = new Float32Array(size);
  for (let i = 0; i < size; i++) alphas[i] = pixels[i * 4 + 3];

  const tmp = new Float32Array(size);

  // 3-pass box blur approximates Gaussian
  let src = alphas, dst = tmp;
  for (let pass = 0; pass < 3; pass++) {
    // Horizontal pass
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let sum = 0, count = 0;
        for (let dx = -radius; dx <= radius; dx++) {
          const nx = Math.min(w - 1, Math.max(0, x + dx));
          sum += src[y * w + nx];
          count++;
        }
        dst[y * w + x] = sum / count;
      }
    }
    // Vertical pass
    const src2 = dst, dst2 = (pass < 2) ? (dst === tmp ? alphas : tmp) : alphas;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let sum = 0, count = 0;
        for (let dy = -radius; dy <= radius; dy++) {
          const ny = Math.min(h - 1, Math.max(0, y + dy));
          sum += src2[ny * w + x];
          count++;
        }
        dst2[y * w + x] = sum / count;
      }
    }
    src = dst2;
    dst = dst2 === tmp ? alphas : tmp;
  }
  for (let i = 0; i < size; i++) pixels[i * 4 + 3] = Math.round(alphas[i]);
}

/** Apply inpainting to files — now a no-op since inpainting is done interactively in miniPaint */
async function applyInpainting(files: FileData[]): Promise<FileData[]> {
  return files;
}

/** Apply user-specified rescaling to image files */
async function applyRescale(files: FileData[]): Promise<FileData[]> {
  if (!rescaleEnabled || (rescaleWidth <= 0 && rescaleHeight <= 0)) return files;

  const result: FileData[] = [];
  for (const f of files) {
    const ext = f.name.split(".").pop()?.toLowerCase() ?? "";
    if (!rescaleExts.has(ext)) {
      result.push(f);
      continue;
    }

    const dims = await getImageDimensions(f.bytes, ext);
    let targetW = rescaleWidth || 0;
    let targetH = rescaleHeight || 0;

    if (targetW > 0 && targetH <= 0) {
      // Only width set — calculate height from aspect ratio
      targetH = Math.round(dims.h * (targetW / dims.w));
    } else if (targetH > 0 && targetW <= 0) {
      // Only height set — calculate width from aspect ratio
      targetW = Math.round(dims.w * (targetH / dims.h));
    }

    if (targetW === dims.w && targetH === dims.h) {
      result.push(f);
      continue;
    }

    const resized = await resizeImageBytes(f.bytes, ext, targetW, targetH);
    result.push({ name: f.name, bytes: resized });
  }
  return result;
}

/** Apply processing steps gated by the active tool */
async function applyToolProcessing(files: FileData[]): Promise<FileData[]> {
  if (activeTool === "convert") {
    // Convert: BG removal (if switched on) → metadata strip (privacy)
    files = await applyBgRemoval(files);
    if (_convertSettings?.afterCutout) files = await applyAfterCutout(handlers, files, _convertSettings);
    // Chosen settings already took care of the metadata. This would encode the pictures once more.
    if (!_convertSettings) files = await applyMetadataStrip(files);
  } else if (activeTool === "compress") {
    // Compress: strip image metadata (privacy) + compression
    files = await applyMetadataStrip(files);
    files = await applyCompression(files);
  } else if (activeTool === "image") {
    // Image tools: inpainting → BG removal → metadata strip → rescale
    files = await applyInpainting(files);
    files = await applyBgRemoval(files);
    files = await applyMetadataStrip(files);
    files = await applyRescale(files);
  } else {
    // Fallback (shouldn't happen): run all
    files = await applyInpainting(files);
    files = await applyBgRemoval(files);
    files = await applyMetadataStrip(files);
    files = await applyRescale(files);
    files = await applyCompression(files);
  }
  return files;
}

/** Apply file compression: re-encodes video with adaptive CRF, optionally constrained to target size */
async function applyCompression(files: FileData[]): Promise<FileData[]> {
  if (!compressEnabled) return files;
  const targetBytes = compressTargetMB > 0 ? compressTargetMB * 1024 * 1024 : 0;
  compressionNotes = [];
  return await applyFileCompression(files, targetBytes, compressMode, compressSpeed, QUALITY_PRESETS[compressQuality].crf, compressCodec, compressWebmMode, compressQuality, compressionNotes);
}

/** Say which files came back as originals (or missed the target size) and why */
function getCompressionNotesHtml(): string {
  const messages: Record<CompressionNote["reason"], string> = {
    "not-smaller": "Original kept, compressing would not make it smaller:",
    "under-target": "Original kept, already under the target size:",
    "over-target": "Could not reach the target size:",
    "failed": "Could not be compressed, original kept:",
    "metadata-kept": "Metadata could not be removed from:",
  };
  return Object.entries(messages).map(([reason, text]) => {
    const names = compressionNotes.filter(n => n.reason === reason).map(n => escapeHtml(n.name));
    if (names.length === 0) return "";
    return `<p><b>${text}</b> ${names.slice(0, 5).join(", ")}${names.length > 5 ? ` and ${names.length - 5} more` : ""}</p>`;
  }).join("");
}

const videoCompressionExts = new Set([
  "mp4", "webm", "avi", "mov", "mkv", "flv", "wmv", "ogv", "m4v", "3gp", "ts", "mts",
]);

/** Image extensions for redirect suggestion */
const imageExts = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "ico", "avif", "tiff", "tif"]);

/** Last converted files (for redirect to another tool) */
let lastConvertedFiles: FileData[] = [];

/** Generate redirect suggestion HTML if all output files are images or all are videos */
function getRedirectSuggestionHtml(files: FileData[]): string {
  if (activeTool !== "convert" || files.length === 0) return "";
  const allImages = files.every(f => {
    const ext = f.name.split(".").pop()?.toLowerCase() ?? "";
    return imageExts.has(ext);
  });
  const allVideos = files.every(f => {
    const ext = f.name.split(".").pop()?.toLowerCase() ?? "";
    return videoCompressionExts.has(ext);
  });
  if (allImages) {
    return `<br><button class="popup-redirect-btn" data-redirect-tool="image">Continue to Image Tools &rarr;</button>`;
  }
  if (allVideos) {
    return `<br><button class="popup-redirect-btn" data-redirect-tool="compress">Continue to Compress &rarr;</button>`;
  }
  return "";
}

/** Attach click handlers to redirect buttons in the popup */
function attachRedirectHandlers() {
  for (const btn of document.querySelectorAll<HTMLButtonElement>(".popup-redirect-btn[data-redirect-tool]")) {
    btn.addEventListener("click", () => {
      const tool = btn.dataset.redirectTool as "image" | "compress";
      redirectToToolWithFiles(tool);
    });
  }
}

/** Navigate to a tool and load the last converted files as input */
function redirectToToolWithFiles(tool: "image" | "compress") {
  window.hidePopup();
  // Create File objects from the FileData
  const newFiles: File[] = lastConvertedFiles.map(f => {
    const ext = f.name.split(".").pop()?.toLowerCase() ?? "";
    const mimeMap: Record<string, string> = {
      png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
      webp: "image/webp", bmp: "image/bmp", svg: "image/svg+xml", ico: "image/x-icon",
      avif: "image/avif", tiff: "image/tiff", tif: "image/tiff",
      heif: "image/heif", heic: "image/heic",
      mp4: "video/mp4", webm: "video/webm", avi: "video/x-msvideo", mov: "video/quicktime",
      mkv: "video/x-matroska", flv: "video/x-flv", wmv: "video/x-ms-wmv", ogv: "video/ogg",
      m4v: "video/x-m4v", "3gp": "video/3gpp", ts: "video/mp2t", mts: "video/mp2t",
      hevc: "video/hevc", h265: "video/hevc",
    };
    const mime = mimeMap[ext] || "application/octet-stream";
    return new File([f.bytes as BlobPart], f.name, { type: mime });
  });

  showToolView(tool);

  if (tool === "image") {
    // Use image tools workspace
    imgResetState();
    imgLoadFiles(newFiles);
  } else if (tool === "compress") {
    compressLoadFiles(newFiles);
  }
}

function isVideoFile(name: string): boolean {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  return videoCompressionExts.has(ext);
}

function getVideoCompressionHtml(inputFiles: File[], outputFiles: FileData[]): string {
  const compressionActive = compressEnabled;
  if (!compressionActive) return "";
  const videoInputs = inputFiles.filter(f => activeTool === "compress" || isVideoFile(f.name));
  const videoOutputs = outputFiles.filter(f => activeTool === "compress" || isVideoFile(f.name));
  if (videoInputs.length === 0 || videoOutputs.length === 0) return "";
  const before = videoInputs.reduce((s, f) => s + f.size, 0);
  const after = videoOutputs.reduce((s, f) => s + f.bytes.length, 0);
  return `<p>Compression: ${formatFileSize(before)} → ${formatFileSize(after)}</p>`;
}

/** Update the convert button to show "Process" mode when processing settings are active but no output format is selected */
function updateProcessButton() {
  const hasFiles = selectedFiles.length > 0;
  const hasImageFiles = hasFiles && selectedFiles.some(f => {
    const ext = f.name.split(".").pop()?.toLowerCase() ?? "";
    return rescaleExts.has(ext) || bgRemovalExts.has(ext);
  });
  const rescaleReady = rescaleEnabled && (rescaleWidth > 0 || rescaleHeight > 0);
  const compressReady = compressEnabled;
  const hasImageProcessing = rescaleReady || removeBg;
  const hasProcessing = hasImageProcessing || compressReady;
  const outputSelected = document.querySelector("#to-list .selected");

  // Compression applies to any file, image processing only to images
  const canProcess = (hasImageFiles && hasImageProcessing) || (hasFiles && compressReady);

  // Dedicated tool pages: always use process mode (no output format needed)
  if (activeTool === "compress") {
    if (hasFiles && compressReady) {
      ui.convertButton.textContent = "Compress";
      ui.convertButton.className = "";
      ui.convertButton.setAttribute("data-process-mode", "true");
    } else {
      ui.convertButton.textContent = "Compress";
      ui.convertButton.className = "disabled";
      ui.convertButton.removeAttribute("data-process-mode");
    }
    return;
  }

  if (activeTool === "image") {
    // Image tool now uses its own action bar — shared convert button stays hidden
    ui.convertButton.textContent = "Process";
    ui.convertButton.className = "disabled";
    ui.convertButton.removeAttribute("data-process-mode");
    return;
  }

  // Convert tool: button is simply "Convert" — no process mode
  ui.convertButton.textContent = "Convert";
  ui.convertButton.removeAttribute("data-process-mode");
  if (!outputSelected) {
    ui.convertButton.className = "disabled";
  }
}

/** Trigger a browser download from a blob URL */
function triggerDownload(blobUrl: string, name: string) {
  const link = document.createElement("a");
  link.href = blobUrl;
  link.download = name;
  link.click();
}

/** Format byte count as human-readable size */
function formatFileSize(bytes: number): string {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  return (bytes / (1024 * 1024 * 1024)).toFixed(1) + " GB";
}

/** Format elapsed milliseconds as human-readable duration */
function formatElapsed(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const min = Math.floor(seconds / 60);
  const sec = seconds % 60;
  return `${min}m ${sec}s`;
}

/** Play a short chime via Web Audio API to signal conversion completion */
function playCompletionChime() {
  try {
    const ctx = new AudioContext();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.type = "sine";
    osc.frequency.setValueAtTime(880, ctx.currentTime);
    osc.frequency.setValueAtTime(1108.73, ctx.currentTime + 0.1);
    gain.gain.setValueAtTime(0.15, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.3);
    osc.start(ctx.currentTime);
    osc.stop(ctx.currentTime + 0.3);
    osc.onended = () => ctx.close();
  } catch { /* audio not available */ }
}

/** Send a browser notification if the tab is in the background */
function notifyIfBackground(title: string, body: string) {
  if (!document.hidden) return;
  if (Notification.permission === "granted") {
    new Notification(title, { body });
  } else if (Notification.permission !== "denied") {
    Notification.requestPermission().then(p => {
      if (p === "granted") new Notification(title, { body });
    });
  }
}

/** Notify + chime on conversion completion */
function onConversionComplete(summary: string) {
  playCompletionChime();
  notifyIfBackground("Conversion complete", summary);
}

/** Copy file bytes to clipboard (images only — converts to PNG for clipboard compat) */
async function copyToClipboard(bytes: Uint8Array, mime: string): Promise<boolean> {
  try {
    let blob: Blob;
    if (mime === "image/png") {
      blob = new Blob([bytes as BlobPart], { type: "image/png" });
    } else if (mime.startsWith("image/")) {
      // Clipboard API only supports PNG; convert via canvas
      const imgBlob = new Blob([bytes as BlobPart], { type: mime });
      const bitmap = await createImageBitmap(imgBlob);
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      canvas.getContext("2d")!.drawImage(bitmap, 0, 0);
      bitmap.close();
      blob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(b => b ? resolve(b) : reject(new Error("Canvas toBlob failed")), "image/png");
      });
    } else {
      return false;
    }
    await navigator.clipboard.write([
      new ClipboardItem({ [blob.type]: blob })
    ]);
    return true;
  } catch (e) {
    console.error("Copy to clipboard failed:", e);
    return false;
  }
}

// Expose for popup onclick handlers
(window as any)._copyToClipboard = copyToClipboard;

/** Image MIME prefixes eligible for clipboard copy */
const clipboardImageMimes = new Set([
  "image/png", "image/jpeg", "image/webp", "image/gif", "image/bmp",
  "image/avif", "image/svg+xml", "image/tiff"
]);

/**
 * What a batch was really saved as. Background removal turns formats without
 * transparency into .png, so the chosen output format may not match the files.
 */
function getSavedFormat(files: FileData[], chosen: FileFormat): { label: string; mime: string } {
  const isPng = (f: FileData) => f.name.toLowerCase().endsWith(".png");
  if (chosen.extension === "png" || !files.some(isPng)) return { label: chosen.format, mime: chosen.mime };
  return files.every(isPng)
    ? { label: "png", mime: "image/png" }
    : { label: `${chosen.format} and png`, mime: chosen.mime };
}

/**
 * Build "Copy to Clipboard" button HTML for success popups.
 * Only returns markup when there's a single image output and the API is available.
 * Stores the bytes in a temporary window slot so the onclick can access them.
 */
function getClipboardCopyHtml(files: FileData[], mime: string): string {
  if (files.length !== 1) return "";
  if (!clipboardImageMimes.has(mime)) return "";
  if (typeof navigator.clipboard?.write !== "function") return "";
  // Stash bytes so the inline onclick can reach them
  (window as any)._clipboardBytes = files[0].bytes;
  (window as any)._clipboardMime = mime;
  return `<button id="popup-copy-btn" class="popup-secondary-btn" onclick="(async()=>{` +
    `const btn=document.getElementById('popup-copy-btn');` +
    `btn.disabled=true;btn.textContent='Copying...';` +
    `const ok=await window._copyToClipboard(window._clipboardBytes,window._clipboardMime);` +
    `btn.textContent=ok?'Copied!':'Failed';` +
    `setTimeout(()=>{btn.disabled=false;btn.textContent='Copy to Clipboard'},1500)` +
    `})()">Copy to Clipboard</button>`;
}

/** Add a converted file to the output tray */
function addToOutputTray(bytes: Uint8Array, name: string) {
  // Evict oldest items when the tray is at capacity (FIFO)
  while (outputTrayUrls.length >= OUTPUT_TRAY_MAX) {
    const oldUrl = outputTrayUrls.shift();
    if (oldUrl) URL.revokeObjectURL(oldUrl);
    ui.outputTrayGrid.firstElementChild?.remove();
  }

  // Browsers only show an SVG preview when the type says so
  const blob = new Blob([bytes as BlobPart], { type: /\.svg$/i.test(name) ? "image/svg+xml" : "application/octet-stream" });
  const blobUrl = URL.createObjectURL(blob);
  outputTrayUrls.push(blobUrl);

  const item = document.createElement("div");
  item.className = "output-item";
  item.draggable = true;
  item.setAttribute("data-blob-url", blobUrl);
  item.setAttribute("data-file-name", name);

  const thumb = document.createElement("div");
  thumb.className = "output-item-thumb";

  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  const imageExts = ["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "ico", "avif"];
  if (imageExts.includes(ext)) {
    const img = document.createElement("img");
    img.src = blobUrl;
    img.alt = name;
    thumb.appendChild(img);
  } else {
    const badge = document.createElement("div");
    badge.className = "file-ext-badge";
    badge.textContent = ext.toUpperCase() || "?";
    thumb.appendChild(badge);
  }

  // Download button on the thumbnail
  const dlBtn = document.createElement("button");
  dlBtn.className = "output-download-btn";
  dlBtn.title = "Download";
  dlBtn.innerHTML = "\u2913"; // downwards arrow
  dlBtn.onclick = (e) => {
    e.stopPropagation();
    triggerDownload(blobUrl, name);
  };
  thumb.appendChild(dlBtn);

  // Copy-to-clipboard button (images only)
  if (imageExts.includes(ext) && typeof navigator.clipboard?.write === "function") {
    const extToMime: Record<string, string> = {
      png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
      gif: "image/gif", webp: "image/webp", bmp: "image/bmp",
      svg: "image/svg+xml", ico: "image/x-icon", avif: "image/avif",
    };
    const mime = extToMime[ext] ?? "image/png";
    const copyBtn = document.createElement("button");
    copyBtn.className = "output-copy-btn";
    copyBtn.title = "Copy to clipboard";
    copyBtn.textContent = "Copy";
    copyBtn.onclick = async (e) => {
      e.stopPropagation();
      copyBtn.disabled = true;
      const ok = await copyToClipboard(bytes, mime);
      copyBtn.textContent = ok ? "Copied!" : "Failed";
      setTimeout(() => { copyBtn.textContent = "Copy"; copyBtn.disabled = false; }, 1500);
    };
    thumb.appendChild(copyBtn);
  }

  const nameEl = document.createElement("div");
  nameEl.className = "output-item-name";
  nameEl.textContent = name;
  nameEl.title = name;

  const sizeEl = document.createElement("div");
  sizeEl.className = "output-item-size";
  sizeEl.textContent = formatFileSize(bytes.length);

  item.appendChild(thumb);
  item.appendChild(nameEl);
  item.appendChild(sizeEl);

  // Drag support for drag-to-desktop (Chrome)
  item.addEventListener("dragstart", (e) => {
    e.dataTransfer?.setData("DownloadURL", `application/octet-stream:${name}:${blobUrl}`);
    e.dataTransfer?.setData("text/uri-list", blobUrl);
  });

  ui.outputTrayGrid.appendChild(item);
  ui.outputTray.classList.add("visible");
}

function downloadFile(bytes: Uint8Array, name: string) {
  addToOutputTray(bytes, name);
  if (autoDownload) {
    const blobUrl = outputTrayUrls[outputTrayUrls.length - 1];
    triggerDownload(blobUrl, name);
  }
  saveRecentFile(name, activeTool || "convert");
}

/** Whether archive mode temporarily suspended queue grouping */
let archiveSuspendedQueue = false;

/** Temporarily exit queue mode so archive sees all files */
function suspendQueueForArchive() {
  if (!archiveSuspendedQueue && allUploadedFiles.length > 0) {
    archiveSuspendedQueue = true;
    selectedFiles = [...allUploadedFiles];
    renderFilePreviews(selectedFiles);
    // Clear format selections since all-files view doesn't map to one input format
    const prevInput = ui.inputList.querySelector(".selected");
    if (prevInput) prevInput.className = "";
    const prevOutput = ui.outputList.querySelector(".selected");
    if (prevOutput) prevOutput.className = "";
    ui.convertButton.className = "disabled";
    updateProcessButton();
    ui.inputSearch.value = "";
    filterButtonList(ui.inputList, "");
  }
}

/** Restore queue grouping after archive mode is exited */
function restoreQueueFromArchive() {
  if (!archiveSuspendedQueue) return;
  archiveSuspendedQueue = false;
  if (conversionQueue.length > 1) {
    presentQueueGroup(currentQueueIndex);
  } else if (allUploadedFiles.length > 0) {
    selectedFiles = [...allUploadedFiles];
    renderFilePreviews(selectedFiles);
    autoSelectInputFormat(selectedFiles[0]);
  }
}

// Archive format toggle buttons
ui.archiveFmtBtns.forEach(btn => {
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    btn.classList.toggle("selected");
    const anySelected = Array.from(ui.archiveFmtBtns).some(b => b.classList.contains("selected"));
    ui.createArchiveBtn.className = anySelected ? "" : "disabled";

    if (anySelected) {
      suspendQueueForArchive();
    } else {
      restoreQueueFromArchive();
    }
  });
});

ui.createArchiveBtn.addEventListener("click", async () => {
  const selectedFormats = Array.from(ui.archiveFmtBtns)
    .filter(b => b.classList.contains("selected"))
    .map(b => b.getAttribute("data-format")!);

  if (!selectedFormats.length) return;
  const archiveFiles = allUploadedFiles.length ? allUploadedFiles : selectedFiles;
  if (!archiveFiles.length) return alert("No files uploaded.");

  let inputFileData: FileData[] = [];
  for (const file of archiveFiles) {
    const buffer = await file.arrayBuffer();
    inputFileData.push({ name: file.name, bytes: new Uint8Array(buffer) });
  }
  inputFileData = withUniqueNames(inputFileData);

  window.showPopup("<h2>Creating archives...</h2>");
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));

  try {
    for (const fmt of selectedFormats) {
      window.showPopup(`<h2>Creating ${fmt.toUpperCase()} archive...</h2>`);
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));

      switch (fmt) {
        case "zip": {
          const zip = new JSZip();
          for (let i = 0; i < inputFileData.length; i++) {
            zip.file(inputFileData[i].name, inputFileData[i].bytes);
            if (i % 10 === 9) {
              await new Promise(r => requestAnimationFrame(r));
            }
          }
          const out = await zip.generateAsync({ type: "uint8array" });
          downloadFile(out, "archive.zip");
          break;
        }
        case "tar": {
          downloadFile(await createTar(inputFileData), "archive.tar");
          break;
        }
        case "tgz": {
          downloadFile(pakoGzip(await createTar(inputFileData)), "archive.tar.gz");
          break;
        }
        case "gz": {
          for (const f of inputFileData) {
            downloadFile(pakoGzip(f.bytes), f.name + ".gz");
          }
          break;
        }
        case "7z": {
          window.showPopup("<h2>Loading 7-Zip tools...</h2>");
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const SevenZip = (await import("7z-wasm")).default;
          const { cdnUrlPreload: _preload, cdnUrlSync: _sync } = await import("./cdn.js");
          await _preload("sevenZip");
          const sz = await SevenZip({ locateFile: () => _sync("sevenZip") });
          for (let i = 0; i < inputFileData.length; i++) {
            sz.FS.writeFile(inputFileData[i].name, inputFileData[i].bytes);
            if (i % 10 === 9) {
              await new Promise(r => requestAnimationFrame(r));
            }
          }
          sz.callMain(["a", "-t7z", "archive.7z", ...inputFileData.map(f => f.name)]);
          downloadFile(sz.FS.readFile("archive.7z"), "archive.7z");
          break;
        }
      }
    }

    window.showPopup(
      `<h2>Done!</h2>` +
      `<p>Created ${selectedFormats.length} archive${selectedFormats.length > 1 ? "s" : ""}.</p>` +
      `<button onclick="window.hidePopup()">OK</button>`
    );
  } catch (e) {
    window.hidePopup();
    alert("Error creating archive:\n" + e);
    console.error(e);
  }
});

// ── Image Tools: miniPaint Bridge + Processing ──────────────────────────────

/** Sync image settings UI in the settings modal */
function syncImageSettingsUI() {
  if (ui.imgInpaintModelToggle) ui.imgInpaintModelToggle.textContent = inpaintModel === "lama" ? "Model: LaMa (HQ)" : "Model: MI-GAN";
  if (ui.imgInpaintFeatherToggle) ui.imgInpaintFeatherToggle.classList.toggle("active", inpaintFeather);
}

/** Also sync the modal settings UI from global state */
function syncModalSettingsUI() {
  if (ui.removeBgToggle) ui.removeBgToggle.classList.toggle("active", removeBg);
  if (ui.bgModeToggle) {
    ui.bgModeToggle.textContent = bgMode === "local" ? "Mode: Local" : "Mode: remove.bg API";
  }
  updateBgUI();
  if (ui.bgCorrectionToggle) ui.bgCorrectionToggle.classList.toggle("active", bgCorrection);
  if (ui.bgApiKeyInput) ui.bgApiKeyInput.value = bgApiKey;
  if (ui.rescaleToggle) ui.rescaleToggle.classList.toggle("active", rescaleEnabled);
  if (ui.rescaleOptions) ui.rescaleOptions.classList.toggle("hidden", !rescaleEnabled);
  if (ui.rescaleWidthInput) ui.rescaleWidthInput.value = rescaleWidth > 0 ? String(rescaleWidth) : "";
  if (ui.rescaleHeightInput) ui.rescaleHeightInput.value = rescaleHeight > 0 ? String(rescaleHeight) : "";
  if (ui.rescaleLockInput) ui.rescaleLockInput.checked = rescaleLockRatio;
}

/** Wire settings modal inpaint controls */
ui.imgInpaintModelToggle?.addEventListener("click", () => {
  inpaintModel = inpaintModel === "migan" ? "lama" : "migan";
  try { localStorage.setItem("convert-inpaint-model", inpaintModel); } catch {}
  syncImageSettingsUI();
  syncModalSettingsUI();
});
ui.imgInpaintFeatherToggle?.addEventListener("click", () => {
  inpaintFeather = !inpaintFeather;
  try { localStorage.setItem("convert-inpaint-feather", String(inpaintFeather)); } catch {}
  syncImageSettingsUI();
  syncModalSettingsUI();
});

// ── Compress tool ────────────────────────────────────────────────────────────

const COMPRESS_EXTS = new Set(["mp4", "webm", "avi", "mov", "mkv", "flv", "wmv", "ogv", "m4v", "3gp", "ts", "mts", "hevc", "h265", "gif"]);

/** Load files into the compress tool workspace */
function compressLoadFiles(files: File[]) {
  const valid = files.filter(f => {
    const ext = f.name.split(".").pop()?.toLowerCase() ?? "";
    return f.type.startsWith("video/") || f.type === "image/gif" || COMPRESS_EXTS.has(ext);
  });
  if (valid.length === 0) return;

  // Append to existing or start fresh
  const existing = new Set(selectedFiles.map(f => `${f.name}|${f.size}`));
  const merged = [...selectedFiles, ...valid.filter(f => !existing.has(`${f.name}|${f.size}`))];
  selectedFiles = merged;
  allUploadedFiles = merged;
  conversionQueue = [];
  currentQueueIndex = 0;
  isSameCategoryBatch = true;

  // Switch to workspace view
  ui.compressDropZone?.classList.add("hidden");
  ui.compressWorkspace?.classList.remove("hidden");
  compressRenderFiles();
  updateProcessButton();
}

/** Render the compress file list */
function compressRenderFiles() {
  if (!ui.compressFileList) return;
  ui.compressFileList.innerHTML = "";

  const header = document.createElement("div");
  header.className = "compress-file-header";
  const countLabel = document.createElement("span");
  countLabel.textContent = selectedFiles.length === 1
    ? "1 file selected"
    : `${selectedFiles.length} files selected`;
  const actions = document.createElement("div");
  actions.className = "compress-file-header-actions";
  const addBtn = document.createElement("button");
  addBtn.className = "compress-add-btn";
  addBtn.textContent = "+ Add more";
  addBtn.onclick = (e) => { e.stopPropagation(); ui.compressFileInput?.click(); };
  const clearBtn = document.createElement("button");
  clearBtn.className = "compress-clear-btn";
  clearBtn.textContent = "Clear";
  clearBtn.onclick = (e) => { e.stopPropagation(); compressResetState(); };
  actions.appendChild(addBtn);
  actions.appendChild(clearBtn);
  header.appendChild(countLabel);
  header.appendChild(actions);
  ui.compressFileList.appendChild(header);

  const grid = document.createElement("div");
  grid.className = "compress-file-grid";
  for (const file of selectedFiles) {
    const item = document.createElement("div");
    item.className = "compress-file-item";

    const ext = document.createElement("div");
    ext.className = "compress-file-ext";
    ext.textContent = file.name.split(".").pop()?.toUpperCase() ?? "?";

    const info = document.createElement("div");
    info.className = "compress-file-info";
    const name = document.createElement("div");
    name.className = "compress-file-name";
    name.textContent = file.name;
    name.title = file.name;
    const size = document.createElement("div");
    size.className = "compress-file-size";
    size.textContent = formatFileSize(file.size);
    info.appendChild(name);
    info.appendChild(size);

    const removeBtn = document.createElement("button");
    removeBtn.className = "compress-file-remove";
    removeBtn.textContent = "\u00D7";
    removeBtn.title = "Remove";
    removeBtn.onclick = (e) => {
      e.stopPropagation();
      const idx = selectedFiles.indexOf(file);
      if (idx !== -1) selectedFiles.splice(idx, 1);
      const allIdx = allUploadedFiles.indexOf(file);
      if (allIdx !== -1) allUploadedFiles.splice(allIdx, 1);
      if (selectedFiles.length === 0) {
        compressResetState();
      } else {
        compressRenderFiles();
        updateProcessButton();
      }
    };

    item.appendChild(removeBtn);
    item.appendChild(ext);
    item.appendChild(info);
    grid.appendChild(item);
  }
  ui.compressFileList.appendChild(grid);
}

/** Reset compress tool state — show drop zone, clear files */
function compressResetState() {
  selectedFiles = [];
  allUploadedFiles = [];
  conversionQueue = [];
  currentQueueIndex = 0;
  ui.compressDropZone?.classList.remove("hidden");
  ui.compressWorkspace?.classList.add("hidden");
  if (ui.compressFileList) ui.compressFileList.innerHTML = "";
  updateProcessButton();
}

// Compress drop zone: click → trigger file input
ui.compressDropZone?.addEventListener("click", () => ui.compressFileInput?.click());

// Compress drop zone: drag-and-drop
ui.compressDropZone?.addEventListener("dragover", (e) => e.preventDefault());
ui.compressDropZone?.addEventListener("drop", (e) => {
  e.preventDefault();
  e.stopPropagation();
  if (e.dataTransfer?.files) compressLoadFiles(Array.from(e.dataTransfer.files));
});

// Compress file input change handler
ui.compressFileInput?.addEventListener("change", () => {
  const files = ui.compressFileInput.files;
  if (files && files.length > 0) {
    compressLoadFiles(Array.from(files));
    ui.compressFileInput.value = "";
  }
});

// Also handle window drops on compress page
window.addEventListener("drop", (e) => {
  if (activeTool !== "compress") return;
  e.preventDefault();
  if (e.dataTransfer?.files) compressLoadFiles(Array.from(e.dataTransfer.files));
});

const IMAGE_TOOL_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp", "tiff", "tif", "avif", "ico", "heif", "heic"]);

// ── miniPaint Bridge ─────────────────────────────────────────────────────────

/** Wait for miniPaint iframe to fully load and expose its API */
function waitForMiniPaint(): Promise<void> {
  return new Promise((resolve) => {
    if (miniPaintReady) { resolve(); return; }
    const frame = ui.imgFrame;
    if (!frame) { resolve(); return; }
    const check = () => {
      try {
        const win = frame.contentWindow as any;
        if (win && win.Layers && win.FileOpen) {
          miniPaintReady = true;
          resolve();
          return;
        }
      } catch {}
      setTimeout(check, 100);
    };
    frame.addEventListener("load", () => setTimeout(check, 200), { once: true });
    // If already loaded, check immediately
    check();
  });
}

/** Sync miniPaint theme with the host page */
function applyMiniPaintTheme() {
  try {
    const frame = ui.imgFrame;
    if (!frame || !miniPaintReady) return;
    const body = frame.contentDocument?.body;
    if (!body) return;
    const hostTheme = document.documentElement.getAttribute("data-theme");
    body.classList.toggle("theme-light", hostTheme === "light");
  } catch {}
}

/** Load an image file into miniPaint as a new layer */
async function loadImageIntoMiniPaint(file: File): Promise<void> {
  await waitForMiniPaint();
  const win = ui.imgFrame.contentWindow as any;
  if (!win?.Layers) return;

  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const layer = {
        name: file.name,
        type: "image",
        data: img,
        width: img.naturalWidth || img.width,
        height: img.naturalHeight || img.height,
        width_original: img.naturalWidth || img.width,
        height_original: img.naturalHeight || img.height,
      };
      // Keep the blob URL: miniPaint reads the image's src again (undo, copy, save)
      win.Layers.insert(layer);
      resolve();
    };
    img.onerror = () => { URL.revokeObjectURL(img.src); resolve(); };
    img.src = URL.createObjectURL(file);
  });
}

/** Load processed bytes back into miniPaint as a new layer */
async function loadBytesIntoMiniPaint(bytes: Uint8Array, name: string): Promise<void> {
  if (!miniPaintReady) return;
  const win = ui.imgFrame.contentWindow as any;
  if (!win?.Layers) return;

  return new Promise((resolve) => {
    const blob = new Blob([bytes as BlobPart], { type: "image/png" });
    const img = new Image();
    img.onload = () => {
      const layer = {
        name: name,
        type: "image",
        data: img,
        width: img.naturalWidth || img.width,
        height: img.naturalHeight || img.height,
        width_original: img.naturalWidth || img.width,
        height_original: img.naturalHeight || img.height,
      };
      // Keep the blob URL: miniPaint reads the image's src again (undo, copy, save)
      win.Layers.insert(layer);
      resolve();
    };
    img.onerror = () => { URL.revokeObjectURL(img.src); resolve(); };
    img.src = URL.createObjectURL(blob);
  });
}

/** Get composited image from all miniPaint layers as PNG bytes */
async function getImageFromMiniPaint(): Promise<Uint8Array | null> {
  if (!miniPaintReady) return null;
  const win = ui.imgFrame.contentWindow as any;
  if (!win?.Layers) return null;

  const dim = win.Layers.get_dimensions();
  const tempCanvas = document.createElement("canvas");
  tempCanvas.width = dim.width;
  tempCanvas.height = dim.height;
  const ctx = tempCanvas.getContext("2d")!;
  win.Layers.convert_layers_to_canvas(ctx);

  // Convert canvas to PNG bytes via toBlob (avoids base64 round-trip)
  const blob = await new Promise<Blob>((resolve, reject) => {
    tempCanvas.toBlob(b => b ? resolve(b) : reject(new Error("Canvas export failed")), "image/png");
  });
  return new Uint8Array(await blob.arrayBuffer());
}

/** Extract the "Mask" layer as ImageData for inpainting, or null if none exists */
function getMaskFromMiniPaint(): ImageData | null {
  if (!miniPaintReady) return null;
  const win = ui.imgFrame.contentWindow as any;
  if (!win?.Layers) return null;

  // Find layer named "Mask" (case-insensitive) — try multiple API paths
  const layers: any[] = win.Layers.get_layers?.() ?? win.config?.layers ?? win.Layers?.layers ?? [];
  const maskLayer = layers.find((l: any) => l.name?.toLowerCase() === "mask" && l.type === "image");
  if (!maskLayer) return null;

  // Render just this layer to a canvas
  const dim = win.Layers.get_dimensions();
  const tempCanvas = document.createElement("canvas");
  tempCanvas.width = dim.width;
  tempCanvas.height = dim.height;
  const ctx = tempCanvas.getContext("2d")!;

  // Draw the mask layer's data
  if (maskLayer.data instanceof HTMLCanvasElement || maskLayer.data instanceof HTMLImageElement) {
    ctx.drawImage(maskLayer.data, maskLayer.x || 0, maskLayer.y || 0, maskLayer.width, maskLayer.height);
  } else if (maskLayer.link) {
    // Try canvas reference
    const layerCanvas = maskLayer.link;
    if (layerCanvas instanceof HTMLCanvasElement) {
      ctx.drawImage(layerCanvas, maskLayer.x || 0, maskLayer.y || 0, maskLayer.width, maskLayer.height);
    }
  }

  return ctx.getImageData(0, 0, dim.width, dim.height);
}

/** Show the miniPaint editor, hide drop zone */
function showMiniPaintEditor() {
  ui.imgDropZone?.classList.add("hidden");
  ui.imgFrame?.classList.remove("hidden");
}

/** Reset image tools state — show drop zone, reload iframe */
function imgResetState() {
  if (document.fullscreenElement) document.exitFullscreen();
  for (const url of imgOriginalUrls.values()) URL.revokeObjectURL(url);
  for (const url of imgProcessedUrls.values()) URL.revokeObjectURL(url);
  imgToolFiles = [];
  imgActiveIndex = 0;
  imgProcessedData.clear();
  imgOriginalUrls.clear();
  imgProcessedUrls.clear();
  imgShowAfter = false;
  miniPaintReady = false;
  imageEditor.close();
  // Show drop zone, hide editor
  ui.imgDropZone?.classList.remove("hidden");
  ui.imgFrame?.classList.add("hidden");
  // Reset iframe
  if (ui.imgFrame) ui.imgFrame.removeAttribute("src");
}

/** Load files into the image tools — opens the full editor, or miniPaint where that can't run */
function imgLoadFiles(files: File[]) {
  const imageFiles = files.filter(f =>
    f.type.startsWith("image/") || IMAGE_TOOL_EXTS.has(f.name.split(".").pop()?.toLowerCase() ?? "") || imageEditor.accepts(f.name)
  );
  if (imageFiles.length === 0) return;

  imgToolFiles = imageFiles;
  selectedFiles = imgToolFiles;
  allUploadedFiles = imgToolFiles;
  ui.imgDropZone?.classList.add("hidden");
  imageEditor.open(imageFiles);
}

/** Full image editor (src/photocraft-editor.ts); it opens miniPaint itself when it can't run */
const imageEditor = createImageEditor({
  container: ui.imgEditorContainer,
  tools: {
    removeBackground: (png, model, onProgress) => bgMode === "api"
      ? removeBgViaApi(png, "png")
      : removeBackgroundLocally(png, "image/png", { model, keepGraphics: bgCorrection, onProgress }),
    inpaint: (png, mask) => {
      if (inpaintFeather) applyGaussianBlur(mask, mask.width, mask.height, 3);
      return runInpainting(png, "png", mask);
    },
    generate: generateImageViaOpenRouter,
  },
  openClassic: openInMiniPaint,
  closeClassic: () => {
    miniPaintReady = false;
    ui.imgFrame?.classList.add("hidden");
    ui.imgFrame?.removeAttribute("src");
  },
  classicImage: getImageFromMiniPaint,
});

function openInMiniPaint(imageFiles: File[]) {

  // Lazy-load miniPaint iframe
  if (ui.imgFrame && !ui.imgFrame.src?.includes("minipaint")) {
    ui.imgFrame.src = "/minipaint/index.html";
  }
  showMiniPaintEditor();
  applyMiniPaintTheme();

  // Load first image into editor once ready
  (async () => {
    await waitForMiniPaint();
    applyMiniPaintTheme();
    for (const file of imageFiles) {
      await loadImageIntoMiniPaint(file);
    }
  })();
}

// Drop zone click → trigger file input
ui.imgDropZone?.addEventListener("click", () => ui.imgFileInput?.click());
// Drop zone drag-and-drop
ui.imgDropZone?.addEventListener("dragover", (e) => e.preventDefault());
ui.imgDropZone?.addEventListener("drop", (e) => {
  e.preventDefault();
  e.stopPropagation();
  if (e.dataTransfer?.files) imgLoadFiles(Array.from(e.dataTransfer.files));
});

// File input change handler
ui.imgFileInput?.addEventListener("change", () => {
  const files = ui.imgFileInput.files;
  if (files && files.length > 0) {
    imgLoadFiles(Array.from(files));
    ui.imgFileInput.value = "";
  }
});

// ── Quick Image Editor ──────────────────────────────────────────────────────
let qiImageBytes: Uint8Array | null = null;
let qiOrigW = 0;
let qiOrigH = 0;
let qiAspect = 1;
let qiFileName = "image.png";

function qiResetState() {
  qiImageBytes = null;
  qiOrigW = 0;
  qiOrigH = 0;
  qiAspect = 1;
  qiFileName = "image.png";
  ui.qiDropZone?.classList.remove("hidden");
  ui.qiWorkspace?.classList.add("hidden");
  ui.qiResizeW && (ui.qiResizeW.value = "");
  ui.qiResizeH && (ui.qiResizeH.value = "");
  ui.qiAiPrompt && (ui.qiAiPrompt.value = "");
  ui.qiAiGenPrompt && (ui.qiAiGenPrompt.value = "");
  ui.qiUrlInput && (ui.qiUrlInput.value = "");
}

function qiShowImage(bytes: Uint8Array) {
  qiImageBytes = bytes;
  const blob = new Blob([bytes as BlobPart]);
  const url = URL.createObjectURL(blob);
  const img = new Image();
  img.onload = () => {
    qiOrigW = img.naturalWidth;
    qiOrigH = img.naturalHeight;
    qiAspect = qiOrigW / qiOrigH;
    const c = ui.qiCanvas;
    c.width = qiOrigW;
    c.height = qiOrigH;
    c.getContext("2d")!.drawImage(img, 0, 0);
    ui.qiDimensions.textContent = `${qiOrigW} × ${qiOrigH}`;
    ui.qiResizeW.value = String(qiOrigW);
    ui.qiResizeH.value = String(qiOrigH);
    URL.revokeObjectURL(url);
  };
  img.onerror = async () => {
    URL.revokeObjectURL(url);
    // Without this the canvas would keep showing the previously loaded image.
    try {
      // e.g. TIFF, which most browsers can't display
      const png = await transcodeImage(bytes, "png");
      if (qiImageBytes !== bytes) return; // replaced meanwhile
      qiFileName = qiFileName.replace(/\.[^.]+$/, "") + ".png";
      qiShowImage(png);
    } catch {
      if (qiImageBytes !== bytes) return;
      qiResetState();
      window.showPopup(`<p style="text-align:center;padding:24px;color:var(--error)">This image could not be opened.</p>`);
      setTimeout(() => window.hidePopup(), 3000);
    }
  };
  img.src = url;
  ui.qiDropZone?.classList.add("hidden");
  ui.qiWorkspace?.classList.remove("hidden");
}

async function qiLoadFile(file: File) {
  const buf = await file.arrayBuffer();
  qiFileName = file.name;
  qiShowImage(new Uint8Array(buf));
}

async function qiLoadFromUrl(url: string) {
  try {
    window.showPopup(`<p style="text-align:center;padding:24px">Loading image…</p>`);
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const buf = await resp.arrayBuffer();
    window.hidePopup();
    const parts = url.split("/");
    qiFileName = parts[parts.length - 1]?.split("?")[0] || "image.png";
    qiShowImage(new Uint8Array(buf));
  } catch (err: any) {
    window.hidePopup();
    window.showPopup(`<p style="text-align:center;padding:24px;color:var(--error)">Failed to load image: ${err.message}</p>`);
    setTimeout(() => window.hidePopup(), 3000);
  }
}

async function qiLoadFromClipboard() {
  try {
    const items = await navigator.clipboard.read();
    for (const item of items) {
      const imgType = item.types.find((t) => t.startsWith("image/"));
      if (imgType) {
        const blob = await item.getType(imgType);
        const buf = await blob.arrayBuffer();
        qiFileName = "clipboard.png";
        qiShowImage(new Uint8Array(buf));
        return;
      }
    }
    window.showPopup(`<p style="text-align:center;padding:24px">No image found in clipboard</p>`);
    setTimeout(() => window.hidePopup(), 2000);
  } catch {
    window.showPopup(`<p style="text-align:center;padding:24px;color:var(--error)">Cannot read clipboard. Please allow clipboard access.</p>`);
    setTimeout(() => window.hidePopup(), 3000);
  }
}

// Drop zone events
ui.qiDropZone?.addEventListener("click", () => ui.qiFileInput?.click());
ui.qiDropZone?.addEventListener("dragover", (e) => e.preventDefault());
ui.qiDropZone?.addEventListener("drop", (e) => {
  e.preventDefault();
  e.stopPropagation();
  const file = e.dataTransfer?.files?.[0];
  if (file) qiLoadFile(file);
});

// Global paste when quick-image is active
window.addEventListener("paste", (e) => {
  if (activeTool !== "quick-image") return;
  const file = (e as ClipboardEvent).clipboardData?.files?.[0];
  if (file && file.type.startsWith("image/")) {
    e.preventDefault();
    qiLoadFile(file);
  }
});

// File input
ui.qiFileInput?.addEventListener("change", () => {
  const f = ui.qiFileInput.files?.[0];
  if (f) { qiLoadFile(f); ui.qiFileInput.value = ""; }
});

// URL load
ui.qiUrlLoad?.addEventListener("click", () => {
  const url = ui.qiUrlInput.value.trim();
  if (url) qiLoadFromUrl(url);
});
ui.qiUrlInput?.addEventListener("keydown", (e) => {
  if (e.key === "Enter") { const url = ui.qiUrlInput.value.trim(); if (url) qiLoadFromUrl(url); }
});

// Paste button
ui.qiPasteBtn?.addEventListener("click", () => qiLoadFromClipboard());

// Resize: lock aspect ratio
ui.qiResizeW?.addEventListener("input", () => {
  if (ui.qiLockRatio.checked && qiAspect) {
    const w = parseInt(ui.qiResizeW.value) || 0;
    if (w > 0) ui.qiResizeH.value = String(Math.round(w / qiAspect));
  }
});
ui.qiResizeH?.addEventListener("input", () => {
  if (ui.qiLockRatio.checked && qiAspect) {
    const h = parseInt(ui.qiResizeH.value) || 0;
    if (h > 0) ui.qiResizeW.value = String(Math.round(h * qiAspect));
  }
});

// Apply resize
ui.qiResizeApply?.addEventListener("click", async () => {
  if (!qiImageBytes) return;
  const w = parseInt(ui.qiResizeW.value) || 0;
  const h = parseInt(ui.qiResizeH.value) || 0;
  if (w < 1 || h < 1) return;
  window.showPopup(`<p style="text-align:center;padding:24px">Resizing…</p>`);
  try {
    const ext = qiFileName.split(".").pop()?.toLowerCase() || "png";
    const resized = await resizeImageBytes(qiImageBytes, ext, w, h);
    window.hidePopup();
    qiShowImage(resized);
  } catch (err: any) {
    window.hidePopup();
    window.showPopup(`<p style="text-align:center;padding:24px;color:var(--error)">Resize failed: ${err.message}</p>`);
    setTimeout(() => window.hidePopup(), 3000);
  }
});

// Remove background
ui.qiRemoveBg?.addEventListener("click", async () => {
  if (!qiImageBytes) return;
  window.showPopup(`<p id="bg-progress" style="text-align:center;padding:24px">Removing background…</p>`);
  const showProgress = (msg: string) => {
    const el = document.querySelector("#bg-progress");
    if (el) el.textContent = msg;
  };
  try {
    const ext = qiFileName.split(".").pop()?.toLowerCase() || "png";
    const f: FileData = { name: qiFileName, bytes: qiImageBytes };
    const result = bgMode === "api" ? await removeBgViaApi(f.bytes, ext) : await removeBgLocal(f, ext, showProgress);
    window.hidePopup();
    qiFileName = qiFileName.replace(/\.[^.]+$/, ".png");
    qiShowImage(result);
  } catch (err: any) {
    window.hidePopup();
    window.showPopup(`<p style="text-align:center;padding:24px;color:var(--error)">Background removal failed: ${err.message}</p>`);
    setTimeout(() => window.hidePopup(), 3000);
  }
});

// Open in full editor
ui.qiOpenEditor?.addEventListener("click", async () => {
  if (!qiImageBytes) return;
  const ext = qiFileName.split(".").pop()?.toLowerCase() || "png";
  const mimeMap: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", bmp: "image/bmp", svg: "image/svg+xml", tiff: "image/tiff", tif: "image/tiff", ico: "image/x-icon" };
  const mime = mimeMap[ext] || "image/png";
  // Switching tools clears the picture here, so take it first
  const file = new File([qiImageBytes as BlobPart], qiFileName, { type: mime });
  showToolView("image");
  imgLoadFiles([file]);
});

// AI Edit
ui.qiAiEdit?.addEventListener("click", async () => {
  if (!qiImageBytes) return;
  const prompt = ui.qiAiPrompt.value.trim();
  if (!prompt) { ui.qiAiPrompt.focus(); return; }
  window.showPopup(`<p style="text-align:center;padding:24px">AI editing…</p>`);
  try {
    const inputBuf = qiImageBytes.buffer.slice(
      qiImageBytes.byteOffset,
      qiImageBytes.byteOffset + qiImageBytes.byteLength,
    ) as ArrayBuffer;
    const result = await generateImageViaOpenRouter(
      prompt, inpaintModel, `${qiOrigW}x${qiOrigH}`, false, qiOrigW, qiOrigH, inputBuf,
    );
    window.hidePopup();
    qiShowImage(result);
  } catch (err: any) {
    window.hidePopup();
    window.showPopup(`<p style="text-align:center;padding:24px;color:var(--error)">AI edit failed: ${err.message}</p>`);
    setTimeout(() => window.hidePopup(), 3000);
  }
});

// AI Generate
ui.qiAiGenerate?.addEventListener("click", async () => {
  const prompt = ui.qiAiGenPrompt.value.trim();
  if (!prompt) { ui.qiAiGenPrompt.focus(); return; }
  window.showPopup(`<p style="text-align:center;padding:24px">Generating image…</p>`);
  try {
    const result = await generateImageViaOpenRouter(
      prompt, inpaintModel, "1024x1024", true, 1024, 1024,
    );
    window.hidePopup();
    qiFileName = "generated.png";
    qiShowImage(result);
  } catch (err: any) {
    window.hidePopup();
    window.showPopup(`<p style="text-align:center;padding:24px;color:var(--error)">Generation failed: ${err.message}</p>`);
    setTimeout(() => window.hidePopup(), 3000);
  }
});

// Download
ui.qiDownload?.addEventListener("click", () => {
  if (!qiImageBytes) return;
  const blob = new Blob([qiImageBytes as BlobPart]);
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = qiFileName;
  a.click();
  URL.revokeObjectURL(url);
});

// Reset / New Image
ui.qiReset?.addEventListener("click", () => qiResetState());

// BG mode toggle
function qiUpdateBgModeLabel() {
  if (ui.qiBgMode) ui.qiBgMode.textContent = bgMode === "local" ? "Local" : "remove.bg";
}
qiUpdateBgModeLabel();
ui.qiBgMode?.addEventListener("click", () => {
  bgMode = bgMode === "local" ? "api" : "local";
  qiUpdateBgModeLabel();
  try { localStorage.setItem("convert-bg-mode", bgMode); } catch {}
  // Sync the main settings panel too
  if (ui.bgModeToggle) ui.bgModeToggle.textContent = bgMode === "local" ? "Mode: Local" : "Mode: remove.bg API";
  updateBgUI();
});

// Settings panel toggle
ui.qiSettingsToggle?.addEventListener("click", () => {
  ui.qiSettingsPanel?.classList.toggle("hidden");
});

// Sync QI settings inputs from stored values
if (ui.qiBgApiKey) ui.qiBgApiKey.value = bgApiKey;
if (ui.qiOpenrouterKey) ui.qiOpenrouterKey.value = openrouterApiKey;

ui.qiBgApiKey?.addEventListener("input", () => {
  bgApiKey = ui.qiBgApiKey.value.trim();
  try { localStorage.setItem("convert-bg-api-key", bgApiKey); } catch {}
  // Sync the main settings input
  if (ui.bgApiKeyInput) ui.bgApiKeyInput.value = bgApiKey;
});
ui.qiOpenrouterKey?.addEventListener("input", () => {
  openrouterApiKey = ui.qiOpenrouterKey.value.trim();
  try { localStorage.setItem("convert-openrouter-key", openrouterApiKey); } catch {}
  // Sync the main settings input
  if (ui.openrouterApiKeyInput) ui.openrouterApiKeyInput.value = openrouterApiKey;
});

// Bridge: iframe inpaint tool → parent runInpainting() → iframe result
window.addEventListener("message", async (e) => {
  if (e.origin !== window.location.origin) return;
  if (e.data?.type !== "inpaint-request") return;
  const iframe = ui.imgFrame;
  if (!iframe?.contentWindow) return;

  try {
    const { image, mask, width, height, model } = e.data;
    const imageBytes = new Uint8Array(image as ArrayBuffer);
    const maskImageData = new ImageData(new Uint8ClampedArray(mask as ArrayBuffer), width, height);

    // Temporarily switch model if iframe requests a specific one
    const prevModel = inpaintModel;
    if (model === "lama" || model === "migan") inpaintModel = model;

    inpaintEnabled = true;
    if (inpaintFeather) applyGaussianBlur(maskImageData, width, height, 3);

    const resultBytes = await runInpainting(imageBytes, "png", maskImageData);
    inpaintModel = prevModel;

    const resultBuf = resultBytes.buffer.slice(
      resultBytes.byteOffset,
      resultBytes.byteOffset + resultBytes.byteLength
    );
    iframe.contentWindow.postMessage({
      type: "inpaint-result",
      image: resultBuf,
    }, "*", [resultBuf]);
  } catch (err: any) {
    iframe.contentWindow!.postMessage({
      type: "inpaint-error",
      error: err?.message || String(err),
    }, "*");
  }
});

// Bridge: iframe remove-bg tool → parent removeBgLocal/Api() → iframe result
// Calls the removal functions directly (not applyBgRemoval which shows its own popup).
window.addEventListener("message", async (e) => {
  if (e.origin !== window.location.origin) return;
  if (e.data?.type !== "removebg-request") return;
  const iframe = ui.imgFrame;
  if (!iframe?.contentWindow || e.source !== iframe.contentWindow) return;

  try {
    const imageBytes = new Uint8Array(e.data.image as ArrayBuffer);
    const f: FileData = { name: "image.png", bytes: imageBytes };

    const outBytes = bgMode === "api"
      ? await removeBgViaApi(f.bytes, "png")
      : await removeBgLocal(f, "png");

    const resultBuf = outBytes.buffer.slice(
      outBytes.byteOffset,
      outBytes.byteOffset + outBytes.byteLength
    );
    iframe.contentWindow.postMessage({
      type: "removebg-result",
      image: resultBuf,
    }, "*", [resultBuf]);
  } catch (err: any) {
    iframe.contentWindow!.postMessage({
      type: "removebg-error",
      error: err?.message || String(err),
    }, "*");
  }
});

// ── AI Image Generation via OpenRouter ──────────────────────────────────────

async function generateImageViaOpenRouter(
  prompt: string,
  model: string,
  size: string,
  imageOnly: boolean,
  canvasWidth: number,
  canvasHeight: number,
  inputImage?: ArrayBuffer,
): Promise<Uint8Array> {
  if (!openrouterApiKey) throw new Error("No OpenRouter API key. Add your key in Settings \u2192 Image Tools.");

  // Pick aspect ratio from canvas dimensions
  let aspect = "1:1";
  if (canvasWidth > 0 && canvasHeight > 0) {
    const r = canvasWidth / canvasHeight;
    if (r > 1.3) aspect = "3:2";
    else if (r < 0.77) aspect = "2:3";
  }

  // Determine image resolution tier from explicit size choice
  let resTier = "1K"; // default
  const isGemini = model.startsWith("google/");
  if (size === "auto" || size === "1024x1024") {
    // Use 0.5K on Gemini 3.1 Flash for cost savings (roughly half the tokens)
    resTier = model === "google/gemini-3.1-flash-image-preview" ? "0.5K" : "1K";
  } else if (size === "1024x1536" || size === "1536x1024") {
    resTier = "1K";
  } else if (size === "hd") {
    resTier = "2K";
  }

  // Build message content — multimodal if editing an existing image
  let userContent: any = prompt;
  if (inputImage) {
    let bytes: Uint8Array = new Uint8Array(inputImage);
    // Privacy mode: strip metadata before the image leaves the device
    if (privacyMode) {
      try { bytes = await stripImageMetadata(bytes, "png"); } catch {}
    }
    let b64 = "";
    // Convert to base64 in chunks to avoid call stack overflow
    const chunk = 8192;
    for (let i = 0; i < bytes.length; i += chunk) {
      b64 += String.fromCharCode(...bytes.subarray(i, Math.min(i + chunk, bytes.length)));
    }
    b64 = btoa(b64);
    userContent = [
      { type: "image_url", image_url: { url: `data:image/png;base64,${b64}` } },
      { type: "text", text: prompt },
    ];
  }

  const body: any = {
    model,
    messages: [{ role: "user", content: userContent }],
    modalities: imageOnly ? ["image"] : ["image", "text"],
  };

  if (isGemini) {
    // Gemini models use image_config for size/aspect control
    body.image_config = { image_size: resTier, aspect_ratio: aspect };
  } else if (size && size !== "auto") {
    body.image_size = size;
  }

  const resp = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    referrerPolicy: "no-referrer",
    headers: {
      "Authorization": `Bearer ${openrouterApiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    throw new Error(`OpenRouter API error ${resp.status}: ${text || resp.statusText}`);
  }

  const json = await resp.json();
  const choice = json.choices?.[0]?.message;
  if (!choice) throw new Error("No response from model.");

  // Find image URL — check both content array (OpenAI-style) and images array
  let dataUrl: string | null = null;

  // 1) content as array with image_url parts
  if (Array.isArray(choice.content)) {
    const imgPart = choice.content.find((p: any) => p.type === "image_url" && p.image_url?.url);
    if (imgPart) dataUrl = imgPart.image_url.url;
  }

  // 2) images array on the message
  if (!dataUrl && Array.isArray(choice.images)) {
    const imgPart = choice.images.find((p: any) => p.type === "image_url" && p.image_url?.url);
    if (imgPart) dataUrl = imgPart.image_url.url;
  }

  if (!dataUrl) throw new Error("Model did not return an image. Try a different model or prompt.");

  // Handle both data URLs and regular URLs
  let bytes: Uint8Array;
  if (dataUrl.startsWith("data:")) {
    const base64 = dataUrl.split(",")[1];
    if (!base64) throw new Error("Invalid image data URL.");
    const bin = atob(base64);
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  } else {
    const imgResp = await fetch(dataUrl, { referrerPolicy: "no-referrer" });
    if (!imgResp.ok) throw new Error("Failed to fetch generated image.");
    bytes = new Uint8Array(await imgResp.arrayBuffer());
  }

  return bytes;
}

// Bridge: iframe aigen tool → parent OpenRouter API → iframe result
window.addEventListener("message", async (e) => {
  if (e.origin !== window.location.origin) return;
  if (e.data?.type !== "aigen-request") return;
  const iframe = ui.imgFrame;
  if (!iframe?.contentWindow) return;

  try {
    const { prompt, model, size, imageOnly, canvasWidth, canvasHeight, inputImage } = e.data;
    const resultBytes = await generateImageViaOpenRouter(prompt, model, size, !!imageOnly, canvasWidth || 0, canvasHeight || 0, inputImage || undefined);
    const resultBuf = resultBytes.buffer.slice(
      resultBytes.byteOffset,
      resultBytes.byteOffset + resultBytes.byteLength,
    );
    iframe.contentWindow.postMessage({
      type: "aigen-result",
      image: resultBuf,
      wasEdit: !!inputImage,
    }, "*", [resultBuf]);
  } catch (err: any) {
    iframe.contentWindow!.postMessage({
      type: "aigen-error",
      error: err?.message || String(err),
    }, "*");
  }
});

// Bridge: iframe fullscreen button → parent Fullscreen API toggle
window.addEventListener("message", (e) => {
  if (e.origin !== window.location.origin) return;
  if (e.data?.type !== "fullscreen-toggle") return;
  const container = ui.imgEditorContainer;
  if (!container) return;
  if (document.fullscreenElement) {
    document.exitFullscreen();
  } else {
    (container.requestFullscreen?.() ?? (container as any).webkitRequestFullscreen?.());
  }
});

document.addEventListener("fullscreenchange", () => {
  const isFs = !!document.fullscreenElement;
  // Notify iframe of fullscreen state change
  const iframe = ui.imgFrame;
  if (iframe?.contentWindow) {
    iframe.contentWindow.postMessage({ type: "fullscreen-changed", isFullscreen: isFs }, "*");
  }
});


initSvgTracePanel(ui.inputList, ui.outputList, () => selectedFiles);
const convertSettings = initConvertSettings({
  inputList: ui.inputList, outputList: ui.outputList, convertButton: ui.convertButton, allOptions
});

ui.convertButton.onclick = async function () {

  cancelWarmUp();

  const inputFiles = selectedFiles;

  if (inputFiles.length === 0) {
    return alert("Select an input file.");
  }

  // ── Memory safety check ──
  if (!checkMemoryForFiles(inputFiles)) return;

  // ── Process mode: resize / remove background without conversion ──
  if (ui.convertButton.hasAttribute("data-process-mode")) {
    try {
      window.showPopup("<h2>Processing...</h2>");
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

      let fileData: FileData[] = [];
      for (const file of inputFiles) {
        const buf = await file.arrayBuffer();
        fileData.push({ name: file.name, bytes: new Uint8Array(buf) });
      }

      fileData = withUniqueNames(await applyToolProcessing(fileData));

      // Image tools: processing now handled via miniPaint action bar
      {
        if (fileData.length === 1) {
          downloadFile(fileData[0].bytes, fileData[0].name);
        } else if (archiveMultiOutput) {
          const zip = new JSZip();
          for (let i = 0; i < fileData.length; i++) {
            zip.file(fileData[i].name, fileData[i].bytes);
            if (i % 10 === 9) {
              await new Promise(r => requestAnimationFrame(r));
            }
          }
          const zipBytes = await zip.generateAsync({ type: "uint8array" });
          downloadFile(zipBytes, "processed.zip");
        } else {
          for (const f of fileData) {
            downloadFile(f.bytes, f.name);
          }
        }

        const totalSize = fileData.reduce((s, f) => s + f.bytes.length, 0);
        const compressionHtml = getVideoCompressionHtml(inputFiles, fileData);
        window.showPopup(
          `<h2>Processed ${fileData.length} file${fileData.length !== 1 ? "s" : ""}!</h2>` +
          `<p>Total size: ${formatFileSize(totalSize)}</p>` +
          compressionHtml +
          (activeTool === "compress" ? getCompressionNotesHtml() : "") +
          (fileData.length > 1 && archiveMultiOutput ? `<p>Results delivered as a ZIP archive.</p>` : ``) +
          `<button onclick="window.hidePopup()">OK</button>`
        );
      }
    } catch (e) {
      window.hidePopup();
      alert("Error during processing:\n" + e);
      console.error(e);
    }
    return;
  }

  const outputButton = document.querySelector("#to-list .selected");
  if (!outputButton) return alert("Specify output file format.");
  const outputOption = allOptions[Number(outputButton.getAttribute("format-index"))];
  const outputFormat = outputOption.format;
  const _convertStartTime = Date.now();
  _failureReasons.clear();
  _convertSettings = convertSettings.current(removeBg);

  try {

    if (isSameCategoryBatch && allUploadedFiles.length > 1) {
      // ── Same-category batch: group by exact MIME, convert all, zip if multiple outputs ──
      const groups = new Map<string, { files: File[], inputOption: { format: FileFormat; handler: FormatHandler } }>();
      for (const file of inputFiles) {
        const opt = findInputOption(file);
        if (!opt) {
          alert(`Could not determine format for "${file.name}".`);
          return;
        }
        const key = `${opt.format.mime}|${opt.format.format}`;
        if (!groups.has(key)) groups.set(key, { files: [], inputOption: opt });
        groups.get(key)!.files.push(file);
      }

      // Flatten all files across groups for individual processing
      const allFileEntries: { file: File; inputOption: { format: FileFormat; handler: FormatHandler } }[] = [];
      for (const group of groups.values()) {
        for (const f of group.files) {
          allFileEntries.push({ file: f, inputOption: group.inputOption });
        }
      }

      // Pre-read all files into memory in parallel
      window.showPopup("<h2>Loading files...</h2>");
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const fileDataMap = new Map<File, FileData>();
      await Promise.all(allFileEntries.map(async ({ file }) => {
        const buf = await file.arrayBuffer();
        fileDataMap.set(file, { name: file.name, bytes: new Uint8Array(buf) });
      }));

      // Batch state for progress tracking and per-file cancel
      const batchStates: BatchFileState[] = allFileEntries.map(({ file, inputOption }) => ({
        file,
        inputOption,
        status: "queued" as const,
        result: null,
        cancelToken: { cancelled: false },
      }));

      _batchCancelled = false;
      _inBatchMode = true;

      // ── Step 1: find a conversion route per input format, using its first file ──
      // A route found for JPG may go through a handler that can't read TIFF.
      const routeKey = (s: BatchFileState) => `${s.inputOption.format.mime}|${s.inputOption.format.format}`;
      const cachedRoutes = new Map<string, ConvertPathNode[] | null>();

      for (const state of batchStates) {
        const { format } = state.inputOption;
        if (!_convertSettings && format.mime === outputFormat.mime && format.format === outputFormat.format) continue;
        if (_batchCancelled) break;
        if (cachedRoutes.has(routeKey(state))) continue;
        if (state.cancelToken.cancelled) continue;

        state.status = "converting";
        showBatchProgressPopup(batchStates);
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

        const fd = fileDataMap.get(state.file)!;
        const output = await window.tryConvertByTraversing([fd], state.inputOption, outputOption);
        // A file at fault says nothing about the others, so they take the same route
        cachedRoutes.set(routeKey(state), output ? output.path : _finalFailure?.path ?? null);
        if (output) {
          state.result = output.files;
          state.status = "done";
        } else {
          state.status = _conversionCancelled ? "skipped" : "failed";
        }
      }

      // ── Step 2: convert remaining files in parallel using cached route ──
      const concurrency = Math.min(navigator.hardwareConcurrency || 4, 6);

      // Handle same-format pass-throughs immediately
      for (const state of batchStates) {
        if (state.status !== "queued") continue;
        if (!_convertSettings && state.inputOption.format.mime === outputFormat.mime && state.inputOption.format.format === outputFormat.format) {
          state.result = [fileDataMap.get(state.file)!];
          state.status = "done";
        }
      }

      showBatchProgressPopup(batchStates);

      if (!_batchCancelled) {
        const remaining = batchStates.filter(s => s.status === "queued" && cachedRoutes.get(routeKey(s)));

        const tasks = remaining.map(state => async () => {
          if (_batchCancelled || state.cancelToken.cancelled) {
            state.status = "skipped";
            showBatchProgressPopup(batchStates);
            return;
          }

          state.status = "converting";
          showBatchProgressPopup(batchStates);

          const fd = fileDataMap.get(state.file)!;
          try {
            const result = await convertFileDirectly(fd, cachedRoutes.get(routeKey(state))!, state.cancelToken);
            if (result) {
              state.result = result;
              state.status = "done";
            } else {
              state.status = state.cancelToken.cancelled ? "skipped" : "failed";
            }
          } catch (e) {
            console.error(`Failed to convert ${fd.name}:`, e);
            state.status = "failed";
          }

          showBatchProgressPopup(batchStates);
        });

        await runConcurrent(tasks, concurrency);
      }

      // Mark any still-queued files as skipped (e.g. if route was never found)
      for (const state of batchStates) {
        if (state.status === "queued") state.status = "skipped";
      }

      _inBatchMode = false;

      // Collect results
      const allOutputFiles: FileData[] = [];
      const batchFailures: string[] = [];
      const batchSkipped: string[] = [];
      for (const state of batchStates) {
        if (state.status === "done" && state.result) {
          allOutputFiles.push(...state.result);
        } else if (state.status === "failed") {
          batchFailures.push(state.file.name);
        } else if (state.status === "skipped") {
          batchSkipped.push(state.file.name);
        }
      }

      if (allOutputFiles.length === 0) {
        if (batchFailures.length > 0) {
          window.showPopup(
            `<h2>Conversion failed</h2>` +
            `<p>All ${batchFailures.length} file${batchFailures.length !== 1 ? "s" : ""} failed to convert.</p>` +
            `<p style="opacity:0.7;font-size:0.9em">${batchFailures.join(", ")}</p>` +
            getFailureReasonsHtml() +
            `<button onclick="window.hidePopup()">OK</button>`
          );
        } else {
          window.hidePopup();
        }
        return;
      }

      const processedOutputFiles = withUniqueNames(await applyToolProcessing(allOutputFiles));

      if (processedOutputFiles.length === 1) {
        downloadFile(processedOutputFiles[0].bytes, processedOutputFiles[0].name);
      } else if (archiveMultiOutput) {
        const zip = new JSZip();
        for (let i = 0; i < processedOutputFiles.length; i++) {
          zip.file(processedOutputFiles[i].name, processedOutputFiles[i].bytes);
          if (i % 10 === 9) {
            await new Promise(r => requestAnimationFrame(r));
          }
        }
        const zipBytes = await zip.generateAsync({ type: "uint8array" });
        downloadFile(zipBytes, "converted.zip");
      } else {
        for (const f of processedOutputFiles) downloadFile(f.bytes, f.name);
      }

      const totalSize = processedOutputFiles.reduce((s, f) => s + f.bytes.length, 0);
      const compressionHtml = getVideoCompressionHtml(inputFiles, processedOutputFiles);
      lastConvertedFiles = processedOutputFiles;
      const saved = getSavedFormat(processedOutputFiles, outputFormat);
      const redirectHtml1 = getRedirectSuggestionHtml(processedOutputFiles);
      const failureHtml1 = batchFailures.length > 0
        ? `<p style="color:#e74c3c"><b>${batchFailures.length} file${batchFailures.length !== 1 ? "s" : ""} failed:</b> ${batchFailures.join(", ")}</p>`
        : ``;
      const skippedHtml1 = batchSkipped.length > 0
        ? `<p style="opacity:0.7"><b>${batchSkipped.length} file${batchSkipped.length !== 1 ? "s" : ""} skipped</b></p>`
        : ``;
      window.showPopup(
        `<h2>Converted ${processedOutputFiles.length} file${processedOutputFiles.length !== 1 ? "s" : ""} to ${saved.label}!</h2>` +
        `<p>Total size: ${formatFileSize(totalSize)} — took ${formatElapsed(Date.now() - _convertStartTime)}</p>` +
        compressionHtml +
        failureHtml1 +
        getFailureReasonsHtml() +
        skippedHtml1 +
        (processedOutputFiles.length > 1 && archiveMultiOutput ? `<p>Results delivered as a ZIP archive.</p>` : ``) +
        `<div class="popup-actions">` +
        getClipboardCopyHtml(processedOutputFiles, saved.mime) +
        `<button onclick="window.hidePopup()">OK</button>` +
        `</div>` +
        redirectHtml1
      );
      attachRedirectHandlers();
      onConversionComplete(`${processedOutputFiles.length} file${processedOutputFiles.length !== 1 ? "s" : ""} converted to ${saved.label}`);

    } else if (conversionQueue.length > 1) {
      // ── Mixed-category queue: convert current group, advance queue ──
      const inputButton = document.querySelector("#from-list .selected");
      if (!inputButton) return alert("Specify input file format.");
      const inputOption = allOptions[Number(inputButton.getAttribute("format-index"))];
      const inputOptions = getGroupInputOptions(inputFiles, inputOption);

      // Pre-read files in parallel
      const inputFileData: FileData[] = [];
      const fileOptions: typeof inputOption[] = [];
      const passThroughFiles: { name: string; bytes: Uint8Array }[] = [];
      const readResults = await Promise.all(inputFiles.map(async (inputFile) => {
        const inputBuffer = await inputFile.arrayBuffer();
        return { file: inputFile, bytes: new Uint8Array(inputBuffer) };
      }));
      for (const { file, bytes } of readResults) {
        const option = inputOptions.get(file)!;
        if (!_convertSettings && inputKey(option) === inputKey(outputOption)) {
          downloadFile(bytes, file.name);
          passThroughFiles.push({ name: file.name, bytes });
        } else {
          inputFileData.push({ name: file.name, bytes });
          fileOptions.push(option);
        }
      }

      const queueSuccessFiles: FileData[] = [];
      const queueFailures: string[] = [];
      const queueSkipped: string[] = [];

      if (inputFileData.length > 0) {
        // Build batch states for per-file cancel UI
        const queueBatchStates: BatchFileState[] = inputFileData.map((fd, i) => ({
          file: new File([], fd.name), // only the name is used
          inputOption: fileOptions[i],
          status: "queued" as const,
          result: null,
          cancelToken: { cancelled: false },
        }));

        _batchCancelled = false;
        _inBatchMode = true;

        // Step 1: find a route per input format, with its first file
        const cachedRoutes = new Map<string, ConvertPathNode[] | null>();
        for (const [i, state] of queueBatchStates.entries()) {
          const key = inputKey(state.inputOption);
          if (_batchCancelled) break;
          if (cachedRoutes.has(key) || state.cancelToken.cancelled) continue;
          state.status = "converting";
          if (inputFileData.length > 1) showBatchProgressPopup(queueBatchStates);
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

          const output = await window.tryConvertByTraversing([inputFileData[i]], state.inputOption, outputOption);
          cachedRoutes.set(key, output ? output.path : _finalFailure?.path ?? null);
          if (output) {
            queueSuccessFiles.push(...output.files);
            state.status = "done";
          } else {
            state.status = _conversionCancelled ? "skipped" : "failed";
            (_conversionCancelled ? queueSkipped : queueFailures).push(inputFileData[i].name);
          }
        }

        // Step 2: convert remaining files in parallel
        if (!_batchCancelled && inputFileData.length > 1) {
          const concurrency = Math.min(navigator.hardwareConcurrency || 4, 6);
          const remaining = queueBatchStates.filter(s => s.status === "queued" && cachedRoutes.get(inputKey(s.inputOption)));
          const remainingData = inputFileData.filter((_, idx) => remaining.includes(queueBatchStates[idx]));

          showBatchProgressPopup(queueBatchStates);

          const tasks = remaining.map((state, taskIdx) => async () => {
            if (_batchCancelled || state.cancelToken.cancelled) {
              state.status = "skipped";
              queueSkipped.push(remainingData[taskIdx].name);
              showBatchProgressPopup(queueBatchStates);
              return;
            }

            state.status = "converting";
            showBatchProgressPopup(queueBatchStates);

            const fd = remainingData[taskIdx];
            try {
              const result = await convertFileDirectly(fd, cachedRoutes.get(inputKey(state.inputOption))!, state.cancelToken);
              if (result) {
                state.result = result;
                state.status = "done";
              } else {
                state.status = state.cancelToken.cancelled ? "skipped" : "failed";
                (state.cancelToken.cancelled ? queueSkipped : queueFailures).push(fd.name);
              }
            } catch (e) {
              console.error(`Failed to convert ${fd.name}:`, e);
              state.status = "failed";
              queueFailures.push(fd.name);
            }

            showBatchProgressPopup(queueBatchStates);
          });

          await runConcurrent(tasks, concurrency);
          // In the order of the files, whichever was done first
          for (const state of remaining) if (state.result) queueSuccessFiles.push(...state.result);
        }

        // Mark any still-queued as skipped
        for (const state of queueBatchStates) {
          if (state.status === "queued") {
            state.status = "skipped";
            queueSkipped.push(state.file.name);
          }
        }

        _inBatchMode = false;

        if (queueSuccessFiles.length > 0) {
          const processedQueueFiles = withUniqueNames(await applyToolProcessing(queueSuccessFiles));
          if (processedQueueFiles.length === 1) {
            downloadFile(processedQueueFiles[0].bytes, processedQueueFiles[0].name);
          } else if (archiveMultiOutput) {
            const zip = new JSZip();
            for (let i = 0; i < processedQueueFiles.length; i++) {
              zip.file(processedQueueFiles[i].name, processedQueueFiles[i].bytes);
              if (i % 10 === 9) {
                await new Promise(r => requestAnimationFrame(r));
              }
            }
            const zipBytes = await zip.generateAsync({ type: "uint8array" });
            downloadFile(zipBytes, "converted.zip");
          } else {
            for (const file of processedQueueFiles) {
              downloadFile(file.bytes, file.name);
            }
          }
        } else if (queueFailures.length > 0) {
          window.showPopup(
            `<h2>Conversion failed</h2>` +
            `<p>All ${queueFailures.length} file${queueFailures.length !== 1 ? "s" : ""} in this group failed to convert.</p>` +
            `<p style="opacity:0.7;font-size:0.9em">${queueFailures.join(", ")}</p>` +
            getFailureReasonsHtml() +
            `<button onclick="window.hidePopup()">OK</button>`
          );
          return;
        } else if (_batchCancelled) {
          window.hidePopup();
          return;
        }
      }

      // Advance to next queue group
      currentQueueIndex++;
      if (currentQueueIndex < conversionQueue.length) {
        const queueFailureHtml = queueFailures.length > 0
          ? `<p style="color:#e74c3c"><b>${queueFailures.length} file${queueFailures.length !== 1 ? "s" : ""} failed:</b> ${queueFailures.join(", ")}</p>`
          : ``;
        window.showPopup(
          `<h2>Group ${currentQueueIndex} of ${conversionQueue.length} done!</h2>` +
          `<p>Advancing to next group...</p>` +
          queueFailureHtml +
          `<button onclick="window.hidePopup()">OK</button>`
        );
        setTimeout(() => {
          window.hidePopup();
          presentQueueGroup(currentQueueIndex);
        }, 1000);
      } else {
        conversionQueue = [];
        currentQueueIndex = 0;
        const queueFailureHtml = queueFailures.length > 0
          ? `<p style="color:#e74c3c"><b>${queueFailures.length} file${queueFailures.length !== 1 ? "s" : ""} failed:</b> ${queueFailures.join(", ")}</p>`
          : ``;
        window.showPopup(
          `<h2>All conversions complete!</h2>` +
          `<p>All ${allUploadedFiles.length} files have been converted — took ${formatElapsed(Date.now() - _convertStartTime)}</p>` +
          queueFailureHtml +
          `<button onclick="window.hidePopup()">OK</button>`
        );
        onConversionComplete(`All ${allUploadedFiles.length} files converted`);
      }

    } else {
      // ── Single file or single-type group ──
      const inputButton = document.querySelector("#from-list .selected");
      if (!inputButton) return alert("Specify input file format.");
      const inputOption = allOptions[Number(inputButton.getAttribute("format-index"))];
      const inputOptions = getGroupInputOptions(inputFiles, inputOption);

      // Pre-read all files in parallel
      const readResults = await Promise.all(inputFiles.map(async (inputFile) => {
        const inputBuffer = await inputFile.arrayBuffer();
        return { file: inputFile, bytes: new Uint8Array(inputBuffer) };
      }));

      const inputFileData: FileData[] = [];
      const fileOptions: typeof inputOption[] = [];
      for (const { file, bytes } of readResults) {
        const option = inputOptions.get(file)!;
        if (!_convertSettings && inputKey(option) === inputKey(outputOption)) {
          downloadFile(bytes, file.name);
        } else {
          inputFileData.push({ name: file.name, bytes });
          fileOptions.push(option);
        }
      }

      if (inputFileData.length === 0) return;

      const singleResults: FileData[] = [];
      const singleFailures: string[] = [];
      const singleSkipped: string[] = [];
      const isMultiFile = inputFileData.length > 1;

      // Build batch states for multi-file per-file cancel UI
      const singleBatchStates: BatchFileState[] = inputFileData.map((fd, i) => ({
        file: new File([], fd.name), // only the name is used
        inputOption: fileOptions[i],
        status: "queued" as const,
        result: null,
        cancelToken: { cancelled: false },
      }));

      _batchCancelled = false;
      _inBatchMode = isMultiFile;

      if (!isMultiFile) {
        // Single file — use existing sequential approach
        window.showPopup("<h2>Finding conversion route...</h2>");
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));

        const singleFile = inputFileData[0];
        const state = singleBatchStates[0];
        state.status = "converting";
        try {
          const output = await window.tryConvertByTraversing([singleFile], inputOption, outputOption);
          if (output) {
            singleResults.push(...output.files);
            state.status = "done";
          } else {
            state.status = _conversionCancelled ? "skipped" : "failed";
            (_conversionCancelled ? singleSkipped : singleFailures).push(singleFile.name);
          }
        } catch (e) {
          console.error(`Failed to convert ${singleFile.name}:`, e);
          state.status = "failed";
          singleFailures.push(singleFile.name);
        }
      } else {
        // Multi-file — parallel conversion with route caching

        // Step 1: find a route per input format, with its first file
        const cachedRoutes = new Map<string, ConvertPathNode[] | null>();
        for (const [i, state] of singleBatchStates.entries()) {
          const key = inputKey(state.inputOption);
          if (_batchCancelled) break;
          if (cachedRoutes.has(key) || state.cancelToken.cancelled) continue;
          state.status = "converting";
          if (inputFileData.length > 1) showBatchProgressPopup(singleBatchStates);
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

          const output = await window.tryConvertByTraversing([inputFileData[i]], state.inputOption, outputOption);
          cachedRoutes.set(key, output ? output.path : _finalFailure?.path ?? null);
          if (output) {
            singleResults.push(...output.files);
            state.status = "done";
          } else {
            state.status = _conversionCancelled ? "skipped" : "failed";
            (_conversionCancelled ? singleSkipped : singleFailures).push(inputFileData[i].name);
          }
        }

        // Step 2: convert remaining files in parallel
        if (!_batchCancelled && inputFileData.length > 1) {
          const concurrency = Math.min(navigator.hardwareConcurrency || 4, 6);
          const remaining = singleBatchStates.filter(s => s.status === "queued" && cachedRoutes.get(inputKey(s.inputOption)));
          const remainingData = inputFileData.filter((_, idx) => remaining.includes(singleBatchStates[idx]));

          showBatchProgressPopup(singleBatchStates);

          const tasks = remaining.map((state, taskIdx) => async () => {
            if (_batchCancelled || state.cancelToken.cancelled) {
              state.status = "skipped";
              singleSkipped.push(remainingData[taskIdx].name);
              showBatchProgressPopup(singleBatchStates);
              return;
            }

            state.status = "converting";
            showBatchProgressPopup(singleBatchStates);

            const fd = remainingData[taskIdx];
            try {
              const result = await convertFileDirectly(fd, cachedRoutes.get(inputKey(state.inputOption))!, state.cancelToken);
              if (result) {
                state.result = result;
                state.status = "done";
              } else {
                state.status = state.cancelToken.cancelled ? "skipped" : "failed";
                (state.cancelToken.cancelled ? singleSkipped : singleFailures).push(fd.name);
              }
            } catch (e) {
              console.error(`Failed to convert ${fd.name}:`, e);
              state.status = "failed";
              singleFailures.push(fd.name);
            }

            showBatchProgressPopup(singleBatchStates);
          });

          await runConcurrent(tasks, concurrency);
          // In the order of the files, whichever was done first
          for (const state of remaining) if (state.result) singleResults.push(...state.result);
        }

        // Mark any still-queued as skipped
        for (const state of singleBatchStates) {
          if (state.status === "queued") {
            state.status = "skipped";
            singleSkipped.push(state.file.name);
          }
        }
      }

      _inBatchMode = false;

      if (singleResults.length === 0) {
        if (singleFailures.length > 0) {
          if (singleFailures.length === 1 && inputFileData.length === 1) {
            showConversionFailedPopup(inputOption.format.format, outputOption.format.format);
          } else {
            window.showPopup(
              `<h2>Conversion failed</h2>` +
              `<p>All ${singleFailures.length} files failed to convert.</p>` +
              `<p style="opacity:0.7;font-size:0.9em">${singleFailures.join(", ")}</p>` +
              getFailureReasonsHtml() +
              `<button onclick="window.hidePopup()">OK</button>`
            );
          }
        } else {
          // Nothing failed, so the user cancelled
          window.hidePopup();
        }
        return;
      }

      const processedSingleFiles = withUniqueNames(await applyToolProcessing(singleResults));
      if (processedSingleFiles.length === 1) {
        downloadFile(processedSingleFiles[0].bytes, processedSingleFiles[0].name);
      } else if (archiveMultiOutput) {
        const zip = new JSZip();
        for (let i = 0; i < processedSingleFiles.length; i++) {
          zip.file(processedSingleFiles[i].name, processedSingleFiles[i].bytes);
          if (i % 10 === 9) {
            await new Promise(r => requestAnimationFrame(r));
          }
        }
        const zipBytes = await zip.generateAsync({ type: "uint8array" });
        downloadFile(zipBytes, "converted.zip");
      } else {
        for (const file of processedSingleFiles) {
          downloadFile(file.bytes, file.name);
        }
      }

      const singleTotalSize = processedSingleFiles.reduce((s, f) => s + f.bytes.length, 0);
      const compressionHtml = getVideoCompressionHtml(inputFiles, processedSingleFiles);
      lastConvertedFiles = processedSingleFiles;
      const saved = getSavedFormat(processedSingleFiles, outputOption.format);
      const redirectHtml3 = getRedirectSuggestionHtml(processedSingleFiles);
      const singleFailureHtml = singleFailures.length > 0
        ? `<p style="color:#e74c3c"><b>${singleFailures.length} file${singleFailures.length !== 1 ? "s" : ""} failed:</b> ${singleFailures.join(", ")}</p>`
        : ``;
      const singleSkippedHtml = singleSkipped.length > 0
        ? `<p style="opacity:0.7"><b>${singleSkipped.length} file${singleSkipped.length !== 1 ? "s" : ""} skipped</b></p>`
        : ``;
      window.showPopup(
        `<h2>Converted ${processedSingleFiles.length} file${processedSingleFiles.length !== 1 ? "s" : ""} to ${saved.label}!</h2>` +
        `<p>Size: ${formatFileSize(singleTotalSize)} — took ${formatElapsed(Date.now() - _convertStartTime)}</p>` +
        compressionHtml +
        singleFailureHtml +
        getFailureReasonsHtml() +
        singleSkippedHtml +
        (processedSingleFiles.length > 1 && archiveMultiOutput ? `<p>Results delivered as a ZIP archive.</p>` : ``) +
        `<div class="popup-actions">` +
        getClipboardCopyHtml(processedSingleFiles, saved.mime) +
        `<button onclick="window.hidePopup()">OK</button>` +
        `</div>` +
        redirectHtml3
      );
      attachRedirectHandlers();
      onConversionComplete(`${processedSingleFiles.length} file${processedSingleFiles.length !== 1 ? "s" : ""} converted to ${saved.label}`);
    }

  } catch (e) {

    console.error(e);
    window.showPopup(
      `<h2>Conversion failed</h2>` +
      `<p>An unexpected error occurred during conversion.</p>` +
      `<p style="opacity:0.7;font-size:0.9em">${e instanceof Error ? e.message : String(e)}</p>` +
      `<p style="opacity:0.7;font-size:0.9em">Check the activity log in the top-right corner for details.</p>` +
      `<button onclick="window.hidePopup()">OK</button>`
    );

  } finally {
    _convertSettings = null;
  }

};
