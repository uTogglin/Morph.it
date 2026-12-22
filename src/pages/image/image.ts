/** Quick jobs on pictures. pictures.ts keeps the pictures and their steps, this file shows them. */
import { checkMemoryForFiles, formatFileSize, triggerDownload } from "../../app/files.ts";
import { saveRecentFile } from "../../app/recent.ts";
import { openTool } from "../../app/shell.ts";
import { state } from "../../app/state.ts";
import { applyCutout, resizePicture, savePicture } from "../../media/images.ts";
import { DEFAULT_CHANGER, DEFAULT_MAKER, generateImageViaOpenRouter, PICTURE_MODELS } from "../../media/openrouter.ts";
import { onSetting, settings, type Settings } from "../../settings/store.ts";
import { choice, dropdown, dropFiles, escapeHtml, html, initStart, note, progressBar, switchButton } from "../../ui/kit.ts";
import { handover, supported, tooSmall } from "./handover.ts";
import { icon } from "./icons.ts";
import { askKey, askWhat, popup as openPop } from "./popups.ts";
import { addPicture, addStep, baseName, drawSvg, isUnsaved, pictures, readStep, removePicture, stepOf, type Job, type Pic, type Step, type Tool } from "./pictures.ts";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(`qi-${id}`) as T;
const page = document.getElementById("quick-image-page")!;
const input = $<HTMLInputElement>("file-input");
const win = $("win"), ops = $("ops"), go = $<HTMLButtonElement>("go"), plate = $("plate");

type View = "empty" | "make" | "work";
let view: View = "empty";
let current: Pic | null = null;
let tool: Tool | null = null;

const STAYS = "The picture stays on this device.";
const FORMATS = { png: ["PNG", "image/png", "Keeps see-through areas"], webp: ["WebP", "image/webp", "Smaller, keeps see-through areas"], jpg: ["JPG", "image/jpeg", "See-through areas turn white"] } as const;
type Format = keyof typeof FORMATS;
const COLOURS: [colour: string | undefined, name: string][] =
  [[undefined, "See-through"], ["#ffffff", "White"], ["#0d0d0f", "Black"], ["#abc9f7", "Pale blue"], ["#f2a58e", "Coral"], ["#cfe3cf", "Pale green"]];

const messageOf = (err: unknown) => (err as Error)?.message || String(err);
const sizeOf = (step: Step) => `${step.w} × ${step.h}`;
const mb = (bytes: number) => `${Math.round(bytes / 1048576)}`;

// ── Bringing pictures in ──
const isPicture = (f: File) => f.type.startsWith("image/") || /\.(hei[cf]|tiff?|avif|jpe?g|png|webp|gif|bmp|ico|svg|jxl|jp2|tga)$/i.test(f.name);

export function addFiles(files: File[]) {
  const psd = files.find(f => /\.ps[db]$/i.test(f.name));
  if (psd) return say(`${psd.name} opens in the full editor.`, false, ["Open it there", () => void openTool("image", { files: [psd] })]);
  const good = files.filter(isPicture);
  if (!good.length) return files.length ? say(`${files[0].name} is not a picture.`, true) : undefined;
  if (!checkMemoryForFiles(good)) return;
  say("");
  const added = good.map(f => ({ pic: addPicture(f.name), file: f }));
  current = added[0].pic;
  tool = "cut";
  show("work");
  for (const { pic, file } of added) void open(pic, file);
}

async function open(pic: Pic, file: File, more: Partial<Step> = {}) {
  const job = pic.job = newJob("Opening the picture", file.name);
  draw();
  try {
    const step = await readStep(file, more);
    if (job.stop.signal.aborted) return URL.revokeObjectURL(step.view);
    pic.job = null;
    addStep(pic, step);
    pic.saved = more.done ? null : stepOf(pic);
    if (step.partial) say(`${pic.name} is not complete: the end of the file is missing, and with it part of the picture.`, true);
    pic.format = step.ext === "jpg" || /\.hei[cf]$/i.test(pic.name) ? "jpg" : step.ext === "webp" ? "webp" : "png";
  } catch (err) {
    if (job.stop.signal.aborted) return;
    console.error(`[Image tools] ${pic.name} could not be opened:`, err);
    drop(pic);
    say(`${pic.name} could not be opened. It may be damaged, or not a picture.`, true);
  }
  draw();
}

/** A message on the screen that is open; "" takes it away */
function say(text: string, bad = false, action?: [string, () => void]) {
  for (const where of ["note", "start-note", "make-note"]) $(where).replaceChildren();
  if (!text) return;
  const run = action && [action[0], () => { say(""); action[1](); }] as [string, () => void];
  $({ work: "note", empty: "start-note", make: "make-note" }[view]).append(note(text, { bad, action: run }));
}

async function openAddress(address: string) {
  let url: URL;
  try { url = new URL(address); if (!/^https?:|^data:image/.test(url.href)) throw 0; } catch { return say("That is not a web address.", true); }
  say(`Fetching the picture from ${url.hostname || "the address"}…`);
  let resp: Response;
  try {
    resp = await fetch(url, { referrerPolicy: "no-referrer" });
  } catch {
    return say("This website does not let other pages fetch its pictures. Save the picture there, or copy it, and open it here.", true);
  }
  try {
    if (!resp.ok) throw new Error(resp.status === 404 ? "There is no picture at this address." : `The website answered with an error (${resp.status}).`);
    const blob = await resp.blob();
    if (/^text\/html/.test(blob.type)) throw new Error("This is the address of a web page, not of a picture.");
    let name = url.pathname.split("/").pop() || "";
    try { name = decodeURIComponent(name); } catch { /* stays as it is */ }
    if (url.protocol === "data:" || !name) name = "picture";
    if (!/\.\w{2,5}$/.test(name)) name += `.${blob.type.replace("image/", "").replace("jpeg", "jpg").replace(/\+.*/, "") || "png"}`;
    addFiles([new File([blob], name, { type: blob.type.startsWith("image/") ? blob.type : "image/png" })]);
  } catch (err) {
    say(messageOf(err), true);
  }
}

