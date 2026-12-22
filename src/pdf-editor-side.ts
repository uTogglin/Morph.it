/** The tools of the PDF editor and the options of each, as html. What the controls do is in pdf-editor-tool.ts. */
import { FILL, INK, MARKER, dots, esc, icon, phone, slider, switchHtml } from "./pdf-editor-ui.ts";
import { isLine, SHAPES, type ShapeKind, type ShapeLook } from "./pdf-editor-shapes.ts";
import { findFont, nearestStyle, WEIGHTS } from "./pdf-fonts.ts";
import type { Stamp } from "./pdf-editor-pages.ts";

export type Tool = "select" | "text" | "draw" | "highlight" | "shape" | "comment" | "sign" | "redact" | "picture" | "watermark";
export const TOOLS: [Tool, Parameters<typeof icon>[0], string][] = [
  ["select", "select", "Select"], ["text", "text", "Text"], ["draw", "draw", "Draw"], ["highlight", "mark", "Highlight"], ["shape", "shape", "Shapes"],
  ["comment", "comment", "Comment"], ["sign", "sign", "Sign"], ["redact", "redact", "Redact"], ["picture", "image", "Picture"], ["watermark", "stamp", "Watermark"],
];

/** What the chosen thing on the page is */
export type Kind = "text" | "draw" | "highlight" | "shape" | "sign" | "redact" | "picture" | "several";

export interface TextLook {
  /** The name shown, and the family and style behind it */
  label: string; css: string; family: string; weight: number; italic: boolean;
  /** A font of the PDF, which has no other weights */
  own: boolean;
  size: number; colour: string; align: string; opacity: number; underline: boolean; strike: boolean; bullets: boolean;
  /** Line height, and percent of the size between letters */
  lines: number; letters: number;
}

export interface SideState {
  tool: Tool;
  kind: Kind | null;
  /** In percent */
  opacity: number;
  draw: { colour: string; width: number };
  highlight: { mode: "pen" | "box"; colour: string; strength: number; width: number };
  redact: { colour: string };
  shape: ShapeLook & { kind: ShapeKind };
  text: TextLook;
  /** About the font of the text */
  note: string;
  retry: boolean;
  signature: string;
  stamp: Stamp | null;
  stampProblem: string;
  comments: { title: string; list: string; box: string; open: boolean };
  undo: boolean;
  redo: boolean;
}

export const toolsHtml = (tool: Tool) => (phone.matches ? `<li class="pgs"><button type="button" data-do="pages"><span class="ic">${icon("pages")}</span>Pages</button></li>` : "") +
  TOOLS.map(([id, i, name]) => `<li><button type="button" data-tool="${id}" class="${id === tool ? "on" : ""}" aria-pressed="${id === tool}"><span class="ic">${icon(i)}</span>${name}</button></li>`).join("");

const remove = '<button type="button" class="lk" data-do="delete">Delete</button>';
const binButton = () => `<button type="button" class="st-b wide" data-do="delete">${icon("bin")}Delete</button>`;
/** A label with its colours, side by side on phones */
const colours = (label: string, name: string, value: string, list = INK) => `<div class="dl"><div class="lb"><span>${label}</span></div>${dots(name, value, list, label)}</div>`;

