/** What the pebbles show on wide screens and on phones. The print is in the public domain. */
import { pebbles, smooth, type Scene } from "./pebbles.ts";

const LARGE = new URL("./great-wave.webp", import.meta.url).href;
const SMALL = new URL("./great-wave-small.webp", import.meta.url).href;

const lines = (k: CanvasRenderingContext2D, text: string[], x: number, y: number, height: number) =>
  text.forEach((line, i) => k.fillText(line, x, y + i * height));

const phone: Scene = {
  image: SMALL,
  W: 390, H: 336, seed: 11, size: .6, gap: 2.2, lift: 4, stretch: .3,
  clear: [0, 330, 390, 99], photo: [16, 6, 300, 202], page: [206, 176, 168, 144],
  curve: [[190, 96], [330, 60], [372, 120], [262, 196]],
  half: t => 50 - 16 * Math.sin(t * 3.14) - 4 * t,
  from: .22, loose: (x, y) => (x - 128 + Math.max(0, y - 90) * .45) / 108, settle: [10, 56],
  sheet(k) {
    k.fillStyle = "#161618";
    k.font = '600 16px "Libre Franklin"';
    lines(k, ["The great wave"], 16, 84, 18);
    k.fillStyle = "#4a405a";
    k.font = '400 12px "Libre Franklin"';
    lines(k, ["A print by Hokusai,", "around 1831."], 16, 104, 16);
  },
};

const wide: Scene = {
  image: LARGE,
  W: 1440, H: 580, seed: 7, size: 1, gap: 4, lift: 9, stretch: .4,
  clear: [482, 286, 590, 290], photo: [56, 24, 648, 435], page: [1096, 118, 288, 408],
  curve: [[420, 215], [600, 20], [1000, 50], [1172, 158]],
  half: t => 150 - 88 * smooth(0, .55, t) + 34 * smooth(.6, 1, t),
  from: .22, loose: (x, y) => (x - 262 - Math.max(0, 230 - y) * .3 + Math.max(0, y - 250) * .8) / 255, settle: [25, 125],
  sheet(k, image) {
    k.fillStyle = "#161618";
    k.letterSpacing = "-.7px";
    k.font = '600 27px "Libre Franklin"';
    lines(k, ["The great wave"], 30, 186, 30);
    k.letterSpacing = "0px";
    k.fillStyle = "#3d3349";
    k.font = '400 13px "Libre Franklin"';
    lines(k, ["A print by Katsushika Hokusai, made", "around 1831. Three boats ride out a", "storm, with Mount Fuji small behind", "them."], 30, 212, 20);
    // The lower part of the print
    const { width, height } = image;
    k.drawImage(image, 0, height * .255, width, height * .595, 30, 292, 228, 91);
  },
};

export async function showPicture(canvas: HTMLCanvasElement) {
  const isPhone = matchMedia("(max-width: 700px)");
  let stop: (() => void) | undefined;
  const draw = async () => {
    stop?.();
    stop = await pebbles(canvas, isPhone.matches ? phone : wide);
  };
  isPhone.addEventListener("change", () => void draw());
  await draw();
}
