/**
 * Lets another page that has Morph.it in a frame (or opened it) compress a file here, such as the
 * AutoCompressUploads plugin for Vencord. The file never leaves the user's device: it goes from the
 * other page to this one by postMessage, is compressed here, and comes back the same way.
 *
 *   → { type: "morph:ping" }                                   ← { type: "morph:ready", version }
 *   → { type: "morph:compress", id, file, targetBytes, ... }   ← morph:step, morph:progress, then morph:done or morph:error
 *   → { type: "morph:convert", id, file, target, budgetBytes?, compress? }
 *                                                              ← the same answers; target is mp4, mp3, flac, png or jpg.
 *                                                                With compress, a result over budgetBytes is compressed here too.
 *   → { type: "morph:cancel", id }
 *
 * While a job waits or runs, ← { type: "morph:alive", id } comes every few seconds, so the asker can tell a
 * slow job from a frame that is gone. Jobs run one at a time, in the order they came. A running job that shows
 * no progress for a long while is stopped with { type: "morph:error", stalled: true }: the asker should then
 * close this page, which ends whatever was stuck.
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

interface CompressOptions {
  /** Largest size the result may have. 0 compresses by quality alone. */
  targetBytes: number;
  codec?: Codec;
  speed?: Speed;
  quality?: CompressQuality;
  /** Lower resolution and frame rate when the size is too tight to keep them sharp */
  fit?: boolean;
  /** Write video as MP4 whatever it came in */
  container?: "mp4";
  /** The size the asker can still accept (its hard limit), when above targetBytes */
  maxBytes?: number;
}

interface CompressRequest extends CompressOptions {
  type: "morph:compress";
  id: string;
  file: Blob;
  name?: string;
}

interface ConvertRequest {
  type: "morph:convert";
  id: string;
  file: Blob;
  name?: string;
  target: PlaybackTarget;
  /** The size limit the result has to fit: room under it goes into quality */
  budgetBytes?: number;
  /** When the converted file is over maxBytes, compress it here (to budgetBytes) instead of handing it back */
  compress?: Omit<CompressOptions, "targetBytes">;
  /** The size the asker can accept (its hard limit). Defaults to budgetBytes. */
  maxBytes?: number;
}

type Reply = (message: Record<string, unknown>) => void;

const TARGETS: readonly PlaybackTarget[] = ["mp4", "mp3", "flac", "png", "jpg"];
const MIME: Record<PlaybackTarget, string> = { mp4: "video/mp4", mp3: "audio/mpeg", flac: "audio/flac", png: "image/png", jpg: "image/jpeg" };
/** MIME by what was actually written, which a chained compression may have changed */
const OUT_MIME: Record<string, string> = {
  ...MIME, webm: "video/webm", webp: "image/webp", ogg: "audio/ogg", m4a: "audio/mp4", aac: "audio/aac", jpeg: "image/jpeg", avif: "image/avif",
};
const ALIVE_MS = 5_000;
/**
 * A running job with no progress or step for this long is stuck (a hung download, decoder or encoder): it is
 * stopped and the line moves on. Long enough for a first download of the 34 MB encoder on a slow connection.
 */
const STALLED_MS = 240_000;
/** Jobs that may wait at once; each holds its file */
const MAX_WAITING = 8;
/** ZIPs listing more entries than this aren't opened: indexing them alone would take a long while */
const MAX_ZIP_ENTRIES = 20_000;

/** Each asking window's jobs by its own ids, so one window can neither collide with nor cancel another's */
const jobsBy = new WeakMap<object, Map<string, AbortController>>();
let jobCount = 0;
const jobsOf = (source: object) => {
  let jobs = jobsBy.get(source);
  if (!jobs) jobsBy.set(source, jobs = new Map());
  return jobs;
};
const pick = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T =>
  allowed.includes(value as T) ? value as T : fallback;

/** One job at a time: each holds whole files and maybe an encoder, so running several would only fight over memory */
let line: Promise<void> = Promise.resolve();

type Work = (signal: AbortSignal, progress: (part: number | null) => void, step: (step: CompressionStep) => void, touch: () => void) => Promise<void>;

