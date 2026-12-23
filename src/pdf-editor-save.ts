/**
 * Writes the PDF editor's document: pages from one or more PDFs plus the marks on
 * them. Added text, shapes, drawings and pictures become real PDF content; what a
 * PDF can't show exactly becomes a small cropped picture with invisible text on top.
 *
 * A page with a redaction is replaced by a picture of itself, and nothing from the
 * original page is copied, so what was redacted is not in the file at all.
 */
import type { PDFDocumentProxy } from "pdfjs-dist";
import {
  PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRef, PDFStream, type PDFObject, type PDFPage,
} from "pdf-lib";
import {
  addWatermark, buildPdf, cleanWatermarkText, loadSource, PdfFileError, quarterTurns, signatureFields,
  type BuildSource, type PageSpec, type Watermark,
} from "./pdf-pages.ts";
import { EmbeddedFont, InvisibleFonts } from "./pdf-embed-font.ts";
import { isSimple, lettersFor, plainName } from "./pdf-fonts.ts";
import { PdfFonts } from "./pdf-font-read.ts";
import { namesInStream, removeTextFromStream, saveDepth } from "./pdf-content-stream.ts";
import {
  hasRedaction, invert, loadMarks, paintMarks, SCENE, sceneMatrix, textEdits,
  type MarkedEdit, type Matrix, type TextEdit,
} from "./pdf-editor-marks.ts";
import { contentRefs, dropUnused, latin1, pageText, streamText, toBytes } from "./pdf-streams.ts";
import { addNotes, type Note } from "./pdf-notes.ts";
import { openPdf } from "./utils/pdfjs.ts";

const N = (name: string) => PDFName.of(name);

export interface SavePage { source: number; index: number; rotate: number; marks?: string; notes?: Note[]; }

export interface SaveJob {
  sources: { name: string; bytes: Uint8Array; made?: boolean }[];
  pages: SavePage[];
  watermark?: Watermark & { marked: Set<number> };
  privacy: boolean;
  fabric: any;
  /** Families on screen that are fonts of the PDF itself, with their names in it (see plainName). */
  pdfFonts?: Map<string, string>;
  openSource: (source: number) => Promise<PDFDocumentProxy>;
  onProgress?: (message: string) => void;
  /** Asked before a digital signature is broken. */
  confirmSigned: () => boolean | Promise<boolean>;
}

/** The finished file, or null when the user chose not to break a signature. */
export async function savePdf(job: SaveJob): Promise<Uint8Array | null> {
  const { sources, pages } = job;
  const redacted = pages.flatMap((p, i) => hasRedaction(p.marks) ? [i] : []);
  const used = [...new Set(pages.map(p => p.source))];
  const docs = new Map<number, PDFDocument>();
  let signed = false;
  for (const source of used) {
    if (sources[source].made) continue;
    job.onProgress?.(`Reading ${sources[source].name}…`);
    const doc = await loadSource(sources[source].bytes, sources[source].name);
    signed ||= signatureFields(doc).length > 0;
    docs.set(source, doc);
  }
  if (signed && !await job.confirmSigned()) return null;

  const finish = async (doc: PDFDocument) => {
    await writeMarks(doc, job);
    pages.forEach(({ notes }, i) => { if (notes?.length) addNotes(doc.getPage(i), notes); });
    if (redacted.length) hideBookmarkTitles(doc, redacted);
    await doc.flush();
    dropUnused(doc);
  };

  const only = docs.get(pages[0].source);
  const inOrder = used.length === 1 && only?.getPageCount() === pages.length && pages.every((p, i) => p.index === i);
  let bytes: Uint8Array;
  if (only && inOrder && !redacted.length) {
    // Same pages in the same order: change the file itself, which keeps attachments, tags and the rest.
    const doc = only;
    if (signed) dropSignatures(doc);
    if (job.privacy) dropMetadata(doc);
    doc.getPages().forEach((page, i) => {
      if (pages[i].rotate) page.node.set(N("Rotate"), PDFNumber.of(quarterTurns(page.getRotation().angle + pages[i].rotate) * 90));
    });
    await finish(doc);
    await addWatermark(doc, job);
    job.onProgress?.("Writing PDF…");
    bytes = await doc.save({ updateFieldAppearances: false, addDefaultPage: false, objectsPerTick: 500 });
  } else {
    const inputs: BuildSource[] = sources.map(({ name, bytes, made }, i) => ({ name, bytes, made, doc: docs.get(i) }));
    const specs: PageSpec[] = pages.map(({ source, index, rotate }) => ({ source, index, rotate }));
    for (const source of used) {
      const own = pages.filter(p => p.source === source);
      let gone = own.filter(p => hasRedaction(p.marks));
      // A redacted copy of a page that also stays readable elsewhere starts from an empty page of its own.
      const open = new Set(own.filter(p => !hasRedaction(p.marks)).map(p => p.index));
      const apart = gone.filter(p => open.has(p.index));
      if (apart.length) {
        const from = inputs[source].doc ??= await loadSource(sources[source].bytes, sources[source].name);
        for (const page of apart) {
          specs[pages.indexOf(page)] = { source: inputs.length, index: 0, rotate: page.rotate };
          inputs.push({ name: sources[source].name, doc: await emptyLike(from.getPage(page.index)), made: true });
        }
        gone = gone.filter(p => !open.has(p.index));
      }
      // Pages that are left out must not stay behind either, in resources they share with others.
      const complete = (docs.get(source)?.getPageCount() ?? 1) === new Set(own.map(p => p.index)).size;
      if (!gone.length && complete) continue;
      const doc = inputs[source].doc ??= await loadSource(sources[source].bytes, sources[source].name);
      inputs[source].hidden = clearPages(doc, gone.map(p => p.index), own.map(p => p.index));
    }
    bytes = await buildPdf(inputs, specs, {
      watermark: job.watermark, stripMetadata: job.privacy || redacted.length > 0, onProgress: job.onProgress, finish,
    });
  }
  docs.clear();

  job.onProgress?.("Checking the result…");
  const check = await openPdf(bytes);
  try {
    if (check.numPages !== pages.length) throw new Error(`expected ${pages.length} pages, got ${check.numPages}`);
    const stamp = squash(cleanWatermarkText(job.watermark?.text ?? ""));
    for (const i of redacted) {
      const { items } = await (await check.getPage(i + 1)).getTextContent();
      const left = squash(items.map((item: any) => item.str ?? "").join(""));
      if (left && left !== stamp) throw new Error(`text was still found on redacted page ${i + 1}, so nothing was saved`);
    }
  } finally {
    await check.loadingTask.destroy();
  }
  return bytes;
}

