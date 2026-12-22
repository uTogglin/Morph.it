/** Short names, plain descriptions and tabs of the formats. Everything not listed here gets them from its own data. */
import type { FileFormat } from "../../FormatHandler.js";

export type Tab = "pic" | "vid" | "snd" | "doc" | "code" | "other";

export const TABS: readonly (readonly [Tab, string])[] = [
  ["pic", "Pictures"], ["vid", "Video"], ["snd", "Sound"], ["doc", "Documents"], ["code", "Code"], ["other", "Other"],
];

/** What the files of a tab are called when they are on the table */
export const WORDS: Record<Tab, readonly [one: string, many: string]> = {
  pic: ["picture", "pictures"], vid: ["video", "videos"], snd: ["sound", "sounds"],
  doc: ["document", "documents"], code: ["data file", "data files"], other: ["other file", "other files"],
};

/** The best known ones come first in their tab: type | format | short name | what it is good for */
const KNOWN: Record<Tab, string> = {
  pic: `image/png|png|PNG|Keeps see-through areas
image/jpeg|jpeg|JPG|Opens everywhere
image/webp|webp|WebP|Small files for websites
image/avif|avif|AVIF|Smallest, newer devices
image/svg+xml|svg|SVG|Logos, sharp at any size
application/pdf|pdf|PDF|To print or to send
image/gif|gif|GIF|Short moving pictures
image/tiff|tiff|TIFF|Full quality for printing
image/vnd.microsoft.icon|ico|ICO|Icons for sites and apps
image/jxl|jxl|JXL|Top quality, newer apps
image/bmp|bmp|BMP|For old Windows programs
image/x-qoi|qoi|QOI|Fast to open, for games
image/jp2|jp2|JP2|Archives and scans
image/x-tga|tga|TGA|Textures for games
image/icns|icns|ICNS|Icons for Mac apps`,
  vid: `video/mp4|mp4|MP4|Plays everywhere
video/webm|webm|WebM|Small, for websites
video/quicktime|mov|MOV|For Apple programs
video/x-matroska|matroska|MKV|Several sound tracks
image/gif|gif|GIF|Moving picture, no sound
video/x-msvideo|avi|AVI|For older programs
video/x-ms-asf|wmv|WMV|For older Windows PCs
video/mpeg|mpeg|MPG|For DVD players
video/mp2t|mpegts|TS|TV recordings
video/3gpp|3gp|3GP|For very old phones
video/ogg|ogv|OGV|Free and open
video/x-flv|flv|FLV|Old web players`,
  snd: `audio/mpeg|mp3|MP3|Plays everywhere
audio/wav|wav|WAV|Full quality, for editing
audio/mp4|m4a|M4A|Small, for Apple devices
audio/flac|flac|FLAC|Full quality, half the size
audio/ogg|ogg|OGG|Small, free and open
audio/ogg|opus|OPUS|Smallest, best for speech
audio/aac|aac|AAC|Small, for phones
audio/x-ms-wma|wma|WMA|For older Windows PCs
audio/aiff|aiff|AIFF|Full quality, for Macs
audio/x-ac3|ac3|AC3|For home cinemas
audio/mp4|alac|ALAC|Full quality, for Apple`,
  doc: `application/pdf|pdf|PDF|Same look everywhere
application/vnd.openxmlformats-officedocument.wordprocessingml.document|docx|DOCX|For Word
application/vnd.oasis.opendocument.text|odt|ODT|For LibreOffice
text/html|html|HTML|A web page
text/markdown|markdown|MD|Text with simple marks
text/plain|text|TXT|Only the words
application/epub+zip|epub|EPUB|For e-readers
application/rtf|rtf|RTF|For any text program
application/vnd.openxmlformats-officedocument.presentationml.presentation|pptx|PPTX|For PowerPoint
application/x-tex|latex|TEX|For science papers`,
  code: `application/json|json|JSON|For apps and websites
text/csv|csv|CSV|Tables, opens in Excel
application/xml|xml|XML|Data with tags
application/yaml|yaml|YAML|Settings, easy to read
text/tab-separated-values|tsv|TSV|Tables split by tabs
application/jsonl|jsonl|JSONL|One entry per line
text/css|css|CSS|Styles for websites
text/javascript|js|JS|A script for websites
text/x-python|py|PY|A Python script
application/x-sh|sh|SH|A shell script`,
  other: `application/zip|zip|ZIP|Opens everywhere
application/x-7z-compressed|7z|7Z|The smallest archive
application/x-tar|tar|TAR|For Linux and servers
font/woff2|woff2|WOFF2|Fonts for websites
font/otf|otf|OTF|Fonts for design
font/ttf|ttf|TTF|Fonts for any program
model/gltf-binary|glb|GLB|3D in one file
model/obj|obj|OBJ|3D, opens everywhere
model/stl|stl|STL|For 3D printing
text/calendar|ics|ICS|Calendar entries`,
};

export const keyOf = (format: FileFormat) => `${format.mime}|${format.format}`;

const known = new Map<string, { short: string; places: Map<Tab, { rank: number; about: string }> }>();
for (const [tab, lines] of Object.entries(KNOWN) as [Tab, string][]) {
  lines.split("\n").forEach((line, rank) => {
    const [mime, format, short, about] = line.split("|"), key = `${mime}|${format}`;
    if (!known.has(key)) known.set(key, { short, places: new Map() });
    known.get(key)!.places.set(tab, { rank, about });
  });
}

/** The tab that a format belongs to by its type */
export function tabOf(format: FileFormat): Tab {
  if (format.mime === "application/pdf") return "doc";
  const all = [format.category ?? []].flat().map(c => c.toLowerCase());
  const has = (...names: string[]) => all.some(c => names.includes(c));
  const type = format.mime.split("/")[0];
  if (has("model", "font", "archive") && !["image", "audio", "video"].includes(type)) return "other";
  if (type === "image" || (type !== "text" && has("image", "vector") && !has("data"))) return "pic";
  if (type === "audio" || (type !== "video" && has("audio"))) return "snd";
  if (type === "video" || has("video")) return "vid";
  if (has("data", "code", "database")) return "code";
  if (type === "text" || has("text", "document", "presentation", "spreadsheet")) return "doc";
  return "other";
}

/** All tabs that show a format: PDF is among the pictures and the documents */
export function tabsOf(format: FileFormat): Tab[] {
  const places = known.get(keyOf(format))?.places;
  return places ? [...places.keys()] : [tabOf(format)];
}

/** Place in the tab. Formats without one follow by name. */
export const rankOf = (format: FileFormat, tab: Tab) => known.get(keyOf(format))?.places.get(tab)?.rank ?? Infinity;

export function shortName(format: FileFormat): string {
  const short = known.get(keyOf(format))?.short;
  if (short) return short;
  const own = format.format.toUpperCase();
  return own.length <= 6 || !format.extension ? own : format.extension.toUpperCase();
}

/** The full name without remarks in brackets, which are mostly about the tool behind it */
export const fullName = (format: FileFormat) => format.name.replace(/\s*\([^)]*\)/g, "").trim() || format.name;

export function aboutOf(format: FileFormat, tab?: Tab): string {
  const places = known.get(keyOf(format))?.places;
  const about = places?.get(tab!)?.about ?? places?.values().next().value?.about;
  if (about) return about;
  const name = fullName(format), short = shortName(format);
  // Several formats share an ending, e.g. the kinds of Markdown
  return short === format.format.toUpperCase() || name.toLowerCase().includes(format.format.toLowerCase()) ? name : `${name}, ${format.format}`;
}
