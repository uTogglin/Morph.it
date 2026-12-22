import type { FileData } from "../../FormatHandler.js";
import { state } from "../../app/state.ts";
import { removeBackgroundLocally } from "../../bg-removal.ts";
import { removeBgLocal, removeBgViaApi } from "../../media/background.ts";
import { applyGaussianBlur, runInpainting } from "../../media/inpaint.ts";
import { generateImageViaOpenRouter } from "../../media/openrouter.ts";
import { createImageEditor } from "../../photocraft-editor.ts";
import { settings } from "../../settings/store.ts";

const ui = {
  imgDropZone: document.querySelector("#img-drop-zone") as HTMLDivElement,
  imgFrame: document.querySelector("#minipaint-frame") as HTMLIFrameElement,
  imgEditorContainer: document.querySelector("#img-editor-container") as HTMLDivElement,
  imgFileInput: document.querySelector("#img-file-input") as HTMLInputElement,
};

/** Image tools state */
let imgToolFiles: File[] = [];
let imgActiveIndex: number = 0;
let imgProcessedData: Map<number, FileData> = new Map();
let imgOriginalUrls: Map<number, string> = new Map();
let imgProcessedUrls: Map<number, string> = new Map();
let imgShowAfter: boolean = false;
let miniPaintReady: boolean = false;

const IMAGE_TOOL_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp", "tiff", "tif", "avif", "ico", "heif", "heic"]);

// ── miniPaint Bridge ─────────────────────────────────────────────────────────

/** Wait for miniPaint iframe to fully load and expose its API */
function waitForMiniPaint(): Promise<void> {
  return new Promise((resolve) => {
    if (miniPaintReady) { resolve(); return; }
    const frame = ui.imgFrame;
    if (!frame) { resolve(); return; }
    const check = () => {
      try {
        const win = frame.contentWindow as any;
        if (win && win.Layers && win.FileOpen) {
          miniPaintReady = true;
          resolve();
          return;
        }
      } catch {}
      setTimeout(check, 100);
    };
    frame.addEventListener("load", () => setTimeout(check, 200), { once: true });
    // If already loaded, check immediately
    check();
  });
}

/** Sync miniPaint theme with the host page */
export function applyMiniPaintTheme() {
  try {
    const frame = ui.imgFrame;
    if (!frame || !miniPaintReady) return;
    const body = frame.contentDocument?.body;
    if (!body) return;
    const hostTheme = document.documentElement.getAttribute("data-theme");
    body.classList.toggle("theme-light", hostTheme === "light");
  } catch {}
}

/** Load an image file into miniPaint as a new layer */
async function loadImageIntoMiniPaint(file: File): Promise<void> {
  await waitForMiniPaint();
  const win = ui.imgFrame.contentWindow as any;
  if (!win?.Layers) return;

  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const layer = {
        name: file.name,
        type: "image",
        data: img,
        width: img.naturalWidth || img.width,
        height: img.naturalHeight || img.height,
        width_original: img.naturalWidth || img.width,
        height_original: img.naturalHeight || img.height,
      };
      // Keep the blob URL: miniPaint reads the image's src again (undo, copy, save)
      win.Layers.insert(layer);
      resolve();
    };
    img.onerror = () => { URL.revokeObjectURL(img.src); resolve(); };
    img.src = URL.createObjectURL(file);
  });
}

/** Load processed bytes back into miniPaint as a new layer */
async function loadBytesIntoMiniPaint(bytes: Uint8Array, name: string): Promise<void> {
  if (!miniPaintReady) return;
  const win = ui.imgFrame.contentWindow as any;
  if (!win?.Layers) return;

  return new Promise((resolve) => {
    const blob = new Blob([bytes as BlobPart], { type: "image/png" });
    const img = new Image();
    img.onload = () => {
      const layer = {
        name: name,
        type: "image",
        data: img,
        width: img.naturalWidth || img.width,
        height: img.naturalHeight || img.height,
        width_original: img.naturalWidth || img.width,
        height_original: img.naturalHeight || img.height,
      };
      // Keep the blob URL: miniPaint reads the image's src again (undo, copy, save)
      win.Layers.insert(layer);
      resolve();
    };
    img.onerror = () => { URL.revokeObjectURL(img.src); resolve(); };
    img.src = URL.createObjectURL(blob);
  });
}

/** Get composited image from all miniPaint layers as PNG bytes */
async function getImageFromMiniPaint(): Promise<Uint8Array | null> {
  if (!miniPaintReady) return null;
  const win = ui.imgFrame.contentWindow as any;
  if (!win?.Layers) return null;

  const dim = win.Layers.get_dimensions();
  const tempCanvas = document.createElement("canvas");
  tempCanvas.width = dim.width;
  tempCanvas.height = dim.height;
  const ctx = tempCanvas.getContext("2d")!;
  win.Layers.convert_layers_to_canvas(ctx);

  // Convert canvas to PNG bytes via toBlob (avoids base64 round-trip)
  const blob = await new Promise<Blob>((resolve, reject) => {
    tempCanvas.toBlob(b => b ? resolve(b) : reject(new Error("Canvas export failed")), "image/png");
  });
  return new Uint8Array(await blob.arrayBuffer());
}