/** A document with one empty page of the same size and rotation. */
async function emptyLike(page: PDFPage): Promise<PDFDocument> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const { node } = doc.addPage();
  for (const key of ["MediaBox", "CropBox", "Rotate", "UserUnit"]) {
    const value = page.doc.context.lookup(page.node.getInheritableAttribute(N(key)));
    if (value instanceof PDFArray) node.set(N(key), doc.context.obj(value.asArray().map(v => (page.doc.context.lookup(v) as PDFNumber).asNumber())));
    else if (value instanceof PDFNumber) node.set(N(key), value);
  }
  return doc;
}

const squash = (text: string) => text.replace(/\s+/g, "");

/* ── Leaving things out ── */

function dropMetadata(doc: PDFDocument) {
  const { context } = doc;
  delete context.trailerInfo.Info;
  delete context.trailerInfo.ID;
  const clean = (obj: PDFObject) => {
    const dict = obj instanceof PDFStream ? obj.dict : obj;
    if (dict instanceof PDFArray) dict.asArray().forEach(clean);
    if (!(dict instanceof PDFDict)) return;
    for (const key of ["Metadata", "PieceInfo", "LastModified"]) dict.delete(N(key));
    dict.values().forEach(clean);
  };
  for (const [, obj] of context.enumerateIndirectObjects()) clean(obj);
}

/** A changed file can't keep a valid signature, so its field is left empty rather than broken. */
function dropSignatures(doc: PDFDocument) {
  for (const field of signatureFields(doc)) field.delete(N("V"));
  doc.catalog.delete(N("Perms"));
  doc.catalog.lookupMaybe(N("AcroForm"), PDFDict)?.delete(N("SigFlags"));
}

/**
 * Empty the pages that have redactions, and cut the resources of the other kept pages down
 * to what they use: pages often share one list, which would carry a redacted picture
 * along. Returns the annotations and form fields that must not be copied.
 */
function clearPages(doc: PDFDocument, gone: number[], kept: number[]): Set<PDFRef> {
  const { context } = doc;
  const hidden = new Set<PDFRef>();
  const pages = doc.getPages();
  for (const index of gone) {
    const { node } = pages[index];
    const annots = context.lookup(node.get(N("Annots")));
    if (annots instanceof PDFArray) for (const a of annots.asArray()) if (a instanceof PDFRef) hidden.add(a);
    const keep = ["Type", "Parent", "MediaBox", "CropBox", "Rotate", "UserUnit"];
    for (const key of node.keys()) if (!keep.includes(key.decodeText())) node.delete(key);
    node.set(N("Resources"), context.obj({}));
  }

  const done = new Set<PDFObject>();
  const find = (dict: PDFDict, key: string) => context.lookup(dict.get(N(key)));
  /** Cut `owner`'s resources down to the names in `text`, then do the same inside what is left. */
  const cut = (owner: PDFDict, resources: PDFObject | undefined, text: string) => {
    if (!(resources instanceof PDFDict)) return;
    const names = new Set([...namesInStream(text)].map(N));
    const inner: PDFStream[] = [];
    const visit = (group: string, value: PDFObject | undefined) => {
      if (value instanceof PDFStream) inner.push(value);
      if (!(value instanceof PDFDict)) return;
      if (group === "ExtGState") {
        const mask = find(value, "SMask");
        const shape = mask instanceof PDFDict ? find(mask, "G") : undefined;
        if (shape instanceof PDFStream) inner.push(shape);
      }
      if (group === "Font" && find(value, "Subtype") === N("Type3") && !done.has(value)) {
        done.add(value);
        const glyphs = find(value, "CharProcs");
        const streams = glyphs instanceof PDFDict ? glyphs.values().map(g => context.lookup(g)) : [];
        cut(value, find(value, "Resources"), streams.map(s => s instanceof PDFStream ? streamText(s) : "").join("\n"));
      }
    };
    // A form without resources of its own borrows its parent's, so its names count as well.
    const borrowed = new Set<PDFObject>();
    for (let grew = true; grew;) {
      grew = false;
      for (const group of ["XObject", "Pattern"]) {
        const list = find(resources, group);
        if (!(list instanceof PDFDict)) continue;
        for (const name of names) {
          const form = context.lookup(list.get(name));
          if (!(form instanceof PDFStream) || borrowed.has(form) || find(form.dict, "Subtype") === N("Image")) continue;
          borrowed.add(form);
          if (form.dict.has(N("Resources"))) continue;
          for (const n of namesInStream(streamText(form))) names.add(N(n));
          grew = true;
        }
      }
    }
    const next = context.obj({});
    for (const [group, value] of resources.entries()) {
      const list = context.lookup(value);
      if (!(list instanceof PDFDict)) { next.set(group, value); continue; }
      const left = context.obj({});
      for (const [key, item] of list.entries()) {
        if (!names.has(key) && !key.decodeText().startsWith("Default")) continue;
        left.set(key, item);
        visit(group.decodeText(), context.lookup(item));
      }
      next.set(group, left);
    }
    owner.set(N("Resources"), next);
    inner.forEach(cutStream);
  };
  const cutStream = (stream: PDFStream) => {
    if (done.has(stream) || find(stream.dict, "Subtype") === N("Image")) return;
    done.add(stream);
    if (stream.dict.has(N("Resources"))) cut(stream.dict, find(stream.dict, "Resources"), streamText(stream));
  };

  try {
    for (const index of kept) {
      if (gone.includes(index)) continue;
      const { node } = pages[index];
      const text = pageText(pages[index]);
      if (text === null) {
        if (!gone.length) continue; // nothing secret: keep all it may need
        throw new Error("unreadable page content");
      }
      cut(node, context.lookup(node.getInheritableAttribute(N("Resources"))), text);
      const annots = context.lookup(node.get(N("Annots")));
      for (const a of annots instanceof PDFArray ? annots.asArray() : []) {
        const annot = context.lookup(a);
        const looks = annot instanceof PDFDict ? find(annot, "AP") : undefined;
        for (const look of looks instanceof PDFDict ? looks.values() : []) {
          const target = context.lookup(look);
          const states = target instanceof PDFDict ? target.values().map(v => context.lookup(v)) : [target];
          for (const s of states) if (s instanceof PDFStream) cutStream(s);
        }
      }
    }
    // Default form resources are only fonts in practice; anything else could be a leftover from a redacted page.
    const form = find(doc.catalog, "AcroForm");
    const defaults = form instanceof PDFDict ? find(form, "DR") : undefined;
    if (defaults instanceof PDFDict) for (const key of defaults.keys()) if (!["Font", "Encoding"].includes(key.decodeText())) defaults.delete(key);
  } catch (err) {
    console.warn("[PDF Editor] Could not check shared resources:", err);
    if (!gone.length) return hidden;
    throw new PdfFileError("This PDF is partly damaged, so it isn't certain that redacted content would really be gone. Nothing was saved.");
  }
  return hidden;
}