async function pasteCopied() {
  let items: ClipboardItems;
  try {
    items = await navigator.clipboard.read();
  } catch {
    return say("The browser did not let this page read what you copied. Allow it, or press Ctrl+V.", true);
  }
  for (const item of items) {
    const type = item.types.find(t => t.startsWith("image/"));
    if (type) return addFiles([new File([await item.getType(type)], `pasted.${type === "image/jpeg" ? "jpg" : type.replace("image/", "").replace(/\+.*/, "")}`, { type })]);
  }
  say("There is no copied picture.", true);
}

function addMore() {
  const popup = openPop(`<h2>Add a picture</h2><div class="ways"><button class="st-b" data-way="files" autofocus>${icon("folder")}Choose files</button>
    <button class="st-b" data-way="paste">${icon("paste")}Paste a copied picture</button>
    <form class="st-key"><input type="url" placeholder="Address of a picture on the web" aria-label="Address of a picture on the web" autocomplete="off" required><button>Open</button></form>
    <button class="st-b" data-way="make">${icon("ask")}Make a new picture<i class="st-on">Online</i></button></div>
    <div class="acts"><button class="st-b" data-close>Cancel</button></div>`);
  popup.el.addEventListener("click", e => {
    const way = (e.target as HTMLElement).closest<HTMLElement>("[data-way]")?.dataset.way;
    if (!way) return;
    popup.close();
    if (way === "files") input.click(); else if (way === "paste") void pasteCopied(); else show("make");
  });
  popup.el.querySelector("form")!.addEventListener("submit", e => {
    e.preventDefault();
    const address = popup.el.querySelector("input")!.value.trim();
    popup.close();
    void openAddress(address);
  });
}

function drop(pic: Pic) {
  const at = pictures.indexOf(pic);
  removePicture(pic);
  if (current === pic) { current = pictures[at] ?? pictures[at - 1] ?? null; tool = null; }
  if (!pictures.length && view === "work") show("empty"); else draw();
}

/** Asks first when work would be lost */
async function sure(lost: Pic[], title: string, button: string): Promise<boolean> {
  if (!lost.some(p => p.job || isUnsaved(p))) return true;
  const text = `${lost.length > 1 ? "Some pictures have" : "The picture has"} changes you have not saved.`;
  return await askWhat(title, text, [["yes", button]]) === "yes";
}

async function startAgain() {
  if (!await sure(pictures, "Start again?", "Start again")) return;
  for (const pic of [...pictures]) removePicture(pic);
  current = null;
  tool = null;
  show("empty");
}

// ── Jobs ──
const newJob = (title: string, text: string): Job => ({ title, text, part: null, amount: "", stop: new AbortController() });

/** Does one job for a picture and adds what comes out as its next step */
async function run(pic: Pic, title: string, text: string, work: (job: Job, step: Step) => Promise<Step>, again: () => void) {
  if (pic.job) return;
  const job = pic.job = newJob(title, text);
  pic.problem = null;
  draw();
  try {
    const stopped = new Promise<never>((_, reject) => job.stop.signal.addEventListener("abort", () => reject(job.stop.signal.reason)));
    addStep(pic, await Promise.race([work(job, stepOf(pic)), stopped]));
    pic.job = null;
    if (current === pic) tool = null;
  } catch (err) {
    pic.job = null;
    if (!job.stop.signal.aborted) {
      console.error(`[Image tools] ${title}:`, err);
      pic.problem = { text: messageOf(err), again };
    }
  }
  draw();
}

/** The picture in a form that others understand: upright pixels, and only the formats everyone reads */
const plain = async (step: Step): Promise<[file: Blob, ext: string]> => {
  if (step.turned) return [await savePicture(step.file, "image/jpeg"), "jpg"];
  return ["jpg", "png", "webp"].includes(step.ext) ? [step.file, step.ext] : [await savePicture(step.file, "image/png"), "png"];
};
const bytesOf = async (file: Blob) => new Uint8Array(await file.arrayBuffer());

async function cut(pic: Pic) {
  const online = settings.bgMode === "api";
  if (online && !settings.bgApiKey && !await askKey("bgApiKey")) return;
  void run(pic, online ? "Removing the background" : "Getting ready", online ? "The picture is sent to remove.bg." : STAYS, async (job, step) => {
    const more = { done: "Background removed", tool: "cut" as const };
    if (online) {
      const { removeBgViaApi } = await import("../../media/background.ts");
      const [file, ext] = await plain(step);
      const answer = await removeBgViaApi(await bytesOf(file), ext, job.stop.signal);
      // Free answers are small; their outline goes onto the picture itself
      return readStep(await applyCutout(file, new Blob([answer as BlobPart], { type: "image/png" })), more);
    }
    const { removeBackgroundLocally } = await import("../../bg-removal.ts");
    const png = await removeBackgroundLocally(await bytesOf(step.file), step.file.type, {
      model: settings.bgModel, keepGraphics: settings.bgCorrection, signal: job.stop.signal,
      onProgress(message, part, bytes) {
        if (bytes) downloading(job, "Downloading the background tool", bytes);
        else tell(job, message.startsWith("Removing") ? "Removing the background" : "Getting ready", STAYS);
      },
    });
    return readStep(new Blob([png as BlobPart], { type: "image/png" }), more);
  }, () => void cut(pic));
}

function resize(pic: Pic, w: number, h: number) {
  void run(pic, "Resizing", STAYS, async (_, step) => {
    const file = step.svg ? await drawSvg(step.svg, w, h) : await resizePicture(step.file, step.ext, w, h);
    return readStep(file, { done: "Resized", tool: "resize", colour: step.colour, svg: step.svg });
  }, () => resize(pic, w, h));
}

