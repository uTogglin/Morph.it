import {
  initializeImageMagick,
  Magick,
  MagickFormat,
  MagickImageCollection,
  type IMagickImageCollection,
  MagickReadSettings,
  MagickGeometry,
  MagickColors,
  AlphaAction,
  DitherMethod,
  QuantizeSettings
} from "@imagemagick/magick-wasm";

import mime from "mime";
import normalizeMimeType from "../normalizeMimeType.ts";

import type { FileData, FileFormat, FormatHandler } from "../FormatHandler.ts";
import { getBaseName } from "../utils/file-utils.ts";
import { cdnFetch } from "../cdn.ts";
import { extraMagickFormats, isSinglePicture, joinColorPlanes, prepareExtraImage } from "./magickFormats.ts";
import CommonFormats, { Category } from "src/CommonFormats.ts";
import { cameraRawFormats } from "../utils/camera-raw.ts";

// Formats that lose transparency, which would otherwise turn black
const OPAQUE_FORMATS = new Set([
  "JPEG", "JPG", "JPE", "JPS", "PJPEG", "J2K", "BMP2", "BMP3", "GIF87",
  "PBM", "PFM", "PGM", "PNM", "PPM", "PCT", "PDB", "FITS", "G3", "GROUP4", "WBMP", "XBM",
  "PS", "PS2", "PS3", "EPS", "EPS2", "EPS3", "EPSF", "EPSI", "EPI", "PCL"
]);
const ANIMATED_FORMATS = new Set(["GIF", "WEBP"]);

/** Changes pictures on their way through {@link ImageMagickHandler.doConvert} */
export interface PictureTweak {
  /** Gets the frames of each file after reading it */
  read: (frames: IMagickImageCollection) => void;
  /** Gets everything that goes into the output file */
  write: (output: IMagickImageCollection) => void;
}

class ImageMagickHandler implements FormatHandler {

  public name: string = "ImageMagick";

  public supportedFormats: FileFormat[] = [];

  public ready: boolean = false;

  async init () {

    const wasmBuffer = await cdnFetch("magickWasm").then(r => r.arrayBuffer());
    const wasmBytes = new Uint8Array(wasmBuffer);

    await initializeImageMagick(wasmBytes);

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

  async doConvert (
    inputFiles: FileData[],
    inputFormat: FileFormat,
    outputFormat: FileFormat,
    _args?: string[],
    tweak?: PictureTweak
  ): Promise<FileData[]> {

    // Formats that hold several images get all files in one (PDF pages, GIF frames).
    // The others, and icons, get one output per file.
    const outputInfo = Magick.supportedFormats.find(f => f.format === outputFormat.internal);
    if (inputFiles.length > 1 && (outputFormat.internal === "ICO" || isSinglePicture(outputFormat.internal) || !outputInfo?.supportsMultipleFrames)) {
      const results: FileData[] = [];
      for (const file of inputFiles) {
        results.push(...await this.doConvert([file], inputFormat, outputFormat, _args, tweak));
      }
      return results;
    }

    const inputMagickFormat = inputFormat.internal as MagickFormat;
    const outputMagickFormat = outputFormat.internal as MagickFormat;

    const inputSettings = new MagickReadSettings();
    inputSettings.format = inputMagickFormat;

    // Privacy mode: strip EXIF/GPS/ICC/XMP profiles + comments. ImageMagick
    // copies these across by default, and applyMetadataStrip can't re-strip
    // formats outside its allowlist (jxl, heic, jp2, tga, psd, …).
    let stripMeta = false;
    try { stripMeta = localStorage.getItem("convert-privacy") === "true"; } catch {}


    const bytes: Uint8Array = await new Promise(resolve => {
      MagickImageCollection.use(outputCollection => {
        for (const inputFile of inputFiles) {
           if (inputFormat.format == "rgb") {
             // Guess how big the Image should be
             inputSettings.width = Math.sqrt(inputFile.bytes.length / 3);
             inputSettings.height = inputSettings.width;
           }
          MagickImageCollection.use(fileCollection => {
            fileCollection.read(inputFile.bytes, inputSettings);
            // Frames may only hold what changed, so complete them for pages
            if (
              fileCollection.length > 1
              && ANIMATED_FORMATS.has(inputFormat.internal)
              && !ANIMATED_FORMATS.has(outputFormat.internal)
            ) fileCollection.coalesce();
            joinColorPlanes(fileCollection, inputFormat.internal);
            tweak?.read(fileCollection);
            while (fileCollection.length > 0) {
              const image = fileCollection.shift();
              if (!image) break;
              if (outputCollection.length && isSinglePicture(outputFormat.internal)) {
                image.dispose();
                continue;
              }
              prepareExtraImage(image, inputFormat.internal, outputFormat.internal);
              // The pixels are as the sensor saw them, and most outputs lose the orientation tag
              if (cameraRawFormats.some(f => f.internal === inputFormat.internal)) image.autoOrient();
              if(outputFormat.format == "ico" && (image.width > 256 || image.height > 256)) {
                const geometry = new MagickGeometry(256, 256);
                image.resize(geometry);
              }
              if (stripMeta && !tweak) image.strip();
              if (image.hasAlpha && OPAQUE_FORMATS.has(outputFormat.internal)) {
                image.backgroundColor = MagickColors.White;
                image.alpha(AlphaAction.Remove);
              }
              outputCollection.push(image);
            }
          });
        }
        if (outputFormat.internal === "GIF" && outputCollection.length === 1) {
          // The default dithering leaves visible clumps in gradients
          const settings = new QuantizeSettings();
          settings.colors = 256;
          settings.ditherMethod = DitherMethod.FloydSteinberg;
          outputCollection[0].quantize(settings);
        }
        tweak?.write(outputCollection);
        outputCollection.write(outputMagickFormat, (bytes) => {
          resolve(new Uint8Array(bytes));
        });
      });
    });

    const baseName = getBaseName(inputFiles[0].name);
    const name = baseName + "." + outputFormat.extension;
    return [{ bytes, name }];

  }

}

export default ImageMagickHandler;
