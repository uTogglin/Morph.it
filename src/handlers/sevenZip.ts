import CommonFormats, { Category } from "src/CommonFormats.ts";
import type { FileData, FileFormat, FormatHandler } from "../FormatHandler.ts";
import { cdnUrlPreload, cdnUrlSync } from "../cdn.ts";
import { changeExt } from "../utils/file-utils.ts";
import { cleanPath, writeZip } from "../utils/archive-files.ts";
import { createTar } from "./archive.ts";

/** Archives 7-Zip can read: [name, format, extension, MIME type] */
const READABLE: [string, string, string, string][] = [
  ["Gzip Compressed TAR Archive", "tgz", "tgz", "application/x-compressed-tar"],
  ["XZ Compressed File", "xz", "xz", "application/x-xz"],
  ["XZ Compressed TAR Archive", "txz", "txz", "application/x-xz-compressed-tar"],
  ["Bzip2 Compressed File", "bz2", "bz2", "application/x-bzip2"],
  ["Bzip2 Compressed TAR Archive", "tbz2", "tbz2", "application/x-bzip2-compressed-tar"],
  ["Zstandard Compressed File", "zst", "zst", "application/zstd"],
  ["LZMA Compressed File", "lzma", "lzma", "application/x-lzma"],
  ["Unix Compress File", "z", "z", "application/x-compress"],
  ["Windows Cabinet", "cab", "cab", "application/vnd.ms-cab-compressed"],
  ["ISO Disc Image", "iso", "iso", "application/x-iso9660-image"],
  ["ARJ Archive", "arj", "arj", "application/x-arj"],
  ["CPIO Archive", "cpio", "cpio", "application/x-cpio"],
  ["Debian Package", "deb", "deb", "application/vnd.debian.binary-package"],
  ["RPM Package", "rpm", "rpm", "application/x-rpm"],
  ["Windows Imaging Format", "wim", "wim", "application/x-ms-wim"],
  ["Apple Disk Image", "dmg", "dmg", "application/x-apple-diskimage"],
  ["XAR Archive", "xar", "xar", "application/x-xar"],
  ["Compiled HTML Help", "chm", "chm", "application/vnd.ms-htmlhelp"],
  ["SquashFS Image", "squashfs", "squashfs", "application/vnd.squashfs"],
  ["Comic Book Archive (7z)", "cb7", "cb7", "application/vnd.comicbook+7z"],
  ["Comic Book Archive (TAR)", "cbt", "cbt", "application/vnd.comicbook+tar"],
];

const read = (name: string, format: string, extension: string, mime: string): FileFormat => ({
  name, format, extension, mime, from: true, to: false, internal: format, category: Category.ARCHIVE, lossless: false,
});

async function createSevenZip(log: string[] = []): Promise<any> {
  await cdnUrlPreload("sevenZip"); // locateFile has to answer synchronously
  const SevenZip = (await import("7z-wasm")).default;
  const print = (line: string) => { log.push(line); };
  return SevenZip({ locateFile: () => cdnUrlSync("sevenZip"), print, printErr: print });
}

/** Every file inside an archive. Compressed tar files (.tar.gz and so on) are opened all the way. */
export async function extractArchive(file: FileData): Promise<FileData[]> {
  let current = { name: file.name.split(/[\\/]/).pop()!, bytes: file.bytes };
  for (let depth = 0; ; depth++) {
    const log: string[] = [];
    // A run leaves state behind in the module, so each one gets its own
    const { FS, callMain } = await createSevenZip(log);
    const files: FileData[] = [];
    const walk = (dir: string, prefix: string) => {
      for (const entry of FS.readdir(dir) as string[]) {
        if (entry === "." || entry === "..") continue;
        const path = `${dir}/${entry}`;
        const { mode } = FS.lstat(path);
        if (FS.isDir(mode)) walk(path, `${prefix}${entry}/`);
        else if (FS.isFile(mode)) files.push({ name: cleanPath(prefix + entry), bytes: FS.readFile(path) });
      }
    };
    // Its own folder, so nothing in the archive can collide with it
    FS.mkdir("/in");
    FS.writeFile(`/in/${current.name}`, current.bytes);
    // An empty password makes encrypted archives fail instead of waiting for one
    callMain(["x", `/in/${current.name}`, "-o/data", "-y", "-p"]);
    try { walk("/data", ""); } catch { /* nothing was extracted */ }

    const errors = log.filter(line => /^ERROR|Can ?not open|Wrong password|Unexpected end|Is not archive/i.test(line.trim()));
    if (errors.length) throw new Error(`Could not open ${file.name}: ${errors[0].trim()}`);
    if (!files.length) throw new Error(`${file.name} has no files in it.`);
    if (depth === 0 && files.length === 1 && isTar(files[0].bytes)) {
      current = { name: files[0].name.split("/").pop()!, bytes: files[0].bytes };
      continue;
    }
    return files;
  }
}

function isTar(bytes: Uint8Array): boolean {
  return bytes.length > 512 && String.fromCharCode(...bytes.subarray(257, 262)) === "ustar";
}

export async function createSevenZipArchive(files: FileData[]): Promise<Uint8Array> {
  const { FS, callMain } = await createSevenZip();
  FS.mkdir("/data");
  FS.chdir("/data");
  for (const { name, bytes } of files) {
    const path = cleanPath(name);
    const folders = path.split("/").slice(0, -1);
    folders.forEach((_, i) => {
      const dir = folders.slice(0, i + 1).join("/");
      if (!FS.analyzePath(dir).exists) FS.mkdir(dir);
    });
    FS.writeFile(path, bytes);
  }
  callMain(["a", "-t7z", "/out.7z", "."]);
  return FS.readFile("/out.7z");
}

class sevenZipHandler implements FormatHandler {
  public name = "sevenZip";
  public ready = false;
  public supportedFormats: FileFormat[] = [
    CommonFormats.ZIP.builder("zip").allowTo(),
    CommonFormats.TAR.builder("tar").allowTo(),
    CommonFormats.SEVEN_Z.builder("7z").allowFrom(),
    CommonFormats.GZ.builder("gz").allowFrom(),
    ...READABLE.map(format => read(...format)),
  ];

  async init() {
    this.ready = true;
  }

  async doConvert(inputFiles: FileData[], _inputFormat: FileFormat, outputFormat: FileFormat): Promise<FileData[]> {
    const outputFiles: FileData[] = [];
    for (const inputFile of inputFiles) {
      const files = await extractArchive(inputFile);
      const name = changeExt(inputFile.name.replace(/\.tar(?=\.[^.]+$)/i, ""), outputFormat.extension);
      if (outputFormat.internal === "zip") {
        outputFiles.push({ name, bytes: await writeZip(files) });
      } else if (outputFormat.internal === "tar") {
        outputFiles.push({ name, bytes: await createTar(files) });
      } else {
        throw new Error(`Cannot convert an archive to ${outputFormat.format}.`);
      }
    }
    return outputFiles;
  }
}

export default sevenZipHandler;
