/**
 * Shows one page at a time and loads its code and css when it is opened for the first time.
 *
 *   openTool("compress", { files })   open a tool, with files to start with if there are any
 *   goHome()
 *   <a href="#compress">              does the same as openTool; every tool has its own address (ui/tools.ts)
 *
 * Each src/pages/<page>/index.ts exports `page` (see Page below).
 */
import { note } from "../ui/kit.ts";
import { showInMenu } from "../ui/nav.ts";
import { infoOf, toolAt, type Tool } from "../ui/tools.ts";
import { state } from "./state.ts";

export interface Page {
  /** The page is on screen again, or for the first time */
  show?(): void;
  /** The page is about to be left: stop sounds, forget what should not stay */
  hide?(): void;
  /** False if the person wants to stay, e.g. because of changes that are not saved */
  mayLeave?(): boolean;
  /** Files from another tool, dropped beside the page's own drop area, or pasted */
  addFiles?(files: File[]): void;
  /** Escape was pressed. True if it closed something; otherwise it goes to the home page. */
  escape?(): boolean;
}

const PAGES: Record<Tool, [section: string, load: () => Promise<{ page: Page }>]> = {
  convert: ["convert-page", () => import("../pages/convert/index.ts")],
  compress: ["compress-page", () => import("../pages/compress/index.ts")],
  "quick-image": ["quick-image-page", () => import("../pages/image/index.ts")],
  image: ["image-page", () => import("../pages/image-editor/index.ts")],
  speech: ["speech-page", () => import("../pages/speech/index.ts")],
  summarize: ["summarize-page", () => import("../pages/summarize/index.ts")],
  ocr: ["ocr-page", () => import("../pages/ocr/index.ts")],
  "pdf-editor": ["pdf-editor-page", () => import("../pages/pdf/index.ts")],
  editor: ["editor-page", () => import("../pages/video/index.ts")],
};

const homePage = document.getElementById("home-page")!;
const sectionOf = (tool: Tool | null) => tool ? document.getElementById(PAGES[tool][0])! : homePage;
/** The pages whose code is there */
const loaded = new Map<Tool, Page>();
const homeListeners = new Set<(shown: boolean) => void>();

/** For the home page, which has no module of its own here: runs with true when it is shown, false when it is left */
export function onHome(listener: (shown: boolean) => void) {
  homeListeners.add(listener);
  listener(state.activeTool === null);
}

const addressOf = (tool: Tool | null) => tool ? `#${infoOf(tool).hash}` : location.pathname + location.search;
const isAt = (tool: Tool | null) => (toolAt(location.hash)?.tool ?? null) === tool;

/** False if the open page doesn't want to be left */
function change(tool: Tool | null): boolean {
  const from = state.activeTool;
  if (from === tool && !sectionOf(tool).classList.contains("hidden")) return true;
  const page = from && loaded.get(from);
  if (page) {
    if (page.mayLeave?.() === false) return false;
    page.hide?.();
  }
  sectionOf(from).classList.add("hidden");
  waiting?.remove();
  waiting = null;
  state.activeTool = tool;
  if (tool) document.body.dataset.tool = tool;
  else delete document.body.dataset.tool;
  document.title = tool ? `${infoOf(tool).name} · Morph.it` : "Morph.it, free file tools";
  showInMenu(tool);
  const section = sectionOf(tool);
  section.classList.remove("hidden");
  section.classList.remove("enter");
  void section.offsetWidth; // starts the animation again
  section.classList.add("enter");
  window.scrollTo(0, 0);
  for (const listener of homeListeners) listener(tool === null);
  return true;
}

/** Shown in place of a page whose code is on its way, or didn't arrive */
let waiting: HTMLElement | null = null;

