import type { FileData } from "../../FormatHandler.js";
import { checkMemoryForFiles, escapeHtml, formatFileSize } from "../../app/files.ts";
import { downloadFile } from "../../app/output-tray.ts";
import { applyFileCompression, type CompressionNote, QUALITY_PRESETS } from "../../compress.js";
import { applyMetadataStrip } from "../../media/metadata.ts";
import { settings } from "../../settings/store.ts";
import { withUniqueNames } from "../../utils/file-utils.ts";
import JSZip from "jszip";

const ui = {
  compressDropZone: document.querySelector("#compress-drop-zone") as HTMLDivElement,
  compressWorkspace: document.querySelector("#compress-workspace") as HTMLDivElement,
  compressFileList: document.querySelector("#compress-file-list") as HTMLDivElement,
  compressButton: document.querySelector("#compress-button") as HTMLButtonElement,
  compressFileInput: document.querySelector("#compress-file-input") as HTMLInputElement,
};

let files: File[] = [];

/** What to tell the user about the last compression run */
let compressionNotes: CompressionNote[] = [];

/** Apply file compression: re-encodes video with adaptive CRF, optionally constrained to target size */
async function applyCompression(files: FileData[]): Promise<FileData[]> {
  const targetBytes = settings.compressTarget > 0 ? settings.compressTarget * 1024 * 1024 : 0;
  compressionNotes = [];
  return await applyFileCompression(files, targetBytes, settings.compressMode, settings.compressSpeed, QUALITY_PRESETS[settings.compressQuality].crf, settings.compressCodec, settings.compressWebm, settings.compressQuality, compressionNotes);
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

// ── Compress tool ────────────────────────────────────────────────────────────

const COMPRESS_EXTS = new Set(["mp4", "webm", "avi", "mov", "mkv", "flv", "wmv", "ogv", "m4v", "3gp", "ts", "mts", "hevc", "h265", "gif"]);

/** Adds videos to the list, from the file picker, another tool, dropped or pasted */
export function addFiles(newFiles: File[]) {
  const valid = newFiles.filter(f => {
    const ext = f.name.split(".").pop()?.toLowerCase() ?? "";
    return f.type.startsWith("video/") || f.type === "image/gif" || COMPRESS_EXTS.has(ext);
  });
  if (valid.length === 0) return;

  const existing = new Set(files.map(f => `${f.name}|${f.size}`));
  files.push(...valid.filter(f => !existing.has(`${f.name}|${f.size}`)));

  // Switch to workspace view
  ui.compressDropZone?.classList.add("hidden");
  ui.compressWorkspace?.classList.remove("hidden");
  compressRenderFiles();
}

/** Render the compress file list */
function compressRenderFiles() {
  if (!ui.compressFileList) return;
  ui.compressFileList.innerHTML = "";

  const header = document.createElement("div");
  header.className = "compress-file-header";
  const countLabel = document.createElement("span");
  countLabel.textContent = files.length === 1
    ? "1 file selected"
    : `${files.length} files selected`;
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
  for (const file of files) {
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
      files = files.filter(f => f !== file);
      if (files.length === 0) compressResetState();
      else compressRenderFiles();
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
  files = [];
  ui.compressDropZone?.classList.remove("hidden");
  ui.compressWorkspace?.classList.add("hidden");
  ui.compressFileList.innerHTML = "";
}

// Compress drop zone: click → trigger file input
ui.compressDropZone?.addEventListener("click", () => ui.compressFileInput?.click());

// Compress drop zone: drag-and-drop
ui.compressDropZone?.addEventListener("dragover", (e) => e.preventDefault());
ui.compressDropZone?.addEventListener("drop", (e) => {
  e.preventDefault();
  e.stopPropagation();
  if (e.dataTransfer?.files) addFiles(Array.from(e.dataTransfer.files));
});

// Compress file input change handler
ui.compressFileInput?.addEventListener("change", () => {
  const chosen = Array.from(ui.compressFileInput.files ?? []);
  ui.compressFileInput.value = "";
  addFiles(chosen);
});

ui.compressButton.addEventListener("click", async () => {
  const inputs = [...files];
  if (inputs.length === 0 || !checkMemoryForFiles(inputs)) return;
  try {
    window.showPopup("<h2>Compressing...</h2>");
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

    const read = await Promise.all(inputs.map(async file => ({ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) })));
    const results = withUniqueNames(await applyCompression(await applyMetadataStrip(read)));

    if (results.length > 1 && settings.zipResults) {
      const zip = new JSZip();
      for (const f of results) zip.file(f.name, f.bytes);
      downloadFile(await zip.generateAsync({ type: "uint8array" }), "compressed.zip");
    } else {
      for (const f of results) downloadFile(f.bytes, f.name);
    }

    const before = inputs.reduce((s, f) => s + f.size, 0), after = results.reduce((s, f) => s + f.bytes.length, 0);
    window.showPopup(
      `<h2>Processed ${results.length} file${results.length !== 1 ? "s" : ""}!</h2>` +
      `<p>Compression: ${formatFileSize(before)} → ${formatFileSize(after)}</p>` +
      getCompressionNotesHtml() +
      (results.length > 1 && settings.zipResults ? `<p>Results delivered as a ZIP archive.</p>` : ``) +
      `<button onclick="window.hidePopup()">OK</button>`
    );
  } catch (e) {
    window.hidePopup();
    alert("Error during processing:\n" + e);
    console.error(e);
  }
});
