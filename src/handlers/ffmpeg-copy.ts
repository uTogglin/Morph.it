/**
 * Decides which tracks FFmpeg can copy as they are, which is far faster than encoding them again
 * and loses nothing. Only for codecs that common players accept in the new format.
 */
import type { FileFormat } from "../FormatHandler.ts";

const PCM = ["pcm_s16le", "pcm_s16be", "pcm_s24le", "pcm_s24be"];

/** Codecs to copy into video formats, by FFmpeg's name of the format */
const VIDEO_TARGETS: Record<string, { video: string[], audio: string[] }> = {
  mp4: { video: ["h264"], audio: ["aac", "mp3"] },
  mov: { video: ["h264"], audio: ["aac", "mp3", ...PCM] },
  ipod: { video: ["h264"], audio: ["aac"] },
  "3gp": { video: ["h264"], audio: ["aac"] },
  "3g2": { video: ["h264"], audio: ["aac"] },
  f4v: { video: ["h264"], audio: ["aac", "mp3"] },
  flv: { video: ["h264"], audio: ["aac", "mp3"] },
  mpegts: { video: ["h264", "mpeg2video"], audio: ["aac", "mp3", "mp2", "ac3"] },
  matroska: {
    video: ["h264", "hevc", "vp8", "vp9", "av1"],
    audio: ["aac", "mp3", "opus", "vorbis", "flac", "ac3", "eac3", ...PCM],
  },
  webm: { video: ["vp8", "vp9", "av1"], audio: ["opus", "vorbis"] },
};
/** The same for sound formats */
const AUDIO_TARGETS: Record<string, string[]> = {
  mp3: ["mp3"], mp2: ["mp2"], adts: ["aac"], flac: ["flac"], ac3: ["ac3"], eac3: ["eac3"],
  ogg: ["vorbis", "opus"], oga: ["vorbis", "opus"], opus: ["opus"],
  mov: ["aac", ...PCM], asf: ["wmav2"],
};

const isAudio = (format: FileFormat) => format.category === "audio";

/** Whether to look at the tracks of a file at all */
export function mayCopyTracks(from: FileFormat, to: FileFormat): boolean {
  if (!/^(video|audio)\//.test(from.mime) || from.format === to.format) return false;
  if (isAudio(to)) return to.internal in AUDIO_TARGETS && to.format !== "alac";
  return from.mime.startsWith("video/") && to.internal in VIDEO_TARGETS;
}

interface Track { type: string, codec: string, profile: string, details: string }

/** Reads the track list that `ffmpeg -i` prints */
function readTracks(log: string): Track[] {
  return [...log.matchAll(/^\s+Stream #0:\d+[^:]*: (Video|Audio): (\w+)(?: \(([^)]*)\))?(.*)$/gm)]
    .map(([, type, codec, profile = "", details]) => ({ type, codec, profile, details }))
    // Cover art counts as a video track
    .filter(track => !track.details.includes("(attached pic)"));
}

function canCopyVideo({ codec, profile, details }: Track, to: FileFormat): boolean {
  if (!VIDEO_TARGETS[to.internal].video.includes(codec) || !/\b\d{2,}x\d{2,}\b/.test(details)) return false;
  if (to.internal === "matroska" && codec !== "vp8" && codec !== "vp9") return true;
  // Few players open the 10-bit, 4:2:2 and 4:4:4 kinds outside of MKV
  if (!/\byuvj?420p\b/.test(details)) return false;
  if (codec === "h264") return /^(Constrained Baseline|Baseline|Main|High)$/.test(profile);
  return codec !== "mpeg2video" || profile === "Main";
}

function canCopyAudio({ codec, profile, details }: Track, to: FileFormat): boolean {
  if (!(isAudio(to) ? AUDIO_TARGETS[to.internal] : VIDEO_TARGETS[to.internal].audio).includes(codec)) return false;
  if (codec === "aac") return /^(LC|HE-AAC|HE-AACv2)$/.test(profile);
  if (codec !== "mp3") return /\b\d+ Hz\b/.test(details);
  // FLV only has names for these, and TS players expect the usual kind of MP3
  if (to.internal === "flv") return /\b(44100|22050|11025) Hz\b/.test(details);
  return to.internal !== "mpegts" || /\b(48000|44100|32000) Hz\b/.test(details);
}

/** Containers that store when to show each picture. Others only have the order in which to decode them. */
const TIMED = ["mov", "matroska", "flv", "mpegts", "mpeg"];
const getContainer = (log: string) => log.match(/^Input #0, (\w+)/m)?.[1] ?? "";

/** Whether pictures could end up in the wrong order without looking into the video itself */
export const needsOrderCheck = (log: string) => getContainer(log) === "avi";

/** FLV files, e.g. recordings of live streams, can change their size midway. Other formats can't. */
function changesMidway(file: Uint8Array): boolean {
  if (String.fromCharCode(...file.subarray(0, 3)) !== "FLV") return false;
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const first: Record<number, string> = {};
  for (let at = view.getUint32(5) + 4; at + 11 < file.length;) {
    const type = file[at] & 0x1f, size = view.getUint32(at) & 0xffffff, start = at + 11;
    // The setup of H.264 (9, codec 7) and AAC (8, codec 10)
    const isSetup = size > 2 && file[start + 1] === 0
      && (type === 9 ? (file[start] & 15) === 7 : type === 8 && file[start] >> 4 === 10);
    if (isSetup) {
      const setup = file.subarray(start + (type === 9 ? 5 : 2), start + size).join();
      if (setup && setup !== (first[type] ??= setup)) return true;
    }
    at = start + size + 4;
  }
  return false;
}

/**
 * The options that copy what can be copied, or null to encode everything.
 * @param log What `ffmpeg -i` says about the file.
 * @param isInOrder Whether the pictures are known to be stored in the order they are shown in.
 */
export function getCopyArgs(log: string, file: Uint8Array, to: FileFormat, isInOrder = false): string[] | null {
  const tracks = readTracks(log);
  const audio = tracks.filter(t => t.type === "Audio"), video = tracks.filter(t => t.type === "Video");
  const copiesAudio = audio.length > 0 && audio.every(t => canCopyAudio(t, to));
  if (isAudio(to)) return copiesAudio && !changesMidway(file) ? ["-c:a", "copy"] : null;
  if (!isInOrder && !TIMED.includes(getContainer(log))) return null;
  // Rotation and transparency need care that only encoding takes
  if (video.length !== 1 || !canCopyVideo(video[0], to) || /display ?matrix|dovi|alpha_mode/i.test(log) || changesMidway(file)) return null;
  return [
    "-c:v", "copy",
    // AVI has no time to show a picture at. In order, that is the time to decode it.
    ...isInOrder ? ["-bsf:v", "setts=pts=DTS"] : [],
    ...copiesAudio ? ["-c:a", "copy"] : []
  ];
}

const seconds = (time?: RegExpMatchArray | null) =>
  time ? Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3]) : NaN;

/** Whether copying went without any trouble. If not, encoding again repairs what is wrong. */
export function isCleanCopy(log: string): boolean {
  if (/error|fail|invalid|corrupt|missing|non-?monoton|timestamps are unset|no value|discarding|truncat|could not/i.test(log)) return false;
  const expected = seconds(log.match(/Duration: (\d+):(\d+):([\d.]+)/));
  const written = seconds([...log.matchAll(/time=(\d+):(\d+):([\d.]+)/g)].pop());
  if (Number.isNaN(written)) return false;
  return Number.isNaN(expected) || Math.abs(expected - written) <= Math.max(0.5, expected * 0.01);
}
