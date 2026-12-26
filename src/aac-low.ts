import { canEncodeAudio } from "mediabunny";

let added: Promise<boolean> | null = null;

/** An AAC encoder of our own (FFmpeg's, in a worker), used by Mediabunny from then on. Loaded only when needed. */
const addOwnAac = () => added ??= import("@mediabunny/aac-encoder").then(
  ({ registerAacEncoder }) => { registerAacEncoder(); return true; },
  e => { console.warn("[aac] could not load the low-bitrate encoder:", e); added = null; return false; },
);

/**
 * Whether sound can be encoded like this. Chrome on Windows has no AAC below 96 kb/s, which is too much for a long
 * video at a small limit: then our own encoder is brought in, so the picture can stay on the graphics card
 * instead of the whole video going through FFmpeg.
 */
export async function canEncodeSound(codec: "aac" | "opus", options: Parameters<typeof canEncodeAudio>[1]): Promise<boolean> {
  if (await canEncodeAudio(codec, options)) return true;
  return codec === "aac" && await addOwnAac() && canEncodeAudio(codec, options);
}
