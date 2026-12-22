/**
 * Runs the step of a conversion that writes the chosen format, with the user's settings.
 *
 * FFmpeg and ImageMagick apply them while they write that format. When another tool does the last
 * step, FFmpeg or ImageMagick finishes its result (from PNG if possible, to not lose quality twice).
 */
import type { ConvertPathNode, FileData, FileFormat, FormatHandler } from "../FormatHandler.ts";
import { FinalError } from "../utils/final-error.ts";
import { getBaseName } from "../utils/file-utils.ts";
import type ImageMagickHandler from "../handlers/ImageMagick.ts";
import {
  BROWSER_ONLY, VIDEO_CODECS, changesAudio, changesVideo, getSpec, isAnimationFromVideo, mediaKey, type ConvertSettings,
} from "./model.ts";
import { getFFmpegArgs } from "./ffmpeg-args.ts";

/** Runs a task of a handler, e.g. after other tasks of the same one */
type Runner = (handler: FormatHandler, task: () => Promise<FileData[]>) => Promise<FileData[]>;

const isSame = (a: FileFormat, b: FileFormat) => a.mime === b.mime && a.format === b.format;

async function getEngine(handlers: FormatHandler[], name: string): Promise<FormatHandler> {
  const handler = handlers.find(h => h.name === name);
  if (!handler) throw new Error(`${name} is missing.`);
  if (!handler.ready) await handler.init();
  return handler;
}
const findFormat = (handler: FormatHandler, format: FileFormat, direction: "from" | "to") =>
  handler.supportedFormats?.find(f => f[direction] && isSame(f, format));

/** Whether the picture settings apply to a format */
export const canWriteImage = (format: FileFormat) =>
  !!window.supportedFormatCache.get("ImageMagick")?.some(f => f.to && isSame(f, format));

/** The tool that rewrites a file in its own format, e.g. to only make a picture smaller */
export function getSameFormatTool(handlers: FormatHandler[], to: FileFormat): ConvertPathNode | null {
  const handler = handlers.find(h => h.name === (mediaKey(to) ? "FFmpeg" : "ImageMagick"));
  // The chosen format may be another tool's entry, with a name that only that tool knows
  const format = handler && window.supportedFormatCache.get(handler.name)?.find(f => f.to && isSame(f, to));
  return format ? { handler, format } : null;
}

const isPrivate = () => {
  try { return localStorage.getItem("convert-privacy") === "true"; } catch { return false; }
};

/** What a canvas uses when no quality is given, so that other settings don't change it */
const CANVAS_QUALITY: Record<string, number> = { "image/jpeg": 92, "image/webp": 80 };

const SIGNATURES: [string, RegExp][] = [
  ["PNG", /^\x89PNG/], ["JPEG", /^\xff\xd8\xff/], ["GIF", /^GIF8/], ["WEBP", /^RIFF....WEBP/s], ["BMP", /^BM/],
];
/** The real type of a file. Groups of files can hold others than the chosen one, which browsers don't mind. */
function getRealInput(magick: FormatHandler, file: FileData, listed: FileFormat): FileFormat {
  if (!SIGNATURES.some(([name]) => name === listed.internal)) return listed;
  const start = String.fromCharCode(...file.bytes.subarray(0, 12));
  const name = SIGNATURES.find(([, signature]) => signature.test(start))?.[0];
  return magick.supportedFormats?.find(f => f.from && f.internal === name) ?? listed;
}

async function writePictures(
  handlers: FormatHandler[], files: FileData[], from: FileFormat, to: FileFormat,
  s: ConvertSettings, usualHandler: string, run: Runner
): Promise<FileData[]> {
  const magick = await getEngine(handlers, "ImageMagick") as ImageMagickHandler;
  const input = findFormat(magick, from, "from"), output = findFormat(magick, to, "to");
  if (!input || !output) throw new Error(`ImageMagick can't turn ${from.format} into ${to.format}.`);
  const real = files.map(file => getRealInput(magick, file, input));
  if (real.some(format => format !== real[0])) {
    const results: FileData[] = [];
    for (const [i, file] of files.entries()) results.push(...await writePictures(handlers, [file], real[i], to, s, usualHandler, run));
    return results;
  }
  const spec = getSpec(from, to, () => true);
  // Not at the top of the file, because it brings the ImageMagick library along
  const { makePictureTweak } = await import("./picture.ts");
  const tweak = () => makePictureTweak(spec?.colors ? s : { ...s, colors: undefined }, {
    isGif: output.internal === "GIF",
    isAnimated: real[0].internal === "GIF" || real[0].internal === "WEBP",
    // On Auto, do what the usual tool does: only ImageMagick keeps metadata
    removeMetadata: isPrivate() || s.metadata === "remove" || (!s.metadata && usualHandler !== "ImageMagick"),
    quality: spec?.quality ? s.quality ?? (usualHandler === "canvasToBlob" ? CANVAS_QUALITY[to.mime] : undefined) : undefined,
  });
  return run(magick, () => magick.doConvert(files, real[0], output, undefined, tweak()));
}

