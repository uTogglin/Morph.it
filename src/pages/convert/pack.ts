/** Packs the files as they are into archives */
import type { FileData } from "../../FormatHandler.js";
import { createTar } from "../../handlers/archive.js";
import { withUniqueNames } from "../../utils/file-utils.ts";
import { letPageUpdate } from "./engine.ts";
import JSZip from "jszip";
import { gzip as pakoGzip } from "pako";

export type Pack = "zip" | "7z" | "tar" | "tgz" | "gz";
export const PACKS: readonly (readonly [id: Pack, ending: string, about: string])[] = [
  ["zip", ".zip", "Opens everywhere"], ["7z", ".7z", "The smallest"], ["tar", ".tar", "For Linux. Doesn’t make files smaller"],
  ["tgz", ".tar.gz", "For Linux, and smaller"], ["gz", ".gz", "Packs each file on its own"],
];
export const packName = (id: Pack) => PACKS.find(p => p[0] === id)![1].slice(1).toUpperCase();

/** One ZIP of finished files */
export async function zipOf(files: FileData[]): Promise<Uint8Array> {
  const zip = new JSZip();
  for (const [i, file] of files.entries()) {
    zip.file(file.name, file.bytes);
    if (i % 10 === 9) await letPageUpdate();
  }
  return zip.generateAsync({ type: "uint8array" });
}

export interface Packed { kind: Pack; files: FileData[] }

/** @param onStep Called with the archive that is made next */
export async function pack(chosen: File[], kinds: Pack[], onStep: (kind: Pack) => void): Promise<Packed[]> {
  let files: FileData[] = [];
  for (const file of chosen) files.push({ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) });
  files = withUniqueNames(files);

  const made: Packed[] = [];
  const add = (kind: Pack, name: string, bytes: Uint8Array) => made.push({ kind, files: [{ name, bytes }] });
  for (const kind of kinds) {
    onStep(kind);
    await letPageUpdate();
    if (kind === "zip") add(kind, "archive.zip", await zipOf(files));
    else if (kind === "tar") add(kind, "archive.tar", await createTar(files));
    else if (kind === "tgz") add(kind, "archive.tar.gz", pakoGzip(await createTar(files)));
    else if (kind === "gz") made.push({ kind, files: files.map(f => ({ name: f.name + ".gz", bytes: pakoGzip(f.bytes) })) });
    else {
      const SevenZip = (await import("7z-wasm")).default;
      const { cdnUrlPreload, cdnUrlSync } = await import("../../cdn.js");
      await cdnUrlPreload("sevenZip");
      const engine = await SevenZip({ locateFile: () => cdnUrlSync("sevenZip") });
      for (const [i, file] of files.entries()) {
        engine.FS.writeFile(file.name, file.bytes);
        if (i % 10 === 9) await letPageUpdate();
      }
      engine.callMain(["a", "-t7z", "archive.7z", ...files.map(f => f.name)]);
      add(kind, "archive.7z", engine.FS.readFile("archive.7z") as Uint8Array);
    }
  }
  return made;
}
