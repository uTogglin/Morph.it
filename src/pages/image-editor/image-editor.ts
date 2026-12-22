/** The page around the full image editor: starting, the bar above it, saving, and the way back to the quick tools. */
import { formatFileSize, triggerDownload } from "../../app/files.ts";
import { saveRecentFile } from "../../app/recent.ts";
import { openTool } from "../../app/shell.ts";
import { removeBackgroundLocally } from "../../bg-removal.ts";
import { removeBgViaApi } from "../../media/background.ts";
import { openPicture, resizePicture, savePicture, transcodeImage } from "../../media/images.ts";
import { runInpainting } from "../../media/inpaint.ts";
import { generateImageViaOpenRouter } from "../../media/openrouter.ts";
import { createImageEditor, type EditorState } from "../../photocraft-editor.ts";
import { settings } from "../../settings/store.ts";
import { choice, dropdown, initStart, note } from "../../ui/kit.ts";
import { handover } from "../image/handover.ts";
import { askKey, askWhat, popup } from "../image/popups.ts";
import { classicImage, closeClassic, openClassic } from "./classic.ts";
import { icon } from "./icons.ts";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(`img-${id}`) as T;
const page = document.getElementById("image-page")!, container = $("editor-container"), bar = $("bar");
const IMAGE_TOOL_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp", "tiff", "tif", "avif", "ico", "heif", "heic", "svg"]);

let state: EditorState = { mode: "closed", dirty: false, documents: 0, name: "", width: 0, height: 0 };
/** Something was changed since the picture came from the quick tools */
let touched = false;
/** On the way to the quick tools, where everything is taken along or was given up */
let leaving = false;

const megabytes = (loaded: number, total: number) => `${Math.round(loaded / 1048576)} of ${Math.round(total / 1048576)} MB`;

export const imageEditor = createImageEditor({
  container,
  tools: {
    removeBackground: (png, model, onProgress, signal) => settings.bgMode === "api"
      ? removeBgViaApi(png, "png", signal)
      : removeBackgroundLocally(png, "image/png", {
        model, keepGraphics: settings.bgCorrection, signal,
        onProgress: (text, part, bytes) => onProgress(bytes ? `Downloading the background tool: ${megabytes(bytes.loaded, bytes.total)}` : text, part),
      }),
    inpaint: (png, mask, onProgress, signal) => runInpainting(png, "png", mask, settings.inpaintModel, {
      signal, onProgress: bytes => bytes?.total ? onProgress(`Downloading the tool: ${megabytes(bytes.loaded, bytes.total)}`, bytes.loaded / bytes.total) : onProgress("Filling the gap…"),
    }),
    async generate(...request) {
      if (!settings.openrouterKey) await askKey("openrouterKey");
      return generateImageViaOpenRouter(...request);
    },
  },
  openClassic: files => void openClassic(files),
  closeClassic,
  classicImage,
  onState(now) {
    state = now;
    if (now.mode === "full" && now.dirty) touched = true;
    const open = now.mode !== "closed", full = now.mode === "full";
    $("empty").hidden = open;
    container.hidden = !open;
    page.dataset.editor = now.mode;
    $("name").textContent = full ? now.name : now.mode === "classic" ? "Classic editor" : "";
    $("saved").textContent = full && now.dirty ? "Not saved" : "";
    for (const what of ["undo", "redo"]) bar.querySelector<HTMLElement>(`[data-do=${what}]`)!.hidden = !full;
    for (const what of ["save", "full", "more"]) bar.querySelector<HTMLElement>(`[data-do=${what}]`)!.hidden = now.mode === "loading";
    bar.querySelector<HTMLButtonElement>("[data-do=save]")!.disabled = full && !now.documents;
    showChoice();
  },
});

/** The start page tells what it opens with */
function showChoice() {
  const full = imageEditor.isFull;
  $("which").textContent = full ? "Use the classic editor" : "Use the full editor";
  $("which").hidden = !imageEditor.canBeFull();
  $("psd").hidden = $("ask").hidden = !full;
}

