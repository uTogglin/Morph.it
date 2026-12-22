import { _renderAppLogInto, appLogBuffer } from "../app/log.ts";
import { updateProcessButton } from "../app/processing.ts";
import { ocrTool, showHomePage, speechTool } from "../app/shell.ts";
import { state } from "../app/state.ts";
import { clearAllSiteData, clearModelCache, getCacheStats, requestPersistentStorage } from "../cached-fetch.js";
import { type CompressQuality, QUALITY_PRESETS } from "../compress.js";
import { buildOptionList } from "../pages/convert/formats.ts";
import { applyMiniPaintTheme } from "../pages/image-editor/image-editor.ts";
import { refreshVoices, showVoice } from "../tts-voices.ts";
import { settings } from "./store.ts";

const ui = {
  convertButton: document.querySelector("#convert-button") as HTMLButtonElement,
  modeToggleButton: document.querySelector("#mode-button") as HTMLButtonElement,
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
  compressTargetInput: document.querySelector("#compress-target-mb") as HTMLInputElement,
  compressPresetSelect: document.querySelector("#compress-preset-select") as HTMLSelectElement,
  codecPresetBtns: document.querySelectorAll(".codec-preset-btn") as NodeListOf<HTMLButtonElement>,
  codecHint: document.querySelector("#codec-hint") as HTMLParagraphElement,
  speedPresetBtns: document.querySelectorAll(".speed-preset-btn") as NodeListOf<HTMLButtonElement>,
  webmModeToggle: document.querySelector("#webm-mode-toggle") as HTMLButtonElement,
  webmHint: document.querySelector("#webm-hint") as HTMLParagraphElement,
  imgInpaintModelToggle: document.querySelector("#inpaint-model-toggle") as HTMLButtonElement,
  imgInpaintFeatherToggle: document.querySelector("#inpaint-feather-toggle") as HTMLButtonElement,
  openrouterApiKeyInput: document.querySelector("#openrouter-api-key") as HTMLInputElement,
  smTtsVoice: document.querySelector("#sm-tts-voice") as HTMLSelectElement,
  smTtsSpeed: document.querySelector("#sm-tts-speed") as HTMLInputElement,
  smTtsSpeedLabel: document.querySelector("#sm-tts-speed-label") as HTMLSpanElement,
  smSttModel: document.querySelector("#sm-stt-model") as HTMLSelectElement,
  smSttLanguage: document.querySelector("#sm-stt-language") as HTMLSelectElement,
  smSumModel: document.querySelector("#sm-sum-model") as HTMLSelectElement,
  smSumWordLimit: document.querySelector("#sm-sum-word-limit") as HTMLInputElement,
  smSumCorsProxy: document.querySelector("#sm-sum-cors-proxy") as HTMLButtonElement,
};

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

/** Default TTS speed */
let ttsSpeedDefault: string = (() => {
  try { return localStorage.getItem("convert-tts-speed") ?? "1"; } catch { return "1"; }
})();

/** Default summarize word limit */
let sumWordLimitDefault: string = (() => {
  try { return localStorage.getItem("convert-sum-word-limit") ?? "150"; } catch { return "150"; }
})();

// Speech, summarize, OCR and PDF-editor tools are initialized lazily on first
// open via ensureToolInit() in showToolView() — no eager init at startup.

// ── Speech settings panel ───────────────────────────────────────────────────
// Restore saved values into settings selects
if (ui.smTtsVoice) showVoice(ui.smTtsVoice, settings.ttsVoice);
if (ui.smTtsSpeed) { ui.smTtsSpeed.value = ttsSpeedDefault; if (ui.smTtsSpeedLabel) ui.smTtsSpeedLabel.textContent = `${parseFloat(ttsSpeedDefault).toFixed(1)}x`; }
if (ui.smSttModel) ui.smSttModel.value = settings.sttModel;
if (ui.smSttLanguage) ui.smSttLanguage.value = settings.sttLanguage;

