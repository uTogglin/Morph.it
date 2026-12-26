import { applyFileCompression, type CompressionNote, type CompressionStep, QUALITY_PRESETS } from "../../compress.ts";
import { checkMemoryForFiles, triggerDownload } from "../../app/files.ts";
import { downloadFile } from "../../app/output-tray.ts";
import { applyMetadataStrip } from "../../media/metadata.ts";
import { onSetting, settings } from "../../settings/store.ts";
import { arrowKeys, escapeHtml, initStart, markChosen, note, progressBar } from "../../ui/kit.ts";
import { withUniqueNames } from "../../utils/file-utils.ts";
import { forget, lookAt, type Look } from "./frames.ts";
import { icon } from "./icons.ts";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const page = $("compress-page");

type Reason = CompressionNote["reason"];
interface Result { name: string; blob: Blob; reason?: Reason; metadataKept: boolean }
interface Video { file: File; look?: Look; result?: Result }
type View = "empty" | "pick" | "working" | "done";

let videos: Video[] = [];
let view: View = "empty";

const MB = 1024 * 1024;
const QUALITY = {
  small: ["Smaller", "You will see the difference"],
  balanced: ["Balanced", "Right for most videos"],
  best: ["Best", "Looks the same, but saves the least"],
} as const;
const LIMITS = [[20, "Discord"], [50, "Discord Basic"], [500, "Discord Nitro"], [15, "X"], [512, "X Premium"]] as const;
const VIDEO_EXTS = new Set(["mp4", "webm", "avi", "mov", "mkv", "flv", "wmv", "ogv", "m4v", "3gp", "ts", "mts", "hevc", "h265", "gif"]);

