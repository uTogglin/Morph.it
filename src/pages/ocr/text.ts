/** The text that was read, as something that can be edited and still knows which line is where. */
import type { OcrQuad } from "../../ocr/index.ts";

/** Numbers of page and line, "0-3" */
export type LineId = string;
export interface Line { id: LineId | null; text: string }

export interface PageText {
  text: string;
  /** For each line of the text as it was read, its places as parts of the picture's width and height */
  places: OcrQuad[][];
  /** Where a change was made, `text` comes from the page */
  editor?: HTMLElement;
}

/** The height of a line of text, whichever way it runs */
const heightOf = (place: OcrQuad[], ratio: number) =>
  Math.max(...place.map(([a, , , d]) => Math.hypot((a[0] - d[0]) * ratio, a[1] - d[1])));

/** An editable block with a paragraph for each group of lines. `ratio` is width / height of the picture. */
export function editorFor(page: PageText, number: number, ratio: number, label: string): HTMLElement {
  const editor = document.createElement("div");
  editor.className = "oz-edit";
  editor.setAttribute("contenteditable", "plaintext-only");
  if (editor.contentEditable !== "plaintext-only") editor.contentEditable = "true";
  editor.spellcheck = false;
  editor.setAttribute("role", "textbox");
  editor.setAttribute("aria-multiline", "true");
  editor.setAttribute("aria-label", label);

  const heights = page.places.map(place => place.length ? heightOf(place, ratio) : 0);
  const usual = heights.filter(Boolean).sort((a, b) => a - b)[heights.filter(Boolean).length >> 1] ?? 0;
  let group: HTMLElement | null = null;
  page.text.split("\n").forEach((text, i) => {
    if (!text.trim()) { group = null; return; }
    if (!group) editor.append(group = document.createElement("p"));
    const line = document.createElement("div");
    line.dir = "auto";
    line.dataset.l = `${number}-${i}`;
    line.textContent = text;
    if (heights[i] > 1.35 * usual) line.className = "big";
    group.append(line);
  });
  if (!editor.firstChild) editor.append(document.createElement("p"));
  return editor;
}

/** The lines in the editor as they are now, in groups with a gap between them. Browsers put new lines there in several ways. */
export function groupsIn(editor: HTMLElement): Line[][] {
  const groups: Line[][] = [[]];
  let line: Line | null = null;
  const endLine = () => { if (line?.text.trim()) groups.at(-1)!.push(line); line = null; };
  const endGroup = () => { endLine(); if (groups.at(-1)!.length) groups.push([]); };
  const breakLine = () => { if (line?.text.trim()) endLine(); else endGroup(); };
  const walk = (parent: Node, id: LineId | null) => {
    for (const node of parent.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) {
        node.nodeValue!.split("\n").forEach((part, i) => {
          if (i) breakLine();
          if (part) { line ??= { id, text: "" }; line.text += part; }
        });
      } else if (node instanceof HTMLBRElement) {
        breakLine();
      } else if (node instanceof HTMLElement) {
        const paragraph = node instanceof HTMLParagraphElement;
        if (paragraph) endGroup(); else endLine();
        walk(node, node.dataset.l ?? id);
        if (paragraph) endGroup(); else endLine();
      }
    }
  };
  walk(editor, null);
  endGroup();
  return groups.filter(group => group.length);
}

export const textOf = (groups: Line[][]) => groups.map(group => group.map(line => line.text).join("\n")).join("\n\n");

/** Words, or signs in a language without spaces between the words */
export function countText(text: string, lang: string): string {
  const signs = /^(jpn|chi)/.test(lang);
  const n = (text.match(signs ? /[\p{L}\p{N}]/gu : /[^\s]*[\p{L}\p{N}][^\s]*/gu) ?? []).length;
  return n ? `${n.toLocaleString("en-GB")} ${signs ? "character" : "word"}${n === 1 ? "" : "s"} found` : "";
}
