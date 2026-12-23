// The full image editor (public/photocraft, built from photocraft/) in an iframe, and the AI tools
// and fonts it asks this page for. miniPaint stays as the classic editor: for browsers and phones
// that can't run the full one, when it fails to load, and by choice.
//
// The messages are listed in photocraft/overlay/photocraft/apps/photocraft-web/src/bridge.rs.

import { chooseModel, chosenModel, PICTURE_MODELS } from "./media/openrouter.ts";
import { supported, tooSmall } from "./pages/image/handover.ts";
import { askWhat } from "./pages/image/popups.ts";
import { dressEditor } from "./photocraft-colours.ts";
import { webFamilies, webFont } from "./photocraft-fonts.ts";
import { note } from "./ui/kit.ts";
import { look } from "./ui/look.ts";

const BASE = "/photocraft/";
const CHOICE_KEY = "convert-image-editor";
const DRESSED_KEY = "convert-image-editor-look";
/** From the page being fetched to the editor drawing its first frame. */
const START_TIMEOUT_MS = 90_000;
/** Longest side of the picture sent to a prompt model. */
const MAX_PROMPT_SIDE = 2048;

type OnProgress = (text: string, fraction?: number) => void;

/** Morph.it's own AI tools, all PNG in and an encoded image out. */
export interface EditorTools {
  removeBackground(png: Uint8Array, model: "fast" | "detail", onProgress: OnProgress, signal: AbortSignal): Promise<Uint8Array>;
  inpaint(png: Uint8Array, mask: ImageData, onProgress: OnProgress, signal: AbortSignal): Promise<Uint8Array>;
  generate(prompt: string, model: string, size: string, imageOnly: boolean, w: number, h: number, input: ArrayBuffer | undefined, signal: AbortSignal): Promise<Uint8Array>;
}

export interface EditorHost {
  /** Holds the bar, the loading screen and the editor */
  container: HTMLElement;
  tools: EditorTools;
  /** Opens files in miniPaint. */
  openClassic(files: File[]): void;
  /** Hides miniPaint and drops what it has open. */
  closeClassic(): void;
  /** miniPaint's picture, when it has one. */
  classicImage(): Promise<Uint8Array | null>;
  /** Which editor is open, what is in it, and whether that is saved */
  onState(state: EditorState): void;
}
export interface EditorState {
  mode: "closed" | "loading" | "full" | "classic";
  dirty: boolean;
  documents: number;
  name: string;
  width: number;
  height: number;
}
/** An empty canvas; "ask" lets the editor ask for the size */
export type NewCanvas = { width: number; height: number } | "ask";

interface AiRequest {
  id: number;
  tool: "removeBackgroundFast" | "removeBackgroundDetail" | "removeObject" | "generate" | "edit";
  prompt: string; model: string; size: string;
  image?: ArrayBuffer;
  canvas?: [number, number];
  area?: [number, number, number, number];
  coverage?: ArrayBuffer;
}

interface Placed { x: number; y: number; width: number; height: number; rgba: ArrayBuffer }

function canvasOf(width: number, height: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("The browser ran out of memory for this image.");
  ctx.imageSmoothingQuality = "high";
  return [canvas, ctx];
}

function decode(bytes: Uint8Array | ArrayBuffer): Promise<ImageBitmap> {
  return createImageBitmap(new Blob([bytes as BlobPart]));
}

async function encode(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  const blob = await new Promise<Blob | null>(done => canvas.toBlob(done, "image/png"));
  if (!blob) throw new Error("The browser ran out of memory for this image.");
  return new Uint8Array(await blob.arrayBuffer());
}

/** `image` scaled to fill or fit a box and placed on its centre, as pixels of what is visible. */
function place(image: ImageBitmap, box: [number, number, number, number], fill: boolean): Placed {
  const [x, y, w, h] = box;
  if (fill) {
    const scale = Math.max(w / image.width, h / image.height);
    const [, ctx] = canvasOf(w, h);
    ctx.drawImage(image, (w - image.width * scale) / 2, (h - image.height * scale) / 2, image.width * scale, image.height * scale);
    return { x, y, width: w, height: h, rgba: ctx.getImageData(0, 0, w, h).data.buffer as ArrayBuffer };
  }
  const scale = Math.min(1, w / image.width, h / image.height);
  const width = Math.max(1, Math.round(image.width * scale)), height = Math.max(1, Math.round(image.height * scale));
  const [, ctx] = canvasOf(width, height);
  ctx.drawImage(image, 0, 0, width, height);
  return {
    x: x + Math.round((w - width) / 2), y: y + Math.round((h - height) / 2), width, height,
    rgba: ctx.getImageData(0, 0, width, height).data.buffer as ArrayBuffer,
  };
}

