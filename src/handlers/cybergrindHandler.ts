import type { FileData, FileFormat, FormatHandler } from "../FormatHandler.ts";
import CommonFormats from "src/CommonFormats.ts";

class cybergrindHandler implements FormatHandler {
  public name: string = "cybergrind";
  public supportedFormats?: FileFormat[];
  public ready: boolean = false;

  #canvas?: HTMLCanvasElement;
  #ctx?: CanvasRenderingContext2D;

  async init() {
    this.supportedFormats = [
      CommonFormats.PNG.supported("png", true, false),
      {
        name: "ULTRAKILL CyberGrind Pattern",
        format: "cgp",
        extension: "cgp",
        mime: "text/plain",
        category: "data",
        from: false,
        to: true,
        internal: "cgp",
        lossless: false,
      },
    ];

    this.#canvas = document.createElement("canvas");
    this.#ctx = this.#canvas.getContext("2d") || undefined;

    this.ready = true;
  }

  async doConvert(
    inputFiles: FileData[],
    inputFormat: FileFormat,
    outputFormat: FileFormat
  ): Promise<FileData[]> {
    const encoder = new TextEncoder();
    const outputFiles: FileData[] = [];

    if (inputFormat.internal !== "png" || outputFormat.internal !== "cgp") {
      throw new Error("Invalid output format.");
    }
    if (!this.#canvas || !this.#ctx) {
      throw new Error("Handler not initialized.");
    }

    for (const file of inputFiles) {
      const blob = new Blob([file.bytes as BlobPart], { type: inputFormat.mime });
      const image = new Image();
      await new Promise((resolve, reject) => {
        image.addEventListener("load", resolve);
        image.addEventListener("error", reject);
        image.src = URL.createObjectURL(blob);
      }).finally(() => URL.revokeObjectURL(image.src));

      this.#canvas.width = 16;
      this.#canvas.height = 16;
      this.#ctx.drawImage(image, 0, 0, 16, 16);
      const pixels = this.#ctx.getImageData(0, 0, 16, 16);

      const heights: number[] = [];
      let reds: { index: number; value: number }[] = [];
      let greens: { index: number; value: number }[] = [];
      let blues: { index: number; value: number }[] = [];

      for (let i = 0; i < pixels.data.length; i += 4) {
        const r = pixels.data[i];
        const g = pixels.data[i + 1];
        const b = pixels.data[i + 2];

        const grayscale = 0.299 * r + 0.587 * g + 0.114 * b;
        const height = Math.round((grayscale / 255) * 10);
        heights.push(height);
        reds.push({ index: i / 4, value: r });
        greens.push({ index: i / 4, value: g });
        blues.push({ index: i / 4, value: b });
      }

      // Take the 5 brightest pixels of each color, no duplicates
      reds.sort((a, b) => b.value - a.value);
      reds = reds.slice(0, 5);

      const usedIndices = new Set(reds.map((p) => p.index));

      greens.sort((a, b) => b.value - a.value);
      greens = greens.filter((p) => !usedIndices.has(p.index)).slice(0, 5);
      greens.forEach((p) => usedIndices.add(p.index));

      blues.sort((a, b) => b.value - a.value);
      blues = blues.filter((p) => !usedIndices.has(p.index)).slice(0, 5);

      let cyberHeights = "";
      let enemyThing = "";
      for (let index = 0; index < heights.length; index++) {
        if (index > 0 && index % 16 === 0) {
          cyberHeights += "\n";
          enemyThing += "\n";
        }

        const height = heights[index];
        cyberHeights += height >= 10 ? `(${height})` : `${height}`;
        enemyThing += blues.some((x) => x.index === index)
          ? "H"
          : greens.some((x) => x.index === index)
            ? "n"
            : reds.some((x) => x.index === index)
              ? "p"
              : "0";
      }

      const outputBytes = encoder.encode(cyberHeights + "\n\n" + enemyThing);
      const newName = file.name.replace(/\.[^/.]+$/, "") + ".cgp";

      outputFiles.push({ bytes: outputBytes, name: newName });
    }

    return outputFiles;
  }
}

export default cybergrindHandler;
