import CommonFormats from "src/CommonFormats.ts";
import { decodeText, defineHandler, format, result } from "./util.ts";

/** Subtitle and lyric formats (upstream requests #602, #647, #102, #713). */

interface Cue { start: number; end: number; /** Text with only <b>, <i> and <u> tags. */ text: string }

const MAX_CUES = 200_000;
const pad = (value: number, size = 2) => String(Math.floor(value)).padStart(size, "0");
const clock = (ms: number, separator: string, hourDigits = 2) =>
  `${pad(ms / 3600000, hourDigits)}:${pad(ms / 60000 % 60)}:${pad(ms / 1000 % 60)}${separator}${pad(ms % 1000, 3)}`;
/** Reads [h:]m:s[.,]fraction into milliseconds. */
function time(text: string): number {
  const m = text.trim().match(/^(?:(\d{1,3}):)?(\d{1,3}):(\d{1,2})(?:[.,:](\d{1,3}))?$/);
  if (!m) throw new Error(`Unreadable subtitle time: "${text.slice(0, 30)}".`);
  return (+(m[1] ?? 0) * 3600 + +m[2] * 60 + +m[3]) * 1000 + +(m[4] ?? "0").padEnd(3, "0");
}
/** Keeps bold, italic and underline; drops every other tag. */
const basicTags = (text: string) => text.replace(/<[^<>]*>/g, tag => /^<\/?[biu]>$/i.test(tag) ? tag.toLowerCase() : "");
const plain = (text: string) => text.replace(/<\/?[biu]>/g, "");
const decodeEntities = (text: string) => text.replace(/&(amp|lt|gt|nbsp|quot|lrm|rlm|#\d+);/gi, (all, name) =>
  ({ amp: "&", lt: "<", gt: ">", nbsp: "\u00a0", quot: '"', lrm: "\u200e", rlm: "\u200f" } as Record<string, string>)[name.toLowerCase()]
  ?? (+name.slice(1) <= 0x10ffff ? String.fromCodePoint(+name.slice(1)) : all));

/** SRT and WebVTT: a timing line, then text up to the next blank line. */
function readBlocks(text: string, vtt: boolean): Cue[] {
  const cues: Cue[] = [];
  for (const block of text.split(/\n[ \t]*\n+/)) {
    const lines = block.split("\n");
    const at = lines.findIndex(line => line.includes("-->"));
    if (at < 0 || at > 2) continue;
    const [start, rest] = lines[at].split("-->");
    const body = basicTags(lines.slice(at + 1).join("\n").replace(/\{\\[^}]*\}/g, "")).trim();
    cues.push({ start: time(start), end: time(rest.trim().split(/\s+/)[0]), text: vtt ? decodeEntities(body) : body });
  }
  return cues;
}

function readASS(text: string): Cue[] {
  const cues: Cue[] = [];
  let events = false, fields = ["layer", "start", "end", "style", "name", "marginl", "marginr", "marginv", "effect", "text"];
  for (const line of text.split("\n")) {
    if (line.startsWith("[")) { events = /^\[events\]/i.test(line); continue; }
    if (!events) continue;
    const m = line.match(/^(Format|Dialogue):\s*(.*)$/i);
    if (!m) continue;
    if (m[1].toLowerCase() === "format") { fields = m[2].split(",").map(f => f.trim().toLowerCase()); continue; }
    const parts = m[2].split(",");
    const value = (name: string) => parts[fields.indexOf(name)] ?? "";
    let body = parts.slice(fields.length - 1).join(",");
    if (/\\p[1-9]/.test(body)) continue; // vector drawing, not text
    const open = { b: false, i: false, u: false };
    body = body.replace(/\{([^}]*)\}/g, (_, tags: string) => [...tags.matchAll(/\\([biu])(\d+)(?=\\|$)/g)].map(([, tag, on]) => {
      const key = tag as "b" | "i" | "u", next = on !== "0";
      if (open[key] === next) return "";
      open[key] = next;
      return next ? `<${key}>` : `</${key}>`;
    }).join(""));
    body += (["u", "i", "b"] as const).filter(k => open[k]).map(k => `</${k}>`).join("");
    cues.push({ start: time(value("start")), end: time(value("end")), text: body.replace(/\\[Nn]/g, "\n").replace(/\\h/g, "\u00a0").trim() });
  }
  return cues;
}

