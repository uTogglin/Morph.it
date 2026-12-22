import CommonFormats from "src/CommonFormats.ts";
import type { FileData, FileFormat, FormatHandler } from "../FormatHandler.ts";
import { getBaseName } from "../utils/file-utils.ts";

import headUrl from "./batToExe/exe65824head.bin?url";
import footUrl from "./batToExe/exe65824foot.bin?url";
import stubUrl from "./batToExe/stub.bin?url";

/** Marks a script appended to the stub, for scripts that don't fit the fixed-size program */
const MAGIC = new TextEncoder().encode("CONVERT\0");

class batToExeHandler implements FormatHandler {
  public name = "batToExe";
  public supportedFormats = [
    CommonFormats.BATCH.supported("bat", true, false),
    CommonFormats.EXE.supported("exe", false, true, true) // Lossless because it stores exact input inside
  ];
  public ready = false;

  private header: Uint8Array|null = null;
  private footer: Uint8Array|null = null;

  async init() {
    this.header = await fetch(headUrl).then(res => res.arrayBuffer()).then(buf => new Uint8Array(buf));
    this.footer = await fetch(footUrl).then(res => res.arrayBuffer()).then(buf => new Uint8Array(buf));;
    this.ready = true;
  }

  async doConvert(
    inputFiles: FileData[],
    inputFormat: FileFormat,
    outputFormat: FileFormat,
  ): Promise<FileData[]> {

    const header = this.header;
    const footer = this.footer;
    if (!this.ready || !header || !footer) throw "Handler not initialized!";

    const CONTENT_SIZE = 65824;
    const EXIT_BYTES = new Uint8Array([0x0d, 0x0a, 0x65, 0x78, 0x69, 0x74]); // \r\nexit
    const PAD_BYTE = 0x20; // space

    const outputFiles: FileData[] = [];

    for (const file of inputFiles) {
      if (inputFormat.internal !== "bat" || outputFormat.internal !== "exe") {
        throw new Error("Invalid output format.");
      }

      if (file.bytes.length + EXIT_BYTES.length > CONTENT_SIZE) {
        // [stub][script][u32le script size][magic]
        const stub = await fetch(stubUrl).then(async res => {
          if (!res.ok) throw new Error("Could not load the program stub.");
          return new Uint8Array(await res.arrayBuffer());
        });
        const out = new Uint8Array(stub.length + file.bytes.length + 4 + MAGIC.length);
        out.set(stub);
        out.set(file.bytes, stub.length);
        new DataView(out.buffer).setUint32(stub.length + file.bytes.length, file.bytes.length, true);
        out.set(MAGIC, out.length - MAGIC.length);
        outputFiles.push({ name: getBaseName(file.name) + "." + outputFormat.extension, bytes: out });
        continue;
      }

      // Build padded content block
      const content = new Uint8Array(CONTENT_SIZE);
      content.fill(PAD_BYTE);
      content.set(file.bytes, 0);
      content.set(EXIT_BYTES, file.bytes.length);

      // Assemble final EXE
      const out = new Uint8Array(header.length + CONTENT_SIZE + footer.length);

      let offset = 0;
      out.set(header, offset);
      offset += header.length;
      out.set(content, offset);
      offset += CONTENT_SIZE;
      out.set(footer, offset);

      const outputName =
        getBaseName(file.name) +
        "." +
        outputFormat.extension;

      outputFiles.push({
        name: outputName,
        bytes: out,
      });
    }

    return outputFiles;
  }
}

export default batToExeHandler;
