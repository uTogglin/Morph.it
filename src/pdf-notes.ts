/** Comments, saved as real PDF notes that other programs show, open and answer. */
import { PDFArray, PDFHexString, PDFName, type PDFObject, type PDFPage } from "pdf-lib";
import { quarterTurns } from "./pdf-pages.ts";

/** A comment. Its place is the tip of the mark, in the page's own coordinates, so it turns with the page. */
export interface Note { id: number; x: number; y: number; text: string; }

/** Width and height of the mark on the page, in points. */
const SIZE = 18;
const COLOR = [1, 0.8, 0.2];

/** A speech bubble with its tip in the lower left corner */
const LOOK = `0.09 0.09 0.1 RG 1 0.8 0.2 rg 1 w 1 j
1 1 m 1 9 l 1 13.42 4.58 17 9 17 c 13.42 17 17 13.42 17 9 c 17 4.58 13.42 1 9 1 c h B
1 J 5.5 11 m 12.5 11 l S 5.5 7.5 m 10.5 7.5 l S`;

const N = (name: string) => PDFName.of(name);

export function addNotes(page: PDFPage, notes: Note[]) {
  const { node, doc: { context } } = page;
  const old = context.lookup(node.get(N("Annots")));
  const list: PDFObject[] = old instanceof PDFArray ? [...old.asArray()] : [];
  // The mark stays upright on a turned page: right and up on screen, in the page's coordinates
  const angle = quarterTurns(page.getRotation().angle) * Math.PI / 2, cos = Math.round(Math.cos(angle)), sin = Math.round(Math.sin(angle));
  const box = (x: number, y: number, right: number, up: number, w: number, h: number) => {
    const at = (r: number, u: number) => [x + r * cos - u * sin, y + r * sin + u * cos];
    const [a, b] = at(right, up), [c, d] = at(right + w, up + h);
    return [Math.min(a, c), Math.min(b, d), Math.max(a, c), Math.max(b, d)];
  };
  const look = context.register(context.flateStream(LOOK, {
    Type: "XObject", Subtype: "Form", BBox: [0, 0, SIZE, SIZE], Matrix: [cos, sin, -sin, cos, 0, 0], Resources: {},
  }));
  for (const { x, y, text } of notes) {
    if (!text.trim()) continue;
    const ref = context.nextRef(), popup = context.nextRef();
    context.assign(ref, context.obj({
      Type: "Annot", Subtype: "Text", Rect: box(x, y, 0, 0, SIZE, SIZE), Contents: PDFHexString.fromText(text.trim()),
      Name: "Comment", C: COLOR, F: 4, Open: false, P: page.ref, Popup: popup, AP: { N: look },
    }));
    context.assign(popup, context.obj({
      Type: "Annot", Subtype: "Popup", Rect: box(x, y, SIZE + 6, -80, 180, 100), Parent: ref, P: page.ref, Open: false, F: 4,
    }));
    list.push(ref, popup);
  }
  node.set(N("Annots"), context.obj(list));
}
