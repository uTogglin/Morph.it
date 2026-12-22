import { compressResetState } from "../pages/compress/compress.ts";
import { imageEditor, imgResetState } from "../pages/image-editor/image-editor.ts";
import { qiResetState } from "../pages/image/image.ts";
import { syncImageSettingsUI } from "../settings/old-modal.ts";
import { settings } from "../settings/store.ts";
import { updateProcessButton } from "./processing.ts";
import { renderRecentFiles } from "./recent.ts";
import { state } from "./state.ts";

const ui = {
  homePage: document.querySelector("#home-page") as HTMLElement,
  backToHome: document.querySelector("#back-to-home") as HTMLButtonElement,
  compressDropZone: document.querySelector("#compress-drop-zone") as HTMLDivElement,
  compressWorkspace: document.querySelector("#compress-workspace") as HTMLDivElement,
};

// ── Page transition helper ───────────────────────────────────────────────────
function animatePageIn(el: HTMLElement) {
  el.classList.remove("page-enter");
  void el.offsetWidth; // force reflow so re-adding class restarts animation
  el.classList.add("page-enter");
  el.addEventListener("animationend", () => el.classList.remove("page-enter"), { once: true });
}
export let ocrTool: { stopTts: () => void } | undefined;
export let speechTool: { stopTts: () => void } | undefined;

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
      p = import("../speech-tool.js").then(m => { speechTool = m.initSpeechTool(); });
      break;
    case "summarize":
      p = import("../summarize-tool.js").then(m => { m.initSummarizeTool(); });
      break;
    case "ocr":
      p = import("../ocr-tool.js").then(m => { ocrTool = m.initOcrTool(); });
      break;
    case "pdf-editor":
      p = import("../pdf-editor-tool.js").then(m => { m.initPdfEditorTool(); });
      break;
    case "editor":
      p = import("../editor-page.js").then(m => { m.initEditorPage(); });
      break;
    default:
      return Promise.resolve();
  }
  // On failure, drop the memo so a later open can retry.
  p = p.catch(err => { console.error(`[${tool}] init failed:`, err); toolInitPromises.delete(tool); });
  toolInitPromises.set(tool, p);
  return p;
}

export function showHomePage() {
  if (state.activeTool === "image" && !imageEditor.mayLeave()) return;
  // Clean up tool state when navigating away
  if (state.activeTool === "compress") compressResetState();
  if (state.activeTool === "image") imgResetState();
  if (state.activeTool === "quick-image") qiResetState();
  if (state.activeTool === "ocr") ocrTool?.stopTts();
  if (state.activeTool === "speech") speechTool?.stopTts();
  state.activeTool = null;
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

export function showToolView(tool: "convert" | "compress" | "image" | "quick-image" | "speech" | "summarize" | "ocr" | "pdf-editor" | "editor") {
  if (state.activeTool === "image" && tool !== "image" && !imageEditor.mayLeave()) return;
  // Clean up tool state when switching away
  if (state.activeTool === "compress" && tool !== "compress") compressResetState();
  if (state.activeTool === "image" && tool !== "image") imgResetState();
  if (state.activeTool === "quick-image" && tool !== "quick-image") qiResetState();
  if (state.activeTool === "ocr" && tool !== "ocr") ocrTool?.stopTts();
  if (state.activeTool === "speech" && tool !== "speech") speechTool?.stopTts();
  state.activeTool = tool;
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
    if (!settings.compress) {
      settings.compress = true;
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