/** A bookmark often repeats the heading it points to, so redacted pages get neutral titles. */
function hideBookmarkTitles(doc: PDFDocument, redacted: number[]) {
  const { context } = doc;
  const numbers = new Map(redacted.map(i => [doc.getPage(i).ref, i + 1]));
  for (const [, obj] of context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFDict) || !obj.has(N("Title")) || !obj.has(N("Parent"))) continue;
    const action = context.lookup(obj.get(N("A")));
    const dest = context.lookup(obj.get(N("Dest")) ?? (action instanceof PDFDict ? action.get(N("D")) : undefined));
    const number = dest instanceof PDFArray && numbers.get(dest.get(0) as PDFRef);
    if (number) obj.set(N("Title"), PDFHexString.fromText(`Page ${number}`));
  }
}

/* ── Marks ── */

interface PageWork { page: PDFPage; scene: Matrix; objects: any[]; edits: MarkedEdit[]; items: any[]; }

async function writeMarks(doc: PDFDocument, job: SaveJob) {
  const pages = doc.getPages();
  const writer = new MarkWriter(doc, job);
  const work: PageWork[] = [];
  for (const [i, { source, index, rotate, marks }] of job.pages.entries()) {
    if (!marks) continue;
    job.onProgress?.(`Adding your changes to page ${i + 1}…`);
    const view = await (await job.openSource(source)).getPage(index + 1);
    const objects = await loadMarks(job.fabric, marks, view, rotate);
    const scene = sceneMatrix(view, rotate);
    if (hasRedaction(marks)) {
      await writer.flatten(pages[i], view, scene, objects, rotate);
      continue;
    }
    const edits = textEdits(objects, scene);
    const items = edits.some(e => e.changed && !e.edit.ocr) ? (await view.getTextContent()).items : [];
    work.push({ page: pages[i], scene, objects, edits, items });
  }

  const covered = await removeEditedText(doc, work);
  for (const { page, scene, objects, edits } of work) {
    const skip = new Set<any>();
    for (const { edit, cover, text, changed } of edits) {
      // An unchanged edit leaves the original text alone.
      if (!changed) { skip.add(cover); if (text) skip.add(text); }
      else if (!edit.ocr && !covered.has(edit)) skip.add(cover);
    }
    await writer.draw(page, scene, objects.filter(o => !skip.has(o)));
  }
  writer.finish();
}

/**
 * Take edited text out of the page. Returns the edits where that wasn't possible
 * without disturbing other text; those keep their cover, as on screen.
 */