const many = () => videos.length > 1;
const extOf = (name: string) => name.split(".").pop()?.toLowerCase() ?? "";
const isGif = (file: File) => extOf(file.name) === "gif";
const sum = (sizes: number[]) => sizes.reduce((a, b) => a + b, 0);
/** The type of what was written: MOV and TS come back as MP4, a WebM fallback as WebM */
const mimeOfName = (name: string) => ({ mp4: "video/mp4", webm: "video/webm", mkv: "video/x-matroska", gif: "image/gif" } as Record<string, string>)[extOf(name)] ?? "application/octet-stream";
/** "184 MB", "61.5 MB", "38 KB" */
function size(bytes: number): string {
  const [value, unit] = bytes < 1000 ? [bytes, "bytes"] : bytes < MB ? [bytes / 1024, "KB"] : bytes < 1000 * MB ? [bytes / MB, "MB"] : [bytes / MB / 1024, "GB"];
  return `${+value.toFixed(unit === "GB" ? 2 : value < 100 && unit !== "KB" ? 1 : 0)} ${unit}`;
}
const clock = (seconds: number) => {
  const s = Math.max(1, Math.round(seconds)), two = (n: number) => String(n).padStart(2, "0");
  return s < 3600 ? `${Math.floor(s / 60)}:${two(s % 60)}` : `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
};
/** Under the limit already, so nothing will happen to it */
const fits = (file: File) => settings.compressTarget > 0 && file.size <= settings.compressTarget * MB
  && !(settings.compressWebm && !isGif(file) && extOf(file.name) !== "webm");

// ── Files ──
initStart($("compress-start"), { input: $<HTMLInputElement>("compress-file-input"), onFiles: addFiles });
$("cz-add").addEventListener("click", () => $("compress-file-input").click());
$("cz-clear").addEventListener("click", clear);

/** Adds videos, from the file picker, another tool, dropped or pasted */
export function addFiles(files: File[]) {
  if (view === "working") {
    $("cz-note").replaceChildren(note("More videos can be added when this is done."));
    return;
  }
  const good = files.filter(f => f.type.startsWith("video/") || f.type === "image/gif" || VIDEO_EXTS.has(extOf(f.name)));
  if (view === "done" && good.length) for (const video of videos) video.result = undefined;
  const known = new Set(videos.map(({ file: f }) => `${f.name}|${f.size}`));
  for (const file of good) {
    if (known.has(`${file.name}|${file.size}`)) continue;
    known.add(`${file.name}|${file.size}`);
    videos.push({ file });
  }
  $("cz-wrong").replaceChildren(...good.length || view !== "empty" ? [] : [note(files.length > 1 ? "These are not videos or GIFs." : `${files[0]?.name ?? "This"} is not a video or a GIF.`, { bad: true })]);
  if (!good.length) return;
  show("pick");
  void findLooks();
}

function clear() {
  for (const video of videos) forget(video.look);
  videos = [];
  show("empty");
}

let looking = false;
/** One video after the other, so that a long list doesn't open dozens of decoders at once */
async function findLooks() {
  if (looking) return;
  looking = true;
  try {
    for (let video; (video = videos.find(v => !v.look));) {
      video.look = await lookAt(video.file);
      if (videos.includes(video)) drawPile();
      else forget(video.look);
    }
  } finally {
    looking = false;
  }
}

// ── Slides ──
function labelOf({ file, result }: Video, i: number): string {
  if (view === "pick") return settings.compressTarget > 0 ? fits(file) ? "Stays" : `Under ${settings.compressTarget} MB` : QUALITY[settings.compressQuality][0];
  if (!result || view === "working" && i >= at) return "";
  return isOriginal(result) ? "Original" : size(result.blob.size);
}

function drawPile() {
  page.classList.toggle("many", many());
  page.classList.toggle("crowd", videos.length > 5);
  $("cz-pile").innerHTML = videos.map((video, i) => {
    const { file, look } = video, name = escapeHtml(file.name), label = labelOf(video, i);
    const film = look?.picture ? `<img src="${look.picture}" alt="">` : `<div class="cz-blank">${look ? escapeHtml(extOf(file.name).toUpperCase()) : ""}</div>`;
    return `<figure class="slide${view === "working" && i === at && many() ? " chosen" : ""}${look?.tall ? " tall" : ""}"${look?.small ? ` style="--p:url(${look.small})"` : ""}>` +
      `<div class="win cz-film">${film}${look?.seconds ? `<time>${clock(look.seconds)}</time>` : ""}</div>` +
      `<figcaption><b title="${name}">${name}</b><span>${size(file.size)}</span></figcaption>${label ? `<b class="lab">${label}</b>` : ""}` +
      `${many() && view === "pick" ? `<button type="button" class="cz-rm" data-rm="${i}" aria-label="Remove ${name}">${icon("x")}</button>` : ""}</figure>`;
  }).join("");
}
$("cz-pile").addEventListener("click", e => {
  const button = (e.target as HTMLElement).closest<HTMLElement>("[data-rm]");
  if (!button) return;
  const i = +button.dataset.rm!;
  forget(videos.splice(i, 1)[0].look);
  show("pick");
  ($("cz-pile").querySelector<HTMLElement>(`[data-rm="${Math.min(i, videos.length - 1)}"]`) ?? $("cz-add")).focus();
});
page.querySelector(".cz-slots")!.innerHTML = "<i></i>".repeat(20);

// ── How small ──
$("cz-quality").innerHTML = Object.entries(QUALITY).map(([value, [name, about]]) =>
  `<button type="button" class="st-b" role="radio" data-quality="${value}"><b>${name}</b><span>${about}</span></button>`).join("");
$("cz-limits").innerHTML = LIMITS.map(([mb, name]) =>
  `<button type="button" class="st-b" role="radio" data-mb="${mb}"><b>${mb} MB</b><span>${name}</span></button>`).join("") +
  `<label class="st-b cz-own"><span class="cz-field"><input id="cz-own" inputmode="decimal" maxlength="6" placeholder="–" autocomplete="off" aria-label="Your own limit in MB"><b>MB</b></span><span>Your own limit</span></label>`;

const own = $<HTMLInputElement>("cz-own"), type = $<HTMLSelectElement>("cz-type"), speed = $<HTMLSelectElement>("cz-speed");
const radios = [...$("cz-aim").querySelectorAll<HTMLElement>("[role=radio]")];
/** The limit was typed, even if it is one of the usual ones */
let typed = false;

function choose(button: HTMLElement) {
  typed = false;
  if (button.dataset.quality) {
    settings.compressQuality = button.dataset.quality as typeof settings.compressQuality;
    settings.compressTarget = 0;
  } else settings.compressTarget = +button.dataset.mb!;
  drawChoice();
}
$("cz-aim").addEventListener("click", e => {
  const button = (e.target as HTMLElement).closest<HTMLElement>("[role=radio]");
  if (button) choose(button);
});
arrowKeys($("cz-aim"), radios, choose);
own.addEventListener("input", () => {
  const value = Math.round(parseFloat(own.value.replace(",", ".")) * 100) / 100;
  typed = value > 0;
  settings.compressTarget = typed ? Math.min(9999, value) : 0;
  drawChoice();
});
own.addEventListener("keydown", e => { if (e.key === "Enter") $("compress-button").click(); });
type.addEventListener("change", () => {
  settings.compressWebm = type.value === "webm";
  if (type.value !== "webm") settings.compressCodec = type.value as typeof settings.compressCodec;
});
speed.addEventListener("change", () => { settings.compressSpeed = speed.value as typeof settings.compressSpeed; });

function drawChoice() {
  const limit = settings.compressTarget, isOwn = limit > 0 && (typed || !LIMITS.some(([mb]) => mb === limit));
  markChosen(radios, b => b.dataset.quality ? !limit && b.dataset.quality === settings.compressQuality : !isOwn && +b.dataset.mb! === limit);
  own.closest(".cz-own")!.classList.toggle("on", isOwn);
  if (document.activeElement !== own) own.value = isOwn ? String(limit) : "";
  type.value = settings.compressWebm ? "webm" : settings.compressCodec;
  speed.value = settings.compressSpeed;
  if (view !== "pick") return;

  drawPile();
  const gifs = videos.filter(v => isGif(v.file)).length;
  const hint = [type.value === "h265" || type.value === "av1" ? "May not play on older devices." : "", gifs ? gifs === videos.length ? "A GIF stays a GIF." : "GIFs stay GIFs." : ""].filter(Boolean).join(" ");
  $("cz-hint").textContent = hint;
  $("cz-hint").hidden = !hint;
  const sizes = videos.map(v => v.file.size), all = sum(sizes), stay = videos.every(v => fits(v.file));
  $("cz-now").textContent = `${size(all)} now`;
  $("cz-then").textContent = !limit ? "The new size depends on the video"
    : stay ? many() ? "All fit already, nothing changes" : "Fits already, nothing changes"
    : many() ? `Each under ${limit} MB` : `Under ${limit} MB`;
  $("cz-bar").hidden = !limit;
  $("cz-bar").style.setProperty("--w", `${stay ? 100 : sum(sizes.map(s => Math.min(s, limit * MB))) / all * 100}%`);
  $("compress-button").textContent = many() ? `Compress ${videos.length} videos` : "Compress video";
  $("cz-total").textContent = many() ? `${videos.length} videos, ${size(all)} in all. The same choice for each.` : "";
}
onSetting(["compressTarget", "compressQuality", "compressWebm", "compressCodec", "compressSpeed"], drawChoice);

// ── Working ──
const bar = progressBar();
$("cz-progress").append(bar.el);
/** The video that is being worked on */
let at = 0;
let stop: AbortController | null = null;
/** The limit of this run in MB, 0 for none */
let runLimit = 0;
/** The last run, so that a new one only starts when the memory of a cancelled one is free */
let last: Promise<unknown> = Promise.resolve();

function progress(part: number | null) {
  bar.set(part);
  $("cz-percent").innerHTML = part === null ? `<span>Getting ready</span>` : `${Math.floor(part * 100)}<small>%</small>`;
}

function step(now: CompressionStep, limit: number) {
  const text: Partial<Record<CompressionStep, string>> = {
    loading: "This video needs an extra part, which is downloaded the first time.",
    again: `It was still over ${limit} MB, so it is made again, smaller.`,
    h264: "This browser can’t make H.265 videos, so this one is made as H.264.",
    webm: `Only a WebM video can get under ${limit} MB, so it is made as one.`,
  };
  if (now === "loading" && $("cz-note").childElementCount) return;
  $("cz-note").replaceChildren(...text[now] ? [note(text[now])] : []);
}

$("compress-button").addEventListener("click", () => {
  if (view !== "pick" || !checkMemoryForFiles(videos.map(v => v.file))) return;
  const { signal } = stop = new AbortController();
  for (const video of videos) video.result = undefined;
  at = 0;
  $("cz-work-title").textContent = many() ? "Making them smaller" : "Making it smaller";
  $("cz-note").replaceChildren();
  progress(0);
  show("working");
  window.scrollTo(0, 0);
  $("cz-work-title").focus({ preventScroll: true });
  last = last.then(() => compressAll(signal)).catch(error => {
    if (signal.aborted) return;
    console.error("[compress]", error);
    show("pick");
  });
});

$("cz-cancel").addEventListener("click", () => {
  stop?.abort();
  for (const video of videos) video.result = undefined;
  show("pick");
  $("compress-button").focus({ preventScroll: true });
});

async function compressAll(signal: AbortSignal) {
  const { compressTarget: limit, compressMode, compressSpeed, compressQuality, compressCodec, compressWebm, privacy } = settings;
  const table = videos;
  runLimit = limit;
  const compress = async ({ file }: Video): Promise<Result> => {
    if (fits(file) && !privacy) return { name: file.name, blob: file, reason: "under-target", metadataKept: false };
    const notes: CompressionNote[] = [];
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const input = await applyMetadataStrip([{ name: file.name, bytes }]);
      const [out] = await applyFileCompression(input, limit * MB, compressMode, compressSpeed, QUALITY_PRESETS[compressQuality].crf,
        compressCodec, compressWebm, compressQuality, notes, { signal, onProgress: progress, onStep: now => step(now, limit) });
      return {
        name: out.name,
        blob: out.bytes === bytes ? file : new Blob([out.bytes as BlobPart], { type: out.name === file.name ? file.type : mimeOfName(out.name) }),
        reason: notes.find(n => n.reason !== "metadata-kept")?.reason,
        metadataKept: notes.some(n => n.reason === "metadata-kept"),
      };
    } catch (error) {
      signal.throwIfAborted();
      // It can't even be read, e.g. because it was moved or is larger than the browser can hold
      console.error(`[compress] "${file.name}":`, error);
      return { name: file.name, blob: file, reason: "failed", metadataKept: false };
    }
  };

  for (at = 0; at < table.length; at++) {
    signal.throwIfAborted();
    const { file } = table[at];
    $("cz-name").textContent = file.name;
    $("cz-which").textContent = table.length > 1 ? `Video ${at + 1} of ${table.length}` : limit && !fits(file) ? `${size(file.size)}, to under ${limit} MB` : size(file.size);
    drawPile();
    table[at].result = await compress(table[at]);
  }
  signal.throwIfAborted();
  withUniqueNames(table.map(v => v.result!)).forEach((result, i) => { table[i].result = result; });
  progress(1);
  const kept = table.length === 1 && table[0].result!.blob === table[0].file;
  if (!kept) await deliver(table, signal);
  signal.throwIfAborted();
  stop = null;
  drawDone(!kept && settings.autoDownload);
  show("done");
  $("cz-done-title").focus({ preventScroll: true });
  window.scrollTo(0, 0);
}

// ── Saving ──
const bytesOf = async (blob: Blob) => new Uint8Array(await blob.arrayBuffer());

async function zipOf(table: Video[]): Promise<Uint8Array> {
  const zip = new (await import("jszip")).default();
  for (const { result } of table) zip.file(result!.name, result!.blob);
  return zip.generateAsync({ type: "uint8array" });
}

/** To the finished files, and to the downloads if they should go there by themselves */
async function deliver(table: Video[], signal: AbortSignal) {
  if (table.length > 1 && settings.zipResults) {
    const zip = await zipOf(table);
    signal.throwIfAborted();
    downloadFile(zip, "compressed.zip");
    return;
  }
  for (const { result } of table) {
    const bytes = await bytesOf(result!.blob);
    signal.throwIfAborted();
    downloadFile(bytes, result!.name);
  }
}

function save(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  triggerDownload(url, name);
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

async function saveAll() {
  if (many() && settings.zipResults) save(new Blob([await zipOf(videos) as BlobPart], { type: "application/zip" }), "compressed.zip");
  else for (const { result } of videos) save(result!.blob, result!.name);
}

// ── Done ──
const isOriginal = ({ reason }: Result) => !!reason && reason !== "over-target";
const percentLess = (before: number, after: number) => Math.min(99, Math.round((1 - after / before) * 100));
/** "12% smaller", or how much larger it became, which only a new video type can do */
const change = (before: number, after: number) => after < before ? `${Math.max(1, percentLess(before, after))}% smaller` : `${size(after - before)} bigger`;

function strip(name: string, bytes: number, most: number, small: string | null | undefined, old = false) {
  return `<p>${name}<b>${size(bytes)}</b></p><div class="cz-reel${old ? " was" : ""}" style="width:${Math.max(1.5, bytes / most * 100)}%">` +
    `<i${small ? ` style="background-image:url(${small})"` : ""}></i></div>`;
}
const button = (text: string, act: string, main = false, name?: "down") =>
  `<button type="button" class="${main ? "go" : "st-b"}" data-act="${act}">${name ? icon(name) : ""}${main ? `<span>${text}</span>` : `<b>${text}</b>`}</button>`;

function drawDone(saved: boolean) {
  const limit = runLimit, results = videos.map(v => v.result!);
  const before = sum(videos.map(v => v.file.size)), after = sum(results.map(r => r.blob.size));
  let title: string, lead: string[], html: string, acts: string;
  const download = saved ? "Download again" : many() ? `Download ${videos.length} videos` : "Download video";

  if (many()) {
    const why: Partial<Record<Reason, string>> = {
      "under-target": "Fits already, original kept",
      "not-smaller": "Would not get smaller, original kept",
      failed: "Could not be compressed, original kept",
    };
    title = after < before ? `${size(before - after)} saved` : "Nothing got smaller";
    lead = [`${size(before)} before, ${size(after)} now.`];
    html = `<ul class="cz-rows">${videos.map(({ file }, i) => {
      const { name, blob, reason } = results[i], b = file.size, a = blob.size;
      const text = reason && why[reason] || change(b, a) + (reason === "over-target" ? `, but not under ${limit} MB` : "");
      return `<li${reason === "failed" ? ' class="bad"' : ""}><b title="${escapeHtml(name)}">${escapeHtml(name)}</b><span>${text}</span><p>${isOriginal(results[i]) ? "" : `<s>${size(b)}</s> `}${size(a)}</p>` +
        `<button type="button" class="cz-save" data-save="${i}" aria-label="Download ${escapeHtml(name)}">${icon("down")}</button>` +
        `<div class="cz-bar"><i style="--w:${Math.min(100, a / b * 100)}%"></i></div></li>`;
    }).join("")}</ul>`;
    acts = button(download, "save", true, "down") + button("Change the size", "back") + button("Other videos", "new");
  } else {
    const [{ file, look }] = videos, [{ name, reason }] = results, small = look?.small;
    if (isOriginal(results[0])) {
      const [t, l] = {
        "under-target": ["It fits already", `It is under ${limit} MB, so you get your original back.`],
        "not-smaller": ["It didn’t get smaller", "Compressing would have made it bigger, so you get your original back."],
        failed: ["This video didn’t work", "It could not be compressed, so you get your original back. Nothing about it has changed."],
      }[reason as "failed"];
      title = t;
      lead = [l];
      html = `<div class="cz-ba">${strip("Your original", after, after, small)}</div>`;
      acts = (reason === "failed" ? button("Another video", "new", true) : button("Try another size", "back", true))
        + button("Download original", "save") + (reason === "failed" ? button("Change the settings", "back") : button("Another video", "new"));
    } else {
      const most = Math.max(before, after);
      title = reason === "over-target" ? after < before ? "Smaller, but not enough" : "It didn’t get smaller" : after < before ? change(before, after) : "Saved, but not smaller";
      lead = [reason === "over-target" ? `It could not get under ${limit} MB. This is as small as it goes.` : after < before ? `You save ${size(before - after)}.` : `As a WebM video it is ${change(before, after)}.`];
      if (extOf(name) !== extOf(file.name) && after < before) lead.push("It is a WebM video now.");
      html = `<div class="cz-ba">${strip("Before", before, most, small, true)}${strip("After", after, most, small)}</div>`;
      acts = button(download, "save", true, "down") + button("Change the size", "back") + button("Another video", "new");
    }
  }
  if (saved) lead.push(many() ? "They are in your downloads." : "It is in your downloads.");
  $("cz-done-title").textContent = title;
  $("cz-lead").textContent = lead.join(" ");
  $("cz-result").innerHTML = html;
  $("cz-acts").innerHTML = acts;
  const left = videos.filter(v => v.result!.metadataKept).map(v => v.file.name);
  if (left.length) $("cz-result").append(note(`Details like place and camera could not be removed from ${left.slice(0, 5).join(", ")}${left.length > 5 ? ` and ${left.length - 5} more` : ""}.`, { bad: true }));
}
$("cz-result").addEventListener("click", e => {
  const i = (e.target as HTMLElement).closest<HTMLElement>("[data-save]")?.dataset.save;
  if (i) save(videos[+i].result!.blob, videos[+i].result!.name);
});
$("cz-acts").addEventListener("click", e => {
  const act = (e.target as HTMLElement).closest<HTMLElement>("[data-act]")?.dataset.act;
  if (act === "save") void saveAll();
  if (act === "new") { clear(); $("compress-start").querySelector<HTMLElement>(".go")!.focus(); }
  if (act === "back") {
    for (const video of videos) video.result = undefined;
    show("pick");
    window.scrollTo(0, 0);
    (radios.find(b => b.tabIndex === 0) ?? own).focus({ preventScroll: true });
  }
});

// ── Moments ──
function show(next: View) {
  if (next === "pick" && !videos.length) next = "empty";
  view = next;
  page.dataset.view = view;
  for (const part of page.querySelectorAll<HTMLElement>("[data-on]")) part.hidden = !part.dataset.on!.split(" ").includes(view);
  drawChoice();
  if (view !== "pick") drawPile();
}
show("empty");