/** How much of each pixel of `original` the cutout kept, one byte per pixel. */
async function cutoutMask(original: Uint8Array, cutout: Uint8Array): Promise<ArrayBuffer> {
  const [before, after] = await Promise.all([decode(original), decode(cutout)]);
  const { width, height } = before;
  const [, a] = canvasOf(width, height);
  a.drawImage(before, 0, 0);
  const old = a.getImageData(0, 0, width, height).data;
  a.clearRect(0, 0, width, height);
  a.drawImage(after, 0, 0, width, height);
  const kept = a.getImageData(0, 0, width, height).data;
  const mask = new Uint8Array(width * height);
  // The cutout's alpha is the layer's own alpha times the mask.
  for (let i = 0, p = 3; i < mask.length; i++, p += 4) mask[i] = old[p] ? Math.min(255, Math.round(kept[p] * 255 / old[p])) : 0;
  return mask.buffer;
}

async function isEmpty(png: Uint8Array): Promise<boolean> {
  const image = await decode(png);
  // Averaging a downscale would miss specks; a strip at a time keeps memory low.
  const strip = Math.min(512, image.height);
  const [, ctx] = canvasOf(image.width, strip);
  for (let y = 0; y < image.height; y += strip) {
    ctx.clearRect(0, 0, image.width, strip);
    ctx.drawImage(image, 0, -y);
    const data = ctx.getImageData(0, 0, image.width, strip).data;
    for (let p = 3; p < data.length; p += 4) if (data[p]) return false;
  }
  return true;
}

async function removeObject(tools: EditorTools, r: AiRequest, progress: OnProgress, signal: AbortSignal): Promise<Placed> {
  if (!r.image || !r.area || !r.coverage) throw new Error("Select the object to remove first.");
  const image = await decode(r.image);
  const [ax, ay, aw, ah] = r.area;
  // The model fills from what surrounds the object, so it needs some of it.
  const mx = Math.max(256, aw), my = Math.max(256, ah);
  const x = Math.max(0, ax - mx), y = Math.max(0, ay - my);
  const w = Math.min(image.width, ax + aw + mx) - x, h = Math.min(image.height, ay + ah + my) - y;
  const [crop, ctx] = canvasOf(w, h);
  ctx.drawImage(image, -x, -y);
  const mask = new ImageData(w, h);
  const coverage = new Uint8Array(r.coverage);
  for (let row = 0; row < ah; row++) {
    for (let col = 0; col < aw; col++) {
      if (coverage[row * aw + col]) mask.data.fill(255, ((row + ay - y) * w + col + ax - x) * 4, ((row + ay - y) * w + col + ax - x) * 4 + 4);
    }
  }
  const filled = await decode(await tools.inpaint(await encode(crop), mask, progress, signal));
  ctx.clearRect(0, 0, w, h);
  ctx.drawImage(filled, 0, 0, w, h);
  return { x: ax, y: ay, width: aw, height: ah, rgba: ctx.getImageData(ax - x, ay - y, aw, ah).data.buffer as ArrayBuffer };
}

