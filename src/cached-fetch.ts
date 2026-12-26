/**
 * Cache API wrapper for WASM and large binary assets.
 * Controlled by a user preference — on first visit a prompt asks whether to
 * keep models cached locally.  The choice is stored in localStorage.
 *
 * Key: "convert-cache-models"  →  "yes" | "no"
 *
 * Caches managed:
 *   - "convert-assets-v1"   — our WASM / binary asset cache
 *   - "transformers-cache"  — @huggingface/transformers (Whisper, Kokoro, BART)
 */

import { onSetting, settings } from "./settings/store.ts";

export const ASSET_CACHE_NAME = "convert-assets-v1";
const HF_CACHE_NAME = "transformers-cache";
const KOKORO_CACHE_NAME = "kokoro-voices";

/** Read the user's caching preference (null = not yet decided). */
function getCachePref(): "yes" | "no" | null {
  return settings.cacheModels || null;
}

/**
 * AI models only run in workers, which can't read this. Each gets the choice with its
 * load request, and hands it to @huggingface/transformers (see loadTransformers).
 */
export { getCachePref };

/**
 * Fetch with optional Cache API persistence.
 * If the user opted in → check cache first, store on miss.
 * If the user opted out (or hasn't decided yet) → plain fetch.
 */
/**
 * This site's own copies have no version in their name, and a cached entry is never checked again: they are
 * stored under a key with the package version, so a deploy with a new encoder never meets an old WASM.
 * Keep in step with package.json (as the CDN URLs in cdn.ts are).
 */
const OWN_ASSET_VERSIONS: Record<string, string> = {
  "/wasm/ffmpeg-core.js": "0.13.0",
  "/wasm/ffmpeg-core.wasm": "0.13.0",
  "/wasm/magick.wasm": "0.0.47",
};

function cacheKeyOf(url: string): string {
  try {
    const parsed = new URL(url, location.href);
    const version = parsed.origin === location.origin ? OWN_ASSET_VERSIONS[parsed.pathname] : undefined;
    return version ? `${parsed.origin}${parsed.pathname}?v=${version}` : url;
  } catch {
    return url;
  }
}

export async function cachedFetch(url: string): Promise<Response> {
  if (getCachePref() !== "yes") return fetch(url);
  const key = cacheKeyOf(url);
  let cache: Cache;
  try {
    cache = await caches.open(ASSET_CACHE_NAME);
    const cached = await cache.match(key);
    if (cached) {
      console.log(`[Cache] Hit: ${url}`);
      return cached;
    }
  } catch {
    return fetch(url);
  }
  const response = await fetch(url);
  if (response.ok) {
    // Stored while it is being used, so nobody waits for the disk. A full or refused cache only means it is
    // downloaded again next time.
    void cache.put(key, response.clone()).then(
      () => console.log(`[Cache] Stored: ${url}`),
      e => console.warn(`[Cache] Could not store ${url}:`, e),
    );
  }
  return response;
}

/**
 * Request persistent storage so the browser won't evict cached models/WASM.
 * Only meaningful when caching is enabled.
 */
export async function requestPersistentStorage(): Promise<void> {
  if (getCachePref() !== "yes") return;
  try {
    if (navigator.storage?.persist) {
      const persisted = await navigator.storage.persisted();
      if (!persisted) {
        const granted = await navigator.storage.persist();
        console.log(`[Cache] Persistent storage ${granted ? "granted" : "denied"}`);
      }
    }
  } catch {}
}

/**
 * Delete all cached assets — our WASM cache AND the HuggingFace transformers
 * model cache (Whisper, Kokoro TTS, BART summarizer).
 */
export async function clearModelCache(): Promise<void> {
  try { await caches.delete(ASSET_CACHE_NAME); } catch {}
  try { await caches.delete(HF_CACHE_NAME); } catch {}
  try { await caches.delete(KOKORO_CACHE_NAME); } catch {}
  console.log("[Cache] Cleared all model caches");
}

/**
 * Get cache statistics: total size in bytes and number of cached entries.
 */
export async function getCacheStats(): Promise<{ totalSize: number; fileCount: number }> {
  let totalSize = 0;
  let fileCount = 0;
  try {
    for (const name of [ASSET_CACHE_NAME, HF_CACHE_NAME, KOKORO_CACHE_NAME]) {
      const exists = await caches.has(name);
      if (!exists) continue;
      const cache = await caches.open(name);
      const keys = await cache.keys();
      for (const req of keys) {
        fileCount++;
        try {
          const resp = await cache.match(req);
          if (resp) {
            const blob = await resp.blob();
            totalSize += blob.size;
          }
        } catch {}
      }
    }
  } catch {}
  return { totalSize, fileCount };
}

/**
 * Clear all site data: caches, localStorage, sessionStorage, then reload.
 */
export async function clearAllSiteData(): Promise<void> {
  try { await caches.delete(ASSET_CACHE_NAME); } catch {}
  try { await caches.delete(HF_CACHE_NAME); } catch {}
  try { await caches.delete(KOKORO_CACHE_NAME); } catch {}
  try { localStorage.clear(); } catch {}
  try { sessionStorage.clear(); } catch {}
  location.reload();
}

// Switched on: ask the browser to keep them. Switched off: delete them.
onSetting("cacheModels", choice => { void (choice === "yes" ? requestPersistentStorage() : clearModelCache()); });
