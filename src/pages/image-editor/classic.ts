/** The classic editor (miniPaint) in its frame, and the messages it exchanges with this page. */
import { removeBgLocal, removeBgViaApi } from "../../media/background.ts";
import { runInpainting } from "../../media/inpaint.ts";
import { chooseModel, chosenModel, generateImageViaOpenRouter, PICTURE_MODELS } from "../../media/openrouter.ts";
import { settings } from "../../settings/store.ts";
import { look } from "../../ui/look.ts";
import { askKey } from "../image/popups.ts";

const frame = document.getElementById("minipaint-frame") as HTMLIFrameElement;
let miniPaintReady = false;

/** Wait for miniPaint iframe to fully load and expose its API */
function waitForMiniPaint(): Promise<void> {
  return new Promise(resolve => {
    const check = () => {
      try {
        const win = frame.contentWindow as any;
        if (win?.Layers && win.FileOpen) miniPaintReady = true;
      } catch { /* still on its way */ }
      if (miniPaintReady) resolve(); else setTimeout(check, 100);
    };
    check();
  });
}

/** The colours of the site. miniPaint takes all of its own from variables. */
const COLOURS: Record<string, string> = {
  "background": "--t2", "text-color": "--ink", "text-color-muted": "--q", "link-color": "--r",
  "section-background-color": "--t1", "area-background-color": "--t2", "block-background-color": "--t1", "header-background-color": "--t1",
  "button-background-color": "--btn", "button-background-color-hover": "--btnln", "button-background-color-active": "--btnh", "button-text-color-active": "--r",
  "button-toggle-background-color": "--btnh", "button-toggle-background-color-hover": "--btnh",
  "input-background-color": "--btn", "input-background-color-hover": "--btnh", "input-text-color": "--ink", "input-border-color": "--btnln",
  "input-border-color-active": "--r", "input-group-border-color": "--ln", "menu-background-color": "--t1", "menu-text-color": "--ink",
  "menu-dropdown-hover-background-color": "--btnh", "menu-dropdown-border-color": "--btnln",
  "background-color-active": "--r", "background-color-hover": "--btnh", "text-color-active": "--on", "border-color": "--btnln",
  "scrollbar-track-color": "--t1", "scrollbar-thumb-color": "--btnln",
};
/** Pictures it draws in one colour: the tool in use was black on black, others white on white */
const PICTURES = `
  #tools_container .active::after { filter: var(--menu-icons-filter) !important; }
  svg:is([stroke="#ccc"], [stroke="#c8c8c8"], [stroke="#888"]) { stroke: var(--q); }
  body.theme-light .ui_toggle_button::before { background-color: var(--q); }
  body.theme-light #tools_container :is([class*="-tool-btn"], button svg) { filter: brightness(.4); }`;
/** Its last stylesheet also writes colours out. They are exchanged once for each time it opens. */
let written = false;
const COLOUR = /rgba?\((\d+), (\d+), (\d+)(?:, ([\d.]+))?\)/g;

function findWritten(page: Document) {
  const found: [style: CSSStyleDeclaration, property: string, value: string, onAccent: boolean][] = [];
  const walk = (rules: CSSRuleList) => {
    for (const rule of rules) {
      if ("cssRules" in rule) walk(rule.cssRules as CSSRuleList);
      const { style } = rule as CSSStyleRule;
      const onAccent = /rgb\((124, 58, 237|90, 75, 214|125, 111, 240)\)/.test(style?.backgroundColor ?? "");
      for (const property of style ?? []) {
        const value = style.getPropertyValue(property);
        if (!property.startsWith("--") && value.search(COLOUR) >= 0) found.push([style, property, value, onAccent]);
      }
    }
  };
  walk([...page.styleSheets].at(-1)!.cssRules);
  return found;
}

/** Ours for one of its greys and purples, by what it is used for */
function ours(property: string, onAccent: boolean, [r, g, b]: number[]): string {
  if (Math.max(r, g, b) - Math.min(r, g, b) > 12) {
    if (b !== Math.max(r, g, b) || r < 50) return ""; // green, red and blue buttons mean something
    return b < 120 ? "color-mix(in srgb, var(--r) 22%, var(--btn))" : "var(--r)";
  }
  if (property === "color" || property === "fill") return onAccent && r > 200 ? "var(--on)" : r > 190 ? "var(--ink)" : r > 90 ? "var(--q)" : "var(--pen)";
  if (/border|outline/.test(property)) return r < 45 ? "var(--ln)" : "var(--btnln)";
  return r > 200 ? "var(--lit)" : r > 90 ? "var(--pen)" : r > 65 ? "var(--btnh)" : r > 48 ? "var(--btn)" : r > 27 ? "var(--t1)" : "var(--t2)";
}