async function editWithPrompt(tools: EditorTools, r: AiRequest, signal: AbortSignal): Promise<Placed> {
  if (!r.image || !r.canvas) throw new Error("No document is open.");
  const image = await decode(r.image);
  const area = r.area ?? [0, 0, r.canvas[0], r.canvas[1]] as [number, number, number, number];
  const [x, y, w, h] = area;
  const scale = Math.min(1, MAX_PROMPT_SIDE / Math.max(w, h));
  const sw = Math.max(1, Math.round(w * scale)), sh = Math.max(1, Math.round(h * scale));
  const [crop, ctx] = canvasOf(sw, sh);
  ctx.drawImage(image, x, y, w, h, 0, 0, sw, sh);
  const input = await encode(crop);
  const answer = await decode(await tools.generate(r.prompt, r.model, "auto", false, w, h, input.buffer as ArrayBuffer, signal));
  // Models round the size a little; that is stretched away, a different shape is cropped.
  if (Math.abs(answer.width / answer.height / (w / h) - 1) > 0.03) return place(answer, area, true);
  const [, out] = canvasOf(w, h);
  out.drawImage(answer, 0, 0, w, h);
  return { x, y, width: w, height: h, rgba: out.getImageData(0, 0, w, h).data.buffer as ArrayBuffer };
}

async function generateImage(tools: EditorTools, r: AiRequest, signal: AbortSignal): Promise<Placed> {
  const box = r.area ?? (r.canvas ? [0, 0, ...r.canvas] as [number, number, number, number] : null);
  let [w, h] = box ? [box[2], box[3]] : [0, 0];
  // An explicit shape beats the canvas's.
  const shape = /^(\d+)x(\d+)$/.exec(r.size);
  if (shape) [w, h] = [Number(shape[1]), Number(shape[2])];
  const image = await decode(await tools.generate(r.prompt, r.model, r.size || "auto", true, w, h, undefined, signal));
  return place(image, box ?? [0, 0, image.width, image.height], !!r.area);
}