async function load(tool: Tool): Promise<Page | null> {
  const section = sectionOf(tool);
  const existing = loaded.get(tool);
  if (existing) return existing;
  section.classList.add("loading");
  const isOpen = () => state.activeTool === tool;
  const wait = (content: string | HTMLElement) => {
    waiting?.remove();
    waiting = document.createElement("div");
    waiting.id = "page-loading";
    waiting.append(content);
    section.before(waiting);
  };
  const slow = setTimeout(() => { if (isOpen()) wait(`Opening ${infoOf(tool).name}…`); }, 400);
  try {
    const { page } = await PAGES[tool][1]();
    loaded.set(tool, page);
    section.classList.remove("loading");
    if (isOpen()) { waiting?.remove(); waiting = null; }
    return page;
  } catch (error) {
    console.error(`[${tool}] could not be opened:`, error);
    // Vite's notice about files that are gone is in load-errors.ts
    if (isOpen()) wait(note(`${infoOf(tool).name} could not be loaded.`, { bad: true, action: ["Try again", () => void openTool(tool)] }));
    return null;
  } finally {
    clearTimeout(slow);
  }
}

/** Opens a tool. False if the open page was not left. */
export async function openTool(tool: Tool, { files }: { files?: File[] } = {}): Promise<boolean> {
  const fresh = state.activeTool !== tool;
  if (!change(tool)) return false;
  if (!isAt(tool)) history.pushState(null, "", addressOf(tool));
  const page = await load(tool);
  if (!page || state.activeTool !== tool) return true;
  if (fresh || !shown.has(tool)) { shown.add(tool); page.show?.(); }
  if (files?.length) page.addFiles?.(files);
  return true;
}
const shown = new Set<Tool>();

export function goHome(): boolean {
  if (!change(null)) return false;
  if (location.hash) history.pushState(null, "", addressOf(null));
  return true;
}

// ── Addresses ──
function followAddress() {
  const tool = toolAt(location.hash)?.tool ?? null;
  if (tool === state.activeTool && loaded.has(tool!)) return;
  // The page wants to stay, so its address comes back
  const refused = () => history.replaceState(null, "", addressOf(state.activeTool));
  if (tool) void openTool(tool).then(left => { if (!left) refused(); });
  else if (!change(null)) refused();
}
window.addEventListener("hashchange", followAddress);
// The name of the site leads home without loading everything again
document.querySelector(".word")!.addEventListener("click", e => {
  const { ctrlKey, metaKey, shiftKey } = e as MouseEvent;
  if (ctrlKey || metaKey || shiftKey) return;
  e.preventDefault();
  goHome();
});
followAddress();
document.documentElement.classList.remove("at-tool");

// ── Files dropped or pasted anywhere ──
function takeFiles(files: File[]) {
  if (!state.activeTool) void openTool("convert", { files });
  else loaded.get(state.activeTool)?.addFiles?.(files);
}
const hasFiles = (e: DragEvent) => e.dataTransfer?.types.includes("Files");
window.addEventListener("dragover", e => { if (hasFiles(e)) e.preventDefault(); });
window.addEventListener("drop", e => {
  if (!hasFiles(e) || e.defaultPrevented) return;
  e.preventDefault();
  const files = [...e.dataTransfer!.files];
  if (files.length) takeFiles(files);
});

/** The files in the clipboard. Pictures that are all called "image.png" get the time as their name. */
export function getClipboardFiles(e: ClipboardEvent): File[] {
  const files = [...e.clipboardData?.items ?? []].filter(i => i.kind === "file").map(i => i.getAsFile()).filter(f => f !== null);
  return (files.length ? files : [...e.clipboardData?.files ?? []]).map(f => {
    const ending = /^image\.(\w+)$/.exec(f.name)?.[1];
    if (!ending) return f;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    return new File([f], `clipboard-${stamp}.${ending}`, { type: f.type, lastModified: f.lastModified });
  });
}
window.addEventListener("paste", e => {
  if (e.defaultPrevented) return;
  // Text goes into the field that is being typed in
  const active = document.activeElement as HTMLElement | null;
  if (active && (/^(INPUT|TEXTAREA)$/.test(active.tagName) || active.isContentEditable)) return;
  const files = getClipboardFiles(e);
  if (!files.length) return;
  e.preventDefault();
  takeFiles(files);
});

// ── Escape: what is open on the page first, then back to the home page ──
window.addEventListener("keydown", e => {
  if (e.key !== "Escape" || e.defaultPrevented || !state.activeTool) return;
  if (document.getElementById("popup")!.style.display === "block") return;
  if (!loaded.get(state.activeTool)?.escape?.()) goHome();
});
