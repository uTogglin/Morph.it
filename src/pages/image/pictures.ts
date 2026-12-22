/** The pictures on the table, each with the steps that were done to it. */
import { openPicture, type Opened } from "../../media/images.ts";

export type Tool = "cut" | "resize" | "erase" | "colour" | "ai";

/** One state of a picture. It never changes; a job adds the next one. */
export interface Step {
  /** Always something the browser can read */
  file: Blob;
  ext: string;
  w: number;
  h: number;
  /** Some of it is see-through */
  clear: boolean;
  /** The colour behind the see-through parts */
  colour?: string;
  /** Its camera tag says how to turn it */
  turned: boolean;
  /** Part of the picture is missing in the file */
  partial: boolean;
  /** Address of a copy that is quick to show */
  view: string;
  /** What to compare it with, when both have the same shape */
  before?: string;
  /** What was done, for the line under the picture */
  done?: string;
  tool?: Tool;
  /** The drawing itself, so that a new size is sharp again */
  svg?: Blob;
}

export interface Job { title: string; text: string; part: number | null; amount: string; stop: AbortController }

export interface Pic {
  id: number;
  name: string;
  steps: Step[];
  at: number;
  /** Format to save in: the one it came in, or the one chosen last */
  format: "png" | "webp" | "jpg";
  /** The step that was saved last */
  saved: Step | null;
  job: Job | null;
  /** What went wrong last, and how to do it again */
  problem: { text: string; again?: () => void } | null;
  /** Paint for "Remove an object": width and points in pixels of the picture */
  paint: { width: number; points: [number, number][] }[];
}

const MAX_STEPS = 20;
const MAX_BYTES = 400 * 1024 * 1024;

export const pictures: Pic[] = [];
let lastId = 0;

export function addPicture(name: string): Pic {
  const pic: Pic = { id: ++lastId, name, steps: [], at: -1, format: "png", saved: null, job: null, problem: null, paint: [] };
  pictures.push(pic);
  return pic;
}

export const stepOf = (pic: Pic): Step => pic.steps[pic.at];
export const baseName = (pic: Pic) => pic.name.replace(/\.[^.]+$/, "") || "picture";

const ENDINGS: Record<string, string> = { "image/jpeg": "jpg", "image/svg+xml": "svg", "image/x-icon": "ico", "image/vnd.microsoft.icon": "ico" };

/** What the file really is; names and types are often wrong */
async function typeOf(file: Blob): Promise<string> {
  const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  const text = String.fromCharCode(...head);
  if (text.startsWith("\x89PNG")) return "image/png";
  if (head[0] === 0xff && head[1] === 0xd8) return "image/jpeg";
  if (text.startsWith("GIF8")) return "image/gif";
  if (text.startsWith("RIFF") && text.slice(8, 12) === "WEBP") return "image/webp";
  if (text.slice(4, 12) === "ftypavif") return "image/avif";
  if (text.startsWith("BM")) return "image/bmp";
  if (/^\s*(<\?xml|<svg|<!--|<!DOCTYPE svg)/i.test(await file.slice(0, 200).text())) return "image/svg+xml";
  return file.type || "application/octet-stream";
}

/** Draws an svg, in its own size unless another is given */
export async function drawSvg(svg: Blob, width?: number, height?: number): Promise<Blob> {
  const url = URL.createObjectURL(svg);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = width ?? (img.naturalWidth || 1024);
    canvas.height = height ?? (img.naturalHeight || 1024);
    canvas.getContext("2d")!.drawImage(img, 0, 0, canvas.width, canvas.height);
    return await new Promise((resolve, reject) => canvas.toBlob(b => b ? resolve(b) : reject(new Error("too large")), "image/png"));
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Reads a file into a step. Throws when it isn't a picture. */
export async function readStep(source: Blob, more: Partial<Step> = {}): Promise<Step> {
  const type = await typeOf(source);
  let file = source.type === type ? source : new Blob([source], { type });
  if (type === "image/svg+xml") {
    more.svg = file;
    file = await drawSvg(file);
  }
  const { width, height, clear, view, png, turned, partial }: Opened = await openPicture(file);
  if (png) file = png;
  return {
    file, w: width, h: height, clear, turned, partial,
    ext: ENDINGS[file.type] ?? file.type.replace("image/", ""),
    view: URL.createObjectURL(view ?? file),
    ...more,
  };
}

/** Adds a step after the current one; steps that were undone are gone then */
export function addStep(pic: Pic, step: Step) {
  const last = pic.steps[pic.at];
  // With another shape there is nothing to compare
  if (last && step.before === undefined && Math.abs(last.w / last.h / (step.w / step.h) - 1) < .03) step.before = last.view;
  forget(pic.steps.splice(pic.at + 1), pic);
  pic.steps.push(step);
  pic.at = pic.steps.length - 1;
  makeRoom();
}

/** Frees the pictures shown by steps that are gone, unless another step still shows them */
function forget(gone: Step[], pic: Pic) {
  const used = new Set(pic.steps.flatMap(s => [s.view, s.before]));
  for (const url of new Set(gone.flatMap(s => [s.view, s.before]))) if (url && !used.has(url)) URL.revokeObjectURL(url);
}

/** Too many steps, or too much memory: the oldest ones go. Where a picture stands now always stays. */
function makeRoom() {
  for (const pic of pictures) while (pic.steps.length > MAX_STEPS && pic.at > 0) dropFirst(pic);
  const size = () => [...new Set(pictures.flatMap(p => p.steps.map(s => s.file)))].reduce((sum, f) => sum + f.size, 0);
  while (size() > MAX_BYTES) {
    const longest = pictures.filter(p => p.at > 0).sort((a, b) => b.steps.length - a.steps.length)[0];
    if (!longest) return;
    dropFirst(longest);
  }
}
function dropFirst(pic: Pic) {
  const gone = pic.steps.splice(0, 1);
  pic.at--;
  forget(gone, pic);
}

export function removePicture(pic: Pic) {
  pic.job?.stop.abort();
  pictures.splice(pictures.indexOf(pic), 1);
  forget(pic.steps.splice(0), pic);
}

/** Has changes that were never saved */
export const isUnsaved = (pic: Pic) => pic.steps.length > 0 && pic.at > 0 && pic.saved !== stepOf(pic);
