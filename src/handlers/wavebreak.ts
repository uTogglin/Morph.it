import type { FileData, FileFormat, FormatHandler } from "../FormatHandler.ts";
import CommonFormats from "src/CommonFormats.ts";
import { changeExt } from "../utils/file-utils.ts";

class wavebreakHandler implements FormatHandler {
  public readonly name = "wavebreak";
  public supportedFormats = [
    // output format
    CommonFormats.WAV.builder("wav").markLossless().allowTo(),
    // reccommended input formats
    CommonFormats.S16LE.builder("s16le").markLossless().allowFrom(), // interpreted as 44.1 kHz mono
    CommonFormats.U8.builder("u8").markLossless().allowFrom(), // once again interpreted as std. mono
    CommonFormats.S24LE.builder("s24le").markLossless().allowFrom(),
    CommonFormats.S32LE.builder("s32le").markLossless().allowFrom(),
    CommonFormats.F32LE.builder("f32le").markLossless().allowFrom(),
    CommonFormats.F64LE.builder("f64le").markLossless().allowFrom(),
    // other-sign input formats (sign fixing cannot be guaranteed to work 100% of the time)
    CommonFormats.S8.builder("s8").allowFrom(),
    CommonFormats.U16LE.builder("u16le").allowFrom(),
    CommonFormats.U24LE.builder("u24le").allowFrom(),
    CommonFormats.U32LE.builder("u32le").allowFrom(),
    // other-end input formats (oh boy)
    CommonFormats.S16BE.builder("s16be").markLossless().allowFrom(),
    CommonFormats.S24BE.builder("s24be").markLossless().allowFrom(),
    CommonFormats.S32BE.builder("s32be").markLossless().allowFrom(),
    CommonFormats.F32BE.builder("f32be").markLossless().allowFrom(),
    CommonFormats.F64BE.builder("f64be").markLossless().allowFrom(),
    // other-end other-sign (maybe don't use these)
    CommonFormats.U16BE.builder("u16be").allowFrom(),
    CommonFormats.U24BE.builder("u24be").allowFrom(),
    CommonFormats.U32BE.builder("u32be").allowFrom(),
  ];
  public ready = false;

  async init() {
    this.ready = true;
  }

  async doConvert(
    inputFiles: FileData[],
    _inputFormat: FileFormat,
    _outputFormat: FileFormat,
  ): Promise<FileData[]> {
    const outputFiles: FileData[] = [];
    const n32 = (t: number): Uint8Array => new Uint8Array(new Uint32Array([t]).buffer);
    const me = _inputFormat.mime;
    const is8 = me.length < 9;
    const [bd, fn] = [is8 ? 8 : +me.slice(7, 9), +(me[6] == "f")];
    const w = bd / 8;
    for (const file of inputFiles) {
      if (file.bytes.byteLength > 0xffffff00) {
        console.warn("data too large. maximum size 4,294,967,040 bytes.");
        continue;
      }
      if (file.bytes.byteLength > 0x7fffff00) {
        console.warn("data very large. successful conversion cannot be guaranteed.");
      }
      const g0 = (a: number[], b: number[] = a): number => !a[1] ? (b[0] * b[1]) / a[0] : g0([a[1], a[0] % a[1]], b);
      const g = g0([2, w]);
      const sz = g * Math.ceil(file.bytes.byteLength / g); // this actually can't change at all because of the whole umm.
      const head1 = new Uint8Array([82, 73, 70, 70, ...n32(sz + 36), 87, 65, 86, 69]);
      const head2 = new Uint8Array([102, 109, 116, 32, 16, 0, 0, 0, (1+2*fn), 0, 1, 0, ...n32(is8?22050:44100), ...n32(is8?22050:44100*w), w, 0, bd, 0]);
      const head3 = new Uint8Array([100, 97, 116, 97, ...n32(sz)]);
      const r = new Uint8Array(sz + 44).fill(0); // explicitly filling with 0
      r.set(head1, 0);
      r.set(head2, 12);
      r.set(head3, 36);
      if (me?.[9] == "b") {
        for (let i = 0; i < file.bytes.length; i++) r[44 + i + w - 1 - 2 * (i % w)] = file.bytes[i];
      } else {
        r.set(file.bytes, 44);
      }
      if (!fn && (me[6] == "u") != is8) {
        for (let b = 0; b < file.bytes.length; b += w) r[44 + b + w - 1] ^= 0x80;
      }
      outputFiles.push({ name: changeExt(file.name, "wav"), bytes: r });
    }
    return outputFiles;
  }
}

export default wavebreakHandler;
