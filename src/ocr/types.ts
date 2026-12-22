export interface OcrBox { x0: number; y0: number; x1: number; y1: number }
export type OcrPoint = [x: number, y: number];
/** Corners clockwise from where the text starts, so a line that is tilted has a tilted box */
export type OcrQuad = [OcrPoint, OcrPoint, OcrPoint, OcrPoint];

/** One line of text, in pixels of the image that was read. */
export interface OcrLine {
  text: string;
  bbox: OcrBox;
  /** Only Tesseract fills this in. */
  words?: { is_bold?: boolean; is_italic?: boolean }[];
}

export interface OcrResult {
  text: string;
  lines: OcrLine[];
  /** Where each line of `text` is in the image. None for empty lines, and for lines whose place isn't known. */
  places: OcrQuad[][];
}

/** Lets a page follow the reading and stop it */
export interface OcrWatch {
  signal?: AbortSignal;
  /** The lines that were found, before they are read. Only PP-OCRv6 knows them early. */
  onFound?(boxes: OcrQuad[]): void;
  /** These of them, by number, have been read */
  onRead?(numbers: number[]): void;
}
