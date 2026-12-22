import type { FileData, FileFormat, FormatHandler } from "../FormatHandler.ts";
import CommonFormats from "src/CommonFormats.ts";
import { changeExt } from "../utils/file-utils.ts";
import { compressGzip, decompressGzip, isGzip } from "../utils/gzip.ts";

class svgzHandler implements FormatHandler {
  public readonly name = "svgz";
  public supportedFormats = [
    CommonFormats.SVG.builder("svg").markLossless().allowFrom().allowTo(),
    CommonFormats.SVGZ.builder("svgz").markLossless().allowFrom().allowTo(),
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
    return Promise.all(
      inputFiles.map(async (file) => {
        const svg = isGzip(file.bytes) ? await decompressGzip(file.bytes) : file.bytes;
        return {
          name: changeExt(file.name, outputFormat.extension),
          bytes: outputFormat.internal === "svgz" ? await compressGzip(svg) : svg,
        };
      }),
    );
  }
}

export default svgzHandler;
