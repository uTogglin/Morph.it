import { WASI, File, OpenFile, ConsoleStdout } from "@bjorn3/browser_wasi_shim";

// Runs in a worker so a program that never ends can be stopped
self.onmessage = async ({ data }: MessageEvent<{ name: string; bytes: Uint8Array<ArrayBuffer> }>) => {
  try {
    const chunks: Uint8Array[] = [];
    const print = (buffer: Uint8Array) => { chunks.push(buffer.slice()); };
    const wasi = new WASI([data.name], [], [
      new OpenFile(new File([])), // stdin
      new ConsoleStdout(print),
      new ConsoleStdout(print)
    ]);
    const { exports } = await WebAssembly.instantiate(await WebAssembly.compile(data.bytes), {
      wasi_snapshot_preview1: wasi.wasiImport
    });
    const { memory, _start: start } = exports;
    if (!(memory instanceof WebAssembly.Memory) || typeof start !== "function") {
      throw new Error("Not a WASI command module: it needs to export memory and _start.");
    }
    wasi.start({ exports: { memory, _start: () => start() } });
    self.postMessage({ output: new Uint8Array(await new Blob(chunks as BlobPart[]).arrayBuffer()) });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
};
