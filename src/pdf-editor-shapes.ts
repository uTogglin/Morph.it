/** Rectangles, ellipses, lines and arrows of the PDF editor, and the handles of everything on its pages. */
export type ShapeKind = "rect" | "ellipse" | "line" | "arrow";
export interface ShapeLook { colour: string; width: number; fill: string }
type Point = { x: number; y: number };

export const SHAPES: Record<ShapeKind, string> = { rect: "Rectangle", ellipse: "Ellipse", line: "Line", arrow: "Arrow" };
export const isLine = (kind: ShapeKind) => kind === "line" || kind === "arrow";

/** Almost level or upright lines become exactly that. */
function straight(from: Point, to: Point): Point {
  const dx = Math.abs(to.x - from.x), dy = Math.abs(to.y - from.y);
  return dy < dx * 0.05 ? { x: to.x, y: from.y } : dx < dy * 0.05 ? { x: from.x, y: to.y } : to;
}

function linePath(kind: ShapeKind, a: Point, b: Point, width: number): string {
  const f = (n: number) => n.toFixed(2), line = `M ${f(a.x)} ${f(a.y)} L ${f(b.x)} ${f(b.y)}`;
  if (kind === "line") return line;
  const angle = Math.atan2(b.y - a.y, b.x - a.x), size = Math.min(9 + width * 2.5, Math.hypot(b.x - a.x, b.y - a.y) * 0.7);
  const side = (turn: number) => `${f(b.x - size * Math.cos(angle + turn))} ${f(b.y - size * Math.sin(angle + turn))}`;
  return `${line} M ${side(0.5)} L ${f(b.x)} ${f(b.y)} L ${side(-0.5)}`;
}

/** A shape from one corner or end to the other. */
export function makeShape(fabric: any, kind: ShapeKind, from: Point, to: Point, { colour, width, fill }: ShapeLook): any {
  const line = isLine(kind), look = {
    stroke: colour, strokeWidth: width, fill: line || fill === "none" ? null : fill, strokeLineCap: line ? "round" : "butt",
    strokeLineJoin: line ? "round" : "miter", originX: "left", originY: "top",
  };
  if (line) {
    const shape = new fabric.Path(linePath(kind, from, straight(from, to), width), look);
    shape._pdeShape = kind;
    return shape;
  }
  const left = Math.min(from.x, to.x) - width / 2, top = Math.min(from.y, to.y) - width / 2, w = Math.abs(to.x - from.x), h = Math.abs(to.y - from.y);
  const shape = kind === "rect" ? new fabric.Rect({ ...look, left, top, width: w, height: h }) : new fabric.Ellipse({ ...look, left, top, rx: w / 2, ry: h / 2 });
  shape._pdeShape = kind;
  return shape;
}

/** Start and end of a line in the scene */
function ends(fabric: any, line: any): [any, any] {
  const matrix = line.calcTransformMatrix(), at = ([, x, y]: number[]) => new fabric.Point(x - line.pathOffset.x, y - line.pathOffset.y).transform(matrix);
  return [at(line.path[0]), at(line.path[1])];
}

function setEnds(fabric: any, line: any, a: Point, b: Point) {
  line.set({ angle: 0, scaleX: 1, scaleY: 1, flipX: false, flipY: false, skewX: 0, skewY: 0 });
  line._setPath(linePath(line._pdeShape, a, b, line.strokeWidth), true);
  line.set("dirty", true);
  line.setCoords();
}

/** Change colour, thickness or fill of a shape that is there already. */
export function restyleShape(fabric: any, shape: any, { colour, width, fill }: ShapeLook) {
  const kind: ShapeKind = shape._pdeShape;
  if (isLine(kind)) {
    const [a, b] = ends(fabric, shape);
    shape.set({ stroke: colour, strokeWidth: width });
    setEnds(fabric, shape, a, b);
  } else {
    // The outline grows to both sides
    const centre = shape.getCenterPoint();
    shape.set({ stroke: colour, strokeWidth: width, fill: fill === "none" ? null : fill });
    shape.setPositionByOrigin(centre, "center", "center");
    shape.set("dirty", true);
    shape.setCoords();
  }
  dress(fabric, shape);
}

/** While a shape is being resized its outline keeps its thickness. */
export function keepOutline(shape: any) {
  const kind: ShapeKind | undefined = shape?._pdeShape;
  if (kind !== "rect" && kind !== "ellipse") return;
  const { strokeWidth: line } = shape;
  const width = Math.max(1, (shape.width + line) * shape.scaleX - line), height = Math.max(1, (shape.height + line) * shape.scaleY - line);
  shape.set(kind === "rect" ? { width, height } : { rx: width / 2, ry: height / 2 });
  shape.set({ scaleX: 1, scaleY: 1, dirty: true });
}

let accent = "#7445d6";
/** Colour of the frames and handles; it has to stand out on white paper. */
export function setAccent(colour: string) { accent = colour || accent; }

/** Frame and handles of something on a page. None of it is saved. */
export function dress(fabric: any, obj: any) {
  const touch = matchMedia("(pointer: coarse)").matches;
  obj.set({
    borderColor: accent, cornerColor: "#ffffff", cornerStrokeColor: accent, cornerStyle: "circle", transparentCorners: false,
    cornerSize: 11, touchCornerSize: 30, borderScaleFactor: 1.5, padding: 0,
  });
  const kind: ShapeKind | undefined = obj._pdeShape;
  // Without a fill only the line itself can be taken, not the text it surrounds
  if (kind) obj.perPixelTargetFind = !obj.fill;
  if (!kind || !isLine(kind)) return;
  obj.padding = touch ? 14 : 8;
  obj.hasBorders = false;
  const place = (which: 0 | 1) => new fabric.Control({
    cursorStyle: "crosshair", actionName: "end",
    positionHandler: () => ends(fabric, obj)[which].transform(obj.canvas?.viewportTransform ?? [1, 0, 0, 1, 0, 0]),
    actionHandler: (_e: Event, _t: unknown, x: number, y: number) => {
      const both: Point[] = ends(fabric, obj), fixed = both[1 - which as 0 | 1], moved = straight(fixed, { x, y });
      if (Math.hypot(moved.x - fixed.x, moved.y - fixed.y) < 3) return false;
      setEnds(fabric, obj, which ? fixed : moved, which ? moved : fixed);
      return true;
    },
  });
  obj.controls = { start: place(0), end: place(1) };
}
