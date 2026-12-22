/** The finished files of all tools, below the page, until they are cleared or the site is closed. */
import "./output-tray.css";
import { settings } from "../settings/store.ts";
import { icon, iconsWith } from "../ui/icons.ts";
import { html } from "../ui/kit.ts";
import { copyToClipboard, escapeHtml, formatFileSize, triggerDownload } from "./files.ts";
import { saveRecentFile } from "./recent.ts";
import { state } from "./state.ts";

const own = iconsWith({
  down: '<path d="M12 4v11M7 10.500l5 5 5-5M5 20h14"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V4H4v12h4"/>',
});
const tray = document.querySelector<HTMLElement>("#output-tray")!;
const list = document.querySelector<HTMLElement>("#output-tray-grid")!;
const MAX_FILES = 100;

interface Finished { url: string; name: string; el: HTMLElement }
const files: Finished[] = [];

document.querySelector("#download-all-btn")!.addEventListener("click", () => {
  for (const { url, name } of files) triggerDownload(url, name);
});
document.querySelector("#clear-output-btn")!.addEventListener("click", () => {
  while (files.length) removeOldest();
  tray.hidden = true;
});

function removeOldest() {
  const { url, el } = files.shift()!;
  URL.revokeObjectURL(url);
  el.remove();
}

const PICTURES: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", bmp: "image/bmp",
  svg: "image/svg+xml", ico: "image/x-icon", avif: "image/avif",
};
const VIDEO = /^(mp4|webm|mov|mkv|avi|m4v|wmv|flv|ts|mts|mpg|3gp|ogv)$/;
const SOUND = /^(mp3|wav|m4a|flac|ogg|oga|opus|aac|wma|aif|aiff|ac3)$/;
const endingOf = (name: string) => name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";

/** Whether a finished file is a picture that can be copied here */
export const canCopy = (name: string) => endingOf(name) in PICTURES && typeof navigator.clipboard?.write === "function";

/** Puts a picture into the clipboard, as a PNG because browsers take nothing else */
export async function copyPicture(bytes: Uint8Array, name: string): Promise<boolean> {
  const mime = PICTURES[endingOf(name)];
  if (mime !== "image/svg+xml") return copyToClipboard(bytes, mime);
  // The shared function can't draw an SVG
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime }));
  try {
    const picture = new Image();
    picture.src = url;
    await picture.decode();
    const canvas = document.createElement("canvas");
    canvas.width = picture.naturalWidth || 1000;
    canvas.height = picture.naturalHeight || 1000;
    canvas.getContext("2d")!.drawImage(picture, 0, 0, canvas.width, canvas.height);
    const png = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/png"));
    return !!png && copyToClipboard(new Uint8Array(await png.arrayBuffer()), "image/png");
  } catch (e) {
    console.error("The picture could not be copied:", e);
    return false;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function add(bytes: Uint8Array, name: string): string {
  while (files.length >= MAX_FILES) removeOldest();

  const ending = endingOf(name), type = PICTURES[ending];
  // Browsers only show an SVG when the type says so
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: ending === "svg" ? type : "application/octet-stream" }));
  const safe = escapeHtml(name);
  const face = type ? `<img src="${url}" alt="" loading="lazy" decoding="async">`
    : SOUND.test(ending) ? `<div class="win snd">${icon("music")}</div>`
    : `<div class="win">${VIDEO.test(ending) ? icon("video") : `<b>${escapeHtml(ending.slice(0, 6).toUpperCase() || "?")}</b>`}</div>`;
  const el = html(`<li class="ot-file" draggable="true" title="${safe}">${face}
    <b>${safe}</b><span>${formatFileSize(bytes.length)}</span>
    <div><button class="ot-get" aria-label="Download ${safe}">${own("down")}</button>${
      canCopy(name) ? `<button class="ot-copy" aria-label="Copy the picture ${safe}">${own("copy")}</button>` : ""}</div></li>`);
  el.querySelector(".ot-get")!.addEventListener("click", () => triggerDownload(url, name));
  const copy = el.querySelector<HTMLButtonElement>(".ot-copy"), size = el.querySelector("span")!;
  copy?.addEventListener("click", async () => {
    copy.disabled = true;
    size.textContent = await copyPicture(bytes, name) ? "Copied" : "Could not be copied";
    setTimeout(() => { size.textContent = formatFileSize(bytes.length); copy.disabled = false; }, 1500);
  });
  // Chrome saves it where it is dropped
  el.addEventListener("dragstart", e => {
    e.dataTransfer?.setData("DownloadURL", `application/octet-stream:${name}:${url}`);
    e.dataTransfer?.setData("text/uri-list", url);
  });

  list.append(el);
  files.push({ url, name, el });
  tray.hidden = false;
  return url;
}

/**
 * Puts a finished file into the tray and the list of recent files, and saves it if that is switched on.
 * @param tool The one it comes from, when that may no longer be the open one.
 */
export function downloadFile(bytes: Uint8Array, name: string, tool: string = state.activeTool || "convert") {
  const url = add(bytes, name);
  if (settings.autoDownload) triggerDownload(url, name);
  saveRecentFile(name, tool);
}
