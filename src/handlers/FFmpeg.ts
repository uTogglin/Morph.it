import { FinalError } from "../utils/final-error.ts";
import type { FileData, FileFormat, FormatHandler } from "../FormatHandler.ts";
import { getBaseName } from "../utils/file-utils.ts";

import { FFmpeg } from "@ffmpeg/ffmpeg";
import type { LogEvent } from "@ffmpeg/ffmpeg";

import mime from "mime";
import normalizeMimeType from "../normalizeMimeType.ts";
import CommonFormats from "src/CommonFormats.ts";
import { extraFFmpegArgs, extraFFmpegFormats } from "./ffmpegFormats.ts";
import { cdnUrlPreload, cdnUrlSync } from "../cdn.ts";
import { getCachedFFmpegFormats, markFFmpegCacheCurrent } from "./ffmpeg-cache.ts";
import { getCopyArgs, isCleanCopy, mayCopyTracks, needsOrderCheck } from "./ffmpeg-copy.ts";

class FFmpegHandler implements FormatHandler {

  static formatNames: Map<string, string> = new Map([
    ["mp4", CommonFormats.MP4.name],
    ["m4a", "MPEG-4 Audio"],
    ["flac", CommonFormats.FLAC.name],
    ["wav", CommonFormats.WAV.name],
    ["mp3", CommonFormats.MP3.name],
    ["ogg", CommonFormats.OGG.name],
    ["matroska", "Matroska / WebM"],
    ["mov", "QuickTime / MOV"],
    ["3gp", "3GPP Multimedia Container"],
    ["3g2", "3GPP2 Multimedia Container"],
    ["asf", "Windows Media Video (ASF)"]
  ]);

  public name: string = "FFmpeg";
  public supportedFormats: FileFormat[] = [];
  public ready: boolean = false;

  #ffmpeg?: FFmpeg;