/** The picture as a PNG, decoded by the browser; throws when it can't read the file either. */
async function browserPng(file: File): Promise<Blob | null> {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    canvas.getContext("2d")!.drawImage(img, 0, 0);
    return await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function createImageEditor(host: EditorHost) {
  const { container, tools } = host;
  const find = <T extends HTMLElement = HTMLElement>(id: string) => container.querySelector<T>(`#img-${id}`)!;
  const loading = find("loading"), loadingTitle = loading.querySelector("h1")!, loadingBar = loading.querySelector<HTMLElement>(".bar")!, loadingText = find("loaded");

  let frame: HTMLIFrameElement | null = null;
  let colours: ReturnType<typeof dressEditor> | null = null;
  let mode: "closed" | "full" | "classic" = "closed";
  let ready = false;
  const nothing = { dirty: false, documents: 0, name: "", width: 0, height: 0 };
  let state = nothing;
  let waiting: File[] = [];
  let opened: File[] = [];
  /** What to do once the files are open */
  let first: (() => Promise<unknown>) | null = null;
  let lastId = 0;
  let stopLoading = new AbortController();
  const answers = new Map<number, { resolve(data: any): void; reject(err: Error): void }>();
  const working = new Map<number, AbortController>();

  const choice = (): string | null => {
    try { return localStorage.getItem(CHOICE_KEY); } catch { return null; }
  };
  const remember = (value: "full" | "classic") => {
    try { localStorage.setItem(CHOICE_KEY, value); } catch {}
  };
  const wanted = () => supported() && (choice() ? choice() === "full" : !tooSmall());

  const show = () => host.onState({ ...state, mode: mode === "full" && !loading.hidden ? "loading" : mode });

  function say(text: string, bad = true) {
    const place = find("note");
    place.replaceChildren();
    if (text) place.append(note(text, { bad, action: ["Close", () => place.replaceChildren()] }));
  }

  function post(message: Record<string, unknown>, transfer: Transferable[] = []) {
    frame?.contentWindow?.postMessage(message, location.origin, transfer);
  }

  function ask(type: string, message: Record<string, unknown>, transfer: Transferable[] = []): Promise<any> {
    const id = ++lastId;
    return new Promise((resolve, reject) => {
      answers.set(id, { resolve, reject });
      post({ ...message, type: `editor:${type}`, id }, transfer);
    });
  }

  /** One of the editor's own commands, as in its menus */
  const run = (command: string, params: Record<string, unknown> = {}) => ask("run", { command, params: JSON.stringify(params) });

  /** The colours of the site, now and at every change */
  async function dress() {
    if (!ready || !frame) return;
    colours?.refresh();
    const set = (path: string, value: unknown) => run("prefs.set", { path, value }).catch(err => console.warn("[Image editor]", path, err));
    const page = frame.contentDocument?.documentElement;
    if (page) {
      const css = getComputedStyle(document.documentElement);
      page.style.setProperty("--back", css.getPropertyValue("--t2"));
      page.style.setProperty("--text", css.getPropertyValue("--ink"));
    }
    await set("interface.darkTheme", "craft.studio");
    await set("interface.lightTheme", "craft.studio");
    // Also makes it draw itself again when only the accent changed
    await set("interface.appearanceMode", look.theme === "light" ? "light" : "dark");
    try {
      // Only once, so that switching them on in its preferences lasts
      if (!localStorage.getItem(DRESSED_KEY)) await set("interface.showCanvasDots", false);
      localStorage.setItem(DRESSED_KEY, "1");
    } catch { /* storage blocked */ }
  }
  look.onChange(() => void dress());

  function closeFull() {
    stopLoading.abort();
    frame?.remove();
    frame = colours = null;
    ready = false;
    state = nothing;
    waiting = [];
    first = null;
    for (const job of working.values()) job.abort();
    working.clear();
    for (const { reject } of answers.values()) reject(new Error("The editor was closed."));
    answers.clear();
    loading.hidden = true;
  }

  /** Puts miniPaint in the full editor's place, with the files it was opening. */
  function useClassic(files: File[], message = "") {
    closeFull();
    mode = "classic";
    say(message, false);
    show();
    host.openClassic(files);
  }

  function failed(err: unknown) {
    console.error("[Image editor] could not start:", err);
    useClassic(opened, "The full editor could not start, so this is the classic one.");
  }

  function progress(title: string, part: number | null, text = "") {
    if (loadingTitle.textContent !== title) loadingTitle.textContent = title;
    loadingText.textContent = text;
    loadingBar.classList.toggle("unknown", part === null);
    if (part === null) loadingBar.removeAttribute("aria-valuenow");
    else {
      loadingBar.style.setProperty("--v", `${part * 100}%`);
      loadingBar.setAttribute("aria-valuenow", String(Math.round(part * 100)));
    }
  }

  /** Downloads the editor into the browser's cache, so that starting it has a progress bar. */
  async function fetchApp(signal: AbortSignal) {
    const get = async (name: string) => {
      const resp = await fetch(`${BASE}app/${name}`, { signal });
      if (!resp.ok || resp.headers.get("content-type")?.startsWith("text/html")) throw new Error(`${name}: HTTP ${resp.status}`);
      return resp;
    };
    const [marker, ...parts] = (await (await get("parts.txt")).text()).split("\n").map(l => l.trim()).filter(Boolean);
    if (marker !== "photocraft-parts 1" || !parts.length) throw new Error("parts.txt is not a list of parts");
    const responses = await Promise.all(parts.map(get));
    const total = responses.reduce((n, r) => n + Number(r.headers.get("content-length") ?? 0), 0);
    let done = 0;
    await Promise.all(responses.map(async r => {
      const reader = r.body!.getReader();
      for (;;) {
        const { done: end, value } = await reader.read();
        if (end) return;
        done += value.length;
        const mb = (n: number) => (n / 1048576).toFixed(0);
        progress("Downloading the editor", total ? Math.min(1, done / total) : null, total ? `${mb(done)} of ${mb(total)} MB` : `${mb(done)} MB`);
      }
    }));
  }

  async function start() {
    stopLoading = new AbortController();
    const { signal } = stopLoading;
    progress("Opening the editor", null);
    loading.hidden = false;
    try {
      await fetchApp(signal);
      if (signal.aborted) return;
      progress("Starting the editor", null);
      const it = frame = document.createElement("iframe");
      it.id = "photocraft-frame";
      it.title = "Image editor";
      it.className = "loading";
      it.allow = "clipboard-read; clipboard-write; fullscreen";
      // "?webgl" on this page starts the editor without WebGPU.
      it.src = `${BASE}index.html${new URLSearchParams(location.search).has("webgl") ? "?webgl" : ""}`;
      it.addEventListener("load", () => {
        try {
          colours = dressEditor(it.contentWindow!);
          // The message it shows if it has to stop
          const css = it.contentDocument!.createElement("style");
          css.textContent = `html, body, #photocraft_stopped { background: var(--back, #080808) !important; color: var(--text, #f4f4f5) !important; } #photocraft_stopped a, #photocraft_stopped_detail { color: inherit !important; }`;
          it.contentDocument!.head.append(css);
        } catch (err) { console.warn("[Image editor] It keeps its own colours:", err); }
      });
      container.append(it);
      const deadline = Date.now() + START_TIMEOUT_MS;
      const watch = setInterval(() => {
        if (signal.aborted || ready) return clearInterval(watch);
        // The editor's own page swaps its loading text for this link when it gives up.
        const gaveUp = frame?.contentDocument?.querySelector("#photocraft_loading > p:only-child a");
        if (gaveUp || Date.now() > deadline) {
          clearInterval(watch);
          failed(gaveUp ? "the download failed" : "no answer in time");
        }
      }, 500);
    } catch (err) {
      if (!signal.aborted) failed(err);
    }
  }

  async function openWaiting() {
    const files = waiting, then = first;
    waiting = [];
    first = null;
    if (files.length) say("");
    for (const file of files) {
      const send = async (name: string, data: Blob) => {
        const bytes = await data.arrayBuffer();
        await ask("open", { name, bytes }, [bytes]);
      };
      try {
        await send(file.name, file).catch(async err => {
          // AVIF and some icons: the browser can read them, so hand over a PNG
          const png = ready ? await browserPng(file).catch(() => null) : null;
          if (!png) throw err;
          await send(`${file.name.replace(/\.[^.]+$/, "")}.png`, png);
        });
      } catch (err) {
        say(`${file.name} could not be opened: ${(err as Error).message}`);
      }
    }
    await then?.().catch(err => console.warn("[Image editor]", err));
  }

  async function exported(kind: "png" | "psd" | "layer"): Promise<Uint8Array> {
    if (mode !== "classic") return new Uint8Array((await ask("export", { kind })).bytes);
    const png = await host.classicImage();
    if (!png) throw new Error("There is no picture open.");
    return png;
  }

  async function switchEditor() {
    say("");
    const go = (text: string) => askWhat("Change the editor?", text, [["yes", "Change"]]);
    if (mode === "full") {
      if (state.documents > 1 && !await go("The classic editor takes only the picture in front, without its layers. The others are closed.")) return;
      if (state.documents === 1 && state.dirty && !await go("The classic editor takes the picture without its layers.")) return;
      let files = ready ? [] : opened;
      if (ready && state.documents) {
        try {
          files = [new File([await exported("png") as BlobPart], `${state.name.replace(/\.[^.]+$/, "") || "image"}.png`, { type: "image/png" })];
        } catch (err) {
          say(`The picture could not be moved: ${(err as Error).message}`);
          return;
        }
      }
      remember("classic");
      useClassic(files);
    } else if (mode === "classic") {
      const png = await host.classicImage();
      if (png && !await go("The full editor takes the picture without its layers.")) return;
      remember("full");
      host.closeClassic();
      mode = "closed";
      open(png ? [new File([png as BlobPart], "image.png", { type: "image/png" })] : opened);
    } else remember(wanted() ? "classic" : "full");
  }

  async function runAi(r: AiRequest) {
    const progress: OnProgress = (text, fraction) => post({ type: "editor:ai-progress", id: r.id, text, fraction });
    const job = new AbortController(), { signal } = job;
    working.set(r.id, job);
    try {
      let answer: Placed | ArrayBuffer;
      if (r.tool === "removeBackgroundFast" || r.tool === "removeBackgroundDetail") {
        const png = new Uint8Array(r.image!);
        if (await isEmpty(png)) throw new Error("The layer is empty.");
        progress("Removing the background…");
        const cutout = await tools.removeBackground(png, r.tool === "removeBackgroundDetail" ? "detail" : "fast", progress, signal);
        answer = await cutoutMask(png, cutout);
      } else if (r.tool === "removeObject") {
        progress("Removing the object…");
        answer = await removeObject(tools, r, progress, signal);
      } else {
        chooseModel(r.model);
        progress(r.tool === "generate" ? "Making the picture…" : "Changing the picture…");
        answer = await (r.tool === "generate" ? generateImage : editWithPrompt)(tools, r, signal);
      }
      if (signal.aborted) return;
      if (answer instanceof ArrayBuffer) post({ type: "editor:ai-mask", id: r.id, mask: answer }, [answer]);
      else post({ type: "editor:ai-image", id: r.id, ...answer }, [answer.rgba]);
    } catch (err) {
      if (!signal.aborted) post({ type: "editor:ai-error", id: r.id, message: (err as Error)?.message || String(err) });
    } finally {
      working.delete(r.id);
    }
  }

  async function sendFonts() {
    try {
      post({ type: "editor:fonts", families: (await webFamilies()).families });
    } catch (err) {
      post({ type: "editor:fonts", error: (err as Error).message });
    }
  }

  async function sendFont({ family, weight, italic }: { family: string; weight: number; italic: boolean }) {
    try {
      // A copy: the file is kept for the next time the editor opens.
      const bytes = (await webFont(family, weight, italic)).slice().buffer;
      post({ type: "editor:font", family, weight, italic, bytes }, [bytes]);
    } catch (err) {
      post({ type: "editor:font", family, weight, italic, error: (err as Error).message });
    }
  }

  async function begin() {
    const it = frame!;
    ready = true;
    post({ type: "editor:hello", models: PICTURE_MODELS.map(({ id, label, edits }) => ({ id, label, edits })), model: chosenModel() });
    const opening = openWaiting();
    // In our colours before anyone sees it, but never hidden for long
    await Promise.race([dress(), new Promise(done => setTimeout(done, 1500))]);
    if (frame !== it) return;
    loading.hidden = true;
    it.classList.remove("loading");
    show();
    // Shortcuts work at once, without a click into the editor first.
    it.focus();
    it.contentDocument?.querySelector("canvas")?.focus();
    await opening;
  }

  window.addEventListener("message", e => {
    if (!frame || e.origin !== location.origin || e.source !== frame.contentWindow) return;
    const data = e.data;
    switch (data?.type) {
      case "editor:ready": void begin(); break;
      case "editor:state":
        state = data;
        show();
        break;
      case "editor:done": {
        const answer = answers.get(data.id);
        answers.delete(data.id);
        if (data.error) answer?.reject(new Error(data.error));
        else answer?.resolve(data);
        break;
      }
      case "editor:ai": void runAi(data); break;
      case "editor:ai-cancel": working.get(data.id)?.abort(); break;
      case "editor:fonts-wanted": void sendFonts(); break;
      case "editor:font-wanted": void sendFont(data); break;
    }
  });

  /** Opens files in the editor in use, or starts one. `tool` and `canvas` need the full one. */
  function open(files: File[], { tool, canvas }: { tool?: "crop" | "adjust" | null; canvas?: NewCanvas } = {}) {
    const then = tool === "crop" ? () => run("tools.select.crop")
      : tool === "adjust" ? async () => { await run("tools.select.move"); await run("window.panel.activate", { panel: "adjustments" }); }
      : canvas ? () => run("file.new", canvas === "ask" ? {} : { ...canvas, background: "white" }) : null;
    if (mode === "closed") {
      say("");
      mode = wanted() || tool && supported() ? "full" : "classic";
      opened = files;
      if (mode === "classic") return useClassic(files);
      waiting = files;
      first = then;
      loading.hidden = false;
      show();
      void start();
    } else if (mode === "classic") {
      host.openClassic(files);
    } else {
      if (!ready) opened = [...opened, ...files];
      waiting.push(...files);
      first = then;
      if (ready) void openWaiting();
    }
  }

  return {
    open, run, say, switchEditor, exported,
    /** Files with these endings open in the full editor besides ordinary pictures. */
    accepts: (name: string) => mode !== "classic" && wanted() && /\.(psd|psb)$/i.test(name),
    /** The editor that opens next, or is open */
    get isFull() { return mode === "closed" ? wanted() : mode === "full"; },
    canBeFull: supported,
    close() {
      closeFull();
      mode = "closed";
      say("");
      show();
    },
    /** Asks before unsaved work is lost; false when the user wants to stay. */
    mayLeave: () => !state.dirty || confirm("The image editor has unsaved changes. Leave and lose them?"),
  };
}