async function removeEditedText(doc: PDFDocument, work: PageWork[]): Promise<Set<TextEdit>> {
  const covered = new Set<TextEdit>();
  const tried: { page: PDFPage; before: PDFObject | undefined; edits: TextEdit[]; items: any[] }[] = [];
  for (const { page, edits, items } of work) {
    const changed = edits.filter(e => e.changed && !e.edit.ocr).map(e => e.edit);
    if (!changed.length) continue;
    const text = pageText(page);
    const targets = changed.map(edit => ({ edit, pdfX: edit.x, pdfY: edit.y, width: edit.width, direction: edit.direction, tolerance: 1.5 }));
    const result = text === null ? null : removeTextFromStream(text, targets);
    const removed: TextEdit[] = [];
    for (const target of targets) (result?.found.has(target) ? removed.push(target.edit) : covered.add(target.edit));
    if (!removed.length) continue;
    const before = page.node.get(N("Contents"));
    page.node.set(N("Contents"), doc.context.register(doc.context.flateStream(toBytes(result!.text))));
    tried.push({ page, before, edits: removed, items });
  }
  if (!tried.length) return covered;

  // Read the changed pages back: exactly the edited text should be missing.
  const order = doc.getPages();
  const bytes = await buildPdf([{ name: "", doc }], tried.map(t => ({ source: 0, index: order.indexOf(t.page), rotate: 0 })));
  const check = await openPdf(bytes);
  try {
    for (const [i, { page, before, edits, items }] of tried.entries()) {
      const now: any[] = (await (await check.getPage(i + 1)).getTextContent()).items;
      const near = (a: any, x: number, y: number) => Math.hypot(a.transform[4] - x, a.transform[5] - y) < 1;
      const expected = items.filter(item => item.str?.trim() && !edits.some(e => near(item, e.x, e.y)));
      const same = squash(expected.map(item => item.str).join("")) === squash(now.map(item => item.str ?? "").join(""))
        && expected.every(item => {
          const twins = now.filter(other => other.str === item.str);
          return !twins.length || twins.some(other => near(other, item.transform[4], item.transform[5]));
        });
      if (same) continue;
      if (before) page.node.set(N("Contents"), before);
      edits.forEach(e => covered.add(e));
    }
  } finally {
    await check.loadingTask.destroy();
  }
  return covered;
}

const num = (n: number) => String(+n.toFixed(4));
const matrix = (m: number[]) => `${m.map(n => +n.toFixed(6)).join(" ")} cm`;

/** Drawing instructions, with the fonts, pictures and graphics states they use. */
class Layer {
  ops: string[] = [];
  used = { Font: new Set<PDFRef>(), XObject: new Set<PDFRef>(), ExtGState: new Set<PDFRef>() };
}

const RTL = /[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}]/u;

const graphemes = (text: string) => typeof Intl.Segmenter === "function"
  ? Array.from(new Intl.Segmenter().segment(text), s => s.segment) : Array.from(text);

class MarkWriter {
  /** Distinct from the names in a file this editor saved before. */
  private prefix = `M${Date.now().toString(36)}`;
  private names = new Map<PDFRef, string>();
  private fonts = new Map<string, EmbeddedFont>();
  private invisible: InvisibleFonts;
  private images = new Map<string, Promise<PDFRef>>();
  private states = new Map<string, PDFRef>();
  private pdfFonts?: PdfFonts;
  private page?: PDFPage;
  private measure = document.createElement("canvas").getContext("2d")!;

  constructor(private doc: PDFDocument, private job: SaveJob) {
    this.invisible = new InvisibleFonts(doc.context);
  }

  finish() {
    this.fonts.forEach(font => font.finish());
    this.invisible.finish();
  }

  private use(layer: Layer, group: keyof Layer["used"], ref: PDFRef) {
    layer.used[group].add(ref);
    let name = this.names.get(ref);
    if (!name) this.names.set(ref, name = `${this.prefix}${this.names.size}`);
    return `/${name}`;
  }

  /** Add the layer's resources to a resource dictionary, leaving shared ones untouched. */
  private resources(layer: Layer, base?: PDFDict) {
    const { context } = this.doc;
    const out = context.obj({});
    for (const [key, value] of base?.entries() ?? []) out.set(key, value);
    for (const [group, refs] of Object.entries(layer.used)) {
      if (!refs.size) continue;
      const own = context.obj({});
      const old = context.lookup(out.get(N(group)));
      if (old instanceof PDFDict) for (const [key, value] of old.entries()) own.set(key, value);
      for (const ref of refs) own.set(N(this.names.get(ref)!), ref);
      out.set(N(group), own);
    }
    return out;
  }

  async draw(page: PDFPage, scene: Matrix, objects: any[]) {
    const layer = new Layer();
    this.page = page;
    for (const obj of objects) await this.object(layer, obj);
    this.append(page, scene, layer);
  }

  /** Put a layer in scene coordinates on top of a page. */
  private append(page: PDFPage, scene: Matrix, layer: Layer) {
    if (!layer.ops.length) return;
    const { context } = this.doc;
    const text = pageText(page);
    const depth = text === null ? { lowest: 0, end: 0 } : saveDepth(text);
    const open = 1 - depth.lowest;
    const stream = (ops: string) => context.register(context.flateStream(ops));
    page.node.set(N("Contents"), context.obj([
      stream("q\n".repeat(open)), ...contentRefs(page),
      stream(`\n${"Q\n".repeat(open + depth.end)}q ${matrix(invert(scene))}\n${layer.ops.join("\n")}\nQ\n`),
    ]));
    const base = context.lookup(page.node.getInheritableAttribute(N("Resources")));
    page.node.set(N("Resources"), this.resources(layer, base instanceof PDFDict ? base : undefined));
  }

