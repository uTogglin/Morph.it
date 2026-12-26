/**
 * Lets another page that has Morph.it in a frame (or opened it) compress a file here, such as the
 * AutoCompressUploads plugin for Vencord. The file never leaves the user's device: it goes from the
 * other page to this one by postMessage, is compressed here, and comes back the same way.
 *
 *   → { type: "morph:ping" }                                   ← { type: "morph:ready", version }
 *   → { type: "morph:compress", id, file, targetBytes, ... }   ← morph:step, morph:progress, then morph:done or morph:error
 *   → { type: "morph:convert", id, file, target }              ← the same answers; target is mp4, mp3, flac, png or jpg
 *   → { type: "morph:cancel", id }
 *
 * Videos, pictures and sound are compressed as on the Compress page. A ZIP is packed again at the strongest level.
 *
 * Answers go only to the window that asked, at its own origin. Nothing here uses the network, and in a
 * frame the encoders come from this site only (see useOwnAssetsOnly in cdn.ts).
 */
import type { CompressionNote, CompressionStep, CompressQuality, PlaybackTarget } from "../compress.ts";
import { useOwnAssetsOnly } from "../cdn.ts";
import { settings } from "../settings/store.ts";

const VERSION = 1;

/** True when another page has this one in a frame, so prompts meant for a visitor are left out */
export const isEmbedded = window.parent !== window || new URLSearchParams(location.search).has("embed");

// A framed Morph.it loads its encoders from this site only, never from jsDelivr or unpkg
if (isEmbedded) useOwnAssetsOnly();
// Nobody sees the cache question in a hidden frame, so keep encoders: downloaded once, not at every visit.
// This is the frame's own storage, apart from the site's.
if (isEmbedded && !settings.cacheModels) settings.cacheModels = "yes";

type Speed = "fast" | "balanced" | "quality";
type Codec = "h264" | "h265";

interface CompressRequest {
  type: "morph:compress";
  id: string;
  file: Blob;
  name?: string;
  /** Largest size the result may have. 0 compresses by quality alone. */
  targetBytes: number;
  codec?: Codec;
  speed?: Speed;
  quality?: CompressQuality;
  /** Lower resolution and frame rate when the size is too tight to keep them sharp */
  fit?: boolean;
}

interface ConvertRequest {
  type: "morph:convert";
  id: string;
  file: Blob;
  name?: string;
  target: PlaybackTarget;
  /** The size limit the result has to fit: room under it goes into quality */
  budgetBytes?: number;
}

const TARGETS: readonly PlaybackTarget[] = ["mp4", "mp3", "flac", "png", "jpg"];
const MIME: Record<PlaybackTarget, string> = { mp4: "video/mp4", mp3: "audio/mpeg", flac: "audio/flac", png: "image/png", jpg: "image/jpeg" };

const jobs = new Map<string, AbortController>();
const pick = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T =>
  allowed.includes(value as T) ? value as T : fallback;

window.addEventListener("message", event => {
  const data = event.data;
  if (!data || typeof data !== "object" || typeof data.type !== "string" || !data.type.startsWith("morph:")) return;
  const source = event.source as Window | null;
  if (!source || source === window || typeof (source as Window).postMessage !== "function") return;

  const reply = (message: Record<string, unknown>) =>
    source.postMessage({ ...message, id: data.id }, { targetOrigin: event.origin || "*" });

  switch (data.type) {
    case "morph:ping":
      reply({ type: "morph:ready", version: VERSION });
      break;
    case "morph:cancel":
      jobs.get(String(data.id))?.abort();
      break;
    case "morph:convert":
      if (typeof data.id !== "string" || !(data.file instanceof Blob) || !TARGETS.includes(data.target)) {
        reply({ type: "morph:error", message: "Bad request" });
        break;
      }
      if (jobs.has(data.id)) break;
      void convert(data as ConvertRequest, reply);
      break;
    case "morph:compress":
      if (typeof data.id !== "string" || !(data.file instanceof Blob) || !(Number(data.targetBytes) >= 0)) {
        reply({ type: "morph:error", message: "Bad request" });
        break;
      }
      if (jobs.has(data.id)) break;
      void compress(data as CompressRequest, reply);
      break;
  }
});

/**
 * Packs a ZIP again with the strongest DEFLATE level. Names, dates and permissions stay the same.
 * Worth it for a ZIP that was made quickly or stored without compression; files inside that are
 * already compressed (videos, JPEGs) barely shrink.
 */
