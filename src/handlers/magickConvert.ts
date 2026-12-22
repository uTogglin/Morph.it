/** Converts pictures with an ImageMagick that has been started, on the page or in a worker. */
import {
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

import type { FileData } from "../FormatHandler.ts";
import { getBaseName } from "../utils/file-utils.ts";
import type { PicturePlan } from "../convert-settings/picture.ts";
import { isSinglePicture, joinColorPlanes, prepareExtraImage } from "./magickFormats.ts";
import { limitEffort } from "./magickEffort.ts";

// Formats that lose transparency, which would otherwise turn black
const OPAQUE_FORMATS = new Set([
  "JPEG", "JPG", "JPE", "JPS", "PJPEG", "J2K", "BMP2", "BMP3", "GIF87",
  "PBM", "PFM", "PGM", "PNM", "PPM", "PCT", "PDB", "FITS", "G3", "GROUP4", "WBMP", "XBM",
  "PS", "PS2", "PS3", "EPS", "EPS2", "EPS3", "EPSF", "EPSI", "EPI", "PCL"
]);
const ANIMATED_FORMATS = new Set(["GIF", "WEBP"]);

/** Changes pictures on their way through {@link convertPictures} */
export interface PictureTweak {
  /** Gets the frames of each file after reading it */
  read: (frames: IMagickImageCollection) => void;
  /** Gets everything that goes into the output file */
  write: (output: IMagickImageCollection) => void;
  /** What a worker needs to make the same tweak. Without it, the picture is converted on the page. */
  plan?: PicturePlan;
}

/** All that a conversion into one file depends on, as data that can be sent to a worker */
export interface PictureJob {
  files: FileData[];
  /** ImageMagick's name of the input format */
  input: string;
  output: { internal: string, format: string, extension: string };
  isRgb: boolean;
  isCameraRaw: boolean;
  /** Whether to remove metadata, for privacy mode */
  stripMeta: boolean;
  plan?: PicturePlan;
}

export function convertPictures (job: PictureJob, tweak?: PictureTweak): FileData {
  const { files, input, output } = job;

  const inputSettings = new MagickReadSettings();
  inputSettings.format = input as MagickFormat;

  let bytes: Uint8Array | undefined;
  MagickImageCollection.use(outputCollection => {
    for (const inputFile of files) {
      if (job.isRgb) {
        // Guess how big the Image should be
        inputSettings.width = Math.sqrt(inputFile.bytes.length / 3);
        inputSettings.height = inputSettings.width;
      }
      MagickImageCollection.use(fileCollection => {
        fileCollection.read(inputFile.bytes, inputSettings);
        // Frames may only hold what changed, so complete them for pages
        if (
          fileCollection.length > 1
          && ANIMATED_FORMATS.has(input)
          && !ANIMATED_FORMATS.has(output.internal)
        ) fileCollection.coalesce();
        joinColorPlanes(fileCollection, input);
        tweak?.read(fileCollection);
        while (fileCollection.length > 0) {
          const image = fileCollection.shift();
          if (!image) break;
          if (outputCollection.length && isSinglePicture(output.internal)) {
            image.dispose();
            continue;
          }
          prepareExtraImage(image, input, output.internal);
          // The pixels are as the sensor saw them, and most outputs lose the orientation tag
          if (job.isCameraRaw) image.autoOrient();
          if (output.format == "ico" && (image.width > 256 || image.height > 256)) {
            const geometry = new MagickGeometry(256, 256);
            image.resize(geometry);
          }
          if (job.stripMeta && !tweak) image.strip();
          if (image.hasAlpha && OPAQUE_FORMATS.has(output.internal)) {
            image.backgroundColor = MagickColors.White;
            image.alpha(AlphaAction.Remove);
          }
          outputCollection.push(image);
        }
      });
    }
    if (output.internal === "GIF" && outputCollection.length === 1) {
      // The default dithering leaves visible clumps in gradients
      const settings = new QuantizeSettings();
      settings.colors = 256;
      settings.ditherMethod = DitherMethod.FloydSteinberg;
      outputCollection[0].quantize(settings);
    }
    tweak?.write(outputCollection);
    limitEffort(outputCollection, output.internal);
    outputCollection.write(output.internal as MagickFormat, data => {
      bytes = new Uint8Array(data);
    });
  });
  if (!bytes) throw new Error("ImageMagick wrote no file.");

  return { bytes, name: getBaseName(files[0].name) + "." + output.extension };
}
