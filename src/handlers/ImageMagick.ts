import { initializeImageMagick, Magick } from "@imagemagick/magick-wasm";

import mime from "mime";
import normalizeMimeType from "../normalizeMimeType.ts";

import type { FileData, FileFormat, FormatHandler } from "../FormatHandler.ts";
import { cdnFetch } from "../cdn.ts";
import { extraMagickFormats, isSinglePicture } from "./magickFormats.ts";
import { convertPictures, type PictureJob, type PictureTweak } from "./magickConvert.ts";
import { cancelJobs, convertInWorker, WorkerUnavailable } from "./magickPool.ts";
import CommonFormats, { Category } from "src/CommonFormats.ts";
import { cameraRawFormats } from "../utils/camera-raw.ts";

class ImageMagickHandler implements FormatHandler {

  public name: string = "ImageMagick";

  public supportedFormats: FileFormat[] = [];

  public ready: boolean = false;

  // Each worker has an engine of its own, and the pool decides how many run
  public parallel: boolean = true;

  /** The compiled engine, which the workers start from */
  #engine?: WebAssembly.Module;

  async init () {

    const wasmBuffer = await cdnFetch("magickWasm").then(r => r.arrayBuffer());
    const wasmBytes = new Uint8Array(wasmBuffer);

    try {
      this.#engine = await WebAssembly.compile(wasmBytes);
      await initializeImageMagick(this.#engine);
    } catch {
      // Chromium only starts engines of this size on the page from their bytes
      await initializeImageMagick(wasmBytes);
    }

    Magick.supportedFormats.forEach(format => {
      const formatName = format.format.toLowerCase();
      if (formatName === "apng") return;
      if (formatName === "svg") return;
      if (formatName === "ttf") return;
      if (formatName === "otf") return;
      // This is AVIF sequences under a misleading name
      if (formatName === "avi") return;
      let mimeType = format.mimeType || mime.getType(formatName);
      if (
        !mimeType
        || mimeType.startsWith("text/")
        || mimeType.startsWith("video/")
        || mimeType === "application/json"
      ) return;
      mimeType = normalizeMimeType(mimeType);
      // ImageMagick _really_ likes mislabeling formats
      let description = format.description;
      if (mimeType === "image/jpeg") description = CommonFormats.JPEG.name;
      if (mimeType === "image/gif") description = CommonFormats.GIF.name;
      if (mimeType === "image/webp") description = CommonFormats.WEBP.name;
      if (formatName === "ico") description = "Microsoft Windows ICO";
      if (formatName === "mpo") description = "Multi-Picture Object";
      if (formatName === "vst") description = "Microsoft Visio Template";
      let category = mimeType.split("/")[0];
      if (mimeType === "application/pdf") category = Category.DOCUMENT;
      else if (category === "application") category = Category.IMAGE;

      this.supportedFormats.push({
        name: description,
        format: formatName === "jpg" ? "jpeg" : formatName,
        extension: formatName,
        mime: mimeType,
        from: mimeType === "application/pdf" ? false : format.supportsReading,
        to: format.supportsWriting,
        internal: format.format,
        category,
        lossless: ["png", "bmp", "tiff"].includes(formatName)
      });
    });

    // ====== Camera RAW formats (input-only) ======
    // ImageMagick WASM may not report these in supportedFormats or they may
    // lack a MIME type, so we add them explicitly as input-only entries.
    // One listed under a type that isn't its own (DCR as Director) is replaced.
    for (const raw of cameraRawFormats) {
      const index = this.supportedFormats.findIndex(f => f.internal === raw.internal);
      if (index === -1) this.supportedFormats.push(raw);
      else this.supportedFormats[index] = raw;
    }

    // ====== Manual fine-tuning ======

    const prioritize = ["png", "jpeg", "gif", "pdf", "webp"];
    prioritize.reverse();

    this.supportedFormats.sort((a, b) => {
      const priorityIndexA = prioritize.indexOf(a.format);
      const priorityIndexB = prioritize.indexOf(b.format);
      return priorityIndexB - priorityIndexA;
    });

    // Last, so the formats above keep their priority
    this.supportedFormats.push(...extraMagickFormats());

    this.ready = true;
  }

  cancel (files?: FileData[]) {
    cancelJobs(files);
  }

  async doConvert (
    inputFiles: FileData[],
    inputFormat: FileFormat,
    outputFormat: FileFormat,
    _args?: string[],
    tweak?: PictureTweak
  ): Promise<FileData[]> {

    // Privacy mode: strip EXIF/GPS/ICC/XMP profiles + comments. ImageMagick
    // copies these across by default, and applyMetadataStrip can't re-strip
    // formats outside its allowlist (jxl, heic, jp2, tga, psd, …).
    let stripMeta = false;
    try { stripMeta = localStorage.getItem("convert-privacy") === "true"; } catch {}

    const makeJob = (files: FileData[]): PictureJob => ({
      files,
      input: inputFormat.internal,
      output: { internal: outputFormat.internal, format: outputFormat.format, extension: outputFormat.extension },
      isRgb: inputFormat.format === "rgb",
      isCameraRaw: cameraRawFormats.some(f => f.internal === inputFormat.internal),
      stripMeta,
    });

    // Formats that hold several images get all files in one (PDF pages, GIF frames).
    // The others, and icons, get one output per file.
    const outputInfo = Magick.supportedFormats.find(f => f.format === outputFormat.internal);
    if (inputFiles.length > 1 && (outputFormat.internal === "ICO" || isSinglePicture(outputFormat.internal) || !outputInfo?.supportsMultipleFrames)) {
      try {
        return await Promise.all(inputFiles.map(file => this.#run(makeJob([file]), tweak)));
      } catch (e) {
        cancelJobs(inputFiles);
        throw e;
      }
    }
    return [await this.#run(makeJob(inputFiles), tweak)];

  }

  /** Converts in a worker, or on the page if there can't be one */
  async #run (job: PictureJob, tweak?: PictureTweak): Promise<FileData> {
    if (this.#engine && (!tweak || tweak.plan)) {
      try {
        return await convertInWorker(this.#engine, { ...job, plan: tweak?.plan });
      } catch (e) {
        if (!(e instanceof WorkerUnavailable)) throw e;
        console.warn("ImageMagick runs on the page:", e.message);
      }
    }
    return convertPictures(job, tweak);
  }

}

export default ImageMagickHandler;