function readLRC(text: string): Cue[] {
  const offset = +(text.match(/^\[offset:\s*([+-]?\d+)\s*\]/im)?.[1] ?? 0);
  const starts: { start: number; text: string }[] = [];
  for (const line of text.split("\n")) {
    const m = line.match(/^((?:\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]\s*)+)(.*)$/);
    if (!m) continue;
    const body = m[2].replace(/<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g, "").trim();
    for (const [, stamp] of m[1].matchAll(/\[([^\]]+)\]/g)) starts.push({ start: Math.max(0, time(stamp) - offset), text: body });
  }
  starts.sort((a, b) => a.start - b.start);
  // A line stays until the next one; an empty line only ends the previous one
  return starts.map((line, i) => ({ ...line, end: starts[i + 1]?.start ?? line.start + 5000 })).filter(line => line.text);
}

function readSBV(text: string): Cue[] {
  return text.split(/\n[ \t]*\n+/).flatMap(block => {
    const lines = block.trim().split("\n"), at = lines.findIndex(line => /^[\d:.]+,[\d:.]+$/.test(line.trim()));
    const m = lines[at]?.trim().match(/^([\d:.]+),([\d:.]+)$/), body = lines.slice(at + 1);
    return m ? [{ start: time(m[1]), end: time(m[2]), text: basicTags(body.join("\n").replace(/\[br\]/gi, "\n")).trim() }] : [];
  });
}

/** .sub is either MicroDVD (frame numbers) or SubViewer (times). */
function readSUB(text: string): Cue[] {
  if (!/^\{\d+\}\{\d*\}/m.test(text)) return readSBV(text);
  let rate = 23.976;
  const cues: Cue[] = [];
  for (const line of text.split("\n")) {
    const m = line.match(/^\{(\d+)\}\{(\d*)\}(.*)$/);
    if (!m) continue;
    // A first line that holds only a number sets the frame rate
    if (!cues.length && +m[1] <= 1 && /^\d+(\.\d+)?$/.test(m[3].trim())) { rate = +m[3] || rate; continue; }
    const italic = /\{[Yy]:[^}]*i/.test(m[3]);
    const body = m[3].replace(/\{[^}]*\}/g, "").replace(/\|/g, "\n").trim();
    const start = Math.round(+m[1] / rate * 1000);
    cues.push({ start, end: m[2] ? Math.round(+m[2] / rate * 1000) : start + 3000, text: italic ? `<i>${body}</i>` : body });
  }
  return cues;
}

function readSMI(text: string): Cue[] {
  const marks = [...text.matchAll(/<sync\b[^>]*?start\s*=\s*["']?(\d+)[^>]*>([\s\S]*?)(?=<sync\b|<\/body|$)/gi)].map(m => ({
    start: +m[1],
    text: decodeEntities(basicTags(m[2].replace(/\s+/g, " ").replace(/<br\s*\/?>/gi, "\n"))).replace(/\u00a0/g, " ").split("\n").map(l => l.trim()).join("\n").trim()
  }));
  marks.sort((a, b) => a.start - b.start);
  return marks.map((mark, i) => ({ ...mark, end: marks[i + 1]?.start ?? mark.start + 5000 })).filter(mark => mark.text);
}

const read: Record<string, (text: string) => Cue[]> = {
  srt: text => readBlocks(text, false), vtt: text => readBlocks(text, true),
  ass: readASS, ssa: readASS, lrc: readLRC, sbv: readSBV, sub: readSUB, smi: readSMI
};

