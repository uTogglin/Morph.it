import CommonFormats from "src/CommonFormats.ts";
import type { FileData, FileFormat, FormatHandler } from "../FormatHandler.ts";
import { decode, encode, fromBase64, toBase64 } from "../utils/file-utils.ts";

export const TYPST_PAGEBREAK_MARKER = "CONVERTTYPSTPAGEBREAKTOKEN";
export const TYPST_ASSET_MANIFEST_START = "// convert-assets-start";
export const TYPST_ASSET_MANIFEST_END = "// convert-assets-end";

export function normalizeTypstAssetPaths(
  typstContent: string,
  shadowFiles: Record<string, Uint8Array>,
): string {
  const availablePaths = new Map<string, string>();

  for (const path of Object.keys(shadowFiles)) {
    const normalized = path
      .replace(/\\/gu, "/")
      .replace(/^\/+/u, "")
      .replace(/^\.\/+/u, "")
      .replace(/^(?:\.\.\/)+/u, "");
    availablePaths.set(normalized, path);
  }

  return typstContent.replace(/(["'])([^"'\\\n]+)\1/gu, (match, quote, candidatePath) => {
    const normalized = candidatePath
      .replace(/\\/gu, "/")
      .replace(/^\/+/u, "")
      .replace(/^\.\/+/u, "")
      .replace(/^(?:\.\.\/)+/u, "");
    const canonicalPath = availablePaths.get(normalized);
    if (!canonicalPath) return match;
    return `${quote}${canonicalPath}${quote}`;
  });
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function parseStyleAttribute(style: string): Map<string, string> {
  const entries = new Map<string, string>();

  for (const declaration of style.split(";")) {
    const separatorIndex = declaration.indexOf(":");
    if (separatorIndex === -1) continue;

    const property = declaration.slice(0, separatorIndex).trim().toLowerCase();
    const value = declaration.slice(separatorIndex + 1).trim();
    if (!property || !value) continue;

    entries.set(property, value);
  }

  return entries;
}

function hasPageBreakValue(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "page" || normalized === "always";
}

function elementHasMeaningfulContent(element: Element): boolean {
  if (element.children.length > 0) return true;
  if ((element.textContent || "").trim().length > 0) return true;

  return ["img", "svg", "table", "hr", "video", "audio", "canvas", "iframe"].includes(
    element.tagName.toLowerCase(),
  );
}

function shouldInsertPageBreakBefore(element: Element): boolean {
  const classList = element.classList;
  if (classList.contains("__page") || classList.contains("epub-section")) return true;

  const styles = parseStyleAttribute(element.getAttribute("style") || "");
  return (
    hasPageBreakValue(styles.get("break-before")) ||
    hasPageBreakValue(styles.get("page-break-before"))
  );
}

function shouldInsertPageBreakAfter(element: Element): boolean {
  const styles = parseStyleAttribute(element.getAttribute("style") || "");
  return (
    hasPageBreakValue(styles.get("break-after")) ||
    hasPageBreakValue(styles.get("page-break-after"))
  );
}

function createPageBreakMarker(document: Document): HTMLParagraphElement {
  const marker = document.createElement("p");
  marker.setAttribute("data-typst-pagebreak-marker", "true");
  marker.textContent = TYPST_PAGEBREAK_MARKER;
  return marker;
}

function appendTypstAttribute(element: Element, name: string, value: string | undefined) {
  if (!value || element.hasAttribute(name)) return;
  element.setAttribute(name, value);
}

function promoteImageDimensions(element: Element, styles: Map<string, string>) {
  if (element.tagName.toLowerCase() !== "img") return;

  const width = styles.get("width") || styles.get("max-width");
  const height = styles.get("height") || styles.get("max-height");

  if (width && !element.getAttribute("width")) {
    element.setAttribute("width", width);
  }
  if (height && !element.getAttribute("height")) {
    element.setAttribute("height", height);
  }
}

function applyTypstStyleHints(element: Element) {
  const style = element.getAttribute("style");
  if (!style) return;

  const styles = parseStyleAttribute(style);
  if (styles.size === 0) return;

  const tagName = element.tagName.toLowerCase();
  const inlineTextContainer = ["span", "a", "code", "kbd", "mark", "small", "sub", "sup"].includes(
    tagName,
  );
  const blockContainer = [
    "div",
    "p",
    "section",
    "article",
    "blockquote",
    "pre",
    "figure",
    "table",
    "td",
    "th",
  ].includes(tagName);

  if (inlineTextContainer) {
    appendTypstAttribute(element, "typst:text:fill", styles.get("color"));
    appendTypstAttribute(element, "typst:text:size", styles.get("font-size"));
    appendTypstAttribute(element, "typst:text:font", styles.get("font-family"));
  }

  if (blockContainer) {
    appendTypstAttribute(
      element,
      "typst:fill",
      styles.get("background") || styles.get("background-color"),
    );
    appendTypstAttribute(element, "typst:inset", styles.get("padding"));
    appendTypstAttribute(element, "typst:stroke", styles.get("border"));

    if (
      styles.get("break-inside")?.toLowerCase() === "avoid" ||
      styles.get("page-break-inside")?.toLowerCase() === "avoid"
    ) {
      appendTypstAttribute(element, "typst:breakable", "false");
    }
  }

  promoteImageDimensions(element, styles);
}

export function preprocessHtmlForTypst(htmlContent: string): string {
  if (typeof DOMParser === "undefined") return htmlContent;

  const document = new DOMParser().parseFromString(htmlContent, "text/html");
  const elements = Array.from(document.body.querySelectorAll("*"));
  let sawMeaningfulContent = false;

  for (const element of elements) {
    if (
      shouldInsertPageBreakBefore(element) &&
      sawMeaningfulContent &&
      element.previousElementSibling?.getAttribute("data-typst-pagebreak-marker") !== "true"
    ) {
      element.before(createPageBreakMarker(document));
    }

    applyTypstStyleHints(element);

    if (elementHasMeaningfulContent(element)) {
      sawMeaningfulContent = true;
    }

    if (
      shouldInsertPageBreakAfter(element) &&
      element.nextElementSibling?.getAttribute("data-typst-pagebreak-marker") !== "true"
    ) {
      element.after(createPageBreakMarker(document));
    }
  }

  return "<!DOCTYPE html>\n" + document.documentElement.outerHTML;
}

export function postprocessTypstFromPandoc(typstContent: string): string {
  const escaped = escapeRegExp(TYPST_PAGEBREAK_MARKER);

  return typstContent.replace(
    new RegExp(`^.*${escaped}.*$`, "gmu"),
    // Typst rejects page breaks inside containers; col breaks are valid here.
    "#colbreak(weak: true)",
  );
}

export async function collectTypstAssetFiles(
  files: Record<string, any>,
  excludedPaths: string[] = [],
): Promise<Record<string, Uint8Array>> {
  const bundledAssets: Record<string, Uint8Array> = {};
  const excluded = new Set(["stdin", "stdout", "stderr", "warnings", "output", ...excludedPaths]);

  for (const [path, file] of Object.entries(files)) {
    if (excluded.has(path)) continue;
    if (!(file instanceof Blob)) continue;

    bundledAssets[path] = new Uint8Array(await file.arrayBuffer());
  }

  return bundledAssets;
}

export async function bundleTypstAssets(
  typstContent: string,
  files: Record<string, any>,
  excludedPaths: string[] = [],
): Promise<string> {
  const shadowFiles = await collectTypstAssetFiles(files, excludedPaths);
  const assetPaths = Object.keys(shadowFiles);

  if (assetPaths.length === 0) return typstContent;
  const bundledAssets = Object.fromEntries(
    Object.entries(shadowFiles).map(([path, bytes]) => [path, toBase64(bytes)]),
  );

  return [
    TYPST_ASSET_MANIFEST_START,
    `// ${JSON.stringify(bundledAssets)}`,
    TYPST_ASSET_MANIFEST_END,
    "",
    typstContent,
  ].join("\n");
}

export function unpackTypstAssets(mainContent: string): {
  mainContent: string;
  shadowFiles: Record<string, Uint8Array>;
} {
  if (!mainContent.startsWith(TYPST_ASSET_MANIFEST_START)) {
    return { mainContent, shadowFiles: {} };
  }

  const newline = "\n";
  const manifestEndOffset = mainContent.indexOf(TYPST_ASSET_MANIFEST_END);
  if (manifestEndOffset === -1) {
    return { mainContent, shadowFiles: {} };
  }

  const manifestLineStart = TYPST_ASSET_MANIFEST_START.length + newline.length;
  const manifestRaw = mainContent
    .slice(manifestLineStart, manifestEndOffset)
    .trim()
    .replace(/^\/\/\s?/u, "");
  const remainderStart = manifestEndOffset + TYPST_ASSET_MANIFEST_END.length;
  const strippedContent = mainContent.slice(remainderStart).replace(/^\s+/u, "");

  if (!manifestRaw) {
    return { mainContent: strippedContent, shadowFiles: {} };
  }

  const parsedManifest: Record<string, string> = JSON.parse(manifestRaw);
  const shadowFiles = Object.fromEntries(
    Object.entries(parsedManifest).map(([path, base64]) => [path, fromBase64(base64)]),
  );

  return {
    mainContent: strippedContent,
    shadowFiles,
  };
}

class TypstHandler implements FormatHandler {
  public name: string = "typst";
  public ready: boolean = false;

  public supportedFormats: FileFormat[] = [
    CommonFormats.TYPST.supported("typst", true, false, true),
    CommonFormats.PDF.supported("pdf", false, true),
    CommonFormats.SVG.supported("svg", false, true),
  ];

  private $typst?: any;

  async init() {
    const { $typst } = await import(
      "@myriaddreamin/typst.ts/dist/esm/contrib/snippet.mjs"
    );

    $typst.setCompilerInitOptions({
      getModule: () =>
        `${import.meta.env.BASE_URL}wasm/typst_ts_web_compiler_bg.wasm`,
    });
    $typst.setRendererInitOptions({
      getModule: () =>
        `${import.meta.env.BASE_URL}wasm/typst_ts_renderer_bg.wasm`,
    });

    this.$typst = $typst;
    this.ready = true;
  }

  async doConvert(
    inputFiles: FileData[],
    _inputFormat: FileFormat,
    outputFormat: FileFormat,
  ): Promise<FileData[]> {
    if (!this.ready || !this.$typst) throw new Error("Handler not initialized.");

    const outputFiles: FileData[] = [];

    for (const file of inputFiles) {
      // Pictures that Pandoc took out of the document travel inside the Typst file
      const { mainContent, shadowFiles } = unpackTypstAssets(decode(file.bytes));
      await this.$typst.resetShadow();
      for (const [path, bytes] of Object.entries(shadowFiles)) {
        await this.$typst.mapShadow(`/${path.replace(/\\/gu, "/").replace(/^\/+/u, "")}`, bytes);
      }
      await this.$typst.mapShadow("/main.typ", encode(mainContent));
      const source = { mainFilePath: "/main.typ", root: "/" };
      const baseName = file.name.replace(/\.[^.]+$/u, "");

      if (outputFormat.internal === "pdf") {
        const pdfData = await this.$typst.pdf(source);
        if (!pdfData) throw new Error("Typst compilation to PDF failed.");
        outputFiles.push({
          name: `${baseName}.pdf`,
          bytes: new Uint8Array(pdfData),
        });
      } else if (outputFormat.internal === "svg") {
        // Leave out the interactive viewer script: its unescaped "&&" is invalid XML
        const svgString = await this.$typst.svg({
          ...source,
          data_selection: { body: true, defs: true, css: true, js: false },
        });
        outputFiles.push({
          name: `${baseName}.svg`,
          bytes: new TextEncoder().encode(svgString),
        });
      }
    }

    return outputFiles;
  }
}

export default TypstHandler;
