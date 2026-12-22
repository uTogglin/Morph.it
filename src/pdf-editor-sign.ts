/**
 * The signature of the PDF editor: drawn, typed or a picture. One is kept, in the settings of this
 * browser only, and can be deleted.
 */
import { choice, dropFiles, openPopup } from "./ui/kit.ts";
import { settings } from "./settings/store.ts";
import { dots, esc, INK, slider, showSlide } from "./pdf-editor-ui.ts";

/** Strokes as a path with its colour and thickness, or a picture as a data URL. Both are cut to what is drawn. */
export type Signature = { width: number; height: number } & ({ path: string; colour: string; line: number } | { picture: string });

export function readSignature(): Signature | null {
  try {
    const saved = JSON.parse(settings.pdfSignature || "null");
    if (!saved || !(saved.width > 0) || !(saved.height > 0)) return null;
    if (typeof saved.path === "string" && /^[ML\d. -]+$/.test(saved.path) && /^#[\da-f]{6}$/i.test(saved.colour) && saved.line > 0) return saved;
    return typeof saved.picture === "string" && saved.picture.startsWith("data:image/png;base64,") ? saved : null;
  } catch { return null; }
}

export const signatureHtml = (s: Signature) => "path" in s
  ? `<svg viewBox="0 0 ${s.width} ${s.height}" aria-hidden="true"><path d="${s.path}" fill="none" stroke="${s.colour}" stroke-width="${s.line}" stroke-linecap="round" stroke-linejoin="round"/></svg>`
  : `<img src="${esc(s.picture)}" alt="">`;

/** Something for the page, about 150 points wide and at most 50 high, with its middle at a point of the scene. */
export async function placeSignature(fabric: any, s: Signature, at: { x: number; y: number }, scene: number, pictureUrl: (dataUrl: string) => Promise<string>): Promise<any> {
  const scale = Math.min(150 * scene / s.width, 50 * scene / s.height);
  const obj = "path" in s
    ? new fabric.Path(s.path, { fill: null, stroke: s.colour, strokeWidth: s.line, strokeLineCap: "round", strokeLineJoin: "round" })
    : await fabric.FabricImage.fromURL(await pictureUrl(s.picture));
  obj._pdeSign = true;
  obj.scale(scale);
  obj.setPositionByOrigin(new fabric.Point(at.x, at.y), "center", "center");
  obj.setCoords();
  return obj;
}

type Stroke = [number, number][];

/** Cut a canvas to its ink. Null when it is empty. */
function trimmed(canvas: HTMLCanvasElement, most = 900): { picture: string; width: number; height: number } | null {
  const { width, height } = canvas, { data } = canvas.getContext("2d")!.getImageData(0, 0, width, height);
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (data[(y * width + x) * 4 + 3] > 8) {
    x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  }
  if (x1 < 0) return null;
  const w = x1 - x0 + 1, h = y1 - y0 + 1, scale = Math.min(1, most / Math.max(w, h)), out = document.createElement("canvas");
  out.width = Math.max(1, Math.round(w * scale));
  out.height = Math.max(1, Math.round(h * scale));
  const ctx = out.getContext("2d")!;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(canvas, x0, y0, w, h, 0, 0, out.width, out.height);
  return { picture: out.toDataURL("image/png"), width: out.width, height: out.height };
}

/** Handwriting that most devices have */
const HANDS = '"Segoe Script", "Snell Roundhand", "Apple Chancery", "Brush Script MT", "Dancing Script", cursive';

/** Make a signature. Resolves to it, or null when nothing was made. */
export async function askSignature(): Promise<Signature | null> {
  let way: "draw" | "type" | "picture" = "draw", colour = INK[1], line = 3, name = "", clear = true;
  let strokes: Stroke[] = [], picture: ImageBitmap | null = null, result: Signature | null = null;
  const popup = openPopup(`<h2>Your signature</h2><div data-ways></div><div data-area></div><p class="hint">Kept only in this browser, so that you can use it again. You can delete it at any time.</p><div class="acts"><button type="button" class="st-b" data-close>Cancel</button><button type="button" class="go" data-use disabled>Use this</button></div>`);
  const box = popup.el, area = box.querySelector<HTMLElement>("[data-area]")!, use = box.querySelector<HTMLButtonElement>("[data-use]")!;
  box.classList.add("pde-pop");
  const ways = choice({ label: "How to sign", options: [["draw", "Draw"], ["type", "Type"], ["picture", "Picture"]] as const, value: way, onChange: v => { way = v; show(); } });
  box.querySelector("[data-ways]")!.append(ways.el);

  const canvas = document.createElement("canvas"), ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  const wide = () => canvas.width / 2, high = () => canvas.height / 2;

  function show() {
    const look = `<div class="pads"><div><div class="lb"><span>Colour</span></div>${dots("sign", colour, INK.slice(0, 4))}</div>${way === "draw" ? `<div>${slider("sign", "Thickness", line, 1, 12, " px")}</div>` : ""}</div>`;
    area.innerHTML = way === "draw" ? `<div class="pad" data-pad></div>${look}<button type="button" class="lk" data-again>Start again</button>`
      : way === "type" ? `<div class="st-key"><input type="text" data-name maxlength="60" value="${esc(name)}" placeholder="Your name" aria-label="Your name" autocomplete="off"></div><div class="pad" data-pad></div>${look}`
        : `<div class="pad" data-pad>${picture ? "" : "<p>A photo or scan of your signature on white paper</p>"}</div><button type="button" class="st-b" data-file>Choose a picture</button><div class="st-row"><div><b>Clear the paper</b><p class="hint">Only the ink stays, so that lines under it can be seen.</p></div><button type="button" class="st-sw" role="switch" aria-label="Clear the paper" aria-checked="${clear}" data-clear><i></i></button></div><input type="file" accept="image/*" hidden>`;
    const pad = area.querySelector<HTMLElement>("[data-pad]")!;
    pad.append(canvas);
    canvas.setAttribute("aria-label", way === "draw" ? "Draw your signature here" : "Your signature");
    canvas.style.pointerEvents = way === "draw" ? "" : "none";
    canvas.width = pad.clientWidth * 2;
    canvas.height = pad.clientHeight * 2;
    if (way === "picture") {
      const input = area.querySelector<HTMLInputElement>("input[type=file]")!;
      const take = async (files: File[]) => {
        picture?.close();
        picture = await createImageBitmap(files[0]).catch(() => null);
        show();
        if (!picture) area.querySelector("[data-pad] p")!.textContent = `“${files[0].name}” couldn’t be read as a picture.`;
      };
      input.addEventListener("change", () => { if (input.files?.length) void take([...input.files]); });
      dropFiles(pad, files => void take(files));
    }
    draw();
    if (way === "type") area.querySelector("input")!.focus();
  }

  function draw() {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(2, 0, 0, 2, 0, 0);
    if (way === "draw") {
      Object.assign(ctx, { strokeStyle: colour, lineWidth: line, lineCap: "round", lineJoin: "round" });
      for (const stroke of strokes) {
        ctx.beginPath();
        stroke.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y));
        ctx.stroke();
      }
    } else if (way === "type") {
      let size = 84;
      do ctx.font = `${size -= 4}px ${HANDS}`; while (size > 20 && ctx.measureText(name).width > wide() - 50);
      ctx.fillStyle = colour;
      ctx.textBaseline = "middle";
      ctx.textAlign = "center";
      ctx.fillText(name, wide() / 2, high() / 2);
    } else if (picture) {
      const scale = Math.min((wide() - 24) / picture.width, (high() - 24) / picture.height), w = picture.width * scale, h = picture.height * scale;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(picture, (wide() - w) / 2, (high() - h) / 2, w, h);
      if (clear) clearPaper(ctx);
    }
    use.disabled = way === "draw" ? !strokes.length : way === "type" ? !name.trim() : !picture;
  }

  let stroke: Stroke | null = null;
  canvas.addEventListener("pointerdown", e => {
    if (way !== "draw" || e.button) return;
    canvas.setPointerCapture(e.pointerId);
    strokes.push(stroke = [[e.offsetX, e.offsetY], [e.offsetX + 0.1, e.offsetY]]);
    draw();
  });
  canvas.addEventListener("pointermove", e => {
    if (!stroke) return;
    for (const p of e.getCoalescedEvents?.() ?? [e]) {
      const [x, y] = stroke.at(-1)!;
      if (Math.hypot(p.offsetX - x, p.offsetY - y) > 1) stroke.push([p.offsetX, p.offsetY]);
    }
    draw();
  });
  for (const end of ["pointerup", "pointercancel"]) canvas.addEventListener(end, () => { stroke = null; });

  box.addEventListener("input", e => {
    const input = e.target as HTMLInputElement;
    if (input.type === "color") setColour(input.value);
    else if (input.dataset.slide) { line = Number(input.value); showSlide(input); draw(); }
    else if (input.dataset.name !== undefined) { name = input.value; draw(); }
  });
  function setColour(value: string) {
    colour = value;
    area.querySelector(".dots")!.outerHTML = dots("sign", colour, INK.slice(0, 4));
    area.querySelector<HTMLElement>(".dots [aria-checked=true]")?.focus();
    draw();
  }
  box.addEventListener("click", e => {
    const target = e.target as HTMLElement, colourOf = target.closest<HTMLElement>("[data-colour]")?.dataset.colour;
    if (colourOf) setColour(colourOf);
    else if (target.closest("[data-again]")) { strokes = []; draw(); }
    else if (target.closest("[data-file]")) area.querySelector<HTMLInputElement>("input[type=file]")!.click();
    else if (target.closest("[data-clear]")) { clear = !clear; target.closest("[data-clear]")!.setAttribute("aria-checked", String(clear)); draw(); }
    else if (target.closest("[data-use]")) { result = finish(); if (result) popup.close(); }
  });
  box.addEventListener("keydown", e => { if (e.key === "Enter" && (e.target as HTMLElement).dataset.name !== undefined && !use.disabled) use.click(); });

  function finish(): Signature | null {
    if (way !== "draw") {
      // Again at a higher resolution than the pad has
      if (way === "picture" && picture) {
        const scale = Math.min(1, 1600 / Math.max(picture.width, picture.height)), full = document.createElement("canvas");
        full.width = Math.round(picture.width * scale);
        full.height = Math.round(picture.height * scale);
        const c = full.getContext("2d", { willReadFrequently: true })!;
        c.drawImage(picture, 0, 0, full.width, full.height);
        if (clear) clearPaper(c);
        return trimmed(full);
      }
      return trimmed(canvas);
    }
    const all = strokes.flat(), xs = all.map(p => p[0]), ys = all.map(p => p[1]), x = Math.min(...xs) - line / 2, y = Math.min(...ys) - line / 2;
    return {
      path: strokes.map(s => s.map(([px, py], i) => `${i ? "L" : "M"} ${(px - x).toFixed(1)} ${(py - y).toFixed(1)}`).join(" ")).join(" "),
      colour, line, width: Math.max(...xs) + line / 2 - x, height: Math.max(...ys) + line / 2 - y,
    };
  }

  show();
  await popup.closed;
  (picture as ImageBitmap | null)?.close();
  if (result) settings.pdfSignature = JSON.stringify(result);
  return result;
}

/** Make light paper see-through and leave the ink. */
function clearPaper(ctx: CanvasRenderingContext2D) {
  const { width, height } = ctx.canvas, image = ctx.getImageData(0, 0, width, height), { data } = image;
  // How bright the paper is: the brightness most of the picture reaches
  const counts = new Uint32Array(256);
  let total = 0;
  const light = (i: number) => Math.round(data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114);
  for (let i = 0; i < data.length; i += 4) if (data[i + 3] > 200) { counts[light(i)]++; total++; }
  let paper = 0;
  for (let sum = 0; paper < 255 && sum < total / 2; paper++) sum += counts[paper];
  const full = paper * 0.55, none = paper * 0.86;
  for (let i = 0; i < data.length; i += 4) data[i + 3] = Math.round(data[i + 3] * Math.max(0, Math.min(1, (none - light(i)) / (none - full))));
  ctx.putImageData(image, 0, 0);
}
