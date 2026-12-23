/**
 * Whole-page PDF assembly for the PDF editor: takes pages from one or more
 * PDFs, in any order, and writes a new PDF.
 *
 * pdf-lib's own copyPages() is not used because it follows links: a page that
 * links to a "deleted" page drags that page's content into the output, hidden
 * but recoverable, and the link then points at the hidden copy. Here every page
 * reference is mapped to its new page up front, or dropped.
 */
import {
  PDFArray, PDFDict, PDFDocument, PDFHexString, PDFInvalidObject, PDFName, PDFNull, PDFNumber,
  PDFPage, PDFPageLeaf, PDFPageTree, PDFRawStream, PDFRef, PDFString, StandardFonts, ParseSpeeds,
  degrees, rgb, type PDFContext, type PDFFont, type PDFImage, type PDFObject,
} from "pdf-lib";

export interface PageInfo { width: number; height: number; }
export interface PageSpec { source: number; index: number; rotate: number; }
export interface Watermark {
  text: string;
  /** #rrggbb */
  color: string;
  opacity: number;
  /** Percentage of the longest line that fits on the page. */
  size: number;
  diagonal: boolean;
}

/** An error whose message is meant for the user. */
export class PdfFileError extends Error {}

const N = (name: string) => PDFName.of(name);
const DAMAGED = "is damaged or incomplete, so its pages can't be copied safely.";

/* ── Page ranges ── */

/** Parse "1-3, 7, 10-" into zero-based indices. Throws PdfFileError on bad input. */
export function parsePageRange(text: string, total: number): number[] {
  const picked = new Set<number>();
  const parts = text.replace(/\s*[-–—]\s*/g, "-").split(/[,;\s]+/).filter(Boolean);
  if (!parts.length) throw new PdfFileError("Enter pages such as 1-3, 7, 10-");
  for (const part of parts) {
    const m = /^(\d*)(-?)(\d*)$/.exec(part);
    if (!m || (!m[1] && !m[3])) throw new PdfFileError(`"${part}" isn't a page or range. Try 1-3, 7, 10-`);
    const from = m[1] ? Number(m[1]) : 1;
    const to = m[3] ? Number(m[3]) : m[2] ? total : from;
    const bad = [from, to].find(n => n < 1 || n > total);
    if (bad !== undefined) throw new PdfFileError(`There is no page ${bad}. Pages run from 1 to ${total}.`);
    if (from > to) throw new PdfFileError(`"${part}" runs backwards. Try ${to}-${from}`);
    for (let i = from; i <= to; i++) picked.add(i - 1);
  }
  return [...picked].sort((a, b) => a - b);
}

/* ── Loading ── */

/** Pages whose content is missing from the file become empty pages; their numbers are added to `missing`. */
export async function loadSource(bytes: Uint8Array, name: string, missing: number[] = []): Promise<PDFDocument> {
  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(bytes, { updateMetadata: false, parseSpeed: ParseSpeeds.Fast });
    doc.getPageCount();
  } catch (err: any) {
    if (/encrypted/i.test(err?.message ?? "")) throw new PdfFileError(lockedMessage(name));
    throw new PdfFileError(`"${name}" ${DAMAGED}`);
  }
  doc.getPages().forEach((page, i) => { if (dropMissingContent(page)) missing.push(i + 1); });
  return doc;
}

/** Remove references to content that isn't in the file, keeping any that is. */
function dropMissingContent({ node, doc: { context } }: PDFPage): boolean {
  const exists = (obj: PDFObject | undefined) => (obj = context.lookup(obj)) !== undefined && obj !== PDFNull;
  const contents = node.get(N("Contents"));
  if (!contents) return false;
  const list = context.lookup(contents);
  if (!(list instanceof PDFArray)) return !exists(contents) && node.delete(N("Contents"));
  const found = list.asArray().filter(exists);
  if (found.length === list.size()) return false;
  if (found.length) node.set(N("Contents"), context.obj(found)); else node.delete(N("Contents"));
  return true;
}

export const lockedMessage = (name: string) =>
  `"${name}" is locked with a password or editing restrictions. Save an unlocked copy of it first, then add that copy.`;