export function optionsHtml(s: SideState): string {
  const { tool, kind } = s;
  const head = (title: string, extra = "") => `<header><h2>${title}</h2>${extra}<button type="button" class="ib" data-do="undo" aria-label="Undo"${s.undo ? "" : " disabled"}>${icon("undo")}</button><button type="button" class="ib" data-do="redo" aria-label="Redo"${s.redo ? "" : " disabled"}>${icon("redo")}</button><button type="button" class="ib" data-do="sheet" aria-label="Hide the options">${icon("down")}</button></header>`;
  const opacity = () => slider("opacity", "Opacity", s.opacity, 0, 100, "%");

  if (tool === "comment" && !kind || s.comments.open) {
    const { title, list, box, open } = s.comments;
    if (phone.matches && open) return head(title) + `<div class="nt">${box}</div>`;
    return head("Comments") + list + `<p>${list ? "Click the page to add another." : "Click the page where the note belongs, then write it."}</p>`;
  }
  if (kind === "text" || tool === "text" && !kind) return textHtml(s, head(kind ? "Chosen text" : "New text", kind ? remove : ""));
  if (kind === "shape" || tool === "shape" && !kind) {
    const { shape } = s, line = isLine(shape.kind);
    return head(kind ? SHAPES[shape.kind] : "Shapes", kind ? remove : "") +
      (tool === "shape" ? `<div class="rw r4 shapes" role="radiogroup" aria-label="Shape">${(Object.keys(SHAPES) as ShapeKind[]).map(k => `<button type="button" class="st-b" role="radio" data-shape="${k}" aria-checked="${k === shape.kind}" tabindex="${k === shape.kind ? 0 : -1}" aria-label="${SHAPES[k]}" title="${SHAPES[k]}">${icon(k)}</button>`).join("")}</div>` : "") +
      colours(line ? "Colour" : "Line", "shape", shape.colour) + (line ? "" : colours("Fill", "fill", shape.fill, FILL)) +
      (kind ? `<div class="duo"><div>${slider("shape", "Thickness", shape.width, 1, 20, " px")}</div><div>${opacity()}</div></div>` : slider("shape", "Thickness", shape.width, 1, 20, " px")) +
      (!line && shape.fill !== "none" ? '<p class="hint">A filled shape only covers. Redact removes what is under it.</p>' : kind ? "" : '<p class="hint">Drag on the page to draw it.</p>');
  }
  if (tool === "draw" && !kind) return head("Pen") + colours("Colour", "draw", s.draw.colour) + slider("draw", "Thickness", s.draw.width, 1, 20, " px");
  if (tool === "highlight" && (!kind || kind === "highlight")) {
    const h = s.highlight, way = (value: "pen" | "box", name: string) => `<button type="button" class="st-b" role="radio" data-marker="${value}" aria-checked="${h.mode === value}" tabindex="${h.mode === value ? 0 : -1}"><b>${name}</b></button>`;
    return head("Highlighter", kind ? remove : "") + `<div class="st-pick" style="--n:2" role="radiogroup" aria-label="How to highlight">${way("pen", "Pen")}${way("box", "Box")}</div>` +
      colours("Colour", "highlight", h.colour, MARKER) + slider("strength", "Strength", h.strength, 5, 80, "%") + (h.mode === "pen" ? slider("marker", "Pen width", h.width, 5, 40, " px") : '<p class="hint">Click the page to place a box, then drag its corners.</p>');
  }
  if (tool === "sign" && (!kind || kind === "sign")) {
    if (!s.signature) return head("Your signature") + `<button type="button" class="st-b wide" data-do="signature">${icon("sign")}Make your signature</button><p class="hint">Draw it, type it or use a picture. It is kept only in this browser.</p>`;
    return head("Your signature") + `<div class="signs"><button type="button" class="slip" data-do="signature" aria-label="Your signature. Make a new one">${s.signature}</button><p>Click the page to place it, or <button type="button" class="lk" data-do="signature">make a new one</button>.</p></div>` +
      (kind ? opacity() + binButton() : '<p class="hint"><button type="button" class="lk" data-do="forget">Delete it from this browser</button></p>');
  }
  if (tool === "redact" && (!kind || kind === "redact") || kind === "redact") {
    return head(kind ? "Blacked out" : "Black out", kind ? remove : "") + "<p><b>Drag over what must go.</b></p>" + colours("Colour", "redact", s.redact.colour) +
      '<p class="hint">When you save, it is really removed, not just covered. The whole page becomes a picture, so its text can’t be selected or searched any more.</p>';
  }
  if (tool === "picture" && !kind) return head("Picture") + `<button type="button" class="st-b wide" data-do="picture">${icon("folder")}Choose a picture</button><p class="hint">Then drag it into place on the page.</p>`;
  if (tool === "watermark" && !kind) {
    const w = s.stamp ?? { text: "", pages: "", color: "#b3261e", size: 70, opacity: 0.25, diagonal: true };
    return head("Watermark", s.stamp ? '<button type="button" class="lk" data-do="unstamp">Remove</button>' : "") +
      `<div class="st-key"><input type="text" id="pde-mark-text" data-stamp="text" maxlength="120" value="${esc(w.text)}" placeholder="Words across the page" aria-label="Watermark text" autocomplete="off"></div>` +
      `<div class="rw"><div class="st-key"><input type="text" id="pde-mark-pages" data-stamp="pages" value="${esc(w.pages)}" placeholder="All pages, or 1-3, 7" aria-label="Pages with the watermark" autocomplete="off"></div></div><p class="wrong" id="pde-mark-error" role="alert"${s.stampProblem ? "" : " hidden"}>${esc(s.stampProblem)}</p>` +
      colours("Colour", "stamp", w.color) + `<div class="duo"><div>${slider("stamp-size", "Size", w.size, 15, 85, "%")}</div><div>${slider("stamp-opacity", "Opacity", Math.round(w.opacity * 100), 5, 100, "%", 5)}</div></div>` +
      `<div class="st-row"><span>Slanted</span>${switchHtml("Slanted", w.diagonal, 'data-do="slant"')}</div>`;
  }
  if (kind) {
    const titles: Record<Kind, string> = { sign: "Your signature", picture: "Your picture", highlight: "Highlight", draw: "Your drawing", several: "Several things", redact: "", text: "", shape: "" };
    return head(titles[kind]) + (kind === "highlight" ? colours("Colour", "highlight", s.highlight.colour, MARKER) : kind === "draw" ? colours("Colour", "drawn", s.draw.colour) : "") +
      (kind === "several" ? "" : opacity()) + (kind === "picture" ? `<button type="button" class="st-b wide" data-do="picture">${icon("image")}Add another picture</button>` : "") + binButton();
  }
  return head("Select") + "<p>Click something you added to move, turn, resize or delete it. Drag around several to take them together.</p>";
}