function admit(source: object, id: string, reply: Reply, work: Work) {
  const jobs = jobsOf(source);
  // The same id again from the same window is the same job: it is already on its way
  if (jobs.has(id)) return;
  if (jobCount >= MAX_WAITING) {
    reply({ type: "morph:error", message: "Too many files at once; try again in a moment" });
    return;
  }
  // Whoever asks gets the local-only promise, framed or not (an opener's request included)
  useOwnAssetsOnly();
  const stop = new AbortController();
  jobs.set(id, stop);
  jobCount++;
  /** When the running job last showed it was moving */
  let moved = performance.now();
  let running = false;
  const alive = setInterval(() => reply({ type: "morph:alive" }), ALIVE_MS);
  line = line.then(async () => {
    let watchdog: ReturnType<typeof setInterval> | undefined;
    let stalled = false;
    try {
      stop.signal.throwIfAborted();
      running = true;
      moved = performance.now();
      const sendProgress = throttledProgress(reply);
      const progress = (part: number | null) => { moved = performance.now(); sendProgress(part); };
      const step = (name: CompressionStep) => { moved = performance.now(); reply({ type: "morph:step", step: name }); };
      const job = work(stop.signal, progress, step, () => { moved = performance.now(); });
      job.catch(() => {});
      await Promise.race([job, new Promise<never>((_, reject) => {
        watchdog = setInterval(() => {
          if (!running || performance.now() - moved < STALLED_MS) return;
          stalled = true;
          // Stops what can be stopped (FFmpeg workers end); the line goes on even if something never answers
          reject(new Error("This file got stuck and was stopped"));
          stop.abort(new Error("stalled"));
        }, 1000);
        // Cancelled: the line moves on at once, even if some step (a download) can't be stopped
        stop.signal.addEventListener("abort", () => reject(stop.signal.reason ?? new DOMException("Cancelled", "AbortError")), { once: true });
      })]);
    } catch (error) {
      reply({
        type: "morph:error", aborted: stop.signal.aborted && !stalled, stalled,
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      clearInterval(watchdog);
      clearInterval(alive);
      jobs.delete(id);
      jobCount--;
    }
  }).catch(() => { /* a reply that couldn't be sent must not stop the jobs after it */ });
}

/** Progress at most every 1% or 250 ms (a new try, going back to 0, always shows), so the asker isn't flooded */
function throttledProgress(reply: Reply): (part: number | null) => void {
  let shown: number | null | undefined, at = 0;
  return part => {
    const now = performance.now();
    if (part === shown) return;
    if (part != null && shown != null && part > shown && part - shown < 0.01 && now - at < 250) return;
    shown = part;
    at = now;
    reply({ type: "morph:progress", part });
  };
}

// Say so at once instead of waiting for the first ping: the frame's page has loaded by now
if (window.parent !== window) {
  try { window.parent.postMessage({ type: "morph:ready", version: VERSION }, "*"); } catch { /* the ping still works */ }
}

window.addEventListener("message", event => {
  const data = event.data;
  if (!data || typeof data !== "object" || typeof data.type !== "string" || !data.type.startsWith("morph:")) return;
  const source = event.source as Window | null;
  if (!source || source === window || typeof (source as Window).postMessage !== "function") return;

  // An opaque origin ("null") can't be named as a target; the answer still goes only to `source`
  const targetOrigin = event.origin && event.origin !== "null" ? event.origin : "*";
  const reply: Reply = message => {
    try { source.postMessage({ ...message, id: data.id }, { targetOrigin }); } catch (e) { console.warn("[embed] could not answer:", e); }
  };

  switch (data.type) {
    case "morph:ping":
      reply({ type: "morph:ready", version: VERSION });
      break;
    case "morph:cancel":
      jobsBy.get(source)?.get(String(data.id))?.abort();
      break;
    case "morph:convert":
      if (typeof data.id !== "string" || !(data.file instanceof Blob) || !TARGETS.includes(data.target)) {
        reply({ type: "morph:error", message: "Bad request" });
        break;
      }
      admit(source, data.id, reply, (signal, progress, step, touch) => convert(data as ConvertRequest, reply, signal, progress, step, touch));
      break;
    case "morph:compress":
      if (typeof data.id !== "string" || !(data.file instanceof Blob) || !(Number(data.targetBytes) >= 0)) {
        reply({ type: "morph:error", message: "Bad request" });
        break;
      }
      admit(source, data.id, reply, (signal, progress, step, touch) => compress(data as CompressRequest, reply, signal, progress, step, touch));
      break;
  }
});

/** How many entries a ZIP's central directory lists, or null when it can't be told (ZIP64, damaged) */
async function listedEntries(file: Blob): Promise<number | null> {
  const tail = new Uint8Array(await file.slice(Math.max(0, file.size - 65_557)).arrayBuffer());
  for (let at = tail.length - 22; at >= 0; at--) {
    if (tail[at] === 0x50 && tail[at + 1] === 0x4b && tail[at + 2] === 0x05 && tail[at + 3] === 0x06) {
      const count = tail[at + 10] | (tail[at + 11] << 8);
      return count === 0xffff ? null : count;
    }
  }
  return null;
}

/**
 * Packs a ZIP again with the strongest DEFLATE level. Names, dates and permissions stay the same.
 * Worth it for a ZIP that was made quickly or stored without compression; files inside that are
 * already compressed (videos, JPEGs) barely shrink. Null when it can't be done safely or gets no smaller.
 */
async function repackZip(file: Blob, signal: AbortSignal, onProgress: (part: number) => void, ceiling = 0): Promise<Blob | null> {
  // Past this the result is no use: no smaller than the original, or over what the asker can accept
  const stopAt = ceiling > 0 ? Math.min(file.size, ceiling + 1) : file.size;
  // Counted from the last bytes before anything is opened: ZIP64 (which can't be counted here), damaged
  // and huge archives are left as they are without JSZip indexing them first
  const listed = await listedEntries(file);
  if (listed == null || listed > MAX_ZIP_ENTRIES) return null;
  signal.throwIfAborted();
  const JSZip = (await import("jszip")).default;
  const zip = await JSZip.loadAsync(file);
  signal.throwIfAborted();
  // JSZip keys entries by name: two entries with one name would become one, and the "smaller" ZIP would be missing a file
  if (listed !== Object.keys(zip.files).length) return null;
  const unix = Object.values(zip.files).some(entry => entry.unixPermissions != null);

  type Inner = { _data?: { compression?: { magic?: string }; uncompressedSize?: number }; options: { compression?: string | null } };
  // A bomb (gigabytes that pack into a few megabytes) would keep the converter busy for minutes: not tried
  const unpacked = Object.values(zip.files).reduce((n, e) => n + ((e as unknown as Inner)._data?.uncompressedSize ?? 0), 0);
  if (unpacked > 1024 * 1024 * 1024 || unpacked > file.size * 50) return null;

  // JSZip copies a DEFLATE entry's old stream as it is, whatever the level asked for. Giving each entry's codec
  // another name makes it decompress and compress again, still streamed one entry at a time. Entries that are
  // compressed media already would barely shrink, so their streams are copied.
  const PACKED = /\.(mp4|m4v|mov|mkv|webm|avi|mp3|m4a|aac|ogg|opus|flac|jpe?g|png|gif|webp|avif|heic|zip|7z|rar|gz|xz|bz2|zst|woff2?)$/i;
  for (const [name, entry] of Object.entries(zip.files)) {
    const inner = entry as unknown as Inner;
    const data = inner._data;
    if (PACKED.test(name)) {
      // Stored media stays stored: DEFLATE would spend a long time on it for nothing
      if (data?.compression?.magic === "\x00\x00") inner.options.compression = "STORE";
      continue;
    }
    if (data?.compression?.magic) data.compression = { ...data.compression, magic: "recompress" };
  }

  return new Promise<Blob | null>((resolve, reject) => {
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
        // Already as big as the original: it can't come out smaller, so stop here
        if (length >= stopAt) { stream.pause(); chunks.length = 0; signal.removeEventListener("abort", onAbort); resolve(null); return; }
        if (meta.percent - shown >= 1) onProgress((shown = meta.percent) / 100);
      })
      .on("error", error => { signal.removeEventListener("abort", onAbort); reject(error); })
      .on("end", () => {
        signal.removeEventListener("abort", onAbort);
        resolve(new Blob(chunks as BlobPart[], { type: "application/zip" }));
      })
      .resume();
  });
}

