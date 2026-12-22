/** The files as slides on a table: the first six lie loose, the others stand in the tray. */
import { escapeHtml, formatFileSize } from "../../app/files.ts";
import { canCopy } from "../../app/output-tray.ts";
import type { FileData } from "../../FormatHandler.js";
import { html } from "../../ui/kit.ts";
import { icon } from "./icons.ts";
import { shortName, tabOf, type Tab } from "./names.ts";
import { packName, type Packed } from "./pack.ts";
import { drawPreview, forget, getPreview, lightOf, readyPreview, type Preview } from "./previews.ts";
import { asFiles, endingOf } from "./results.ts";
import type { Item } from "./run.ts";

export type View = "empty" | "choose" | "settings" | "work" | "done" | "pack";

export interface Table {
  view: View;
  items: Item[];
  /** All slides are shown, not only the loose ones */
  isOpen: boolean;
  folder: string | null;
  /** Archives that were made of the files */
  packed: Packed[] | null;
  /** Short name of the format that a file is about to become */
  labelOf(item: Item): string;
}

export const LOOSE = 6;
const SLOTS = 20;
/** Places on the table for 1 to 6 slides: left, top, width, height of the picture, angle */
const PLACES: Record<number, number[][]> = {
  1: [[8, 64, 584, 420, -.8]],
  2: [[0, 46, 346, 446, -1.5], [374, 170, 240, 220, 2]],
  3: [[0, 46, 346, 446, -1.5], [374, 62, 240, 164, 2], [368, 346, 240, 164, -1]],
  4: [[0, 46, 296, 204, -1.4], [322, 58, 284, 192, 1.6], [6, 342, 284, 196, 1.2], [316, 338, 292, 204, -1]],
  5: [[0, 44, 296, 204, -1.4], [322, 54, 284, 196, 1.6], [0, 340, 190, 206, 1], [210, 348, 190, 190, -1.4], [420, 338, 188, 204, 1.3]],
  6: [[0, 40, 194, 220, -1.6], [212, 54, 186, 190, 1.4], [416, 42, 190, 206, -1], [4, 352, 186, 176, 1.5], [208, 338, 194, 196, -1.2], [418, 350, 188, 178, 1.6]],
};
export const isWide = matchMedia("(min-width: 1340px)");

const count = (n: number, word = "file") => `${n.toLocaleString("en")} ${word}${n === 1 ? "" : "s"}`;
const sumOf = (files: FileData[]) => files.reduce((sum, f) => sum + f.bytes.length, 0);

interface Slide { el: HTMLElement; face: HTMLElement; shown: string; item: Item; width: number; seen: boolean; faceOf: File | null }
const slides = new Map<File, Slide>();
/** Small results get a preview of their own */
const resultFiles = new WeakMap<FileData, File>();

const seer = new IntersectionObserver(entries => {
  for (const { target, isIntersecting } of entries) {
    if (!isIntersecting) continue;
    const slide = slides.get((target as HTMLElement & { file: File }).file);
    if (slide) { slide.seen = true; void fill(slide); }
  }
}, { rootMargin: "150px" });

export function removeSlide(file: File) {
  const slide = slides.get(file);
  slide?.el.remove();
  if (slide) seer.unobserve(slide.el);
  slides.delete(file);
  forget(file);
}

function slideOf(item: Item): Slide {
  let slide = slides.get(item.file);
  if (!slide) {
    const el = Object.assign(html(`<figure class="slide"></figure>`), { file: item.file });
    const face = drawPreview(readyPreview(item.file), item.file.name, item.kind);
    el.append(face);
    slide = { el, face, shown: "", item, width: 0, seen: false, faceOf: null };
    slides.set(item.file, slide);
    seer.observe(el);
  }
  slide.item = item;
  return slide;
}

function setFace(slide: Slide, face: HTMLElement, light: string) {
  slide.face.replaceWith(face);
  slide.face = face;
  slide.el.style.setProperty("--p", light);
}

/** The first result of a file, if a small preview of it can be made */
function resultOf(item: Item): [File, Tab] | null {
  const [first] = item.results, tab = item.to && tabOf(item.to.format);
  if (item.status !== "done" || !first || !tab || !["pic", "doc", "code"].includes(tab) || first.bytes.length > (tab === "pic" ? 40e6 : 5e6)) return null;
  if (!resultFiles.has(first)) resultFiles.set(first, asFiles([first])[0]);
  return [resultFiles.get(first)!, tab];
}

