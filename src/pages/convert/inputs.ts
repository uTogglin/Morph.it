import type { FileFormat, FormatHandler } from "../../FormatHandler.js";
import { getCachedDetectedMime } from "../../utils/detect-format.js";
import { pickInput } from "../../utils/pick-input.js";

/** A format with the tool that reads or writes it */
export interface Option { format: FileFormat; handler: FormatHandler }

export const allOptions: Option[] = [];

/** Finds the matching allOptions entry for a file. */
export function findInputOption(file: File): Option | null {
  return pickInput(allOptions, file, getCachedDetectedMime(file));
}

/** Identifies an input format, for the conversion routes kept per format */
export const inputKey = (o: { format: FileFormat }) => `${o.format.mime}|${o.format.format}`;
