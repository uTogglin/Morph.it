/** Reading the text aloud: makes the sound, and says which word is spoken at which moment. */
import { getTts, savedVoice, encodeWavFromChunks } from "../../speech-tool.ts";
import { settings } from "../../settings/store.ts";
import { buildTimings, chunkTextForTTS, type WordTiming } from "../../utils/tts-player.ts";
import type { Line, LineId } from "./text.ts";

export { findWordAtTime, formatTime } from "../../utils/tts-player.ts";

export interface Spoken {
  /** The paragraphs, with a span for each word */
  html: DocumentFragment;
  words: WordTiming[];
  /** For each word its line and the number of its sentence */
  lines: (LineId | null)[];
  sentences: number[];
  /** Loudness from 0 to 1, in equal steps */
  loudness: number[];
  sound: Blob;
}

const BARS = 158;
const ENDS = /[.!?।॥。！？]["'”’»)\]]*$/;
/** "3." in front of a heading, "J.", "Dr." */
const GOES_ON = /^(\d{1,2}|\p{Lu}|Dr|Mr|Mrs|Ms|St|No)\.$/u;

/** What decides how it sounds. The same key means that it doesn't have to be made again. */
export const keyOf = (groups: Line[][]) => JSON.stringify([savedVoice(), settings.ttsSpeed, groups]);

/** `onStep` gets how far it is, from 0 to 1 */
export async function speak(groups: Line[][], signal: AbortSignal, onStep: (step: string, part: number) => void): Promise<Spoken> {
  const voice = savedVoice(), speed = settings.ttsSpeed;
  onStep("Getting the voice", 0);
  const tts = await getTts(voice, pct => { if (!signal.aborted) onStep("Getting the voice", pct / 100 * .6); });
  signal.throwIfAborted();

  const chunks = chunkTextForTTS(groups.map(group => group.map(line => line.text).join("\n")).join("\n\n"));
  const sounds: Float32Array[] = [], made: { text: string; samples: number }[] = [];
  let rate = 24000;
  for (const [i, text] of chunks.entries()) {
    onStep("Making the sound", .6 + .4 * i / chunks.length);
    const result = await tts.generate(text, { voice, speed });
    signal.throwIfAborted();
    const data: Float32Array = result?.data ?? result?.audio;
    if (!(data instanceof Float32Array) || !data.length) throw new Error("The voice gave no sound.");
    rate = result.sampling_rate || rate;
    sounds.push(data);
    made.push({ text, samples: data.length });
  }

  // The voice gets the text in pieces, and a piece can end inside a very long word
  const spans: HTMLSpanElement[] = [], lines: (LineId | null)[] = [], sentences: number[] = [];
  const html = document.createDocumentFragment();
  const pieces = chunks.flatMap(chunk => chunk.trim().split(/\s+/).filter(Boolean));
  let piece = 0, sentence = 0;
  for (const group of groups) {
    const p = document.createElement("p");
    p.dir = "auto";
    for (const line of group) for (let word of line.text.trim().split(/\s+/)) {
      if (p.firstChild) p.append(" ");
      while (word && piece < pieces.length) {
        const span = document.createElement("span");
        span.textContent = pieces[piece];
        p.append(span);
        spans.push(span);
        lines.push(line.id);
        sentences.push(sentence);
        word = word.slice(pieces[piece++].length);
      }
      const last = p.lastChild?.textContent ?? "";
      if (ENDS.test(last) && !GOES_ON.test(last)) sentence++;
    }
    sentence++;
    html.append(p);
  }
  const words = buildTimings(made, rate, spans);
  const loudness = loudnessOf(sounds);
  // Empties the pieces as it goes, so that a long text isn't in memory twice
  return { html, words, lines, sentences, loudness, sound: encodeWavFromChunks(sounds, rate) };
}

function loudnessOf(sounds: Float32Array[]): number[] {
  const total = sounds.reduce((sum, s) => sum + s.length, 0), bars = new Array<number>(BARS).fill(0);
  let at = 0;
  for (const sound of sounds) {
    for (let i = 0; i < sound.length; i += 7) bars[Math.min(BARS - 1, Math.floor((at + i) / total * BARS))] += sound[i] ** 2;
    at += sound.length;
  }
  const most = Math.sqrt(Math.max(...bars)) || 1;
  return bars.map(sum => Math.sqrt(sum) / most);
}
