import CommonFormats from "src/CommonFormats.ts";
import type { FileData, FileFormat, FormatHandler } from "../FormatHandler.ts";
import { getBaseName } from "../utils/file-utils.ts";
import { SimpleTTS } from "./espeakng.js/js/espeakng-simple.js";
import { buildWav } from "../utils/build-wav.ts";

export class espeakngHandler implements FormatHandler {
  public name: string = "espeakng";
  public ready: boolean = true;
  #tts: Promise<SimpleTTS> | undefined = undefined;

  public supportedFormats: FileFormat[] = [
    CommonFormats.TEXT.supported("text", true, false),
    CommonFormats.WAV.supported("wav", false, true)
  ];

  async init() {
    this.ready = true;
  }

  // here so we lazy load the TTS instead of waiting for it in `init`
  getTTS(): Promise<SimpleTTS> {
    if(this.#tts == undefined) {
      this.#tts = new Promise<SimpleTTS>((resolve, reject) => {
        const tts = new SimpleTTS({
          defaultVoice: "en",
          defaultRate: 220,
          defaultPitch: 200,
          enhanceAudio: true
        });
        tts.onReady((error?: unknown) => {
          if (error) reject(new Error("eSpeak NG failed to start", { cause: error }));
          else resolve(tts);
        })
      });
      // Allow another attempt after a failure
      this.#tts.catch(() => { this.#tts = undefined; });
    }
    return this.#tts;
  }

  async doConvert (
    inputFiles: FileData[],
    inputFormat: FileFormat,
    outputFormat: FileFormat
  ): Promise<FileData[]> {
    const tts = await this.getTTS();
    return Promise.all(inputFiles.map(async(file) => {
      const samples = await new Promise<Float32Array>((resolve, reject) => {
        tts.speak(new TextDecoder().decode(file.bytes), (audio: Float32Array | null) => {
          if (audio) resolve(audio);
          else reject(new Error("eSpeak NG gave no audio"));
        })
      });
      // Increasing pitch doesn't seem to do anything, so instead we
      // decrease playback rate and increase playback sample rate
      return {
        name: getBaseName(file.name)+".wav",
        bytes: buildWav(
          new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength),
          Math.round(tts.sampleRate * 1.4), 1, 32, true
        )
      }
    }))
  }
}

export default espeakngHandler;