/** Extract the "Mask" layer as ImageData for inpainting, or null if none exists */
function getMaskFromMiniPaint(): ImageData | null {
  if (!miniPaintReady) return null;
  const win = ui.imgFrame.contentWindow as any;
  if (!win?.Layers) return null;

  // Find layer named "Mask" (case-insensitive) — try multiple API paths
  const layers: any[] = win.Layers.get_layers?.() ?? win.config?.layers ?? win.Layers?.layers ?? [];
  const maskLayer = layers.find((l: any) => l.name?.toLowerCase() === "mask" && l.type === "image");
  if (!maskLayer) return null;

  // Render just this layer to a canvas
  const dim = win.Layers.get_dimensions();
  const tempCanvas = document.createElement("canvas");
  tempCanvas.width = dim.width;
  tempCanvas.height = dim.height;
  const ctx = tempCanvas.getContext("2d")!;

  // Draw the mask layer's data
  if (maskLayer.data instanceof HTMLCanvasElement || maskLayer.data instanceof HTMLImageElement) {
    ctx.drawImage(maskLayer.data, maskLayer.x || 0, maskLayer.y || 0, maskLayer.width, maskLayer.height);
  } else if (maskLayer.link) {
    // Try canvas reference
    const layerCanvas = maskLayer.link;
    if (layerCanvas instanceof HTMLCanvasElement) {
      ctx.drawImage(layerCanvas, maskLayer.x || 0, maskLayer.y || 0, maskLayer.width, maskLayer.height);
    }
  }

  return ctx.getImageData(0, 0, dim.width, dim.height);
}

/** Show the miniPaint editor, hide drop zone */
function showMiniPaintEditor() {
  ui.imgDropZone?.classList.add("hidden");
  ui.imgFrame?.classList.remove("hidden");
}

/** Reset image tools state — show drop zone, reload iframe */
export function imgResetState() {
  if (document.fullscreenElement) document.exitFullscreen();
  for (const url of imgOriginalUrls.values()) URL.revokeObjectURL(url);
  for (const url of imgProcessedUrls.values()) URL.revokeObjectURL(url);
  imgToolFiles = [];
  imgActiveIndex = 0;
  imgProcessedData.clear();
  imgOriginalUrls.clear();
  imgProcessedUrls.clear();
  imgShowAfter = false;
  miniPaintReady = false;
  imageEditor.close();
  // Show drop zone, hide editor
  ui.imgDropZone?.classList.remove("hidden");
  ui.imgFrame?.classList.add("hidden");
  // Reset iframe
  if (ui.imgFrame) ui.imgFrame.removeAttribute("src");
}

/** Load files into the image tools — opens the full editor, or miniPaint where that can't run */
export function imgLoadFiles(files: File[]) {
  const imageFiles = files.filter(f =>
    f.type.startsWith("image/") || IMAGE_TOOL_EXTS.has(f.name.split(".").pop()?.toLowerCase() ?? "") || imageEditor.accepts(f.name)
  );
  if (imageFiles.length === 0) return;

  imgToolFiles = imageFiles;
  state.selectedFiles = imgToolFiles;
  state.allUploadedFiles = imgToolFiles;
  ui.imgDropZone?.classList.add("hidden");
  imageEditor.open(imageFiles);
}

/** Full image editor (src/photocraft-editor.ts); it opens miniPaint itself when it can't run */
export const imageEditor = createImageEditor({
  container: ui.imgEditorContainer,
  tools: {
    removeBackground: (png, model, onProgress) => settings.bgMode === "api"
      ? removeBgViaApi(png, "png")
      : removeBackgroundLocally(png, "image/png", { model, keepGraphics: settings.bgCorrection, onProgress }),
    inpaint: (png, mask) => {
      if (settings.inpaintFeather) applyGaussianBlur(mask, mask.width, mask.height, 3);
      return runInpainting(png, "png", mask);
    },
    generate: generateImageViaOpenRouter,
  },
  openClassic: openInMiniPaint,
  closeClassic: () => {
    miniPaintReady = false;
    ui.imgFrame?.classList.add("hidden");
    ui.imgFrame?.removeAttribute("src");
  },
  classicImage: getImageFromMiniPaint,
});

function openInMiniPaint(imageFiles: File[]) {

  // Lazy-load miniPaint iframe
  if (ui.imgFrame && !ui.imgFrame.src?.includes("minipaint")) {
    ui.imgFrame.src = "/minipaint/index.html";
  }
  showMiniPaintEditor();
  applyMiniPaintTheme();

  // Load first image into editor once ready
  (async () => {
    await waitForMiniPaint();
    applyMiniPaintTheme();
    for (const file of imageFiles) {
      await loadImageIntoMiniPaint(file);
    }
  })();
}