/** Compresses bytes already here, as on the Compress page */
async function compressBytes(name: string, bytes: Uint8Array, options: CompressOptions, signal: AbortSignal, progress: (part: number | null) => void, step: (step: CompressionStep) => void, touch?: () => void) {
  const { applyFileCompression, QUALITY_PRESETS } = await import("../compress.ts");
  const quality = pick(options.quality, ["small", "balanced", "best"] as const, "balanced");
  const notes: CompressionNote[] = [];
  const [out] = await applyFileCompression(
    [{ name, bytes }],
    Math.floor(Number(options.targetBytes)),
    "auto",
    pick(options.speed, ["fast", "balanced", "quality"] as const, "balanced"),
    QUALITY_PRESETS[quality].crf,
    pick(options.codec, ["h264", "h265"] as const, "h264"),
    false,
    quality,
    notes,
    {
      signal, onProgress: progress, onStep: step, onActivity: touch,
      fit: options.fit === true, ...(options.container === "mp4" ? { container: "mp4" as const } : {}),
      ...(Number(options.maxBytes) > 0 ? { maxBytes: Math.floor(Number(options.maxBytes)) } : {}),
    },
  );
  return { out, kept: out.bytes === bytes, reason: notes.find(n => n.reason !== "metadata-kept")?.reason ?? null };
}

