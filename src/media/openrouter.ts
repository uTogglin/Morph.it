/**
 * Pictures made or changed by a model at OpenRouter, with the person's own key.
 * The list of models is used by the quick tools and by the full editor.
 */
import { settings } from "../settings/store.ts";

export interface PictureModel {
  id: string;
  label: string;
  /** Takes a picture to change, not only words */
  edits: boolean;
  /** Can make pictures of about 2000 pixels */
  large: boolean;
  /** Can't make the 21:9 shape */
  notWide?: boolean;
}

/** Newest of each maker, ids and abilities as in https://openrouter.ai/api/v1/images/models (2026-12-23) */
export const PICTURE_MODELS: readonly PictureModel[] = [
  { id: "google/gemini-nano-banana-3", label: "Nano Banana 3 (Google)", edits: true, large: true },
  { id: "openai/gpt-image-2.6-sunburst", label: "GPT Image 2.6 Sunburst", edits: true, large: false },
  { id: "openai/gpt-image-2.6-flare", label: "GPT Image 2.6 Flare", edits: true, large: false },
  { id: "meta/muse-image-2", label: "Muse Image 2 (Meta)", edits: true, large: true },
  { id: "black-forest-labs/flux-3-1-image", label: "FLUX 3.1", edits: true, large: true },
  { id: "black-forest-labs/flux-3-image-klein", label: "FLUX 3 Klein", edits: true, large: true },
  { id: "bytedance-seed/seedream-5-5", label: "Seedream 5.5", edits: true, large: true },
  { id: "microsoft/mai-image-2.7", label: "MAI Image 2.7 (Microsoft)", edits: true, large: false, notWide: true },
  { id: "qwen/qwen-image-3-pro", label: "Qwen Image 3 Pro", edits: true, large: true, notWide: true },
  { id: "x-ai/grok-imagine-image-2.0", label: "Grok Imagine 2.0", edits: true, large: true },
  { id: "sourceful/riverflow-v2.7-pro", label: "Riverflow 2.7 Pro", edits: true, large: true },
  { id: "google/gemini-3-pro-image", label: "Nano Banana Pro (Google)", edits: true, large: true },
];

const CHOSEN_KEY = "convert-picture-model";
/** The model picked last, in any of the tools */
export function chosenModel(): string {
  let id: string | null = null;
  try { id = localStorage.getItem(CHOSEN_KEY); } catch { /* not allowed */ }
  return (PICTURE_MODELS.find(m => m.id === id) ?? PICTURE_MODELS[0]).id;
}
export function chooseModel(id: string) {
  try { localStorage.setItem(CHOSEN_KEY, id); } catch { /* not allowed */ }
}

/** Shapes that the models can make; not all of them the last */
const SHAPES: readonly [name: string, ratio: number][] =
  [["1:1", 1], ["4:3", 4 / 3], ["3:4", 3 / 4], ["3:2", 3 / 2], ["2:3", 2 / 3], ["16:9", 16 / 9], ["9:16", 9 / 16], ["21:9", 21 / 9]];

function shapeFor(width: number, height: number, notWide = false): string {
  if (!(width > 0 && height > 0)) return "1:1";
  const wanted = Math.log(width / height);
  const off = ([, ratio]: readonly [string, number]) => Math.abs(Math.log(ratio) - wanted);
  return (notWide ? SHAPES.filter(([name]) => name !== "21:9") : SHAPES).reduce((best, shape) => off(shape) < off(best) ? shape : best)[0];
}

/** Some models refuse pictures with a side under 256 pixels, so a small one is sent larger */
async function bigEnough(png: ArrayBuffer): Promise<ArrayBuffer> {
  const image = await createImageBitmap(new Blob([png]));
  const by = 256 / Math.min(image.width, image.height);
  if (by <= 1) { image.close(); return png; }
  const canvas = new OffscreenCanvas(Math.ceil(image.width * by), Math.ceil(image.height * by));
  const ctx = canvas.getContext("2d")!;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  image.close();
  return (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer();
}

function toBase64(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(text);
}

/** What to tell about an answer that isn't a picture */
async function problem(resp: Response): Promise<string> {
  const text = await resp.text().catch(() => "");
  let said = text;
  try { said = JSON.parse(text).error?.message || text; } catch { /* not json */ }
  if (resp.status === 401) return "OpenRouter did not accept your key. Check it in the settings, under AI.";
  if (resp.status === 402) return "Your OpenRouter account has no credit left.";
  if (resp.status === 429) return "OpenRouter is busy. Try again in a moment.";
  return `OpenRouter could not make the picture (${resp.status}): ${said.slice(0, 300) || resp.statusText}`;
}

/**
 * One picture as encoded bytes. `size` is "auto", "hd" or for example "1536x1024"; the shape comes from
 * the width and height. With `inputImage` (PNG) that picture is changed. `_imageOnly` is no longer needed.
 */
export async function generateImageViaOpenRouter(
  prompt: string,
  model: string,
  size: string,
  _imageOnly: boolean,
  canvasWidth: number,
  canvasHeight: number,
  inputImage?: ArrayBuffer,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (!settings.openrouterKey) throw new Error("Add your OpenRouter key first, in the settings under AI.");
  const known = PICTURE_MODELS.find(m => m.id === model);

  const body: Record<string, unknown> = { model, prompt, aspect_ratio: shapeFor(canvasWidth, canvasHeight, known?.notWide) };
  if (known?.large) body.resolution = size === "hd" ? "2K" : "1K";
  if (inputImage) {
    // Every caller draws it on a canvas, so nothing of the camera is left in it
    body.input_references = [{ type: "image_url", image_url: { url: `data:image/png;base64,${toBase64(new Uint8Array(await bigEnough(inputImage)))}` } }];
  }

  const resp = await fetch("https://openrouter.ai/api/v1/images", {
    method: "POST",
    referrerPolicy: "no-referrer",
    headers: { Authorization: `Bearer ${settings.openrouterKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!resp.ok) throw new Error(await problem(resp));

  const picture = (await resp.json()).data?.[0];
  if (picture?.b64_json) {
    const text = atob(picture.b64_json);
    const bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
    return bytes;
  }
  if (picture?.url) {
    const file = await fetch(picture.url, { referrerPolicy: "no-referrer", signal });
    if (!file.ok) throw new Error("The finished picture could not be fetched.");
    return new Uint8Array(await file.arrayBuffer());
  }
  throw new Error("The model answered without a picture. Try other words or another model.");
}
