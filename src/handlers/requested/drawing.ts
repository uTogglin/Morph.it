import CommonFormats from "src/CommonFormats.ts";
import { drawingToSVG, scanDXF } from "./drawingSvg.ts";
import { decodeText, defineHandler, format, latin1, result } from "./util.ts";

/** AutoCAD drawings, read with LibreDWG (upstream request #491). */

let library: Promise<any> | undefined;
function load() {
  library ??= (async () => {
    const [{ LibreDwg, createModule }, { default: url }] = await Promise.all([
      import("@mlightcad/libredwg-web"),
      import("../../../node_modules/@mlightcad/libredwg-web/wasm/libredwg-web.wasm?url")
    ]);
    return LibreDwg.createByWasmInstance(await (createModule as any)({ locateFile: () => url, print() {}, printErr() {} }));
  })();
  library.catch(() => { library = undefined; });
  return library;
}

export default defineHandler("libredwg", [
  format("AutoCAD Drawing", "dwg", "dwg", "image/vnd.dwg", ["vector", "image"], "from"),
  format("Drawing Exchange Format", "dxf", "dxf", "image/vnd.dxf", ["vector", "image"], "both"),
  CommonFormats.SVG.builder("svg").allowTo()
], async (file, input, output) => {
  if (input.internal === output.internal) return file;
  const dwg = input.internal === "dwg";
  if (dwg && !/^AC1\d\d\d|^AC[12]\.\d/.test(latin1(file.bytes.subarray(0, 6)))) throw new Error("This is not a DWG drawing.");
  if (!dwg && !/^AutoCAD Binary DXF/.test(latin1(file.bytes.subarray(0, 18))) && !/^\s*(999\s[^\n]*\n\s*)*0\s+SECTION/.test(decodeText(file.bytes.subarray(0, 2048)))) throw new Error("This is not a DXF drawing.");
  const cad = await load(), data = file.bytes.slice().buffer;
  try {
    if (output.internal === "dxf") {
      const dxf = cad.dwg_write_dxf(data) as Uint8Array | null;
      if (!dxf?.length) throw new Error("damaged");
      return result(file, output, dxf.slice());
    }
    const drawing = cad.dwg_read_data(data, dwg ? 0 : 1);
    if (!drawing) throw new Error("damaged");
    let svg: string;
    try { svg = drawingToSVG(cad.convert(drawing), dwg ? undefined : scanDXF(decodeText(file.bytes))); } finally { cad.dwg_free(drawing); }
    return result(file, output, svg);
  } catch (error) {
    if (error instanceof Error && /^The drawing is /.test(error.message)) throw error;
    library = undefined; // a crashed module can't be used again
    throw new Error("The drawing can't be read. It may be damaged, or saved by a version of AutoCAD that isn't supported.");
  }
}, { maxBytes: 100 * 1024 * 1024 });