  /** Replace a page that was emptied by a picture of how it looks, with its marks. */
  async flatten(page: PDFPage, view: any, scene: Matrix, objects: any[], rotate: number) {
    const viewport = (scale: number) => view.getViewport({ scale, rotation: (view.rotate + rotate) % 360 });
    const { width, height } = viewport(SCENE);
    // 200 dpi, less for very large pages
    const sharpness = Math.min(200 / 72 / SCENE, Math.sqrt(16e6 / (width * height)));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width * sharpness));
    canvas.height = Math.max(1, Math.round(height * sharpness));
    const ctx = canvas.getContext("2d", { alpha: false })!;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await view.render({ canvas, canvasContext: ctx, viewport: viewport(SCENE * sharpness) }).promise;
    ctx.setTransform(canvas.width / width, 0, 0, canvas.height / height, 0, 0);
    paintMarks(ctx, objects);
    const layer = new Layer();
    const image = await embedCanvas(this.doc, canvas, true);
    layer.ops.push(`${matrix([width, 0, 0, -height, 0, height])} ${this.use(layer, "XObject", image)} Do`);
    this.append(page, scene, layer);
  }

  private async object(layer: Layer, obj: any) {
    if (!obj.visible || !obj.opacity) return;
    const type = String(obj.type).toLowerCase();
    const isText = type === "i-text" || type === "itext" || type === "textbox" || type === "text";
    if (isText && !obj.text.trim()) return;
    const plain = !obj.shadow && !obj.clipPath && !obj.backgroundColor && !obj.strokeUniform
      && obj.globalCompositeOperation === "source-over"
      && (!obj.fill || typeof obj.fill === "string") && (!obj.stroke || typeof obj.stroke === "string");
    let ops: string | null = null;
    if (plain) {
      try {
        if (type === "path") ops = this.paint(layer, obj, pathOps(obj));
        else if (type === "rect" && !obj.rx && !obj.ry) {
          const { width: w, height: h } = obj;
          ops = this.paint(layer, obj, `${[-w / 2, -h / 2, w, h].map(num).join(" ")} re`);
        } else if (type === "ellipse") ops = this.paint(layer, obj, ellipseOps(obj.rx, obj.ry));
        else if (type === "image") ops = await this.picture(layer, obj);
        else if (isText) ops = await this.text(layer, obj);
      } catch (err) {
        console.warn("[PDF Editor] Saving an object as a picture:", err);
      }
    }
    ops ??= await this.snapshot(layer, obj);
    layer.ops.push(`q\n${ops}\nQ`);
  }

  private state(layer: Layer, fill: number, stroke = fill) {
    if (fill >= 1 && stroke >= 1) return "";
    const key = `${num(fill)} ${num(stroke)}`;
    let ref = this.states.get(key);
    if (!ref) {
      const { context } = this.doc;
      this.states.set(key, ref = context.register(context.obj({ Type: "ExtGState", ca: +num(fill), CA: +num(stroke) })));
    }
    return `${this.use(layer, "ExtGState", ref)} gs `;
  }

  private color(css: string | null | undefined): { ink: string; alpha: number } {
    if (!css || css === "transparent") return { ink: "", alpha: 0 };
    const [r, g, b, a = 1] = new this.job.fabric.Color(css).getSource();
    return { ink: [r, g, b].map(c => num(c / 255)).join(" "), alpha: a };
  }

  /** Fill and stroke a path the way Fabric does. */
  private paint(layer: Layer, obj: any, path: string): string {
    const place = matrix(obj.calcTransformMatrix());
    const fill = this.color(obj.fill), stroke = this.color(obj.strokeWidth ? obj.stroke : null);
    const line = () => [
      `${num(obj.strokeWidth)} w ${{ butt: 0, round: 1, square: 2 }[obj.strokeLineCap as "butt"] ?? 0} J`,
      `${{ miter: 0, round: 1, bevel: 2 }[obj.strokeLineJoin as "miter"] ?? 0} j ${num(Math.max(1, obj.strokeMiterLimit))} M`,
      obj.strokeDashArray?.length ? `[${obj.strokeDashArray.map(num).join(" ")}] ${num(obj.strokeDashOffset || 0)} d` : "",
      `${stroke.ink} RG`, path, "S",
    ].join("\n");
    if (!fill.alpha || !stroke.alpha) {
      const alpha = (fill.alpha || stroke.alpha) * obj.opacity;
      const body = fill.alpha ? `${fill.ink} rg\n${path}\nf` : stroke.alpha ? line() : "";
      return `${this.state(layer, alpha)}${place}\n${body}`;
    }
    const both = (on: Layer) => `${this.state(on, fill.alpha, stroke.alpha)}${fill.ink} rg\n${path}\nf\n${line()}`;
    if (obj.opacity >= 1) return `${place}\n${both(layer)}`;
    // Fill and stroke overlap, so they are faded together as a group.
    const inner = new Layer();
    const ops = both(inner);
    const w = obj.width + obj.strokeWidth * 2, h = obj.height + obj.strokeWidth * 2;
    const { context } = this.doc;
    const form = context.register(context.flateStream(ops, {
      Type: "XObject", Subtype: "Form", BBox: [-w / 2, -h / 2, w / 2, h / 2],
      Group: { Type: "Group", S: "Transparency", CS: "DeviceRGB" }, Resources: this.resources(inner),
    }));
    return `${this.state(layer, obj.opacity)}${place}\n${this.use(layer, "XObject", form)} Do`;
  }

  /* ── Pictures ── */

  private async picture(layer: Layer, obj: any): Promise<string | null> {
    const el = obj.getElement();
    const wide = el.naturalWidth || el.width, high = el.naturalHeight || el.height;
    if (obj.cropX || obj.cropY || obj.filters?.length || obj.stroke || obj.width !== wide || obj.height !== high) return null;
    const m = obj.calcTransformMatrix();
    // More than 300 dpi only makes the file bigger.
    const shown = Math.max(wide * Math.hypot(m[0], m[1]), high * Math.hypot(m[2], m[3])) / SCENE / 72 * 300;
    const longest = Math.max(wide, high);
    const limit = longest > shown * 1.5 ? Math.max(1, Math.ceil(shown)) : longest;
    const key = `${obj.getSrc()} ${limit}`;
    let image = this.images.get(key);
    if (!image) {
      image = fetch(obj.getSrc()).then(r => r.blob()).then(blob => embedPicture(this.doc, blob, el, limit));
      this.images.set(key, image);
    }
    const ref = await image;
    return `${this.state(layer, obj.opacity)}${matrix(m)}\n${matrix([wide, 0, 0, -high, -wide / 2, high / 2])} ${this.use(layer, "XObject", ref)} Do`;
  }

  /** The object as a cropped picture, with invisible text on top when it is text. */
  private async snapshot(layer: Layer, obj: any): Promise<string> {
    const box = obj.getBoundingRect();
    const pad = 2 + (obj.fontSize ?? 0) * 0.3 * Math.max(obj.scaleX, obj.scaleY);
    const x = box.left - pad, y = box.top - pad, w = box.width + pad * 2, h = box.height + pad * 2;
    const sharpness = Math.min(3, 6000 / Math.max(w, h));
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(w * sharpness);
    canvas.height = Math.ceil(h * sharpness);
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    ctx.setTransform(sharpness, 0, 0, sharpness, -x * sharpness, -y * sharpness);
    paintMarks(ctx, [obj]);
    const ink = trim(canvas);
    if (!ink) return "";
    const image = await embedCanvas(this.doc, ink.canvas, false);
    const left = x + ink.x / sharpness, top = y + ink.y / sharpness;
    const wide = ink.width / sharpness, high = ink.height / sharpness;
    const ops = `q ${matrix([wide, 0, 0, -high, left, top + high])} ${this.use(layer, "XObject", image)} Do Q`;
    return typeof obj.text === "string" ? `${ops}\n${this.hiddenText(layer, obj)}` : ops;
  }

  /* ── Text ── */

  /** Widths of the text's beginnings, as the browser lays it out, in thousandths of the font size. */
  private measurer(obj: any) {
    this.measure.font = obj._getFontDeclaration({ fontSize: 200 });
    return (text: string) => this.measure.measureText(text).width * 5;
  }

  /** What each character is written with: the PDF's own font, or a font file that gets embedded. */
  private async letters(obj: any, chars: Set<string>): Promise<Map<string, WrittenLetter> | null> {
    const out = new Map<string, WrittenLetter>();
    const own = this.job.pdfFonts?.get(obj.fontFamily);
    if (own) {
      const found = this.ownFont(own, chars);
      if (!found) return null;
      for (const char of chars) {
        const code = found.font.code(char);
        if (code === undefined) { out.set(char, { key: own, width: 0, write: () => ({ ref: found.ref, hex: "" }) }); continue; } // a space it lacks becomes a gap
        out.set(char, { key: own, width: found.font.glyph(code).width * 1000, write: () => ({ ref: found.ref, hex: found.font.hex(code) }) });
      }
      return out;
    }
    const letters = await lettersFor(obj.fontFamily, weightOf(obj), obj.fontStyle === "italic", chars);
    for (const [char, { font, glyph, key }] of letters ?? []) out.set(char, {
      key, width: font.width(glyph), write: () => {
        let embedded = this.fonts.get(key);
        if (!embedded) this.fonts.set(key, embedded = new EmbeddedFont(this.doc.context, font, key.split("|")[0]));
        return { ref: embedded.ref, hex: embedded.encode(char, glyph) };
      },
    });
    return letters && out;
  }

  /** A font that is in the document already and has all the characters, from this page if possible. */
  private ownFont(name: string, chars: Set<string>) {
    this.pdfFonts ??= new PdfFonts(this.doc.context);
    for (const page of [this.page!, ...this.doc.getPages()]) {
      for (const [ref, font] of this.pdfFonts.in(page.node.getInheritableAttribute(N("Resources")))) {
        if (plainName(font.name) !== name || !font.bytes || ![...chars].every(c => c === " " || font.code(c) !== undefined)) continue;
        return { ref: ref instanceof PDFRef ? ref : this.doc.context.register(ref), font };
      }
    }
    return null;
  }

  private async text(layer: Layer, obj: any): Promise<string | null> {
    const styled = Object.values(obj.styles ?? {}).some((line: any) => Object.keys(line).length);
    if (!isSimple(obj.text) || styled || obj.path || obj.stroke || obj.textBackgroundColor || obj.direction === "rtl") return null;
    const { runs, bars } = layout(obj);
    const letters = await this.letters(obj, new Set(runs.flatMap(r => Array.from(r.text))));
    if (!letters) return null;
    // Letters of another width mean the screen shows a different font.
    const width = this.measurer(obj);
    for (const [char, letter] of letters) if (Math.abs(width(char) - letter.width) > 12 && char !== " ") return null;
    const { ink, alpha } = this.color(obj.fill);
    const size = obj.fontSize;
    const out = [`${this.state(layer, alpha * obj.opacity)}${matrix(obj.calcTransformMatrix())}`, `${ink} rg`];
    for (const [x, y, w, h] of bars) out.push(`${[x, y, w, h].map(num).join(" ")} re f`);
    // Fabric draws letter by letter when they are spaced; lines are put back together here.
    const lines: { top: number; letters: { char: string; at: number }[] }[] = [];
    for (const { text, left, top } of runs) {
      let line = lines[lines.length - 1], before = "", at = 0;
      if (line?.top !== top) lines.push(line = { top, letters: [] });
      for (const char of Array.from(text)) {
        line.letters.push({ char, at: left * 1000 / size + at });
        at = width(before += char);
      }
    }
    for (const { top, letters: line } of lines) {
      let open = "", key = "", shown: string[] = [];
      const close = () => { if (open) out.push(`${open}[${shown.join("")}] TJ ET`); shown = []; };
      line.forEach(({ char, at }, i) => {
        const letter = letters.get(char)!, { ref, hex } = letter.write();
        if (letter.key !== key) {
          close();
          key = letter.key;
          open = `BT ${this.use(layer, "Font", ref)} ${num(size)} Tf 1 0 0 -1 ${num(at * size / 1000)} ${num(top)} Tm `;
        }
        const gap = i + 1 < line.length ? at + letter.width - line[i + 1].at : 0;
        shown.push(`${hex && `<${hex}>`}${Math.abs(gap) > 0.5 ? num(+gap.toFixed(1)) : ""}`);
      });
      close();
    }
    return out.join("\n");
  }

  private hiddenText(layer: Layer, obj: any): string {
    const width = this.measurer(obj);
    const size = obj.fontSize;
    const out = [`q ${matrix(obj.calcTransformMatrix())}`];
    for (const { text, left, top } of layout(obj).runs) {
      let at = 0;
      for (const piece of visualOrder(text)) {
        const w = width(piece) || 1, code = Math.max(10, Math.round(w / 10) * 10);
        const { ref, hex } = this.invisible.encode(piece, code);
        out.push(`BT ${this.use(layer, "Font", ref)} ${num(size)} Tf 1 0 0 -1 ${num(left + at * size / 1000)} ${num(top)} Tm <${hex}> Tj ET`);
        at += w;
      }
    }
    out.push("Q");
    return out.join("\n");
  }
}