function erase(pic: Pic) {
  void run(pic, "Getting ready", STAYS, async (job, step) => {
    const { removeObject } = await import("../../media/inpaint.ts");
    const scale = Math.min(1, 2048 / Math.max(step.w, step.h));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(step.w * scale));
    canvas.height = Math.max(1, Math.round(step.h * scale));
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    ctx.scale(canvas.width / step.w, canvas.height / step.h);
    ctx.lineCap = ctx.lineJoin = "round";
    for (const { width, points } of pic.paint) {
      ctx.lineWidth = width;
      ctx.stroke(new Path2D(pathOf(points)));
    }
    const file = await removeObject(step.file, ctx.getImageData(0, 0, canvas.width, canvas.height), {
      signal: job.stop.signal,
      onProgress: bytes => bytes ? downloading(job, "Downloading the tool", bytes) : tell(job, "Filling the gap", STAYS),
    });
    const next = await readStep(file, { done: "Object removed", tool: "erase", colour: step.colour });
    pic.paint = [];
    return next;
  }, () => erase(pic));
}

let changer = DEFAULT_CHANGER;
const wishes = new WeakMap<Pic, string>();
async function change(pic: Pic) {
  const wish = wishes.get(pic)?.trim();
  if (!wish) return;
  if (!settings.openrouterKey && !await askKey("openrouterKey")) return;
  void run(pic, "Changing the picture", "Sent to OpenRouter. This can take a minute.", async (job, step) => {
    const small = await savePicture(step.file, "image/png", step.colour, 2048);
    const answer = await generateImageViaOpenRouter(wish, changer, `${step.w}x${step.h}`, false, step.w, step.h, await small.arrayBuffer(), job.stop.signal);
    return readStep(new Blob([answer as BlobPart]), { done: "Changed with AI", tool: "ai" });
  }, () => void change(pic));
}

function setColour(colour: string | undefined) {
  const pic = current!, step = stepOf(pic);
  if (step.colour === colour) return;
  addStep(pic, { ...step, colour, before: step.before ?? "" });
  draw();
}

function tell(job: Job, title: string, text: string, part: number | null = null, amount = "") {
  Object.assign(job, { title, text, part, amount });
  if (current?.job === job) showJob(job);
}
const downloading = (job: Job, title: string, { loaded, total }: { loaded: number; total: number }) =>
  tell(job, title, settings.cacheModels === "yes" ? "It is downloaded once and then stays on this device." : STAYS, total ? loaded / total : null, total ? `${mb(loaded)} of ${mb(total)} MB` : `${mb(loaded)} MB`);

// ── Showing it ──
function show(next: View) {
  view = next;
  $("empty").hidden = view !== "empty";
  $("make").hidden = view !== "make";
  $("work").hidden = view !== "work";
  if (view === "make") {
    page.querySelector(".back span")!.textContent = pictures.length ? "Back to your pictures" : "Open a picture instead";
    $("want").focus({ preventScroll: true });
  }
  if (view === "work") draw();
}

function draw() {
  if (view !== "work" || !current) return;
  const pic = current, step = stepOf(pic) as Step | undefined, busy = !!pic.job;
  drawShelf();
  for (const b of $("tools").querySelectorAll<HTMLButtonElement>("button")) {
    const on = b.dataset.tool !== undefined && b.dataset.tool === (tool ?? step?.tool);
    b.classList.toggle("on", on);
    if (b.dataset.tool) b.setAttribute("aria-pressed", String(b.dataset.tool === tool));
    b.disabled = busy;
  }
  button("undo").disabled = busy || !(pic.at > 0 || tool === "erase" && pic.paint.length);
  button("redo").disabled = busy || pic.at >= pic.steps.length - 1;
  for (const b of page.querySelectorAll<HTMLButtonElement>(".dock .full")) b.disabled = busy;
  $("behind").hidden = !step?.clear || !!tool || busy;
  if (!$("behind").hidden) drawSwatches($("behind").querySelector(".sws")!, COLOURS.slice(0, 4), true);

  plate.hidden = !step;
  if (step) {
    plate.style.setProperty("--ar", String(step.w / step.h));
    plate.style.setProperty("--p", `url(${step.view})`);
  }
  $("name").textContent = tool === "erase" && !busy ? "Paint over what should go" : !tool && step?.done || pic.name;
  $("sub").textContent = !step ? "" : tool === null && canCompare(step) && !busy ? `${sizeOf(step)}, slide to compare` : tool === "resize" ? "" : sizeOf(step);

  drawOps(pic, step);
  if (step) drawPicture(pic, step);
  drawGo();
}
const button = (what: string) => page.querySelector<HTMLButtonElement>(`.ur [data-do="${what}"]`)!;
const canCompare = (step: Step) => !!step.before;

const GO: Record<Tool, string> = { cut: "Remove background", resize: "Resize", erase: "Remove it", colour: "", ai: "Make the change" };
function drawGo() {
  const pic = current!;
  go.textContent = tool && GO[tool] || `Save as ${FORMATS[formatOf(pic)][0]}`;
  go.disabled = !!pic.job || !stepOf(pic) || (tool === "erase" && !pic.paint.length) || (tool === "ai" && !wishes.get(pic)?.trim()) || (tool === "resize" && !newSize());
}

function drawShelf() {
  const focused = (document.activeElement as HTMLElement | null)?.dataset.pic;
  $("shelf").replaceChildren(...pictures.map(pic => {
    const step = stepOf(pic) as Step | undefined, name = escapeHtml(pic.name);
    const el = html(`<figure class="slide${pic === current ? " chosen" : ""}${pic.job ? " busy" : ""}"${step ? ` style="--p:url(${step.view})"` : ""}>
      ${step ? `<img src="${step.view}" alt="" style="--h:${Math.round(132 / Math.max(.72, step.w / step.h))}px${step.colour ? `;background:${step.colour}` : ""}">` : `<div class="win"></div>`}<figcaption title="${name}">${name}</figcaption>
      <button type="button" class="pick" data-pic="${pic.id}" aria-label="${name}" aria-pressed="${pic === current}"></button>
      <button type="button" class="off" data-off="${pic.id}" aria-label="Take ${name} off the table">${icon("x")}</button></figure>`);
    return el;
  }));
  // Only the shelf: scrollIntoView would move the page too
  const shelf = $("shelf"), chosen = shelf.querySelector(".chosen")?.getBoundingClientRect(), box = shelf.getBoundingClientRect();
  if (chosen) shelf.scrollBy(Math.min(0, chosen.left - box.left) || Math.max(0, chosen.right - box.right), Math.min(0, chosen.top - box.top) || Math.max(0, chosen.bottom - box.bottom));
  if (focused) page.querySelector<HTMLElement>(`[data-pic="${focused}"]`)?.focus({ preventScroll: true });
}

