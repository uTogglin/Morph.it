/** Extract base name from a filename (everything before the last dot) */
export function getBaseName(filename: string): string {
  const dotIndex = filename.lastIndexOf(".");
  return dotIndex > 0 ? filename.substring(0, dotIndex) : filename;
}

/** Extract lowercase file extension (without the dot) */
export function getExt(filename: string): string {
  return (filename.split(".").pop() ?? "").toLowerCase();
}

/** File name without its last extension */
export const stripExt = getBaseName;

/** Swap a filename's extension, optionally adding a suffix before it */
export function changeExt(filename: string, ext: string, suffix = ""): string {
  return `${getBaseName(filename)}${suffix}.${ext}`;
}

export function decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

export function encode(text: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(text);
}

/** The bytes backed by a plain ArrayBuffer, copied only when they are not */
export function ownedBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return bytes.buffer instanceof ArrayBuffer ? (bytes as Uint8Array<ArrayBuffer>) : new Uint8Array(bytes);
}

/** An ArrayBuffer holding exactly these bytes (a view's own `.buffer` can be larger) */
export function exactBuffer(bytes: Uint8Array): ArrayBuffer {
  return new Uint8Array(bytes).buffer;
}

/** Decodes base64 or base64url, with or without padding */
export function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, ""));
  return Uint8Array.from(binary, c => c.charCodeAt(0));
}

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function toBase64Url(bytes: Uint8Array): string {
  return toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_");
}
