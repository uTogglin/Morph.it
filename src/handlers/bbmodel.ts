import CommonFormats from "src/CommonFormats.ts";
import type { FileData, FileFormat, FormatHandler } from "../FormatHandler.ts";
import { changeExt, decode, encode } from "../utils/file-utils.ts";

class bbmodelHandler implements FormatHandler {
  public readonly name = "bbmodel";
  public supportedFormats = [
    CommonFormats.OBJ.builder("obj").allowTo(),
    CommonFormats.BBMODEL.builder("bbmodel").allowFrom(),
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
    if (inputFormat.internal !== "bbmodel" || outputFormat.internal !== "obj") {
      throw new Error("Invalid input/output format.");
    }

    // three.js is large, so it loads with the first conversion
    const { bbmodelToObj } = await import("./bbmodel/convert.ts");
    return inputFiles.map((file) => {
      const text = decode(file.bytes);
      const bytes = encode(bbmodelToObj(text));
      return {
        name: changeExt(file.name, outputFormat.extension),
        bytes,
      };
    });
  }
}

export default bbmodelHandler;