async function fill(slide: Slide) {
  const { item } = slide, { file } = item, width = Math.round(slide.width * Math.min(devicePixelRatio, 2));
  if (item.status === "failed" && slide.el.classList.contains("bad")) return;
  const own = await getPreview(file, item.kind, width, true);
  if (slides.get(file) !== slide || slide.item !== item) return;
  if (!slide.faceOf || !slide.el.classList.contains("is-new")) {
    if (slide.faceOf !== file || shownPreview.get(slide) !== own) setFace(slide, drawPreview(own, file.name, item.kind), lightOf(own, item.kind));
    slide.faceOf = file;
    shownPreview.set(slide, own);
  }
  const result = slide.el.classList.contains("is-new") ? resultOf(item) : null;
  if (!result || slide.faceOf === result[0]) return;
  const made = await getPreview(result[0], result[1], width, true);
  if (made.type === "plain" || slide.item !== item || !slide.el.classList.contains("is-new")) return;
  setFace(slide, drawPreview(made, result[0].name, result[1]), lightOf(made, result[1]));
  slide.faceOf = result[0];
  shownPreview.set(slide, made);
}
const shownPreview = new WeakMap<Slide, Preview>();

function paint(slide: Slide, table: Table, place: number[] | null) {
  const { item, el } = slide, { view } = table, { status, results, file } = item;
  const isNew = view === "done" && status === "done", isBad = view === "done" && status === "failed";
  const wasNew = el.classList.contains("is-new"), wasBad = el.classList.contains("bad");
  const width = place?.[2] ?? 212;
  el.className = `slide ${width < 300 ? "sm" : ""} ${width < 200 ? "xs" : ""} ${view === "work" ? `w-${status}` : ""} ${isBad ? "bad" : ""} ${isNew ? "is-new" : ""}`;
  if (place) ["--x", "--y", "--w", "--h"].forEach((name, i) => el.style.setProperty(name, String(place[i])));
  el.style.setProperty("--a", `${place?.[4] ?? 0}deg`);

  const name = isNew ? results[0].name + (results.length > 1 ? ` and ${results.length - 1} more` : "") : file.name;
  const size = isBad ? "Not converted" : view === "done" && status === "skipped" ? "Skipped" : formatFileSize(isNew ? sumOf(results) : file.size);
  const safe = escapeHtml(name), label = escapeHtml(isNew ? newLabel(item) : table.labelOf(item));
  const canRemove = view === "choose" || view === "settings" || view === "pack";
  const parts = (canRemove ? `<button class="rm" data-remove aria-label="Remove ${safe}">${icon("x")}</button>` : "")
    + (isNew && results.length === 1 && canCopy(name) ? `<button class="rm cp" data-copy aria-label="Copy the picture ${safe}">${icon("copy")}</button>` : "")
    + `<figcaption><b class="nm" title="${safe}">${safe}</b><span>${size}</span></figcaption>`
    + (isNew ? `<button class="lab get" data-get aria-label="Download ${safe}">${icon("down")}<span>${label}</span></button>`
      : view === "pack" || view === "done" || !label ? ""
      : view === "work" ? `<b class="lab ${status === "done" ? "" : "wait"}">${status === "done" ? icon("ok") : ""}<span>${label}</span></b>`
      : `<b class="lab">${label}</b>`);
  if (parts !== slide.shown) {
    slide.shown = parts;
    const focused = el.contains(document.activeElement) ? document.activeElement!.className : "";
    while (slide.face.nextSibling) slide.face.nextSibling.remove();
    slide.face.insertAdjacentHTML("afterend", parts);
    if (focused) el.querySelector<HTMLElement>(`button.${focused.split(" ")[0]}`)?.focus();
  }
  if (isBad && !wasBad) {
    setFace(slide, html(`<div class="win none">${icon("warn")}<b>Didn’t work</b></div>`), "none");
    slide.faceOf = null;
  } else if ((wasBad && !isBad) || (wasNew && !isNew) || width > slide.width || (isNew && !wasNew)) {
    if (!isNew) slide.faceOf = null;
    slide.width = Math.max(width, slide.width);
    if (slide.seen) void fill(slide);
  }
}

/** The ending of a new file: without a background, a JPG becomes a PNG */
function newLabel({ results, to }: Item): string {
  const ending = endingOf(results[0].name);
  return !to || (ending && ending !== to.format.extension.toLowerCase()) ? ending.toUpperCase().slice(0, 6) : shortName(to.format);
}

const box = html(`<section class="pile"><div class="loose"></div><div class="tray"></div><p class="q under"></p></section>`);
const [loose, tray, under] = box.children as unknown as HTMLElement[];

