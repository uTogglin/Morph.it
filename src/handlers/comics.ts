// file: comics.ts

import type { FileData, FileFormat, FormatHandler } from "../FormatHandler.ts";
import CommonFormats from "src/CommonFormats.ts";
import JSZip from "jszip";
import { getExt } from "../utils/file-utils.ts";
import { createSevenZipArchive } from "./sevenZip.ts";
import { createTar } from "./archive.ts";

const image_list = ["png","jpg","webp","bmp","tiff","gif"];
const extension_aliases: Record<string, string> = { jpeg: "jpg", jpe: "jpg", tif: "tiff" };
const comic_list = ["cbz", "cbt", "cb7"];

class comicsHandler implements FormatHandler {

    public name: string = "comics";
    public supportedFormats?: FileFormat[];
    public ready: boolean = false;

    async init () {
        this.supportedFormats = [
            CommonFormats.PNG.supported("png", true, true),
            CommonFormats.JPEG.supported("jpg", true, true),
            CommonFormats.WEBP.supported("webp", true, true),
            CommonFormats.BMP.supported("bmp", true, true),
            CommonFormats.TIFF.supported("tiff", true, true),
            CommonFormats.GIF.supported("gif", true, true),
            
            CommonFormats.ZIP.supported("zip", true, true),
            {
                name: "Comic Book Archive (ZIP)",
                format: "cbz",
                extension: "cbz",
                mime: "application/vnd.comicbook+zip",
                from: true,
                to: true,
                internal: "cbz",
            },
            // Reading these goes through ZIP, see sevenZip.ts
            {
                name: "Comic Book Archive (TAR)",
                format: "cbt",
                extension: "cbt",
                mime: "application/vnd.comicbook+tar",
                from: false,
                to: true,
                internal: "cbt",
            },
            {
                name: "Comic Book Archive (7z)",
                format: "cb7",
                extension: "cb7",
                mime: "application/vnd.comicbook+7z",
                from: false,
                to: true,
                internal: "cb7",
            },
        ];

        this.ready = true;
    }

    async doConvert (
        inputFiles: FileData[],
        inputFormat: FileFormat,
        outputFormat: FileFormat
    ): Promise<FileData[]> {
        const outputFiles: FileData[] = [];
        
        // Some code copied from wad.ts
        if ((image_list.includes(inputFormat.internal)) && (comic_list.includes(outputFormat.internal) || outputFormat.internal === "zip")) {
            if (inputFormat.internal === "gif" && outputFormat.internal !== "zip" && inputFiles.length === 1) {
                throw new Error("User probably intends for a zip of video/gif frames; abort.");
            }
            
            const zip = new JSZip();
            
            // Determine the archive name
            const baseName = inputFiles[0].name.replace("_0."+inputFormat.extension,"."+inputFormat.extension).split(".").slice(0, -1).join(".");
        
            // Same width for every page number, so readers that sort by name keep the order
            const digits = String(inputFiles.length - 1).length;
            const pageName = (index: number) => "Page " + String(index).padStart(digits, "0") + "." + inputFormat.extension;

            if (outputFormat.internal === "cbt" || outputFormat.internal === "cb7") {
                const pages = inputFiles.map((file, i) => ({ name: pageName(i), bytes: file.bytes }));
                const bytes = outputFormat.internal === "cb7"
                    ? await createSevenZipArchive(pages)
                    : await createTar(pages);
                return [{ bytes, name: baseName + "." + outputFormat.extension }];
            }

            // Add files to archive
            for (let iterations = 0; iterations < inputFiles.length; iterations++) {
                const file = inputFiles[iterations];
                if (outputFormat.internal === "cbz") {
                    zip.file(pageName(iterations), file.bytes);
                }
                else {
                    zip.file(file.name, file.bytes);
                }
                if (iterations % 10 === 9) {
                    await new Promise(r => requestAnimationFrame(r));
                }
            }
            
            const output = await zip.generateAsync({ type: "uint8array" });
            outputFiles.push({ bytes: output, name: baseName + "." + outputFormat.extension });
        }
        // Some code copied from lzh.ts
        else if ((inputFormat.internal === "cbz" || inputFormat.internal === "zip") && (image_list.includes(outputFormat.internal))) {
            for (const file of inputFiles) {
                const zip = new JSZip();
                await zip.loadAsync(file.bytes);

                // Extract all files from ZIP
                for (const [filename, zipEntry] of Object.entries(zip.files)) {
                    if (!zipEntry.dir) {
                        const ext = getExt(filename);
                        if ((extension_aliases[ext] ?? ext) === outputFormat.extension) {
                            const data = await zipEntry.async("uint8array");
                            outputFiles.push({
                                name: filename,
                                bytes: data,
                            });
                        }
                        else if (inputFormat.internal === "cbz" && ext === "xml") {
                            // Do nothing. This is an exception to the rule.
                        }
                        else {
                            throw new Error("Archive contains multiple file types; abort.");
                        }
                    }
                }
            }
            
            // Throw error if empty
            if (outputFiles.length === 0) {
                throw new Error("No applicable files to unzip found.");
            }
        }
        else {
            throw new Error("Invalid input-output.");
        }
        
        return outputFiles;
    }
}

export default comicsHandler;