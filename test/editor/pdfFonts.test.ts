// Fonts of the PDF editor: reading names and encodings, choosing and fitting replacements,
// and writing a page again in another font.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PDFDocument, PDFName, StandardFonts } from "pdf-lib";
import { spaceFont, TrueTypeFont } from "../../src/pdf-embed-font.ts";
import { glyphText, parseToUnicode } from "../../src/pdf-font-read.ts";
import { FontRewriter, fitLine, surveyFonts, type Replacement } from "../../src/pdf-font-replace.ts";
import { glyphFor, nearestStyle, readFontName, similarFonts, type FontChoice, type Letter } from "../../src/pdf-fonts.ts";
import { pageText } from "../../src/pdf-streams.ts";

const font = (weights: number[], italic: boolean): FontChoice => ({ id: "x", family: "X", category: "serif", weights, italic, subsets: ["latin"] });

describe("font names", () => {
  test.each([
    ["ABCDEF+TimesNewRomanPS-BoldItalicMT", "Times New Roman", 700, true],
    ["TimesNewRomanPSMT", "Times New Roman", 400, false],
    ["BAAAAA+Calibri", "Calibri", 400, false],
    ["NimbusRomNo9L-Medi", "Nimbus Roman", 700, false],
    ["OpenSans-SemiBold", "Open Sans", 600, false],
  ])("%s", (raw, family, weight, italic) => {
    const read = readFontName(raw);
    expect([read.family, read.style.weight, read.style.italic, read.use]).toEqual([family, weight, italic, "text"]);
  });
  test("symbols and formulas are not text", () => {
    expect(readFontName("ABCDEF+CMMI10").use).toBe("formulas");
    expect(readFontName("Wingdings-Regular").use).toBe("symbols");
  });
});

describe("encodings", () => {
  test("glyph names", () => {
    expect(["A", "eacute", "uni20AC", "afii10017", "g123"].map(glyphText)).toEqual(["A", "é", "€", "А", undefined]);
  });
  test("ToUnicode tables", () => {
    const table = parseToUnicode("1 beginbfchar <01> <00660069> endbfchar 2 beginbfrange <10> <12> <0041> <20> <21> [<0061> <0062>] endbfrange");
    expect(table).toEqual(new Map([[1, "fi"], [16, "A"], [17, "B"], [18, "C"], [32, "a"], [33, "b"]]));
  });
});

describe("choosing", () => {
  test("a font with the same letter widths comes first", () => {
    const { font: first, exact } = similarFonts("Calibri", "sans-serif")[0];
    expect([first.id, exact]).toEqual(["carlito", true]);
    expect(similarFonts("Times New Roman", "serif")[0].font.id).toBe("tinos");
  });
  test("the nearest style is one that exists", () => {
    expect(nearestStyle(font([400, 700], false), 700, true)).toEqual({ weight: 700, italic: false, exact: false });
    expect(nearestStyle(font([300, 400], true), 700, true)).toEqual({ weight: 400, italic: true, exact: false });
  });
});

describe("fitting a line", () => {
  const length = (words: { width: number; pairs: number }[], fit: NonNullable<ReturnType<typeof fitLine>>) =>
    words.reduce((n, w) => n + w.width * fit.size + w.pairs * fit.letter, 0) + fit.spaces.reduce((a, b) => a + b, 0);
  const words = (width: number) => [{ width, pairs: 5, fixed: false }, { width: width * 0.8, pairs: 4, fixed: false }];
  test.each([3, 3.2, 3.6, 2.8])("words of %d ems end where the old ones did", width => {
    const fit = fitLine(5.65, words(width), [0.25])!;
    expect(Math.abs(length(words(width), fit) - 5.65)).toBeLessThan(0.01);
  });
  test("a line that already fits stays as it is", () => {
    const fit = fitLine(5.65, words(3), [0.25])!;
    expect(fit.size).toBeCloseTo(1, 3);
    expect(fit.letter).toBeCloseTo(0, 3);
  });
});

test("a font with only a space has its width", () => {
  const space = new TrueTypeFont(spaceFont(226), true);
  expect([...space.glyphs]).toEqual([[32, 1]]);
  expect(space.width(1)).toBe(226);
});

test("a page is written again in another font, as text", async () => {
  const made = await PDFDocument.create();
  made.addPage([300, 200]).drawText("Hello there", { x: 20, y: 100, size: 12, font: await made.embedFont(StandardFonts.TimesRoman) });
  const doc = await PDFDocument.load(await made.save()), page = doc.getPage(0);
  const survey = await surveyFonts(doc);
  expect(survey.families.length).toBe(1);

  const file = new URL("../../node_modules/pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf", import.meta.url);
  const sans = new TrueTypeFont(new Uint8Array(readFileSync(fileURLToPath(file))));
  const letters = new Map<string, Letter>([..."Helo thr"].map(c => [c, { font: sans, glyph: glyphFor(sans, c)!, key: "Test|400" }]));
  const [family] = survey.families;
  const replacement: Replacement = { font: font([400], false), faces: new Map([["400-false", { letters, scale: 1 }]]), missing: new Map(), substitutes: [] };
  const rewriter = new FontRewriter(doc);
  expect(rewriter.page(page, new Map([[family.key, replacement]]))).toBe(true);
  rewriter.finish();
  expect(rewriter.count.changed).toBe(10);
  expect(rewriter.count.kept).toBe(0);

  const again = await PDFDocument.load(await doc.save());
  const after = await surveyFonts(again);
  expect(after.families.map(f => [...f.pages.values()])).toEqual([[10]]);
  expect(after.families[0].key).not.toBe(family.key);
  // Nothing covers the page
  expect(pageText(again.getPage(0))).not.toMatch(/\bre\b/);
  expect(again.getPage(0).node.Resources()!.has(PDFName.of("Font"))).toBe(true);
});
