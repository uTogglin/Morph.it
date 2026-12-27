export interface DecoderModule {
  HEAPU8: Uint8Array<ArrayBuffer>;
  stringToNewUTF8(text: string): number;
  _malloc(size: number): number;
  _free(pointer: number): void;
  _dec_open(name: number, extra: number, size: number): number;
  _dec_room(size: number): number;
  _dec_send(number: number): number;
  _dec_drain(): number;
  _dec_reset(): void;
  _dec_receive(): number;
  _dec_number(): number;
  _dec_width(): number;
  _dec_height(): number;
  _dec_plane(plane: number): number;
  _dec_stride(plane: number): number;
  _dec_close(): void;
}
export default function createDecoder(options: {
  print?(line: string): void;
  printErr?(line: string): void;
  instantiateWasm(imports: WebAssembly.Imports, done: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void): object;
}): Promise<DecoderModule>;
