/** Small looks into a file's container, for what Mediabunny doesn't tell. They read little of it. */

/** MP4 and MOV list all their packets in one index, unless they are written in fragments (as OBS and many recorders do) */
export async function hasIndex(file: Blob, name: string): Promise<boolean> {
  if (!/\.(mp4|m4v|mov|qt|3gp|3g2|f4v)$/i.test(name)) return false;
  for (let at = 0, boxes = 0; at + 16 <= file.size && boxes < 16; boxes++) {
    const view = new DataView(await file.slice(at, at + 16).arrayBuffer());
    let size = view.getUint32(0);
    const type = view.getUint32(4);
    if (type === 0x6d6f6f66 /* moof */) return false;
    if (size === 1) size = Number(view.getBigUint64(8));
    if (size < 8) break;
    at += size;
  }
  return true;
}

const SOUND = new Set([0x03, 0x04, 0x0f, 0x11, 0x1c, 0x80, 0x81, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87, 0x8a, 0xc1, 0xc2]);
/** Descriptors of sound in a private stream: AC-3, E-AC-3, DTS, AAC */
const SOUND_DESCRIPTORS = new Set([0x6a, 0x7a, 0x7b, 0x7c]);

/**
 * Whether an MPEG transport stream lists any sound. Mediabunny leaves out a stream of a kind it doesn't know, as if the
 * file were silent; then FFmpeg has to do it, or the sound would be gone without a word.
 */
export async function transportHasSound(file: Blob): Promise<boolean> {
  const bytes = new Uint8Array(await file.slice(0, 4 * 1024 * 1024).arrayBuffer());
  // 188 bytes a packet, or 192 with a time stamp before each
  const step = [188, 192].find(n => [0, 4].some(o => bytes[o] === 0x47 && bytes[o + n] === 0x47 && bytes[o + 2 * n] === 0x47));
  if (!step) return false;
  const maps = new Set<number>();
  for (let at = bytes[0] === 0x47 ? 0 : 4; at + 188 <= bytes.length; at += step) {
    if (bytes[at] !== 0x47 || !(bytes[at + 1] & 0x40)) continue;
    const pid = (bytes[at + 1] & 0x1f) << 8 | bytes[at + 2];
    if (pid !== 0 && !maps.has(pid)) continue;
    let p = at + 4 + (bytes[at + 3] & 0x20 ? 1 + bytes[at + 4] : 0);
    p += 1 + bytes[p];
    const table = bytes[p], stop = Math.min(p + 3 + ((bytes[p + 1] & 0x0f) << 8 | bytes[p + 2]) - 4, at + 188);
    if (pid === 0 && table === 0) {
      for (let i = p + 8; i + 4 <= stop; i += 4) if (bytes[i] || bytes[i + 1]) maps.add((bytes[i + 2] & 0x1f) << 8 | bytes[i + 3]);
    } else if (table === 2) {
      let i = p + 12 + ((bytes[p + 10] & 0x0f) << 8 | bytes[p + 11]);
      while (i + 5 <= stop) {
        const type = bytes[i], length = (bytes[i + 3] & 0x0f) << 8 | bytes[i + 4];
        if (SOUND.has(type)) return true;
        for (let d = i + 5; type === 0x06 && d + 2 <= Math.min(i + 5 + length, stop); d += 2 + bytes[d + 1]) {
          if (SOUND_DESCRIPTORS.has(bytes[d]) || bytes[d] === 0x05 && String.fromCharCode(...bytes.subarray(d + 2, d + 6)) === "Opus") return true;
        }
        i += 5 + length;
      }
      return false;
    }
  }
  return false;
}
