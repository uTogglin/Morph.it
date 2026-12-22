import { gzip, ungzip } from "pako";
import { ownedBytes } from "./file-utils.ts";

export function isGzip(bytes: Uint8Array): boolean {
  return bytes[0] === 0x1f && bytes[1] === 0x8b;
}

export async function compressGzip(bytes: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  return ownedBytes(gzip(bytes));
}

export async function decompressGzip(bytes: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  return ownedBytes(ungzip(bytes));
}