function dress() {
  const page = miniPaintReady ? frame.contentDocument : null;
  if (!page) return;
  const css = getComputedStyle(document.documentElement), root = page.documentElement.style;
  page.body.classList.toggle("theme-light", look.theme === "light");
  for (const name of ["--t1", "--t2", "--ink", "--q", "--ln", "--pen", "--btn", "--btnh", "--btnln", "--lit", "--r", "--on"]) root.setProperty(name, css.getPropertyValue(name));
  for (const [theirs, mine] of Object.entries(COLOURS)) page.body.style.setProperty(`--${theirs}`, `var(${mine})`, "important");
  if (written) return;
  written = true;
  for (const [style, property, value, onAccent] of findWritten(page)) {
    style.setProperty(property, value.replace(COLOUR, (all, r, g, b, a) => a !== undefined ? all : ours(property, onAccent, [+r, +g, +b]) || all), style.getPropertyPriority(property));
  }
  page.head.append(Object.assign(page.createElement("style"), { textContent: PICTURES }));
}
look.onChange(dress);

/** Load an image file into miniPaint as a new layer */
async function loadImageIntoMiniPaint(file: File): Promise<void> {
  await waitForMiniPaint();
  const win = frame.contentWindow as any;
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

/** Get composited image from all miniPaint layers as PNG bytes */
export async function classicImage(): Promise<Uint8Array | null> {
  if (!miniPaintReady) return null;
  const win = frame.contentWindow as any;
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

/** Opens pictures, each as a layer */
export async function openClassic(files: File[]) {
  if (!frame.src.includes("minipaint")) frame.src = "/minipaint/index.html";
  frame.hidden = false;
  await waitForMiniPaint();
  dress();
  for (const file of files) await loadImageIntoMiniPaint(file);
}

export function closeClassic() {
  miniPaintReady = false;
  written = false;
  frame.hidden = true;
  frame.removeAttribute("src");
}

// Bridge: iframe inpaint tool → parent runInpainting() → iframe result
window.addEventListener("message", async (e) => {
  if (e.origin !== window.location.origin) return;
  if (e.data?.type !== "inpaint-request") return;
  const iframe = frame;
  if (!iframe?.contentWindow) return;

  try {
    const { image, mask, width, height, model } = e.data;
    const imageBytes = new Uint8Array(image as ArrayBuffer);
    const maskImageData = new ImageData(new Uint8ClampedArray(mask as ArrayBuffer), width, height);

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
  const iframe = frame;
  if (!iframe?.contentWindow || e.source !== iframe.contentWindow) return;

  try {
    const imageBytes = new Uint8Array(e.data.image as ArrayBuffer);
    
    const outBytes = settings.bgMode === "api"
      ? await removeBgViaApi(imageBytes, "png")
      : await removeBgLocal({ name: "image.png", bytes: imageBytes }, "png");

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

// The models it offers, asked for each time its AI dialog opens
window.addEventListener("message", e => {
  if (e.origin !== window.location.origin || e.data?.type !== "aigen-models-wanted" || e.source !== frame.contentWindow) return;
  frame.contentWindow!.postMessage({ type: "aigen-models", models: PICTURE_MODELS.map(({ id, label, edits }) => ({ id, label, edits })), chosen: chosenModel() }, window.location.origin);
});

// Bridge: iframe aigen tool → parent OpenRouter API → iframe result
window.addEventListener("message", async (e) => {
  if (e.origin !== window.location.origin) return;
  if (e.data?.type !== "aigen-request") return;
  const iframe = frame;
  if (!iframe?.contentWindow) return;

  try {
    if (!settings.openrouterKey) await askKey("openrouterKey");
    const { prompt, model, size, imageOnly, canvasWidth, canvasHeight, inputImage } = e.data;
    chooseModel(model);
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
  const container = document.getElementById("img-editor-container");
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
  const iframe = frame;
  if (iframe?.contentWindow) {
    iframe.contentWindow.postMessage({ type: "fullscreen-changed", isFullscreen: isFs }, "*");
  }
});
