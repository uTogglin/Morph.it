import type { FileData } from "../../FormatHandler.js";
import { escapeHtml, formatFileSize } from "../../app/files.ts";
import { updateProcessButton } from "../../app/processing.ts";
import { state } from "../../app/state.ts";
import { applyFileCompression, type CompressionNote, QUALITY_PRESETS } from "../../compress.js";
import { settings } from "../../settings/store.ts";

const ui = {
  compressDropZone: document.querySelector("#compress-drop-zone") as HTMLDivElement,
  compressWorkspace: document.querySelector("#compress-workspace") as HTMLDivElement,
  compressFileList: document.querySelector("#compress-file-list") as HTMLDivElement,
  compressFileInput: document.querySelector("#compress-file-input") as HTMLInputElement,
};

/** What to tell the user about the last compression run */
let compressionNotes: CompressionNote[] = [];

/** Apply file compression: re-encodes video with adaptive CRF, optionally constrained to target size */
export async function applyCompression(files: FileData[]): Promise<FileData[]> {
  if (!settings.compress) return files;
  const targetBytes = settings.compressTarget > 0 ? settings.compressTarget * 1024 * 1024 : 0;
  compressionNotes = [];
  return await applyFileCompression(files, targetBytes, settings.compressMode, settings.compressSpeed, QUALITY_PRESETS[settings.compressQuality].crf, settings.compressCodec, settings.compressWebm, settings.compressQuality, compressionNotes);
}

/** Say which files came back as originals (or missed the target size) and why */
export function getCompressionNotesHtml(): string {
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

// ── Compress tool ────────────────────────────────────────────────────────────

const COMPRESS_EXTS = new Set(["mp4", "webm", "avi", "mov", "mkv", "flv", "wmv", "ogv", "m4v", "3gp", "ts", "mts", "hevc", "h265", "gif"]);

/** Load files into the compress tool workspace */
export function compressLoadFiles(files: File[]) {
  const valid = files.filter(f => {
    const ext = f.name.split(".").pop()?.toLowerCase() ?? "";
    return f.type.startsWith("video/") || f.type === "image/gif" || COMPRESS_EXTS.has(ext);
  });
  if (valid.length === 0) return;

  // Append to existing or start fresh
  const existing = new Set(state.selectedFiles.map(f => `${f.name}|${f.size}`));
  const merged = [...state.selectedFiles, ...valid.filter(f => !existing.has(`${f.name}|${f.size}`))];
  state.selectedFiles = merged;
  state.allUploadedFiles = merged;
  state.conversionQueue = [];
  state.currentQueueIndex = 0;
  state.isSameCategoryBatch = true;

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
  countLabel.textContent = state.selectedFiles.length === 1
    ? "1 file selected"
    : `${state.selectedFiles.length} files selected`;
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
  for (const file of state.selectedFiles) {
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
      const idx = state.selectedFiles.indexOf(file);
      if (idx !== -1) state.selectedFiles.splice(idx, 1);
      const allIdx = state.allUploadedFiles.indexOf(file);
      if (allIdx !== -1) state.allUploadedFiles.splice(allIdx, 1);
      if (state.selectedFiles.length === 0) {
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
export function compressResetState() {
  state.selectedFiles = [];
  state.allUploadedFiles = [];
  state.conversionQueue = [];
  state.currentQueueIndex = 0;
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
  if (state.activeTool !== "compress") return;
  e.preventDefault();
  if (e.dataTransfer?.files) compressLoadFiles(Array.from(e.dataTransfer.files));
});
