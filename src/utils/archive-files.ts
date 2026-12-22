import JSZip from "jszip";
import type { FileData } from "../FormatHandler.ts";
import { ownedBytes } from "./file-utils.ts";

/** Entry path with `/` separators and no empty, `.` or `..` parts */
export function cleanPath(entryPath: string): string {
  return entryPath.split(/[\\/]/).filter(p => p && p !== "." && p !== "..").join("/") || entryPath;
}

/** Every non-empty file in a zip, folders kept in the name */
export async function readZip(bytes: Uint8Array): Promise<FileData[]> {
  const zip = await JSZip.loadAsync(bytes);
  const files: FileData[] = [];
  for (const path of Object.keys(zip.files).sort()) {
    const data = await zip.files[path].async("uint8array");
    if (data.length) files.push({ name: cleanPath(path), bytes: data });
  }
  return files;
}

export async function writeZip(files: FileData[]): Promise<Uint8Array<ArrayBuffer>> {
  const zip = new JSZip();
  for (const file of files) zip.file(cleanPath(file.name), file.bytes);
  return ownedBytes(await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" }));
}

/** Files and folders (name ends in "/") of a tar. Knows GNU long names, pax paths and the ustar prefix. */
export function readTar(bytes: Uint8Array): (FileData & { mode?: number, mtime?: number })[] {
  const decoder = new TextDecoder();
  const text = (start: number, size: number) => decoder.decode(bytes.subarray(start, start + size)).split("\0")[0];
  const octal = (start: number, size: number) => parseInt(text(start, size).trim(), 8) || 0;
  const files: (FileData & { mode?: number, mtime?: number })[] = [];
  let longName: string | undefined;

  for (let offset = 0; offset < bytes.length && bytes[offset];) {
    if (offset + 512 > bytes.length) throw new Error("This TAR file is incomplete.");
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : bytes[offset + i];
    if (sum !== octal(offset + 148, 8)) throw new Error("This TAR file is damaged.");

    const size = octal(offset + 124, 12), start = offset + 512, type = text(offset + 156, 1) || "0";
    if (start + size > bytes.length) throw new Error("This TAR file is incomplete.");
    if (type === "L") {
      longName = text(start, size);
    } else if (type === "x") {
      // "<record length> path=<name>\n", where the length counts bytes
      for (let i = start; i < start + size;) {
        const length = parseInt(text(i, 20));
        if (!(length > 0)) break;
        const record = decoder.decode(bytes.subarray(i, i + length - 1));
        const [key, ...value] = record.slice(record.indexOf(" ") + 1).split("=");
        if (key === "path") longName = value.join("=");
        i += length;
      }
    } else if (type !== "g") {
      const prefix = text(offset + 257, 8).startsWith("ustar") && bytes[offset + 262] === 0 ? text(offset + 345, 155) : "";
      const name = longName ?? (prefix ? prefix + "/" : "") + text(offset, 100);
      longName = undefined;
      const isDir = type === "5" || name.endsWith("/");
      const path = cleanPath(name).replace(/\/+$/, "");
      if ((isDir || type === "0" || type === "7") && path && path !== ".")
        files.push({ name: isDir ? path + "/" : path, bytes: bytes.slice(start, start + size), mode: octal(offset + 100, 8), mtime: octal(offset + 136, 12) * 1000 });
    }
    offset = start + Math.ceil(size / 512) * 512;
  }
  if (!files.length) throw new Error("This TAR file has no files in it.");
  return files;
}
