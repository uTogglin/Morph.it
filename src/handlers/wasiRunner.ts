import type { FileData, FileFormat, FormatHandler } from "../FormatHandler.ts";
import CommonFormats from "src/CommonFormats.ts";
import { changeExt } from "../utils/file-utils.ts";

/** Runs a WASI program and saves what it prints */
class wasiRunnerHandler implements FormatHandler {
  public name = "wasiRunner";
  public supportedFormats: FileFormat[] = [
    CommonFormats.WASM.builder("wasm").markLossless().allowFrom(),
    CommonFormats.TEXT.builder("txt").allowTo()
  ];
  public ready = false;
  #stop?: () => void;

  async init() {
    this.ready = true;
  }

  cancel() {
    this.#stop?.();
  }

  #run(file: FileData): Promise<Uint8Array> {
    const worker = new Worker(new URL("./wasiRunner.worker.ts", import.meta.url), { type: "module" });
    return new Promise<Uint8Array>((resolve, reject) => {
      this.#stop = () => reject(new Error("Cancelled"));
      worker.onmessage = ({ data }) => data.error ? reject(new Error(data.error)) : resolve(data.output);
      worker.onerror = event => reject(new Error(event.message || "The program could not be started."));
      worker.postMessage({ name: file.name, bytes: new Uint8Array(file.bytes) });
    }).finally(() => {
      worker.terminate();
      this.#stop = undefined;
    });
  }

  async doConvert(
    inputFiles: FileData[],
    _inputFormat: FileFormat,
    outputFormat: FileFormat
  ): Promise<FileData[]> {
    const outputFiles: FileData[] = [];
    for (const file of inputFiles) {
      const bytes = await this.#run(file);
      if (!bytes.length) throw new Error("The program did not print anything.");
      outputFiles.push({ name: changeExt(file.name, outputFormat.extension), bytes });
    }
    return outputFiles;
  }
}

export default wasiRunnerHandler;
