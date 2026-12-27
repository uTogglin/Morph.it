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

/** The first of the sample rates that AAC can be made at: the sound's own, or 48 kHz, which every encoder takes. Null for none. */
export async function aacRateFor(numberOfChannels: number, sampleRate: number, bitrate: number): Promise<number | null> {
  for (const rate of [sampleRate, 48_000]) if (await canEncodeSound("aac", { numberOfChannels, sampleRate: rate, bitrate })) return rate;
  return null;
}