let shownPicture = "";
function drawPicture(pic: Pic, step: Step) {
  const compare = canCompare(step) && !tool && !pic.job;
  const painting = tool === "erase", sizing = tool === "resize" && !pic.job && !pic.problem;
  const key = [step.view, step.colour, compare, sizing || tool, !!pic.job, pic.id].join("|");
  if (key === shownPicture) return;
  shownPicture = key;
  win.className = `win${step.clear && !step.colour ? " check" : ""}${sizing ? " rs" : ""}${compare ? " c" : ""}`;
  win.style.background = step.colour ?? "";
  win.onpointerdown = win.onpointermove = null;
  win.innerHTML = `<img src="${step.view}" alt="${escapeHtml(pic.name)}" draggable="false">` + (compare
    ? `<img src="${step.before}" class="was" alt="" draggable="false"><b class="tag" style="left:14px">Before</b><b class="tag" style="right:14px">After</b>
      <div class="cmp" tabindex="0" role="slider" aria-label="Compare before and after" aria-valuemin="0" aria-valuemax="100">${icon("sides")}</div>` : "");
  if (compare) initCompare();
  if (sizing) {
    win.insertAdjacentHTML("beforeend", `<div class="ghost"></div><b class="sizes"></b>`);
    showNewSize();
  }
  if (painting) initPaint(pic, step);
}

function initCompare() {
  const was = win.querySelector<HTMLElement>(".was")!, bar = win.querySelector<HTMLElement>(".cmp")!;
  let at = 50;
  const put = (to: number) => {
    at = Math.max(0, Math.min(100, to));
    was.style.clipPath = `inset(0 ${100 - at}% 0 0)`;
    bar.style.left = `${at}%`;
    bar.setAttribute("aria-valuenow", String(Math.round(at)));
  };
  const follow = (e: PointerEvent) => { const r = win.getBoundingClientRect(); put((e.clientX - r.left) / r.width * 100); };
  put(50);
  win.onpointerdown = e => { e.preventDefault(); win.setPointerCapture(e.pointerId); follow(e); bar.focus({ preventScroll: true }); };
  win.onpointermove = e => { if (e.buttons) follow(e); };
  bar.addEventListener("keydown", e => {
    const step = { ArrowLeft: -2, ArrowDown: -2, ArrowRight: 2, ArrowUp: 2, PageDown: -10, PageUp: 10, Home: -100, End: 100 }[e.key];
    if (step) { e.preventDefault(); put(at + step); }
  });
}

// ── Painting over an object ──
/** Width of the brush on the screen */
let brush = 46;
let setBrush: (size: number) => void = () => {};
const pathOf = (points: [number, number][]) => `M${points.map(p => p.join(" ")).join("L")}${points.length < 2 ? "l.1 0" : ""}`;

function initPaint(pic: Pic, step: Step) {
  win.insertAdjacentHTML("beforeend", `<svg class="paint" viewBox="0 0 ${step.w} ${step.h}" tabindex="0" role="application" aria-label="Paint over what should go. Arrow keys move the brush, space paints."><g></g><circle cx="${step.w / 2}" cy="${step.h / 2}"/></svg>`);
  const svg = win.querySelector<SVGSVGElement>(".paint")!, strokes = svg.querySelector("g")!, circle = svg.querySelector("circle")!;
  const scale = () => step.w / (svg.getBoundingClientRect().width || step.w);
  const put = () => {
    strokes.innerHTML = pic.paint.map(s => `<path stroke-width="${s.width}" d="${pathOf(s.points)}"/>`).join("");
    drawGo();
    button("undo").disabled = !(pic.at > 0 || pic.paint.length);
    ops.querySelector<HTMLButtonElement>("[data-wipe]")?.toggleAttribute("disabled", !pic.paint.length);
  };
  const ring = (x: number, y: number) => {
    circle.setAttribute("cx", String(x));
    circle.setAttribute("cy", String(y));
  };
  redrawPaint = put;
  setBrush = size => {
    brush = Math.max(6, Math.min(140, size));
    circle.setAttribute("r", String(brush / 2 * scale()));
    circle.setAttribute("stroke-width", String(2 * scale()));
  };
  setBrush(brush);
  const at = (e: PointerEvent): [number, number] => {
    const r = svg.getBoundingClientRect();
    return [Math.round((e.clientX - r.left) / r.width * step.w), Math.round((e.clientY - r.top) / r.height * step.h)];
  };
  svg.onpointerdown = e => {
    if (e.button || pic.job) return;
    svg.setPointerCapture(e.pointerId);
    setBrush(brush);
    pic.paint.push({ width: brush * scale(), points: [at(e)] });
    ring(...at(e));
    put();
  };
  svg.onpointermove = e => {
    ring(...at(e));
    if (!e.buttons || pic.job || !svg.hasPointerCapture(e.pointerId)) return;
    const stroke = pic.paint.at(-1);
    if (!stroke) return;
    for (const move of e.getCoalescedEvents?.() ?? [e]) stroke.points.push(at(move));
    strokes.lastElementChild?.setAttribute("d", pathOf(stroke.points));
  };
  svg.onkeydown = e => {
    const x = Number(circle.getAttribute("cx")), y = Number(circle.getAttribute("cy")), far = brush / 2 * scale();
    const move = ({ ArrowLeft: [-far, 0], ArrowRight: [far, 0], ArrowUp: [0, -far], ArrowDown: [0, far] } as Record<string, [number, number]>)[e.key];
    if (move) ring(Math.max(0, Math.min(step.w, x + move[0])), Math.max(0, Math.min(step.h, y + move[1])));
    else if (e.key === " ") { pic.paint.push({ width: far * 2, points: [[x, y]] }); put(); }
    else return;
    e.preventDefault();
  };
  put();
}
let redrawPaint = () => {};

