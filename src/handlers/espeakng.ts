import CommonFormats from "src/CommonFormats.ts";
import type { FileData, FileFormat, FormatHandler } from "../FormatHandler.ts";
import { getBaseName } from "../utils/file-utils.ts";
import { SimpleTTS } from "./espeakng.js/js/espeakng-simple.js";
import { WaveFile } from "wavefile";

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
      const audio = await new Promise<AudioBuffer>(resolve => {
        tts.speak(new TextDecoder().decode(file.bytes), (audio: Float32Array, sampleRate: number) => {
          resolve(SimpleTTS.createAudioBuffer(audio, tts.sampleRate) as AudioBuffer);
        })
      });
      const samples = audio.getChannelData(0);
      const wav = new WaveFile();
      // Increasing pitch doesn't seem to do anything, so instead we
      // decrease playback rate and increase playback sample rate
      wav.fromScratch(1, tts.sampleRate * 1.4, "32f", samples);
      return {
        name: getBaseName(file.name)+".wav",
        bytes: wav.toBuffer()
      }
    }))
  }
}

export default espeakngHandler;
