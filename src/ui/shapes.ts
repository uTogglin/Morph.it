/**
 * The soft shapes behind the tools, the menu and the drop area. A shape is one radius per angle,
 * so any two of them can be blended, and it is stretched to the box it is drawn in.
 */
const N = 120;
const TAU = Math.PI * 2;

export type Shape = number[];

function polygon(points: [number, number][], smooth: number): Shape {
  let radii: Shape = [];
  for (let i = 0; i < N; i++) {
    const a = i / N * TAU, dx = Math.cos(a), dy = Math.sin(a);
    let best = 0;
    points.forEach(([x1, y1], k) => {
      const [x2, y2] = points[(k + 1) % points.length], ex = x2 - x1, ey = y2 - y1, d = dx * ey - dy * ex;
      if (Math.abs(d) < 1e-9) return;
      const t = (x1 * ey - y1 * ex) / d, u = (x1 * dy - y1 * dx) / d;
      if (t > 0 && u >= -1e-6 && u <= 1 + 1e-6) best = Math.max(best, t);
    });
    radii.push(best);
  }
  for (let pass = 0; pass < 2; pass++) {
    radii = radii.map((_, i) => {
      let sum = 0;
      for (let j = -smooth; j <= smooth; j++) sum += radii[(i + j + N) % N];
      return sum / (2 * smooth + 1);
    });
  }
  const max = Math.max(...radii);
  return radii.map(v => v / max);
}

/** A rounded box (`power`: 2 is a circle, more is squarer) with `count` waves of depth `depth` */
export const lobes = (power: number, count: number, depth: number, turn = 0): Shape => Array.from({ length: N }, (_, i) => {
  const a = i / N * TAU;
  return (1 - depth + depth * Math.cos(count * (a + turn))) / Math.pow(Math.abs(Math.cos(a)) ** power + Math.abs(Math.sin(a)) ** power, 1 / power);
});

export const SHAPES = {
  star: lobes(2.7, 5, .05, TAU / 20),
  six: lobes(2.3, 6, .035),
  seven: lobes(2.2, 8, .034),
  picture: lobes(4, 8, .034),
  sound: lobes(2, 1, 0),
  soft: lobes(4.5, 4, .01),
  page: polygon([[-1, -1], [.42, -1], [1, -.5], [1, 1], [-1, 1]], 2),
  video: polygon([[-1, -1], [.6, -1], [1, 0], [.6, 1], [-1, 1]], 3),
};
export type ShapeName = keyof typeof SHAPES;

export const mix = (a: Shape, b: Shape, t: number): Shape => a.map((v, i) => v * (1 - t) + b[i] * t);

/** The svg path of a shape in a box of w x h, `gap` inside its edge */
export function outline(shape: Shape, w: number, h: number, gap = 0): string {
  const raw = shape.map((v, i) => [v * Math.cos(i / N * TAU), v * Math.sin(i / N * TAU)]);
  const mx = Math.max(...raw.map(p => Math.abs(p[0]))), my = Math.max(...raw.map(p => Math.abs(p[1])));
  const p = raw.map(([x, y]) => [w / 2 + x / mx * (w / 2 - gap), h / 2 + y / my * (h / 2 - gap)]);
  const between = (a: number[], b: number[]) => `${((a[0] + b[0]) / 2).toFixed(1)} ${((a[1] + b[1]) / 2).toFixed(1)}`;
  return "M" + between(p[N - 1], p[0]) + p.map((a, i) => `Q${a.map(v => v.toFixed(1)).join(" ")} ${between(a, p[(i + 1) % N])}`).join("") + "Z";
}

let lastId = 0;

/** Puts a tool's coloured shape behind an element (which needs position: relative; isolation: isolate) */
export function drawLamp(el: HTMLElement, shape: ShapeName, colour: string) {
  el.querySelector(":scope > .lamp")?.remove();
  const w = el.offsetWidth, h = el.offsetHeight, id = `lamp-${++lastId}`;
  if (!w) return;
  el.style.setProperty("--c", colour);
  el.insertAdjacentHTML("afterbegin",
    `<svg class="lamp" viewBox="0 0 ${w} ${h}" aria-hidden="true"><radialGradient id="${id}" cx=".5" cy=".42" r=".68">` +
    `<stop offset="0" style="stop-color:color-mix(in oklab,${colour} 62%,#fff)"/><stop offset="1" style="stop-color:${colour}"/></radialGradient>` +
    `<path d="${outline(SHAPES[shape], w, h, 1)}" fill="url(#${id})" stroke="#fff" stroke-opacity=".7" stroke-width="1.3"/></svg>`);
}

/** Puts the light drop shape with its dashed line behind an element, see .start in kit.css */
export function drawStart(el: HTMLElement) {
  el.querySelector(":scope > .dzs")?.remove();
  const w = el.offsetWidth, h = el.offsetHeight, id = `start-${++lastId}`;
  if (!w) return;
  const shape = lobes(w < 500 ? 6 : 5.5, 4, .012);
  el.insertAdjacentHTML("afterbegin",
    `<svg class="dzs" viewBox="0 0 ${w} ${h}" aria-hidden="true"><radialGradient id="${id}" cx=".4" cy=".35" r=".8">` +
    `<stop offset="0" stop-color="#fff"/><stop offset="1" style="stop-color:color-mix(in oklab,var(--pale) 80%,#fff)"/></radialGradient>` +
    `<path d="${outline(shape, w, h)}" fill="url(#${id})"/><path d="${outline(shape, w, h, 11)}" class="dash"/></svg>`);
}