const weightOf = (obj: any) => obj.fontWeight === "bold" ? 700 : Number(obj.fontWeight) || 400;

interface WrittenLetter { key: string; /** In thousandths of the font size. */ width: number; write: () => { ref: PDFRef; hex: string }; }

/** Where Fabric draws each line of a text object and its underlines, around the object's center. */
function layout(obj: any) {
  const runs: { text: string; left: number; top: number }[] = [];
  const bars: [number, number, number, number][] = [];
  const recorder: any = {
    direction: "ltr", canvas: { setAttribute() {} }, save() {}, restore() {},
    fillRect: (x: number, y: number, w: number, h: number) => { if (w > 0) bars.push([x, y, w, h]); },
  };
  obj._renderChar = (_method: string, _ctx: any, _line: number, _char: number, chars: string, left: number, top: number) => {
    const text = chars.replace(/\s/g, " ");
    if (text) runs.push({ text, left, top });
  };
  try {
    obj._renderTextCommon(recorder, "fillText");
    for (const kind of ["underline", "overline", "linethrough"]) obj._renderTextDecoration(recorder, kind);
  } finally {
    delete obj._renderChar;
  }
  return { runs, bars };
}

/** Split text into characters from left to right as displayed. Viewers turn right-to-left runs back. */
function visualOrder(text: string): string[] {
  if (!RTL.test(text)) return graphemes(text);
  const parts = text.match(new RegExp(`${RTL.source}(?:[^\\p{Script=Latin}\\p{N}]*${RTL.source})?[\\p{M}]*|[^]`, "gu")) ?? [];
  const out: string[] = [];
  let run: string[] = [];
  for (const part of parts) {
    if (RTL.test(part)) { run.unshift(...graphemes(part).reverse()); continue; }
    if (run.length && part === " ") { run.unshift(part); continue; }
    out.push(...run, part);
    run = [];
  }
  return [...out, ...run];
}

