import type { FileData } from "../FormatHandler.js";
import { applyAfterCutout } from "../convert-settings/run.ts";
import handlers from "../handlers";
import { applyBgRemoval } from "../media/background.ts";
import { applyRescale, rescaleExts } from "../media/images.ts";
import { applyMetadataStrip, bgRemovalExts } from "../media/metadata.ts";
import { applyCompression, compressLoadFiles } from "../pages/compress/compress.ts";
import { convertState } from "../pages/convert/state.ts";
import { imgLoadFiles, imgResetState } from "../pages/image-editor/image-editor.ts";
import { settings } from "../settings/store.ts";
import { formatFileSize } from "./files.ts";
import { showToolView } from "./shell.ts";
import { state } from "./state.ts";

const ui = {
  convertButton: document.querySelector("#convert-button") as HTMLButtonElement,
};

/** Apply inpainting to files — now a no-op since inpainting is done interactively in miniPaint */
async function applyInpainting(files: FileData[]): Promise<FileData[]> {
  return files;
}

/** Apply processing steps gated by the active tool */
export async function applyToolProcessing(files: FileData[]): Promise<FileData[]> {
  if (state.activeTool === "convert") {
    // Convert: BG removal (if switched on) → metadata strip (privacy)
    files = await applyBgRemoval(files);
    if (convertState.settings?.afterCutout) files = await applyAfterCutout(handlers, files, convertState.settings);
    // Chosen settings already took care of the metadata. This would encode the pictures once more.
    if (!convertState.settings) files = await applyMetadataStrip(files);
  } else if (state.activeTool === "compress") {
    // Compress: strip image metadata (privacy) + compression
    files = await applyMetadataStrip(files);
    files = await applyCompression(files);
  } else if (state.activeTool === "image") {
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

const videoCompressionExts = new Set([
  "mp4", "webm", "avi", "mov", "mkv", "flv", "wmv", "ogv", "m4v", "3gp", "ts", "mts",
]);

/** Image extensions for redirect suggestion */
const imageExts = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "ico", "avif", "tiff", "tif"]);

/** Generate redirect suggestion HTML if all output files are images or all are videos */
export function getRedirectSuggestionHtml(files: FileData[]): string {
  if (state.activeTool !== "convert" || files.length === 0) return "";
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
export function attachRedirectHandlers() {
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
  const newFiles: File[] = state.lastConvertedFiles.map(f => {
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

export function getVideoCompressionHtml(inputFiles: File[], outputFiles: FileData[]): string {
  const compressionActive = settings.compress;
  if (!compressionActive) return "";
  const videoInputs = inputFiles.filter(f => state.activeTool === "compress" || isVideoFile(f.name));
  const videoOutputs = outputFiles.filter(f => state.activeTool === "compress" || isVideoFile(f.name));
  if (videoInputs.length === 0 || videoOutputs.length === 0) return "";
  const before = videoInputs.reduce((s, f) => s + f.size, 0);
  const after = videoOutputs.reduce((s, f) => s + f.bytes.length, 0);
  return `<p>Compression: ${formatFileSize(before)} → ${formatFileSize(after)}</p>`;
}

/** Update the convert button to show "Process" mode when processing settings are active but no output format is selected */
export function updateProcessButton() {
  const hasFiles = state.selectedFiles.length > 0;
  const hasImageFiles = hasFiles && state.selectedFiles.some(f => {
    const ext = f.name.split(".").pop()?.toLowerCase() ?? "";
    return rescaleExts.has(ext) || bgRemovalExts.has(ext);
  });
  const rescaleReady = settings.rescale && (settings.rescaleWidth > 0 || settings.rescaleHeight > 0);
  const compressReady = settings.compress;
  const hasImageProcessing = rescaleReady || settings.removeBg;
  const hasProcessing = hasImageProcessing || compressReady;
  const outputSelected = document.querySelector("#to-list .selected");

  // Compression applies to any file, image processing only to images
  const canProcess = (hasImageFiles && hasImageProcessing) || (hasFiles && compressReady);

  // Dedicated tool pages: always use process mode (no output format needed)
  if (state.activeTool === "compress") {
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

  if (state.activeTool === "image") {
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
