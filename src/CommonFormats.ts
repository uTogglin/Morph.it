import { FormatDefinition } from "src/FormatHandler"

export const Category = {
    DATA: "data",
    IMAGE: "image",
    VIDEO: "video",
    VECTOR: "vector",
    DOCUMENT: "document",
    TEXT: "text",
    AUDIO: "audio",
    ARCHIVE: "archive",
    SPREADSHEET: "spreadsheet",
    PRESENTATION: "presentation",
    FONT: "font",
    CODE: "code",
    MODEL: "model"
}

/**
 * Common format definitions which can be used to reduce boilerplate definitions
 */
const CommonFormats = {
    // images
    PNG: new FormatDefinition(
        "Portable Network Graphics",
        "png",
        "png",
        "image/png",
        Category.IMAGE
    ),
    JPEG: new FormatDefinition(
        "Joint Photographic Experts Group JFIF",
        "jpeg",
        "jpg",
        "image/jpeg",
        Category.IMAGE
    ),
    WEBP: new FormatDefinition(
        "WebP",
        "webp",
        "webp",
        "image/webp",
        Category.IMAGE
    ),
    AVIF: new FormatDefinition(
        "AV1 Image File Format",
        "avif",
        "avif",
        "image/avif",
        Category.IMAGE
    ),
    TIFF: new FormatDefinition(
        "Tagged Image File Format",
        "tiff",
        "tiff",
        "image/tiff",
        Category.IMAGE
    ),
    BMP: new FormatDefinition(
        "Microsoft Windows bitmap image",
        "bmp",
        "bmp",
        "image/bmp",
        Category.IMAGE
    ),
    GIF: new FormatDefinition(
        "CompuServe Graphics Interchange Format (GIF)",
        "gif",
        "gif",
        "image/gif",
        [Category.IMAGE, Category.VIDEO]
    ),
    SVG: new FormatDefinition(
        "Scalable Vector Graphics",
        "svg",
        "svg",
        "image/svg+xml",
        [Category.IMAGE, Category.VECTOR, Category.DOCUMENT]
    ),
    // texts
    JSON: new FormatDefinition(
        "JavaScript Object Notation",
        "json",
        "json",
        "application/json",
        Category.DATA
    ),
    XML: new FormatDefinition(
        "Extensible Markup Language",
        "xml",
        "xml",
        "application/xml",
        Category.DATA
    ),
    YML: new FormatDefinition(
        "YAML Ain't Markup Language",
        "yaml",
        "yml",
        "application/yaml",
        Category.DATA
    ),
    CSV: new FormatDefinition(
        "Comma Separated Values",
        "csv",
        "csv",
        "text/csv",
        Category.DATA
    ),
    TEXT: new FormatDefinition(
        "Plain Text",
        "text",
        "txt",
        "text/plain",
        Category.TEXT
    ),
    HTML: new FormatDefinition(
        "Hypertext Markup Language",
        "html",
        "html",
        "text/html",
        [Category.DOCUMENT, Category.TEXT]
    ),
    MD: new FormatDefinition(
        "Markdown Document",
        "markdown",
        "markdown",
        "text/markdown",
        [Category.DOCUMENT, Category.TEXT]
    ),
    BATCH: new FormatDefinition(
        "Windows Batch file",
        "batch",
        "bat",
        "text/windows-batch",
        Category.TEXT
    ),
    PYTHON: new FormatDefinition(
        "Python Script",
        "py",
        "py",
        "text/x-python",
        Category.CODE
    ),
    SH: new FormatDefinition(
        "Shell Script",
        "sh",
        "sh",
        "application/x-sh",
        Category.TEXT
    ),
    // audio
    MP3: new FormatDefinition(
        "MP3 Audio",
        "mp3",
        "mp3",
        "audio/mpeg",
        Category.AUDIO
    ),
    WAV: new FormatDefinition(
        "Waveform Audio File Format",
        "wav",
        "wav",
        "audio/wav",
        Category.AUDIO
    ),
    OGG: new FormatDefinition(
        "Ogg Audio",
        "ogg",
        "ogg",
        "audio/ogg",
        Category.AUDIO
    ),
    FLAC: new FormatDefinition(
        "Free Lossless Audio Codec",
        "flac",
        "flac",
        "audio/flac",
        Category.AUDIO
    ),
    // video
    MP4: new FormatDefinition(
        "MPEG-4 Part 14",
        "mp4",
        "mp4",
        "video/mp4",
        Category.VIDEO
    ),
    // archive
    ZIP: new FormatDefinition(
        "ZIP Archive",
        "zip",
        "zip",
        "application/zip",
        Category.ARCHIVE
    ),
    TAR: new FormatDefinition(
        "TAR Archive",
        "tar",
        "tar",
        "application/x-tar",
        Category.ARCHIVE
    ),
    TGZ: new FormatDefinition(
        "Gzip Compressed TAR Archive",
        "tgz",
        "tar.gz",
        "application/x-compressed-tar",
        Category.ARCHIVE
    ),
    GZ: new FormatDefinition(
        "GZIP Compressed File",
        "gz",
        "gz",
        "application/gzip",
        Category.ARCHIVE
    ),
    SEVEN_Z: new FormatDefinition(
        "7-Zip Archive",
        "7z",
        "7z",
        "application/x-7z-compressed",
        Category.ARCHIVE
    ),
    // documents
    PDF: new FormatDefinition(
        "Portable Document Format",
        "pdf",
        "pdf",
        "application/pdf",
        Category.DOCUMENT
    ),
    // documents - Microsoft Office
    DOCX: new FormatDefinition(
        "WordprocessingML Document",
        "docx",
        "docx",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        Category.DOCUMENT
    ),
    XLSX: new FormatDefinition(
        "SpreadsheetML Workbook",
        "xlsx",
        "xlsx",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        [Category.SPREADSHEET, Category.DOCUMENT]
    ),
    PPTX: new FormatDefinition(
        "PresentationML Presentation",
        "pptx",
        "pptx",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        [Category.PRESENTATION, Category.DOCUMENT]
    ),
    // fonts
    TTF: new FormatDefinition(
        "TrueType Font",
        "ttf",
        "ttf",
        "font/ttf",
        [Category.FONT]
    ),
    OTF: new FormatDefinition(
        "OpenType Font",
        "otf",
        "otf",
        "font/otf",
        [Category.FONT]
    ),
    WOFF: new FormatDefinition(
        "Web Open Font Format",
        "woff",
        "woff",
        "font/woff",
        [Category.FONT]
    ),
    WOFF2: new FormatDefinition(
        "Web Open Font Format 2.0",
        "woff2",
        "woff2",
        "font/woff2",
        [Category.FONT]
    ),
    // music notation
    MUSICXML: new FormatDefinition(
        "MusicXML",
        "musicxml",
        "musicxml",
        "application/vnd.recordare.musicxml+xml",
        Category.DOCUMENT
    ),
    MXL: new FormatDefinition(
        "MusicXML Compressed",
        "mxl",
        "mxl",
        "application/vnd.recordare.musicxml",
        Category.DOCUMENT
    ),
    EXE: new FormatDefinition(
        "Windows Portable Executable",
        "exe",
        "exe",
        "application/vnd.microsoft.portable-executable",
        Category.CODE
    ),
    // camera RAW formats
    DNG: new FormatDefinition(
        "Adobe Digital Negative",
        "dng",
        "dng",
        "image/x-adobe-dng",
        Category.IMAGE
    ),
    CR2: new FormatDefinition(
        "Canon RAW 2",
        "cr2",
        "cr2",
        "image/x-canon-cr2",
        Category.IMAGE
    ),
    NEF: new FormatDefinition(
        "Nikon Electronic Format",
        "nef",
        "nef",
        "image/x-nikon-nef",
        Category.IMAGE
    ),
    ARW: new FormatDefinition(
        "Sony Alpha RAW",
        "arw",
        "arw",
        "image/x-sony-arw",
        Category.IMAGE
    ),
    RAF: new FormatDefinition(
        "Fujifilm RAW",
        "raf",
        "raf",
        "image/x-fuji-raf",
        Category.IMAGE
    ),
    ORF: new FormatDefinition(
        "Olympus RAW Format",
        "orf",
        "orf",
        "image/x-olympus-orf",
        Category.IMAGE
    ),
    RW2: new FormatDefinition(
        "Panasonic RAW",
        "rw2",
        "rw2",
        "image/x-panasonic-rw2",
        Category.IMAGE
    ),
    CR3: new FormatDefinition(
        "Canon RAW 3",
        "cr3",
        "cr3",
        "image/x-canon-cr3",
        Category.IMAGE
    ),
    // additional formats
    CSS: new FormatDefinition(
        "CSS Stylesheet",
        "css",
        "css",
        "text/css",
        Category.CODE
    ),
    WMV: new FormatDefinition(
        "Windows Media Video",
        "wmv",
        "wmv",
        "video/x-ms-asf",
        Category.VIDEO
    ),
    TYPST: new FormatDefinition(
        "Typst Document",
        "typst",
        "typ",
        "text/typst",
        [Category.DOCUMENT, Category.TEXT]
    ),
    BRUH: new FormatDefinition(
        "BRUH Image",
        "bruh",
        "bruh",
        "image/x-bruh",
        Category.IMAGE
    ),
    MC_LANG: new FormatDefinition(
        "Minecraft Language Localization File",
        "minecraft-lang",
        "lang",
        "text/plain",
        Category.TEXT
    ),
    KRA: new FormatDefinition(
        "Krita Raster Archive (KRA)",
        "kra",
        "kra",
        "application/x-krita",
        Category.ARCHIVE
    ),
    KRZ: new FormatDefinition(
        "Krita Raster Archive (krz)",
        "krz",
        "krz",
        "application/x-krita",
        Category.ARCHIVE
    ),
    OBJ: new FormatDefinition(
        "Wavefront OBJ",
        "obj",
        "obj",
        "model/obj",
        Category.MODEL
    ),
    BBMODEL: new FormatDefinition(
        "Blockbench Project",
        "bbmodel",
        "bbmodel",
        "application/json",
        Category.MODEL
    ),
    BRARCHIVE: new FormatDefinition(
        "Minecraft Bedrock Archive",
        "brarchive",
        "brarchive",
        "image/x-brarchive",
        Category.ARCHIVE
    ),
    GMD: new FormatDefinition(
        "GDShare Level",
        "gmd",
        "gmd",
        "application/x-gmd+xml",
        Category.DATA
    ),
    GMD2: new FormatDefinition(
        "GDShare Level Archive",
        "gmd2",
        "gmd2",
        "application/x-gmd2+zip",
        [Category.ARCHIVE, Category.DATA]
    ),
    GDLVL: new FormatDefinition(
        "Geometry Dash Level",
        "gdlvl",
        "gdlvl",
        "application/x-gdlvl",
        Category.DATA
    ),
    SVGZ: new FormatDefinition(
        "Compressed Scalable Vector Graphics",
        "svgz",
        "svgz",
        "image/svg+xml",
        Category.ARCHIVE
    ),
    S16LE: new FormatDefinition(
        "PCM signed 16-bit little-endian",
        "s16le",
        "s16le",
        "audio/s16le",
        Category.AUDIO
    ),
    U8: new FormatDefinition(
        "PCM unsigned 8-bit",
        "u8",
        "u8",
        "audio/u8",
        Category.AUDIO
    ),
    S24LE: new FormatDefinition(
        "PCM signed 24-bit little-endian",
        "s24le",
        "s24le",
        "audio/s24le",
        Category.AUDIO
    ),
    S32LE: new FormatDefinition(
        "PCM signed 32-bit little-endian",
        "s32le",
        "s32le",
        "audio/s32le",
        Category.AUDIO
    ),
    F32LE: new FormatDefinition(
        "PCM 32-bit floating-point little-endian",
        "f32le",
        "f32le",
        "audio/f32le",
        Category.AUDIO
    ),
    F64LE: new FormatDefinition(
        "PCM 64-bit floating-point little-endian",
        "f64le",
        "f64le",
        "audio/f64le",
        Category.AUDIO
    ),
    S8: new FormatDefinition(
        "PCM signed 8-bit",
        "s8",
        "s8",
        "audio/s8",
        Category.AUDIO
    ),
    U16LE: new FormatDefinition(
        "PCM unsigned 16-bit little-endian",
        "u16le",
        "u16le",
        "audio/u16le",
        Category.AUDIO
    ),
    U24LE: new FormatDefinition(
        "PCM unsigned 24-bit little-endian",
        "u24le",
        "u24le",
        "audio/u24le",
        Category.AUDIO
    ),
    U32LE: new FormatDefinition(
        "PCM unsigned 32-bit little-endian",
        "u32le",
        "u32le",
        "audio/u32le",
        Category.AUDIO
    ),
    S16BE: new FormatDefinition(
        "PCM signed 16-bit big-endian",
        "s16be",
        "s16be",
        "audio/s16be",
        Category.AUDIO
    ),
    S24BE: new FormatDefinition(
        "PCM signed 24-bit big-endian",
        "s24be",
        "s24be",
        "audio/s24be",
        Category.AUDIO
    ),
    S32BE: new FormatDefinition(
        "PCM signed 32-bit big-endian",
        "s32be",
        "s32be",
        "audio/s32be",
        Category.AUDIO
    ),
    F32BE: new FormatDefinition(
        "PCM 32-bit floating-point big-endian",
        "f32be",
        "f32be",
        "audio/f32be",
        Category.AUDIO
    ),
    F64BE: new FormatDefinition(
        "PCM 64-bit floating-point big-endian",
        "f64be",
        "f64be",
        "audio/f64be",
        Category.AUDIO
    ),
    U16BE: new FormatDefinition(
        "PCM unsigned 16-bit big-endian",
        "u16be",
        "u16be",
        "audio/u16be",
        Category.AUDIO
    ),
    U24BE: new FormatDefinition(
        "PCM unsigned 24-bit big-endian",
        "u24be",
        "u24be",
        "audio/u24be",
        Category.AUDIO
    ),
    U32BE: new FormatDefinition(
        "PCM unsigned 32-bit big-endian",
        "u32be",
        "u32be",
        "audio/u32be",
        Category.AUDIO
    ),
    ICS: new FormatDefinition(
        "iCalendar",
        "ics",
        "ics",
        "text/calendar",
        Category.DATA
    ),
    VECTORDRAWABLE: new FormatDefinition(
        "Android Vector Drawable",
        "vectordrawable",
        "xml",
        "application/xml",
        [Category.IMAGE, Category.VECTOR]
    ),
    ELF: new FormatDefinition(
        "x86-64 Linux Executable and Linkable Format",
        "elf",
        "elf",
        "application/x-elf",
        Category.CODE
    ),
    WASM: new FormatDefinition(
        "WebAssembly Binary (Wasm)",
        "wasm",
        "wasm",
        "application/wasm",
        Category.CODE
    ),
    OM_PUZZLE: new FormatDefinition(
        "Opus Magnum puzzle",
        "puzzle",
        "puzzle",
        "application/x-opus-magnum-puzzle",
        Category.DATA
    ),
    OM_MOLECULE: new FormatDefinition(
        "Opus Magnum molecule",
        "molecule",
        "molecule",
        "application/x-opus-magnum-molecule",
        Category.DATA
    ),
    GLB: new FormatDefinition(
        "GL Transmission Format Binary",
        "glb",
        "glb",
        "model/gltf-binary",
        Category.MODEL
    ),
    GLTF: new FormatDefinition(
        "GL Transmission Format",
        "gltf",
        "gltf",
        "model/gltf+json",
        Category.MODEL
    ),
    STL: new FormatDefinition(
        "Stereolithography",
        "stl",
        "stl",
        "model/stl",
        Category.MODEL
    ),
    PLY: new FormatDefinition(
        "Polygon File Format",
        "ply",
        "ply",
        "model/x-ply",
        Category.MODEL
    ),
    FBX: new FormatDefinition(
        "Autodesk FBX",
        "fbx",
        "fbx",
        "application/vnd.autodesk.fbx",
        Category.MODEL
    ),
    DAE: new FormatDefinition(
        "COLLADA",
        "dae",
        "dae",
        "model/vnd.collada+xml",
        Category.MODEL
    ),
    THREEMF: new FormatDefinition(
        "3D Manufacturing Format",
        "3mf",
        "3mf",
        "model/3mf",
        Category.MODEL
    ),
    USDZ: new FormatDefinition(
        "Universal Scene Description Package",
        "usdz",
        "usdz",
        "model/vnd.usdz+zip",
        Category.MODEL
    ),
    USDA: new FormatDefinition(
        "Universal Scene Description (ASCII)",
        "usda",
        "usda",
        "model/vnd.usda",
        Category.MODEL
    ),
    USDC: new FormatDefinition(
        "Universal Scene Description (Binary)",
        "usdc",
        "usdc",
        "model/vnd.usdc",
        Category.MODEL
    ),
    USD: new FormatDefinition(
        "Universal Scene Description",
        "usd",
        "usd",
        "model/vnd.usd",
        Category.MODEL
    ),
    VRML: new FormatDefinition(
        "Virtual Reality Modeling Language",
        "vrml",
        "wrl",
        "model/vrml",
        Category.MODEL
    ),
    THREEDS: new FormatDefinition(
        "Autodesk 3D Studio",
        "3ds",
        "3ds",
        "image/x-3ds",
        Category.MODEL
    ),
    AMF: new FormatDefinition(
        "Additive Manufacturing File",
        "amf",
        "amf",
        "application/x-amf",
        Category.MODEL
    ),
    KMZ: new FormatDefinition(
        "Google Earth 3D Model",
        "kmz",
        "kmz",
        "application/vnd.google-earth.kmz",
        Category.MODEL
    ),
    VOX: new FormatDefinition(
        "MagicaVoxel Model",
        "vox",
        "vox",
        "model/x-vox",
        Category.MODEL
    ),
    MD2: new FormatDefinition(
        "Quake II Model",
        "md2",
        "md2",
        "model/x-md2",
        Category.MODEL
    ),
    PCD: new FormatDefinition(
        "Point Cloud Data",
        "pcd",
        "pcd",
        "model/x-pcd",
        Category.MODEL
    ),
    XYZ: new FormatDefinition(
        "XYZ Point Cloud",
        "xyz",
        "xyz",
        "model/x-xyz",
        Category.MODEL
    ),
    JS: new FormatDefinition(
        "Javascript Source File",
        "js",
        "js",
        "text/javascript",
        Category.CODE
    ),
    C: new FormatDefinition(
        "C Source File",
        "c",
        "c",
        "text/x-c",
        Category.CODE
    ),
    CPP: new FormatDefinition(
        "C++ Source File",
        "cpp",
        "cpp",
        "text/x-c++src",
        Category.CODE
    ),
    RUST: new FormatDefinition(
        "Rust Source File",
        "rs",
        "rs",
        "text/rust",
        Category.CODE
    ),
    JSONL: new FormatDefinition(
        "JSON Lines",
        "jsonl",
        "jsonl",
        "application/jsonl",
        Category.DATA
    ),
    TSV: new FormatDefinition(
        "Tab Separated Values",
        "tsv",
        "tsv",
        "text/tab-separated-values",
        Category.DATA
    ),
    TEXT_UTF1: new FormatDefinition(
        "Plain Text (UTF-1)",
        "UTF-1",
        "txt",
        "text/plain; charset=UTF-1",
        Category.TEXT
    ),
    TEXT_UTF7: new FormatDefinition(
        "Plain Text (UTF-7)",
        "UTF-7",
        "txt",
        "text/plain; charset=UTF-7",
        Category.TEXT
    ),
    TEXT_UTF8_MOD: new FormatDefinition(
        "Plain Text (UTF-8-Mod)",
        "UTF-8-Mod",
        "txt",
        "text/plain; charset=UTF-8-Mod",
        Category.TEXT
    ),
    TEXT_UTF_EBCDIC: new FormatDefinition(
        "Plain Text (UTF-EBCDIC)",
        "UTF-EBCDIC",
        "txt",
        "text/plain; charset=UTF-EBCDIC",
        Category.TEXT
    ),
    MTS: new FormatDefinition(
        "AVCHD Video",
        "mts",
        "mts",
        "video/mp2t",
        Category.VIDEO
    ),
    M2TS: new FormatDefinition(
        "Blu-ray BDMV Video",
        "m2ts",
        "m2ts",
        "video/mp2t",
        Category.VIDEO
    ),
    M4B: new FormatDefinition(
        "MPEG-4 Audiobook",
        "m4b",
        "m4b",
        "audio/mp4",
        Category.AUDIO
    ),
    ICO: new FormatDefinition(
        "Microsoft Windows ICO",
        "ico",
        "ico",
        "image/vnd.microsoft.icon",
        Category.IMAGE
    )
}

export default CommonFormats