function ellipseOps(rx: number, ry: number): string {
  const k = 0.5522847498, x = rx * k, y = ry * k, curve = (...p: number[]) => `${p.map(num).join(" ")} c`;
  return [`${num(-rx)} 0 m`, curve(-rx, -y, -x, -ry, 0, -ry), curve(x, -ry, rx, -y, rx, 0), curve(rx, y, x, ry, 0, ry), curve(-x, ry, -rx, y, -rx, 0), "h"].join("\n");
}

function pathOps(obj: any): string {
  const { x: ox, y: oy } = obj.pathOffset;
  let px = 0, py = 0;
  return obj.path.map(([cmd, ...v]: any[]) => {
    const p = v.map((n: number, i: number) => n - (i % 2 ? oy : ox));
    let line: string;
    if (cmd === "M") line = `${p.map(num).join(" ")} m`;
    else if (cmd === "L") line = `${p.map(num).join(" ")} l`;
    else if (cmd === "C") line = `${p.map(num).join(" ")} c`;
    else if (cmd === "Q") {
      const [cx, cy, x, y] = p;
      line = `${[px + (cx - px) * 2 / 3, py + (cy - py) * 2 / 3, x + (cx - x) * 2 / 3, y + (cy - y) * 2 / 3, x, y].map(num).join(" ")} c`;
    } else if (cmd === "Z" || cmd === "z") return "h";
    else throw new Error(`path command ${cmd}`);
    [px, py] = p.slice(-2);
    return line;
  }).join("\n");
}

/* ── Embedding pictures ── */

/** Cut a canvas down to what is drawn on it. */
function trim(canvas: HTMLCanvasElement) {
  const { width: w, height: h } = canvas;
  const pixels = new Uint32Array(canvas.getContext("2d")!.getImageData(0, 0, w, h).data.buffer);
  let x0 = w, x1 = -1, y0 = h, y1 = -1;
  for (let y = 0, i = 0; y < h; y++) for (let x = 0; x < w; x++, i++) {
    if (!pixels[i]) continue;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    y1 = y;
  }
  if (x1 < 0) return null;
  const width = x1 - x0 + 1, height = y1 - y0 + 1;
  const out = document.createElement("canvas");
  out.width = width;
  out.height = height;
  out.getContext("2d")!.drawImage(canvas, -x0, -y0);
  canvas.width = canvas.height = 0;
  return { canvas: out, x: x0, y: y0, width, height };
}

