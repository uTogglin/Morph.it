import type { ConvertPathNode, FileFormat, FormatHandler } from "../../FormatHandler.js";
import handlers from "../../handlers";
import { getCachedDetectedMime } from "../../utils/detect-format.js";
import { pickInput } from "../../utils/pick-input.js";

/** Returns the broad media category from a file's MIME type.
 *  Prefers magic-byte detected MIME when available. */
export function getMediaCategory(file: File): string {
  const detectedMime = getCachedDetectedMime(file);
  const mime = detectedMime || file.type;
  return mime.split("/")[0] || "unknown";
}

/** Finds the matching allOptions entry for a file. */
export function findInputOption(file: File): { format: FileFormat; handler: FormatHandler } | null {
  return pickInput(allOptions, file, getCachedDetectedMime(file));
}

/** Identifies an input format, for the conversion routes kept per format */
export const inputKey = (o: { format: FileFormat }) => `${o.format.mime}|${o.format.format}`;

/** Input format of each file in a group: the selected one for files like the first, their own for the others */
export function getGroupInputOptions(files: File[], selected: { format: FileFormat; handler: FormatHandler }) {
  const own = files.map(findInputOption);
  return new Map(files.map((file, i) => {
    const option = own[i];
    return [file, option && own[0] && inputKey(option) !== inputKey(own[0]) ? option : selected];
  }));
}

/** Handlers that support conversion from any formats. */
const conversionsFromAnyInput: ConvertPathNode[] = handlers
.filter(h => h.supportAnyInput && h.supportedFormats)
.flatMap(h => h.supportedFormats!
  .filter(f => f.to)
  .map(f => ({ handler: h, format: f})))

export const allOptions: Array<{ format: FileFormat, handler: FormatHandler }> = [];
