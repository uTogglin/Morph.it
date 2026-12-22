// ── Stickers ──────────────────────────────────────────────────────────────────
// Simple shapes drawn by code. A sticker is a title clip with a `shape`, so it can be
// moved, animated and exported like one. The size is the title's font size.

type Ctx = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

export interface Sticker {
  id: string;
  label: string;
  group: 'Shapes' | 'Marks' | 'Arrows' | 'Nature';
  color: string;
  /** Draws within -50…50 with the current fill and stroke, which have the same color. */
  draw: (ctx: Ctx) => void;
}

const TURN = Math.PI * 2;

/** Fills an SVG path. Holes work with even-odd. */
const fill = (d: string) => (ctx: Ctx) => ctx.fill(new Path2D(d), 'evenodd');
const stroke = (d: string, width: number) => (ctx: Ctx) => {
  ctx.lineWidth = width;
  ctx.lineCap = ctx.lineJoin = 'round';
  ctx.stroke(new Path2D(d));
};
const star = (points: number, inner: number) => (ctx: Ctx) => {
  ctx.beginPath();
  for (let i = 0; i < points * 2; i++) {
    const r = i % 2 ? 48 * inner : 48, a = i * TURN / points / 2 - TURN / 4;
    ctx.lineTo(r * Math.cos(a), r * Math.sin(a));
  }
  ctx.fill();
};

