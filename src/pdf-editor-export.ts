/** The questions of the PDF editor before saving and closing, and the pictures of a PDF as a ZIP. */
import type { PDFDocumentProxy } from "pdfjs-dist";
import { openPopup } from "./ui/kit.ts";
import type { Page } from "./pdf-editor-pages.ts";
import { esc, formatRange, icon, keepFocus, radioKeys, switchHtml } from "./pdf-editor-ui.ts";
import { loadPdfjs } from "./utils/pdfjs.ts";

export type SaveWhat = "all" | "some" | "pictures";
export interface SaveChoice { what: SaveWhat; clean: boolean; notes: boolean; }

/** A popup shows nothing over an element in full screen. */
async function leaveFullScreen() { if (document.fullscreenElement) await document.exitFullscreen().catch(() => {}); }

/** What to save, and how. Null when cancelled. */
export async function askSave(about: {
  names: Record<SaveWhat, string>; total: number;
  /** Positions of the chosen pages */
  chosen: number[];
  /** Positions of the pages with a redaction, and of every comment's page */
  redacted: number[]; notes: number[];
  what: SaveWhat; clean: boolean;
}): Promise<SaveChoice | null> {
  await leaveFullScreen();
  const { names, total, chosen } = about, choice: SaveChoice = { what: about.what, clean: about.clean, notes: true };
  let result: SaveChoice | null = null;
  const popup = openPopup('<h2>Save PDF</h2><div data-body></div><div class="acts"><button type="button" class="st-b" data-close>Cancel</button><button type="button" class="go" data-write autofocus>Save</button></div>');
  popup.el.classList.add("pde-pop");
  const body = popup.el.querySelector<HTMLElement>("[data-body]")!;

  const row = (what: SaveWhat, name: string, extra: string) => `<button type="button" class="st-b" role="radio" data-what="${what}" aria-checked="${choice.what === what}" tabindex="${choice.what === what ? 0 : -1}"><b>${name}</b><span>${extra}</span><i></i></button>`;
  const option = (name: string, hint: string, control: string) => `<div class="st-row"><div><b>${name}</b><p class="hint">${hint}</p></div>${control}</div>`;
  function draw() {
    const here = (at: number) => choice.what === "all" || chosen.includes(at), redacted = about.redacted.filter(here), notes = about.notes.filter(here).length;
    body.innerHTML = `<p class="fn">${esc(names[choice.what])}</p><div class="st-list" role="radiogroup" aria-label="What to save">${row("all", "The whole PDF", total === 1 ? "1 page" : `${total} pages`)}` +
      `${row("some", chosen.length > 1 ? "Only the chosen pages" : "Only this page", `${chosen.length > 1 ? "pages" : "page"} ${formatRange(chosen)}`)}${row("pictures", "Only the pictures in it", "ZIP")}</div>` +
      (choice.what === "pictures" ? '<p class="hint">Every picture inside the PDF as a PNG.</p>'
        : option("Leave out hidden details", redacted.length ? "Author, program and dates. Always left out when something is blacked out." : "Author, program and dates. The same as Privacy mode in Settings.",
          switchHtml("Leave out hidden details", !!redacted.length || choice.clean, "data-clean", !!redacted.length)) +
        (notes ? option(notes === 1 ? "Include the comment" : `Include the ${notes} comments`, "Saved as real PDF notes that other PDF programs can show.", switchHtml("Include the comments", choice.notes, "data-notes")) : "") +
        (redacted.length ? `<div class="note">${icon("redact")}<span>${redacted.length > 1 ? `Pages ${formatRange(redacted)} have` : `Page ${redacted[0] + 1} has`} something blacked out. ${redacted.length > 1 ? "They are saved as pictures" : "It is saved as a picture"}, so nothing under the black is left in the file.</span></div>` : ""));
  }
  draw();
  radioKeys(body);
  popup.el.addEventListener("click", e => {
    const target = e.target as HTMLElement, what = target.closest<HTMLElement>("[data-what]")?.dataset.what;
    if (what) choice.what = what as SaveWhat;
    else if (target.closest("[data-clean]")) choice.clean = !choice.clean;
    else if (target.closest("[data-notes]")) choice.notes = !choice.notes;
    else { if (target.closest("[data-write]")) { result = choice; popup.close(); } return; }
    keepFocus(body, draw);
  });
  await popup.closed;
  return result;
}

async function ask(title: string, text: string, no: string, yes: string): Promise<boolean> {
  await leaveFullScreen();
  let sure = false;
  const popup = openPopup(`<h2>${title}</h2><p>${text}</p><div class="acts"><button type="button" class="st-b" data-close>${no}</button><button type="button" class="go" data-yes>${yes}</button></div>`);
  popup.el.classList.add("pde-pop");
  popup.el.querySelector("[data-yes]")!.addEventListener("click", () => { sure = true; popup.close(); });
  await popup.closed;
  return sure;
}
export const askSigned = () => ask("This PDF has a digital signature", "It proves that nobody changed the file. Your changes would make it invalid, so it is removed when you save.", "Don’t save", "Save without it");
export const askClose = () => ask("Close this PDF?", "Changes you haven’t saved will be lost.", "Keep editing", "Close it");

