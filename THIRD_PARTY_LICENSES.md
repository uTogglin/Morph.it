# Third-party licences

What Morph.it ships or downloads while it runs, with the licence of each part. Checked on 22 December 2026 in the licence field and licence file of each package, or on the page of its source. Versions are those installed that day.

## Which licence applies to what

- **Morph.it's own code** is GPL-2.0-or-later ([LICENSE](LICENSE)), like the project it is a fork of.
- **The app as a whole** is distributed under the terms of the GPL, version 3 ([text](LICENSES/GPL-3.0.txt)). It contains parts under GPL-3.0-or-later (eSpeak NG, GNU LibreDWG), LGPL-3.0 (Verovio, libheif) and Apache-2.0. None of these can be combined with code under version 2 alone, but all can be combined under version 3. "Or later" in Morph.it's own licence allows that choice.
- If you take only Morph.it's own code, without those parts, you can still use it under version 2 or any later version.
- Every part keeps its own licence. AI models are separate files that the browser downloads from Hugging Face.

This is a summary and not legal advice. [Open questions](#open-questions) lists what is unclear.

## npm packages

| Package | Version | Licence | Notes |
|:---|:---|:---|:---|
| [7z-wasm](https://github.com/use-strict/7z-wasm) | 1.2.0 | LGPL-2.1-or-later | Plus the unRAR restriction, see [below](#open-questions) |
| [@bjorn3/browser_wasi_shim](https://github.com/bjorn3/browser_wasi_shim) | 0.4.2 | MIT OR Apache-2.0 |  |
| [bson](https://github.com/mongodb/js-bson) | 7.4.0 | Apache-2.0 |  |
| [buffer](https://github.com/feross/buffer) | 6.0.3 | MIT |  |
| [chess.js](https://github.com/jhlywa/chess.js) | 1.4.0 | BSD-2-Clause |  |
| [confbox](https://github.com/unjs/confbox) | 0.3.2 | MIT |  |
| [djvu-rs](https://github.com/matyushkin/djvu-rs) | 0.46.0 | MIT | Rust libraries in it: see its THIRD_PARTY_NOTICES |
| [esm-potrace-wasm](https://github.com/tomayac/esm-potrace-wasm) | 0.5.1 | GPL-2.0 | Potrace itself is GPL-2.0-or-later. See [below](#open-questions) |
| [fabric](https://github.com/fabricjs/fabric.js) | 6.9.1 | MIT |  |
| [@ffmpeg/core](https://github.com/ffmpegwasm/ffmpeg.wasm) | 0.13.0 | GPL-2.0-or-later | FFmpeg with x264, LAME, libvpx, libopus, libass and others |
| [@ffmpeg/ffmpeg](https://github.com/ffmpegwasm/ffmpeg.wasm) | 0.13.0 | MIT |  |
| [@ffmpeg/util](https://github.com/ffmpegwasm/ffmpeg.wasm) | 0.12.2 | MIT |  |
| [flipnote.js](https://github.com/jaames/flipnote.js) | 6.3.1 | MIT |  |
| [@flo-audio/reflo](https://github.com/flo-audio/flo) | 0.1.2 | MIT | The package.json says MIT, the LICENSE file in it is Apache-2.0: uncertain which applies |
| [fzstd](https://github.com/101arrowz/fzstd) | 0.1.1 | MIT |  |
| [heic-convert](https://github.com/catdad-experiments/heic-convert) | 2.1.0 | ISC | Uses libheif-js 1.23.7, LGPL-3.0 |
| [@huggingface/transformers](https://github.com/huggingface/transformers.js) | 4.3.2 | Apache-2.0 |  |
| [@imagemagick/magick-wasm](https://github.com/dlemstra/magick-wasm) | 0.0.47 | Apache-2.0 | Contains ImageMagick (ImageMagick License) and other libraries, some LGPL. Their notices are in its NOTICE file |
| [js-synthesizer](https://github.com/jet2jet/js-synthesizer) | 1.13.0 | BSD-3-Clause | Ships FluidSynth 2.4.6, LGPL-2.1-or-later |
| [jszip](https://github.com/Stuk/jszip) | 3.10.2 | MIT | Offered as MIT or GPL-3.0-or-later |
| [kokoro-js](https://github.com/hexgrad/kokoro) | 1.2.1 | Apache-2.0 | Uses phonemizer 1.2.1 (Apache-2.0), which contains eSpeak NG (GPL-3.0-or-later) |
| [less](https://github.com/less/less.js) | 4.9.1 | Apache-2.0 |  |
| [@mediabunny/aac-encoder](https://github.com/Vanilagy/mediabunny) | 1.66.8 | MPL-2.0 | Contains FFmpeg's AAC encoder, LGPL-2.1-or-later |
| [mediabunny](https://github.com/Vanilagy/mediabunny) | 1.66.8 | MPL-2.0 |  |
| [meyda](https://github.com/meyda/meyda) | 5.6.3 | MIT |  |
| [mime](https://github.com/broofa/mime) | 4.1.2 | MIT |  |
| [@mlightcad/libredwg-web](https://github.com/mlightcad/libredwg-web) | 0.9.16 | GPL-3.0 | Contains GNU LibreDWG, GPL-3.0-or-later |
| [@myriaddreamin/typst-ts-renderer](https://github.com/Myriad-Dreamin/typst.ts) | 0.7.0 | Apache-2.0 |  |
| [@myriaddreamin/typst-ts-web-compiler](https://github.com/Myriad-Dreamin/typst.ts) | 0.7.0 | Apache-2.0 |  |
| [@myriaddreamin/typst.ts](https://github.com/Myriad-Dreamin/typst.ts) | 0.7.0 | Apache-2.0 |  |
| [nanotar](https://github.com/unjs/nanotar) | 0.3.0 | MIT |  |
| [nbtify](https://github.com/Offroaders123/NBTify) | 2.2.0 | MIT |  |
| [occt-import-js](https://github.com/kovacsv/occt-import-js) | 0.0.23 | LGPL-2.1 | Contains Open CASCADE Technology |
| [onnxruntime-web](https://github.com/Microsoft/onnxruntime) | 1.31.0-dev.20260914-8d85527a0 | MIT |  |
| [opentype.js](https://github.com/opentypejs/opentype.js) | 2.0.2 | MIT |  |
| [pako](https://github.com/nodeca/pako) | 3.0.3 | MIT AND Zlib |  |
| [papaparse](https://github.com/mholt/PapaParse) | 5.7.2 | MIT |  |
| [pdf-lib](https://github.com/Hopding/pdf-lib) | 1.17.1 | MIT |  |
| [pdfjs-dist](https://github.com/mozilla/pdf.js) | 6.5.438 | Apache-2.0 |  |
| [pe-library](https://github.com/jet2jet/pe-library-js) | 2.0.3 | MIT |  |
| [Pare](https://github.com/x1xhlol/pare)'s build of [SVT-AV1](https://gitlab.com/AOMediaCodec/SVT-AV1) | commit b856a86 | GPL-2.0-or-later (Pare), BSD-3-Clause-Clear with the AOM Patent License 1.0 (SVT-AV1) | Not an npm package: `src/av1/`, see the README there |
| [FFmpeg](https://ffmpeg.org) H.264 and HEVC decoders | 8.0 | LGPL-2.1-or-later | Not an npm package: `src/decoder/`, see the README there |
| [@pixagram/vtracer](https://www.npmjs.com/package/@pixagram/vtracer) | 0.1.1 | Apache-2.0 | Derived from VTracer, visioncortex and flo_curves, see its NOTICE |
| [sass](https://github.com/sass/dart-sass) | 1.109.0 | MIT |  |
| [@sqlite.org/sqlite-wasm](https://github.com/sqlite/sqlite-wasm) | 3.55.0-build1 | Apache-2.0 | SQLite itself is in the public domain |
| [@stringsync/vexml](https://www.npmjs.com/package/@stringsync/vexml) | 0.1.12 | MIT |  |
| [svg-pathdata](https://github.com/nfroidure/svg-pathdata) | 9.0.0 | MIT |  |
| [tesseract.js](https://github.com/naptha/tesseract.js) | 7.0.0 | Apache-2.0 | Uses tesseract.js-core 7.0.0, Apache-2.0 |
| [three](https://github.com/mrdoob/three.js) | 0.187.0 | MIT |  |
| [three-bvh-csg](https://github.com/gkjohnson/three-bvh-csg) | 0.0.18 | MIT |  |
| [three-mesh-bvh](https://github.com/gkjohnson/three-mesh-bvh) | 0.9.18 | MIT |  |
| [@toon-format/toon](https://github.com/toon-format/toon) | 4.4.0 | MIT |  |
| [ts-flp](https://github.com/SpendLessDaw/ts-flp) | 1.1.0 | MIT |  |
| [verovio](https://github.com/rism-digital/verovio) | 6.5.0 | LGPL-3.0-only |  |
| [vexflow](https://github.com/vexflow/vexflow) | 5.12.0 | MIT |  |
| [wabt](https://github.com/AssemblyScript/wabt.js) | 1.0.39 | Apache-2.0 |  |
| [wavefile](https://github.com/rochars/wavefile) | 11.0.0 | MIT |  |
| [woff2-encoder](https://github.com/itskyedo/woff2-encoder) | 2.0.0 | MIT |  |
| [yaml](https://github.com/eemeli/yaml) | 2.9.1 | ISC |  |

These packages use further packages. Apart from the ones named in the notes, those are under MIT, ISC, BSD, Zlib, 0BSD, BlueOak-1.0.0, CC0-1.0 or Apache-2.0. `sharp` and its LGPL libraries are installed with Transformers.js, but only used outside the browser.

## Loaded from npm while running

| Package | Version | Licence | Used for |
|:---|:---|:---|:---|
| [@spelling-creator/spellophone](https://github.com/Spelling-Creator/spellophone) | 0.2.1 | GPL-3.0-or-later | eSpeak NG, pronunciation for reading aloud |
| [misaki-js](https://github.com/CrealikaCom/misaki-js) | 0.2.0 | Apache-2.0 | English pronunciation. Has its own NOTICE and THIRD_PARTY_NOTICES |

FFmpeg, ImageMagick, 7-Zip, PDF.js, ONNX Runtime and some others from the table above are also loaded from jsDelivr or unpkg.

## Git submodules in src/handlers

| Folder | Commit | Licence | Source |
|:---|:---|:---|:---|
| envelope | 2d8bc87 | No licence stated: uncertain | [p2r3/envelope](https://github.com/p2r3/envelope) |
| espeakng.js | d889d8b | GPL-3.0 (eSpeak NG is GPL-3.0-or-later) | [TheZipCreator/espeakng.js](https://github.com/TheZipCreator/espeakng.js) |
| image-to-txt | 477f5dc | MIT | [~thezipcreator/image-to-txt](https://git.sr.ht/~thezipcreator/image-to-txt) |
| qoa-fu | 521424a | MIT (stated in its README) | [pfusik/qoa-fu](https://github.com/pfusik/qoa-fu) |
| qoi-fu | d4e5af8 | MIT (stated in its README) | [pfusik/qoi-fu](https://github.com/pfusik/qoi-fu) |
| rpgmvp-decrypter | 82ccd8c | MIT | [ConnorTippets/RPG-Maker-MV-Decrypter](https://github.com/ConnorTippets/RPG-Maker-MV-Decrypter) |
| sppd | a9d6179 | No licence stated: uncertain | [p2r3/sppd](https://github.com/p2r3/sppd) |
| terraria-wld-parser | e0400bf | MIT (package.json, no licence file) | [ConnorTippets/terraria-world-file-ts](https://github.com/ConnorTippets/terraria-world-file-ts) |

## Files in this repository

| Part | Where | Licence | Source |
|:---|:---|:---|:---|
| PhotoCraft 0.24.6, modified | public/photocraft, photocraft | MIT OR Apache-2.0 | [storytold/photocraft](https://github.com/storytold/photocraft). Its fonts, icons and libraries: [NOTICE](public/photocraft/NOTICE), [ATTRIBUTION.md](public/photocraft/ATTRIBUTION.md), [licences.html](public/photocraft/licences.html) |
| miniPaint, modified | public/minipaint | MIT | [viliusle/miniPaint](https://github.com/viliusle/miniPaint), [licence text](public/minipaint/LICENSE). The exact version is not recorded |
| Pandoc | src/handlers/pandoc/pandoc.wasm | GPL-2.0-or-later | [jgm/pandoc](https://github.com/jgm/pandoc). The version is not recorded |
| Pandoc wrapper | src/handlers/pandoc/pandoc.js | MIT | Tweag I/O Limited and John MacFarlane, [pandoc/pandoc-wasm](https://github.com/pandoc/pandoc-wasm) |
| libopenmpt | src/handlers/libopenmpt | BSD-3-Clause | [OpenMPT](https://lib.openmpt.org/libopenmpt/), [licence text](src/handlers/libopenmpt/LICENSE) |
| TimGM6mb SoundFont | src/handlers/midi/TimGM6mb.sf2 | Uncertain: GPL-2.0 according to Debian | [Debian's copyright file](https://metadata.ftp-master.debian.org/changelogs/main/t/timgm6mb-soundfont/unstable_copyright), see [below](#open-questions) |
| ww2ogg, ported, with its codebooks | src/handlers/requested/wwise.ts, wwise-codebooks.bin | BSD-3-Clause | [hcs64/ww2ogg](https://github.com/hcs64/ww2ogg), notice in wwise.ts |
| Text rules from kittenml 0.9.9, ported | src/utils/english-normalize.ts | Apache-2.0 | As stated in the file |
| Program stubs | src/handlers/batToExe, htmlToExe, shToElf | Part of the project, as far as known. The compiled files contain parts of the MinGW or GCC runtime | Added in p2r3/convert and here |

## Fonts

| Font | Licence | Loaded from |
|:---|:---|:---|
| Instrument Sans, Libre Franklin (the interface) | OFL-1.1 | Google Fonts |
| Fonts to choose from in the editors | Mostly OFL-1.1; a few are Apache-2.0, UFL-1.0, MIT, CC0-1.0 or Unlicense | [Fontsource](https://fontsource.org/), which shows the licence of each font |
| Inter, JetBrains Mono (full photo editor) | OFL-1.1 | Part of PhotoCraft |

## AI models

Downloaded from Hugging Face when a tool needs them. Licences are those on the model pages. "Original" means that the converted copy states no licence, and the one of the original model is given.

| Model | Used for | Licence |
|:---|:---|:---|
| [BiRefNet](https://huggingface.co/wonfy/BiRefNet-ONNX-webgpu), [BiRefNet-lite](https://huggingface.co/wonfy/BiRefNet_lite-ONNX-webgpu) | Backgrounds | MIT |
| [Lumen Cutout](https://huggingface.co/clickup/lumen-cutout-onnx) ([original](https://huggingface.co/subhashhhhhh/lumen-cutout), made from BiRefNet-lite) | Backgrounds on phones, processors and weaker graphics cards | MIT |
| [MI-GAN](https://huggingface.co/andraniksargsyan/migan) | Removing objects | MIT |
| [LaMa](https://huggingface.co/Carve/LaMa-ONNX) | Removing objects | Apache-2.0 |
| [PP-OCRv6 Small](https://huggingface.co/PaddlePaddle/PP-OCRv6_small_rec_onnx) | OCR | Apache-2.0 |
| [Tesseract language data](https://github.com/naptha/tessdata) (from jsDelivr) | OCR | Apache-2.0 |
| [Kitten TTS 2 Mini](https://huggingface.co/KittenML/kitten-tts-2-mini), [Pico](https://huggingface.co/KittenML/kitten-tts-2-pico) | Reading aloud | Apache-2.0 |
| [Kokoro 82M](https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX) | Reading aloud | Apache-2.0 |
| [Whisper base](https://huggingface.co/onnx-community/whisper-base) | Writing down speech | Apache-2.0 |
| [Whisper small](https://huggingface.co/onnx-community/whisper-small), [medium](https://huggingface.co/onnx-community/whisper-medium-ONNX) | Writing down speech | Apache-2.0 (original: [small](https://huggingface.co/openai/whisper-small), [medium](https://huggingface.co/openai/whisper-medium)) |
| [Whisper large-v3-turbo](https://huggingface.co/onnx-community/whisper-large-v3-turbo) | Writing down speech | MIT ([original](https://huggingface.co/openai/whisper-large-v3-turbo)) |
| [DistilBART 6-6](https://huggingface.co/Xenova/distilbart-cnn-6-6) | Summaries | Apache-2.0 |
| [DistilBART 12-6](https://huggingface.co/Xenova/distilbart-cnn-12-6) | Summaries | Apache-2.0 ([original](https://huggingface.co/sshleifer/distilbart-cnn-12-6)) |
| [BART large CNN](https://huggingface.co/Xenova/bart-large-cnn) | Summaries | MIT ([original](https://huggingface.co/facebook/bart-large-cnn)) |

## Open questions

- **7-Zip and RAR.** The RAR part of 7z-wasm comes with a restriction: the code may not be used to re-create the RAR compression algorithm or to develop a RAR (WinRAR) compatible archiver. The GPL doesn't allow further restrictions, so combining the two is doubtful.
- **esm-potrace-wasm.** Potrace may be used under version 2 or later. The wrapper around it says only "version 2". If that means version 2 alone, it doesn't fit with the parts that need version 3.
- **TimGM6mb.** The note beside the file calls it public domain. Debian lists it under the GPL, version 2, and quotes its author: some samples are his own, the others are public domain or GPL.
- **envelope and sppd** state no licence. Both are by the author of p2r3/convert, which uses them as submodules.
- **@flo-audio/reflo** names two different licences.