export const STICKERS: Sticker[] = [
  { id: 'circle', label: 'Circle', group: 'Shapes', color: '#ff5a5f', draw: ctx => { ctx.beginPath(); ctx.arc(0, 0, 46, 0, TURN); ctx.fill(); } },
  { id: 'ring', label: 'Ring', group: 'Shapes', color: '#ffc93c', draw: ctx => { ctx.lineWidth = 9; ctx.beginPath(); ctx.arc(0, 0, 42, 0, TURN); ctx.stroke(); } },
  { id: 'square', label: 'Square', group: 'Shapes', color: '#2ec4b6', draw: fill('M-34 -42H34A8 8 0 0 1 42 -34V34A8 8 0 0 1 34 42H-34A8 8 0 0 1 -42 34V-34A8 8 0 0 1 -34 -42Z') },
  { id: 'frame', label: 'Frame', group: 'Shapes', color: '#ffffff', draw: stroke('M-46 -28H46V28H-46Z', 6) },
  { id: 'triangle', label: 'Triangle', group: 'Shapes', color: '#4d96ff', draw: fill('M0 -44L48 40H-48Z') },
  { id: 'star', label: 'Star', group: 'Shapes', color: '#ffc93c', draw: star(5, 0.45) },
  { id: 'burst', label: 'Burst', group: 'Shapes', color: '#ff7b54', draw: star(14, 0.76) },
  { id: 'heart', label: 'Heart', group: 'Shapes', color: '#ff4d6d', draw: fill('M0 44C-22 26 -48 6 -48 -16C-48 -44 -12 -48 0 -22C12 -48 48 -44 48 -16C48 6 22 26 0 44Z') },
  { id: 'bubble', label: 'Speech', group: 'Shapes', color: '#ffffff', draw: fill('M-36 -40H36A12 12 0 0 1 48 -28V10A12 12 0 0 1 36 22H-6L-26 44V22H-36A12 12 0 0 1 -48 10V-28A12 12 0 0 1 -36 -40Z') },

  { id: 'check', label: 'Check', group: 'Marks', color: '#3ddc84', draw: stroke('M-38 4L-12 30L38 -28', 15) },
  { id: 'cross', label: 'Cross', group: 'Marks', color: '#ff4d4d', draw: stroke('M-30 -30L30 30M30 -30L-30 30', 15) },
  { id: 'exclaim', label: 'Attention', group: 'Marks', color: '#ffc93c', draw: fill('M0 -46L50 42H-50ZM-6 -16L-4 16H4L6 -16ZM-5 23V33H5V23Z') },
  { id: 'question', label: 'Question', group: 'Marks', color: '#4d96ff', draw: ctx => { stroke('M-20 -20C-20 -50 22 -48 20 -20C19 -4 0 -4 0 14', 13)(ctx); ctx.beginPath(); ctx.arc(0, 37, 8, 0, TURN); ctx.fill(); } },
  { id: 'plus', label: 'Plus', group: 'Marks', color: '#2ec4b6', draw: stroke('M0 -36V36M-36 0H36', 16) },
  { id: 'underline', label: 'Underline', group: 'Marks', color: '#ff4d6d', draw: stroke('M-46 2C-20 -8 14 -10 44 -6C20 -4 0 0 -18 10', 6) },
  { id: 'quote', label: 'Quote', group: 'Marks', color: '#ffffff', draw: fill('M-44 -4C-44 -26 -32 -38 -10 -40V-30C-22 -28 -27 -20 -26 -10H-8V28H-44ZM8 -4C8 -26 20 -38 42 -40V-30C30 -28 25 -20 26 -10H44V28H8Z') },

  { id: 'arrow', label: 'Arrow', group: 'Arrows', color: '#ff4d4d', draw: fill('M-48 -13H6V-38L48 0L6 38V13H-48Z') },
  { id: 'arrow-thin', label: 'Thin arrow', group: 'Arrows', color: '#ffffff', draw: stroke('M-44 0H42M16 -26L43 0L16 26', 8) },
  { id: 'arrow-curve', label: 'Curved arrow', group: 'Arrows', color: '#ffc93c', draw: stroke('M-40 34C-38 -14 -8 -26 32 -22M10 -44L34 -22L14 4', 9) },
  { id: 'arrow-both', label: 'Both ways', group: 'Arrows', color: '#4d96ff', draw: stroke('M-42 0H42M-22 -20L-43 0L-22 20M22 -20L43 0L22 20', 9) },
  { id: 'pointer', label: 'Pointer', group: 'Arrows', color: '#ffffff', draw: fill('M-28 -46L34 12L6 14L22 44L8 50L-6 20L-28 38Z') },
  { id: 'pin', label: 'Pin', group: 'Arrows', color: '#ff4d4d', draw: fill('M0 48C-10 26 -32 10 -32 -16A32 32 0 0 1 32 -16C32 10 10 26 0 48ZM12 -16A12 12 0 1 0 -12 -16A12 12 0 1 0 12 -16Z') },

  { id: 'balloon', label: 'Balloon', group: 'Nature', color: '#ff5a8a', draw: ctx => { fill('M0 -48C24 -48 32 -30 30 -14C28 4 12 18 4 22L8 28H-8L-4 22C-12 18 -28 4 -30 -14C-32 -30 -24 -48 0 -48Z')(ctx); stroke('M0 28C-6 34 6 40 0 48', 2)(ctx); } },
  { id: 'sun', label: 'Sun', group: 'Nature', color: '#ffc93c', draw: ctx => { ctx.beginPath(); ctx.arc(0, 0, 23, 0, TURN); ctx.fill(); stroke('M0 -34V-46M0 34V46M34 0H46M-34 0H-46M24 -24L32 -32M-24 -24L-32 -32M24 24L32 32M-24 24L-32 32', 7)(ctx); } },
  { id: 'moon', label: 'Moon', group: 'Nature', color: '#ffe08a', draw: fill('M14 -46A46 46 0 1 0 44 22A38 38 0 0 1 14 -46Z') },
  { id: 'cloud', label: 'Cloud', group: 'Nature', color: '#dcefff', draw: fill('M-28 28A20 20 0 0 1 -30 -12A26 26 0 0 1 18 -20A22 22 0 0 1 30 28Z') },
  { id: 'drop', label: 'Drop', group: 'Nature', color: '#4dc3ff', draw: fill('M0 -48C16 -22 32 -6 32 16A32 32 0 0 1 -32 16C-32 -6 -16 -22 0 -48Z') },
  { id: 'bolt', label: 'Lightning', group: 'Nature', color: '#ffd23f', draw: fill('M12 -48L-32 8H-4L-14 48L34 -12H4Z') },
  { id: 'leaf', label: 'Leaf', group: 'Nature', color: '#55c971', draw: ctx => { fill('M44 -44C48 10 22 38 -24 28C-40 -14 -10 -44 44 -44Z')(ctx); stroke('M-44 46L-22 24', 6)(ctx); } },
  { id: 'smile', label: 'Smile', group: 'Nature', color: '#ffd23f', draw: fill('M46 0A46 46 0 1 0 -46 0A46 46 0 1 0 46 0ZM-10 -14A6 8 0 1 0 -22 -14A6 8 0 1 0 -10 -14ZM22 -14A6 8 0 1 0 10 -14A6 8 0 1 0 22 -14ZM-28 8H28C22 38 -22 38 -28 8Z') },
];

export function findSticker(id: string): Sticker {
  return STICKERS.find(s => s.id === id) ?? STICKERS[0];
}

/** Draws a sticker around the origin. */
export function drawSticker(ctx: Ctx, id: string, size: number, color: string): void {
  ctx.save();
  ctx.scale(size / 100, size / 100);
  ctx.fillStyle = ctx.strokeStyle = color;
  findSticker(id).draw(ctx);
  ctx.restore();
}
