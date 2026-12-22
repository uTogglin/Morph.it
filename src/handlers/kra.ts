import type { FileData, FileFormat, FormatHandler } from "../FormatHandler.ts";
import CommonFormats from "src/CommonFormats.ts";
import JSZip from "jszip";
import { changeExt, ownedBytes } from "../utils/file-utils.ts";

class kraHandler implements FormatHandler {
  public readonly name = "kra";
  public supportedFormats = [CommonFormats.PNG.builder("png").allowTo(), CommonFormats.KRA.builder("kra").allowFrom()];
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
    if (inputFormat.format == "kra" && outputFormat.format == "png") {
      for (const inputFile of inputFiles) {
        const zip = new JSZip();
        const zipContent = await zip.loadAsync(inputFile.bytes);
        let imageFile;

        try {
          imageFile = zipContent.file("mergedimage.png");

          if (!imageFile) {
            throw new Error();
          }
        } catch {
          imageFile = zipContent.file("preview.png");

          if (!imageFile) {
            throw new Error("Could not find image in KRA file");
          }
        }
        const imageData = await imageFile.async("uint8array");
        outputFiles.push({
          name: changeExt(inputFile.name, "png"),
          bytes: ownedBytes(imageData),
        });
      }
    }

    return outputFiles;
  }
}

export default kraHandler;
