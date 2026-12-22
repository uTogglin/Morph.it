<div align="center">

<!-- Purple gradient banner -->
<img src="https://capsule-render.vercel.app/api?type=waving&color=0:4c1d95,50:7c3aed,100:a78bfa&height=200&section=header&text=Morph.it&fontSize=72&fontColor=ffffff&fontAlignY=35&desc=A%20truly%20universal%20file%20converter%20and%20toolkit&descSize=18&descColor=e9d5ff&descAlignY=55&animation=fadeIn" width="100%" />

<br>

[![Live Site](https://img.shields.io/badge/Live_Site-convert.utoggl.in-7c3aed?style=for-the-badge&logo=googlechrome&logoColor=white)](https://convert.utoggl.in/)
[![License](https://img.shields.io/badge/License-GPL_2.0_or_later-a78bfa?style=for-the-badge)](LICENSE)
[![GitHub Stars](https://img.shields.io/github/stars/uTogglin/morph.it?style=for-the-badge&color=6d28d9&logo=github)](https://github.com/uTogglin/morph.it)

<br>

**Everything runs locally in your browser.** No uploads, no servers, no accounts.<br>
Powered by WebAssembly and on-device AI.

<br>

<img src="docs/screenshots/homepage.png" alt="Morph.it Homepage" width="90%" style="border-radius: 12px;" />

</div>

<br>

---

<br>

## What is Morph.it?

Most online converters are limited, insecure, and boring. They only handle conversions within the same media type and force you to upload your files to some random server.

**Morph.it is different** — it processes everything locally using WebAssembly and on-device AI, supports cross-medium conversions, and packs a full suite of creative tools without ever touching a server.

Need to turn an AVI into a PDF? Extract text from a scanned document? Generate speech from text? Edit a PDF? Go for it.

<br>

---

<br>

## What's New in Morph.it

Morph.it is a fork of [p2r3/convert](https://github.com/p2r3/convert). The original project is a brilliant universal file converter — Morph.it builds on that foundation with **7 new tools**, a redesigned UI, on-device AI, and major performance upgrades.

### New Tools

The original project focused on format conversion. Morph.it adds **7 new tools** on top — including video compression, AI background removal, a full video editor, neural text-to-speech & speech-to-text, AI summarization, OCR, and a PDF editor. See the full breakdown in the [Tools](#tools) table below.

### Redesigned UI

- **Full settings modal** with per-tool configuration panels
- **Dark/light theme** toggle
- **11 accent colors** — 8 presets + 3 custom slots with full color picker
- **Recent files** history on the home page
- **Output tray** — collect converted files instead of auto-downloading, or toggle auto-download
- **In-app error log** viewer with color-coded levels

### Performance

- **A\* pathfinding for conversions** — finds the optimal multi-step route between any two formats using a graph-based traversal system, so even formats with no direct converter can be reached through intermediate steps
- **Parallel batch conversion** — multiple files convert simultaneously using `navigator.hardwareConcurrency`, with per-handler serialization to prevent shared-state conflicts (e.g. FFmpeg's shared virtual filesystem)
- **Per-file cancel/skip** — skip individual files during a batch without stopping the rest
- **Dynamic memory detection** — probes the browser's max `ArrayBuffer` size and warns before conversions that could crash the tab
- **3-tier CDN fallback** — jsDelivr &rarr; unpkg &rarr; local, so library downloads succeed even if a CDN is down
- **Cache management** — full settings UI showing total cache size and file count, with refresh, clear cache, and "clear all site data" reset
- **Persistent storage** — requests `navigator.storage.persist()` so the browser won't evict cached models

### Quality of Life

- **Completion chime** — Web Audio API synthesized ding when conversions finish
- **Background notifications** — system notification when conversion completes in a background tab
- **Conversion timer** — shows elapsed time in success popups
- **Copy to clipboard** — one-click copy for text-based outputs (OCR, summarization, speech-to-text)
- **Keyboard shortcuts** — Enter to convert, Escape to close modals/return home
- **Privacy mode** — strips EXIF/GPS metadata, randomizes filenames, hides referrer headers
- **First-visit cache prompt** — asks whether to cache AI models locally before any downloads

Check out more information on the tools in the table below &darr;

<br>

---

<br>

## Tools

<table>
<tr>
<td width="50%" valign="top">

### Convert
> **700+ file formats** across every media type

Change files between images, video, audio, documents, archives, fonts, 3D models, game assets, and more. Auto-detects input format with batch conversion and category queueing. Simple mode for everyday use, Advanced mode for power users. Optional settings per output format: size, quality, codec, bitrate, frame rate, sample rate and more.

</td>
<td width="50%" valign="top">

### Compress
> **Video compression** with precision control

Re-encode videos with quality control and target file size constraints. Supports H.264, H.265, VP9 codecs with presets for Discord, Twitter/X, or custom targets. Output as MP4 or WebM.

</td>
</tr>
<tr>
<td width="50%" valign="top">

### Image Tools
> **AI-powered** image manipulation

On-device background removal with two models: **Fast** (BiRefNet-lite, ~120 MB) and **Fine detail** (full BiRefNet, ~500 MB, for busy photos and fine edges). Both need a desktop WebGPU GPU with 16-bit shader support; phones, low-memory devices and machines without such a GPU use RMBG-1.4 (WebGPU or CPU) instead. An option keeps text and graphics on plain backgrounds. The remove.bg API is also supported, but that service is being wound down. AI image generation and editing via OpenRouter API. Plus rescaling with aspect ratio lock and metadata stripping.

</td>
<td width="50%" valign="top">

### Video Editor
> **Full-featured** in-browser editing

Trim, crop, merge, and manage audio with a 5-band parametric EQ. Extract, burn, or AI-generate subtitles with Whisper in 15 languages. Hardware-accelerated WebCodecs where available.

</td>
</tr>
<tr>
<td width="50%" valign="top">

### Text & Speech
> **Neural TTS** and **Whisper STT**

English voices (Kokoro 82M and Kitten TTS 2) and voices for 14 more languages (Kitten TTS 2), with speed control and fullscreen read-aloud mode. Speech-to-text with 4 Whisper model sizes and word-level timestamps.

</td>
<td width="50%" valign="top">

### Summarize
> **AI-powered** document summarization

Summarize PDFs, DOCX, text, or web pages with DistilBART/BART models. Smart chunking handles long documents automatically. Adjustable target length from 50–500 words.

</td>
</tr>
<tr>
<td width="50%" valign="top">

### OCR
> **PP-OCRv6 + Tesseract.js** text extraction

Extract text from images and scanned PDFs in 14 languages. Multi-page PDF support with live preview. Includes fullscreen read-aloud mode with Kokoro TTS integration.

</td>
<td width="50%" valign="top">

### PDF Editor
> **Edit, sign, merge, and organize** in-browser

6 tools: select, text (any open font, your own font files, or the fonts of the PDF), draw, highlight, redact, and image insertion. Merge PDFs, add images or blank pages, reorder, rotate, delete and extract pages, replace the fonts of a document, and add a watermark. One undo history for everything.

</td>
</tr>
</table>

<br>

<div align="center">
<img src="docs/screenshots/converter.png" alt="Universal File Converter" width="90%" style="border-radius: 12px;" />
<br>
<sub><b>Universal converter</b> — 700+ formats with searchable format picker and category filters</sub>
</div>

<br>

---

<br>

## Supported Formats

| Category | Examples |
|:---|:---|
| **Image** | PNG, JPEG, WebP, GIF, SVG, TIFF, BMP, ICO, HEIF, AVIF, JP2, JXL, QOI, VTF, Aseprite, DjVu, OpenRaster, GIMP XCF, Radiance HDR, EMF, WMF, camera RAW (CR2, CR3, NEF, ARW, RAF, PEF, 3FR and more), and 70+ more |
| **Video** | MP4, AVI, MKV, WebM, MOV, FLV, and 100+ FFmpeg formats |
| **Audio** | MP3, WAV, OGG, FLAC, AAC, MIDI, MOD, XM, S3M, IT, QOA, Wwise WEM, SoundFont, DLS, 8SVX, XMA, WMA, DSD (DFF, DSF), MOGG, karaoke MIDI, and more |
| **Document** | PDF, DOCX, XLSX, PPTX, HTML, Markdown, EPUB, RTF, LaTeX, ODT, and 50+ via Pandoc |
| **Subtitle** | SRT, WebVTT, ASS, SSA, SUB, SBV, SMI, LRC |
| **E-mail and contacts** | EML, MSG, MBOX, MHTML, vCard, iCalendar |
| **Data** | JSON, XML, YAML, CSV, SQL, SQLite, NBT (Minecraft), Anki decks, OFX, QIF, playlists, Intel HEX, S-Record |
| **Map** | GeoJSON, GPX, KML, KMZ, OSM |
| **Embroidery** | DST, PES, EXP, JEF, VP3 |
| **Archive** | ZIP, 7Z, TAR, TAR.GZ, GZ, LZH; reads RAR, CBR, XZ, BZ2, ZST, ISO, CAB, DEB, RPM, DMG, MSI and disk images |
| **3D Model** | GLB and other formats via Three.js, STL, OBJ, PLY, 3MF; reads STEP, IGES, BREP |
| **Drawing** | Reads DWG and DXF |
| **Font** | TTF, OTF, WOFF, WOFF2, TTC, OTC |
| **Game** | Doom WAD, Beat Saber replays (BSOR), Scratch 3.0 (SB3), Portal 2 (SPPD), Half-Life 2 (VTF), Minecraft regions and packs, Roblox models and places, TIC-80, Flipnotes, chess boards |
| **Other** | Base64, hex, URL encoding, Python turtle graphics, PE executables, SSH keys (OpenSSH, PuTTY), text encodings, ANSI art, Haiku packages, Qt resources |

<br>

---

<br>

## Built-in Image Editor

<div align="center">
<img src="docs/screenshots/editor.png" alt="Mini Paint Image Editor" width="90%" style="border-radius: 12px;" />
<br>
<sub><b>Full image editor</b> — layers, brushes, effects, selections, text, shapes, and AI generation</sub>
</div>

<br>

---

<br>

## Privacy & Security

<table>
<tr>
<td>

**100% client-side** — all processing runs in your browser using WebAssembly. Your files never leave your device unless you explicitly opt into remove.bg API, OpenRouter API (AI image generation), or CORS proxy. Privacy mode strips EXIF/GPS metadata, randomizes filenames, and hides referrer headers. No accounts, no tracking, no uploads.

</td>
</tr>
</table>

<br>

---

<br>

## Personalization

- Dark and light themes
- 8 preset accent colors + 3 custom color slots with full color picker
- Configurable defaults for every tool
- Auto-download toggle or collect files in the output tray

<br>

---

<br>

## Tech Stack

<div align="center">

[![TypeScript](https://img.shields.io/badge/TypeScript-7c3aed?style=flat-square&logo=typescript&logoColor=white)](#)
[![Vite](https://img.shields.io/badge/Vite-7c3aed?style=flat-square&logo=vite&logoColor=white)](#)
[![FFmpeg](https://img.shields.io/badge/FFmpeg_WASM-6d28d9?style=flat-square&logo=ffmpeg&logoColor=white)](#)
[![WebAssembly](https://img.shields.io/badge/WebAssembly-6d28d9?style=flat-square&logo=webassembly&logoColor=white)](#)

</div>

| Component | Technology |
|:---|:---|
| **Build** | TypeScript + Vite |
| **Video/Audio** | FFmpeg WASM |
| **Images** | ImageMagick WASM |
| **Documents** | Pandoc |
| **OCR** | [PP-OCRv6 Small](https://huggingface.co/PaddlePaddle/PP-OCRv6_small_rec_onnx) (Apache-2.0), Tesseract.js for Russian, Korean, Arabic and Hindi |
| **Text-to-Speech** | Kokoro TTS (English), Kitten TTS 2 Mini and Pico (English and 14 other languages, Apache-2.0), phonemes from eSpeak NG (GPL-3.0-or-later) and misaki-js (Apache-2.0) |
| **Speech-to-Text** | Whisper via Transformers.js |
| **Summarization** | DistilBART / BART via Transformers.js |
| **Background Removal** | BiRefNet and BiRefNet-lite (MIT), with RMBG-1.4 as the fallback for phones, CPUs and weaker GPUs (weights licensed for non-commercial use only), via ONNX Runtime Web |
| **PDF** | pdfjs-dist + Fabric.js + pdf-lib |
| **3D Models** | Three.js |
| **Archives** | 7z-WASM, JSZip, pako |
| **Music Trackers** | libopenmpt |

<br>

---

<br>

## Usage

1. Go to **[morph.it](https://convert.utoggl.in/)** (or [convert.utoggl.in](https://convert.utoggl.in/))
2. Pick a tool from the home screen or drop files anywhere
3. Configure your options and hit the action button
4. Download your result — or keep working

<br>

---

<br>

<div align="center">

**GPL-2.0-or-later** &nbsp;|&nbsp; **Morph.it** &nbsp;|&nbsp; Fork of [Convert](https://github.com/p2r3/convert) by [p2r3](https://github.com/p2r3) &nbsp;|&nbsp; Image editors: a modified build of [PhotoCraft](https://github.com/storytold/photocraft) (MIT OR Apache-2.0, see [photocraft/](photocraft/README.md)) and [miniPaint](https://github.com/viliusle/miniPaint) by [viliusle](https://github.com/viliusle)

<br>

<img src="https://capsule-render.vercel.app/api?type=waving&color=0:4c1d95,50:7c3aed,100:a78bfa&height=120&section=footer" width="100%" />

</div>
