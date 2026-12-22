import CommonFormats from "src/CommonFormats.ts";
import type { FileData } from "../../FormatHandler.ts";
import { getBaseName } from "../../utils/file-utils.ts";
import { defineHandler, format, result, startsWith, unzip, zip } from "./util.ts";

/** App bundles, Minecraft Bedrock files, Flash projects and dotLottie: ZIP files with a set content (#830, #77, #458, #789, #139, #107, #59). */

const checkZip = (file: FileData, what: string) => {
  if (startsWith(file.bytes, "\xd0\xcf\x11\xe0")) throw new Error("This is a Flash project from before CS5, which is not a ZIP file. Save it again in a newer version of Animate.");
  if (!startsWith(file.bytes, "PK")) throw new Error(`This is not a ${what} file.`);
};
const minecraft = [["mcworld", "Minecraft Bedrock World"], ["mcpack", "Minecraft Bedrock Pack"], ["mcaddon", "Minecraft Bedrock Add-On"], ["mctemplate", "Minecraft Bedrock World Template"]] as const;

export const packageReader = defineHandler("packages", [
  format("Android App Bundle (XAPK)", "xapk", "xapk", "application/vnd.android.xapk", "archive", "from"),
  format("Android Split Packages (APKS)", "apks", "apks", "application/vnd.android.apks", "archive", "from"),
  format("Android Split Packages (APKM)", "apkm", "apkm", "application/vnd.android.apkm", "archive", "from"),
  ...minecraft.map(([id, name]) => format(name, id, id, `application/x-${id}`, "archive", "from")),
  format("Adobe Animate Project", "fla", "fla", "application/x-fla", "archive", "from"),
  CommonFormats.ZIP.builder("zip").allowTo().markLossless()
], async (file, input, output) => {
  checkZip(file, input.format.toUpperCase());
  await unzip(file.bytes, input.format.toUpperCase());
  return result(file, output, file.bytes);
});

export const splitPackageReader = defineHandler("splitpackages", [
  format("Android App Bundle (XAPK)", "xapk", "xapk", "application/vnd.android.xapk", "archive", "from"),
  format("Android Split Packages (APKS)", "apks", "apks", "application/vnd.android.apks", "archive", "from"),
  format("Android Split Packages (APKM)", "apkm", "apkm", "application/vnd.android.apkm", "archive", "from"),
  format("Android Package Archive", "apk", "apk", "application/vnd.android.package-archive", "archive", "to")
], async (file, input) => {
  checkZip(file, input.format.toUpperCase());
  const archive = await unzip(file.bytes, input.format.toUpperCase()), apks = archive.names.filter(n => /\.apk$/i.test(n));
  if (!apks.length) throw new Error("There is no APK inside this file.");
  // The app itself first, then its parts for languages, screens and processors
  const part = (name: string) => /(^|\/)(split_)?config\./i.test(name) || /(^|\/)split_/i.test(name) ? 1 : 0;
  const out: FileData[] = [];
  for (const name of apks.sort((a, b) => part(a) - part(b))) out.push({ name: apks.length === 1 ? `${getBaseName(file.name)}.apk` : name.split("/").pop()!, bytes: await archive.read(name) });
  return out;
});

export const packageWriter = defineHandler("packagewriter", [
  CommonFormats.ZIP.builder("zip").allowFrom(), ...minecraft.map(([id, name]) => format(name, id, id, `application/x-${id}`, "archive", "to"))
], async (file, _input, output) => {
  const archive = await unzip(file.bytes, "ZIP"), names = archive.names, wanted = output.internal === "mcworld" ? "level.dat" : "manifest.json";
  // An add-on holds several packs, in folders or as .mcpack files
  if (output.internal === "mcaddon") {
    if (!names.some(n => /(^|\/)manifest\.json$|\.mcpack$/i.test(n))) throw new Error("This ZIP file has no Minecraft Bedrock pack in it (no manifest.json).");
    return result(file, output, file.bytes);
  }
  const main = names.filter(n => n.split("/").pop() === wanted).sort((a, b) => a.length - b.length)[0];
  if (!main) throw new Error(`This ZIP file has no ${output.internal === "mcworld" ? "Minecraft world" : "Minecraft Bedrock pack"} in it (no ${wanted}).`);
  const folder = main.slice(0, -wanted.length);
  if (output.internal === "mcworld" && names.some(n => n.startsWith(`${folder}region/`))) throw new Error("This is a Java Edition world. Bedrock Edition can't open it, even inside a .mcworld file.");
  // The game wants the files at the top, not in a folder
  if (!folder) return result(file, output, file.bytes);
  const inside: FileData[] = [];
  for (const name of names) if (name.startsWith(folder)) inside.push({ name: name.slice(folder.length), bytes: await archive.read(name) });
  return result(file, output, await zip(inside));
});

export const lottieReader = defineHandler("dotlottie", [
  format("dotLottie Animation", "lottie", "lottie", "application/zip+dotlottie", ["image", "vector"], "from"), CommonFormats.JSON.builder("json").allowTo()
], async file => {
  // Some tools use this extension for plain Lottie JSON
  if (file.bytes[0] === 0x7b) return { name: `${getBaseName(file.name)}.json`, bytes: file.bytes };
  checkZip(file, "dotLottie");
  const archive = await unzip(file.bytes, "dotLottie"), found = archive.names.filter(n => /^(animations|a)\/[^/]+\.json$/i.test(n)), out: FileData[] = [];
  if (!found.length) throw new Error("There is no animation inside this file.");
  for (const name of found) out.push({ name: found.length === 1 ? `${getBaseName(file.name)}.json` : name.split("/").pop()!, bytes: await archive.read(name) });
  return out;
});
