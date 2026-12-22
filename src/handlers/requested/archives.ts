import type { FileData, FileFormat } from "../../FormatHandler.ts";
import { cdnUrlPreload, cdnUrlSync } from "../../cdn.ts";
import { createTar } from "../archive.ts";
import { checkDiskSize, readDisk, writeDisk } from "./disk.ts";
import { concat, defineHandler, encodeText, format, result, safePath, zip, type Direction } from "./util.ts";

/**
 * Unpacks archives, packages and disk images with the 7-Zip build the site already uses
 * (upstream requests #822, #511, #300, #89, #349, #93, #41, #336, #802).
 */

const MAX_UNPACKED = 1024 * 1024 * 1024, MAX_FILES = 50_000;

/** Extracts everything 7-Zip finds in a file. */
async function extract(bytes: Uint8Array, name: string, type?: string): Promise<FileData[]> {
  await cdnUrlPreload("sevenZip");
  const { default: SevenZip } = await import("7z-wasm");
  let log: string[] = [];
  // A fresh instance each time: it can't be trusted after an error, and it frees its memory
  const seven: any = await SevenZip({ locateFile: () => cdnUrlSync("sevenZip"), print: (l: string) => { log.push(l); }, printErr: (l: string) => { log.push(l); } } as any);
  const run = (...args: string[]) => {
    log = [];
    let code: unknown;
    try { code = seven.callMain(args); } catch (error: any) { code = error?.status ?? 2; }
    const text = log.join("\n");
    if (/wrong password|encrypted (archive|file)/i.test(text)) throw new Error("The archive is protected with a password, so it can't be unpacked.");
    if (/Cannot open the file as|Is not archive|Can't open as archive|Can not open/i.test(text)) throw new Error("This is not a valid archive, or its format is not known.");
    if (/Unsupported Method/i.test(text)) throw new Error("The archive uses a compression method that is not supported.");
    if (/Missing volume|Unavailable data/i.test(text)) throw new Error("This is one part of a split archive; the other parts are missing.");
    if ((typeof code === "number" && code > 1) || /^ERROR/m.test(text) || /Unexpected end of (data|archive)/i.test(text)) throw new Error("The archive is damaged or cut off.");
    return text;
  };
  const kind = type ? [`-t${type}`] : [];
  seven.FS.mkdir("/in"); seven.FS.mkdir("/out");
  // 7-Zip names a lone compressed file after its archive
  const path = `/in/${safePath(name).split("/").pop()}`;
  seven.FS.writeFile(path, bytes);
  const listing = run("l", "-slt", "-p-", ...kind, "--", path);
  const entries = listing.split(/^-{10}$/m)[1] ?? "";
  const total = [...entries.matchAll(/^Size = (\d+)/gm)].reduce((sum, m) => sum + +m[1], 0);
  if (total > MAX_UNPACKED) throw new Error("The archive unpacks to more than 1 GB, which is too much for the browser.");
  if ((entries.match(/^Path = /gm) ?? []).length > MAX_FILES) throw new Error("The archive has too many files.");
  run("x", "-y", "-p-", "-bd", "-snl-", "-o/out", ...kind, "--", path);
  seven.FS.unlink(path);
  const files: FileData[] = [];
  let size = 0;
  const walk = (folder: string) => {
    for (const entry of seven.FS.readdir(folder)) {
      if (entry === "." || entry === "..") continue;
      const full = `${folder}/${entry}`, { mode } = seven.FS.lstat(full);
      if (seven.FS.isDir(mode)) walk(full);
      else if (seven.FS.isFile(mode)) {
        const data: Uint8Array = seven.FS.readFile(full);
        if ((size += data.length) > MAX_UNPACKED) throw new Error("The archive unpacks to more than 1 GB, which is too much for the browser.");
        seven.FS.unlink(full);
        files.push({ name: full.slice(5), bytes: data });
      }
    }
  };
  walk("/out");
  return files;
}

const isTar = (b: Uint8Array) => b.length > 262 && String.fromCharCode(...b.subarray(257, 262)) === "ustar";
const isCpio = (b: Uint8Array) => b.length > 6 && String.fromCharCode(...b.subarray(0, 5)) === "07070";

async function unpack(file: FileData): Promise<FileData[]> {
  let files = await extract(file.bytes, file.name);
  // Packages keep their files in an inner archive: .tar.xz, .deb and .rpm
  for (let depth = 0; depth < 4 && files.length === 1; depth++) {
    const [{ bytes, name }] = files;
    if (!isTar(bytes) && !isCpio(bytes) && !/\.(tar|cpio)(\.\w+)?$|^(data|payload)\.\w+$/i.test(name)) break;
    files = await extract(bytes, name);
  }
  if (!files.length) throw new Error("The archive is empty.");
  return files.sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }));
}

/** ustar holds names up to 100 bytes; longer ones get a GNU long-name record in front. */
async function tar(files: FileData[]): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  for (const { name, bytes } of files) {
    const long = encodeText(name);
    // createTar cuts names by characters, so anything not plain ASCII goes the long way too
    if (long.length > 100 || long.length !== name.length) {
      const record = await createTar([{ name: "././@LongLink", bytes: concat(long, new Uint8Array(1)) }]);
      record[156] = 0x4c; // "L"
      const sum = record.subarray(0, 512).reduce((n, v, i) => n + (i >= 148 && i < 156 ? 32 : v), 0);
      record.set(encodeText(sum.toString(8).padStart(6, "0") + "\0 "), 148);
      parts.push(record.subarray(0, record.length - 1024));
    }
    const entry = await createTar([{ name: name.replace(/[^\x20-\x7e]/g, "_").slice(0, 100), bytes }]);
    parts.push(entry.subarray(0, entry.length - 1024));
  }
  parts.push(new Uint8Array(1024));
  return concat(...parts);
}

