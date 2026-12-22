/** Small helpers for the streams and objects inside a PDF. */
import {
  decodePDFRawStream, PDFArray, PDFDict, PDFName, PDFRawStream, PDFRef, PDFStream,
  type PDFDocument, type PDFObject, type PDFPage,
} from "pdf-lib";

const N = (name: string) => PDFName.of(name);

export const latin1 = (bytes: Uint8Array) => {
  let out = "";
  for (let i = 0; i < bytes.length; i += 8192) out += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return out;
};
export const toBytes = (text: string) => Uint8Array.from(text, c => c.charCodeAt(0));

export function streamText(stream: PDFStream): string {
  return latin1(stream instanceof PDFRawStream ? decodePDFRawStream(stream).decode() : stream.getContents());
}

export function contentRefs(page: PDFPage): PDFObject[] {
  const value = page.node.get(N("Contents"));
  const target = page.doc.context.lookup(value);
  return target instanceof PDFArray ? target.asArray() : target ? [value!] : [];
}

/** A page's drawing instructions as one text, or null when they can't be decoded. */
export function pageText(page: PDFPage): string | null {
  try {
    return contentRefs(page).map(ref => {
      const stream = page.doc.context.lookup(ref);
      return stream instanceof PDFStream ? streamText(stream) : "";
    }).join("\n");
  } catch {
    return null;
  }
}

/** Delete every object that nothing in the document refers to any more. */
export function dropUnused(doc: PDFDocument) {
  const { context } = doc;
  const { Root, Info, ID } = context.trailerInfo;
  const seen = new Set<PDFRef>();
  const queue: (PDFObject | undefined)[] = [Root, Info, ID];
  while (queue.length) {
    const obj = queue.pop();
    if (obj instanceof PDFRef) {
      if (!seen.has(obj)) { seen.add(obj); queue.push(context.lookup(obj)); }
    } else if (obj instanceof PDFArray) for (const item of obj.asArray()) queue.push(item);
    else if (obj instanceof PDFDict) for (const item of obj.values()) queue.push(item);
    else if (obj instanceof PDFStream) queue.push(obj.dict);
  }
  for (const [ref] of context.enumerateIndirectObjects()) if (!seen.has(ref)) context.delete(ref);
}