export async function showKeys() {
  await leaveFullScreen();
  const keys = (rows: [string, string][]) => rows.map(([key, what]) => `<b>${key}</b><span>${what}</span>`).join("");
  openPopup(`<h2>Keyboard shortcuts</h2><div class="keys"><h3>Everywhere</h3>${keys([["Ctrl Z, Ctrl Y", "Undo, redo"], ["Ctrl S", "Save"], ["Delete", "Remove the chosen thing"]])}` +
    `<h3>In the page list</h3>${keys([["↑ ↓", "Go to another page"], ["Home, End", "First and last page"], ["Shift ↑ ↓", "Move the page"], ["Space, Ctrl click", "Choose one more page"], ["Shift click", "Choose all pages in between"],
      ["Ctrl A", "Choose all pages"], ["R, Shift R", "Turn right, turn left"], ["Delete", "Delete the chosen pages"]])}</div><div class="acts"><button type="button" class="go" data-close>Close</button></div>`).el.classList.add("pde-pop");
}

// ── The pictures in a PDF ──
async function pictureBlob(image: any): Promise<Blob | null> {
  const canvas = document.createElement("canvas"), ctx = canvas.getContext("2d")!, drawn = image instanceof ImageBitmap ? image : image.bitmap;
  if (drawn instanceof ImageBitmap) {
    canvas.width = drawn.width;
    canvas.height = drawn.height;
    ctx.drawImage(drawn, 0, 0);
  } else if (image.data && image.width && image.height) {
    canvas.width = image.width;
    canvas.height = image.height;
    // pdf.js gives grey pictures as bits, and others with three or four values per pixel
    const { width, height, data } = image, out = ctx.createImageData(width, height), size = width * height;
    if (data.length === size * 4) out.data.set(data);
    else if (data.length === size * 3) for (let i = 0; i < size; i++) { out.data.set(data.subarray(i * 3, i * 3 + 3), i * 4); out.data[i * 4 + 3] = 255; }
    else if (data.length === ((width + 7) >> 3) * height) {
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const v = data[y * ((width + 7) >> 3) + (x >> 3)] & (128 >> (x & 7)) ? 255 : 0;
        out.data.set([v, v, v, 255], (y * width + x) * 4);
      }
    } else return null;
    ctx.putImageData(out, 0, 0);
  } else return null;
  // Tiny ones are masks and spacers
  const blob = canvas.width < 2 || canvas.height < 2 ? null : await new Promise<Blob | null>(done => canvas.toBlob(done, "image/png"));
  canvas.width = canvas.height = 0;
  return blob;
}

/** All pictures of these pages, or null when there are none. */
export async function zipPictures(pages: Page[], openSource: (source: number) => Promise<PDFDocumentProxy>, inUse: (view: any) => boolean, onProgress: (page: number) => void): Promise<{ zip: Blob; count: number } | null> {
  const ops = (await loadPdfjs()).OPS as any, zip = new (await import("jszip")).default();
  const named = new Set([ops.paintImageXObject, ops.paintJpegImageXObject, ops.paintImageMaskXObject].filter(Boolean));
  const inline = new Set([ops.paintInlineImageXObject, ops.paintInlineImageXObjectGroup].filter(Boolean));
  const seen = new Set<string>();
  let count = 0;
  for (const [at, { source, index }] of pages.entries()) {
    onProgress(at + 1);
    const page: any = await (await openSource(source)).getPage(index + 1), { fnArray, argsArray } = await page.getOperatorList();
    for (const [i, fn] of fnArray.entries()) {
      try {
        let image: any;
        if (named.has(fn)) {
          const name = argsArray[i][0];
          if (typeof name !== "string") image = name;
          else {
            // Names are only good within a page, unless the picture belongs to the whole file
            const common = name.startsWith("g_"), key = `${source}|${common ? "" : index}|${name}`;
            if (seen.has(key)) continue;
            seen.add(key);
            image = await new Promise((resolve, reject) => {
              const late = setTimeout(() => reject(new Error("timeout")), 5000);
              (common ? page.commonObjs : page.objs).get(name, (found: any) => { clearTimeout(late); resolve(found); });
            });
          }
        } else if (inline.has(fn)) image = argsArray[i][0];
        const blob = image && await pictureBlob(image);
        if (blob) zip.file(`page${at + 1}-img${++count}.png`, blob);
      } catch (err) { console.warn("[PDF Editor] A picture couldn't be taken out:", err); }
    }
    if (!inUse(page)) page.cleanup();
  }
  return count ? { zip: await zip.generateAsync({ type: "blob" }), count } : null;
}