const archive = (name: string, id: string, extension: string, mime: string) => format(name, id, extension, mime, "archive", "from", true);
const TARGETS = [
  format("ZIP Archive", "zip", "zip", "application/zip", "archive", "to", true),
  format("Tape Archive", "tar", "tar", "application/x-tar", "archive", "to", true)
];

export const unpackHandler = defineHandler("unpack", [
  archive("RAR Archive", "rar", "rar", "application/vnd.rar"),
  archive("7-Zip Archive", "7z", "7z", "application/x-7z-compressed"),
  archive("Gzip Compressed File", "gz", "gz", "application/gzip"),
  archive("Gzip Compressed Tar Archive", "tgz", "tar.gz", "application/x-compressed-tar"),
  archive("Gzip Compressed Tar Archive", "tgz", "tgz", "application/x-compressed-tar"),
  archive("XZ Compressed File", "xz", "xz", "application/x-xz"),
  archive("XZ Compressed Tar Archive", "txz", "txz", "application/x-xz-compressed-tar"),
  archive("Bzip2 Compressed File", "bz2", "bz2", "application/x-bzip2"),
  archive("Bzip2 Compressed Tar Archive", "tbz2", "tbz2", "application/x-bzip2-compressed-tar"),
  archive("Zstandard Compressed File", "zst", "zst", "application/zstd"),
  archive("Zstandard Compressed Tar Archive", "tzst", "tzst", "application/x-zstd-compressed-tar"),
  archive("LZMA Compressed File", "lzma", "lzma", "application/x-lzma"),
  archive("Unix Compress File", "Z", "z", "application/x-compress"),
  archive("ISO Disc Image", "iso", "iso", "application/x-iso9660-image"),
  archive("Cabinet Archive", "cab", "cab", "application/vnd.ms-cab-compressed"),
  archive("Debian Package", "deb", "deb", "application/vnd.debian.binary-package"),
  archive("RPM Package", "rpm", "rpm", "application/x-rpm"),
  archive("CPIO Archive", "cpio", "cpio", "application/x-cpio"),
  archive("macOS Installer Package", "pkg", "pkg", "application/x-newton-compatible-pkg"),
  archive("XAR Archive", "xar", "xar", "application/x-xar"),
  archive("Apple Disk Image", "dmg", "dmg", "application/x-apple-diskimage"),
  archive("ARJ Archive", "arj", "arj", "application/x-arj"),
  archive("Windows Imaging Format", "wim", "wim", "application/x-ms-wim"),
  archive("SquashFS Image", "squashfs", "squashfs", "application/x-squashfs"),
  archive("Compiled HTML Help", "chm", "chm", "application/vnd.ms-htmlhelp"),
  archive("Windows Installer Package", "msi", "msi", "application/x-msi"),
  archive("Raw Disk Image", "img", "img", "application/x-raw-disk-image"),
  ...TARGETS
], async (file, _input, output) => {
  const files = await unpack(file), name = file.name.replace(/\.(tar\.\w+|t[gx]z|tbz2|tzst)$/i, ".archive");
  return result({ ...file, name }, output, output.internal === "zip" ? await zip(files) : await tar(files));
});

export const comicArchiveHandler = defineHandler("comicarchive", [
  archive("Comic Book Archive (RAR)", "cbr", "cbr", "application/vnd.comicbook-rar"),
  archive("Comic Book Archive (7-Zip)", "cb7", "cb7", "application/x-cb7"),
  archive("Comic Book Archive (Tar)", "cbt", "cbt", "application/x-cbt"),
  archive("RAR Archive", "rar", "rar", "application/vnd.rar"),
  format("Comic Book Archive (ZIP)", "cbz", "cbz", "application/vnd.comicbook+zip", "archive", "to", true)
], async (file, _input, output) => {
  const files = (await unpack(file)).filter(f => !/(^|\/)(\.|__MACOSX|thumbs\.db)/i.test(f.name));
  if (!files.some(f => /\.(jpe?g|png|gif|webp|bmp|avif|tiff?|jxl)$/i.test(f.name))) throw new Error("There are no comic pages (images) in this archive.");
  return result(file, output, await zip(files, true));
});

const disk = (name: string, id: string, mime: string, direction: Direction = "both") => format(name, id, id, mime, "archive", direction, true);
export const diskHandler = defineHandler("diskimage", [
  disk("Raw Disk Image", "img", "application/x-raw-disk-image"),
  disk("QEMU Disk Image", "qcow2", "application/x-qemu-disk"),
  disk("Virtual Hard Disk", "vhd", "application/x-vhd"),
  disk("Hyper-V Virtual Hard Disk", "vhdx", "application/x-vhdx", "from"),
  disk("VMware Virtual Disk", "vmdk", "application/x-vmdk"),
  disk("VirtualBox Disk Image", "vdi", "application/x-virtualbox-vdi")
], async (file, input, output: FileFormat) => {
  let raw = file.bytes;
  if (input.internal !== "img") {
    checkDiskSize(file.bytes, input.internal);
    const files = await extract(file.bytes, `disk.${input.internal}`, input.internal === "qcow2" ? "qcow" : input.internal);
    if (files.length !== 1) throw new Error("The disk image can't be read.");
    raw = files[0].bytes;
  }
  return result(file, output, writeDisk(readDisk(raw), output.internal));
});
