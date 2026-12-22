import CommonFormats from "src/CommonFormats.ts";
import type { FileData, FileFormat, FormatHandler } from "../FormatHandler.ts";
import { getBaseName } from "../utils/file-utils.ts";
import { hasOnlyPlayers } from "../utils/only-players.ts";
import { imageToText, rgbaToGrayscale } from "./image-to-txt/src/convert.ts";

class canvasToBlobHandler implements FormatHandler {

  public name: string = "canvasToBlob";

  public supportedFormats: FileFormat[] = [
    CommonFormats.PNG.supported("png", true, true, true),
    CommonFormats.JPEG.supported("jpeg", true, true),
    CommonFormats.WEBP.supported("webp", true, true),
    CommonFormats.AVIF.supported("avif", true, true),
    CommonFormats.GIF.supported("gif", true, false),
    CommonFormats.SVG.supported("svg", true, false),
    CommonFormats.TEXT.supported("text", true, true),
    // Every browser reads these itself, which saves loading ImageMagick.
    // Last, because the order sets how much each output is preferred
    CommonFormats.ICO.supported("ico", true, false),
    CommonFormats.BMP.supported("bmp", true, false)
  ];

  #canvas?: HTMLCanvasElement;
  #ctx?: CanvasRenderingContext2D;

  public ready: boolean = false;

  async init () {
    this.#canvas = document.createElement("canvas");
    this.#ctx = this.#canvas.getContext("2d") || undefined;
    this.ready = true;
  }

  async doConvert (
    inputFiles: FileData[],
    inputFormat: FileFormat,
    outputFormat: FileFormat
  ): Promise<FileData[]> {

    if (!this.#canvas || !this.#ctx) {
      throw new Error("Handler not initialized.");
    }

    // A canvas only sees the first frame, so leave possible animations to others
    if (inputFormat.internal === "gif" && outputFormat.internal === "webp") {
      throw new Error("This would lose the animation.");
    }

    // Browsers that can't write a format make a PNG instead, e.g. Chrome for AVIF
    if (outputFormat.mime.startsWith("image/")) {
      const sample = document.createElement("canvas");
      sample.width = sample.height = 1;
      const type = await new Promise<string | undefined>(resolve => sample.toBlob(blob => resolve(blob?.type), outputFormat.mime));
      if (type !== outputFormat.mime) throw new Error(`This browser can't write ${outputFormat.format}.`);
    }

    const outputFiles: FileData[] = [];
    for (const inputFile of inputFiles) {

      if (inputFormat.mime === "text/plain") {

        const font = "48px sans-serif";
        const fontSize = parseInt(font);
        const footerPadding = fontSize * 0.5;
        const string = new TextDecoder().decode(inputFile.bytes);
        const lines = string.split("\n");

        this.#ctx.font = font;

        let maxLineWidth = 0;
        for (const line of lines) {
          const width = this.#ctx.measureText(line).width;
          if (width > maxLineWidth) maxLineWidth = width;
        }

        this.#canvas.width = maxLineWidth;
        this.#canvas.height = Math.floor(fontSize * lines.length + footerPadding);

        if (outputFormat.category === "image" || outputFormat.category?.includes("image")) {
          this.#ctx.fillStyle = "white";
          this.#ctx.fillRect(0, 0, this.#canvas.width, this.#canvas.height);
        }
        this.#ctx.fillStyle = "black";
        this.#ctx.strokeStyle = "white";
        this.#ctx.font = font;

        for (let i = 0; i < lines.length; i ++) {
          const line = lines[i];
          this.#ctx.fillText(line, 0, fontSize * (i + 1));
          this.#ctx.strokeText(line, 0, fontSize * (i + 1));
        }

      } else {

        const blob = new Blob([inputFile.bytes as BlobPart], { type: inputFormat.mime });
        // For SVG, convert to data URL to avoid "Tainted canvases may not be exported" error
        let base64 = '';
        if (inputFormat.mime === "image/svg+xml") {
          if (hasOnlyPlayers(new TextDecoder().decode(inputFile.bytes))) {
            throw new Error("Audio and video don't show in a picture.");
          }
          let binary = '';
          const svgBytes = inputFile.bytes;
          const chunkSize = 8192;
          for (let i = 0; i < svgBytes.length; i += chunkSize) {
            binary += String.fromCharCode(...svgBytes.subarray(i, i + chunkSize));
          }
          base64 = btoa(binary);
        }
        const url =
          inputFormat.mime === "image/svg+xml"
            ? `data:${inputFormat.mime};base64,${base64}`
            : URL.createObjectURL(blob);

        const image = new Image();
        await new Promise((resolve, reject) => {
          image.addEventListener("load", resolve);
          image.addEventListener("error", reject);
          image.src = url;
        }).finally(() => URL.revokeObjectURL(url));

        this.#canvas.width = image.naturalWidth;
        this.#canvas.height = image.naturalHeight;
        if (outputFormat.mime === "image/jpeg") {
          // JPEG has no alpha; transparent areas would otherwise turn black
          this.#ctx.fillStyle = "white";
          this.#ctx.fillRect(0, 0, this.#canvas.width, this.#canvas.height);
        }
        this.#ctx.drawImage(image, 0, 0);

      }

      let bytes: Uint8Array;
      if(outputFormat.mime == "text/plain") {
        const pixels = this.#ctx.getImageData(0, 0, this.#canvas.width, this.#canvas.height);
        bytes = new TextEncoder().encode(imageToText({
          width() { return pixels.width; },
          height() { return pixels.height; },
          getPixel(x: number, y: number) {
            const index = (y*pixels.width + x)*4;
            return rgbaToGrayscale(pixels.data[index]/255, pixels.data[index+1]/255, pixels.data[index+2]/255, pixels.data[index+3]/255);
          }
        }));
      }
      else {
        bytes = await new Promise((resolve, reject) => {
          this.#canvas!.toBlob((blob) => {
            if (!blob) return reject("Canvas output failed");
            blob.arrayBuffer().then(buf => resolve(new Uint8Array(buf)));
          }, outputFormat.mime);
        });
      }

      const name = getBaseName(inputFile.name) + "." + outputFormat.extension;

      outputFiles.push({ bytes, name });

    }

    return outputFiles;

  }

}

export default canvasToBlobHandler;