  #stdout: string = "";
  handleStdout (log: LogEvent) {
    this.#stdout += log.message + "\n";
  }
  clearStdout () {
    this.#stdout = "";
  }
  async getStdout (callback: () => void | Promise<void>) {
    if (!this.#ffmpeg) return "";
    this.clearStdout();
    const boundHandler = this.handleStdout.bind(this);
    this.#ffmpeg.on("log", boundHandler);
    try {
      await callback();
    } finally {
      this.#ffmpeg.off("log", boundHandler);
    }
    return this.#stdout;
  }

  async loadFFmpeg () {
    if (!this.#ffmpeg) return;
    // Use the URL pre-resolved during init() — avoids a network HEAD request
    // (via cdnUrl) on every reload, which happens before each conversion.
    return await this.#ffmpeg.load({
      coreURL: cdnUrlSync("ffmpegCore")
    });
  }
  terminateFFmpeg () {
    if (!this.#ffmpeg) return;
    this.#ffmpeg.terminate();
  }
  async reloadFFmpeg () {
    if (!this.#ffmpeg) return;
    this.terminateFFmpeg();
    await this.loadFFmpeg();
  }
  /**
   * FFmpeg tends to run out of memory (?) with an "index out of bounds"
   * message sometimes. Other times it just stalls, irrespective of any timeout.
   *
   * This wrapper restarts FFmpeg when it crashes with that OOB error, and
   * forces a Promise-level timeout as a fallback for when it stalls.
   * @param args CLI arguments, same as in `FFmpeg.exec()`.
   * @param timeout Max execution time in milliseconds. `-1` for no timeout (default).
   * @param attempts Amount of times to attempt execution. Default is 1.
   */
  async execSafe (args: string[], timeout: number = -1, attempts: number = 1): Promise<void> {
    if (!this.#ffmpeg) throw new Error("Handler not initialized.");
    try {
      if (timeout === -1) {
        await this.#ffmpeg.exec(args);
      } else {
        await Promise.race([
          this.#ffmpeg.exec(args, timeout),
          new Promise((_, reject) => setTimeout(reject, timeout))
        ]);
      }
    } catch (e) {
      // @ffmpeg/ffmpeg 0.13 rejects with an Error, older versions with a string.
      const message = e instanceof Error ? e.message : e;
      if (!e || (
        typeof message === "string"
        && message.includes("out of bounds")
        && attempts > 1
      )) {
        await this.reloadFFmpeg();
        return await this.execSafe(args, timeout, attempts - 1);
      }
      console.error(e);
      throw e;
    }
  }

  #starting?: Promise<void>;
  /** Files of a batch can ask for this at the same time, so they share one start */
  init (): Promise<void> {
    return this.#starting ??= this.#start().finally(() => this.#starting = undefined);
  }

  async #start () {

    // Resolve the FFmpeg core URL once, so every later reloadFFmpeg() can read
    // it synchronously via cdnUrlSync() instead of re-probing the CDN.
    await cdnUrlPreload("ffmpegCore");

    this.#ffmpeg = new FFmpeg();

    // Each conversion loads FFmpeg afresh, so there is no need to do that here
    const cachedFormats = getCachedFFmpegFormats();
    if (cachedFormats) {
      this.supportedFormats = cachedFormats;
      this.ready = true;
      return;
    }

    this.supportedFormats = [];
    await this.loadFFmpeg();

    const getMuxerDetails = async (muxer: string) => {

      const stdout = await this.getStdout(async () => {
        await this.execSafe(["-hide_banner", "-h", "muxer=" + muxer], 3000, 5);
      });

      return {
        extension: stdout.split("Common extensions: ")[1].split(".")[0].split(",")[0],
        mimeType: stdout.split("Mime type: ")[1].split("\n")[0].split(".").slice(0, -1).join(".")
      };
    }

    const stdout = await this.getStdout(async () => {
      await this.execSafe(["-formats", "-hide_banner"], 3000, 5);
    });
    // The table starts after a dashed line. FFmpeg 9 added a third flag column
    // ("d" = capture device), so match the columns instead of splitting on spaces.
    const lines = stdout.split(/^ -{2,}$/m)[1]?.split("\n");
    if (!lines) throw new Error("Could not read the FFmpeg format list.");

    for (const line of lines) {

      const match = line.match(/^ ([D ][E ])([d ]?) *(\S+) *(.*)$/);
      if (!match || match[2] === "d") continue;

      const flags = match[1];
      const description = match[4].replace(/\s+/g, " ").trim();
      const formats = match[3].split(",");

      if (description.startsWith("piped ")) continue;
      if (description.toLowerCase().includes("subtitle")) continue;
      if (description.toLowerCase().includes("manifest")) continue;
      if (/\btesting\b/i.test(description)) continue;

      for (const format of formats) {

        let primaryFormat = formats[0];
        if (primaryFormat === "png") primaryFormat = "apng";

        let extension, mimeType;
        try {
          // "matroska,webm" and the like: prefer the format's own details
          const own = format === formats[0] ? null : await getMuxerDetails(format).catch(() => null);
          const details = own ?? await getMuxerDetails(primaryFormat);
          extension = details.extension;
          mimeType = details.mimeType;
        } catch (e) {
          extension = format;
          mimeType = mime.getType(format) || ("video/" + format);
        }
        mimeType = normalizeMimeType(mimeType);

        let category = mimeType.split("/")[0];
        if (
          description.includes("PCM")
          || description.includes("PWM")
          || primaryFormat === "aptx"
          || primaryFormat === "aptx_hd"
          || primaryFormat === "codec2"
          || primaryFormat === "codec2raw"
          || primaryFormat === "apm"
          || primaryFormat === "alp"
        ) {
          category = "audio";
          mimeType = "audio/" + mimeType.split("/")[1];
        } else if (
          category !== "audio"
          && category !== "video"
          && category !== "image"
        ) {
          if (description.toLowerCase().includes("audio")) category = "audio";
          else category = "video";
        }

        const name = FFmpegHandler.formatNames.get(format) || (description + (formats.length > 1 ? (" / " + format) : ""));
        this.supportedFormats.push({
          name,
          format,
          extension,
          mime: mimeType,
          from: flags.includes("D"),
          to: flags.includes("E"),
          internal: format,
          category,
          lossless: ["png", "bmp", "tiff"].includes(format)
        });

      }

    }

    // ====== Manual fine-tuning ======

    const prioritize = ["webm", "mp4", "gif", "wav"];
    prioritize.reverse();

    this.supportedFormats.sort((a, b) => {
      const priorityIndexA = prioritize.indexOf(a.format);
      const priorityIndexB = prioritize.indexOf(b.format);
      return priorityIndexB - priorityIndexA;
    });

    // AV1 doesn't seem to be included in WASM FFmpeg
    const avifIdx = this.supportedFormats.findIndex(c => c.mime === "image/avif");
    if (avifIdx >= 0) this.supportedFormats.splice(avifIdx, 1);
    // HEVC encoding stalls in WASM FFmpeg, but decoding works fine
    const hevcIdx = this.supportedFormats.findIndex(c => c.internal === "hevc");
    if (hevcIdx !== -1) this.supportedFormats[hevcIdx].to = false;
    // These can be muxed, but FFmpeg WASM has no encoder for their codecs (or
    // needs special input), so converting to them always fails.
    const notWritable = new Set([
      "ac4", "aea", "amr", "apv", "argo_cvg", "avs2", "avs3", "bit", "cavsvideo",
      "codec2", "codec2raw", "evc", "fifo", "gsm", "iamf", "ilbc", "lc3", "mcc",
      "obu", "oma", "pdv", "rcwt", "spx", "vc1", "vc1test", "vvc"
    ]);
    for (const f of this.supportedFormats) {
      if (notWritable.has(f.internal)) f.to = false;
    }
    // Lyrics are text; the subtitle handler reads and writes them.
    this.supportedFormats = this.supportedFormats.filter(f => (f.from || f.to) && f.internal !== "lrc");
    // RTSP stalls when attempted
    const rtspIdx = this.supportedFormats.findIndex(c => c.internal === "rtsp");
    if (rtspIdx >= 0) this.supportedFormats.splice(rtspIdx, 1);

    // The ADTS muxer writes what the AAC demuxer reads
    for (const f of this.supportedFormats) {
      if (f.format === "adts") f.format = "aac";
    }

    // Add .qta (QuickTime Audio) support - uses same mov demuxer
    this.supportedFormats.push({
      name: "QuickTime Audio",
      format: "qta",
      extension: "qta",
      mime: "video/quicktime",
      from: true,
      to: true,
      internal: "mov",
      category: "audio"
    });

    // More names for containers FFmpeg lists under another extension
    this.supportedFormats.push(
      CommonFormats.WMV.builder("asf").allowFrom().allowTo(),
      CommonFormats.MTS.builder("mpegts").allowFrom(),
      CommonFormats.M2TS.builder("mpegts").allowFrom(),
      CommonFormats.M4B.builder("m4a").allowFrom()
    );
    // Xbox 360 audio is a WAV file with its own codec, which FFmpeg only decodes
    for (const extension of ["xma", "xma2"]) this.supportedFormats.push({
      name: "Xbox 360 Audio",
      format: extension,
      extension,
      mime: "audio/x-xma",
      from: true,
      to: false,
      internal: "wav",
      category: "audio"
    });

    // Normalize Bink metadata to ensure ".bik" files are detected by extension.
    const binkFormats = this.supportedFormats.filter(f =>
      f.internal === "bink"
      || f.format === "bink"
      || f.extension === "bik"
    );
    if (binkFormats.length > 0) {
      for (const binkFormat of binkFormats) {
        binkFormat.name = "Bink Video";
        binkFormat.format = "bik";
        binkFormat.extension = "bik";
        binkFormat.mime = "video/x-bink";
        binkFormat.from = true;
        binkFormat.to = false;
        binkFormat.internal = "bink";
        binkFormat.category = "video";
      }
    }

    // Add PNG explicitly - FFmpeg otherwise treats both PNG and
    // APNG as the same thing. As output, it's the first frame of a video.
    this.supportedFormats.push(CommonFormats.PNG.builder("png").allowFrom().allowTo().markLossless());
    this.supportedFormats.push(CommonFormats.JPEG.builder("jpeg").allowTo());
    // FFmpeg reads WebP through a demuxer with another name than its muxer
    if (this.supportedFormats.some(f => f.internal === "webp_anim" && f.from)) {
      this.supportedFormats.push(CommonFormats.WEBP.builder("webp_anim").allowFrom());
    }
    this.supportedFormats.push(...extraFFmpegFormats());

    this.#ffmpeg.terminate();

    markFFmpegCacheCurrent();
    this.ready = true;
  }

  /**
   * Abort an in-progress doConvert by terminating the FFmpeg worker.
   * The pending exec() promise will reject, propagating up to the caller.
   */
  cancel () {
    this.terminateFFmpeg();
  }

  /** One plain FFmpeg run in a fresh instance, for handlers that build their own command */
  async run (args: string[], input: FileData, outputName?: string): Promise<{ log: string, output?: Uint8Array }> {
    if (!this.#ffmpeg) throw new Error("Handler not initialized.");
    await this.reloadFFmpeg();
    await this.#ffmpeg.writeFile(input.name, new Uint8Array(input.bytes));
    const log = await this.getStdout(async () => {
      await this.#ffmpeg!.exec(args);
    });
    if (!outputName) return { log };
    const output = await this.#ffmpeg.readFile(outputName).catch(() => undefined);
    return { log, output: output instanceof Uint8Array ? output : undefined };
  }

  async doConvert (
    inputFiles: FileData[],
    inputFormat: FileFormat,
    outputFormat: FileFormat,
    args?: string[]
  ): Promise<FileData[]> {

    if (!this.#ffmpeg) {
      throw new Error("Handler not initialized.");
    }

    await this.reloadFFmpeg();

    let forceFPS = 0;
    if (inputFormat.mime === "image/png" || inputFormat.mime === "image/jpeg") {
      forceFPS = inputFiles.length < 30 ? 1 : 30;
    }

    let fileIndex = 0;
    let listString = "";
    for (const file of inputFiles) {
      const entryName = `file_${fileIndex++}.${inputFormat.extension}`;
      await this.#ffmpeg.writeFile(entryName, new Uint8Array(file.bytes));
      listString += `file '${entryName}'\n`;
      if (forceFPS) listString += `duration ${1 / forceFPS}\n`;
    }
    // FFmpeg 9 drops the last image's duration in slideshows. GIF needs the last
    // file listed again; for MP4 and MOV a constant frame rate restores it.
    const isSlideshow = forceFPS > 0 && inputFiles.length > 1;
    if (isSlideshow && outputFormat.internal === "gif") {
      listString += `file 'file_${fileIndex - 1}.${inputFormat.extension}'\n`;
    }
    await this.#ffmpeg.writeFile("list.txt", new TextEncoder().encode(listString));

    // Without chosen options, tracks that fit the new format are copied. An empty list means that failed.
    let copyArgs: string[] | null = null;
    if (!args && inputFiles.length === 1 && mayCopyTracks(inputFormat, outputFormat)) {
      const entryName = `file_0.${inputFormat.extension}`;
      const info = await this.getStdout(async () => {
        await this.#ffmpeg!.exec(["-hide_banner", "-i", entryName]);
      });
      const reordered = needsOrderCheck(info) && await this.getStdout(async () => {
        await this.#ffmpeg!.ffprobe(["-v", "error", "-select_streams", "v", "-show_entries", "stream=has_b_frames", "-of", "default=nw=1", entryName]);
      });
      copyArgs = getCopyArgs(info, inputFiles[0].bytes, outputFormat, reordered !== false && reordered.trim() === "has_b_frames=0");
    }

    const command = copyArgs
      ? ["-hide_banner", "-i", `file_0.${inputFormat.extension}`]
      : ["-hide_banner", "-f", "concat", "-safe", "0", "-i", "list.txt"];
    try {
      if (localStorage.getItem("convert-privacy") === "true") {
        command.push("-map_metadata", "-1");
        // Unlike a list, a file brings its chapters along
        if (copyArgs) command.push("-map_chapters", "-1");
      }
    } catch {}
    if (outputFormat.internal === "png" || outputFormat.internal === "jpeg") {
      command.push("-f", "image2", "-update", "1", "-frames:v", "1");
      command.push(...outputFormat.internal === "png" ? ["-c:v", "png"] : ["-c:v", "mjpeg", "-q:v", "2"]);
    } else {
      command.push("-f", outputFormat.internal);
    }
    if (isSlideshow && ["mp4", "mov", "ipod", "3gp", "3g2"].includes(outputFormat.internal)) {
      command.push("-fps_mode", "cfr");
    }
    if (outputFormat.internal === "webm" && !forceFPS) {
      // VP9's default speed takes ~20s per second of 720p video in WASM.
      command.push("-deadline", "realtime", "-cpu-used", "5");
    }
    if (outputFormat.mime === "video/mp4") {
      command.push("-pix_fmt", "yuv420p");
    } else if (outputFormat.internal === "dvd") {
      command.push("-vf", "setsar=1", "-target", "ntsc-dvd", "-pix_fmt", "rgb24");
    } else if (outputFormat.internal === "vcd") {
      command.push("-vf", "scale=352:288,setsar=1", "-target", "pal-vcd", "-pix_fmt", "rgb24");
    } else if (outputFormat.internal === "3gp" || outputFormat.internal === "3g2") {
      // The default audio codec (AMR) has no encoder in FFmpeg WASM.
      command.push("-c:a", "aac");
    } else if (outputFormat.internal === "asf") {
      // The default bitrates are far too low for this old codec
      command.push("-b:v", "15M", "-b:a", "192k");
    } else if (outputFormat.internal === "webp") {
      // Repeat forever like GIF does; the default plays once
      command.push("-loop", "0");
    } else if (
      ["flac", "oga", "wv"].includes(outputFormat.internal)
      && !["wav", "w64", "aiff", "flac", "wv"].includes(inputFormat.internal)
    ) {
      // FFmpeg 9 sizes the encoder's blocks after the first audio frame, which
      // can be tiny (e.g. 47 samples for MP3). That bloats FLAC and breaks WavPack.
      // Lossless inputs start with a full frame, so the encoder's default is best.
      command.push("-frame_size:a", "4096");
    }
    if (outputFormat.category === "audio") {
      // Leave out cover art: Ogg, for one, would turn it into a video track
      command.push("-vn");
    }
    command.push(...extraFFmpegArgs(inputFormat, outputFormat));
    if (args) command.push(...args);
    if (
      ["image/png", "image/webp", "image/gif"].includes(inputFormat.mime)
      && outputFormat.category === "video"
    ) {
      // Transparency would turn black, and make the VP9 encoder for WebM fail.
      // FFmpeg takes the last filter given, so that one has to include this.
      const index = command.lastIndexOf("-vf");
      let filters = index < 0 ? "" : `,${command.splice(index, 2)[1]}`;
      if (outputFormat.internal === "webm") filters += ",format=yuv420p";
      command.push("-vf", `format=rgba,split[a][b];[a]drawbox=color=white:replace=1:t=fill[w];[w][b]overlay=format=auto${filters}`);
    }
    if (copyArgs) command.push(...copyArgs);
    command.push("output");

    const stdout = await this.getStdout(async () => {
      await this.#ffmpeg!.exec(command).catch(e => {
        // A crash while copying leaves encoding to try. It ends the log without a final time.
        if (!copyArgs || String(e?.message ?? e).includes("terminate")) throw e;
      });
    });

    for (let i = 0; i < fileIndex; i ++) {
      const entryName = `file_${i}.${inputFormat.extension}`;
      await this.#ffmpeg.deleteFile(entryName);
    }

    if (copyArgs) {
      if (!isCleanCopy(stdout)) {
        console.info(`[ffmpeg] "${inputFiles[0].name}" can't be copied to ${outputFormat.format}, encoding it instead.`);
        return this.doConvert(inputFiles, inputFormat, outputFormat, []);
      }
      console.info(`[ffmpeg] ${inputFiles[0].name} → ${outputFormat.format}: ${copyArgs.join(" ")}`);
    }

    // A file with nothing in it isn't a result, e.g. from a video that can't be decoded
    if (stdout.includes("Output file is empty, nothing was encoded")) {
      throw "Nothing was encoded.";
    }

    if (stdout.includes("Conversion failed!\n")) {

      const oldArgs = args ? args : []
      if (stdout.includes(" not divisible by") && !oldArgs.includes("-vf")) {
        const division = stdout.split(" not divisible by ")[1].split(" ")[0];
        return this.doConvert(inputFiles, inputFormat, outputFormat, [...oldArgs, "-vf", `pad=ceil(iw/${division})*${division}:ceil(ih/${division})*${division}`]);
      }
      if (stdout.includes("width and height must be a multiple of") && !oldArgs.includes("-vf")) {
        const division = stdout.match(/width and height must be a multiple of (\d+)/)?.[1];
        if (!division) throw stdout;
        return this.doConvert(inputFiles, inputFormat, outputFormat, [...oldArgs, "-vf", `pad=ceil(iw/${division})*${division}:ceil(ih/${division})*${division}`]);
      }
      if (stdout.includes("Valid sizes are") && !oldArgs.includes("-s")) {
        const newSize = stdout.match(/Valid sizes are ([^\n]*)/)?.[1].match(/\d+x\d+/g)?.pop();
        if (!newSize) throw stdout;
        return this.doConvert(inputFiles, inputFormat, outputFormat, [...oldArgs, "-s", newSize]);
      }
      if (stdout.includes("does not support that sample rate, choose from (") && !oldArgs.includes("-ar")) {
        const acceptedBitrate = stdout.split("does not support that sample rate, choose from (")[1].split(", ")[0];
        return this.doConvert(inputFiles, inputFormat, outputFormat, [...oldArgs, "-ar", acceptedBitrate]);
      }
      // e.g. G.723.1: "Only 8000Hz sample rate supported"
      const onlyRate = stdout.match(/Only (\d+)Hz sample rate supported/);
      if (onlyRate && !oldArgs.includes("-ar")) {
        return this.doConvert(inputFiles, inputFormat, outputFormat, [...oldArgs, "-ar", onlyRate[1]]);
      }
      if (/only (supports )?mono/i.test(stdout) && !oldArgs.includes("-ac")) {
        return this.doConvert(inputFiles, inputFormat, outputFormat, [...oldArgs, "-ac", "1"]);
      }

      throw stdout;
    }

    // Without this the search would go on for a sound track that isn't there
    if (
      outputFormat.category === "audio"
      && /\bVideo:/.test(stdout) && !/\bAudio:/.test(stdout)
      && inputFormat.mime.startsWith("video/")
    ) throw new FinalError("This video has no sound.", ["audio"]);

    let bytes: Uint8Array;

    // Validate that output file exists before attempting to read
    let fileData;
    try {
      fileData = await this.#ffmpeg.readFile("output");
    } catch (e) {
      throw `Output file not created: ${e}`;
    }

    if (!fileData || (fileData instanceof Uint8Array && fileData.length === 0)) {
      throw "FFmpeg failed to produce output file";
    }
    if (!(fileData instanceof Uint8Array)) {
      const encoder = new TextEncoder();
      bytes = encoder.encode(fileData);
    } else {
      bytes = new Uint8Array(fileData?.buffer);
    }

    await this.#ffmpeg.deleteFile("output");
    await this.#ffmpeg.deleteFile("list.txt");

    const baseName = getBaseName(inputFiles[0].name);
    const name = baseName + "." + outputFormat.extension;

    return [{ bytes, name }];

  }

}

export default FFmpegHandler;
