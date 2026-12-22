import CommonFormats from "../src/CommonFormats.ts";
import { TraversionGraph } from "../src/TraversionGraph.ts";
import { ConvertPathNode, type FileFormat } from "../src/FormatHandler.ts";
import { getBrokenFileReason, needsIntactFile } from "../src/utils/broken-file.ts";
import { RouteAttempts } from "../src/utils/route-attempts.ts";
import { MockedHandler } from "./MockedHandler.ts";
import { expect, test } from "bun:test";

const png = CommonFormats.PNG.supported("png", true, true, true);
const text = CommonFormats.TEXT.supported("text", true, true, true);
const file = (name: string, bytes: number[]) => ({ name, bytes: new Uint8Array(bytes) });

test('only clearly damaged or empty files are reported\n', () => {
  const header = [0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, ...new Array(17).fill(0)];
  expect(getBrokenFileReason([file("a.png", [])], png)).toBe("a.png is empty.");
  expect(getBrokenFileReason([file("a.png", new Array(100).fill(7))], png)).toContain("a.png is damaged");
  expect(getBrokenFileReason([file("a.png", [...header, 0, 0, 0, 1, 0x49, 0x44, 0x41, 0x54, 0])], png)).toBeNull();
  // A JPEG with the wrong extension
  expect(getBrokenFileReason([file("a.png", [0xff, 0xd8, 0xff, 0xe0, ...new Array(20).fill(0)])], png)).toBeNull();
  // An empty text makes a blank page
  expect(needsIntactFile(png)).toBe(true);
  expect(needsIntactFile(text)).toBe(false);
});

test('kept results are copies\n', () => {
  const attempts = new RouteAttempts();
  const result = [file("a.png", [1, 2, 3])];
  attempts.keep("steps", result);
  result[0].bytes[0] = 9;
  attempts.resultOf("steps")![0].bytes[1] = 9;
  expect([...attempts.resultOf("steps")![0].bytes]).toEqual([1, 2, 3]);
  expect(attempts.resultOf("other")).toBeNull();
});

test('a search without a possible route ends early\n', async () => {
  // Every format leads to every other one, except to the wanted one, which nothing makes
  const formats: FileFormat[] = Array.from({ length: 60 }, (_, i) => ({ ...png, format: `f${i}`, mime: `image/f${i}` }));
  const wanted: FileFormat = { ...png, format: "wanted", mime: "image/wanted", to: false };
  const handler = new MockedHandler("many", [...formats, wanted], true);
  const graph = new TraversionGraph();
  graph.init(new Map([["many", [...formats, wanted]]]), [handler]);
  let steps = 0;
  graph.addPathEventListener(() => { steps++; });
  for await (const _path of graph.searchPath(new ConvertPathNode(handler, formats[0]), new ConvertPathNode(handler, wanted))) {
    throw new Error("There is no route");
  }
  expect(steps).toBeLessThan(300);
});
