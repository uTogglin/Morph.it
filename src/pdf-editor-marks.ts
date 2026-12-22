/**
 * What the user adds to a page in the PDF editor ("marks"), outside the canvas.
 *
 * Marks are kept as Fabric JSON in scene coordinates: the page as displayed, at
 * SCENE pixels per point. The JSON records the page rotation it was made at, so
 * marks turn with the page when it is rotated later.
 */

export const SCENE = 1.5;
export type Matrix = [number, number, number, number, number, number];

/** Text of the original page that was opened for editing. Kept on the rectangle that covers it. */
export interface TextEdit {
  str: string;
  /** Start and direction of the baseline, and the length along it, in PDF units. */
  x: number; y: number;
  direction: [number, number];
  width: number;
  /** Recognised by OCR, so there is no real text underneath. */
  ocr: boolean;
  look: { family: string; size: number; color: string; bold: boolean; italic: boolean; at: [number, number] };
}

const EXTRAS = ["_pdeRedact", "_pdeTextEditId", "_pdeCoverRect", "_pdeEdit"];

/** Maps PDF coordinates to the scene, for a page turned by `rotate` degrees on top of its own rotation. */
export function sceneMatrix(page: any, rotate: number): Matrix {
  return page.getViewport({ scale: SCENE, rotation: (page.rotate + rotate) % 360 }).transform;
}

export const multiply = (a: Matrix, b: Matrix): Matrix => [
  a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1],
  a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3],
  a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5],
];

export function invert([a, b, c, d, e, f]: Matrix): Matrix {
  const det = a * d - b * c;
  return [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det];
}

export const apply = (m: Matrix, x: number, y: number): [number, number] =>
  [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

/**
 * Fabric JSON for the objects, or "" when there are none. `states` is their toObject()
 * output, and `font` the document-wide font that was applied to the page's own text.
 */
export function marksToJson(objects: any[], states: any[], rotate: number, font?: string): string {
  if (!objects.length && !font) return "";
  states.forEach((state, i) => {
    for (const key of EXTRAS) if (objects[i][key]) state[key] = objects[i][key];
  });
  return JSON.stringify({ rotate, font, objects: states });
}

export const hasRedaction = (json: string | undefined) => !!json?.includes('"_pdeRedact":true');

/** Bring saved marks back to life, turned to match the page's current rotation. */
export async function loadMarks(fabric: any, json: string | undefined, page: any, rotate: number): Promise<any[]> {
  if (!json) return [];
  const saved = JSON.parse(json);
  const objects: any[] = await fabric.util.enlivenObjects(saved.objects);
  const turn = saved.rotate === rotate ? null : multiply(sceneMatrix(page, rotate), invert(sceneMatrix(page, saved.rotate)));
  objects.forEach((obj, i) => {
    for (const key of EXTRAS) if (saved.objects[i][key]) obj[key] = saved.objects[i][key];
    if (obj._pdeRedact) obj.opacity = 1; // always hides what is under it
    if (obj._pdeCoverRect) obj.set({ selectable: false, evented: false });
    if (turn) { fabric.util.addTransformToObject(obj, turn); obj.setCoords(); }
  });
  return objects;
}

/** Draw marks onto a canvas whose current transform maps the scene to its pixels. */
export function paintMarks(ctx: CanvasRenderingContext2D, objects: any[]) {
  for (const obj of objects) {
    const { opacity } = obj;
    // Uncached, so it is drawn at the resolution of this canvas.
    obj.objectCaching = false;
    if (opacity >= 1 || !obj.fill || !obj.stroke) { obj.render(ctx); continue; }
    // Fill and stroke overlap: they have to fade as one.
    const layer = document.createElement("canvas");
    layer.width = ctx.canvas.width;
    layer.height = ctx.canvas.height;
    const layerCtx = layer.getContext("2d")!;
    layerCtx.setTransform(ctx.getTransform());
    obj.opacity = 1;
    obj.render(layerCtx);
    obj.opacity = opacity;
    ctx.save();
    ctx.resetTransform();
    ctx.globalAlpha = opacity;
    ctx.drawImage(layer, 0, 0);
    ctx.restore();
    layer.width = layer.height = 0;
  }
}

export interface MarkedEdit { edit: TextEdit; cover: any; text: any | undefined; changed: boolean; }

/** The text edits among a page's marks. `scene` is that page's scene matrix. */
export function textEdits(objects: any[], scene: Matrix): MarkedEdit[] {
  const back = invert(scene);
  return objects.filter(o => o._pdeEdit).map(cover => {
    const edit: TextEdit = cover._pdeEdit;
    const text = objects.find(o => o._pdeTextEditId === cover._pdeTextEditId && !o._pdeCoverRect);
    return { edit, cover, text, changed: !text || !untouched(edit, text, back) };
  });
}

function untouched({ str, look, direction }: TextEdit, text: any, back: Matrix) {
  const m = multiply(back, text.calcTransformMatrix());
  const { x, y } = text.getPointByOrigin("left", "top");
  const at = apply(back, x, y);
  const across = Math.hypot(m[0], m[1]), size = text.fontSize * Math.hypot(m[2], m[3]);
  return text.text === str && text.fontFamily === look.family && text.fill === look.color
    && (text.fontWeight === "bold") === look.bold && (text.fontStyle === "italic") === look.italic
    && !text.underline && !text.linethrough && text.opacity === 1
    && Math.abs(size - look.size) < 0.1 && Math.hypot(at[0] - look.at[0], at[1] - look.at[1]) < 0.5
    && Math.abs(m[0] / across - direction[0]) < 0.01 && Math.abs(m[1] / across - direction[1]) < 0.01;
}