ui.smTtsVoice?.addEventListener("change", () => {
  settings.ttsVoice = ui.smTtsVoice.value;
  try { localStorage.setItem("convert-tts-voice", settings.ttsVoice); } catch {}
  const el = document.getElementById("speech-tts-voice") as HTMLSelectElement | null;
  if (el) showVoice(el, settings.ttsVoice);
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
  settings.sttModel = ui.smSttModel.value;
  try { localStorage.setItem("convert-stt-model", settings.sttModel); } catch {}
  const mic = document.getElementById("speech-stt-mic-model") as HTMLSelectElement | null;
  const file = document.getElementById("speech-stt-file-model") as HTMLSelectElement | null;
  if (mic) mic.value = settings.sttModel;
  if (file) file.value = settings.sttModel;
});
ui.smSttLanguage?.addEventListener("change", () => {
  settings.sttLanguage = ui.smSttLanguage.value;
  try { localStorage.setItem("convert-stt-language", settings.sttLanguage); } catch {}
  const mic = document.getElementById("speech-stt-lang") as HTMLSelectElement | null;
  const file = document.getElementById("speech-stt-file-lang") as HTMLSelectElement | null;
  if (mic) mic.value = settings.sttLanguage;
  if (file) file.value = settings.sttLanguage;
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
  if (state.activeTool) {
    // On a tool page: hide sidebar, show only that tool's panel + general
    sidebar.classList.add("hidden");
    ui.settingsModal.classList.add("sm-no-sidebar");
    // Build a simple tab bar for the two panels
    const toolPanel = state.activeTool === "compress" ? "compress" : state.activeTool === "image" ? "image" : state.activeTool === "speech" ? "speech" : state.activeTool === "summarize" ? "summarize" : state.activeTool === "ocr" ? "ocr" : state.activeTool === "pdf-editor" ? "pdf-editor" : "convert";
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
    const showAsSecondary = isGeneral && state.activeTool !== null && panelName !== "convert";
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
    if (state.activeTool === "ocr" && ocrTtsOverlay && !ocrTtsOverlay.classList.contains("hidden")) { ocrTool?.stopTts(); return; }
    if (state.activeTool === "speech" && speechTtsOverlay && !speechTtsOverlay.classList.contains("hidden")) { speechTool?.stopTts(); return; }
    // Priority 3: go back to home from any tool page
    if (state.activeTool !== null) { showHomePage(); return; }
  }
  // Enter key triggers Convert button (unless typing in an input/textarea)
  if (e.key === "Enter" && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const tag = (e.target as HTMLElement)?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if (state.activeTool !== null) return; // don't trigger on tool pages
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

ui.modeToggleButton.addEventListener("click", () => {
  settings.formatList = settings.formatList === "simple" ? "advanced" : "simple";
  if (settings.formatList === "simple") {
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
      const panel = state.activeTool === "compress" ? "compress"
                  : state.activeTool === "image" ? "image"
                  : state.activeTool === "speech" ? "speech"
                  : state.activeTool === "summarize" ? "summarize"
                  : state.activeTool === "ocr" ? "ocr"
                  : state.activeTool === "pdf-editor" ? "pdf-editor"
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
  ui.autoDownloadToggle.classList.toggle("active", settings.autoDownload);
  ui.autoDownloadToggle.addEventListener("click", () => {
    settings.autoDownload = !settings.autoDownload;
    ui.autoDownloadToggle.classList.toggle("active", settings.autoDownload);
    try { localStorage.setItem("convert-auto-download", String(settings.autoDownload)); } catch {};
  });
}

// ──── Archive Multi-file Output Toggle ────
if (ui.archiveMultiToggle) {
  ui.archiveMultiToggle.classList.toggle("active", settings.zipResults);
  ui.archiveMultiToggle.addEventListener("click", () => {
    settings.zipResults = !settings.zipResults;
    ui.archiveMultiToggle.classList.toggle("active", settings.zipResults);
    try { localStorage.setItem("convert-archive-multi", String(settings.zipResults)); } catch {}
  });
}

// ──── Remove Background Toggles ────
export function updateBgUI() {
  // Correction only applies to local mode
  const correctionRow = ui.bgCorrectionToggle?.closest(".sm-switch-row");
  if (correctionRow) (correctionRow as HTMLElement).classList.toggle("hidden", settings.bgMode === "api");
  if (ui.bgModelRow) ui.bgModelRow.classList.toggle("hidden", settings.bgMode === "api");
  if (ui.bgModelSelect) ui.bgModelSelect.value = settings.bgModel;
  // API key only shown in API mode
  if (ui.bgApiKeyRow) ui.bgApiKeyRow.classList.toggle("hidden", settings.bgMode !== "api");
}

if (ui.removeBgToggle) {
  ui.removeBgToggle.classList.toggle("active", settings.removeBg);
  ui.removeBgToggle.addEventListener("click", () => {
    settings.removeBg = !settings.removeBg;
    ui.removeBgToggle.classList.toggle("active", settings.removeBg);
    updateBgUI();
    try { localStorage.setItem("convert-remove-bg-batch", String(settings.removeBg)); } catch {}
    syncImageSettingsUI();
    updateProcessButton();
  });
}
updateBgUI();

if (ui.bgModeToggle) {
  ui.bgModeToggle.textContent = settings.bgMode === "local" ? "Mode: Local" : "Mode: remove.bg API";
  ui.bgModeToggle.addEventListener("click", () => {
    settings.bgMode = settings.bgMode === "local" ? "api" : "local";
    ui.bgModeToggle.textContent = settings.bgMode === "local" ? "Mode: Local" : "Mode: remove.bg API";
    updateBgUI();
    try { localStorage.setItem("convert-bg-mode", settings.bgMode); } catch {}
    syncImageSettingsUI();
  });
}

ui.bgModelSelect?.addEventListener("change", () => {
  settings.bgModel = ui.bgModelSelect.value === "detail" ? "detail" : "fast";
  try { localStorage.setItem("convert-bg-model", settings.bgModel); } catch {}
});

if (ui.bgCorrectionToggle) {
  ui.bgCorrectionToggle.classList.toggle("active", settings.bgCorrection);
  ui.bgCorrectionToggle.addEventListener("click", () => {
    settings.bgCorrection = !settings.bgCorrection;
    ui.bgCorrectionToggle.classList.toggle("active", settings.bgCorrection);
    try { localStorage.setItem("convert-bg-correction", String(settings.bgCorrection)); } catch {}
    syncImageSettingsUI();
  });
}

if (ui.bgApiKeyInput) {
  ui.bgApiKeyInput.value = settings.bgApiKey;
  ui.bgApiKeyInput.addEventListener("input", () => {
    settings.bgApiKey = ui.bgApiKeyInput.value.trim();
    try { localStorage.setItem("convert-bg-api-key", settings.bgApiKey); } catch {}
    syncImageSettingsUI();
  });
}
if (ui.openrouterApiKeyInput) {
  ui.openrouterApiKeyInput.value = settings.openrouterKey;
  ui.openrouterApiKeyInput.addEventListener("input", () => {
    settings.openrouterKey = ui.openrouterApiKeyInput.value.trim();
    try { localStorage.setItem("convert-openrouter-key", settings.openrouterKey); } catch {}
  });
}
updateBgUI();

// ──── Image Rescale Toggle ────
if (ui.rescaleToggle) {
  ui.rescaleToggle.classList.toggle("active", settings.rescale);
  if (ui.rescaleOptions) ui.rescaleOptions.classList.toggle("hidden", !settings.rescale);
  ui.rescaleToggle.addEventListener("click", () => {
    settings.rescale = !settings.rescale;
    ui.rescaleToggle.classList.toggle("active", settings.rescale);
    if (ui.rescaleOptions) ui.rescaleOptions.classList.toggle("hidden", !settings.rescale);
    try { localStorage.setItem("convert-rescale", String(settings.rescale)); } catch {}
    syncImageSettingsUI();
    updateProcessButton();
  });
}
function updateRescalePlaceholders() {
  if (!ui.rescaleWidthInput || !ui.rescaleHeightInput) return;
  if (settings.rescaleLock) {
    ui.rescaleWidthInput.placeholder = settings.rescaleWidth > 0 ? "" : "auto";
    ui.rescaleHeightInput.placeholder = settings.rescaleHeight > 0 ? "" : "auto";
  } else {
    ui.rescaleWidthInput.placeholder = "";
    ui.rescaleHeightInput.placeholder = "";
  }
}
if (ui.rescaleWidthInput) {
  if (settings.rescaleWidth > 0) ui.rescaleWidthInput.value = String(settings.rescaleWidth);
  ui.rescaleWidthInput.addEventListener("input", () => {
    settings.rescaleWidth = parseInt(ui.rescaleWidthInput.value) || 0;
    if (settings.rescaleLock && settings.rescaleWidth > 0 && ui.rescaleHeightInput) {
      settings.rescaleHeight = 0;
      ui.rescaleHeightInput.value = "";
      try { localStorage.setItem("convert-rescale-height", "0"); } catch {}
    }
    updateRescalePlaceholders();
    try { localStorage.setItem("convert-rescale-width", String(settings.rescaleWidth)); } catch {}
    syncImageSettingsUI();
    updateProcessButton();
  });
}
if (ui.rescaleHeightInput) {
  if (settings.rescaleHeight > 0) ui.rescaleHeightInput.value = String(settings.rescaleHeight);
  ui.rescaleHeightInput.addEventListener("input", () => {
    settings.rescaleHeight = parseInt(ui.rescaleHeightInput.value) || 0;
    if (settings.rescaleLock && settings.rescaleHeight > 0 && ui.rescaleWidthInput) {
      settings.rescaleWidth = 0;
      ui.rescaleWidthInput.value = "";
      try { localStorage.setItem("convert-rescale-width", "0"); } catch {}
    }
    updateRescalePlaceholders();
    try { localStorage.setItem("convert-rescale-height", String(settings.rescaleHeight)); } catch {}
    syncImageSettingsUI();
    updateProcessButton();
  });
}
if (ui.rescaleLockInput) {
  ui.rescaleLockInput.checked = settings.rescaleLock;
  ui.rescaleLockInput.addEventListener("change", () => {
    settings.rescaleLock = ui.rescaleLockInput.checked;
    if (settings.rescaleLock && settings.rescaleWidth > 0 && settings.rescaleHeight > 0) {
      // When locking with both set, keep width and clear height
      settings.rescaleHeight = 0;
      if (ui.rescaleHeightInput) ui.rescaleHeightInput.value = "";
      try { localStorage.setItem("convert-rescale-height", "0"); } catch {}
    }
    updateRescalePlaceholders();
    try { localStorage.setItem("convert-rescale-lock", String(settings.rescaleLock)); } catch {}
    syncImageSettingsUI();
  });
}
updateRescalePlaceholders();

// ──── Privacy Mode Toggle ────
if (ui.privacyToggle) {
  ui.privacyToggle.classList.toggle("active", settings.privacy);
  ui.privacyToggle.addEventListener("click", () => {
    settings.privacy = !settings.privacy;
    ui.privacyToggle.classList.toggle("active", settings.privacy);
    try { localStorage.setItem("convert-privacy", String(settings.privacy)); } catch {}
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
  set("cq-codec", settings.compressWebm ? "WebM" : settings.compressCodec === "h265" ? "H.265" : "H.264");
  set("cq-speed", { fast: "Fast", balanced: "Balanced", quality: "Quality" }[settings.compressSpeed]);
  set("cq-target", settings.compressTarget > 0 ? `${settings.compressTarget} MB` : { small: "Smaller file", balanced: "Balanced", best: "Best quality" }[settings.compressQuality]);
}
updateCompressPills();

if (ui.compressTargetInput) {
  if (settings.compressTarget > 0) ui.compressTargetInput.value = String(settings.compressTarget);
  ui.compressTargetInput.addEventListener("input", () => {
    settings.compressTarget = parseFloat(ui.compressTargetInput.value) || 0;
    if (ui.compressPresetSelect) ui.compressPresetSelect.value = settings.compressTarget > 0 ? "" : settings.compressQuality;
    updateCompressPills();
    try { localStorage.setItem("convert-compress-target", String(settings.compressTarget)); } catch {}
    updateProcessButton();
  });
}

if (ui.compressPresetSelect) {
  // Restore saved preset value
  if (settings.compressTarget > 0) {
    const opts = Array.from(ui.compressPresetSelect.options);
    const match = opts.find(o => parseFloat(o.value) === settings.compressTarget);
    ui.compressPresetSelect.value = match ? match.value : "";
  } else {
    ui.compressPresetSelect.value = settings.compressQuality;
  }
  ui.compressPresetSelect.addEventListener("change", () => {
    const picked = ui.compressPresetSelect.value;
    if (picked in QUALITY_PRESETS) {
      settings.compressQuality = picked as CompressQuality;
      try { localStorage.setItem("convert-compress-quality", settings.compressQuality); } catch {}
    }
    const size = parseFloat(picked) || 0;
    settings.compressTarget = size;
    updateCompressPills();
    if (ui.compressTargetInput) ui.compressTargetInput.value = size > 0 ? String(size) : "";
    try { localStorage.setItem("convert-compress-target", String(settings.compressTarget)); } catch {}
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
    const hint = codecHints[settings.compressCodec] ?? "";
    ui.codecHint.textContent = hint;
    ui.codecHint.classList.toggle("hidden", !hint);
  }
}
ui.codecPresetBtns.forEach(btn => {
  const codec = btn.getAttribute("data-codec") ?? "h264";
  btn.classList.toggle("selected", codec === settings.compressCodec);
  btn.addEventListener("click", () => {
    settings.compressCodec = codec as "h264" | "h265";
    ui.codecPresetBtns.forEach(b => b.classList.toggle("selected", b.getAttribute("data-codec") === codec));
    updateCodecHint();
    updateCompressPills();
    try { localStorage.setItem("convert-compress-codec", settings.compressCodec); } catch {}
  });
});
updateCodecHint();

// Encoder speed preset
ui.speedPresetBtns.forEach(btn => {
  const speed = btn.getAttribute("data-speed") ?? "balanced";
  btn.classList.toggle("selected", speed === settings.compressSpeed);
  btn.addEventListener("click", () => {
    settings.compressSpeed = speed as "fast" | "balanced" | "quality";
    ui.speedPresetBtns.forEach(b => b.classList.toggle("selected", b.getAttribute("data-speed") === speed));
    updateCompressPills();
    try { localStorage.setItem("convert-compress-speed", settings.compressSpeed); } catch {}
  });
});

// WebM mode toggle
if (ui.webmModeToggle) {
  ui.webmModeToggle.classList.toggle("active", settings.compressWebm);
  if (ui.webmHint) ui.webmHint.classList.toggle("hidden", !settings.compressWebm);
  ui.webmModeToggle.addEventListener("click", () => {
    settings.compressWebm = !settings.compressWebm;
    updateCompressPills();
    ui.webmModeToggle.classList.toggle("active", settings.compressWebm);
    if (ui.webmHint) ui.webmHint.classList.toggle("hidden", !settings.compressWebm);
    try { localStorage.setItem("convert-compress-webm", String(settings.compressWebm)); } catch {}
  });
}

// ── Image Tools: miniPaint Bridge + Processing ──────────────────────────────

/** Sync image settings UI in the settings modal */
export function syncImageSettingsUI() {
  if (ui.imgInpaintModelToggle) ui.imgInpaintModelToggle.textContent = settings.inpaintModel === "lama" ? "Model: LaMa (HQ)" : "Model: MI-GAN";
  if (ui.imgInpaintFeatherToggle) ui.imgInpaintFeatherToggle.classList.toggle("active", settings.inpaintFeather);
}

/** Also sync the modal settings UI from global state */
function syncModalSettingsUI() {
  if (ui.removeBgToggle) ui.removeBgToggle.classList.toggle("active", settings.removeBg);
  if (ui.bgModeToggle) {
    ui.bgModeToggle.textContent = settings.bgMode === "local" ? "Mode: Local" : "Mode: remove.bg API";
  }
  updateBgUI();
  if (ui.bgCorrectionToggle) ui.bgCorrectionToggle.classList.toggle("active", settings.bgCorrection);
  if (ui.bgApiKeyInput) ui.bgApiKeyInput.value = settings.bgApiKey;
  if (ui.rescaleToggle) ui.rescaleToggle.classList.toggle("active", settings.rescale);
  if (ui.rescaleOptions) ui.rescaleOptions.classList.toggle("hidden", !settings.rescale);
  if (ui.rescaleWidthInput) ui.rescaleWidthInput.value = settings.rescaleWidth > 0 ? String(settings.rescaleWidth) : "";
  if (ui.rescaleHeightInput) ui.rescaleHeightInput.value = settings.rescaleHeight > 0 ? String(settings.rescaleHeight) : "";
  if (ui.rescaleLockInput) ui.rescaleLockInput.checked = settings.rescaleLock;
}

/** Wire settings modal inpaint controls */
ui.imgInpaintModelToggle?.addEventListener("click", () => {
  settings.inpaintModel = settings.inpaintModel === "migan" ? "lama" : "migan";
  try { localStorage.setItem("convert-inpaint-model", settings.inpaintModel); } catch {}
  syncImageSettingsUI();
  syncModalSettingsUI();
});
ui.imgInpaintFeatherToggle?.addEventListener("click", () => {
  settings.inpaintFeather = !settings.inpaintFeather;
  try { localStorage.setItem("convert-inpaint-feather", String(settings.inpaintFeather)); } catch {}
  syncImageSettingsUI();
  syncModalSettingsUI();
});
