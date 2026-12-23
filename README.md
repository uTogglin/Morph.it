<div align="center">

# Morph.it

**Drop a file. Change what it is.**<br>
A free file converter and a set of file tools that run in your browser.

[![Live site](https://img.shields.io/badge/Live_site-convert.utoggl.in-bda2ff?style=for-the-badge&labelColor=121214)](https://convert.utoggl.in/)
[![Licence](https://img.shields.io/badge/Licence-GPL_2.0_or_later-bda2ff?style=for-the-badge&labelColor=121214)](LICENSE)

<img src="docs/screenshots/home.webp" alt="The home page of Morph.it: a drop area, and the eight tools below it" width="90%" />

</div>

## What is Morph.it?

Many online converters stay within one kind of file and want you to upload it. Morph.it does the work on your own device, with WebAssembly and AI models that run in the browser. It also converts between kinds of files: a video into a PDF, or a drawing into a picture.

There is no account and nothing to install. A few functions do use an online service. They are marked **Online** and listed under [Privacy](#privacy).

Morph.it is a fork of [p2r3/convert](https://github.com/p2r3/convert), which made the converter and most of its format support. Morph.it adds the other seven tools and a new design.

## Tools

| Tool | What it does |
|:---|:---|
| [Convert](#convert) | Changes files into 700+ formats |
| [Compress](#compress) | Makes videos smaller |
| [Image tools](#image-tools) | Removes backgrounds and objects, resizes, and has a full photo editor |
| [Text and speech](#text-and-speech) | Reads text aloud and writes down speech |
| [Summarize](#summarize) | Shortens documents and web pages |
| [OCR](#ocr) | Gets text out of pictures and scans |
| [PDF editor](#pdf-editor) | Edits, signs, redacts, merges and sorts pages |
| [Video editor](#video-editor) | Several tracks, titles, effects, colour and sound |

### Convert

<img src="docs/screenshots/convert.webp" alt="Six files of different kinds on the Convert page, with a format chosen for each kind" width="90%" />

- Put different files on the table together and choose a format for each kind: pictures, video, sound, documents.
- If there is no direct way between two formats, it looks for a route through other formats.
- Settings that fit the chosen format, such as size, quality, codec, bitrate, frame rate and sample rate.
- Archives can be opened and their contents converted. Files can also just be packed as ZIP, 7Z, TAR, TAR.GZ or GZ.
- Several files are converted at the same time where possible, and single files can be skipped.
- Simple mode shows the usual formats. Advanced mode shows every format and engine.

See [Supported formats](#supported-formats).

### Compress

<img src="docs/screenshots/compress.webp" alt="A video that became 74% smaller, with the sizes before and after" width="90%" />

- Aim for a quality, or for a largest file size. There are ready limits for Discord and X, or type your own.
- H.264, H.265 or WebM (VP9). If the browser can't make H.265, H.264 is used.

### Image tools

<img src="docs/screenshots/image.webp" alt="An arctic fox with the background removed, with a slider between before and after" width="90%" />

- **Remove backgrounds** on your device, and compare before and after. **Fast** is a download of about 120 MB, **Fine detail** about 500 MB. They need a graphics card with WebGPU and 16-bit shaders. Other devices use a lighter model: a download of about 95 MB for the processor, or about 170 MB for a graphics card.
- **Remove an object** by painting over it, **resize**, or put a colour behind the picture.
- **Make or change a picture with AI** (Online), with your own OpenRouter key.
- Several pictures at once, with undo for each step.

The **full photo editor** opens from the same page. It has layers, masks, selections, brushes, text, filters and adjustments, and opens and saves PSD files. It is a modified build of [PhotoCraft](https://github.com/storytold/photocraft). The older, simpler editor, based on [miniPaint](https://github.com/viliusle/miniPaint), is still there as the classic editor.

<img src="docs/screenshots/image-editor.webp" alt="A painting open in the full photo editor, with tools on the left and layers on the right" width="90%" />

### Text and speech

<img src="docs/screenshots/speech.webp" alt="A text being read aloud, with the current word marked and the sound below" width="90%" />

- **Read aloud:** voices for English and 14 more languages, with adjustable speed. The word being read is marked, and a click on a word jumps there. Saves as MP3.
- **Write down speech** from a sound or video file, or from the microphone. There are four Whisper models to choose from. The result can be corrected and saved as text, or as SRT or VTT subtitles.

### Summarize

<img src="docs/screenshots/summarize.webp" alt="A text of 601 words beside its summary of 102 words" width="90%" />

Shortens pasted text, documents and web pages to a length of 50 to 500 words. There are three models, from fast to best. A summary can leave things out or get them wrong, so check what matters.

### OCR

<img src="docs/screenshots/ocr.webp" alt="A book page beside its text, with the same line marked in both" width="90%" />

- Reads pictures and scanned PDFs in 14 languages.
- The picture and the text are linked: choose a line in one and it is marked in the other.
- The text can be edited, copied, saved and read aloud.

### PDF editor

<img src="docs/screenshots/pdf.webp" alt="A document open in the PDF editor" width="90%" />

- **On the page:** text, drawing, highlighting, redaction, pictures, shapes and comments.
- **Signature:** sign once and use it again. It is kept on your device.
- **Fonts:** see the fonts of a document and replace them in the text itself. Choose from open fonts or add your own font file.
- **Pages:** merge PDFs, add pictures or blank pages, and copy, sort, turn, delete or extract pages.
- **More:** watermark, export of the pictures in a PDF, and one undo history for everything.

A signature here is a drawing of your signature, not a digital certificate. Changing a PDF that was signed digitally breaks that signature, and the editor asks first.

### Video editor

<img src="docs/screenshots/video.webp" alt="Three clips and a sound track on the timeline of the video editor" width="90%" />

- Several tracks for video, sound and titles. Split, trim, crop and turn clips, and change their speed.
- Titles, stickers, transitions, effects, layouts, and movement with keyframes.
- Colour correction, colour files (LUT), removal of a colour such as a green screen, and scene detection.
- Volume, fades and an equaliser. The sound of a clip can be detached.
- Projects can be saved and opened later. A project file doesn't contain the videos, so you choose those again.
- Export as MP4 or WebM.

## Look and settings

<img src="docs/screenshots/settings.webp" alt="The settings panel with three backgrounds, accent colours and the settings of the open page" width="90%" />

- Three backgrounds: black, violet and light. Eight accent colours or any of your own, of which three can be saved.
- The settings are a panel beside the page. It shows the settings of the open tool first and can be searched.
- Files can be downloaded automatically or collected under Finished files.
- A sound tells you that a conversion is done, and a notification too if you are in another tab.
- Works on phones too.

<img src="docs/screenshots/light.webp" alt="The Convert page with the light background" width="90%" />

<p>
<img src="docs/screenshots/phone-home.webp" alt="The home page on a phone" width="32%" />
<img src="docs/screenshots/phone-convert.webp" alt="The Convert page on a phone" width="32%" />
</p>

## Supported formats

Some formats can only be read, or only be written.

| Kind | Examples |
|:---|:---|
| **Pictures** | PNG, JPEG, WebP, GIF, SVG, TIFF, BMP, ICO, HEIF, AVIF, JP2, JXL, QOI, VTF, Aseprite, DjVu, OpenRaster, GIMP XCF, Radiance HDR, EMF, WMF, camera raw (CR2, CR3, NEF, ARW, RAF, PEF, 3FR and more) |
| **Video** | MP4, AVI, MKV, WebM, MOV, FLV and many more through FFmpeg |
| **Sound** | MP3, WAV, OGG, FLAC, AAC, WMA, MIDI, MOD, XM, S3M, IT, QOA, Wwise WEM, SoundFont, DLS, 8SVX, XMA, DSD (DFF, DSF), MOGG |
| **Documents** | PDF, DOCX, XLSX, PPTX, HTML, Markdown, EPUB, RTF, LaTeX, Typst, ODT and more through Pandoc |
| **Subtitles** | SRT, WebVTT, ASS, SSA, SUB, SBV, SMI, LRC |
| **E-mail and contacts** | EML, MSG, MBOX, MHTML, vCard, iCalendar |
| **Data** | JSON, XML, YAML, CSV, SQL, SQLite, NBT (Minecraft), Anki decks, OFX, QIF, playlists, Intel HEX, S-Record |
| **Maps** | GeoJSON, GPX, KML, KMZ, OSM |
| **Embroidery** | DST, PES, EXP, JEF; reads VP3 |
| **Archives** | ZIP, 7Z, TAR, TAR.GZ, GZ, LZH; reads RAR, CBR, XZ, BZ2, ZST, ISO, CAB, DEB, RPM, DMG, MSI and disk images |
| **3D models** | GLB, STL, OBJ, PLY, 3MF; reads STEP, IGES, BREP |
| **Drawings** | DXF; reads DWG |
| **Fonts** | TTF, OTF, WOFF, WOFF2, TTC, OTC |
| **Games** | Doom WAD, Beat Saber replays (BSOR), Scratch 3 (SB3), Portal 2 demos, VTF textures, Minecraft regions and packs, Roblox models and places, TIC-80, Flipnotes, chess games |
| **Other** | Base64, hex, URL encoding, Python turtle graphics, Windows programs, SSH keys (OpenSSH, PuTTY), text encodings, ANSI art, Haiku packages, Qt resources |

## Privacy

Your files are worked on in your browser. There is no account and no upload to a Morph.it server. These functions send something to another service, and only when you use them:

| Function | What is sent | To |
|:---|:---|:---|
| Make or change a picture with AI | Your words, and the picture if you change one | OpenRouter, with your key |
| Remove backgrounds with remove.bg (off by default; the service is closing down) | The picture | remove.bg, with your key |
| Open a picture, or summarise a web page, by its address | The request for that page or picture | That website |
| Open blocked web pages | The address of the page | allorigins.win or codetabs.com |

The app also downloads parts of itself when they are needed: libraries from jsDelivr, unpkg and GitHub, AI models from Hugging Face, and fonts from Google Fonts and Fontsource. As with any download, those services see your IP address. They don't get your files. AI models can be kept on the device, so that they are downloaded only once.

**Privacy mode** removes place, camera, names and dates from saved files, and gives files for online services a random name. Your settings, keys and the names of recent files are stored in your browser. "Reset everything" in the settings clears them.

## Run it yourself

You need [Git](https://git-scm.com/) and [Bun](https://bun.sh/).

```sh
git clone --recursive https://github.com/uTogglin/Morph.it.git
cd Morph.it
bun install
bun run dev
```

`--recursive` matters: some formats are Git submodules. If you left it out, run `git submodule update --init --recursive`.

To put it on a web server:

```sh
bun run build
bun run cache:build   # optional: stores the list of formats, so the first start is faster
```

Then serve the folder `dist` at the root of a domain. `bun run preview` shows the result on your computer.

`bun run desktop:start` builds and opens the desktop version with Electron.

With Docker, a finished image is at `ghcr.io/utogglin/morph.it`:

```sh
docker run -p 8080:80 ghcr.io/utogglin/morph.it:latest
```

Then open `http://localhost:8080`. `bun run docker` builds the image from the source instead.

## Built with

| Part | Technology |
|:---|:---|
| Build | TypeScript, Vite |
| Video and sound | FFmpeg, WebCodecs, Mediabunny |
| Pictures | ImageMagick |
| Documents | Pandoc, Typst |
| PDF | PDF.js, pdf-lib, Fabric.js |
| OCR | PP-OCRv6 Small; Tesseract.js for Russian, Korean, Arabic, Hindi and weaker devices |
| Reading aloud | Kitten TTS 2 (15 languages), Kokoro (English), eSpeak NG and misaki for pronunciation |
| Writing down speech | Whisper |
| Summaries | DistilBART and BART |
| Backgrounds | BiRefNet and BiRefNet-lite, Lumen Cutout on other devices |
| Removing objects | MI-GAN and LaMa |
| Running the models | ONNX Runtime Web, Transformers.js |
| 3D models | Three.js, Open CASCADE |
| Archives | 7-Zip, JSZip, pako |
| Music modules | libopenmpt |

## Licence and credits

Morph.it's own code is licensed under the **GNU General Public License, version 2 or later** ([LICENSE](LICENSE)). Some parts it is shipped with need version 3, so the app as a whole is distributed under the terms of [version 3](LICENSES/GPL-3.0.txt). [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md) lists those parts and the AI models with their licences, and explains this.

- [Convert](https://github.com/p2r3/convert) by [p2r3](https://github.com/p2r3) and its contributors: the project this is a fork of
- [PhotoCraft](https://github.com/storytold/photocraft): the full photo editor, a modified build (MIT or Apache-2.0, see [photocraft/](photocraft/README.md))
- [miniPaint](https://github.com/viliusle/miniPaint) by [viliusle](https://github.com/viliusle): the classic editor (MIT)

The pictures in this file use public-domain and CC0 material, listed in [docs/screenshots/SOURCES.md](docs/screenshots/SOURCES.md).
