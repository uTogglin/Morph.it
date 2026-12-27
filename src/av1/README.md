# SVT-AV1 for the browser

`av1.mjs` and `av1.wasm` are [SVT-AV1](https://gitlab.com/AOMediaCodec/SVT-AV1) compiled to WebAssembly with SIMD, after
the build in [Pare](https://github.com/x1xhlol/pare) (commit `b856a86e5716f496fac35d3058648e934e24ce81`, `av1-wasm/`).
`source/` has all that made them: `bash source/build.sh`.

It is about 8% faster than Pare's own build, and gives the same bytes. Changed here:

- `svt-av1-wasm.patch`: the two motion search kernels Pare wrote for WebAssembly (`ASM_WASM/all_sad_wasm.c`,
  `ASM_WASM/sad_loop_wasm.c`) add up and compare eight positions at once, and give up on a group of positions as soon as
  none can win; the variance kernels (`ASM_AVX2/variance_avx2.c`) subtract without the emulated `maddubs`.
- `include/tmmintrin.h`: `_mm_mulhrs_epi16` and `_mm_sad_epu8` in fewer instructions.

How its options were chosen: on clips of games at 240 kbit/s, by looking at frames next to the original, since VMAF sees
no colour and rates a large picture of coloured blocks above a smaller, clean one. The forks SVT-AV1-Essential and
SVT-AV1-HDR look better than SVT-AV1 as it comes, and the same as it does with these options, at the presets used here.

Licences:

- Pare: GPL-2.0-or-later
- SVT-AV1: BSD-3-Clause-Clear, with the Alliance for Open Media Patent License 1.0

`../av1-worker.ts` and `../webcodecs-av1.ts` follow the design of Pare's `encode-worker.ts` and `x264.ts`, and
`config.ts` is its `av1Config`.
