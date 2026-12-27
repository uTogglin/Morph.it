# FFmpeg's H.264 and HEVC decoders for the browser

`decoder.mjs` and `decoder.wasm` are the two decoders of [FFmpeg](https://ffmpeg.org) 8.0 (tag `n8.0`), unchanged, compiled
to WebAssembly with SIMD, with the few calls in `source/decoder.c` around them: `bash source/build.sh` makes both.
`../own-decoder.ts` hands them to mediabunny.

They are for browsers that can decode a video only on the graphics card. Chromium brings frames from there into memory one
at a time, on one thread, so the AV1 encoders (`../av1-worker.ts`) of a processor with 16 threads used 40% of it. Discord's
desktop app is such a browser for H.264: its FFmpeg comes without that decoder. All are for HEVC.

Licence: LGPL-2.1-or-later.
