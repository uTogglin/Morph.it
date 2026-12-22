/** Applies conversion settings to pictures, inside the ImageMagick handler. */
import {
  ColorSpace, DitherMethod, Gravity, MagickGeometry, QuantizeSettings,
  type IMagickImage, type IMagickImageCollection,
} from "@imagemagick/magick-wasm";
import type { PictureTweak } from "../handlers/magickConvert.ts";
import { changesSize, getTargetSize, type ConvertSettings } from "./model.ts";

function resize(image: IMagickImage, s: ConvertSettings) {
  const { width, height, crop } = getTargetSize(image.width, image.height, s);
  const geometry = new MagickGeometry(width, height);
  geometry.ignoreAspectRatio = true;
  image.resize(geometry);
  if (crop) image.crop(crop.width, crop.height, Gravity.Center);
  image.resetPage();
}

function removeMetadata(image: IMagickImage) {
  // Without its color profile a picture would change colors, and it says nothing about the user
  let profile = image.getColorProfile();
  if (image.colorSpace === ColorSpace.CMYK) {
    image.colorSpace = ColorSpace.sRGB;
    profile = null;
  }
  image.strip();
  if (profile) image.setProfile(profile);
}

interface TweakOptions { isGif: boolean, isAnimated: boolean, removeMetadata: boolean, quality?: number }
/** The arguments of {@link makePictureTweak}, which can be sent to a worker */
export interface PicturePlan { settings: ConvertSettings, options: TweakOptions }

export function makePictureTweak(s: ConvertSettings, options: TweakOptions): PictureTweak {
  let resizedFrames = false;
  return {
    plan: { settings: s, options },
    read (frames: IMagickImageCollection) {
      if (changesSize(s) && frames.length > 1 && options.isAnimated) {
        // Frames may only hold what changed, at an offset. Complete them before scaling.
        frames.coalesce();
        resizedFrames = true;
      }
      for (const image of frames) {
        image.autoOrient();
        if (options.removeMetadata) removeMetadata(image);
        if (changesSize(s)) resize(image, s);
      }
    },
    write (output: IMagickImageCollection) {
      if (s.colors) {
        const settings = new QuantizeSettings();
        settings.colors = s.colors;
        settings.ditherMethod = DitherMethod.FloydSteinberg;
        if (output.length > 1) output.quantize(settings);
        else output[0].quantize(settings);
      }
      if (options.quality) for (const image of output) image.quality = options.quality;
      if (resizedFrames && options.isGif) output.optimize();
    },
  };
}
