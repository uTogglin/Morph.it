import CommonFormats from "src/CommonFormats.ts";
import { childText, decodeText, defineHandler, descendants, escapeXML, format, parseXML, result, toCSV } from "./util.ts";

/** Playlists (upstream requests #638 and #130). */

interface Track { location: string; title?: string; artist?: string; album?: string; /** Seconds. */ duration?: number; image?: string }
interface Playlist { title?: string; tracks: Track[] }

const unescape = (url: string) => { try { return decodeURIComponent(url); } catch { return url; } };
/** M3U and PLS may hold plain paths, where a percent sign is just that. */
const fromPath = (path: string) => /^file:/i.test(path) ? fromURL(path) : path;
/** Files become plain paths, web addresses stay as they are. */
const fromURL = (url: string) => /^file:/i.test(url) ? unescape(url.replace(/^file:\/\/(localhost)?/i, "")).replace(/^\/([a-z]:)/i, "$1") : /^[a-z][\w+.-]+:/i.test(url) ? url : unescape(url);
const toURL = (path: string) => /^[a-z][\w+.-]+:/i.test(path) ? path
  : (/^[a-z]:[\\/]/i.test(path) ? "file:///" : path.startsWith("/") ? "file://" : "") + encodeURI(path.replace(/\\/g, "/")).replace(/#/g, "%23").replace(/\?/g, "%3F");
const seconds = (v: unknown) => Number.isFinite(+(v || NaN)) && +v! > 0 ? +v! : undefined;

function readM3U(text: string): Playlist {
  const list: Playlist = { tracks: [] };
  if (/^#EXT-X-(TARGETDURATION|STREAM-INF|MEDIA-SEQUENCE)/m.test(text)) throw new Error("This is a video stream index, not a music playlist.");
  let next: Partial<Track> = {};
  for (const line of text.split(/\r\n|\r|\n/).map(l => l.trim()).filter(Boolean)) {
    const info = line.match(/^#EXTINF:\s*(-?[\d.]+)([^,]*),(.*)$/i);
    if (info) {
      const at = info[3].indexOf(" - ");
      next = { ...next, duration: seconds(info[1]), ...(at > 0 ? { artist: info[3].slice(0, at).trim(), title: info[3].slice(at + 3).trim() } : { title: info[3].trim() || undefined }) };
      const logo = info[2].match(/tvg-logo="([^"]*)"/i)?.[1];
      if (logo) next.image = logo;
    } else if (/^#PLAYLIST:/i.test(line)) list.title = line.slice(10).trim();
    else if (/^#EXTALB:/i.test(line)) next.album = line.slice(8).trim();
    else if (/^#EXTIMG:/i.test(line)) next.image = line.slice(8).trim();
    else if (!line.startsWith("#")) { list.tracks.push({ location: fromPath(line), ...next }); next = {}; }
  }
  return list;
}
function readPLS(text: string): Playlist {
  if (!/^\s*\[playlist\]/im.test(text)) throw new Error("This is not a PLS playlist.");
  const tracks = new Map<number, Track>(), list: Playlist = { tracks: [] };
  for (const m of text.matchAll(/^\s*(File|Title|Length|X-GNOME-Title|PlaylistName)(\d*)\s*=(.*)$/gim)) {
    if (!m[2]) { list.title = m[3].trim(); continue; }
    const track = tracks.get(+m[2]) ?? { location: "" }, value = m[3].trim(), key = m[1].toLowerCase();
    if (key === "file") track.location = fromPath(value);
    else if (key === "length") track.duration = seconds(value);
    else { const at = value.indexOf(" - "); if (at > 0) { track.artist = value.slice(0, at); track.title = value.slice(at + 3); } else track.title = value; }
    tracks.set(+m[2], track);
  }
  list.tracks = [...tracks].sort((a, b) => a[0] - b[0]).map(t => t[1]).filter(t => t.location);
  return list;
}
function readXSPF(text: string): Playlist {
  const root = parseXML(text, "XSPF").documentElement;
  if (root.localName !== "playlist") throw new Error("This is not an XSPF playlist.");
  return {
    title: childText(root, "title"),
    tracks: descendants(root, "track").map(t => ({
      location: fromURL(childText(t, "location") ?? ""), title: childText(t, "title"), artist: childText(t, "creator"), album: childText(t, "album"),
      duration: seconds(+(childText(t, "duration") ?? 0) / 1000), image: childText(t, "image")
    }))
  };
}
function readJSPF(text: string): Playlist {
  let data: any;
  try { data = JSON.parse(text).playlist; } catch { throw new Error("This is not a valid JSPF file (broken JSON)."); }
  if (!Array.isArray(data?.track)) throw new Error("This is not a JSPF playlist.");
  const string = (v: unknown) => typeof v === "string" && v ? v : undefined;
  return { title: string(data.title), tracks: data.track.map((t: any) => ({ location: fromURL(string([t?.location].flat()[0]) ?? ""), title: string(t?.title), artist: string(t?.creator), album: string(t?.album), duration: seconds(t?.duration / 1000), image: string(t?.image) })) };
}
function readWPL(text: string): Playlist {
  const root = parseXML(text, "WPL").documentElement;
  if (root.localName !== "smil") throw new Error("This is not a Windows Media playlist.");
  return { title: descendants(root, "title")[0]?.textContent?.trim(), tracks: descendants(root, "media").map(m => ({ location: m.getAttribute("src") ?? "", title: m.getAttribute("trackTitle") ?? undefined, artist: m.getAttribute("trackArtist") ?? undefined, album: m.getAttribute("albumTitle") ?? undefined, duration: seconds(+(m.getAttribute("duration") ?? 0) / 1000) })) };
}

const label = (t: Track) => t.artist && t.title ? `${t.artist} - ${t.title}` : t.title ?? t.artist ?? "";
const line = (s: string) => s.replace(/[\r\n]+/g, " ");
const ms = (t: Track) => t.duration ? Math.round(t.duration * 1000) : undefined;
const writers: Record<string, (list: Playlist) => string> = {
  m3u: ({ title, tracks }) => `#EXTM3U\n${title ? `#PLAYLIST:${line(title)}\n` : ""}${tracks.map(t => `#EXTINF:${t.duration ? Math.round(t.duration) : -1},${line(label(t) || t.location.replace(/^.*[\\/]/, ""))}\n${t.album ? `#EXTALB:${line(t.album)}\n` : ""}${line(t.location || label(t))}\n`).join("")}`,
  pls: ({ tracks }) => `[playlist]\n${tracks.map((t, i) => `File${i + 1}=${line(t.location || label(t))}\n${label(t) ? `Title${i + 1}=${line(label(t))}\n` : ""}Length${i + 1}=${t.duration ? Math.round(t.duration) : -1}\n`).join("")}NumberOfEntries=${tracks.length}\nVersion=2\n`,
  xspf: ({ title, tracks }) => {
    const tag = (name: string, value?: string | number) => value ? `      <${name}>${escapeXML(String(value))}</${name}>\n` : "";
    return `<?xml version="1.0" encoding="UTF-8"?>\n<playlist version="1" xmlns="http://xspf.org/ns/0/">\n${title ? `  <title>${escapeXML(title)}</title>\n` : ""}  <trackList>\n${tracks.map(t =>
      `    <track>\n${tag("location", t.location && toURL(t.location))}${tag("title", t.title)}${tag("creator", t.artist)}${tag("image", t.image)}${tag("album", t.album)}${tag("duration", ms(t))}    </track>\n`).join("")}  </trackList>\n</playlist>\n`;
  },
  jspf: ({ title, tracks }) => JSON.stringify({ playlist: { title, track: tracks.map(t => ({ ...(t.location && { location: [toURL(t.location)] }), title: t.title, creator: t.artist, album: t.album, image: t.image, duration: ms(t) })) } }, null, 2),
  csv: ({ tracks }) => toCSV(tracks.map(t => ({ title: t.title, artist: t.artist, album: t.album, duration: t.duration, location: t.location })))
};

export default defineHandler("playlist", [
  format("M3U Playlist", "m3u", "m3u", "audio/x-mpegurl", ["data", "text"], "both"),
  format("PLS Playlist", "pls", "pls", "audio/x-scpls", ["data", "text"], "both"),
  format("XSPF Playlist", "xspf", "xspf", "application/xspf+xml", ["data", "text"], "both"),
  format("JSON Playlist (JSPF)", "jspf", "jspf", "application/jspf+json", ["data", "text"], "both"),
  format("Windows Media Playlist", "wpl", "wpl", "application/vnd.ms-wpl", ["data", "text"], "from"),
  CommonFormats.CSV.builder("csv").allowTo()
], (file, input, output) => {
  const read: Record<string, (t: string) => Playlist> = { m3u: readM3U, pls: readPLS, xspf: readXSPF, jspf: readJSPF, wpl: readWPL };
  const list = read[input.internal](decodeText(file.bytes).replace(/^\uFEFF/, "").replace(/\0/g, ""));
  list.tracks = list.tracks.filter(t => t.location || t.title);
  if (!list.tracks.length) throw new Error("There are no tracks in this playlist.");
  return result(file, output, writers[output.internal](list));
}, { maxBytes: 64 * 1024 * 1024 });
