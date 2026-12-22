/**
 * eSpeak NG 1.52 as a phoneme source (GPL-3.0-or-later, WebAssembly, from the
 * spellophone npm package). The copy in handlers/espeakng.js is 1.49 and can
 * only return audio; the one inside kokoro-js knows only English.
 *
 * Runs in a worker. Files are pinned by version and the code by hash.
 */
import type { EspeakFn } from "./kitten-g2p.ts";
import { npmPackage, type Fetcher } from "./npm-files.ts";

const PACKAGE = "@spelling-creator/spellophone@0.2.1";
const JS_SHA256 = "54a96f28ea3eeb86ca96abddeda0c62f1a34d3ce1ec5bdd68a8725730c187efa";
const WASM_SHA256 = "9c7c358cfdd4efcaa35f79f6de2c01332ad60cb9b04ace51672e1ad94ac3d6ec";
const DATA = "/espeak-ng-data";
// UTF-8 IPA (0x02), joining the letters of one sound (0x80) with U+0361.
const IPA_TIED = 0x02 | 0x80 | (0x361 << 8);

async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes; // the browser already did it
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Load eSpeak NG with one language. `voice` is an eSpeak voice such as "pt-br". */
export async function loadEspeak(voice: string, fetcher: Fetcher): Promise<EspeakFn> {
  const lang = voice.split("-")[0];
  const get = npmPackage(PACKAGE, fetcher);
  const [js, wasm, manifestBytes, core, enDict, dict] = await Promise.all([
    get("wasm/espeak-ng.js", JS_SHA256),
    get("wasm/espeak-ng.wasm", WASM_SHA256),
    get("espeak-ng-data/manifest.json"),
    get("espeak-ng-data/core.bin.gz").then(gunzip),
    get("espeak-ng-data/en_dict.gz").then(gunzip), // needed to start, and for English words
    get(`espeak-ng-data/${lang}_dict.gz`).then(gunzip),
  ]);

  const jsUrl = URL.createObjectURL(new Blob([js as BlobPart], { type: "text/javascript" }));
  const wasmUrl = URL.createObjectURL(new Blob([wasm as BlobPart], { type: "application/wasm" }));
  let m: any;
  try {
    const { default: create } = await import(/* @vite-ignore */ jsUrl);
    m = await create({ locateFile: () => wasmUrl });
  } finally {
    URL.revokeObjectURL(jsUrl);
    URL.revokeObjectURL(wasmUrl);
  }

  const write = (path: string, bytes: Uint8Array) => {
    m.FS.mkdirTree(`${DATA}/${path}`.replace(/\/[^/]*$/, ""));
    m.FS.writeFile(`${DATA}/${path}`, bytes);
  };
  let offset = 0;
  for (const { path, size } of JSON.parse(new TextDecoder().decode(manifestBytes)).core.entries) {
    write(path, core.subarray(offset, offset + size));
    offset += size;
  }
  write("en_dict", enDict);
  write(`${lang}_dict`, dict);

  const withString = <T>(s: string, fn: (ptr: number) => T): T => {
    const size = m.lengthBytesUTF8(s) + 1;
    const ptr = m._malloc(size);
    m.stringToUTF8(s, ptr, size);
    try { return fn(ptr); } finally { m._free(ptr); }
  };
  if (withString(DATA, (p) => m._sp_initialize(p, 0)) <= 0 || withString(voice, (p) => m._sp_set_voice_by_name(p)) !== 0) {
    throw new Error(`eSpeak NG could not start for "${voice}"`);
  }
  return (clause) => withString(clause, (p) => m.UTF8ToString(m._sp_text_to_phonemes(p, IPA_TIED)));
}
