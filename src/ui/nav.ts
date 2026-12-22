/** The menu: a shape with the tool's name, which opens into a sheet with all tools. Its markup comes from buildPages.js. */
import { icon } from "./icons.ts";
import { look } from "./look.ts";
import { drawLamp, lobes, mix, outline, SHAPES } from "./shapes.ts";
import { menuInfoOf, TOOLS, type Tool } from "./tools.ts";

const top = document.getElementById("top-bar")!;
const box = top.querySelector<HTMLElement>(".nv")!;
const button = top.querySelector<HTMLButtonElement>("#nvb")!;
const sheet = top.querySelector<HTMLElement>("#nvp")!;
const back = box.querySelector<SVGSVGElement>(".bk")!;
const line = back.querySelector("path")!;
const items = [...sheet.querySelectorAll<HTMLAnchorElement>("a")];
const words = [...top.querySelectorAll<HTMLAnchorElement>(".qt a")];

// t = 0 is the small shape with the tool's name, t = 1 the sheet. Everything between is a blend of both.
const SMALL = SHAPES.soft, LARGE = lobes(9, 7, .02, .35);
const clamp = (v: number) => Math.max(0, Math.min(1, v));
let t = 0, open = false, frame = 0;

function paint() {
  const u = clamp(t), w = button.offsetWidth, h = button.offsetHeight;
  if (!w) return;
  const W = w + (sheet.offsetWidth - w) * t, H = h + (sheet.offsetHeight - h) * t;
  back.style.cssText = `left:${sheet.offsetLeft * t}px;top:${sheet.offsetTop * t}px;width:${W}px;height:${H}px;filter:${t ? "drop-shadow(0 22px 34px #05030a)" : "none"}`;
  back.setAttribute("viewBox", `0 0 ${W} ${H}`);
  line.setAttribute("d", outline(mix(SMALL, LARGE, u), W, H));
  line.style.cssText = `fill:color-mix(in oklab,var(--sheet) ${u * 100}%,var(--r));stroke:var(--edge);stroke-width:1.3;stroke-opacity:${u}`;
  box.style.setProperty("--t", String(u));
  box.classList.add("drawn");
}

/** Colours behind the tools of the sheet, and a line around the open one. Drawn when they are first needed. */
function drawSheet() {
  sheet.querySelectorAll(".lamp, .gp").forEach(e => e.remove());
  items.forEach((item, i) => {
    const { shape, colour } = TOOLS[i];
    drawLamp(item, shape, colour);
    if (!item.hasAttribute("aria-current")) return;
    const w = item.offsetWidth + 18, h = item.offsetHeight + 18;
    item.insertAdjacentHTML("beforeend", `<svg class="gp" viewBox="0 0 ${w} ${h}" aria-hidden="true"><path d="${outline(SHAPES[shape], w, h, 2)}"/></svg>`);
  });
}

function fit() {
  if (innerWidth <= 700) box.style.setProperty("--pl", `${12 - box.getBoundingClientRect().left}px`);
  if (open) drawSheet();
  paint();
}

function setOpen(value: boolean) {
  if (value === open) return;
  open = value;
  button.setAttribute("aria-expanded", String(open));
  sheet.inert = !open;
  box.classList.toggle("open", open);
  document.body.classList.toggle("navopen", open);
  if (open) fit();
  const from = t, to = open ? 1 : 0, start = performance.now();
  const ms = matchMedia("(prefers-reduced-motion: reduce)").matches ? 1 : open ? 420 : 260;
  cancelAnimationFrame(frame);
  frame = requestAnimationFrame(function step(now) {
    const k = clamp((now - start) / ms);
    // Opening goes a little too far and comes back
    const eased = open ? 1 + 2.1 * (k - 1) ** 3 + 1.1 * (k - 1) ** 2 : 1 - (1 - k) ** 3;
    t = k === 1 ? to : from + (to - from) * eased;
    paint();
    if (k < 1) frame = requestAnimationFrame(step);
  });
}

button.addEventListener("click", () => setOpen(!open));
top.querySelector(".dim")!.addEventListener("click", () => setOpen(false));
sheet.addEventListener("click", e => {
  const item = (e.target as HTMLElement).closest("a");
  if (item && !e.ctrlKey && !e.metaKey && !e.shiftKey) { setOpen(false); button.focus({ preventScroll: true }); }
});
document.addEventListener("keydown", e => {
  if (e.key !== "Escape" || !open) return;
  e.preventDefault(); // otherwise the page would be left
  setOpen(false);
  button.focus();
}, true);
box.addEventListener("keydown", e => {
  const at = items.indexOf(document.activeElement as HTMLAnchorElement);
  const columns = getComputedStyle(sheet).gridTemplateColumns.split(" ").length;
  const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: at < 0 ? 1 : columns, ArrowUp: -columns }[e.key];
  if (!step) return;
  e.preventDefault();
  setOpen(true);
  if (at + step < 0) button.focus();
  else items[Math.min(items.length - 1, at + step)].focus();
});
box.addEventListener("focusout", e => { if (open && e.relatedTarget && !box.contains(e.relatedTarget as Node)) setOpen(false); });

/** Marks the open tool, or none on the home page */
export function showInMenu(tool: Tool | null) {
  if (open) setOpen(false);
  const info = tool && menuInfoOf(tool);
  button.querySelector(".nvi")!.innerHTML = icon(info ? info.icon : "all");
  button.querySelector(".nvn")!.textContent = info ? info.name : "All tools";
  top.toggleAttribute("data-long", !!info && info.name.length > 12);
  if (tool) top.dataset.tool = tool; else delete top.dataset.tool;
  items.forEach((item, i) => item.toggleAttribute("aria-current", TOOLS[i] === info));
  items.forEach(item => { if (item.hasAttribute("aria-current")) item.setAttribute("aria-current", "page"); });
  words.forEach((word, i) => { word.hidden = TOOLS[i] === info; });
  fit();
}

// Lights
const lights = top.querySelector<HTMLButtonElement>(".th")!;
lights.addEventListener("click", () => look.toggleLights());
const nameLights = () => { lights.querySelector("span")!.textContent = look.theme === "light" ? "Lights off" : "Lights on"; };
look.onChange(nameLights);
nameLights();

window.addEventListener("resize", fit);
void document.fonts.ready.then(fit);
fit();
