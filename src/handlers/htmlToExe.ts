import CommonFormats from "src/CommonFormats.ts";
import type { FileData, FileFormat, FormatHandler } from "../FormatHandler.ts";

import stubUrl from "./htmlToExe/stub.bin?url";
import { changeExt } from "../utils/file-utils.ts";
// Appends the page to a small prebuilt WebView2 program that reads it back out of itself
const MAGIC = new TextEncoder().encode("CONVERT\0");

class htmlToExeHandler implements FormatHandler {
  public readonly name = "htmlToExe";
  public supportedFormats = [
    CommonFormats.HTML.builder("html").allowFrom(),
    CommonFormats.EXE.builder("exe").allowTo(), // Not marked lossless, or HTML to ZIP goes through an EXE
  ];
  public ready = false;

  #stub?: Uint8Array;

  async init() {
    this.#stub = await fetch(stubUrl).then((res) => {
      if (!res.ok) throw new Error("Could not load the program stub.");
      return res.arrayBuffer();
    }).then((buf) => new Uint8Array(buf));
    this.ready = true;
  }

  async doConvert(
    inputFiles: FileData[],
    inputFormat: FileFormat,
    outputFormat: FileFormat,
  ): Promise<FileData[]> {
    const stub = this.#stub;
    if (!this.ready || !stub) throw new Error("Handler not initialized.");

    return inputFiles.map((file) => {
      // [stub][html][u32le html size][magic]
      const out = new Uint8Array(stub.length + file.bytes.length + 4 + MAGIC.length);
      out.set(stub);
      out.set(file.bytes, stub.length);
      new DataView(out.buffer).setUint32(stub.length + file.bytes.length, file.bytes.length, true);
      out.set(MAGIC, out.length - MAGIC.length);
      return { name: changeExt(file.name, outputFormat.extension), bytes: out };
    });
  }
}

export default htmlToExeHandler;
