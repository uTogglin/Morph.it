import { escapeXML } from "./util.ts";

/** Draws the model space of a DWG or DXF database (as LibreDWG gives it) as SVG. */

type P = { x: number; y: number };
/** x' = ax + cy + e, y' = bx + dy + f */
type M = [number, number, number, number, number, number];
interface Path { kind: "path"; color: string; points: P[][]; closed: boolean; fill?: number }
interface Label { kind: "text"; color: string; at: P; size: number; across: P; up: P; anchor: string; text: string }
interface Endless { kind: "endless"; color: string; at: P; direction: P; both: boolean }

const LIMIT = 3_000_000, TAU = Math.PI * 2;
const times = (m: M, n: M): M => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
const apply = (m: M, p: P): P => ({ x: m[0] * p.x + m[2] * p.y + m[4], y: m[1] * p.x + m[3] * p.y + m[5] });

/** AutoCAD's numbered colours. White lines would vanish on white paper, so they are black, as when printing. */
function indexed(i: number): string {
  const first = ["#000000", "#ff0000", "#ffff00", "#00ff00", "#00ffff", "#0000ff", "#ff00ff", "#000000", "#808080", "#c0c0c0"];
  if (i < 10) return first[i] ?? "#000000";
  if (i >= 250) { const v = [51, 91, 132, 173, 214, 0][i - 250] ?? 0; return `rgb(${v},${v},${v})`; }
  const hue = Math.floor((i - 10) / 10) * 15, top = [255, 165, 127, 76, 38][i % 10 >> 1], low = i % 2 ? top / 2 : 0;
  const part = (n: number) => { const k = (n + hue / 60) % 6; return Math.round(top - (top - low) * Math.max(0, Math.min(k, 4 - k, 1))); };
  return `rgb(${part(5)},${part(3)},${part(1)})`;
}