// Drop zone click → trigger file input
ui.imgDropZone?.addEventListener("click", () => ui.imgFileInput?.click());
// Drop zone drag-and-drop
ui.imgDropZone?.addEventListener("dragover", (e) => e.preventDefault());
ui.imgDropZone?.addEventListener("drop", (e) => {
  e.preventDefault();
  e.stopPropagation();
  if (e.dataTransfer?.files) imgLoadFiles(Array.from(e.dataTransfer.files));
});

// File input change handler
ui.imgFileInput?.addEventListener("change", () => {
  const files = ui.imgFileInput.files;
  if (files && files.length > 0) {
    imgLoadFiles(Array.from(files));
    ui.imgFileInput.value = "";
  }
});

// Bridge: iframe inpaint tool → parent runInpainting() → iframe result
window.addEventListener("message", async (e) => {
  if (e.origin !== window.location.origin) return;
  if (e.data?.type !== "inpaint-request") return;
  const iframe = ui.imgFrame;
  if (!iframe?.contentWindow) return;

  try {
    const { image, mask, width, height, model } = e.data;
    const imageBytes = new Uint8Array(image as ArrayBuffer);
    const maskImageData = new ImageData(new Uint8ClampedArray(mask as ArrayBuffer), width, height);

    if (settings.inpaintFeather) applyGaussianBlur(maskImageData, width, height, 3);

    const resultBytes = await runInpainting(imageBytes, "png", maskImageData, model === "lama" || model === "migan" ? model : settings.inpaintModel);

    const resultBuf = resultBytes.buffer.slice(
      resultBytes.byteOffset,
      resultBytes.byteOffset + resultBytes.byteLength
    );
    iframe.contentWindow.postMessage({
      type: "inpaint-result",
      image: resultBuf,
    }, "*", [resultBuf]);
  } catch (err: any) {
    iframe.contentWindow!.postMessage({
      type: "inpaint-error",
      error: err?.message || String(err),
    }, "*");
  }
});

// Bridge: iframe remove-bg tool → parent removeBgLocal/Api() → iframe result
// Calls the removal functions directly (not applyBgRemoval which shows its own popup).
window.addEventListener("message", async (e) => {
  if (e.origin !== window.location.origin) return;
  if (e.data?.type !== "removebg-request") return;
  const iframe = ui.imgFrame;
  if (!iframe?.contentWindow || e.source !== iframe.contentWindow) return;

  try {
    const imageBytes = new Uint8Array(e.data.image as ArrayBuffer);
    const f: FileData = { name: "image.png", bytes: imageBytes };

    const outBytes = settings.bgMode === "api"
      ? await removeBgViaApi(f.bytes, "png")
      : await removeBgLocal(f, "png");

    const resultBuf = outBytes.buffer.slice(
      outBytes.byteOffset,
      outBytes.byteOffset + outBytes.byteLength
    );
    iframe.contentWindow.postMessage({
      type: "removebg-result",
      image: resultBuf,
    }, "*", [resultBuf]);
  } catch (err: any) {
    iframe.contentWindow!.postMessage({
      type: "removebg-error",
      error: err?.message || String(err),
    }, "*");
  }
});

// Bridge: iframe aigen tool → parent OpenRouter API → iframe result
window.addEventListener("message", async (e) => {
  if (e.origin !== window.location.origin) return;
  if (e.data?.type !== "aigen-request") return;
  const iframe = ui.imgFrame;
  if (!iframe?.contentWindow) return;

  try {
    const { prompt, model, size, imageOnly, canvasWidth, canvasHeight, inputImage } = e.data;
    const resultBytes = await generateImageViaOpenRouter(prompt, model, size, !!imageOnly, canvasWidth || 0, canvasHeight || 0, inputImage || undefined);
    const resultBuf = resultBytes.buffer.slice(
      resultBytes.byteOffset,
      resultBytes.byteOffset + resultBytes.byteLength,
    );
    iframe.contentWindow.postMessage({
      type: "aigen-result",
      image: resultBuf,
      wasEdit: !!inputImage,
    }, "*", [resultBuf]);
  } catch (err: any) {
    iframe.contentWindow!.postMessage({
      type: "aigen-error",
      error: err?.message || String(err),
    }, "*");
  }
});

// Bridge: iframe fullscreen button → parent Fullscreen API toggle
window.addEventListener("message", (e) => {
  if (e.origin !== window.location.origin) return;
  if (e.data?.type !== "fullscreen-toggle") return;
  const container = ui.imgEditorContainer;
  if (!container) return;
  if (document.fullscreenElement) {
    document.exitFullscreen();
  } else {
    (container.requestFullscreen?.() ?? (container as any).webkitRequestFullscreen?.());
  }
});

document.addEventListener("fullscreenchange", () => {
  const isFs = !!document.fullscreenElement;
  // Notify iframe of fullscreen state change
  const iframe = ui.imgFrame;
  if (iframe?.contentWindow) {
    iframe.contentWindow.postMessage({ type: "fullscreen-changed", isFullscreen: isFs }, "*");
  }
});
