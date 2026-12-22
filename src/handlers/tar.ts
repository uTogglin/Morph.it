// file: tar.ts

import type { FileData, FileFormat, FormatHandler } from "../FormatHandler.ts";
import CommonFormats from "src/CommonFormats.ts";

import { createTar } from "./archive.ts";
import { readTar } from "../utils/archive-files.ts";
import JSZip from "jszip";

class tarHandler implements FormatHandler {

  public name: string = "tar";
  public supportedFormats?: FileFormat[] = [
    {
      name: "Tape Archive",
      format: "tar",
      extension: "tar",
      mime: "application/x-tar",
      from: true,
      to: true,
      internal: "tar",
      category: ["archive"],
      lossless: true
    },
    CommonFormats.ZIP.builder("zip").allowFrom().allowTo().markLossless()
  ];

  public supportAnyInput: boolean = true;

  public ready: boolean = false;

  async init() {
    this.ready = true;
  }

  async doConvert(
    inputFiles: FileData[],
    inputFormat: FileFormat,
    outputFormat: FileFormat
  ): Promise<FileData[]> {
    const outputFiles: FileData[] = [];

    if (inputFormat.internal == "zip" && outputFormat.internal == "tar") {
      for (const inputFile of inputFiles) {
        const zip = new JSZip();
        await zip.loadAsync(inputFile.bytes);

        const archiveFiles: Parameters<typeof createTar>[0] = [];

        for (const [filename, zipEntry] of Object.entries(zip.files)) {
          if (zipEntry.dir) {
            archiveFiles.push({ name: filename, bytes: new Uint8Array(0) });
            continue;
          }
          const data = await zipEntry.async("uint8array");

          archiveFiles.push({
            name: filename,
            bytes: data,
            mtime: zipEntry.date.getTime(),
            mode: zipEntry.unixPermissions ? Number(zipEntry.unixPermissions) : undefined
          });
        }

        const name = inputFile.name.replace(/\.zip$/i, ".tar");
        const bytes = await createTar(archiveFiles);

        outputFiles.push({ bytes, name });
      }
    } else if (inputFormat.internal == "tar" && outputFormat.internal == "zip") {
      for (const inputFile of inputFiles) {
        const files = readTar(inputFile.bytes);

        const zip = new JSZip();

        for (let i = 0; i < files.length; i++) {
          const file = files[i];
          const date = file.mtime ? new Date(file.mtime) : undefined;
          const unixPermissions = file.mode;

          if (file.name.endsWith("/")) {
            zip.file(file.name, null, { dir: true, date, unixPermissions });
          } else {
            zip.file(file.name, file.bytes, { date, unixPermissions });
          }
          if (i % 10 === 9) {
            await new Promise(r => requestAnimationFrame(r));
          }
        }

        const bytes = await zip.generateAsync({ type: "uint8array" });

        const name = inputFile.name.replace(/\.tar$/i, ".zip");
        outputFiles.push({ bytes, name });
      }
    } else if (outputFormat.internal == "tar") {
      const bytes = await createTar(inputFiles);
      const name = inputFiles.length == 1 ? inputFiles[0].name + ".tar" : "archive.tar";
      outputFiles.push({ bytes, name })
    } else {
      throw "tarHandler cannot process this conversion";
    }

    return outputFiles;
  }

}

export default tarHandler;