import type { FileFormat } from "../FormatHandler.ts";

/** The categories of a format, which may leave them to its MIME type. */
export function categoriesOf (format: FileFormat): string[] {
  return [format.category ?? format.mime.split("/")[0]].flat();
}

/**
 * An error that other routes can't fix, with a message for the user. It ends
 * the search when the wanted output is in one of the given categories.
 */
export class FinalError extends Error {
  readonly #categories: string[];

  constructor (message: string, categories: string[]) {
    super(message);
    this.#categories = categories;
  }

  endsSearchFor (output: FileFormat): boolean {
    // PDF and SVG count as documents too, but can show pictures
    if (output.mime === "application/pdf" || output.mime.startsWith("image/")) return false;
    return categoriesOf(output).some(c => this.#categories.includes(c));
  }
}
