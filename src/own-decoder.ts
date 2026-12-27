/**
 * FFmpeg's H.264 and HEVC decoders in WebAssembly, for a browser that can only decode on the graphics card. Frames from
 * there reach WebAssembly one at a time, however many ask for them, which kept the AV1 encoders waiting for most of the time.
 */
import { CustomVideoDecoder, registerDecoder, VideoSample, type EncodedPacket, type VideoCodec } from "mediabunny";
import createDecoder, { type DecoderModule } from "./decoder/decoder.mjs";
import { cachedFetch } from "./cached-fetch.ts";
import wasmUrl from "./decoder/decoder.wasm?url";

let compiled: Promise<WebAssembly.Module> | null = null;
export const loadDecoder = () => compiled ??= cachedFetch(wasmUrl)
  .then(async r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return WebAssembly.compile(await r.arrayBuffer()); })
  .catch(e => { compiled = null; throw e; });

/** Video of 8 bits and 4:2:0, by the profile in its codec string */
export const ownDecodes = (codec: VideoCodec | null, { codec: text }: VideoDecoderConfig) =>
  codec === "avc" ? /^avc[13]\.(42|4d|58|64)/i.test(text) : codec === "hevc" && /^(hvc1|hev1)\.1\./i.test(text);

/** Any video this can decode is decoded by it from now on, in this worker */
export function useOwnDecoder(module: WebAssembly.Module) {
  registerDecoder(class extends CustomVideoDecoder {
    private av!: DecoderModule;
    private count = 0;
    private readonly waiting = new Map<number, { timestamp: number; duration: number }>();

    static override supports(codec: VideoCodec, config: VideoDecoderConfig) { return ownDecodes(codec, config); }

    async init() {
      const av = this.av = await new Promise<DecoderModule>((resolve, reject) => {
        createDecoder({
          print() {}, printErr() {},
          instantiateWasm: (imports, done) => { WebAssembly.instantiate(module, imports).then(instance => done(instance, module), reject); return {}; },
        }).then(resolve, reject);
      });
      const { description } = this.config;
      const extra = !description ? new Uint8Array(0)
        : ArrayBuffer.isView(description) ? new Uint8Array(description.buffer, description.byteOffset, description.byteLength) : new Uint8Array(description);
      const at = av._malloc(extra.length + 1), name = av.stringToNewUTF8(this.codec === "avc" ? "h264" : "hevc");
      av.HEAPU8.set(extra, at);
      const failed = av._dec_open(name, at, extra.length);
      av._free(at);
      av._free(name);
      if (failed) throw new Error(`the video decoder could not start (${failed})`);
    }

    decode({ data, timestamp, duration }: EncodedPacket) {
      const { av } = this, at = av._dec_room(data.length);
      if (!at) throw new Error("out of memory");
      av.HEAPU8.set(data, at);
      this.waiting.set(++this.count, { timestamp, duration });
      const failed = av._dec_send(this.count);
      if (failed) throw new Error(`the video could not be decoded (${failed})`);
      this.take();
    }

    flush() {
      this.av._dec_drain();
      this.take();
      this.av._dec_reset();
      this.waiting.clear();
    }

    close() { this.av?._dec_close(); }

    private take() {
      const { av } = this;
      for (let got; (got = av._dec_receive());) {
        if (got < 0) throw new Error(`the video could not be decoded (${got})`);
        const number = av._dec_number(), time = this.waiting.get(number);
        this.waiting.delete(number);
        if (!time) continue;
        const width = av._dec_width(), height = av._dec_height();
        const sizes = [height, (height + 1) >> 1, (height + 1) >> 1].map((rows, plane) => av._dec_stride(plane) * rows);
        const data = new Uint8Array(sizes[0] + sizes[1] + sizes[2]), layout: PlaneLayout[] = [];
        for (let plane = 0, offset = 0; plane < 3; offset += sizes[plane++]) {
          const from = av._dec_plane(plane);
          data.set(av.HEAPU8.subarray(from, from + sizes[plane]), offset);
          layout.push({ offset, stride: av._dec_stride(plane) });
        }
        this.onSample(new VideoSample(data, { format: "I420", codedWidth: width, codedHeight: height, layout, ...time, colorSpace: this.config.colorSpace }));
      }
    }
  });
}