// ── Options of the chosen tool ──
let shownOps = "";
let own = false;
/** Saves a setting without drawing the options again: they already show it */
function set<K extends keyof Settings>(name: K, value: Settings[K]) { own = true; settings[name] = value; own = false; }
onSetting(["bgMode", "bgModel", "bgCorrection", "inpaintModel", "inpaintFeather", "rescaleLock", "cacheModels"], () => {
  if (!own) { shownOps = ""; draw(); }
});

const part = (title: string, content: Node | string, className = "") => {
  const el = html(`<div class="${className}"><h3>${title}</h3></div>`);
  el.append(content);
  return el;
};
const row = (label: string, value: boolean, onChange: (on: boolean) => void) => {
  const el = html(`<div class="low"><div class="st-row"><span>${label}</span></div></div>`);
  el.firstElementChild!.append(switchButton({ label, value, onChange }).el);
  return el;
};

function drawOps(pic: Pic, step?: Step) {
  const key = pic.job ? `job${pic.id}` : pic.problem ? `problem${pic.id}${pic.problem.text}` : step && tool ? [tool, pic.id, step.view, tool === "colour" && step.colour].join("|") : "";
  $("work").classList.toggle("has", !!key);
  ops.hidden = !key;
  if (key === shownOps) return;
  shownOps = key;
  ops.className = "ops";
  if (pic.job) {
    const stop = html<HTMLButtonElement>(`<button type="button" class="st-b">Stop</button>`);
    const job = pic.job;
    stop.addEventListener("click", () => { job.stop.abort(); if (!stepOf(pic)) drop(pic); });
    jobBar = progressBar(job.title);
    const wrk = html(`<div class="wrk"><div class="top2"><b role="status"></b><span></span></div><p class="q"></p></div>`);
    wrk.firstElementChild!.after(jobBar.el);
    ops.replaceChildren(wrk, stop);
    showJob(job);
  } else if (pic.problem) {
    const { text, again } = pic.problem;
    const el = note(text, { bad: true, action: again && ["Try again", again] });
    const close = html<HTMLButtonElement>(`<button type="button">Close</button>`);
    close.addEventListener("click", () => { pic.problem = null; draw(); });
    el.append(close);
    ops.replaceChildren(el);
  } else if (step && tool) {
    ops.replaceChildren(...OPTIONS[tool](pic, step));
  } else ops.replaceChildren();
}

let jobBar: ReturnType<typeof progressBar> | null = null;
function showJob(job: Job) {
  const title = ops.querySelector(".top2 b");
  if (!title) return;
  if (title.textContent !== job.title) title.textContent = job.title;
  ops.querySelector(".top2 span")!.textContent = job.amount;
  ops.querySelector("p")!.textContent = job.text;
  jobBar!.set(job.part);
}

const OPTIONS: Record<Tool, (pic: Pic, step: Step) => Node[]> = {
  cut() {
    const once = settings.cacheModels === "yes" ? ", once" : "";
    const edges = choice({ label: "Edges", options: [["fast", "Fast", "Quick"], ["detail", "Fine detail", "Hair and fur"]], value: settings.bgModel, onChange: v => set("bgModel", v) });
    const edgePart = part("Edges", edges.el), keep = row("Keep text and logos", settings.bgCorrection, on => set("bgCorrection", on));
    void import("../../bg-removal.ts").then(async ({ backgroundDownload }) => {
      const [fast, fine] = await Promise.all([backgroundDownload("fast"), backgroundDownload("detail")]);
      const say = (d: typeof fast) => d.ready ? "Ready on this device" : `${mb(d.bytes)} MB${once}`;
      edges.el.querySelector("[data-v=fast] span")!.textContent = say(fast);
      edges.el.querySelector("[data-v=detail] span")!.textContent = fine.url === fast.url ? "Same as fast on this device" : say(fine);
    });
    const places = () => { edgePart.hidden = keep.hidden = settings.bgMode === "api"; };
    const where = choice({
      label: "Where", options: [["local", "On this device", "Nothing is sent"], ["api", "remove.bg", "Online, needs a key"]], value: settings.bgMode,
      async onChange(v) {
        if (v === "api" && !settings.bgApiKey && !await askKey("bgApiKey")) return where.set("local");
        set("bgMode", v);
        places();
      },
    });
    places();
    return [part("Where", where.el), edgePart, keep];
  },
  resize(pic, step) {
    const [w, h] = startSize(pic, step);
    const sizes = html(`<div class="wh"><label class="st-hex"><span>Width</span><input id="qi-w" inputmode="numeric" value="${w}" autocomplete="off"></label><span class="q">×</span><label class="st-hex"><span>Height</span><input id="qi-h" inputmode="numeric" value="${h}" autocomplete="off"></label></div>`);
    const [wide, high] = sizes.querySelectorAll("input");
    const follow = (from: HTMLInputElement, to: HTMLInputElement, ratio: number) => {
      if (settings.rescaleLock) to.value = Number(from.value) > 0 ? String(Math.max(1, Math.round(Number(from.value) * ratio))) : "";
      showNewSize();
    };
    wide.addEventListener("input", () => follow(wide, high, step.h / step.w));
    high.addEventListener("input", () => follow(high, wide, step.w / step.h));
    sizes.addEventListener("keydown", e => { if (e.key === "Enter" && !go.disabled) go.click(); });
    return [part("Width and height, in pixels", sizes), row("Keep proportions", settings.rescaleLock, on => { set("rescaleLock", on); if (on) follow(wide, high, step.h / step.w); }),
      part("Now", html(`<p class="now">${sizeOf(step)}</p>`), "end")];
  },
  erase(pic) {
    const size = html(`<div class="grow"><h3>Brush size<b>${brush}</b></h3><input class="scale" type="range" min="6" max="140" value="${brush}" aria-label="Brush size"></div>`);
    const range = size.querySelector("input")!;
    range.addEventListener("input", () => { setBrush(+range.value); size.querySelector("b")!.textContent = String(brush); });
    const fill = choice({ label: "Fill in", options: [["migan", "Fast", "Quick"], ["lama", "Finer", "Slower"]], value: settings.inpaintModel, onChange: v => set("inpaintModel", v) });
    void import("../../media/inpaint.ts").then(async ({ fillDownload }) => {
      for (const model of ["migan", "lama"] as const) {
        const d = await fillDownload(model);
        fill.el.querySelector(`[data-v=${model}] span`)!.textContent = d.ready ? "Ready on this device" : `${mb(d.bytes)} MB${settings.cacheModels === "yes" ? ", once" : ""}`;
      }
    });
    const wipe = html<HTMLButtonElement>(`<button type="button" class="st-b" data-wipe${pic.paint.length ? "" : " disabled"}><b>Clear paint</b></button>`);
    wipe.addEventListener("click", () => { pic.paint = []; redrawPaint(); });
    const last = row("Soften edges", settings.inpaintFeather, on => set("inpaintFeather", on));
    last.append(wipe);
    last.classList.add("two");
    return [size, part("Fill in", fill.el), last];
  },
  colour(_, step) {
    if (!step.clear) return [note("This picture has no see-through parts, so a colour behind it would not show.", { action: ["Remove the background", () => pick("cut")] })];
    const row = html(`<div class="bgs"></div>`);
    drawSwatches(row, COLOURS);
    const colour = step.colour ?? "#abc9f7";
    const mine = html(`<label class="st-b own"><i style="background:${colour}"></i><b>${step.colour ?? "Pick a colour"}</b><input type="color" value="${colour}" aria-label="Pick a colour"></label>`);
    const field = mine.querySelector("input")!;
    field.addEventListener("input", () => {
      win.classList.remove("check");
      win.style.background = field.value;
      mine.querySelector("i")!.style.background = field.value;
      mine.querySelector("b")!.textContent = field.value;
    });
    field.addEventListener("change", () => setColour(field.value));
    return [part("Colour behind the picture", row), part("Your own", mine, "end")];
  },
  ai(pic) {
    const words = html(`<label class="ta"><textarea rows="2" aria-label="What should change?" placeholder="Describe the change"></textarea></label>`);
    const field = words.querySelector("textarea")!;
    field.value = wishes.get(pic) ?? "";
    field.addEventListener("input", () => { wishes.set(pic, field.value); drawGo(); });
    field.addEventListener("keydown", e => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !go.disabled) go.click(); });
    const by = dropdown({ label: "Changed by", options: PICTURE_MODELS.filter(m => m.edits).map(m => [m.id, m.label] as const), value: changer, onChange: v => { changer = v; } });
    return [part(`What should change?<i class="st-on">Online</i><span class="to">Sent to OpenRouter</span>`, words, "grow"), part("Changed by", by.el, "by")];
  },
};

