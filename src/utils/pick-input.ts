import type { FileFormat } from "../FormatHandler.ts";
import normalizeMimeType from "../normalizeMimeType.ts";
import { isWrappedFormat } from "./detect-format.ts";

/** Other spellings of an extension, in the order to look for them. */
const ALIASES: Record<string, string[]> = {};
for (const group of [
  "tiff tif", "jpg jpeg jfif jif jfi pjp", "mid midi kar rmi", "mpg mpeg mpe m1v m2v", "html htm xhtml", "yml yaml", "md markdown mdown mkd",
  "aif aiff aifc", "ogg oga opus spx ogx ogv", "m4a m4r", "m4v mp4", "txt text log", "wav wave", "au snd", "mkv mka", "webm weba", "ps ai", "tex latex",
  "db sqlite sqlite3 db3", "jp2 jpf jpx", "pct pict", "tga icb vda", "bmp dib rle", "ts m2t", "3gp 3gpp", "heic hif", "psd psb"
]) {
  const names = group.split(" ");
  for (const name of names) ALIASES[name] = [name, ...names.filter(n => n !== name)];
}
// The same data as a plain JPEG, which more tools can read
ALIASES.jpe = ["jpg", "jpeg", "jpe"];

/** The usual extension of MIME types shared by several formats, for files whose extension doesn't tell. */
const MAIN_EXTENSION: Record<string, string> = {
  "image/tiff": "tiff", "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/bmp": "bmp", "image/svg+xml": "svg", "image/jp2": "jp2",
  "image/vnd.microsoft.icon": "ico", "image/x-aseprite": "aseprite", "image/x-portable-pixmap": "ppm", "audio/mp4": "m4a", "video/quicktime": "mov",
  "video/mp2t": "ts", "video/x-ms-asf": "wmv", "application/zip": "zip", "application/gzip": "gz", "application/postscript": "ps", "application/json": "json",
  "application/yaml": "yml", "application/vnd.sqlite3": "db", "application/vnd.microsoft.portable-executable": "exe", "text/plain": "txt"
};

/** What a more specific type is when there is no format for it. */
const BASE_TYPE: Record<string, string> = { "video/ogg": "audio/ogg" };

type Option = { format: FileFormat };

/**
 * Picks the input format of a file. What the signature says comes first, then
 * the extension, then the type the browser reports, which is often a guess.
 * @param detected MIME type from the signature, if there is one.
 */
export function pickInput<T extends Option>(options: T[], file: { name: string, type: string }, detected: string | null | undefined): T | null {
  const extension = file.name.includes(".") ? file.name.split(".").pop()!.toLowerCase() : "";
  const names = ALIASES[extension] ?? [extension];
  const inputs = options.filter(o => o.format.from);
  const byExtension = (list: T[]) => {
    for (const name of names) {
      const match = name && list.find(o => o.format.extension?.toLowerCase() === name);
      if (match) return match;
    }
    return null;
  };
  const ofType = (mime: string) => inputs.filter(o => o.format.mime === mime);
  const main = (list: T[], mime: string) =>
    list.find(o => o.format.extension?.toLowerCase() === MAIN_EXTENSION[mime]) ?? list[0] ?? null;

  const signature = detected ? normalizeMimeType(detected) : "";
  if (signature && !isWrappedFormat(signature, extension)) {
    for (const mime of [signature, BASE_TYPE[signature]]) {
      const list = mime ? ofType(mime) : [];
      if (list.length) return byExtension(list) ?? main(list, mime);
    }
  }

  // "Unknown data" says nothing about the format
  const reported = file.type === "application/octet-stream" ? "" : normalizeMimeType(file.type);
  const list = reported ? ofType(reported) : [];
  return byExtension(list) ?? byExtension(inputs) ?? main(list, reported);
}
