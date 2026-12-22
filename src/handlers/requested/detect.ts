import { detectMore } from "./detectMore.ts";

/** Detection for the formats in this folder: signatures, and extensions that say more than the signature or the browser does. */

const SIGNATURES: [string, string][] = [
  ["Rar!\x1a\x07", "application/vnd.rar"], ["BZh", "application/x-bzip2"], ["\xfd7zXZ\0", "application/x-xz"], ["\x28\xb5\x2f\xfd", "application/zstd"],
  ["MSCF", "application/vnd.ms-cab-compressed"], ["ITSF", "application/vnd.ms-htmlhelp"], ["xar!", "application/x-xar"], ["MSWIM\0", "application/x-ms-wim"], ["hsqs", "application/x-squashfs"], ["\xed\xab\xee\xdb", "application/x-rpm"],
  ["QFI\xfb", "application/x-qemu-disk"], ["vhdxfile", "application/x-vhdx"], ["AT&TFORM", "image/vnd.djvu"], ["AC10", "image/vnd.dwg"], ["PARA", "video/x-flipnote-ppm"], ["KFH", "video/x-flipnote-kwz"],
  ["DanM", "image/x-msp"], ["LinS", "image/x-msp"], [" HALPST\0", "audio/x-hps"], ["ttcf", "font/collection"], ["PuTTY-User-Key-", "application/x-putty-private-key"], ["-----BEGIN OPENS", "application/x-openssh-key"], ["ISO-10303-21", "model/step"], ["BEGIN:VCARD", "text/vcard"], ["BEGIN:VCALENDAR", "text/calendar"]
];

/** Extensions of files whose signature is only that of their container: ZIP, gzip, 7-Zip, RIFF and so on. */
const CONTAINERS: Record<string, Record<string, string>> = {
  "application/zip": {
    xapk: "application/vnd.android.xapk", apks: "application/vnd.android.apks", apkm: "application/vnd.android.apkm", mcworld: "application/x-mcworld", mcpack: "application/x-mcpack", mcaddon: "application/x-mcaddon", mctemplate: "application/x-mctemplate",
    fla: "application/x-fla", lottie: "application/zip+dotlottie", ora: "image/openraster", "3mf": "model/3mf", apkg: "application/x-apkg", colpkg: "application/x-colpkg", kmz: "application/vnd.google-earth.kmz",
    pages: "application/vnd.apple.pages", key: "application/vnd.apple.keynote", numbers: "application/vnd.apple.numbers"
  },
  "application/gzip": { tgz: "application/x-compressed-tar" },
  "application/x-bzip2": { tbz2: "application/x-bzip2-compressed-tar", tbz: "application/x-bzip2-compressed-tar" },
  "application/x-xz": { txz: "application/x-xz-compressed-tar" },
  "application/zstd": { tzst: "application/x-zstd-compressed-tar" },
  "application/x-7z-compressed": { cb7: "application/x-cb7" },
  "application/vnd.rar": { cbr: "application/vnd.comicbook-rar" },
  "audio/wav": { wem: "audio/x-wem", xma: "audio/x-xma", xma2: "audio/x-xma" },
  "font/collection": { otc: "font/collection-otf" }
};

/** Files without a signature here, whose extension also belongs to something else. */
const EXTENSIONS: Record<string, string> = { mca: "application/x-minecraft-mca", mcr: "application/x-minecraft-mcr" };

export function detectRequestedMime(bytes: Uint8Array, fileName: string, known: string | null): string | null {
  const extension = fileName.split(".").pop()?.toLowerCase() ?? "";
  let mime = known;
  if (!mime) {
    const start = String.fromCharCode(...bytes.subarray(0, 16));
    mime = SIGNATURES.find(([magic]) => start.startsWith(magic))?.[1] ?? null;
    if (start.startsWith("FORM") && start.startsWith("8SVX", 8)) mime = "audio/x-8svx";
  }
  return (mime && CONTAINERS[mime] && Object.hasOwn(CONTAINERS[mime], extension) ? CONTAINERS[mime][extension] : mime) ?? (Object.hasOwn(EXTENSIONS, extension) ? EXTENSIONS[extension] : null) ?? detectMore(bytes, extension);
}
