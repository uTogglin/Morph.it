import type { Font, Glyph, Path } from "opentype.js";
import type { FileData, FileFormat, FormatHandler } from "../FormatHandler.ts";
import { getBaseName, exactBuffer } from "../utils/file-utils.ts";
import CommonFormats from 'src/CommonFormats.ts';

// Loaded with the first file
let opentype: typeof import("opentype.js");
let SVGPathData: typeof import("svg-pathdata").SVGPathData;

function escapeHtml(str: string) {
  const map = new Map<string, string>();
  map.set("&", "&amp;");
  map.set("<", "&lt;");
  map.set(">", "&gt;");
  map.set("\"", "&quot;");
  map.set("'", "&apos;");
  map.set("\n", "&#x0A;");
  return str.replace(/[&<>"'\n]/g, match => map.get(match)!);
}

const DEMO_FONT_SIZE = 32;
const DEMO_LINES = [
  { text: "The quick brown fox jumps over the lazy dog.", y: 32 },
  { text: "ABCDEFGHIJKLMNOPQRSTUVWXYZ abcdefghijklmnopqrstuvwxyz", y: 96 },
  { text: "0123456789 !@#$%^&*() -=_+[]{};':\",./<>?\\|`~", y: 144 },
];

/** opentype.js 2 keeps the names per platform */
function fontName(font: Font, key: "fontFamily" | "fullName"): string {
  const names = font.names as any;
  for (const group of [names.windows, names.macintosh, names.unicode, names]) {
    const name = group?.[key];
    if (name) return name.en || Object.values(name)[0] as string;
  }
  return "ConvertedFont";
}

function parseFont(bytes: Uint8Array): Font {
  try {
    return opentype.parse(exactBuffer(bytes));
  } catch (e) {
    // It can't read every colour table (Segoe UI Emoji, for one). Only the shapes matter here, so hide those.
    const copy = bytes.slice();
    const tableCount = copy[4] << 8 | copy[5];
    let hidden = false;
    for (let offset = 12; offset < 12 + tableCount * 16 && offset + 16 <= copy.length; offset += 16) {
      const tag = String.fromCharCode(...copy.subarray(offset, offset + 4));
      if (tag !== "COLR" && tag !== "CPAL") continue;
      copy[offset] = 0x78; // "x"
      hidden = true;
    }
    if (!hidden) throw e;
    return opentype.parse(copy.buffer);
  }
}

function sfntToSvg(inputFile: FileData, encoder: TextEncoder) {
  const font = parseFont(inputFile.bytes);
  const unitsPerEm = font.unitsPerEm;
  const family = escapeHtml(fontName(font, "fontFamily"));

  const glyphElements: string[] = [];

  // Second line of the demo text is the longest, calculating width of the image based on it
  let alphabetStringWidth = 0;

  for (let i = 0; i < font.glyphs.length; i++) {
    const glyph = font.glyphs.get(i);
    if (!glyph || !glyph.unicode)
      continue;

    const path = glyph.getPath(0, 0, unitsPerEm);
    // flip Y axis, since svg fonts use a different coordinate system than ttf/otf
    path.commands.forEach(cmd => {
      if ("y" in cmd)
        cmd.y = -cmd.y;
      if ("y1" in cmd)
        cmd.y1 = -cmd.y1;
      if ("y2" in cmd)
        cmd.y2 = -cmd.y2;
    });
    const d = path.toPathData(5);
    glyphElements.push(`<glyph unicode="${escapeHtml(String.fromCodePoint(glyph.unicode))}" glyph-name="${glyph.name || ""}" horiz-adv-x="${glyph.advanceWidth}" d="${d}"/>`);

    // alphabetStringWidth = width of "ABCDEFGHIJKLMNOPQRSTUVWXYZ abcdefghijklmnopqrstuvwxyz"
    if (glyph.unicode === 32 || glyph.unicode >= 65 && glyph.unicode <= 90 || glyph.unicode >= 97 && glyph.unicode <= 122) {
      alphabetStringWidth += glyph.advanceWidth ? glyph.advanceWidth : unitsPerEm;
    }
  }

  // Browsers can't show SVG fonts, so the demo text is drawn as outlines
  const demoPaths = DEMO_LINES.map(({ y, text }) => {
    let x = DEMO_FONT_SIZE;
    const parts: string[] = [];
    for (const char of text) {
      const glyph = font.charToGlyph(char);
      parts.push(glyph.getPath(x, y, DEMO_FONT_SIZE).toPathData(3));
      x += (glyph.advanceWidth || 0) / unitsPerEm * DEMO_FONT_SIZE;
    }
    return `<path d="${parts.join("")}" fill="black"/>`;
  });

  // write svg font data & give a little demonstration of the font so that the SVG image isnt empty (and thus can [kind-of] be converted to things such as png, jpeg, etc)
  const svgFont = `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.ceil((alphabetStringWidth / unitsPerEm + 2) * DEMO_FONT_SIZE)}" height="160">
  <defs>
    <font id="${escapeHtml(fontName(font, "fullName"))}"
        horiz-adv-x="${unitsPerEm}">
      <font-face
          font-family="${family}"
          style-name="Regular"
          units-per-em="${unitsPerEm}"
          ascent="${font.ascender}"
          descent="${font.descender}"
      />
      ${glyphElements.join("\n")}
    </font>
  </defs>

  ${demoPaths.join("\n  ")}
</svg>`;
      
  const name = getBaseName(inputFile.name) + ".svg";
  const bytes = encoder.encode(svgFont);

  return { bytes, name };
}

function svgPathToOpenTypePath(d: string): Path {
  const path = new opentype.Path();

  const commands = new SVGPathData(d).toAbs().commands;

  for (const cmd of commands) {
    switch (cmd.type) {
      case SVGPathData.MOVE_TO:
        path.moveTo(cmd.x, cmd.y);
        break;

      case SVGPathData.LINE_TO:
        path.lineTo(cmd.x, cmd.y);
        break;

      case SVGPathData.CURVE_TO:
        path.curveTo(cmd.x1, cmd.y1, cmd.x2, cmd.y2, cmd.x, cmd.y);
        break;

      case SVGPathData.QUAD_TO:
        path.quadraticCurveTo(cmd.x1, cmd.y1, cmd.x, cmd.y);
        break;

      case SVGPathData.CLOSE_PATH:
        path.close();
        break;
    }
  }

  return path;
}

function svgToOtf(inputFile: FileData, decoder: TextDecoder) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(decoder.decode(inputFile.bytes), "image/svg+xml");

  const fontFace = doc.querySelector("font-face");
  const fontEl = doc.querySelector("font");

  if (!fontFace || !fontEl)
    throw new Error("Invalid SVG font format");

  const unitsPerEm = Number(fontFace.getAttribute("units-per-em")) || 1000;
  const ascent = Number(fontFace.getAttribute("ascent")) || 800;
  const descent = Number(fontFace.getAttribute("descent")) || -200;

  const glyphNodes = Array.from(doc.querySelectorAll("glyph"));

  const glyphs: Glyph[] = [];

  glyphs.push(
    new opentype.Glyph({
      name: ".notdef",
      unicode: undefined,
      advanceWidth: unitsPerEm / 2,
      path: new opentype.Path()
    })
  );

  for (const node of glyphNodes) {
    const unicodeAttr = node.getAttribute("unicode");
    const d = node.getAttribute("d");

    if (!unicodeAttr || !d)
      continue;

    const unicode = unicodeAttr.codePointAt(0);
    if (!unicode)
      continue;

    const advanceWidth =
      Number(node.getAttribute("horiz-adv-x")) || unitsPerEm;

    const path = svgPathToOpenTypePath(d);
    const glyphName = node.getAttribute("glyph-name");

    glyphs.push(
      new opentype.Glyph({
        name: glyphName || `uni${unicode.toString(16).toUpperCase()}`,
        unicode,
        advanceWidth,
        path
      })
    );
  }

  const font = new opentype.Font({
    familyName: fontFace.getAttribute("font-family") || "ConvertedFont",
    styleName: fontFace.getAttribute("style-name") || "Regular",
    unitsPerEm,
    ascender: ascent,
    descender: descent,
    glyphs
  });

  const bytes = new Uint8Array(font.toArrayBuffer());
  const name = getBaseName(inputFile.name) + ".otf";

  return { bytes, name };
}

function fontToOtfBytes(font: Font): Uint8Array {
  try {
    return new Uint8Array(font.toArrayBuffer());
  } catch (e) {
    // opentype.js can't write every kind of glyph substitution, so go without
    if (!font.tables.gsub) throw e;
    delete font.tables.gsub;
    return new Uint8Array(font.toArrayBuffer());
  }
}

// opentype.js only supports writing CFF (OTF)
// this hangs on some woff2 font files; for some reason, opentype.js thinks that the tables array is massive (>200k items) when dealing with certain files
// to replicate, use DroidSansFallback.woff2 (found at https://github.com/GodotEngine/Godot/tree/master/thirdparty/fonts/DroidSansFallback.woff2) as input and select OTF as file output type
function sfntToOtf(inputFile: FileData) {
  const font = parseFont(inputFile.bytes);
  const bytes = fontToOtfBytes(font);
  const name = getBaseName(inputFile.name) + ".otf";

  return { bytes, name };
}

async function sfntToWoff2(inputFile: FileData): Promise<FileData> {
  // TTF and OTF only need compressing, which keeps every table intact
  const isWoff = String.fromCharCode(...inputFile.bytes.subarray(0, 4)) === "wOFF";
  const sfnt = isWoff
    ? fontToOtfBytes(parseFont(inputFile.bytes))
    : inputFile.bytes;

  const { compress } = await import("woff2-encoder");
  const bytes = await compress(sfnt);

  const name = getBaseName(inputFile.name) + ".woff2";

  return { bytes, name };
}

async function normalizeToSfnt(inputFile: FileData, inputFormat: FileFormat, decoder: TextDecoder): Promise<Uint8Array> {
  if (inputFormat.internal === "woff2")
    return await (await import("woff2-encoder")).decompress(inputFile.bytes);
  else if (inputFormat.internal === "svg")
    return svgToOtf(inputFile, decoder).bytes;

  return inputFile.bytes;
}

class fontHandler implements FormatHandler {

  public name: string = "font";
  public supportedFormats?: FileFormat[];
  public ready: boolean = false;

  async init() {
    this.supportedFormats = [
      CommonFormats.TTF.builder("ttf").allowFrom().markLossless(),
      CommonFormats.OTF.builder("otf").allowFrom().allowTo().markLossless(),
      CommonFormats.WOFF.builder("woff").allowFrom().markLossless(),
      CommonFormats.WOFF2.builder("woff2").allowFrom().allowTo().markLossless(),
      CommonFormats.SVG.builder("svg").allowFrom().allowTo() // svg fonts lose a lot of font metadata, since they only convert the glyphs, so we can't mark it as lossless
    ];
    this.ready = true;
  }

  async doConvert(
    inputFiles: FileData[],
    inputFormat: FileFormat,
    outputFormat: FileFormat
  ): Promise<FileData[]> {
    if (outputFormat.internal !== "svg" && outputFormat.internal !== "otf" && outputFormat.internal !== "woff2") throw new Error("Invalid output format.");

    [opentype, { SVGPathData }] = await Promise.all([import("opentype.js"), import("svg-pathdata")]);

    const outputFiles: FileData[] = [];
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    for (const inputFile of inputFiles) {
      const nFile = { ...inputFile, bytes: await normalizeToSfnt(inputFile, inputFormat, decoder) };

      if (outputFormat.internal == "svg")
        outputFiles.push(sfntToSvg(nFile, encoder));
      else if (outputFormat.internal == "otf")
        outputFiles.push(sfntToOtf(nFile));
      else if (outputFormat.internal == "woff2")
        outputFiles.push(await sfntToWoff2(nFile));
    }
    return outputFiles;
  }
}

export default fontHandler;
