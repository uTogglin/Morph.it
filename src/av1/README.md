# SVT-AV1 for the browser

`av1.mjs` and `av1.wasm` are [SVT-AV1](https://gitlab.com/AOMediaCodec/SVT-AV1) compiled to WebAssembly with SIMD,
taken unchanged from [Pare](https://github.com/x1xhlol/pare) (commit `b856a86e5716f496fac35d3058648e934e24ce81`,
`src/lib/av1/`). Pare's `av1-wasm/` folder has the source of the binding, the patch to SVT-AV1 and the build script.

- Pare: GPL-2.0-or-later
- SVT-AV1: BSD-3-Clause-Clear, with the Alliance for Open Media Patent License 1.0

`../av1-worker.ts` and `../webcodecs-av1.ts` follow the design of Pare's `encode-worker.ts` and `x264.ts`, and
`config.ts` is its `av1Config`.