export function openFiles(files: File[]) {
  const pictures = files.filter(f => f.type.startsWith("image/") || IMAGE_TOOL_EXTS.has(f.name.split(".").pop()?.toLowerCase() ?? "") || imageEditor.accepts(f.name));
  if (!pictures.length) {
    if (files.length) say(`${files[0].name} is not a picture${/\.ps[db]$/i.test(files[0].name) ? " this editor can open. The full editor can" : ""}.`);
    return;
  }
  say("");
  imageEditor.open(pictures, { tool: handover.tool });
  handover.tool = null;
}

function say(text: string) {
  if (state.mode !== "closed") return imageEditor.say(text);
  $("empty").querySelector(".note")?.remove();
  if (text) $("empty").querySelector(".ways")!.prepend(note(text, { bad: true }));
}

/** An empty canvas. The classic editor gets a white picture of that size. */
async function newCanvas(size: string) {
  if (size === "ask") return imageEditor.open([], { canvas: "ask" });
  const [width, height] = size.split("x").map(Number);
  if (imageEditor.isFull) return imageEditor.open([], { canvas: { width, height } });
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, width, height);
  canvas.toBlob(blob => { if (blob) imageEditor.open([new File([blob], "canvas.png", { type: "image/png" })]); }, "image/png");
}

// ── Back to the quick tools ──
async function goBack() {
  const { from } = handover;
  if (from && state.mode !== "loading" && (touched || state.mode === "classic")) {
    const answer = await askWhat("Back to the quick tools", "Your changes can come along as one flat picture. Layers stay behind: save a PSD first if you want to keep them.",
      [["leave", "Leave them"], ["take", "Take them along"]]);
    if (!answer) return;
    if (answer === "take") {
      try {
        handover.back = { id: from.id, file: new Blob([await imageEditor.exported("png") as BlobPart], { type: "image/png" }) };
      } catch (err) {
        return say(`The picture could not be taken along: ${(err as Error).message}`);
      }
    }
    leaving = true;
  }
  await openTool("quick-image");
  leaving = false;
}

// ── Saving ──
const FORMATS = {
  png: ["PNG", "One flat picture, sharp, see-through areas kept", "image/png"],
  psd: ["PSD", "Keeps all layers, to go on later", "image/vnd.adobe.photoshop"],
  jpg: ["JPG", "Small, opens everywhere", "image/jpeg"],
  webp: ["WebP", "Smallest, for websites", "image/webp"],
  tiff: ["TIFF", "Full quality for printing", "image/tiff"],
} as const;
type Format = keyof typeof FORMATS;
let format: Format = "png";

