import type { FileData, FileFormat, FormatHandler } from "../FormatHandler.ts";
import CommonFormats from "src/CommonFormats.ts";
import { changeExt, encode } from "../utils/file-utils.ts";
import { createCanvas } from "../utils/offscreen-canvas.ts";

class aperturePictureHandler implements FormatHandler {
  public name: string = "aperturePicture";
  public supportedFormats?: FileFormat[];
  public ready: boolean = false;

  async init() {
    this.supportedFormats = [
      {
        name: "Aperture Picture Format",
        format: "apf",
        extension: "apf",
        mime: "image/x-aperture-picture",
        from: true,
        to: true,
        internal: "apf",
        category: ["image"],
        lossless: true,
      },
      CommonFormats.BMP.builder("bmp")
        .allowFrom(true)
        .allowTo(true)
        .markLossless(),
    ];
    this.ready = true;
  }

  async doConvert(
    inputFiles: FileData[],
    inputFormat: FileFormat,
    outputFormat: FileFormat,
  ): Promise<FileData[]> {
    const outputFiles: FileData[] = [];
    const decoder = new TextDecoder();

    if (outputFormat.internal === "apf") {
      for (const file of inputFiles) {
        const { canvas, canvasCtx: ctx } = createCanvas(320, 200);
        const image = await createImageBitmap(new Blob([file.bytes as BlobPart], { type: inputFormat.mime }));
        try {
          ctx.fillStyle = "white";
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
        } finally {
          image.close();
        }

        const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        const data = new Uint8Array(320 * 200);
        for (let i = 0; i < data.length; i++) {
          const brightness = 0.299 * pixels[i * 4] + 0.587 * pixels[i * 4 + 1] + 0.114 * pixels[i * 4 + 2];
          data[i] = brightness < 128 ? 0 : 255;
        }
        outputFiles.push({ bytes: encode(encodeAPF(data)), name: changeExt(file.name, "apf") });
      }
      return outputFiles;
    }

    for (const file of inputFiles) {
      const text = decoder.decode(file.bytes);
      const lines = text.split(/\r?\n/);
      if (lines[0] !== "APERTURE IMAGE FORMAT (c) 1985")
        throw new Error("File is not an APF file");

      const SK = parseInt(lines[1]);
      const data = lines.slice(2).join("");
      const bitmap = decodeAPF(data, SK);
      const bmp = bitmapTo1BitBMP(bitmap, 320, 200);

      outputFiles.push({
        bytes: bmp,
        name: file.name.replace(/\.[^/.]+$/, "") + ".bmp",
      });
    }

    return outputFiles;
  }
}

function decodeAPF(data: string, SK: number): Uint8Array {
  const w = 320, h = 200;
  if (SK <= 0) throw new Error("Malformed APF file (SK is invalid, <= 0)");

  const bmp = new Uint8Array(w * h);
  let x = 0,
    y = h - 1,
    draw = true,
    sn = 0;

  for (let i = 0; i < data.length; i++) {
    let r = data.charCodeAt(i) - 32;
    draw = !draw;

    while (r > 0) {
      if (x >= w) {
        x = 0;
        y -= SK;
        if (y < 0) {
          sn++;
          y = h - 1 - sn;
        }
      }
      const run = Math.min(r, w - x);
      if (draw) bmp.fill(1, y * w + x, y * w + x + run);
      x += run;
      r -= run;
    }
  }
  return bmp;
}

// split array into 200 arrays that are then reversed, converted into 255s and 0s, and turned back into 1 array
function APFarray(data: Uint8Array): Uint8Array<ArrayBuffer> {
  const rows = Math.floor(data.length / 320);
  const out = new Uint8Array(rows * 320);
  for (let row = 0; row < rows; row++) {
    out.set(data.subarray(row * 320, (row + 1) * 320), (rows - 1 - row) * 320);
  }
  return out;
}

function encodeAPF(data: Uint8Array): string {
  let apf: string = "APERTURE IMAGE FORMAT (c) 1985\n1\n"; // header and ls of 1
  const q_data = APFarray(data);
  let runlen = 0;
  let currun = 0;

  for (const p of q_data) {
    if (p === currun) {
      runlen += 1;
      if (runlen == 94) {
        runlen = 0;
        apf += "~ ";
      }
    } else {
      apf += String.fromCharCode(runlen + 32);
      currun = p;
      runlen = 1;
    }
  }
  apf += String.fromCharCode(runlen + 32);
  return apf;
}

function bitmapTo1BitBMP(
  bitmap: Uint8Array,
  width: number,
  height: number,
): Uint8Array {
  const rowBytes = Math.ceil(width / 8);
  const paddedRowBytes = (rowBytes + 3) & ~3;
  const pixelArraySize = paddedRowBytes * height;
  const headerSize = 54 + 8;
  const fileSize = headerSize + pixelArraySize;
  const buf = new Uint8Array(fileSize);
  const view = new DataView(buf.buffer);

  buf[0] = 0x42;
  buf[1] = 0x4d;
  view.setUint32(2, fileSize, true);
  view.setUint32(10, headerSize, true);
  view.setUint32(14, 40, true);
  view.setInt32(18, width, true);
  view.setInt32(22, height, true);
  view.setUint16(26, 1, true);
  view.setUint16(28, 1, true);
  view.setUint32(34, pixelArraySize, true);

  // Color palette: black and white
  buf[54] = 0; buf[55] = 0; buf[56] = 0; buf[57] = 0;
  buf[58] = 255; buf[59] = 255; buf[60] = 255; buf[61] = 0;

  let offset = headerSize;
  for (let y = height - 1; y >= 0; y--) {
    let byte = 0, bits = 0;
    const rowStart = y * width;
    for (let x = 0; x < width; x++) {
      byte = (byte << 1) | (bitmap[rowStart + x] ? 1 : 0);
      bits++;
      if (bits === 8) {
        buf[offset++] = byte;
        byte = 0;
        bits = 0;
      }
    }
    if (bits > 0) buf[offset++] = byte << (8 - bits);
    offset += paddedRowBytes - rowBytes;
  }

  return buf;
}

export default aperturePictureHandler;