function drawSwatches(el: HTMLElement, colours: typeof COLOURS, more = false) {
  const now = stepOf(current!).colour;
  el.innerHTML = colours.map(([c, name]) => `<button type="button" data-colour="${c ?? ""}" class="${c ? "" : "check"}"${c ? ` style="background:${c}"` : ""} aria-label="${name}" title="${name}" aria-pressed="${c === now}"></button>`).join("") +
    (more ? `<button type="button" data-tool="colour" class="more" aria-label="Another colour" title="Another colour">${icon("plus")}</button>` : "");
}

/** The size the fields start with: "New size" from the settings for a fresh picture, otherwise its own */
function startSize(pic: Pic, step: Step): [number, number] {
  let { rescaleWidth: w, rescaleHeight: h } = settings;
  if (!settings.rescale || !(w || h) || pic.at > 0) return [step.w, step.h];
  if (settings.rescaleLock) { if (w) h = Math.round(w * step.h / step.w); else w = Math.round(h * step.w / step.h); }
  return [w || step.w, h || step.h];
}

/** What the fields say, or null when that can't be made */
function newSize(): [number, number] | null {
  const [w, h] = ["w", "h"].map(id => Number(($<HTMLInputElement>(id))?.value));
  const step = stepOf(current!);
  const good = Number.isInteger(w) && Number.isInteger(h) && w > 0 && h > 0 && w <= 16384 && h <= 16384 && w * h <= 120e6 && !(w === step.w && h === step.h);
  return good ? [w, h] : null;
}
function showNewSize() {
  const step = stepOf(current!), label = win.querySelector(".sizes");
  if (!label || !$("w")) return;
  const w = Number($<HTMLInputElement>("w").value) || 0, h = Number($<HTMLInputElement>("h").value) || 0;
  const scale = Math.min(1, step.w / Math.max(w, 1), step.h / Math.max(h, 1));
  const img = win.querySelector("img")!;
  img.style.width = `${w / step.w * scale * 100}%`;
  img.style.height = `${h / step.h * scale * 100}%`;
  label.textContent = w > 16384 || h > 16384 || w * h > 120e6 ? "Too large: 16384 pixels a side, 120 megapixels in all" : w && h ? `${w} × ${h}` : "";
  drawGo();
}

function pick(next: Tool | null) {
  tool = next;
  if (current) current.problem = null;
  say("");
  draw();
  if (tool === "ai") ops.querySelector("textarea")?.focus({ preventScroll: true });
}

function goBack(steps: number) {
  const pic = current;
  if (!pic || pic.job) return;
  if (steps < 0 && tool === "erase" && pic.paint.length) { pic.paint.pop(); redrawPaint(); return; }
  const at = pic.at + steps;
  if (at < 0 || at >= pic.steps.length) return;
  pic.at = at;
  pic.paint = [];
  pic.problem = null;
  if (tool !== "colour") tool = null;
  draw();
}

// ── Saving ──
const formatOf = (pic: Pic): Format => { const step = stepOf(pic) as Step | undefined; return step?.clear && !step.colour && pic.format === "jpg" ? "png" : pic.format; };

/** The picture as a file. Untouched pictures keep their own bytes when the format stays. */
async function fileAs(step: Step, format: Format): Promise<Blob> {
  const [, type] = FORMATS[format];
  // Drawing it again leaves out what the camera wrote into it
  if (step.ext === format && !(step.colour && step.clear) && !settings.privacy) return step.file;
  return savePicture(step.file, type, step.clear ? step.colour : undefined);
}

