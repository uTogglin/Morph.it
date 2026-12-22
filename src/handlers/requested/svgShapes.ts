import type { SVGCommand } from "svg-pathdata";
import { decodeText, inflate, parseXML } from "./util.ts";

/** Flattens an SVG drawing into plain polygons and lines, for formats that only know those. */

export type Point = [number, number];
export interface Line { points: Point[]; closed: boolean }
export type Color = [red: number, green: number, blue: number, alpha: number];
export interface Shape { lines: Line[]; fill: Color | null; stroke: Color | null; strokeWidth: number; evenOdd: boolean; id: string }
export interface Drawing { width: number; height: number; shapes: Shape[]; skippedText: boolean }

const MAX_POINTS = 2_000_000;
const SHAPES = "path,rect,circle,ellipse,line,polyline,polygon";

function pathData(element: Element): string {
  const n = (name: string) => { const v = (element as any)[name]?.baseVal?.value; return Number.isFinite(v) ? v as number : 0; };
  const ellipse = (cx: number, cy: number, rx: number, ry: number) => rx > 0 && ry > 0 ? `M${cx - rx} ${cy}A${rx} ${ry} 0 1 1 ${cx + rx} ${cy}A${rx} ${ry} 0 1 1 ${cx - rx} ${cy}Z` : "";
  switch (element.localName) {
    case "path": return element.getAttribute("d") ?? "";
    case "line": return `M${n("x1")} ${n("y1")}L${n("x2")} ${n("y2")}`;
    case "circle": return ellipse(n("cx"), n("cy"), n("r"), n("r"));
    case "ellipse": return ellipse(n("cx"), n("cy"), n("rx"), n("ry"));
    case "rect": {
      const x = n("x"), y = n("y"), w = n("width"), h = n("height");
      if (!(w > 0 && h > 0)) return "";
      let rx = n("rx"), ry = n("ry");
      if (!element.hasAttribute("ry")) ry = rx; else if (!element.hasAttribute("rx")) rx = ry;
      rx = Math.min(rx, w / 2); ry = Math.min(ry, h / 2);
      if (!(rx > 0 && ry > 0)) return `M${x} ${y}h${w}v${h}h${-w}Z`;
      const a = (dx: number, dy: number) => `a${rx} ${ry} 0 0 1 ${dx} ${dy}`;
      return `M${x + rx} ${y}h${w - 2 * rx}${a(rx, ry)}v${h - 2 * ry}${a(-rx, ry)}h${2 * rx - w}${a(-rx, -ry)}v${2 * ry - h}${a(rx, -ry)}Z`;
    }
    default: {
      const numbers = (element.getAttribute("points") ?? "").match(/[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/gi) ?? [];
      const points = numbers.slice(0, numbers.length & ~1);
      return points.length < 4 ? "" : `M${points.join(" ")}${element.localName === "polygon" ? "Z" : ""}`;
    }
  }
}

function color(value: string, opacity: number): Color | null {
  const m = value.match(/^rgba?\(\s*([\d.]+)[, ]+([\d.]+)[, ]+([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/);
  // Gradients and patterns become mid grey: there is no single right colour for them
  if (!m) return value.startsWith("url(") ? [128, 128, 128, opacity] : null;
  const alpha = +(m[4] ?? 1) * opacity;
  return alpha > 0 ? [Math.round(+m[1]), Math.round(+m[2]), Math.round(+m[3]), alpha] : null;
}

/** @param tolerance Largest distance, in output pixels, between a curve and its line segments. */
export async function readSVG(bytes: Uint8Array, tolerance = 0.1): Promise<Drawing> {
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) bytes = await inflate(bytes, 256 * 1024 * 1024);
  const { SVGPathData } = await import("svg-pathdata");
  const doc = parseXML(decodeText(bytes), "SVG");
  if (doc.documentElement.localName !== "svg") throw new Error("This is not an SVG file.");
  const source = document.importNode(doc.documentElement, true) as unknown as SVGSVGElement;
  // Nothing that runs code or loads files
  source.querySelectorAll("script,foreignObject,image,animate,animateTransform,animateMotion,set,a[href^='javascript' i]").forEach(e => e.remove());
  for (const e of [source, ...source.querySelectorAll("*")]) for (const { name } of [...e.attributes]) if (/^on/i.test(name)) e.removeAttribute(name);
  source.querySelectorAll("style").forEach(s => { s.textContent = (s.textContent ?? "").replace(/@import[^;]*;?/gi, "").replace(/url\(\s*["']?(?!#)[^)]*\)/gi, "none"); });

  const box = source.viewBox?.baseVal;
  const size = (name: "width" | "height") => source.hasAttribute(name) && !source.getAttribute(name)!.includes("%") ? source[name].baseVal.value : 0;
  let width = size("width"), height = size("height");
  if (!width || !height) {
    const w = box?.width || 300, h = box?.height || 150;
    if (width) height = width * h / w; else if (height) width = height * w / h; else { width = w; height = h; }
  }
  if (!(width > 0 && height > 0 && width < 1e6 && height < 1e6)) throw new Error("The SVG has an unusable size.");
  source.setAttribute("width", String(width));
  source.setAttribute("height", String(height));
  source.removeAttribute("style");

  const host = document.createElement("div");
  host.style.cssText = `position:fixed;left:-99999px;top:0;width:${width}px;height:${height}px;visibility:hidden;pointer-events:none`;
  const root = host.attachShadow({ mode: "closed" });
  root.append(source);
  document.body.append(host);
  try {
    // Put a real copy where <use> refers to a shape
    for (let round = 0; round < 5; round++) {
      const uses = [...source.querySelectorAll("use")];
      if (!uses.length || uses.length > 20_000) break;
      for (const use of uses) {
        const id = (use.getAttribute("href") ?? use.getAttributeNS("http://www.w3.org/1999/xlink", "href") ?? "").replace(/^#/, "");
        const target = id && source.querySelector("#" + CSS.escape(id));
        if (!target || target.contains(use)) { use.remove(); continue; }
        const group = document.createElementNS("http://www.w3.org/2000/svg", "g");
        for (const { name, value } of use.attributes) if (!/^(x|y|width|height|id|(xlink:)?href)$/.test(name)) group.setAttribute(name, value);
        group.setAttribute("transform", `${use.getAttribute("transform") ?? ""} translate(${use.x.baseVal.value} ${use.y.baseVal.value})`);
        const copy = target.cloneNode(true) as Element;
        copy.removeAttribute("id");
        if (copy.localName === "symbol") group.append(...copy.childNodes); else group.append(copy);
        use.replaceWith(group);
      }
    }
    const shapes: Shape[] = [];
    let total = 0;
    for (const element of source.querySelectorAll<SVGGraphicsElement>(SHAPES)) {
      if (element.closest("defs,clipPath,mask,pattern,marker,symbol")) continue;
      const style = getComputedStyle(element);
      if (style.display === "none" || element.closest('[display="none"]')) continue;
      let opacity = 1;
      for (let e: Element | null = element; e && e !== source; e = e.parentElement) opacity *= +getComputedStyle(e).opacity;
      const matrix = element.getCTM();
      const data = pathData(element);
      if (!matrix || !data) continue;
      let commands: SVGCommand[];
      try {
        commands = new SVGPathData(data).toAbs().normalizeHVZ(false, true, true).normalizeST().qtToC().aToC().commands;
      } catch { continue; } // a broken path is not drawn
      const { a, b, c, d, e, f } = matrix;
      const at = (x: number, y: number): Point => [a * x + c * y + e, b * x + d * y + f];
      const lines: Line[] = [];
      let line: Line | null = null, x = 0, y = 0, startX = 0, startY = 0;
      const open = () => { if (!line) { line = { points: [at(x, y)], closed: false }; lines.push(line); } return line; };
      for (const command of commands) {
        if (command.type === SVGPathData.MOVE_TO) { line = null; startX = x = command.x; startY = y = command.y; }
        else if (command.type === SVGPathData.LINE_TO) { const l: Line = open(); l.points.push(at(command.x, command.y)); x = command.x; y = command.y; }
        else if (command.type === SVGPathData.CLOSE_PATH) { if (line) (line as Line).closed = true; line = null; x = startX; y = startY; }
        else if (command.type === SVGPathData.CURVE_TO) {
          const l: Line = open(), p0 = at(x, y), p1 = at(command.x1, command.y1), p2 = at(command.x2, command.y2), p3 = at(command.x, command.y);
          const bend = Math.max(Math.hypot(p0[0] - 2 * p1[0] + p2[0], p0[1] - 2 * p1[1] + p2[1]), Math.hypot(p1[0] - 2 * p2[0] + p3[0], p1[1] - 2 * p2[1] + p3[1]));
          const steps = Math.min(500, Math.max(1, Math.ceil(Math.sqrt(0.75 * bend / tolerance))));
          for (let i = 1; i <= steps; i++) {
            const t = i / steps, u = 1 - t, k0 = u * u * u, k1 = 3 * u * u * t, k2 = 3 * u * t * t, k3 = t * t * t;
            l.points.push([k0 * p0[0] + k1 * p1[0] + k2 * p2[0] + k3 * p3[0], k0 * p0[1] + k1 * p1[1] + k2 * p2[1] + k3 * p3[1]]);
          }
          x = command.x; y = command.y;
        }
      }
      const good = lines.filter(l => l.points.length > 1 && l.points.every(p => Number.isFinite(p[0]) && Number.isFinite(p[1])));
      total += good.reduce((sum, l) => sum + l.points.length, 0);
      if (total > MAX_POINTS) throw new Error("The drawing is too complex to convert.");
      const visible = style.visibility !== "hidden" || !element.closest('[visibility="hidden"]');
      const fill = element.localName === "line" ? null : color(style.fill, opacity * +style.fillOpacity);
      const strokeWidth = parseFloat(style.strokeWidth) * Math.sqrt(Math.abs(a * d - b * c)) || 0;
      const stroke = strokeWidth > 0 ? color(style.stroke, opacity * +style.strokeOpacity) : null;
      if (good.length && visible && (fill || stroke)) shapes.push({ lines: good, fill, stroke, strokeWidth, evenOdd: style.fillRule === "evenodd", id: element.id });
    }
    return { width, height, shapes, skippedText: !!source.querySelector("text") };
  } finally {
    host.remove();
  }
}
export const hex = ([r, g, b]: ArrayLike<number> & Iterable<number>): string => "#" + [r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("");
