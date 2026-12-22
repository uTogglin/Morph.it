// ── AudioExport ───────────────────────────────────────────────────────────────
// Mixes all audio tracks for export, a few seconds at a time.
//
// The mix itself uses the same Web Audio nodes as the live AudioMixer (volume,
// pan, 5-band EQ), in one OfflineAudioContext per chunk. Each chunk starts a
// little early so that the EQ filters have settled when its audible part begins.

import { AudioSampleSink, type AudioSample } from 'mediabunny';
import type { Clip, Project, Track } from './types.ts';
import { clipTimelineDuration } from './types.ts';
import { createEqFilters } from './AudioMixer.ts';
import { clipGainAt } from './ClipGain.ts';
import type { ExportMedia } from './ExportDecoder.ts';

const CHUNK_SECONDS   = 5;
const PREROLL_SECONDS = 0.2;

/** The audio tracks that are heard: muted tracks never are, and solo silences the others. */
function audibleTracks(project: Project): Track[] {
  const tracks = project.tracks.filter(t => t.kind === 'audio' && !t.muted && t.clips.length > 0);
  // A soloed track without clips still silences the others
  const hasSolo = project.tracks.some(t => t.kind === 'audio' && !t.muted && t.solo);
  return hasSolo ? tracks.filter(t => t.solo) : tracks;
}

interface MixClip {
  clip: Clip;
  audio: ClipAudio;
  /** Position on the timeline in samples. */
  start: number;
  length: number;
}

export class ProjectAudio {
  private constructor(
    private tracks: { track: Track; clips: MixClip[]; channels: number }[],
    private sampleRate: number,
    private total: number,
  ) {}

  /** Returns null if nothing on the timeline has sound. */
  static async open(
    project: Project, media: ExportMedia, onWarning?: (msg: string) => void,
  ): Promise<ProjectAudio | null> {
    const { sampleRate } = project;
    const failed = new Set<File>();
    const sources = new Map<File, Promise<PcmSource | null>>();
    const tracks = [];
    for (const track of audibleTracks(project)) {
      const clips: MixClip[] = [];
      for (const clip of track.clips) {
        const file = clip.sourceFile;
        if (!sources.has(file)) sources.set(file, openPcm(file, media, sampleRate));
        const source = await sources.get(file);
        if (!source) {
          const { readable, hasAudio } = await media.open(file);
          if (hasAudio || !readable) failed.add(file);
          continue;
        }
        clips.push({
          clip,
          audio: new ClipAudio(clip, source.fork(), sampleRate),
          start: Math.round(clip.timelineStart * sampleRate),
          length: Math.round(clipTimelineDuration(clip) * sampleRate),
        });
      }
      if (clips.length > 0) {
        tracks.push({ track, clips, channels: Math.max(...clips.map(c => c.audio.channels)) });
      }
    }
    for (const file of failed) onWarning?.(`The sound of "${file.name}" is missing: this browser can't decode it.`);
    return tracks.length > 0 ? new ProjectAudio(tracks, sampleRate, Math.ceil(project.duration * sampleRate)) : null;
  }

