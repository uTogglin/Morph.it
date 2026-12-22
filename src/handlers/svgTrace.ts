import type { FileData, FileFormat, FormatHandler } from "../FormatHandler.ts";
import { getBaseName } from "../utils/file-utils.ts";
import CommonFormats from 'src/CommonFormats.ts';
import { getSvgTraceJob } from "../svg-trace-options.ts";
import { MAX_PIXELS } from "../svg-trace-core.ts";
import type { TraceRequest } from "../svg-trace.worker.ts";

class svgTraceHandler implements FormatHandler {

  public name: string = "svgTrace";
  public supportedFormats?: FileFormat[];
  public ready: boolean = false;
  #stop?: () => void;

  async init() {
    // Other pictures get here through PNG. Listing them all would only add worse routes.
    this.supportedFormats = [
      CommonFormats.PNG.builder("png").allowFrom(),
      CommonFormats.JPEG.builder("jpeg").allowFrom(),
      // note there is both animated svgs, and animted webPs, although this converter does not support either
      CommonFormats.WEBP.builder("webp").allowFrom(),
      CommonFormats.SVG.builder("svg").allowTo()
    ];
    this.ready = true;
  }

  cancel() {
    this.#stop?.();
  }

  async doConvert(
    inputFiles: FileData[],
    inputFormat: FileFormat,
    outputFormat: FileFormat
  ): Promise<FileData[]> {
    if (outputFormat.internal !== "svg") throw "Invalid output format.";

    const outputFiles: FileData[] = [];
    const { options, simple } = getSvgTraceJob();
    let cancelled = false;
    let worker: Worker | undefined;
    try {
      for (const inputFile of inputFiles) {
        this.#stop = () => { cancelled = true; };
        const source = new Blob([inputFile.bytes as BlobPart], { type: inputFormat.mime });
        const request: TraceRequest = { ...(typeof OffscreenCanvas === "undefined" ? await this.#openHere(source) : { source }), options, simple };
        if (cancelled) throw new Error("Cancelled");
        const current = worker ??= new Worker(new URL("../svg-trace.worker.ts", import.meta.url), { type: "module" });
        const bytes = await new Promise<Uint8Array>((resolve, reject) => {
          this.#stop = () => reject(new Error("Cancelled"));
          current.onmessage = ({ data }) => data.error ? reject(new Error(data.error)) : resolve(data.bytes);
          current.onerror = event => reject(new Error(event.message || "The tracer could not be started."));
          current.postMessage(request);
        });
        outputFiles.push({ bytes, name: getBaseName(inputFile.name) + ".svg" });
      }
    } finally {
      worker?.terminate();
      this.#stop = undefined;
    }
    return outputFiles;
  }

  /** Reads the pixels on the page, for browsers whose workers can't draw */
  async #openHere(file: Blob): Promise<Pick<TraceRequest, "source" | "size">> {
    const url = URL.createObjectURL(file);
    try {
      const picture = new Image();
      picture.src = url;
      await picture.decode();
      const size = { width: picture.naturalWidth, height: picture.naturalHeight };
      const scale = Math.min(1, Math.sqrt(MAX_PIXELS.bw / (size.width * size.height)));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.floor(size.width * scale));
      canvas.height = Math.max(1, Math.floor(size.height * scale));
      const context = canvas.getContext("2d");
      if (!context) throw new Error("The picture could not be opened.");
      context.drawImage(picture, 0, 0, canvas.width, canvas.height);
      const { data, width, height } = context.getImageData(0, 0, canvas.width, canvas.height);
      return { source: { data, width, height }, size };
    } finally {
      URL.revokeObjectURL(url);
    }
  }

}

export default svgTraceHandler;