const escapeTags = (text: string) => text.replace(/&/g, "&amp;").replace(/<(?!\/?[biu]>)/g, "&lt;");
const assTime = (ms: number) => {
  const cs = Math.round(ms / 10);
  return `${Math.floor(cs / 360000)}:${pad(cs / 6000 % 60)}:${pad(cs / 100 % 60)}.${pad(cs % 100)}`;
};
const assHeader = `[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,72,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,3,1,2,60,60,50,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

const write: Record<string, (cues: Cue[]) => string> = {
  srt: cues => cues.map((c, i) => `${i + 1}\n${clock(c.start, ",")} --> ${clock(c.end, ",")}\n${c.text}\n`).join("\n"),
  vtt: cues => "WEBVTT\n\n" + cues.map(c => `${clock(c.start, ".")} --> ${clock(c.end, ".")}\n${escapeTags(c.text)}\n`).join("\n"),
  ass: cues => assHeader + cues.map(c => `Dialogue: 0,${assTime(c.start)},${assTime(c.end)},Default,,0,0,0,,` +
    c.text.replace(/[{}]/g, b => b === "{" ? "(" : ")").replace(/<(\/?)([biu])>/g, (_, end, tag) => `{\\${tag}${end ? 0 : 1}}`).replace(/\n/g, "\\N") + "\n").join(""),
  lrc: cues => {
    const stamp = (ms: number) => { const cs = Math.round(ms / 10); return `[${pad(cs / 6000)}:${pad(cs / 100 % 60)}.${pad(cs % 100)}]`; };
    return cues.map((c, i) => `${stamp(c.start)}${plain(c.text).replace(/\n/g, " ")}\n` +
      // An empty line marks a pause before the next lyric
      (cues[i + 1] && cues[i + 1].start - c.end < 500 ? "" : `${stamp(c.end)}\n`)).join("");
  },
  sbv: cues => cues.map(c => `${clock(c.start, ".", 1)},${clock(c.end, ".", 1)}\n${plain(c.text)}\n`).join("\n"),
  smi: cues => `<SAMI>\n<HEAD>\n<STYLE TYPE="text/css"><!--\nP { font-family: Arial; text-align: center; }\n.SUBS { Name: Subtitles; lang: en-US; }\n--></STYLE>\n</HEAD>\n<BODY>\n` +
    cues.map((c, i) => `<SYNC Start=${c.start}><P Class=SUBS>${escapeTags(c.text).replace(/\n/g, "<br>")}\n` +
      (cues[i + 1]?.start === c.end ? "" : `<SYNC Start=${c.end}><P Class=SUBS>&nbsp;\n`)).join("") + "</BODY>\n</SAMI>\n",
  text: cues => cues.map(c => plain(c.text)).join("\n") + "\n"
};

export default defineHandler("subtitles", [
  format("SubRip Subtitles", "srt", "srt", "application/x-subrip", "text", "both", true),
  format("WebVTT Subtitles", "vtt", "vtt", "text/vtt", "text", "both", true),
  format("Advanced SubStation Alpha Subtitles", "ass", "ass", "text/x-ssa", "text", "both"),
  format("SubStation Alpha Subtitles", "ssa", "ssa", "text/x-ssa", "text", "from"),
  format("Synchronised Lyrics", "lrc", "lrc", "application/x-lrc", "text", "both"),
  format("YouTube SubViewer Subtitles", "sbv", "sbv", "text/x-subviewer", "text", "both"),
  format("MicroDVD or SubViewer Subtitles", "sub", "sub", "text/x-microdvd", "text", "from"),
  format("SAMI Captions", "smi", "smi", "application/x-sami", "text", "both"),
  // Drops the timing
  CommonFormats.TEXT.supported("text", false, true)
], (file, input, output) => {
  const text = decodeText(file.bytes).replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const cues = read[input.internal](text);
  if (!cues.length) throw new Error(`No ${input.format.toUpperCase()} subtitles were found in this file.`);
  if (cues.length > MAX_CUES) throw new Error("The file has too many subtitles.");
  for (const cue of cues) cue.end = Math.max(cue.end, cue.start);
  if (output.internal !== "ass") cues.sort((a, b) => a.start - b.start);
  return result(file, output, write[output.internal](cues));
}, { maxBytes: 64 * 1024 * 1024 });