  /** Yields the whole mix as consecutive stereo buffers. */
  async *chunks(): AsyncGenerator<AudioBuffer> {
    const { sampleRate, total } = this;
    const size = CHUNK_SECONDS * sampleRate;
    for (let start = 0; start < total; start += size) {
      const from = Math.max(0, start - Math.round(PREROLL_SECONDS * sampleRate));
      const to = Math.min(total, start + size);
      const ctx = new OfflineAudioContext(2, to - from, sampleRate);

      for (const { track, clips, channels } of this.tracks) {
        const active = clips.filter(c => c.start < to && c.start + c.length > from);
        if (active.length === 0) continue;

        const gain = new GainNode(ctx, { gain: track.volume });
        // The panner treats mono differently, so the layout must not vary between chunks
        if (channels > 1) { gain.channelCount = 2; gain.channelCountMode = 'explicit'; }
        const panner = new StereoPannerNode(ctx, { pan: track.pan });
        let last: AudioNode = gain.connect(panner);
        if (track.eq?.some(band => band.gain !== 0)) {
          for (const filter of createEqFilters(ctx, track.eq)) last = last.connect(filter);
        }
        last.connect(ctx.destination);

        for (const c of active) {
          const first = Math.max(from, c.start);
          const count = Math.min(to, c.start + c.length) - first;
          const data = await c.audio.read(first - c.start, count);
          const buffer = new AudioBuffer({ length: count, numberOfChannels: data.length, sampleRate });
          if (c.clip.fadeIn || c.clip.fadeOut || c.clip.audioGain !== 1) {
            for (let i = 0; i < count; i++) {
              const volume = clipGainAt(c.clip, (first - c.start + i) / sampleRate);
              for (const d of data) d[i] *= volume;
            }
          }
          data.forEach((d, i) => buffer.copyToChannel(d, i));
          const source = new AudioBufferSourceNode(ctx, { buffer });
          source.connect(gain);
          source.start((first - from) / sampleRate);
        }
      }

      const mixed = await ctx.startRendering();
      if (start === from) { yield mixed; continue; }
      const chunk = new AudioBuffer({ length: to - start, numberOfChannels: 2, sampleRate });
      for (let c = 0; c < 2; c++) chunk.copyToChannel(mixed.getChannelData(c).subarray(start - from), c);
      yield chunk;
    }
  }
}

// ── Decoded source audio ──────────────────────────────────────────────────────

type Planes = Float32Array<ArrayBuffer>[];

const silence = (channels: number, length: number): Planes =>
  Array.from({ length: channels }, () => new Float32Array(length));

interface PcmSource {
  channels: number;
  sampleRate: number;
  /** Samples [from, to) counted from time 0 of the file; silence where the file has none. */
  read(from: number, to: number): Promise<Planes>;
  /** A reader with its own position, for another clip of the same file. */
  fork(): PcmSource;
}

async function openPcm(file: File, media: ExportMedia, sampleRate: number): Promise<PcmSource | null> {
  const { audio, readable, hasAudio } = await media.open(file);
  if (audio) return new SinkPcm(new AudioSampleSink(audio), await audio.getNumberOfChannels(), await audio.getSampleRate());
  if (readable && !hasAudio) return null;
  // Some browsers have formats that only decodeAudioData knows
  try {
    const buffer = await new OfflineAudioContext(2, 1, sampleRate).decodeAudioData(await file.arrayBuffer());
    return new BufferPcm(buffer);
  } catch {
    return null;
  }
}

class BufferPcm implements PcmSource {
  channels: number;
  sampleRate: number;
  constructor(private buffer: AudioBuffer) {
    this.channels = buffer.numberOfChannels;
    this.sampleRate = buffer.sampleRate;
  }
  fork(): PcmSource { return this; }
  async read(from: number, to: number): Promise<Planes> {
    const out = silence(this.channels, to - from);
    out.forEach((d, c) => {
      const start = Math.max(0, from);
      if (start < to) d.set(this.buffer.getChannelData(c).subarray(start, to), start - from);
    });
    return out;
  }
}

/** Decodes forwards as far as needed, and keeps only the samples from the latest read on. */
class SinkPcm implements PcmSource {
  private samples: AsyncGenerator<AudioSample, void, unknown> | null = null;
  private blocks: { start: number; data: Planes }[] = [];
  /** Everything from `keptFrom` up to `decodedTo` is in `blocks`. */
  private keptFrom = 0;
  private decodedTo = 0;

  constructor(private sink: AudioSampleSink, public channels: number, public sampleRate: number) {}

  fork(): PcmSource { return new SinkPcm(this.sink, this.channels, this.sampleRate); }

