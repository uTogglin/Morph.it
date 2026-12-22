import type { FileData } from "../FormatHandler.js";
import { removeBackgroundLocally } from "../bg-removal.ts";
import { settings } from "../settings/store.ts";
import { resizeToMatch, transcodeImage } from "./images.ts";
import { alphaExts, bgRemovalExts, stripImageMetadata } from "./metadata.ts";

/** Remove background via remove.bg API */
export async function removeBgViaApi(fileBytes: Uint8Array, ext: string, signal?: AbortSignal): Promise<Uint8Array> {
  if (!settings.bgApiKey) throw new Error("No remove.bg API key provided. Add your key in the settings, under Images.");
  const sendBytes = settings.privacy ? await stripImageMetadata(fileBytes, ext) : fileBytes;
  const fileName = settings.privacy ? crypto.randomUUID().substring(0, 8) + "." + ext : "image." + ext;
  const formData = new FormData();
  formData.append("image_file", new Blob([sendBytes as BlobPart], { type: "image/" + ext }), fileName);
  formData.append("size", "auto");
  const resp = await fetch("https://api.remove.bg/v1.0/removebg", {
    method: "POST",
    headers: { "X-Api-Key": settings.bgApiKey },
    body: formData,
    referrerPolicy: "no-referrer",
    signal,
  });
  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`remove.bg API error (${resp.status}): ${errText}`);
  }
  return new Uint8Array(await resp.arrayBuffer());
}

/** MIME types of image extensions whose name differs from the subtype */
const imageMimeSubtypes: Record<string, string> = { jpg: "jpeg", tif: "tiff" };

/** Remove background on this device. Returns PNG bytes. */
export async function removeBgLocal(f: FileData, ext: string, onProgress?: (msg: string) => void): Promise<Uint8Array> {
  let { bytes } = f;
  let mime = "image/" + (imageMimeSubtypes[ext] ?? ext);
  if (mime === "image/tiff") {
    // Most browsers can't decode TIFF
    bytes = await transcodeImage(bytes, "png");
    mime = "image/png";
  }
  return removeBackgroundLocally(bytes, mime, { model: settings.bgModel, keepGraphics: settings.bgCorrection, onProgress });
}

/** Give a PNG cutout the extension's real encoding, or fall back to a .png name */
async function finishCutout(png: Uint8Array, name: string, ext: string): Promise<FileData> {
  if (ext === "png") return { name, bytes: png };
  if (alphaExts.has(ext)) {
    try {
      return { name, bytes: await transcodeImage(png, ext) };
    } catch (e) {
      console.warn(`Could not encode the cutout as .${ext}; saving PNG instead.`, e);
    }
  }
  return { name: name.replace(/\.[^.]+$/, "") + ".png", bytes: png };
}

/** Apply background removal to image files if the toggle is on */
export async function applyBgRemoval(files: FileData[]): Promise<FileData[]> {
  if (!settings.removeBg) return files;
  const eligible = files.filter(f => {
    const ext = f.name.split(".").pop()?.toLowerCase() ?? "";
    return bgRemovalExts.has(ext);
  });
  if (eligible.length === 0) return files;

  const isApi = settings.bgMode === "api";
  window.showPopup(
    `<h2>Removing background...</h2>` +
    `<p>${isApi ? "Sending" : "Processing"} ${eligible.length} image${eligible.length !== 1 ? "s" : ""}${isApi ? " to remove.bg" : ". This may take a moment on first run"}.</p>` +
    `<p id="bg-progress"></p>`
  );
  let done = 0;
  const showProgress = (msg: string) => {
    const el = document.querySelector("#bg-progress");
    if (el) el.textContent = eligible.length > 1 ? `Image ${done + 1} of ${eligible.length}: ${msg}` : msg;
  };
  await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

  const result: FileData[] = [];
  const failures: string[] = [];
  for (const f of files) {
    const ext = f.name.split(".").pop()?.toLowerCase() ?? "";
    if (!bgRemovalExts.has(ext)) {
      result.push(f);
      continue;
    }

    try {
      let outBytes = isApi
        ? await removeBgViaApi(f.bytes, ext)
        : await removeBgLocal(f, ext, showProgress);
      // Auto-resize remove.bg API output back to original dimensions
      if (isApi) outBytes = await resizeToMatch(outBytes, f.bytes);
      result.push(await finishCutout(outBytes, f.name, ext));
    } catch (e: any) {
      // One bad file must not discard the finished ones; keep it as it was.
      if (eligible.length === 1) throw e;
      console.error(`Background removal failed for "${f.name}":`, e);
      failures.push(`${f.name}: ${e?.message || e}`);
      result.push(f);
    }
    done++;
  }
  // Nothing succeeded (e.g. missing API key): fail the whole job as one error
  if (failures.length === eligible.length) throw new Error(`Background removal failed.\n${failures.join("\n")}`);
  if (failures.length > 0) {
    alert(`These images were kept with their background:\n${failures.join("\n")}`);
  }
  return result;
}
