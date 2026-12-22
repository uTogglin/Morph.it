import { ASSET_CACHE_NAME } from "../cached-fetch.ts";

/**
 * Download a model with progress, optionally persisting it in the asset cache.
 *
 * `useCache` is passed in rather than read from the user's preference because
 * workers have no access to localStorage.
 */
export async function fetchModel(
  url: string,
  useCache: boolean,
  onProgress?: (loaded: number, total: number) => void,
): Promise<Uint8Array> {
  const cache = useCache && typeof caches !== "undefined"
    ? await caches.open(ASSET_CACHE_NAME).catch(() => null)
    : null;
  const hit = await cache?.match(url);
  if (hit) return new Uint8Array(await hit.arrayBuffer());

  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const total = Number(response.headers.get("content-length")) || 0;

  const parts: Uint8Array[] = [];
  let loaded = 0, lastReport = 0;
  const reader = response.body!.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    loaded += value.length;
    const now = performance.now();
    if (now - lastReport > 200) {
      lastReport = now;
      onProgress?.(loaded, total);
    }
  }
  if (total && loaded < total) throw new Error("download was interrupted");

  const bytes = new Uint8Array(loaded);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  // A full disk or private window must not fail the job.
  await cache?.put(url, new Response(bytes as BodyInit)).catch(() => {});
  return bytes;
}