  async read(from: number, to: number): Promise<Planes> {
    // Restart when going back, or to skip a long part
    if (!this.samples || from < this.keptFrom || from > this.decodedTo + 5 * this.sampleRate) {
      void this.samples?.return();
      this.samples = this.sink.samples(Math.max(0, from / this.sampleRate));
      this.blocks = [];
      this.decodedTo = from;
    }
    this.keptFrom = from;
    while (this.decodedTo < to) {
      const { value: sample, done } = await this.samples.next();
      if (done || !sample) { this.decodedTo = Infinity; break; }
      const start = Math.round(sample.timestamp * this.sampleRate);
      const data = silence(this.channels, sample.numberOfFrames);
      for (let c = 0; c < this.channels; c++) {
        sample.copyTo(data[c], { planeIndex: Math.min(c, sample.numberOfChannels - 1), format: 'f32-planar' });
      }
      this.decodedTo = Math.max(this.decodedTo, start + sample.numberOfFrames);
      sample.close();
      this.blocks.push({ start, data });
    }
    this.blocks = this.blocks.filter(b => b.start + b.data[0].length > from);
    const out = silence(this.channels, to - from);
    for (const { start, data } of this.blocks) {
      const a = Math.max(from, start), b = Math.min(to, start + data[0].length);
      if (a < b) data.forEach((d, c) => out[c].set(d.subarray(a - start, b - start), a - from));
    }
    return out;
  }
}

// ── Clip audio: trim, direction, sample rate, speed ───────────────────────────

/** Reads the sound of one clip at the project's sample rate. */
class ClipAudio {
  channels: number;
  private resampler: Resampler;
  private stretcher: Stretcher | null = null;

  constructor(private clip: Clip, pcm: PcmSource, private sampleRate: number) {
    this.channels = pcm.channels;
    this.resampler = new Resampler(pcm, sampleRate);
    const speed = Math.abs(clip.speed);
    if (speed !== 1) {
      this.stretcher = new Stretcher((from, to) => this.readSource(from, to), this.channels, speed, sampleRate);
    }
  }

  /** `count` samples from position `from` in the clip. Reads must go forwards, but may overlap a little. */
  read(from: number, count: number): Promise<Planes> {
    return this.stretcher ? this.stretcher.read(from, count) : this.readSource(from, from + count);
  }

  /** Samples counted from the clip's first one, backwards in the file if the clip is reversed. */
  private async readSource(from: number, to: number): Promise<Planes> {
    const { clip, sampleRate } = this;
    if (clip.speed >= 0) {
      const start = Math.round(clip.sourceStart * sampleRate);
      return this.resampler.read(start + from, start + to);
    }
    const end = Math.round(clip.sourceEnd * sampleRate);
    const planes = await this.resampler.read(end - to, end - from);
    for (const plane of planes) plane.reverse();
    return planes;
  }
}

/** Windowed-sinc resampling to the project's sample rate. */
class Resampler {
  private static readonly HALF = 16;
  /** One filter for each position between two input samples that can occur. */
  private filters: Float32Array[] = [];
  private up: number;
  private down: number;
  private half: number;

  constructor(private pcm: PcmSource, sampleRate: number) {
    const gcd = (a: number, b: number): number => b ? gcd(b, a % b) : a;
    const d = gcd(pcm.sampleRate, sampleRate);
    this.up = sampleRate / d;
    this.down = pcm.sampleRate / d;
    const cutoff = Math.min(1, this.up / this.down) * 0.97;
    this.half = Math.ceil(Resampler.HALF / Math.min(1, this.up / this.down));
    if (this.up === this.down) return;
    for (let p = 0; p < this.up; p++) {
      const filter = new Float32Array(2 * this.half);
      let sum = 0;
      for (let i = 0; i < filter.length; i++) {
        const x = i - this.half + 1 - p / this.up;
        const sinc = x === 0 ? 1 : Math.sin(Math.PI * cutoff * x) / (Math.PI * cutoff * x);
        const w = Math.cos(Math.PI * x / (2 * this.half));
        sum += filter[i] = sinc * w * w;
      }
      for (let i = 0; i < filter.length; i++) filter[i] /= sum;
      this.filters.push(filter);
    }
  }

  async read(from: number, to: number): Promise<Planes> {
    if (this.up === this.down) return this.pcm.read(from, to);
    const { up, down, half } = this;
    const position = (n: number) => Math.floor(n * down / up);
    const first = position(from) - half + 1;
    const input = await this.pcm.read(first, position(to) + half + 1);
    return input.map(source => {
      const out = new Float32Array(to - from);
      for (let n = from; n < to; n++) {
        const at = position(n);
        const filter = this.filters[n * down - at * up];
        const offset = at - half + 1 - first;
        let sum = 0;
        for (let i = 0; i < filter.length; i++) sum += source[offset + i] * filter[i];
        out[n - from] = sum;
      }
      return out;
    });
  }
}