/** Check that a PDF can be copied, and report what the page grid needs to know. */
export async function inspectPdf(bytes: Uint8Array, name: string): Promise<{ pages: PageInfo[]; signed: boolean; missing: number[] }> {
  const missing: number[] = [];
  const doc = await loadSource(bytes, name, missing);
  const pages = doc.getPages().map(page => {
    const box = visibleBox(page);
    const sideways = quarterTurns(page.getRotation().angle) % 2 === 1;
    return sideways ? { width: box.height, height: box.width } : { width: box.width, height: box.height };
  });
  return { pages, signed: signatureFields(doc).length > 0, missing };
}

export const signatureFields = (doc: PDFDocument) => doc.context.enumerateIndirectObjects()
  .flatMap(([, obj]) => obj instanceof PDFDict && obj.get(N("FT")) === N("Sig") && obj.has(N("V")) ? [obj] : []);

export const quarterTurns = (angle: number) => ((Math.round(angle / 90) % 4) + 4) % 4;

export function visibleBox(page: PDFPage) {
  const media = page.getMediaBox();
  let crop = media;
  try { crop = page.getCropBox(); } catch { /* unusable CropBox: viewers ignore it too */ }
  const x = Math.max(media.x, crop.x), y = Math.max(media.y, crop.y);
  const width = Math.min(media.x + media.width, crop.x + crop.width) - x;
  const height = Math.min(media.y + media.height, crop.y + crop.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : media;
}

/* ── Copying ── */

/** Copies objects from one PDF into another, following references. */
class Copier {
  /** Source reference → new reference, or null when it must not be copied. */
  readonly refs = new Map<PDFRef, PDFRef | null>();
  readonly pageRefs: PDFRef[];
  private queue: [PDFObject, PDFRef][] = [];
  private namedDests?: Map<string, PDFObject>;

  constructor(readonly src: PDFDocument, private dst: PDFContext, private name: string, private strip: boolean) {
    this.pageRefs = src.getPages().map(p => p.ref);
  }

  copy(obj: PDFObject | undefined): PDFObject {
    if (!obj) return PDFNull;
    if (obj instanceof PDFRef) return this.copyRef(obj);
    if (obj instanceof PDFInvalidObject) throw new PdfFileError(`"${this.name}" ${DAMAGED}`);
    if (obj instanceof PDFDict) return PDFDict.fromMapWithContext(this.entries(obj), this.dst);
    if (obj instanceof PDFRawStream) {
      return PDFRawStream.of(PDFDict.fromMapWithContext(this.entries(obj.dict), this.dst), obj.contents);
    }
    if (obj instanceof PDFArray) {
      const out = PDFArray.withContext(this.dst);
      for (const item of obj.asArray()) out.push(this.copy(item));
      return out;
    }
    return obj; // names, numbers, strings and booleans are immutable
  }

  private copyRef(ref: PDFRef): PDFObject {
    const known = this.refs.get(ref);
    if (known !== undefined) return known ?? PDFNull;
    const target = this.src.context.lookup(ref);
    // Pages that are being kept were mapped beforehand, so any other is not wanted.
    if (!target || target === PDFNull || target instanceof PDFPageLeaf || target instanceof PDFPageTree) {
      this.refs.set(ref, null);
      return PDFNull;
    }
    const next = this.dst.nextRef();
    this.refs.set(ref, next);
    this.queue.push([target, next]);
    return next;
  }

  /** Write everything referenced so far. Iterative, so long chains can't overflow the stack. */
  flush() {
    for (let job = this.queue.pop(); job; job = this.queue.pop()) this.dst.assign(job[1], this.copy(job[0]));
  }

  entries(dict: PDFDict, skip: string[] = []): Map<PDFName, PDFObject> {
    const out = new Map<PDFName, PDFObject>();
    const isGoTo = this.lookup(dict, "S") === N("GoTo");
    const isSignature = this.lookup(dict, "FT") === N("Sig");
    for (const [key, value] of dict.entries()) {
      const k = key.decodeText();
      if (skip.includes(k) || k === "StructParent" || k === "StructParents") continue;
      if (this.strip && (k === "Metadata" || k === "PieceInfo" || k === "LastModified")) continue;
      if (isSignature && k === "V") continue; // no longer valid once the file is rewritten
      if (k === "A") { // a jump to a removed page
        const action = this.src.context.lookup(value);
        if (action instanceof PDFDict && this.lookup(action, "S") === N("GoTo") && !this.resolveDest(action.get(N("D")))) continue;
      }
      let copied: PDFObject;
      if (k === "Dest" || (k === "D" && isGoTo)) {
        const dest = this.resolveDest(value);
        if (!dest) continue;
        copied = this.copy(dest);
      } else copied = this.copy(value);
      if (k === "Kids" && copied instanceof PDFArray) {
        for (let i = copied.size() - 1; i >= 0; i--) if (copied.get(i) === PDFNull) copied.remove(i);
      }
      if (copied !== PDFNull) out.set(key, copied);
    }
    return out;
  }

  lookup(dict: PDFDict, key: string): PDFObject | undefined {
    return this.src.context.lookup(dict.get(N(key)));
  }

  /** An explicit destination on a page that is being kept, or undefined. */
  resolveDest(value: PDFObject | undefined, depth = 0): PDFArray | undefined {
    const dest = this.src.context.lookup(value);
    if (dest instanceof PDFDict) return this.resolveDest(dest.get(N("D")), depth);
    if (dest instanceof PDFArray) {
      let page: PDFObject | undefined = dest.size() ? dest.get(0) : undefined;
      if (page instanceof PDFNumber) page = this.pageRefs[page.asNumber()];
      if (!(page instanceof PDFRef) || !this.refs.get(page)) return undefined;
      const out = PDFArray.withContext(this.src.context);
      dest.asArray().forEach((item, i) => out.push(i ? item : page!));
      return out;
    }
    const isName = dest instanceof PDFName || dest instanceof PDFString || dest instanceof PDFHexString;
    return isName && depth < 5 ? this.resolveDest(this.destNames().get(dest.decodeText()), depth + 1) : undefined;
  }

  private destNames() {
    if (this.namedDests) return this.namedDests;
    const names = this.namedDests = new Map<string, PDFObject>();
    const { catalog } = this.src;
    const old = this.lookup(catalog, "Dests");
    if (old instanceof PDFDict) for (const [key, value] of old.entries()) names.set(key.decodeText(), value);
    const tree = this.lookup(catalog, "Names");
    const stack = [tree instanceof PDFDict ? this.lookup(tree, "Dests") : undefined];
    const seen = new Set<PDFObject>();
    for (let node = stack.pop(); node; node = stack.pop()) {
      if (!(node instanceof PDFDict) || seen.has(node)) continue;
      seen.add(node);
      const pairs = this.lookup(node, "Names"), kids = this.lookup(node, "Kids");
      if (pairs instanceof PDFArray) for (let i = 0; i + 1 < pairs.size(); i += 2) {
        const key = this.src.context.lookup(pairs.get(i));
        if (key instanceof PDFString || key instanceof PDFHexString) names.set(key.decodeText(), pairs.get(i + 1));
      }
      if (kids instanceof PDFArray) for (const kid of kids.asArray()) stack.push(this.src.context.lookup(kid)!);
    }
    return names;
  }
}

/* ── Forms ── */

/** Leave out form fields that only exist on removed pages. Returns the top-level fields to keep. */
function keptFields(copier: Copier, form: PDFDict): PDFRef[] {
  const { context } = copier.src;
  const seen = new Set<PDFRef>();
  const keep = (ref: PDFObject): boolean => {
    if (!(ref instanceof PDFRef) || copier.refs.get(ref) === null || seen.has(ref)) return false;
    seen.add(ref);
    const field = context.lookup(ref);
    if (!(field instanceof PDFDict)) return false;
    const kids = copier.lookup(field, "Kids");
    if (!(kids instanceof PDFArray) || !kids.size()) return true;
    const kept = kids.asArray().map(keep).some(Boolean); // visit every child, no short-circuit
    if (!kept) copier.refs.set(ref, null);
    return kept;
  };
  const fields = copier.lookup(form, "Fields");
  return fields instanceof PDFArray ? fields.asArray().filter((f): f is PDFRef => keep(f)) : [];
}

function addForm(copier: Copier, dst: PDFDocument, form: PDFDict, fields: PDFRef[], usedNames: Set<string>) {
  if (!fields.length) return;
  const { context, catalog } = dst;
  let target = catalog.lookupMaybe(N("AcroForm"), PDFDict);
  if (!target) {
    target = context.obj({ Fields: [] });
    catalog.set(N("AcroForm"), context.register(target));
  }
  for (const key of ["DA", "Q", "NeedAppearances"]) {
    const value = copier.lookup(form, key);
    if (value && !target.has(N(key))) target.set(N(key), copier.copy(value));
  }
  const resources = copier.lookup(form, "DR");
  if (resources instanceof PDFDict) {
    const merged = target.lookupMaybe(N("DR"), PDFDict) ?? context.obj({});
    target.set(N("DR"), merged);
    for (const [group, value] of resources.entries()) {
      const from = copier.src.context.lookup(value);
      if (!(from instanceof PDFDict)) continue;
      const into = merged.lookupMaybe(group, PDFDict) ?? context.obj({});
      merged.set(group, into);
      for (const [key, item] of from.entries()) if (!into.has(key)) into.set(key, copier.copy(item));
    }
  }
  const list = target.lookup(N("Fields"), PDFArray);
  const names = new Set<string>();
  for (const ref of fields) {
    const copied = copier.copy(ref);
    copier.flush();
    const field = context.lookup(copied);
    if (!(field instanceof PDFDict)) continue;
    list.push(copied);
    // Fields that share a name share a value, so two files' "Name" boxes must not be merged.
    const title = field.lookup(N("T"));
    if (!(title instanceof PDFString || title instanceof PDFHexString)) continue;
    const name = title.decodeText();
    let unique = name;
    for (let i = 2; usedNames.has(unique); i++) unique = `${name} (${i})`;
    if (unique !== name) field.set(N("T"), PDFHexString.fromText(unique));
    names.add(unique);
  }
  names.forEach(n => usedNames.add(n));
}

/**
 * Before a page is copied once more: its notes, links and form fields belong to one page only,
 * so they are copied anew. Returns the form fields to add, and how to go back afterwards.
 */
function separate(copier: Copier, page: PDFDict) {
  const { context } = copier.src, before = new Map<PDFRef, PDFRef | null | undefined>();
  const put = (ref: PDFRef, value: null | undefined) => {
    if (!before.has(ref)) before.set(ref, copier.refs.get(ref));
    if (value === null) copier.refs.set(ref, null); else copier.refs.delete(ref);
  };
  const list = copier.lookup(page, "Annots"), here = new Set<PDFRef>(), roots = new Set<PDFRef>();
  for (const ref of list instanceof PDFArray ? list.asArray() : []) {
    if (!(ref instanceof PDFRef) || copier.refs.get(ref) === null) continue;
    here.add(ref);
    put(ref, undefined);
    const annot = context.lookup(ref);
    if (!(annot instanceof PDFDict)) continue;
    const popup = annot.get(N("Popup"));
    if (popup instanceof PDFRef && copier.refs.get(popup) !== null) put(popup, undefined);
    if (copier.lookup(annot, "Subtype") !== N("Widget")) continue;
    let root = ref;
    for (let up = annot.get(N("Parent")), depth = 0; up instanceof PDFRef && depth < 50; depth++) {
      root = up;
      const parent = context.lookup(up);
      up = parent instanceof PDFDict ? parent.get(N("Parent")) : undefined;
    }
    roots.add(root);
  }
  /** Keep only what leads to this page */
  const visit = (ref: PDFRef, depth = 0): boolean => {
    const field = context.lookup(ref), kids = field instanceof PDFDict ? copier.lookup(field, "Kids") : undefined;
    let used = here.has(ref);
    if (kids instanceof PDFArray && depth < 50) for (const kid of kids.asArray()) if (kid instanceof PDFRef && visit(kid, depth + 1)) used = true;
    put(ref, used ? undefined : null);
    return used;
  };
  for (const root of roots) visit(root);
  return {
    fields: [...roots],
    putBack: () => before.forEach((value, ref) => { if (value === undefined) copier.refs.delete(ref); else copier.refs.set(ref, value); }),
  };
}

/* ── Bookmarks ── */

interface Bookmark { entries: Map<PDFName, PDFObject>; open: boolean; children: Bookmark[]; }

function readBookmarks(copier: Copier): Bookmark[] {
  const seen = new Set<PDFObject>();
  const readLevel = (parent: PDFDict, depth: number): Bookmark[] => {
    const out: Bookmark[] = [];
    for (let item = copier.lookup(parent, "First"); item instanceof PDFDict; item = copier.lookup(item, "Next")) {
      if (seen.has(item) || depth > 50) break;
      seen.add(item);
      const children = readLevel(item, depth + 1);
      const action = copier.lookup(item, "A");
      const goTo = action instanceof PDFDict && copier.lookup(action, "S") === N("GoTo") ? action.get(N("D")) : undefined;
      const dest = item.get(N("Dest")) ?? goTo;
      const gone = dest ? !copier.resolveDest(dest) : !(action instanceof PDFDict) && item.has(N("First"));
      if (gone && !children.length) continue;
      const skip = ["Parent", "Prev", "Next", "First", "Last", "Count", "SE", ...(gone ? ["A", "Dest"] : [])];
      const count = copier.lookup(item, "Count");
      out.push({ entries: copier.entries(item, skip), open: count instanceof PDFNumber && count.asNumber() > 0, children });
    }
    return out;
  };
  const root = copier.lookup(copier.src.catalog, "Outlines");
  return root instanceof PDFDict ? readLevel(root, 0) : [];
}

function writeBookmarks(dst: PDFDocument, items: Bookmark[]) {
  const { context } = dst;
  const writeLevel = (level: Bookmark[], parent: PDFDict, parentRef: PDFRef): number => {
    const refs = level.map(() => context.nextRef());
    let visible = level.length;
    level.forEach((item, i) => {
      const dict = PDFDict.fromMapWithContext(item.entries, context);
      dict.set(N("Parent"), parentRef);
      if (i) dict.set(N("Prev"), refs[i - 1]);
      if (i + 1 < refs.length) dict.set(N("Next"), refs[i + 1]);
      if (item.children.length) {
        const below = writeLevel(item.children, dict, refs[i]);
        dict.set(N("Count"), PDFNumber.of(item.open ? below : -below));
        if (item.open) visible += below;
      }
      context.assign(refs[i], dict);
    });
    parent.set(N("First"), refs[0]);
    parent.set(N("Last"), refs[refs.length - 1]);
    return visible;
  };
  const root = context.obj({ Type: "Outlines" });
  const rootRef = context.register(root);
  root.set(N("Count"), PDFNumber.of(writeLevel(items, root, rootRef)));
  dst.catalog.set(N("Outlines"), rootRef);
}

/* ── Layers ── */

/** Carry over layer visibility; without it, layers that were hidden would show. */
function addLayers(copier: Copier, dst: PDFDocument) {
  const layers = copier.lookup(copier.src.catalog, "OCProperties");
  if (!(layers instanceof PDFDict)) return;
  const copied = PDFDict.fromMapWithContext(copier.entries(layers, ["Configs"]), dst.context);
  copier.flush();
  const list = (d: PDFDict | undefined, key: string) => {
    const value = d?.lookup(N(key));
    return value instanceof PDFArray ? value : undefined;
  };
  const config = copied.lookup(N("D"));
  if (!(config instanceof PDFDict)) return;
  if (config.lookup(N("BaseState")) === N("OFF")) {
    const on = new Set(list(config, "ON")?.asArray());
    config.set(N("OFF"), dst.context.obj((list(copied, "OCGs")?.asArray() ?? []).filter(ref => !on.has(ref))));
    config.delete(N("BaseState"));
  }
  const existing = dst.catalog.lookupMaybe(N("OCProperties"), PDFDict);
  if (!existing) { dst.catalog.set(N("OCProperties"), copied); return; }
  const target = existing.lookup(N("D"), PDFDict);
  for (const [from, to, keys] of [[copied, existing, ["OCGs"]], [config, target, ["OFF", "Order", "AS", "RBGroups", "Locked"]]] as const) {
    for (const key of keys) {
      const extra = list(from, key);
      if (extra) to.set(N(key), dst.context.obj([...(list(to, key)?.asArray() ?? []), ...extra.asArray()]));
    }
  }
}

/* ── Watermark ── */

/** Font size for a watermark on a page of the given displayed size. */
export function watermarkFontSize(width: number, height: number, widthPerPoint: number, mark: Pick<Watermark, "size" | "diagonal">) {
  const line = mark.diagonal ? Math.min(width, height) * Math.SQRT2 : width;
  const share = mark.size / 100;
  // The second limit keeps very short text from filling the page.
  return Math.min(share * line / Math.max(widthPerPoint, 0.01), share * Math.min(width, height) * 0.4);
}

export const cleanWatermarkText = (text: string) => text.replace(/[\s\p{Cc}]+/gu, " ").trim();

const CANVAS_FONT = (px: number) => `bold ${px}px Helvetica, Arial, "Noto Sans", sans-serif`;

export function measureWatermark(text: string): number {
  const ctx = document.createElement("canvas").getContext("2d")!;
  ctx.font = CANVAS_FONT(100);
  return ctx.measureText(text).width / 100;
}

/** Draw text with the browser's fonts, for scripts the built-in PDF fonts lack. */
async function renderText(text: string, color: string) {
  const px = Math.max(8, Math.min(200, 4000 / measureWatermark(text)));
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d")!;
  ctx.font = CANVAS_FONT(px);
  const m = ctx.measureText(text);
  const left = Math.ceil(m.actualBoundingBoxLeft) + 2, top = Math.ceil(m.actualBoundingBoxAscent) + 2;
  canvas.width = left + Math.ceil(m.actualBoundingBoxRight) + 2;
  canvas.height = top + Math.ceil(m.actualBoundingBoxDescent) + 2;
  ctx.font = CANVAS_FONT(px); // resizing resets the context
  ctx.fillStyle = color;
  ctx.fillText(text, left, top);
  const blob = await new Promise<Blob | null>(done => canvas.toBlob(done, "image/png"));
  const size = { width: canvas.width / px, height: canvas.height / px };
  canvas.width = canvas.height = 0;
  if (!blob) throw new PdfFileError("The watermark text couldn't be drawn.");
  return { png: new Uint8Array(await blob.arrayBuffer()), ...size };
}

async function makeWatermark(doc: PDFDocument, mark: Watermark) {
  const text = cleanWatermarkText(mark.text);
  const font: PDFFont = await doc.embedFont(StandardFonts.HelveticaBold);
  let image: PDFImage | undefined;
  let width: number, height = 0.72; // cap height of Helvetica Bold
  try {
    width = font.widthOfTextAtSize(text, 1);
  } catch {
    const drawn = await renderText(text, mark.color);
    image = await doc.embedPng(drawn.png);
    ({ width, height } = drawn);
  }
  const channel = (i: number) => parseInt(mark.color.slice(i, i + 2), 16) / 255;
  const color = rgb(channel(1), channel(3), channel(5));

  return (page: PDFPage) => {
    const box = visibleBox(page);
    const turns = quarterTurns(page.getRotation().angle);
    const [w, h] = turns % 2 ? [box.height, box.width] : [box.width, box.height];
    const size = watermarkFontSize(w, h, width, mark);
    // /Rotate turns the page clockwise on screen; turn the text back by as much.
    const angle = (mark.diagonal ? 45 : 0) + turns * 90;
    const rad = angle * Math.PI / 180;
    const dx = width * size / 2, dy = height * size / 2;
    const at = {
      x: box.x + box.width / 2 - dx * Math.cos(rad) + dy * Math.sin(rad),
      y: box.y + box.height / 2 - dx * Math.sin(rad) - dy * Math.cos(rad),
      rotate: degrees(angle),
      opacity: mark.opacity,
    };
    if (image) page.drawImage(image, { ...at, width: width * size, height: height * size });
    else page.drawText(text, { ...at, size, font, color });
  };
}

/* ── Assembly ── */

/** One input file: its bytes, or a document that was already loaded and changed. */
export interface BuildSource {
  name: string;
  bytes?: Uint8Array;
  doc?: PDFDocument;
  /** Objects that must not reach the output. */
  hidden?: Iterable<PDFRef>;
  /** Made by the app (a blank page or a picture), so it gets no bookmark of its own. */
  made?: boolean;
}

export interface BuildOptions {
  /** `marked` holds positions in `pages`. */
  watermark?: Watermark & { marked: Set<number> };
  /** Leave out title, author, dates and embedded XMP metadata. */
  stripMetadata?: boolean;
  /** Called with the assembled document, before the watermark goes on top. */
  finish?: (doc: PDFDocument) => Promise<void>;
  onProgress?: (message: string) => void;
}

export async function addWatermark(doc: PDFDocument, { watermark: mark, onProgress }: BuildOptions) {
  if (!mark?.marked.size || !cleanWatermarkText(mark.text)) return;
  onProgress?.("Adding watermark…");
  const stamp = await makeWatermark(doc, mark);
  doc.getPages().forEach((page, i) => { if (mark.marked.has(i)) stamp(page); });
}

export async function buildPdf(
  sources: BuildSource[], pages: PageSpec[], options: BuildOptions = {},
): Promise<Uint8Array> {
  const out = await PDFDocument.create({ updateMetadata: false });
  const { context } = out;
  const used = [...new Set(pages.map(p => p.source))];
  const files = used.filter(source => !sources[source].made).length;
  const refs = pages.map(() => context.nextRef());
  const leaves: PDFPageLeaf[] = [];
  const bookmarks: Bookmark[] = [];
  const fieldNames = new Set<string>();

  for (const source of used) {
    const { name, bytes, doc, hidden = [], made } = sources[source];
    options.onProgress?.(`Copying ${name}…`);
    const src = doc ?? await loadSource(bytes!, name);
    const copier = new Copier(src, context, name, !!options.stripMetadata);
    const srcPages = src.getPages();
    /** Second and later copies of a page. Links and bookmarks lead to the first one. */
    const copies: number[] = [];
    pages.forEach((p, i) => {
      if (p.source !== source) return;
      const { ref } = srcPages[p.index];
      if (copier.refs.has(ref)) copies.push(i); else copier.refs.set(ref, refs[i]);
    });
    for (const page of srcPages) {
      if (copier.refs.has(page.ref)) continue;
      copier.refs.set(page.ref, null);
      const annots = copier.lookup(page.node, "Annots");
      if (annots instanceof PDFArray) for (const a of annots.asArray()) if (a instanceof PDFRef) copier.refs.set(a, null);
    }
    for (const ref of hidden) copier.refs.set(ref, null);
    const form = copier.lookup(src.catalog, "AcroForm");
    const fields = form instanceof PDFDict ? keptFields(copier, form) : [];

    const copyPage = (i: number) => {
      const p = pages[i], { node } = srcPages[p.index];
      const entries = copier.entries(node, ["Parent", "B", "Contents"]);
      for (const key of ["Resources", "MediaBox", "CropBox"]) {
        const value = node.getInheritableAttribute(N(key));
        if (value && !entries.has(N(key))) entries.set(N(key), copier.copy(value));
      }
      // A shared Contents array has to become the page's own before anything is drawn on it.
      const contents = copier.lookup(node, "Contents");
      const copied = copier.copy(contents instanceof PDFArray ? contents : node.get(N("Contents")));
      if (copied !== PDFNull) entries.set(N("Contents"), copied);
      entries.set(N("Rotate"), PDFNumber.of(quarterTurns(srcPages[p.index].getRotation().angle + p.rotate) * 90));
      leaves[i] = PDFPageLeaf.fromMapWithContext(entries, context);
      context.assign(refs[i], leaves[i]);
    };
    pages.forEach((p, i) => { if (p.source === source && !copies.includes(i)) copyPage(i); });
    copier.flush();

    if (form instanceof PDFDict) addForm(copier, out, form, fields, fieldNames);
    for (const i of copies) {
      const { fields: own, putBack } = separate(copier, srcPages[pages[i].index].node);
      copier.refs.set(srcPages[pages[i].index].ref, refs[i]);
      copyPage(i);
      copier.flush();
      if (form instanceof PDFDict) addForm(copier, out, form, own, fieldNames);
      putBack();
      copier.refs.set(srcPages[pages[i].index].ref, refs[pages.findIndex(p => p.source === source && p.index === pages[i].index)]);
    }
    addLayers(copier, out);
    if (made) continue;
    const items = readBookmarks(copier);
    if (files === 1) {
      bookmarks.push(...items);
      const lang = copier.lookup(src.catalog, "Lang");
      if (lang) out.catalog.set(N("Lang"), copier.copy(lang));
      const info = src.context.lookup(src.context.trailerInfo.Info);
      if (info instanceof PDFDict && !options.stripMetadata) context.trailerInfo.Info = context.register(copier.copy(info));
    } else {
      const first = refs[pages.findIndex(p => p.source === source)];
      bookmarks.push({
        entries: new Map<PDFName, PDFObject>([
          [N("Title"), PDFHexString.fromText(name.replace(/\.pdf$/i, ""))],
          [N("Dest"), context.obj([first, N("Fit")])],
        ]),
        open: false, children: items,
      });
    }
    copier.flush();
  }

  leaves.forEach((leaf, i) => out.addPage(PDFPage.of(leaf, refs[i], out)));
  if (bookmarks.length) writeBookmarks(out, bookmarks);

  await options.finish?.(out);
  await addWatermark(out, options);
  options.onProgress?.("Writing PDF…");
  return await out.save({ updateFieldAppearances: false, addDefaultPage: false, objectsPerTick: 500 });
}
