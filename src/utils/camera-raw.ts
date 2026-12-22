import CommonFormats, { Category } from "../CommonFormats.ts";
import { FormatDefinition, type FileFormat } from "../FormatHandler.ts";

/** Camera RAW formats that ImageMagick decodes, tested with files from real cameras. Its X3F reader and GoPro's GPR don't work. */
const definitions: FormatDefinition[] = [
  CommonFormats.DNG, CommonFormats.CR2, CommonFormats.NEF, CommonFormats.ARW,
  CommonFormats.RAF, CommonFormats.ORF, CommonFormats.RW2, CommonFormats.CR3,
  ...([
    ["Nikon Coolpix RAW", "nrw", "image/x-nikon-nrw"],
    ["Pentax RAW", "pef", "image/x-pentax-pef"],
    ["Hasselblad RAW", "3fr", "image/x-hasselblad-3fr"],
    ["Hasselblad Flexible File Format", "fff", "image/x-hasselblad-fff"],
    ["Samsung RAW", "srw", "image/x-samsung-srw"],
    ["Canon RAW", "crw", "image/x-canon-crw"],
    ["Epson RAW", "erf", "image/x-epson-erf"],
    ["Mamiya RAW", "mef", "image/x-mamiya-mef"],
    ["Leaf RAW", "mos", "image/x-leaf-mos"],
    ["Minolta RAW", "mrw", "image/x-minolta-mrw"],
    ["Sony RAW 2", "sr2", "image/x-sony-sr2"],
    ["Sony RAW", "srf", "image/x-sony-srf"],
    ["Kodak RAW", "dcr", "image/x-kodak-dcr"],
    ["Kodak EasyShare RAW", "kdc", "image/x-kodak-kdc"],
    ["Phase One RAW", "iiq", "image/x-phaseone-iiq"],
    ["Leica RAW", "rwl", "image/x-leica-rwl"],
    ["Camera RAW", "raw", "image/x-panasonic-raw"]
  ] as const).map(([name, extension, mime]) => new FormatDefinition(name, extension, extension, mime, Category.IMAGE))
];

export const cameraRawFormats: FileFormat[] =
  definitions.map(d => d.builder(d.format.toUpperCase()).allowFrom().markLossless());

const mimeByExtension = new Map(definitions.map(d => [d.extension, d.mime]));

/** Signatures of the RAW formats that have one of their own. The others start like a TIFF. */
const SIGNATURES: [string, number, string][] = [
  ["CR\x02", 8, "cr2"], ["ftypcrx ", 4, "cr3"], ["HEAPCCDR", 6, "crw"], ["FUJIFILMCCD-RAW", 0, "raf"], ["\0MRM", 0, "mrw"],
  ["IIRO", 0, "orf"], ["IIRS", 0, "orf"], ["MMOR", 0, "orf"], ["IIU\0", 0, "rw2"]
];

/** MIME type of a camera RAW file, or null when it is something else. `known` is what its signature says otherwise. */
export function detectCameraRaw(bytes: Uint8Array, extension: string, known: string | null): string | null {
  const start = String.fromCharCode(...bytes.subarray(0, 24));
  const signed = SIGNATURES.find(([magic, offset]) => start.startsWith(magic, offset))?.[2];
  const byExtension = mimeByExtension.get(extension);
  if (signed || known === "image/tiff" || !known) return byExtension ?? (signed ? mimeByExtension.get(signed)! : null);
  return null;
}
