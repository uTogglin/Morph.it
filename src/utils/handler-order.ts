import type { FileFormat, FormatHandler } from "../FormatHandler.ts";

/** Engines that start slowly. They come after the light converters, in this order. */
const HEAVY = [
  "wabt", "sqlite3", "shToElf", "heic", "VexFlow", "typst", "bsor", "htmlToExe", "batToExe", "libopenmpt",
  "threejs", "ImageMagick", "sppd", "archive", "floHandler", "midi", "FFmpeg", "pandoc"
];

/**
 * Puts the format cache in a fixed order. The route search prefers handlers near the start,
 * and without this the order depends on which handler happened to start first.
 * @param last Handlers that go to the end, so adding one doesn't change existing routes.
 */
export function sortFormatCache (cache: Map<string, FileFormat[]>, handlers: FormatHandler[], last: FormatHandler[]) {
  const names = handlers.map(h => h.name);
  const lastNames = new Set(last.map(h => h.name));
  const group = (name: string) => lastNames.has(name) ? 2 : HEAVY.includes(name) ? 1 : 0;
  const position = (name: string) => group(name) === 1 ? HEAVY.indexOf(name) : names.indexOf(name);
  return new Map([...cache].sort(([a], [b]) => group(a) - group(b) || position(a) - position(b)));
}
