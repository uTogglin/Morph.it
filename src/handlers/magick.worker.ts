/** Runs ImageMagick away from the page, one job at a time. The page ends it to stop a job. */
import { initializeImageMagick } from "@imagemagick/magick-wasm";
import { makePictureTweak } from "../convert-settings/picture.ts";
import type { FileData } from "../FormatHandler.ts";
import { convertPictures, type PictureJob } from "./magickConvert.ts";

/** The first message is the compiled engine, all others are jobs */
export type MagickRequest = { engine: WebAssembly.Module } | { job: PictureJob };
export type MagickReply =
  | { ready: true }
  | { result: FileData }
  /** `broken` means that the engine itself gave up and can't be used again */
  | { error: string, broken: boolean };

const reply = (message: MagickReply, transfer: Transferable[] = []) => self.postMessage(message, { transfer });

self.onmessage = async ({ data }: MessageEvent<MagickRequest>) => {
  try {
    if ("engine" in data) {
      await initializeImageMagick(data.engine);
      return reply({ ready: true });
    }
    const { job } = data;
    const result = convertPictures(job, job.plan && makePictureTweak(job.plan.settings, job.plan.options));
    reply({ result }, [result.bytes.buffer as ArrayBuffer]);
  } catch (e) {
    // The engine reports a bad picture with an error of its own. Anything else came from the machine.
    const broken = e instanceof WebAssembly.RuntimeError || e instanceof RangeError || typeof e === "number";
    reply({ error: e instanceof Error ? e.message : String(e), broken });
  }
};