function savePopup(pic: Pic) {
  const step = stepOf(pic);
  let format = formatOf(pic);
  const files = new Map<Format, Promise<Blob>>();
  const fileOf = (f: Format) => { if (!files.has(f)) files.set(f, fileAs(step, f)); return files.get(f)!; };
  const names = Object.keys(FORMATS) as Format[];
  const list = choice({
    label: "Format", look: "list", value: format,
    options: names.map(f => [f, FORMATS[f][0], f === "jpg" && !(step.clear && !step.colour) ? "Small, for photos" : f !== "jpg" && !step.clear ? (f === "webp" ? "Small, for websites" : "Exact, larger") : FORMATS[f][2]] as const),
    onChange(v) { format = v; button.textContent = `Save as ${FORMATS[v][0]}`; },
  });
  const popup = openPop(`<h2>Save picture</h2><div class="list"></div><button type="button" class="st-link">Another format, on the Convert page</button><div class="why"></div>
    <div class="acts"><button class="st-b" data-close>Cancel</button><button class="go">Save as ${FORMATS[format][0]}</button></div>`);
  popup.el.querySelector(".list")!.replaceWith(list.el);
  const button = popup.el.querySelector<HTMLButtonElement>(".go")!;
  let open = true;
  void popup.closed.then(() => { open = false; });
  // Real sizes, the chosen format first
  void (async () => {
    for (const f of [format, ...names.filter(n => n !== format)]) {
      if (!open) return;
      const size = await fileOf(f).then(b => formatFileSize(b.size), () => "");
      list.el.querySelector(`[data-v=${f}] i`)?.insertAdjacentHTML("beforebegin", `<em>${size}</em>`);
    }
  })();
  popup.el.querySelector(".st-link")!.addEventListener("click", () => {
    popup.close();
    void fileAs(step, formatOf(pic)).then(file => openTool("convert", { files: [new File([file], `${baseName(pic)}.${formatOf(pic)}`, { type: file.type })] }));
  });
  button.addEventListener("click", async () => {
    button.disabled = true;
    button.textContent = "Saving";
    try {
      const file = await fileOf(format), name = `${baseName(pic)}.${format}`;
      const url = URL.createObjectURL(file);
      triggerDownload(url, name);
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      saveRecentFile(name, "quick-image");
      pic.format = format;
      pic.saved = step;
      popup.close();
      drawGo();
      savedPopup(pic, step, file, name, format);
    } catch (err) {
      console.error("[Image tools] Saving:", err);
      popup.el.querySelector(".why")!.replaceChildren(note(`It could not be saved as ${FORMATS[format][0]}. ${messageOf(err)}`, { bad: true }));
      button.disabled = false;
      button.textContent = `Save as ${FORMATS[format][0]}`;
    }
  });
}

function savedPopup(pic: Pic, step: Step, file: Blob, name: string, format: Format) {
  const behind = step.clear ? step.colour ?? (format === "jpg" ? "#fff" : "") : "";
  const popup = openPop(`<div class="kept"><div class="slide" style="--p:url(${step.view})"><div class="win${step.clear && !behind ? " check" : ""}" style="--ar:${step.w / step.h}${behind ? `;background:${behind}` : ""}"><img src="${step.view}" alt=""></div></div>
    <div><h2>Saved</h2><p><b>${escapeHtml(name)}</b><br>${sizeOf(step)}, ${formatFileSize(file.size)}</p></div></div>
    <div class="next"><button class="st-b" data-next="copy">${icon("copy")}<b>Copy the picture</b></button><button class="st-b" data-next="save">${icon("down")}<b>Save in another format</b></button><button class="st-b" data-next="editor">${icon("layers")}<b>Open in full editor</b></button></div>
    <div class="acts"><button class="st-b" data-next="again">Start again</button><button class="go" data-close autofocus>Keep editing</button></div>`);
  popup.el.addEventListener("click", async e => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-next]");
    if (!b) return;
    if (b.dataset.next === "copy") {
      const text = b.querySelector("b")!;
      text.textContent = "Copying";
      text.textContent = await copy(step) ? "Copied" : "The browser did not allow it";
      return;
    }
    popup.close();
    if (b.dataset.next === "save") savePopup(pic); else if (b.dataset.next === "editor") void openEditor(null); else void startAgain();
  });
}

async function copy(step: Step): Promise<boolean> {
  try {
    // The clipboard only takes PNG
    await navigator.clipboard.write([new ClipboardItem({ "image/png": savePicture(step.file, "image/png", step.clear ? step.colour : undefined) })]);
    return true;
  } catch (err) {
    console.warn("[Image tools] Copying:", err);
    return false;
  }
}

// ── The full editor ──
async function openEditor(wanted: "crop" | "adjust" | null) {
  const pic = current, step = pic && stepOf(pic);
  handover.from = pic && step ? { id: pic.id, name: pic.name } : null;
  handover.tool = wanted;
  if (!pic || !step) return void openTool("image");
  const file = step.colour && step.clear || step.turned || step.svg ? await fileAs({ ...step, ext: "" }, step.turned ? "jpg" : "png") : step.file;
  const ext = file.type === "image/jpeg" ? "jpg" : file.type.replace("image/", "");
  await openTool("image", { files: [new File([file], `${baseName(pic)}.${ext}`, { type: file.type })] });
}

/** Back from the full editor, perhaps with a changed picture */
export function onShow() {
  const { back } = handover;
  handover.back = handover.from = handover.tool = null;
  const pic = back && pictures.find(p => p.id === back.id);
  if (!back || !pic) return;
  current = pic;
  tool = null;
  show("work");
  void run(pic, "Taking the picture back", STAYS, () => readStep(back.file, { done: "Changed in the full editor" }), () => {});
}

