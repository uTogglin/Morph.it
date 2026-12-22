import { changeExt, decode, encode, fromBase64, toBase64Url, ownedBytes } from "../utils/file-utils.ts";
import { compressGzip, decompressGzip } from "../utils/gzip.ts";
import type { FileData, FileFormat, FormatHandler } from "../FormatHandler.ts";
import CommonFormats from "src/CommonFormats.ts";
import JSZip from "jszip";

class gdlvlHandler implements FormatHandler {
  public readonly name = "gdlvl";
  public supportedFormats = [
    CommonFormats.GMD.builder("gmd").allowFrom().allowTo(),
    CommonFormats.GMD2.builder("gmd2").markLossless().allowFrom().allowTo(),
    CommonFormats.GDLVL.builder("gdlvl").allowFrom().allowTo(),
  ];
  public ready = false;

  async init() {
    this.ready = true;
  }

  async doConvert(
    inputFiles: FileData[],
    inputFormat: FileFormat,
    outputFormat: FileFormat,
  ): Promise<FileData[]> {
    const outputFiles: FileData[] = [];

    for (const inputFile of inputFiles) {
      let data: string | null = null;

      if (inputFormat.internal === "gmd") {
        data = decode(inputFile.bytes);
      } else if (inputFormat.internal === "gmd2") {
        const zip = new JSZip();
        await zip.loadAsync(inputFile.bytes);
        const file = await zip.file("level.data")?.async("string");
        if (!file) throw new Error("The gmd2 file did not have level.data");
        data = file;
      } else if (inputFormat.internal === "gdlvl") {
        const compressed = fromBase64(decode(inputFile.bytes));
        data = decode(await decompressGzip(compressed));
      } else {
        throw new Error(`Cannot convert from ${inputFormat.extension}`);
      }

      let bytes: Uint8Array<ArrayBuffer> | null = null;

      if (outputFormat.internal === "gmd") {
        bytes = encode(data);
      } else if (outputFormat.internal === "gmd2") {
        const zip = new JSZip();
        zip.file("level.meta", "{}");
        zip.file("level.data", data);
        bytes = ownedBytes(await zip.generateAsync({ type: "uint8array" }));
      } else if (outputFormat.internal === "gdlvl") {
        const compressed = await compressGzip(encode(data));
        bytes = encode(toBase64Url(compressed));
      } else {
        throw new Error(`Cannot convert to ${outputFormat.extension}`);
      }

      outputFiles.push({
        name: changeExt(inputFile.name, outputFormat.extension),
        bytes,
      });
    }

    return outputFiles;
  }
}

export default gdlvlHandler;
