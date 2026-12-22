import type { FileFormat } from "../FormatHandler.ts";

/** More formats FFmpeg can handle but doesn't list under these names. */
export const extraFFmpegFormats = (): FileFormat[] => [
  { name: "Ogg Video", format: "ogv", extension: "ogv", mime: "video/ogg", from: true, to: false, internal: "ogg", category: "video", lossless: false },
  { name: "Windows Media Audio", format: "wma", extension: "wma", mime: "audio/x-ms-wma", from: true, to: true, internal: "asf", category: "audio", lossless: false },
  { name: "DSD Audio (DSDIFF)", format: "dff", extension: "dff", mime: "audio/x-dff", from: true, to: false, internal: "iff", category: "audio", lossless: false },
  { name: "Compressed AIFF", format: "aifc", extension: "aifc", mime: "audio/aiff", from: true, to: true, internal: "aiff", category: "audio", lossless: false },
  { name: "Apple Lossless Audio", format: "alac", extension: "alac", mime: "audio/mp4", from: true, to: false, internal: "m4a", category: "audio", lossless: false },
  // Players expect Apple Lossless in an .m4a file
  { name: "Apple Lossless Audio", format: "alac", extension: "m4a", mime: "audio/mp4", from: false, to: true, internal: "ipod", category: "audio", lossless: false }
];

/** Command-line options that depend on the formats above. */
export function extraFFmpegArgs (input: FileFormat, output: FileFormat): string[] {
  const args: string[] = [];
  if (output.format === "alac") args.push("-c:a", "alac");
  // Stored as little-endian samples, which only AIFF-C can hold
  if (output.format === "aifc") args.push("-c:a", "pcm_s16le");
  // DSD decodes to 352.8 kHz or more, which few players accept
  if (["dff", "dsf"].includes(input.format) && ["wav", "w64", "aiff", "flac", "wv", "caf", "ipod", "tta", "au"].includes(output.internal)) {
    args.push("-ar", "88200");
  }
  return args;
}