// ── Making a picture ──
let making: AbortController | null = null;
let maker = DEFAULT_MAKER;
const SHAPES = { square: ["Square", 1, 1], landscape: ["Landscape", 3, 2], portrait: ["Portrait", 2, 3], large: ["Large", 3, 2] } as const;
type Shape = keyof typeof SHAPES;
const slide = $("make-slide"), makeState = $("make-state"), makeGo = $<HTMLButtonElement>("make-go"), want = $<HTMLTextAreaElement>("want");
const shape = choice<Shape>({ label: "Shape and size", options: (Object.keys(SHAPES) as Shape[]).map(k => [k, SHAPES[k][0]] as const), value: "landscape", onChange: showShape });
$("shape").replaceWith(shape.el);
shape.el.id = "qi-shape";
const by = dropdown({ label: "Made by", options: PICTURE_MODELS.map(m => [m.id, m.label] as const), value: maker, onChange(v) { maker = v; showLarge(); } });
$("maker").append(by.el);
function showShape() { const [, w, h] = SHAPES[shape.value]; slide.style.setProperty("--ar", String(w / h)); }
function showLarge() {
  const large = PICTURE_MODELS.find(m => m.id === maker)!.large, b = shape.el.querySelector<HTMLButtonElement>("[data-v=large]")!;
  b.disabled = !large;
  b.title = large ? "" : `Large pictures can be made by ${PICTURE_MODELS.filter(m => m.large).map(m => m.label).join(" and ")}`;
  if (!large && shape.value === "large") { shape.set("landscape"); showShape(); }
}
showShape();
showLarge();

$("make-form").addEventListener("submit", async e => {
  e.preventDefault();
  if (making) return making.abort();
  const words = want.value.trim();
  if (!words) return want.focus();
  if (!settings.openrouterKey && !await askKey("openrouterKey")) return;
  say("");
  const job = making = new AbortController();
  const bar = progressBar("Making the picture");
  bar.set(null);
  makeState.replaceChildren(html(`<p role="status">Making the picture. This can take a minute.</p>`), bar.el);
  makeGo.textContent = "Stop";
  makeGo.classList.add("stop");
  try {
    const [, w, h] = SHAPES[shape.value];
    const bytes = await generateImageViaOpenRouter(words, maker, shape.value === "large" ? "hd" : `${w}x${h}`, true, w, h, undefined, job.signal);
    const type = bytes[0] === 0xff ? "jpg" : bytes[0] === 0x52 ? "webp" : "png";
    const pic = addPicture(`new-picture.${type}`);
    current = pic;
    tool = null;
    show("work");
    await open(pic, new File([bytes as BlobPart], pic.name, { type: `image/${type === "jpg" ? "jpeg" : type}` }), { done: "New picture" });
  } catch (err) {
    if (!job.signal.aborted) {
      console.error("[Image tools] Making a picture:", err);
      say(messageOf(err), true);
    }
  } finally {
    making = null;
    makeState.textContent = "Your picture appears here";
    makeGo.textContent = "Make picture";
    makeGo.classList.remove("stop");
  }
});

// ── Buttons and keys ──
const DO: Record<string, () => void> = {
  paste: () => void pasteCopied(), add: addMore, again: () => void startAgain(), undo: () => goBack(-1), redo: () => goBack(1),
  editor: () => void openEditor(null), crop: () => void openEditor("crop"), adjust: () => void openEditor("adjust"),
  "leave-make"() { making?.abort(); show(pictures.length ? "work" : "empty"); },
};
page.addEventListener("click", e => {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button");
  if (!b) return;
  const { pic, off, colour } = b.dataset, byId = (id: string) => pictures.find(p => p.id === Number(id))!;
  if (b.dataset.do) DO[b.dataset.do]();
  else if (b.dataset.tool) pick(b.dataset.tool === tool ? null : b.dataset.tool as Tool);
  else if (colour !== undefined) setColour(colour || undefined);
  else if (off) void sure([byId(off)], "Take it off the table?", "Take it off").then(yes => { if (yes) drop(byId(off)); });
  else if (pic) {
    current = byId(pic);
    tool = current.steps.length < 2 ? "cut" : null;
    draw();
  }
});
page.addEventListener("submit", e => {
  const form = e.target as HTMLFormElement, field = form.querySelector("input");
  if (!form.dataset.form || !field) return;
  e.preventDefault();
  if (form.dataset.form === "address") return void openAddress(field.value.trim());
  want.value = field.value.trim() || want.value;
  show("make");
});
go.addEventListener("click", () => {
  const pic = current!;
  if (tool === "cut") void cut(pic);
  else if (tool === "resize") resize(pic, ...newSize()!);
  else if (tool === "erase") erase(pic);
  else if (tool === "ai") void change(pic);
  else savePopup(pic);
});
document.addEventListener("keydown", e => {
  if (state.activeTool !== "quick-image" || view !== "work" || !current || document.querySelector(".pop") || e.altKey) return;
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test((e.target as HTMLElement).tagName) && (e.target as HTMLInputElement).type !== "range";
  const key = e.key.toLowerCase();
  if (e.ctrlKey || e.metaKey) {
    if (key === "s") { e.preventDefault(); if (!current.job && stepOf(current)) savePopup(current); }
    else if (typing) return;
    else if (key === "z") { e.preventDefault(); goBack(e.shiftKey ? 1 : -1); }
    else if (key === "y") { e.preventDefault(); goBack(1); }
  } else if (!typing && tool === "erase" && (key === "[" || key === "]")) {
    setBrush(brush + (key === "]" ? 6 : -6));
    const range = ops.querySelector<HTMLInputElement>("[type=range]");
    if (range) { range.value = String(brush); ops.querySelector("h3 b")!.textContent = String(brush); }
  }
});

initStart($("start"), { input, onFiles: addFiles });
dropFiles($("work"), addFiles);
if (matchMedia("(max-width:700px)").matches) $("start").querySelector("h2")!.textContent = "Open a picture";
// Without the full editor there is nothing to crop or adjust with
if (!supported() || tooSmall()) for (const li of page.querySelectorAll<HTMLElement>(".tools .desk")) li.hidden = true;

/** Escape: the options first, then the page */
export function escape(): boolean {
  if (view === "make") { DO["leave-make"](); return true; }
  if (view !== "work" || !tool || current?.job) return false;
  pick(null);
  return true;
}