async function repackZip(file: Blob, signal: AbortSignal, onProgress: (part: number) => void): Promise<Uint8Array> {
  const JSZip = (await import("jszip")).default;
  const zip = await JSZip.loadAsync(file);
  signal.throwIfAborted();
  const unix = Object.values(zip.files).some(entry => entry.unixPermissions != null);

  return new Promise<Uint8Array>((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let length = 0;
    const stream = zip.generateInternalStream({
      type: "uint8array",
      compression: "DEFLATE",
      compressionOptions: { level: 9 },
      platform: unix ? "UNIX" : "DOS",
      comment: (zip as unknown as { comment?: string }).comment,
    });
    const onAbort = () => { stream.pause(); reject(signal.reason); };
    signal.addEventListener("abort", onAbort, { once: true });
    let shown = 0;
    stream
      .on("data", (data: Uint8Array, meta: { percent: number }) => {
        chunks.push(data);
        length += data.length;
        if (meta.percent - shown >= 1) onProgress((shown = meta.percent) / 100);
      })
      .on("error", error => { signal.removeEventListener("abort", onAbort); reject(error); })
      .on("end", () => {
        signal.removeEventListener("abort", onAbort);
        const out = new Uint8Array(length);
        let at = 0;
        for (const chunk of chunks) { out.set(chunk, at); at += chunk.length; }
        resolve(out);
      })
      .resume();
  });
}

async function compress(request: CompressRequest, reply: (message: Record<string, unknown>) => void) {
  const stop = new AbortController();
  jobs.set(request.id, stop);
  try {
    const zipName = request.name || (request.file instanceof File ? request.file.name : "");
    if (/\.zip$/i.test(zipName)) {
      reply({ type: "morph:step", step: "encoding" });
      const out = await repackZip(request.file, stop.signal, part => reply({ type: "morph:progress", part }));
      const smaller = out.length < request.file.size;
      const target = Math.floor(Number(request.targetBytes));
      reply({
        type: "morph:done",
        name: zipName,
        file: smaller ? new Blob([out as BlobPart], { type: "application/zip" }) : null,
        size: smaller ? out.length : request.file.size,
        reason: !smaller ? "not-smaller" : target > 0 && out.length > target ? "over-target" : null,
      });
      return;
    }

    const { applyFileCompression, QUALITY_PRESETS } = await import("../compress.ts");
    const name = request.name || (request.file instanceof File ? request.file.name : "file");
    const bytes = new Uint8Array(await request.file.arrayBuffer());
    const quality = pick(request.quality, ["small", "balanced", "best"] as const, "balanced");
    const notes: CompressionNote[] = [];

    const [out] = await applyFileCompression(
      [{ name, bytes }],
      Math.floor(Number(request.targetBytes)),
      "auto",
      pick(request.speed, ["fast", "balanced", "quality"] as const, "balanced"),
      QUALITY_PRESETS[quality].crf,
      pick(request.codec, ["h264", "h265"] as const, "h264"),
      false,
      quality,
      notes,
      {
        signal: stop.signal,
        onProgress: part => reply({ type: "morph:progress", part }),
        onStep: (step: CompressionStep) => reply({ type: "morph:step", step }),
        fit: request.fit === true,
      },
    );

    const kept = out.bytes === bytes;
    reply({
      type: "morph:done",
      name: out.name,
      // null: the original was the better file, so the asker keeps its own copy
      file: kept ? null : new Blob([out.bytes as BlobPart]),
      size: kept ? request.file.size : out.bytes.length,
      reason: notes.find(n => n.reason !== "metadata-kept")?.reason ?? null,
    });
  } catch (error) {
    reply({
      type: "morph:error",
      aborted: stop.signal.aborted,
      message: error instanceof Error ? error.message : String(error),
    });
  } finally {
    jobs.delete(request.id);
  }
}

async function convert(request: ConvertRequest, reply: (message: Record<string, unknown>) => void) {
  const stop = new AbortController();
  jobs.set(request.id, stop);
  try {
    const { convertForPlayback } = await import("../compress.ts");
    const name = request.name || (request.file instanceof File ? request.file.name : "file");
    const bytes = new Uint8Array(await request.file.arrayBuffer());
    const out = await convertForPlayback({ name, bytes }, request.target, {
      signal: stop.signal,
      onProgress: part => reply({ type: "morph:progress", part }),
      onStep: (step: CompressionStep) => reply({ type: "morph:step", step }),
    }, Number(request.budgetBytes) > 0 ? Number(request.budgetBytes) : 0);
    reply({ type: "morph:done", name: out.name, file: new Blob([out.bytes as BlobPart], { type: MIME[request.target] }), size: out.bytes.length, reason: null });
  } catch (error) {
    reply({
      type: "morph:error",
      aborted: stop.signal.aborted,
      message: error instanceof Error ? error.message : String(error),
    });
  } finally {
    jobs.delete(request.id);
  }
}
