import type { FileData, FileFormat } from "../FormatHandler.ts";
import { detectMimeFromBytes } from "./detect-format.ts";

/** What files of a format have to start with. Only for formats that every program marks the same way. */
const STARTS: [RegExp, string[]][] = [
  [/^(\x89PNG|\x8aMNG|\x8bJNG)/, ["image/png"]],
  [/^\xff\xd8/, ["image/jpeg"]],
  [/^GIF8/, ["image/gif"]],
  [/^BM/, ["image/bmp"]],
  [/^RIFF[^]{4}WEBP/, ["image/webp"]],
  [/^(II[*+]\0|MM\0[*+])/, ["image/tiff"]],
  [/^[^]{4}ftyp/, ["image/heic", "image/avif"]],
  [/^[^]{4}(ftyp|moov|mdat|free|skip|wide|pnot)/, ["video/mp4", "video/quicktime", "audio/mp4"]],
  [/^\x1aE\xdf\xa3/, ["video/webm", "video/x-matroska"]],
  [/^RIFF[^]{4}AVI/, ["video/x-msvideo"]],
  [/^(fLaC|ID3)/, ["audio/flac"]],
  [/^OggS/, ["audio/ogg"]],
  // Anything may come before the header, as long as it isn't much
  [/%PDF/, ["application/pdf"]],
  [/^(\0\x01\0\0|OTTO|true|typ1|ttcf|wOFF|wOF2)/, ["font/ttf", "font/otf", "font/woff", "font/woff2", "font/collection"]],
  [/^\x1f\x8b/, ["application/gzip"]],
  [/^7z\xbc\xaf/, ["application/x-7z-compressed"]],
];

const ZIP_FORMATS = /^application\/(epub\+zip|vnd\.openxmlformats-|vnd\.oasis\.opendocument\.)/;

const textOf = (bytes: Uint8Array) => String.fromCharCode(...bytes.subarray(0, 1024));

/** A ZIP ends with its table of contents, which is missing from incomplete ones */
function hasZipEnd (bytes: Uint8Array): boolean {
  for (let i = bytes.length - 22; i >= 0 && i > bytes.length - 66_000; i--) {
    if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && bytes[i + 2] === 5 && bytes[i + 3] === 6) return true;
  }
  return false;
}

/** Whether an MP4 or QuickTime file has its index, which is often missing after a cut-off download or recording */
function hasMovieIndex (bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 0;
  while (pos + 16 <= bytes.length) {
    const type = String.fromCharCode(...bytes.subarray(pos + 4, pos + 8));
    if (type === "moov" || type === "moof") return true;
    let size = view.getUint32(pos);
    if (size === 1) size = Number(view.getBigUint64(pos + 8));
    if (size < 8) return false;
    pos += size;
  }
  return false;
}

/** Whether the blocks of a JPEG lead to its picture */
function hasJpegPicture (bytes: Uint8Array): boolean {
  let pos = 2;
  while (bytes[pos] === 0xff) {
    const type = bytes[pos + 1];
    if (type === 0xda) return true;
    // Blocks may have more than one FF in front of them
    pos += type === 0xff ? 1 : 2 + bytes[pos + 2] * 256 + bytes[pos + 3];
  }
  return false;
}

/** Whether all parts of a TTF or OTF file are there */
function hasAllFontTables (bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = bytes.length < 12 ? Infinity : 12 + view.getUint16(4) * 16;
  if (end > bytes.length) return false;
  for (let pos = 12; pos < end; pos += 16) {
    if (view.getUint32(pos + 8) + view.getUint32(pos + 12) > bytes.length) return false;
  }
  return true;
}

/** ZIP-based formats. Some others with the type of a ZIP can be something else too, like Lottie's JSON. */
const isZip = (format: FileFormat) => format.mime === "application/zip"
  ? format.extension === "zip"
  : ZIP_FORMATS.test(format.mime);

const startOf = (format: FileFormat) => STARTS.find(([, mimes]) => mimes.includes(format.mime))?.[0];

/** Whether nothing can be done with an empty or damaged file of this format. An empty text makes a blank page. */
export function needsIntactFile (format: FileFormat): boolean {
  return isZip(format) || !!startOf(format) || /^(image|audio|video|font)\//.test(format.mime);
}

function isBroken ({ bytes }: FileData, format: FileFormat): boolean {
  const start = textOf(bytes);
  if (isZip(format)) {
    // Office files with a password aren't ZIP files
    return !start.startsWith("\xd0\xcf\x11\xe0") && !hasZipEnd(bytes);
  }
  const expected = startOf(format);
  if (!expected) return false;
  if (expected.test(start)) {
    if (/^(video\/(mp4|quicktime)|audio\/mp4)$/.test(format.mime)) return !hasMovieIndex(bytes);
    if (/^(\0\x01\0\0|OTTO|true)/.test(start)) return !hasAllFontTables(bytes);
    if (format.mime === "image/jpeg") return !hasJpegPicture(bytes);
    if (format.mime === "application/pdf") return !String.fromCharCode(...bytes.subarray(-2048)).includes("startxref");
    // The block after the header of a PNG has a name of four letters
    return start.startsWith("\x89PNG") && !/^[a-z]{4}$/i.test(start.slice(37, 41));
  }
  // It may be a good file with the wrong extension
  return detectMimeFromBytes(bytes) === null;
}

/**
 * Says why nothing can read these files, if one is clearly empty or damaged. Only for files
 * that already failed: some conversions work with any bytes, or need just part of the file.
 */
export function getBrokenFileReason (files: FileData[], format: FileFormat): string | null {
  for (const file of files) {
    if (file.bytes.length === 0) return `${file.name} is empty.`;
    if (isBroken(file, format)) {
      return `${file.name} is damaged, or isn't really in the ${format.extension.toUpperCase()} format.`;
    }
  }
  return null;
}