/**
 * Changes the speed without changing the pitch, like media elements do (WSOLA):
 * the output is a chain of crossfaded input blocks, each picked near its ideal
 * position where it continues the waveform best.
 */
class Stretcher {
  private hop: number;
  private search: number;
  private block = 0;
  /** Where the block after the previous one starts in the input. */
  private continuation = 0;
  /** Finished output from position `outFrom` on. */
  private out: Planes;
  private outFrom = 0;

  constructor(
    private input: (from: number, to: number) => Promise<Planes>,
    channels: number, private speed: number, sampleRate: number,
  ) {
    this.hop = Math.round(sampleRate * 0.02);
    this.search = Math.round(sampleRate * 0.006);
    this.out = silence(channels, 0);
  }

  async read(from: number, count: number): Promise<Planes> {
    // Start near a part that is far ahead
    if (from > this.outFrom + this.out[0].length + this.hop) {
      this.block = Math.floor(from / this.hop);
      this.continuation = this.ideal(this.block);
      this.outFrom = this.block * this.hop;
      this.out = this.out.map(() => new Float32Array(0));
    }
    const missing = Math.ceil((from + count - this.outFrom - this.out[0].length) / this.hop);
    if (missing > 0) await this.produce(missing);
    const skip = from - this.outFrom;
    const result = this.out.map(d => d.slice(skip, skip + count));
    // Keep what the next, overlapping read may ask for again
    const drop = Math.max(0, skip + count - Math.ceil(PREROLL_SECONDS * 1.5 * this.hop / 0.02));
    this.out = this.out.map(d => d.slice(drop));
    this.outFrom += drop;
    return result;
  }

  /** Input position of a block that puts its middle, where it's loudest, at the right time. */
  private ideal(block: number): number {
    return Math.round((block + 1) * this.hop * this.speed) - this.hop;
  }

  private async produce(blocks: number): Promise<void> {
    const { hop, search } = this;
    const from = Math.min(this.continuation, this.ideal(this.block) - search);
    const to = Math.max(this.ideal(this.block + blocks) + search, this.continuation) + 2 * hop;
    const input = await this.input(from, to);
    const mono = new Float32Array(to - from);
    for (const d of input) for (let i = 0; i < d.length; i++) mono[i] += d[i];

    const old = this.out[0].length;
    const out = this.out.map(d => { const n = new Float32Array(old + blocks * hop); n.set(d); return n; });
    for (let b = 0; b < blocks; b++, this.block++) {
      const target = this.continuation - from;
      const start = this.block === 0 ? target : this.bestMatch(mono, target, this.ideal(this.block) - from);
      const at = old + b * hop;
      out.forEach((d, c) => {
        const source = input[c];
        for (let i = 0; i < hop; i++) {
          const fade = 0.5 - 0.5 * Math.cos(Math.PI * (i + 0.5) / hop);
          d[at + i] = source[target + i] * (1 - fade) + source[start + i] * fade;
        }
      });
      this.continuation = start + hop + from;
    }
    this.out = out;
  }

  /** The start of the block around `center` that looks most like the one at `target`. */
  private bestMatch(mono: Float32Array, target: number, center: number): number {
    const score = (start: number, step: number) => {
      let product = 0, energy = 1e-9;
      for (let i = 0; i < this.hop; i += step) {
        const v = mono[start + i];
        product += v * mono[target + i];
        energy += v * v;
      }
      return product / Math.sqrt(energy);
    };
    let best = center, bestScore = score(center, 4);
    const scan = (from: number, to: number, stride: number, step: number) => {
      for (let start = from; start <= to; start += stride) {
        const s = score(start, step);
        if (s > bestScore) { bestScore = s; best = start; }
      }
    };
    scan(center - this.search, center + this.search, 4, 4);
    const coarse = best;
    bestScore = score(coarse, 1);
    scan(coarse - 3, coarse + 3, 1, 1);
    return best;
  }
}
