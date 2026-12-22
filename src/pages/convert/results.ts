/** What happens to converted files before they are saved. */
import type { FileData } from "../../FormatHandler.js";
import { applyAfterCutout } from "../../convert-settings/run.ts";
import handlers from "../../handlers";
import { applyBgRemoval } from "../../media/background.ts";
import { applyMetadataStrip } from "../../media/metadata.ts";
import { convertState } from "./state.ts";

/** Removes backgrounds (if switched on) and metadata (privacy mode) */
export async function finishResults(files: FileData[]): Promise<FileData[]> {
  files = await applyBgRemoval(files);
  if (convertState.settings?.afterCutout) files = await applyAfterCutout(handlers, files, convertState.settings);
  // Chosen settings already took care of the metadata. This would encode the pictures once more.
  if (!convertState.settings) files = await applyMetadataStrip(files);
  return files;
}

const MIMES: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
  webp: "image/webp", bmp: "image/bmp", svg: "image/svg+xml", ico: "image/x-icon",
  avif: "image/avif", tiff: "image/tiff", tif: "image/tiff",
  heif: "image/heif", heic: "image/heic",
  mp4: "video/mp4", webm: "video/webm", avi: "video/x-msvideo", mov: "video/quicktime",
  mkv: "video/x-matroska", flv: "video/x-flv", wmv: "video/x-ms-wmv", ogv: "video/ogg",
  m4v: "video/x-m4v", "3gp": "video/3gpp", ts: "video/mp2t", mts: "video/mp2t",
  hevc: "video/hevc", h265: "video/hevc",
};
const PICTURES = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "ico", "avif", "tiff", "tif"]);
const VIDEOS = new Set(["mp4", "webm", "avi", "mov", "mkv", "flv", "wmv", "ogv", "m4v", "3gp", "ts", "mts"]);

export const endingOf = (name: string) => name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";

/** The results as files, to go on with them in another tool */
export const asFiles = (results: FileData[]): File[] => results.map(f =>
  new File([f.bytes as BlobPart], f.name, { type: MIMES[endingOf(f.name)] ?? "application/octet-stream" }));

/** The tool that goes on with these files, if they are all pictures or all videos */
export function nextTool(results: FileData[]): "image" | "compress" | null {
  if (!results.length) return null;
  if (results.every(f => PICTURES.has(endingOf(f.name)))) return "image";
  return results.every(f => VIDEOS.has(endingOf(f.name))) ? "compress" : null;
}
