import "./output-tray.css";
import { settings } from "../settings/store.ts";
import { copyToClipboard, formatFileSize, triggerDownload } from "./files.ts";
import { saveRecentFile } from "./recent.ts";
import { state } from "./state.ts";

const ui = {
  outputTray: document.querySelector("#output-tray") as HTMLDivElement,
  outputTrayGrid: document.querySelector("#output-tray-grid") as HTMLDivElement,
  downloadAllBtn: document.querySelector("#download-all-btn") as HTMLButtonElement,
  clearOutputBtn: document.querySelector("#clear-output-btn") as HTMLButtonElement,
};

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

/** Track blob URLs for cleanup */
const outputTrayUrls: string[] = [];
const OUTPUT_TRAY_MAX = 100;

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

export function downloadFile(bytes: Uint8Array, name: string) {
  addToOutputTray(bytes, name);
  if (settings.autoDownload) {
    const blobUrl = outputTrayUrls[outputTrayUrls.length - 1];
    triggerDownload(blobUrl, name);
  }
  saveRecentFile(name, state.activeTool || "convert");
}