/** Refuses a file that can't be processed here before it is read into memory */
async function admitSize(name: string, file: Blob) {
  const { withinMemory } = await import("../compress.ts");
  if (!withinMemory(name, file.size)) throw new Error("too large to process on this device");
}

async function compress(request: CompressRequest, reply: Reply, signal: AbortSignal, progress: (part: number | null) => void, step: (step: CompressionStep) => void, touch: () => void) {
  const zipName = request.name || (request.file instanceof File ? request.file.name : "");
  if (/\.zip$/i.test(zipName)) {
    step("encoding");
    // JSZip holds the whole archive and its new copy: as for other files, nothing past what fits in memory
    await admitSize(zipName, request.file);
    const ceiling = Math.max(Math.floor(Number(request.targetBytes)) || 0, Math.floor(Number(request.maxBytes)) || 0);
    const out = await repackZip(request.file, signal, progress, ceiling);
    const target = Math.floor(Number(request.targetBytes));
    reply({
      type: "morph:done",
      name: zipName,
      file: out,
      size: out ? out.size : request.file.size,
      reason: !out ? "not-smaller" : target > 0 && out.size > target ? "over-target" : null,
    });
    return;
  }

  const name = request.name || (request.file instanceof File ? request.file.name : "file");
  await admitSize(name, request.file);
  const bytes = new Uint8Array(await request.file.arrayBuffer());
  signal.throwIfAborted();
  const { out, kept, reason } = await compressBytes(name, bytes, request, signal, progress, step, touch);
  reply({
    type: "morph:done",
    name: out.name,
    // null: the original was the better file, so the asker keeps its own copy
    file: kept ? null : new Blob([out.bytes as BlobPart]),
    size: kept ? request.file.size : out.bytes.length,
    reason,
  });
}

async function convert(request: ConvertRequest, reply: Reply, signal: AbortSignal, progress: (part: number | null) => void, step: (step: CompressionStep) => void, touch: () => void) {
  const { convertForPlayback } = await import("../compress.ts");
  const name = request.name || (request.file instanceof File ? request.file.name : "file");
  const budget = Number(request.budgetBytes) > 0 ? Math.floor(Number(request.budgetBytes)) : 0;
  const maxBytes = Math.max(Number(request.maxBytes) > 0 ? Math.floor(Number(request.maxBytes)) : budget, budget);
  const picture = request.target === "png" || request.target === "jpg";
  // Pictures are read whole by the decoder, video and sound by FFmpeg unless WebCodecs takes them
  await admitSize(name, request.file);
  let input: Uint8Array | null = new Uint8Array(await request.file.arrayBuffer());
  signal.throwIfAborted();
  // A picture that has to fit is fitted from the picture decoded here, not from a lossy copy afterwards
  let out = await convertForPlayback({ name, bytes: input }, request.target, {
    signal, onProgress: progress, onStep: step, onActivity: touch, ...(maxBytes > budget ? { maxBytes } : {}),
  }, budget, picture && !!request.compress);
  // The original isn't needed any more: let it go before compressing holds more
  input = null;

  // Over what the asker can accept: compress it here, rather than send it back only to have it sent again.
  // Between the budget and that limit it already fits, so it isn't encoded again.
  let reason: string | null = null;
  // A picture was already fitted from its decoded original: compressing the result again only loses quality
  if (budget > 0 && out.bytes.length > maxBytes && picture) reason = "over-target";
  else if (budget > 0 && out.bytes.length > maxBytes && request.compress) {
    const squeezed = await compressBytes(out.name, out.bytes, { ...request.compress, targetBytes: budget, maxBytes }, signal, progress, step, touch);
    if (!squeezed.kept && squeezed.out.bytes.length < out.bytes.length) out = squeezed.out;
    reason = out.bytes.length > maxBytes ? "over-target" : null;
  }
  const ext = out.name.split(".").pop()?.toLowerCase() ?? "";
  const type = OUT_MIME[ext] ?? MIME[request.target];
  reply({ type: "morph:done", name: out.name, file: new Blob([out.bytes as BlobPart], { type }), size: out.bytes.length, reason });
}
