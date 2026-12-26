import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
import { viteStaticCopy } from "vite-plugin-static-copy";
import tsconfigPaths from "vite-tsconfig-paths";
import pages from "./buildPages.js";

// Everything that decides FFmpeg's format list, so that an older cache.json isn't used (see ffmpeg-cache.ts)
const ffmpegFormatsKey = createHash("sha256");
for (const file of [
  "src/handlers/FFmpeg.ts", "src/handlers/ffmpegFormats.ts", "src/CommonFormats.ts", "src/normalizeMimeType.ts",
  "src/cdn.ts", "node_modules/@ffmpeg/core/package.json", "node_modules/mime/package.json"
]) ffmpegFormatsKey.update(readFileSync(new URL(file, import.meta.url)));

export default defineConfig({
  define: {
    __FFMPEG_FORMATS_KEY__: JSON.stringify(ffmpegFormatsKey.digest("hex").slice(0, 16)),
  },
  optimizeDeps: {
    exclude: [
      "@ffmpeg/ffmpeg",
      "@sqlite.org/sqlite-wasm",
      "7z-wasm",
      "onnxruntime-web",
      "djvu-rs",
    ]
  },
  base: "/",
  build: {
    rollupOptions: {
      // embed.html is the converter alone, for pages that have Morph.it in a hidden frame
      input: ["index.html", "embed.html"],
    },
  },
  worker: {
    format: "es",
  },
  plugins: [
    pages(),
    viteStaticCopy({
      targets: [
        {
          src: "node_modules/@flo-audio/reflo/reflo_bg.wasm",
          dest: "wasm"
        },
        {
          src: "src/handlers/pandoc/pandoc.wasm",
          dest: "wasm"
        },
        {
          src: "node_modules/@ffmpeg/core/dist/esm/ffmpeg-core.*",
          dest: "wasm"
        },
        {
          src: "node_modules/@imagemagick/magick-wasm/dist/x86/magick.wasm",
          dest: "wasm"
        },
        {
          src: "src/handlers/libopenmpt/libopenmpt.wasm",
          dest: "wasm"
        },
        {
          src: "src/handlers/libopenmpt/libopenmpt.js",
          dest: "wasm"
        },
        {
          src: "node_modules/js-synthesizer/externals/libfluidsynth-2.4.6.js",
          dest: "wasm"
        },
        {
          src: "node_modules/js-synthesizer/dist/js-synthesizer.js",
          dest: "wasm"
        },
        {
          src: "src/handlers/midi/TimGM6mb.sf2",
          dest: "wasm"
        },
        {
          src: "src/handlers/espeakng.js/js/espeakng.worker.js",
          dest: "js"
        },
        {
          src: "src/handlers/espeakng.js/js/espeakng.worker.data",
          dest: "js"
        },
        {
          src: "node_modules/7z-wasm/7zz.wasm",
          dest: "wasm"
        },
        {
          src: "node_modules/@myriaddreamin/typst-ts-web-compiler/pkg/typst_ts_web_compiler_bg.wasm",
          dest: "wasm"
        },
        {
          src: "node_modules/@myriaddreamin/typst-ts-renderer/pkg/typst_ts_renderer_bg.wasm",
          dest: "wasm"
        }
      ]
    }),
    tsconfigPaths()
  ]
});
