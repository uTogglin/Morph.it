/** What happens to converted files before they are saved, and the ways to go on with them. */
import type { FileData } from "../../FormatHandler.js";
import { openTool } from "../../app/shell.ts";
import { applyAfterCutout } from "../../convert-settings/run.ts";
import handlers from "../../handlers";
import { applyBgRemoval } from "../../media/background.ts";
import { applyMetadataStrip } from "../../media/metadata.ts";
import { convertState } from "./state.ts";

const convertButton = document.querySelector("#convert-button") as HTMLButtonElement;

/** Removes backgrounds (if switched on) and metadata (privacy mode) */
export async function finishResults(files: FileData[]): Promise<FileData[]> {
  files = await applyBgRemoval(files);
  if (convertState.settings?.afterCutout) files = await applyAfterCutout(handlers, files, convertState.settings);
  // Chosen settings already took care of the metadata. This would encode the pictures once more.
  if (!convertState.settings) files = await applyMetadataStrip(files);
  return files;
}

const videoCompressionExts = new Set([
  "mp4", "webm", "avi", "mov", "mkv", "flv", "wmv", "ogv", "m4v", "3gp", "ts", "mts",
]);

/** Image extensions for redirect suggestion */
const imageExts = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "ico", "avif", "tiff", "tif"]);

/** Generate redirect suggestion HTML if all output files are images or all are videos */
export function getRedirectSuggestionHtml(files: FileData[]): string {
  if (files.length === 0) return "";
  const allImages = files.every(f => {
    const ext = f.name.split(".").pop()?.toLowerCase() ?? "";
    return imageExts.has(ext);
  });
  const allVideos = files.every(f => {
    const ext = f.name.split(".").pop()?.toLowerCase() ?? "";
    return videoCompressionExts.has(ext);
  });
  if (allImages) {
    return `<br><button class="popup-redirect-btn" data-redirect-tool="image">Open in the image editor &rarr;</button>`;
  }
  if (allVideos) {
    return `<br><button class="popup-redirect-btn" data-redirect-tool="compress">Compress &rarr;</button>`;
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
  const newFiles: File[] = convertState.lastConvertedFiles.map(f => {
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

  void openTool(tool, { files: newFiles });
}

/** Convert only works once an output format is chosen */
export function updateConvertButton() {
  if (!document.querySelector("#to-list .selected")) convertButton.className = "disabled";
}
