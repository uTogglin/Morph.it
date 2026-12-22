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
}

/** Ids and abilities as in https://openrouter.ai/api/v1/images/models */
export const PICTURE_MODELS: readonly PictureModel[] = [
  { id: "black-forest-labs/flux.2-pro", label: "FLUX.2 Pro", edits: true, large: false },
  { id: "google/gemini-3.1-flash-image", label: "Gemini 3.1 Flash", edits: true, large: true },
  { id: "openai/gpt-image-2.6-flare", label: "GPT Image 2.6 Flare", edits: true, large: false },
  { id: "black-forest-labs/flux.2-flex", label: "FLUX.2 Flex", edits: true, large: false },
  { id: "google/gemini-3-pro-image", label: "Gemini 3 Pro", edits: true, large: true },
  { id: "openai/gpt-image-2.6-sunburst", label: "GPT Image 2.6 Sunburst", edits: true, large: false },
  { id: "google/gemini-2.5-flash-image", label: "Gemini 2.5 Flash", edits: true, large: false },
];
export const DEFAULT_MAKER = "black-forest-labs/flux.2-pro";
export const DEFAULT_CHANGER = "google/gemini-3.1-flash-image";

/** The classic editor still asks for these. OpenRouter has replaced or removed them. */
const RENAMED: Record<string, string> = {
  "google/gemini-3.1-flash-image-preview": "google/gemini-3.1-flash-image",
  "google/gemini-3-pro-image-preview": "google/gemini-3-pro-image",
  "google/gemini-2.5-flash-image-preview": "google/gemini-2.5-flash-image",
  "openai/gpt-5-image-mini": "openai/gpt-image-2.6-flare",
  "openai/gpt-5-image": "openai/gpt-image-2.6-sunburst",
};

/** Shapes that every model in the list can make */
const SHAPES: readonly [name: string, ratio: number][] =
  [["1:1", 1], ["4:3", 4 / 3], ["3:4", 3 / 4], ["3:2", 3 / 2], ["2:3", 2 / 3], ["16:9", 16 / 9], ["9:16", 9 / 16], ["21:9", 21 / 9]];

function shapeFor(width: number, height: number): string {
  if (!(width > 0 && height > 0)) return "1:1";
  const wanted = Math.log(width / height);
  const off = ([, ratio]: readonly [string, number]) => Math.abs(Math.log(ratio) - wanted);
  return SHAPES.reduce((best, shape) => off(shape) < off(best) ? shape : best)[0];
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
  model = RENAMED[model] ?? model;

  const body: Record<string, unknown> = { model, prompt, aspect_ratio: shapeFor(canvasWidth, canvasHeight) };
  if (PICTURE_MODELS.find(m => m.id === model)?.large) {
    // Half the size costs about half as much, so the editor's automatic size stays small with the cheaper model
    body.resolution = size === "hd" ? "2K" : size === "auto" && model === "google/gemini-3.1-flash-image" ? "512" : "1K";
  }
  if (inputImage) {
    // Every caller draws it on a canvas, so nothing of the camera is left in it
    body.input_references = [{ type: "image_url", image_url: { url: `data:image/png;base64,${toBase64(new Uint8Array(inputImage))}` } }];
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