function arc(center: P, major: P, ratio: number, from: number, to: number): P[] {
  const span = to - from, steps = Math.max(2, Math.ceil(Math.abs(span) / TAU * 72));
  return Array.from({ length: steps + 1 }, (_, i) => { const t = from + span * i / steps, c = Math.cos(t), s = Math.sin(t) * ratio; return { x: center.x + major.x * c - major.y * s, y: center.y + major.y * c + major.x * s }; });
}
/** Always counter-clockwise, as AutoCAD stores arcs. */
const sweep = (from: number, to: number) => { let end = to; while (end <= from + 1e-9) end += TAU; while (end > from + TAU + 1e-9) end -= TAU; return end; };
/** A bulge is the tangent of a quarter of the arc's angle. */
function bulged(list: (P & { bulge?: number })[], closed: boolean): P[] {
  const out: P[] = [];
  list.forEach((p, i) => {
    out.push(p);
    const next = list[i + 1] ?? (closed ? list[0] : undefined), b = p.bulge ?? 0;
    if (!next || Math.abs(b) < 1e-9) return;
    const dx = next.x - p.x, dy = next.y - p.y, k = (1 - b * b) / (4 * b), center = { x: (p.x + next.x) / 2 - dy * k, y: (p.y + next.y) / 2 + dx * k }, r = Math.hypot(p.x - center.x, p.y - center.y), start = Math.atan2(p.y - center.y, p.x - center.x);
    out.push(...arc(center, { x: r, y: 0 }, 1, start, start + 4 * Math.atan(b)).slice(1, -1));
  });
  return out;
}
function spline(degree: number, knots: number[], control: (P & { weight?: number })[], weights: number[] | undefined, fit: P[]): P[] {
  if (control.length > degree && knots.length >= control.length + degree + 1 && degree > 0 && degree < 12) {
    const from = knots[degree], to = knots[control.length], steps = Math.min(2000, control.length * 12), out: P[] = [];
    for (let i = 0; i <= steps; i++) {
      const t = from + (to - from) * i / steps;
      let k = degree;
      while (k < control.length - 1 && t >= knots[k + 1]) k++;
      const d = Array.from({ length: degree + 1 }, (_, j) => { const p = control[j + k - degree], w = weights?.[j + k - degree] || p.weight || 1; return [p.x * w, p.y * w, w]; });
      for (let r = 1; r <= degree; r++) for (let j = degree; j >= r; j--) { const a = knots[j + k - degree], span = knots[j + 1 + k - r] - a, f = span ? (t - a) / span : 0; d[j] = d[j].map((v, c) => (1 - f) * d[j - 1][c] + f * v); }
      out.push({ x: d[degree][0] / d[degree][2], y: d[degree][1] / d[degree][2] });
    }
    return out;
  }
  // Only the points it goes through are known
  if (fit.length < 3) return fit;
  return fit.flatMap((p, i) => { const q = fit[i + 1]; if (!q) return [p]; const a = fit[i - 1] ?? p, b = fit[i + 2] ?? q; return Array.from({ length: 12 }, (_, n) => { const t = n / 12, f = (k: "x" | "y") => 0.5 * (2 * p[k] + (q[k] - a[k]) * t + (2 * a[k] - 5 * p[k] + 4 * q[k] - b[k]) * t * t + (3 * p[k] - a[k] - 3 * q[k] + b[k]) * t ** 3); return { x: f("x"), y: f("y") }; }); });
}
const signs = (text: string) => text.replace(/%%d/gi, "°").replace(/%%p/gi, "±").replace(/%%c/gi, "⌀").replace(/%%[uok]/gi, "").replace(/%%%/g, "%");
/** Removes the formatting codes of multi-line text. */
const plain = (text: string) => signs(text.replace(/\\\\/g, "\u0001").replace(/\\U\+([0-9a-f]{4})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/\\P|\\N/g, "\n").replace(/\\~/g, "\u00a0").replace(/\\S([^;]*?)[\^/#]([^;]*);/g, "$1/$2").replace(/\\[ACcFfHQTWp][^;\\]*;/g, "").replace(/\\[LlOoKk]/g, "").replace(/(^|[^\\])[{}]/g, "$1").replace(/(^|[^\\])[{}]/g, "$1").replace(/\\([{}])/g, "$1").replace(/\u0001/g, "\\"));

/** Reads what LibreDWG loses in DXF files: which layers are off, and the blocks that show tables. */
export interface Extra { off: Set<string>; tables: { block: string; x: number; y: number }[] }
export function scanDXF(text: string): Extra {
  const extra: Extra = { off: new Set(), tables: [] }, rows = text.split(/\r\n?|\n/);
  let kind = "", name = "";
  for (let i = 0; i + 1 < rows.length; i += 2) {
    const code = rows[i].trim(), value = rows[i + 1].trim();
    if (code === "0") { kind = value; name = ""; }
    else if (code === "2" && !name) { name = value; if (kind === "ACAD_TABLE") extra.tables.push({ block: value, x: NaN, y: NaN }); }
    else if (kind === "ACAD_TABLE" && (code === "10" || code === "20")) { const t = extra.tables.at(-1), axis = code === "10" ? "x" : "y"; if (t && t[axis] !== t[axis]) t[axis] = Number(value); }
    else if (code === "62" && kind === "LAYER" && value.startsWith("-")) extra.off.add(name);
  }
  return extra;
}

export function drawingToSVG(db: any, extra?: Extra): string {
  let table = 0;
  const layers = new Map<string, any>((db.tables.LAYER?.entries ?? []).map((l: any) => [l.name, l])), records: any[] = db.tables.BLOCK_RECORD?.entries ?? [], blocks = new Map<string, any>(records.map(b => [b.name.toUpperCase(), b])), byHandle = new Map<string, any>(records.map(b => [b.handle, b]));
  const items: (Path | Label | Endless)[] = [];
  let count = 0;
  const hex = (v: number) => `#${(v & 0xffffff).toString(16).padStart(6, "0")}`;

  const draw = (entities: any[], m: M, byBlock: string, blockLayer: string, depth: number) => {
    for (const e of entities) {
      const layerName = e.layer === "0" && depth ? blockLayer : e.layer, layer = layers.get(layerName);
      if (e.isVisible === false || layer?.off || extra?.off.has(layerName) || layer?.frozen || layer?.colorIndex < 0) continue;
      const index = e.colorIndex ?? 256, color = typeof e.color === "number" && e.color >= 0 && index !== 256 && index !== 0 ? hex(e.color) : index === 0 ? byBlock : index === 256 ? indexed(Math.abs(layer?.colorIndex ?? 7)) : indexed(index);
      // Flat things drawn from below are mirrored
      const flat: M = e.extrusionDirection?.z < 0 ? times(m, [-1, 0, 0, 1, 0, 0]) : m;
      const path = (points: P[][], closed = false, fill?: number, at = flat) => {
        const good = points.map(list => list.map(p => apply(at, p)).filter(p => Number.isFinite(p.x) && Number.isFinite(p.y))).filter(list => list.length > 1);
        count += good.reduce((n, l) => n + l.length, 0);
        if (count > LIMIT) throw new Error("The drawing is too large to convert to SVG.");
        if (good.length) items.push({ kind: "path", color, points: good, closed, fill });
      };
      const label = (text: string, at: P, size: number, angle: number, anchor: string, squeeze = 1) => {
        // How one unit along and across the writing looks on the page; this keeps mirrored and slanted text
        const [a, b, c, d] = flat, p = apply(flat, at), x = Math.cos(angle), y = Math.sin(angle), across = { x: (a * x + c * y) * squeeze, y: (b * x + d * y) * squeeze }, up = { x: c * x - a * y, y: d * x - b * y };
        if (text.trim() && size > 0 && Number.isFinite(p.x + p.y + across.x + across.y + up.x + up.y)) { count += 5; items.push({ kind: "text", color, at: p, size, across, up, anchor, text }); }
      };
      const line = (t: any) => {
        if (typeof t?.text !== "string" || !t.startPoint) return;
        const moved = t.halign || t.valign, at = moved && t.halign !== 3 && t.halign !== 5 && t.endPoint ? t.endPoint : t.startPoint, up = t.valign === 3 ? 1 : t.valign === 2 || t.halign === 4 ? 0.5 : 0, r = t.rotation ?? 0, drop = up * t.textHeight;
        label(signs(t.text), { x: at.x + Math.sin(r) * drop, y: at.y - Math.cos(r) * drop }, t.textHeight, r, t.halign === 1 || t.halign === 4 ? "middle" : t.halign === 2 ? "end" : "start", t.xScale || 1);
      };
      const insert = (block: any, at: M) => { if (block && depth < 16) draw(block.entities ?? [], times(at, [1, 0, 0, 1, -(block.basePoint?.x ?? 0), -(block.basePoint?.y ?? 0)]), color, layerName, depth + 1); };

      switch (e.type) {
        case "LINE": path([[e.startPoint, e.endPoint]], false, undefined, m); break;
        case "CIRCLE": path([arc(e.center, { x: e.radius, y: 0 }, 1, 0, TAU)], true); break;
        case "ARC": path([arc(e.center, { x: e.radius, y: 0 }, 1, e.startAngle, sweep(e.startAngle, e.endAngle))]); break;
        case "ELLIPSE": { const down = e.extrusionDirection?.z < 0 ? -1 : 1; path([arc(e.center, e.majorAxisEndPoint, e.axisRatio * down, e.startAngle, sweep(e.startAngle, e.endAngle))], false, undefined, m); break; }
        case "LWPOLYLINE": { const closed = !!(e.flag & 0x201); path([bulged(e.vertices, closed)], closed); break; }
        case "POLYLINE": case "POLYLINE2D": case "POLYLINE3D": {
          // Points that only shape the curve are left out
          const list = (e.vertices ?? []).filter((v: any) => !((v.flag ?? 0) & 16)), closed = !!(e.flag & 1), rows = e.meshMVertexCount, columns = e.meshNVertexCount;
          if (e.flag & 16 && rows * columns === list.length) { path([...Array.from({ length: rows }, (_, r) => list.slice(r * columns, (r + 1) * columns)), ...Array.from({ length: columns }, (_, c) => Array.from({ length: rows }, (_, r) => list[r * columns + c]))], false, undefined, m); break; }
          if (!(e.flag & 64)) path([bulged(list, closed)], closed, undefined, e.type === "POLYLINE3D" ? m : flat);
          break;
        }
        case "SPLINE": path([spline(e.degree, e.knots ?? [], e.controlPoints ?? [], e.weights, e.fitPoints ?? [])], false, undefined, m); break;
        case "POINT": path([[e.position, e.position]], false, undefined, m); break;
        case "SOLID": case "TRACE": path([[e.corner1, e.corner2, e.corner4 ?? e.corner3, e.corner3]], true, 1); break;
        case "3DFACE": path([[e.corner1, e.corner2, e.corner3, e.corner4 ?? e.corner3]], true, undefined, m); break;
        case "LEADER": path([e.vertices ?? []], false, undefined, m); break;
        case "MLINE": {
          const list: any[] = e.vertices ?? [];
          path(Array.from({ length: e.numberOfLines ?? 0 }, (_, n) => list.map(v => { const far = v.lines?.[n]?.segmentParams?.[0] ?? 0; return { x: v.vertex.x + v.miterDirection.x * far, y: v.vertex.y + v.miterDirection.y * far }; })), !!(e.flags & 2), undefined, m);
          break;
        }
        case "HATCH": {
          const loops: P[][] = (e.boundaryPaths ?? []).map((b: any) => b.vertices ? bulged(b.vertices, true) : (b.edges ?? []).flatMap((s: any): P[] => {
            if (s.type === 1) return [s.start, s.end];
            if (s.type === 4) return spline(s.degree, s.knots ?? [], s.controlPoints ?? [], undefined, s.fitDatum ?? []);
            const back = s.isCCW === false || s.isCCW === 0, from = back ? TAU - s.startAngle : s.startAngle, to = back ? TAU - s.endAngle : s.endAngle;
            const end = back ? from - (sweep(s.startAngle, s.endAngle) - s.startAngle) : sweep(from, to);
            return s.type === 2 ? arc(s.center, { x: s.radius, y: 0 }, 1, from, end) : arc(s.center, s.end, s.lengthOfMinorAxis, from, end);
          }));
          // Patterns are shown as a light tint
          path(loops, true, e.solidFill || e.gradientFlag ? 1 : 0.2);
          break;
        }
        case "TEXT": line(e); break;
        case "ATTRIB": if (!(e.flags & 1)) line(e.text); break;
        case "MULTILEADER": case "MLEADER": {
          for (const part of e.leaderSections ?? []) {
            const end = part.lastLeaderLinePoint, turn = part.doglegVector, tail = end && turn ? [end, { x: end.x + turn.x * part.doglegLength, y: end.y + turn.y * part.doglegLength }] : end ? [end] : [];
            path((part.leaderLines ?? []).map((l: any) => [...(l.vertices ?? []), ...tail]), false, undefined, m);
          }
          if (e.textContent && e.textAnchor) plain(e.textContent).split("\n").forEach((row, i) => label(row, { x: e.textAnchor.x, y: e.textAnchor.y - e.textHeight * (1 + 1.66 * i) }, e.textHeight, e.textRotation ?? 0, "start"));
          break;
        }
        case "MTEXT": {
          const size = e.textHeight, wide = e.rectWidth > 0 ? Math.max(1, Math.floor(e.rectWidth / (size * 0.6))) : Infinity, rows = plain(e.text ?? "").split("\n").flatMap(row => { const out = [""]; for (const word of row.split(" ")) { const last = out[out.length - 1]; if (last && last.length + word.length + 1 > wide) out.push(word); else out[out.length - 1] = last ? `${last} ${word}` : word; } return out; });
          const place = (e.attachmentPoint || 1) - 1, angle = e.direction && (e.direction.x || e.direction.y) ? Math.atan2(e.direction.y, e.direction.x) : e.rotation ?? 0, step = size * 1.66 * (e.lineSpacing || 1), total = size + step * (rows.length - 1), top = [0, total / 2, total][Math.floor(place / 3)] ?? 0;
          rows.forEach((row, i) => { const down = size + step * i - top; label(row, { x: e.insertionPoint.x + Math.sin(angle) * down, y: e.insertionPoint.y - Math.cos(angle) * down }, size, angle, ["start", "middle", "end"][place % 3]); });
          break;
        }
        case "INSERT": {
          const c = Math.cos(e.rotation), s = Math.sin(e.rotation), columns = Math.min(1000, e.columnCount || 1), rows = Math.min(1000, e.rowCount || 1), block = blocks.get(String(e.name).toUpperCase());
          for (let r = 0; r < rows; r++) for (let k = 0; k < columns; k++) insert(block, times(times(flat, [c, s, -s, c, e.insertionPoint.x, e.insertionPoint.y]), times([1, 0, 0, 1, k * e.columnSpacing, r * e.rowSpacing], [e.xScale || 1, 0, 0, e.yScale || 1, 0, 0])));
          for (const a of e.attribs ?? []) if (!(a.flags & 1)) line(a.text);
          break;
        }
        // Dimensions and tables come with a finished picture
        case "DIMENSION": insert(blocks.get(String(e.name).toUpperCase()), m); break;
        case "ACAD_TABLE": case "TABLE": { const t = extra?.tables[table++]; insert(t ? blocks.get(t.block.toUpperCase()) : byHandle.get(e.blockRecordHandle), times(m, [1, 0, 0, 1, t?.x || e.startPoint?.x || 0, t?.y || e.startPoint?.y || 0])); break; }
        case "RAY": case "XLINE": { const a = apply(m, e.firstPoint), b = apply(m, { x: e.firstPoint.x + e.unitDirection.x, y: e.firstPoint.y + e.unitDirection.y }), n = Math.hypot(b.x - a.x, b.y - a.y); if (n) items.push({ kind: "endless", color, at: a, direction: { x: (b.x - a.x) / n, y: (b.y - a.y) / n }, both: e.type === "XLINE" }); break; }
      }
    }
  };
  const spaces = records.filter(b => /^\*(model|paper)_space/i.test(b.name)).sort((a, b) => Number(/^\*paper/i.test(a.name)) - Number(/^\*paper/i.test(b.name)));
  for (const space of spaces) { draw(space.entities ?? [], [1, 0, 0, 1, 0, 0], "#000000", "0", 0); if (items.some(i => i.kind !== "endless")) break; }
  if (!spaces.length) draw(db.entities ?? [], [1, 0, 0, 1, 0, 0], "#000000", "0", 0);

  let left = Infinity, right = -Infinity, bottom = Infinity, top = -Infinity;
  const cover = (p: P) => { left = Math.min(left, p.x); right = Math.max(right, p.x); bottom = Math.min(bottom, p.y); top = Math.max(top, p.y); };
  for (const i of items) {
    if (i.kind === "path") for (const l of i.points) for (const p of l) cover(p);
    if (i.kind === "text") { const w = i.text.length * i.size * 0.6, from = i.anchor === "end" ? -w : i.anchor === "middle" ? -w / 2 : 0; for (const x of [from, from + w]) for (const y of [0, i.size]) cover({ x: i.at.x + x * i.across.x + y * i.up.x, y: i.at.y + x * i.across.y + y * i.up.y }); }
  }
  if (!(right >= left)) throw new Error("The drawing is empty or damaged, or it has only 3D bodies, which can't be shown.");
  // Everything is scaled to a handy size, which also keeps the numbers short
  const size = Math.max(right - left, top - bottom) || 1, k = 1600 / size, pad = 10, X = (x: number) => +((x - left) * k + pad).toFixed(2), Y = (y: number) => +((top - y) * k + pad).toFixed(2), width = Math.ceil((right - left) * k + pad * 2), height = Math.ceil((top - bottom) * k + pad * 2);
  const out: string[] = [];
  for (const i of items) {
    if (i.kind === "path") {
      const d = i.points.map(l => `M${l.map(p => `${X(p.x)} ${Y(p.y)}`).join("L")}${i.closed ? "Z" : ""}`).join("");
      out.push(`<path d="${d}" stroke="${i.color}"${i.fill ? ` fill="${i.color}" fill-rule="evenodd"${i.fill < 1 ? ` fill-opacity="${i.fill}"` : ""}` : ""}/>`);
    } else if (i.kind === "text") {
      // Capital letters are as high as the text height, which is about 0.72 of the font size
      out.push(`<text transform="matrix(${[i.across.x, -i.across.y, -i.up.x, i.up.y].map(v => +v.toFixed(4)).join(" ")} ${X(i.at.x)} ${Y(i.at.y)})" font-size="${+(i.size * k / 0.72).toFixed(2)}" text-anchor="${i.anchor}" fill="${i.color}" stroke="none">${escapeXML(i.text)}</text>`);
    } else { const far = size * 3 + Math.hypot(i.at.x - (left + right) / 2, i.at.y - (top + bottom) / 2), a = i.both ? { x: i.at.x - i.direction.x * far, y: i.at.y - i.direction.y * far } : i.at; out.push(`<path d="M${X(a.x)} ${Y(a.y)}L${X(i.at.x + i.direction.x * far)} ${Y(i.at.y + i.direction.y * far)}" stroke="${i.color}"/>`); }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="${width}" height="${height}" fill="#fff"/><g fill="none" stroke-width="1" stroke-linecap="round" stroke-linejoin="round" font-family="Arial, Helvetica, sans-serif">\n${out.join("\n")}\n</g></svg>`;
}
