export interface OcrBox { x0: number; y0: number; x1: number; y1: number }

/** One line of text, in pixels of the image that was read. */
export interface OcrLine {
  text: string;
  bbox: OcrBox;
  /** Only Tesseract fills this in. */
  words?: { is_bold?: boolean; is_italic?: boolean }[];
}

export interface OcrResult { text: string; lines: OcrLine[] }