async function save() {
  const full = state.mode === "full", formats = (Object.keys(FORMATS) as Format[]).filter(f => full || f !== "psd");
  if (!formats.includes(format)) format = "png";
  // miniPaint tells its size only with the picture
  const size = full ? state : await classicImage().then(png => png && openPicture(new Blob([png as BlobPart], { type: "image/png" }))).catch(() => null);
  if (!size) return say("There is no picture open.");
  const { width, height } = size;
  let scale = "1", what: "png" | "layer" = "png";
  const list = choice({ label: "Format", look: "list", value: format, options: formats.map(f => [f, FORMATS[f][0], FORMATS[f][1]] as const), onChange(v) { format = v; show(); } });
  const sizes = dropdown({ label: "Size", value: scale, onChange: v => { scale = v; },
    options: ([["1", 1], ["0.5", .5], ["0.25", .25]] as const).map(([v, n]) => [v, `${Math.max(1, Math.round(width * n))} × ${Math.max(1, Math.round(height * n))}`] as const) });
  const whats = dropdown({ label: "What to save", value: what, options: [["png", "Whole picture"], ["layer", "Chosen layer"]], onChange: v => { what = v as typeof what; sizes.select.disabled = v === "layer"; if (v === "layer") sizes.set(scale = "1"); } });
  const it = popup(`<h2>Save picture</h2><div class="list"></div><div class="two"><div><div class="lbl">Size</div></div><div><div class="lbl">What to save</div></div></div><div class="why"></div>
    <div class="acts"><button class="st-b" data-close>Cancel</button><button class="go"></button></div>`);
  it.el.querySelector(".list")!.replaceWith(list.el);
  const [left, right] = it.el.querySelectorAll<HTMLElement>(".two>div"), button = it.el.querySelector<HTMLButtonElement>(".go")!;
  left.append(sizes.el);
  right.append(whats.el);
  right.hidden = !full;
  const show = () => {
    button.textContent = `Save as ${FORMATS[format][0]}`;
    it.el.querySelector<HTMLElement>(".two")!.hidden = format === "psd";
  };
  show();
  button.addEventListener("click", async () => {
    button.disabled = true;
    button.textContent = "Saving";
    try {
      const type = FORMATS[format][2], ending = format;
      let file = new Blob([await imageEditor.exported(ending === "psd" ? "psd" : what) as BlobPart], { type: ending === "psd" ? type : "image/png" });
      if (ending !== "psd") {
        if (scale !== "1") file = await resizePicture(file, "png", Math.max(1, Math.round(width * +scale)), Math.max(1, Math.round(height * +scale)));
        if (ending === "tiff") file = new Blob([await transcodeImage(new Uint8Array(await file.arrayBuffer()), "tiff") as BlobPart], { type });
        else if (ending !== "png") file = await savePicture(file, type);
      }
      const name = `${(full ? state.name : handover.from?.name ?? "").replace(/\.[^.]+$/, "") || "picture"}.${ending}`;
      const url = URL.createObjectURL(file);
      triggerDownload(url, name);
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      saveRecentFile(name, "image");
      it.close();
      $("saved").textContent = `Saved, ${formatFileSize(file.size)}`;
    } catch (err) {
      console.error("[Image editor] Saving:", err);
      it.el.querySelector(".why")!.replaceChildren(note(`It could not be saved. ${(err as Error).message}`, { bad: true }));
      button.disabled = false;
      show();
    }
  });
}

function more() {
  const full = state.mode === "full";
  const it = popup(`<h2>Image editor</h2><div class="next"><button class="st-b" data-more="open">${icon("folder")}<b>Open another picture</b></button>
    ${full ? `<button class="st-b" data-more="psd">${icon("compress")}<b>Save with all layers, as PSD</b></button>` : ""}
    ${imageEditor.canBeFull() ? `<button class="st-b" data-more="switch">${icon("convert")}<b>${full ? "Use the classic editor" : "Use the full editor"}</b></button>` : ""}
    <button class="st-b" data-more="back">${icon("back")}<b>Back to the quick tools</b></button></div><div class="acts"><button class="st-b" data-close>Close</button></div>`);
  it.el.addEventListener("click", e => {
    const what = (e.target as HTMLElement).closest<HTMLElement>("[data-more]")?.dataset.more;
    if (!what) return;
    it.close();
    if (what === "open") $<HTMLInputElement>("file-input").click();
    else if (what === "psd") { format = "psd"; void save(); }
    else if (what === "switch") void imageEditor.switchEditor();
    else void goBack();
  });
}

const DO: Record<string, () => void> = {
  back: () => void goBack(), save: () => void save(), more,
  undo: () => void imageEditor.run("edit.undo").catch(() => {}),
  redo: () => void imageEditor.run("edit.redo").catch(() => {}),
  full() { if (document.fullscreenElement) void document.exitFullscreen(); else void container.requestFullscreen?.(); },
};
bar.addEventListener("click", e => { const what = (e.target as HTMLElement).closest<HTMLElement>("[data-do]")?.dataset.do; if (what) DO[what](); });
$("empty").addEventListener("click", e => {
  const canvas = (e.target as HTMLElement).closest<HTMLElement>("[data-canvas]")?.dataset.canvas;
  if (canvas) void newCanvas(canvas);
});
$("which").addEventListener("click", () => void imageEditor.switchEditor().then(showChoice));
initStart($("start"), { input: $<HTMLInputElement>("file-input"), onFiles: openFiles });
showChoice();

export const mayLeave = () => leaving || imageEditor.mayLeave();

export function onHide() {
  if (document.fullscreenElement) void document.exitFullscreen();
  touched = false;
  closeClassic();
  imageEditor.close();
}