function textHtml(s: SideState, head: string): string {
  const { text: t, kind } = s, font = findFont(t.family), weights = t.own ? [] : font?.weights ?? [400, 700];
  const near = font && !t.own ? nearestStyle(font, t.weight, t.italic).weight : t.weight;
  const button = (what: string, label: string, on: boolean, inside: string) => `<button type="button" class="st-b" data-text="${what}" aria-label="${label}" title="${label}" aria-pressed="${on}">${inside}</button>`;
  return head + `<button type="button" class="st-b fnt" data-do="font" aria-label="Font: ${esc(t.label)}. Change"><span style="font-family:'${esc(t.css)}'">${esc(t.label)}</span>${icon("chev")}</button>` +
    `<div class="rw r2"><button type="button" class="st-b fnt" data-do="weight" aria-haspopup="true" aria-label="Weight: ${WEIGHTS[near] ?? near}. Change"${weights.length < 2 && !font?.italic && !t.own ? " disabled" : ""}><span>${WEIGHTS[near] ?? near}</span>${icon("chev")}</button>` +
    `<div class="st-num"><button type="button" data-text="smaller" aria-label="Smaller">${icon("minus")}</button><label><input type="text" id="pde-font-size" data-size inputmode="numeric" value="${t.size}" aria-label="Text size" autocomplete="off"></label><button type="button" data-text="bigger" aria-label="Bigger">${icon("plus")}</button></div></div>` +
    `<div class="rw r4">${button("bold", "Bold", t.weight >= 600, "<strong>B</strong>")}${button("italic", "Italic", t.italic, "<em>I</em>")}${button("underline", "Underline", t.underline, "<u>U</u>")}${button("strike", "Strike through", t.strike, "<s>S</s>")}` +
    `${button("left", "Left", t.align === "left", icon("al"))}${button("center", "Centre", t.align === "center", icon("ac"))}${button("right", "Right", t.align === "right", icon("ar"))}${button("bullets", "List with dots", t.bullets, icon("li"))}</div>` +
    `<div class="rw r2"><button type="button" class="st-b colb" data-do="colour" aria-haspopup="true"><i style="--c:${t.colour}"></i>Colour</button><button type="button" class="st-b colb" data-do="spacing" aria-haspopup="true">${icon("spacing")}Spacing</button></div>` +
    `<p class="fontnote" id="pde-font-note" role="status"${s.note ? "" : " hidden"}>${esc(s.note)}${s.retry ? ' <button type="button" class="lk" data-do="retry">Try again</button>' : ""}</p>` +
    (kind ? '<button type="button" class="lk match" data-do="match" id="pde-match-text">Match the text around it</button>' : '<p class="hint">Click text to change it, or an empty spot to write.</p>') +
    `<button type="button" class="rpl" data-do="fonts" id="pde-fonts-open">${icon("aa")}<span>Replace fonts<small>In the whole PDF</small></span>${icon("to")}</button>`;
}

export function weightMenuHtml(t: TextLook): string {
  const font = findFont(t.family), weights = font?.weights ?? [400, 700], now = font ? nearestStyle(font, t.weight, t.italic).weight : t.weight;
  return `<div role="radiogroup" aria-label="Weight">${weights.map(w => `<button type="button" class="r" role="radio" data-menu="${w}" aria-checked="${w === now}" style="font:${w} 18px '${esc(t.family)}'">${WEIGHTS[w] ?? w}${w === now ? icon("ok") : ""}</button>`).join("")}</div>` +
    (font?.italic ?? true ? `<hr><button type="button" class="r" data-menu="italic" aria-pressed="${t.italic}" style="font:italic ${now} 18px '${esc(t.family)}'">Italic${t.italic ? icon("ok") : ""}</button>` : `<hr><p>${esc(t.family)} has no italic.</p>`);
}
export const colourMenuHtml = (t: TextLook) => dots("text", t.colour) + slider("opacity", "Opacity", t.opacity, 0, 100, "%");
export const spacingMenuHtml = (t: TextLook) => slider("lines", "Between lines", t.lines, 0.5, 4, "", 0.05) + slider("letters", "Between letters", t.letters, -20, 100, "%");
