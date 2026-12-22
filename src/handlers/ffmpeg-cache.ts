/**
 * Lets FFmpeg start with the format list from cache.json, instead of asking FFmpeg about each format.
 *
 * The list only counts if the same FFmpeg version and handler code made it. The build puts a key of
 * both into the app (see vite.config.js), and cache.json holds the key of the app that wrote it.
 */
import type { FileFormat } from "../FormatHandler.ts";

declare const __FFMPEG_FORMATS_KEY__: string;
const KEY = typeof __FFMPEG_FORMATS_KEY__ === "string" ? __FFMPEG_FORMATS_KEY__ : "";

/** An entry of cache.json. Only FFmpeg's has a key, which `new Map()` ignores. */
type CacheEntry = [handler: string, formats: FileFormat[], key?: string];

let isCurrent = false;

/** Call with the contents of cache.json */
export function checkFFmpegCache(entries: CacheEntry[]) {
  isCurrent = KEY !== "" && entries.some(([name, , key]) => name === "FFmpeg" && key === KEY);
}

/** Call when FFmpeg itself has listed its formats */
export function markFFmpegCacheCurrent() {
  isCurrent = true;
}

/** FFmpeg's formats, if they are known already */
export function getCachedFFmpegFormats(): FileFormat[] | undefined {
  const formats = isCurrent ? window.supportedFormatCache.get("FFmpeg") : undefined;
  return formats?.length ? formats : undefined;
}

/** Adds the key to FFmpeg's entry, for a new cache.json */
export function withFFmpegCacheKey(entry: [string, FileFormat[]]): CacheEntry {
  return entry[0] === "FFmpeg" && isCurrent && KEY ? [...entry, KEY] : entry;
}
