/** MIDI files that go by other names: karaoke (.kar) and Windows RIFF MIDI (.rmi). */

/** The MIDI file inside a RIFF wrapper. Anything else comes back as it is. */
export function unwrapMidi (bytes: Uint8Array): Uint8Array {
  const id = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  if (id(0) !== "RIFF" || id(8) !== "RMID") return bytes;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let at = 12; at + 8 <= bytes.length;) {
    const size = view.getUint32(at + 4, true);
    if (id(at) === "data") return bytes.slice(at + 8, at + 8 + size);
    at += 8 + size + (size & 1);
  }
  throw new Error("The RMI file has no MIDI data in it.");
}

export function wrapMidi (midi: Uint8Array): Uint8Array {
  const padded = midi.length + (midi.length & 1), out = new Uint8Array(20 + padded), view = new DataView(out.buffer);
  out.set(new TextEncoder().encode("RIFF    RMIDdata"));
  view.setUint32(4, 12 + padded, true);
  view.setUint32(16, midi.length, true);
  out.set(midi, 20);
  return out;
}

const isMidi = (internal: string) => ["mid", "midi", "kar", "rmi"].includes(internal);
/** Converts between the MIDI file types without touching the notes, or returns null for other formats. */
export function convertMidiContainer (bytes: Uint8Array, input: string, output: string): Uint8Array | null {
  if (!isMidi(input) || !isMidi(output)) return null;
  const midi = unwrapMidi(bytes);
  return output === "rmi" ? wrapMidi(midi) : midi;
}
