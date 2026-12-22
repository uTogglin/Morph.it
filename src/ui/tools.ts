/** The tools of the site: their addresses, names and looks. buildPages.js writes the menu from this list. */
import type { Icon } from "./icons.ts";
import type { ShapeName } from "./shapes.ts";

export type Tool = "convert" | "compress" | "image" | "quick-image" | "speech" | "summarize" | "ocr" | "pdf-editor" | "editor";

export interface ToolInfo {
  tool: Tool;
  /** The address is /#hash */
  hash: string;
  name: string;
  text: string;
  icon: Icon;
  shape: ShapeName;
  colour: string;
}

export const TOOLS: ToolInfo[] = [
  { tool: "convert", hash: "convert", name: "Convert", text: "Change files into 700+ formats", icon: "convert", shape: "star", colour: "var(--acc)" },
  { tool: "compress", hash: "compress", name: "Compress", text: "Make videos smaller", icon: "compress", shape: "six", colour: "#a5b4ff" },
  { tool: "quick-image", hash: "image", name: "Image tools", text: "Remove backgrounds, resize, edit", icon: "image", shape: "picture", colour: "#ff9f91" },
  { tool: "speech", hash: "speech", name: "Text and speech", text: "Read text aloud, or write down speech", icon: "speech", shape: "sound", colour: "#7fe0b6" },
  { tool: "summarize", hash: "summarize", name: "Summarize", text: "Shorten documents and web pages", icon: "sum", shape: "seven", colour: "#e2aef0" },
  { tool: "ocr", hash: "ocr", name: "OCR", text: "Get text out of pictures and scans", icon: "ocr", shape: "soft", colour: "#ff9fc6" },
  { tool: "pdf-editor", hash: "pdf", name: "PDF editor", text: "Edit, sign, redact, merge and sort pages", icon: "pdf", shape: "page", colour: "#e4dcf4" },
  { tool: "editor", hash: "video", name: "Video editor", text: "Tracks, effects, colour and sound", icon: "video", shape: "video", colour: "#8fcaf8" },
];

/** The full image editor has its own address, and counts as Image tools in the menu */
const IMAGE_EDITOR: ToolInfo = { ...TOOLS[2], tool: "image", hash: "image-editor", name: "Image editor" };

export const infoOf = (tool: Tool): ToolInfo => tool === "image" ? IMAGE_EDITOR : TOOLS.find(t => t.tool === tool)!;
export const menuInfoOf = (tool: Tool): ToolInfo => infoOf(tool === "image" ? "quick-image" : tool);
export const toolAt = (hash: string): ToolInfo | undefined => {
  const name = hash.replace(/^#/, "");
  return name === IMAGE_EDITOR.hash ? IMAGE_EDITOR : TOOLS.find(t => t.hash === name);
};
