import CommonFormats from "src/CommonFormats.ts";
import type { FileData, FileFormat, FormatHandler } from "../FormatHandler.ts";
import { getBaseName } from "../utils/file-utils.ts";
import type FFmpegHandler from "./FFmpeg.ts";

// Audiobooks are speech, so this is plenty and keeps the files small
const BITRATE = "64k";
const CHANNELS = "1";

interface Chapter {
  start: number;
  end: number;
  title: string;
}

interface MediaInfo {
  title?: string;
  artist?: string;
  chapters: Chapter[];
}

/** Drops characters that file names can't have on Windows, macOS or FAT-formatted MP3 players */
const safeName = (s: string) =>
  s
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+|\.+$/g, "")
    .slice(0, 80)
    .trim() || "Untitled";

/** Reads the title, artist and chapter list from `ffmpeg -i` output */
export function parseMediaInfo(lines: string[]): MediaInfo {
  const info: MediaInfo = { chapters: [] };
  let section: "none" | "format" | "chapter" | "stream" = "none";
  for (const line of lines) {
    const chapter = line.match(/^\s+Chapter #\d+:\d+: start (-?[\d.]+), end (-?[\d.]+)/);
    if (chapter) {
      info.chapters.push({ start: Number(chapter[1]), end: Number(chapter[2]), title: "" });
      section = "chapter";
      continue;
    }
    if (/^\s+Stream #/.test(line)) section = "stream";
    else if (line.startsWith("Input #0")) section = "format";
    const tag = line.match(/^\s+(\w+)\s*: (.*)$/);
    if (!tag) continue;
    const [, key, value] = tag;
    if (section === "chapter" && key === "title") info.chapters.at(-1)!.title = value.trim();
    if (section === "format" && key === "title") info.title ??= value.trim();
    if (section === "format" && (key === "artist" || key === "album_artist")) info.artist ??= value.trim();
  }
  return info;
}

/** Splits an M4B or M4A audiobook into one MP3 per chapter, in a folder named after the book */
class chapterSplitHandler implements FormatHandler {
  public name = "chapterSplit";
  public ready = false;
  public supportedFormats: FileFormat[] = [
    CommonFormats.M4B.builder("m4b").allowFrom(),
    CommonFormats.M4B.builder("m4a").allowFrom().named("MPEG-4 Audio").withFormat("m4a").withExt("m4a"),
    // Its own format: as plain MP3, ordinary routes to MP3 could pick the splitter
    CommonFormats.MP3.builder("mp3-chapters").allowTo().named("MP3 Audio, one file per chapter").withFormat("mp3-chapters"),
  ];

  #ffmpeg?: FFmpegHandler;

  async init() {
    this.ready = true;
  }

  cancel() {
    this.#ffmpeg?.cancel();
  }

  async doConvert(inputFiles: FileData[], inputFormat: FileFormat): Promise<FileData[]> {
    // Shares the main FFmpeg handler; imported here because the handler list imports this file
    const handlers = (await import("./index.ts")).default;
    const ffmpeg = handlers.find(h => h.name === "FFmpeg") as FFmpegHandler | undefined;
    if (!ffmpeg) throw new Error("FFmpeg is unavailable.");
    if (!ffmpeg.ready) await ffmpeg.init();
    this.#ffmpeg = ffmpeg;

    let privacy = false;
    try { privacy = localStorage.getItem("convert-privacy") === "true"; } catch {}

    const outputFiles: FileData[] = [];
    const inputName = `input.${inputFormat.extension}`;
    for (const file of inputFiles) {
      const probe = await ffmpeg.run(["-hide_banner", "-i", inputName], { name: inputName, bytes: file.bytes });
      const info = parseMediaInfo(probe.log.split("\n"));
      const chapters = info.chapters
        .filter(c => c.end - c.start >= 0.5)
        .map((c, i) => ({ ...c, title: c.title || `Chapter ${i + 1}` }));
      if (!chapters.length) throw new Error(`${file.name} has no chapter markers to split by.`);

      const title = info.title || getBaseName(file.name.split("/").pop()!);
      const folder = safeName(info.artist ? `${info.artist} - ${title}` : title);
      const width = Math.max(2, String(chapters.length).length);

      for (const [i, chapter] of chapters.entries()) {
        const tags = [
          `title=${chapter.title}`,
          `album=${title}`,
          ...(info.artist ? [`artist=${info.artist}`] : []),
          `track=${i + 1}/${chapters.length}`,
        ];
        // One FFmpeg run per chapter keeps memory to the input plus one chapter
        const { log, output } = await ffmpeg.run([
          "-hide_banner",
          "-ss", chapter.start.toFixed(3), "-to", chapter.end.toFixed(3), "-i", inputName,
          "-map", "0:a:0", "-vn", "-c:a", "libmp3lame", "-b:a", BITRATE, "-ac", CHANNELS,
          "-map_metadata", "-1", "-map_chapters", "-1", "-id3v2_version", "3",
          ...(privacy ? [] : tags.flatMap(tag => ["-metadata", tag])),
          "output.mp3",
        ], { name: inputName, bytes: file.bytes }, "output.mp3");
        if (!output?.length) throw new Error(`FFmpeg produced no audio for chapter ${i + 1}: ${log.slice(-300)}`);
        outputFiles.push({
          name: `${folder}/${String(i + 1).padStart(width, "0")} - ${safeName(chapter.title)}.mp3`,
          bytes: output,
        });
      }
    }
    return outputFiles;
  }
}

export default chapterSplitHandler;