export function drawPile(table: Table): HTMLElement {
  const { items, view, packed } = table, n = items.length, rest = n - LOOSE;
  const isBusy = view === "work" || view === "done", isOpen = table.isOpen && n > LOOSE;
  box.className = `pile v-${packed && isBusy ? "packed" : view} ${isOpen && !packed ? "all" : ""}`;
  box.setAttribute("aria-label", packed ? "Your new archives" : view === "done" ? "Your new files" : "Your files");

  if (packed && view === "done") drawPacked(items, packed);
  else {
    const visible = isOpen || !isWide.matches ? items : items.slice(0, LOOSE), places = PLACES[Math.min(LOOSE, n)] ?? [];
    const els = visible.map((item, i) => {
      const slide = slideOf(item);
      paint(slide, table, isOpen && isWide.matches ? null : places[i] ?? places.at(-1)!);
      return slide.el;
    });
    if (els.length !== loose.children.length || els.some((el, i) => loose.children[i] !== el)) loose.replaceChildren(...els);
  }

  const more = !isOpen && n > LOOSE && !packed;
  tray.classList.toggle("busy", isBusy);
  tray.innerHTML = (isBusy ? `<p>${more ? `The other ${rest.toLocaleString("en")}` : view === "done" ? "Your originals are unchanged" : "Files stay on this device"}</p>`
    : `<button data-do="add">${icon("plus")}Add more files</button>`)
    + `<div class="slots" aria-hidden="true">${"<i></i>".repeat(isBusy && n <= LOOSE ? 16 : SLOTS)}</div>`;
  if (more && isWide.matches) items.slice(LOOSE, LOOSE + SLOTS).forEach((item, i) => fillSlot(tray.querySelector(`.slots`)!.children[i] as HTMLElement, item, view));

  const text = table.folder && !isBusy ? `From the folder “${escapeHtml(table.folder)}”.`
    : isOpen ? `All ${count(n)}.` : isBusy ? "" : more ? `${rest.toLocaleString("en")} more ${rest === 1 ? "stands" : "stand"} in this tray.` : "Up to six files lie loose. Any more stand in this tray.";
  under.innerHTML = packed && isBusy ? "" : `<span>${text}</span><span class="un">${n > LOOSE ? `<button data-do="all" aria-expanded="${isOpen}">${isOpen ? "Show fewer" : `See all ${n.toLocaleString("en")}`}</button>` : ""}${
    isBusy ? "" : `<button data-do="clear">Clear table</button>`}</span>`;
  return box;
}

function fillSlot(slot: HTMLElement, item: Item, view: View) {
  const paintSlot = (preview?: Preview) => {
    slot.className = `in ${item.kind === "snd" ? "snd" : item.kind} ${view === "work" || view === "done" ? item.status : ""}`;
    if (preview?.url) slot.style.backgroundImage = `url(${preview.url})`;
  };
  paintSlot(readyPreview(item.file));
  if (!readyPreview(item.file)) void getPreview(item.file, item.kind, 300, false).then(preview => { if (slot.isConnected) paintSlot(preview); });
}

/** Only the marks of the files, while they are converted */
export function updatePile(table: Table) {
  for (const item of table.items) {
    const slide = slides.get(item.file);
    if (!slide?.el.isConnected) continue;
    slide.item = item;
    const [w, a] = [slide.el.style.getPropertyValue("--w"), slide.el.style.getPropertyValue("--a")];
    if (slide.el.classList.contains(`w-${item.status}`)) continue;
    paint(slide, table, table.isOpen && isWide.matches ? null
      : [...["--x", "--y"].map(n => +slide.el.style.getPropertyValue(n)), +w, +slide.el.style.getPropertyValue("--h"), parseFloat(a)]);
  }
  if (table.isOpen) return;
  table.items.slice(LOOSE, LOOSE + SLOTS).forEach((item, i) => tray.querySelector(".slots")?.children[i]?.classList.toggle("done", item.status === "done"));
}

function drawPacked(items: Item[], packed: Packed[]) {
  const n = packed.length, inside = items.slice(0, 5);
  loose.replaceChildren(...packed.map(({ kind, files }, i) => {
    const [x, y, w, h] = n === 1 ? [86, 96, 430, 300] : [i % 2 * 312 + 6, 40 + Math.floor(i / 2) * 200, 280, 110];
    const name = escapeHtml(files.length === 1 ? files[0].name : `${count(files.length)}, each .gz`);
    return html(`<figure class="slide ${n === 1 ? "" : "sm"}" style="--p:none;--x:${x};--y:${y};--w:${w};--h:${h};--a:${i % 2 ? 1.2 : -1}deg">
      <div class="win box" style="--n:${inside.length}">${inside.map((item, j) => {
        const url = readyPreview(item.file)?.url;
        return `<i class="${item.kind}" style="--j:${j}${url ? `;background-image:url(${url})` : ""}"></i>`;
      }).join("")}</div>
      <figcaption><b class="nm" title="${name}">${name}</b><span>${formatFileSize(sumOf(files))}</span></figcaption>
      <button class="lab get" data-packed="${i}" aria-label="Download ${name}">${icon("down")}<span>${packName(kind)}</span></button></figure>`);
  }));
}

/** The pictures made of results are no longer needed */
export function forgetResults(items: Item[]) {
  for (const result of items.flatMap(i => i.results)) {
    const file = resultFiles.get(result);
    if (file) forget(file);
    resultFiles.delete(result);
  }
}

/** The file that a slide belongs to */
export const fileAt = (el: Element) => (el.closest(".slide") as (HTMLElement & { file?: File }) | null)?.file;
