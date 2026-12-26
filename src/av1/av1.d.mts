export interface Av1Module {
  HEAPU8: Uint8Array<ArrayBuffer>;
  stringToNewUTF8(text: string): number;
  _malloc(size: number): number;
  _free(pointer: number): void;
  _enc_open(width: number, height: number, fpsNum: number, fpsDen: number, csp: number, options: number): number;
  _enc_plane(encoder: number, plane: number): number;
  _enc_stride(encoder: number, plane: number): number;
  _enc_headers(encoder: number): number;
  _enc_headers_ptr(encoder: number): number;
  _enc_encode(encoder: number, pts: number): number;
  _enc_flush(encoder: number): number;
  _enc_payload(encoder: number): number;
  _enc_out_pts(encoder: number): number;
  _enc_out_keyframe(encoder: number): number;
  _enc_close(encoder: number): void;
  _scale_plane(src: number, srcStride: number, srcWidth: number, srcHeight: number, srcBytes: number, channels: number,
    dst: number, dstStride: number, dstWidth: number, dstHeight: number, dstBytes: number, dstStep: number, shift: number, max: number): number;
}
export default function createAv1(options: {
  print?(line: string): void;
  printErr?(line: string): void;
  instantiateWasm(imports: WebAssembly.Imports, done: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void): object;
}): Promise<Av1Module>;