const encode = (canvas: HTMLCanvasElement, type: string, quality?: number) => new Promise<Uint8Array>((done, fail) =>
  canvas.toBlob(async blob => blob ? done(new Uint8Array(await blob.arrayBuffer())) : fail(new Error("the picture is too large")), type, quality));

/** Embed a canvas and free it. Opaque ones become JPEG when that is much smaller. */
async function embedCanvas(doc: PDFDocument, canvas: HTMLCanvasElement, opaque: boolean): Promise<PDFRef> {
  const png = await encode(canvas, "image/png");
  const jpeg = opaque && png.length > 500_000 ? await encode(canvas, "image/jpeg", 0.92) : null;
  canvas.width = canvas.height = 0;
  if (jpeg && jpeg.length < png.length / 2) return embedded(doc.embedJpg(jpeg));
  return (opaque && embedRgbPng(doc, png)) || embedded(doc.embedPng(png));
}

async function embedded(image: ReturnType<PDFDocument["embedPng"]>) {
  const done = await image;
  await done.embed();
  return done.ref;
}

/** PDF can hold the compressed pixels of a plain RGB PNG as they are. */
function embedRgbPng(doc: PDFDocument, png: Uint8Array): PDFRef | null {
  const v = new DataView(png.buffer, png.byteOffset, png.byteLength);
  if (png[24] !== 8 || png[25] !== 2 || png[28]) return null;
  const parts: Uint8Array[] = [];
  for (let at = 8; at < png.length; at += v.getUint32(at) + 12) {
    if (v.getUint32(at + 4) === 0x49444154) parts.push(png.subarray(at + 8, at + 8 + v.getUint32(at)));
  }
  const data = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { data.set(p, at); at += p.length; }
  const width = v.getUint32(16);
  return doc.context.register(doc.context.stream(data, {
    Type: "XObject", Subtype: "Image", Width: width, Height: v.getUint32(20), ColorSpace: "DeviceRGB", BitsPerComponent: 8,
    Filter: "FlateDecode", DecodeParms: { Predictor: 15, Colors: 3, Columns: width },
  }));
}

/** Embed a picture file, at most `limit` pixels on its longest side. */
async function embedPicture(doc: PDFDocument, blob: Blob, el: CanvasImageSource & { naturalWidth: number; naturalHeight: number }, limit: number) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const { naturalWidth: w, naturalHeight: h } = el;
  const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
  const scale = Math.min(1, limit / Math.max(w, h));
  const plain = isJpeg && scale === 1 ? cleanJpeg(bytes) : null;
  if (plain) return embedded(doc.embedJpg(plain));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const ctx = canvas.getContext("2d", { alpha: !isJpeg })!;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(el, 0, 0, canvas.width, canvas.height);
  return embedCanvas(doc, canvas, isJpeg);
}

/**
 * The JPEG without camera data such as its location, or null when a PDF viewer
 * would show it differently from the browser (turned by EXIF, or other colors).
 */
export function cleanJpeg(bytes: Uint8Array): Uint8Array | null {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const parts = [bytes.subarray(0, 2)];
  for (let at = 2; at + 4 < bytes.length;) {
    const marker = v.getUint16(at), size = v.getUint16(at + 2) + 2, data = bytes.subarray(at, at + size);
    if (marker >> 8 !== 0xff) return null;
    if (marker === 0xffda) { parts.push(bytes.subarray(at)); break; }
    if (marker >= 0xffc0 && marker <= 0xffc2 && data[9] !== 3 && data[9] !== 1) return null;
    const text = marker === 0xffe1 || marker === 0xffe2 ? latin1(data.subarray(0, 4000)) : "";
    if (text.startsWith("Exif", 4)) {
      const little = text[10] === "I", tiff = at + 10, dir = tiff + v.getUint32(tiff + 4, little);
      for (let i = 0; dir + 2 + i * 12 + 12 < at + size && i < v.getUint16(dir, little); i++) {
        const entry = dir + 2 + i * 12;
        if (v.getUint16(entry, little) === 0x0112 && v.getUint16(entry + 8, little) > 1) return null;
      }
    }
    if (text.startsWith("ICC_PROFILE", 4) && !/sRGB|s\0R\0G\0B/.test(text)) return null;
    const drop = (marker >= 0xffe1 && marker <= 0xffef && marker !== 0xffee) || marker === 0xfffe;
    if (!drop) parts.push(data);
    at += size;
  }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

/* ── New pages ── */

const NO_INFO = { updateMetadata: false };

export async function blankPage(width: number, height: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create(NO_INFO);
  doc.addPage([width, height]);
  return doc.save();
}

/** A page with one picture on it, as large as fits on A4 or Letter-sized paper. */
export async function picturePage(file: Blob): Promise<{ bytes: Uint8Array; width: number; height: number }> {
  const url = URL.createObjectURL(file);
  try {
    const el = new Image();
    el.src = url;
    await el.decode();
    const w = el.naturalWidth, h = el.naturalHeight;
    if (!w || !h) throw new Error("empty picture");
    const scale = Math.min(842 / Math.max(w, h), 595 / Math.min(w, h));
    const width = w * scale, height = h * scale;
    const doc = await PDFDocument.create(NO_INFO);
    const page = doc.addPage([width, height]);
    const ref = await embedPicture(doc, file, el, Math.min(Math.max(w, h), 3508));
    page.node.set(N("Resources"), doc.context.obj({ XObject: { Im: ref } }));
    page.node.set(N("Contents"), doc.context.register(doc.context.flateStream(`q ${matrix([width, 0, 0, height, 0, 0])} /Im Do Q`)));
    return { bytes: await doc.save(), width, height };
  } finally {
    URL.revokeObjectURL(url);
  }
}
