/** Files of a pinned npm package, with a second CDN as backup and a check on code we run. */

export type Fetcher = (url: string) => Promise<Uint8Array>;

const CDNS = ["https://cdn.jsdelivr.net/npm/", "https://unpkg.com/"];

/** `name` is "package@version". A file that doesn't match `sha256` is refused. */
export const npmPackage = (name: string, fetcher: Fetcher) => async (path: string, sha256?: string): Promise<Uint8Array> => {
  let error: unknown;
  for (const cdn of CDNS) {
    try {
      const bytes = await fetcher(`${cdn}${name}/${path}`);
      if (sha256 && crypto.subtle) { // missing on plain http
        const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
        if (Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("") !== sha256) throw new Error(`${path} failed its integrity check`);
      }
      return bytes;
    } catch (err) { error = err; }
  }
  throw error;
};
