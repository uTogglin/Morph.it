// ── MediaFile ─────────────────────────────────────────────────────────────────
// Reads source files with mediabunny, straight from disk: nothing here holds a
// whole file in memory. Load this module lazily, it pulls in mediabunny.

import {
  Input, Output, Conversion, BlobSource, StreamTarget, Mp4OutputFormat, AudioSampleSink,
  MP4, QTFF, MATROSKA, WEBM, MPEG_TS, MP3, WAVE, OGG, ADTS, FLAC,
  type InputVideoTrack, type InputAudioTrack, type StreamTargetChunk,
} from 'mediabunny';

// Not ALL_FORMATS: that includes HLS playlists, which would load files from the network.
const INPUT_FORMATS = [MP4, QTFF, MATROSKA, WEBM, MPEG_TS, MP3, WAVE, OGG, ADTS, FLAC];

export interface MediaFile {
  input: Input;
  /** Null if there is no video track, or the browser can't decode it. */
  video: InputVideoTrack | null;
  /** Null if there is no audio track, or the browser can't decode it. */
  audio: InputAudioTrack | null;
  /** Whether mediabunny understood the container, so that missing tracks are really missing. */
  readable: boolean;
  /** Whether the file has an audio track, decodable or not. */
  hasAudio: boolean;
}

/** Call `input.dispose()` when done. */
export async function openMediaFile(file: Blob): Promise<MediaFile> {
  const input = new Input({ formats: INPUT_FORMATS, source: new BlobSource(file) });
  const media: MediaFile = { input, video: null, audio: null, readable: false, hasAudio: false };
  try {
    media.readable = await input.canRead();
    if (!media.readable) return media;
    const video = await input.getPrimaryVideoTrack();
    if (video && typeof VideoDecoder !== 'undefined' && await video.canDecode()) media.video = video;
    const audio = await input.getPrimaryAudioTrack();
    media.hasAudio = !!audio;
    if (audio && await audio.canDecode()) media.audio = audio;
  } catch (e) {
    console.warn('[MediaFile] Could not read the file:', e);
  }
  return media;
}

// ── Import ────────────────────────────────────────────────────────────────────

export interface ProbedMedia {
  duration: number;
  hasVideo: boolean;
  /** The same media in a container that <video> can play. */
  preview: File;
}

/**
 * For files that a media element can't open or measure (e.g. MPEG-TS, or
 * recordings without a duration). Returns null if the browser can't decode them.
 */
export async function probeWithMediabunny(file: File, elementCanPlay: boolean): Promise<ProbedMedia | null> {
  const media = await openMediaFile(file);
  try {
    if (!media.video && !media.audio) return null;
    const duration = await media.input.computeDuration();
    if (!(duration > 0)) return null;
    const hasVideo = !!media.video;
    if (elementCanPlay) return { duration, hasVideo, preview: file };

    // Only the container is a problem, so the packets are copied without re-encoding
    const writer = new BlobWriter();
    const output = new Output({ format: new Mp4OutputFormat({ fastStart: false }), target: writer.target() });
    const conversion = await Conversion.init({
      input: media.input, output, tracks: 'primary', showWarnings: false,
      audio: media.audio ? {} : { discard: true },
    });
    if (!conversion.isValid || (hasVideo && !conversion.utilizedTracks.some(t => t.isVideoTrack()))) return null;
    await conversion.execute();
    return { duration, hasVideo, preview: new File([writer.toBlob('video/mp4')], file.name, { type: 'video/mp4' }) };
  } finally {
    media.input.dispose();
  }
}

// ── Waveform ──────────────────────────────────────────────────────────────────

/** Peak amplitude of the mono mix, in `count` equal steps over the audio. Null if mediabunny can't decode it. */
export async function computeFilePeaks(
  file: File, count: number,
): Promise<{ peaks: Float32Array; duration: number } | null> {
  const media = await openMediaFile(file);
  try {
    if (!media.audio) return null;
    const duration = await media.audio.computeDuration();
    if (!(duration > 0)) return null;
    const peaks = new Float32Array(count);
    for await (const sample of new AudioSampleSink(media.audio).samples()) {
      const { numberOfFrames, numberOfChannels, sampleRate, timestamp } = sample;
      const mono = new Float32Array(numberOfFrames), plane = new Float32Array(numberOfFrames);
      for (let c = 0; c < numberOfChannels; c++) {
        sample.copyTo(plane, { planeIndex: c, format: 'f32-planar' });
        for (let i = 0; i < numberOfFrames; i++) mono[i] += plane[i] / numberOfChannels;
      }
      sample.close();
      for (let i = 0; i < numberOfFrames; i++) {
        const bin = Math.floor((timestamp + i / sampleRate) / duration * count);
        if (bin >= 0 && bin < count) peaks[bin] = Math.max(peaks[bin], Math.abs(mono[i]));
      }
    }
    return { peaks, duration };
  } finally {
    media.input.dispose();
  }
}

// ── Output ────────────────────────────────────────────────────────────────────

/** Collects an output file as blobs, which the browser can move out of memory. */
export class BlobWriter {
  private parts: { start: number; end: number; blob: Blob }[] = [];

  target(): StreamTarget {
    return new StreamTarget(new WritableStream<StreamTargetChunk>({
      write: ({ data, position }) => this.write(data, position),
    }), { chunked: true, chunkSize: 4 * 1024 * 1024 });
  }

  /** Later writes replace what was at their position. */
  private write(data: Uint8Array<ArrayBuffer>, start: number): void {
    const end = start + data.byteLength;
    this.parts = this.parts.flatMap(p => {
      if (p.end <= start || p.start >= end) return [p];
      const rest = [];
      if (p.start < start) rest.push({ start: p.start, end: start, blob: p.blob.slice(0, start - p.start) });
      if (p.end > end) rest.push({ start: end, end: p.end, blob: p.blob.slice(end - p.start) });
      return rest;
    });
    this.parts.push({ start, end, blob: new Blob([data]) });
  }

  toBlob(type: string): Blob {
    this.parts.sort((a, b) => a.start - b.start);
    let end = 0;
    for (const p of this.parts) {
      if (p.start !== end) throw new Error('The output file is incomplete.');
      end = p.end;
    }
    return new Blob(this.parts.map(p => p.blob), { type });
  }
}