async function writeWithFFmpeg(
  handlers: FormatHandler[], files: FileData[], from: FileFormat, to: FileFormat, s: ConvertSettings, run: Runner
): Promise<FileData[]> {
  if (s.videoCodec && BROWSER_ONLY.has(s.videoCodec)) {
    throw new FinalError(
      `Your browser can't make ${VIDEO_CODECS[s.videoCodec]} video from this file. Choose another video codec, or set it to Auto.`,
      ["video"]
    );
  }
  const ffmpeg = await getEngine(handlers, "FFmpeg");
  // Re-encoding the video would be slow and lose quality for nothing
  let copyVideo = false;
  if (changesAudio(s) && !changesVideo(s) && from.mime.startsWith("video/") && to.mime.startsWith("video/")) {
    const { canCopyVideo } = await import("../webcodecs-convert.ts");
    copyVideo = (await Promise.all(files.map(f => canCopyVideo(f, to)))).every(Boolean);
  }
  try {
    return await run(ffmpeg, () => ffmpeg.doConvert(files, from, to, getFFmpegArgs(from, to, s, copyVideo)));
  } catch (e) {
    if (typeof e !== "string" || !/while opening encoder|encoder setup failed|incorrect codec parameters|not currently supported in container/i.test(e)) throw e;
    console.error("FFmpeg", e);
    throw new FinalError(
      `These settings don't work for this file as ${to.format.toUpperCase()}. Set some of them back to Auto and try again.`,
      ["video", "audio"]
    );
  }
}

/** Does what `handler.doConvert(files, from, to)` does, with settings applied */
export async function convertWithSettings(
  handlers: FormatHandler[], handler: FormatHandler, files: FileData[], from: FileFormat, to: FileFormat,
  s: ConvertSettings, run: Runner
): Promise<FileData[]> {
  const spec = getSpec(from, to, canWriteImage);
  if (s.afterCutout || !spec) return run(handler, () => handler.doConvert(files, from, to));

  if (spec.kind !== "image" || (isAnimationFromVideo(from, to) && handler.name === "FFmpeg")) {
    if (handler.name === "FFmpeg") return writeWithFFmpeg(handlers, files, from, to, s, run);
    const made = await run(handler, () => handler.doConvert(files, from, to));
    const ffmpeg = await getEngine(handlers, "FFmpeg");
    const own = findFormat(ffmpeg, to, "from"), output = findFormat(ffmpeg, to, "to");
    if (!own || !output) throw new Error(`FFmpeg can't apply settings to ${to.format}.`);
    const results: FileData[] = [];
    for (const file of made) results.push(...await writeWithFFmpeg(handlers, [file], own, output, s, run));
    return results;
  }

  const magick = await getEngine(handlers, "ImageMagick");
  const readsPixels = handler.name === "ImageMagick" || handler.name === "canvasToBlob"
    || (handler.name === "FFmpeg" && from.mime.startsWith("image/"));
  if (readsPixels && from.mime !== "image/svg+xml" && findFormat(magick, from, "from")) {
    return writePictures(handlers, files, from, to, s, handler.name, run);
  }
  const between = window.supportedFormatCache.get(handler.name)
    ?.find(f => f.to && f.mime === "image/png" && f.format === "png") ?? to;
  const made = await run(handler, () => handler.doConvert(files, from, between));
  const results: FileData[] = [];
  // One by one, because some formats would take all of them as pages or frames of one file
  for (const file of made) results.push(...await writePictures(handlers, [file], between, to, s, handler.name, run));
  return results;
}

/** Applies picture settings after the background was removed, which may have changed the format to PNG */
export async function applyAfterCutout(handlers: FormatHandler[], files: FileData[], s: ConvertSettings): Promise<FileData[]> {
  const results: FileData[] = [];
  for (const file of files) {
    const extension = file.name.split(".").pop()?.toLowerCase() ?? "";
    const format = window.supportedFormatCache.get("ImageMagick")
      ?.find(f => f.from && f.to && f.mime.startsWith("image/") && (f.extension === extension || f.format === extension));
    if (!format) { results.push(file); continue; }
    const [made] = await writePictures(handlers, [file], format, format, s, "ImageMagick", (_, task) => task());
    results.push({ name: `${getBaseName(file.name)}.${extension}`, bytes: made.bytes });
  }
  return results;
}
