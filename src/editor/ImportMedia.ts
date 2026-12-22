// ── ImportMedia ───────────────────────────────────────────────────────────────
// Reads what is known about a file, and puts files on the timeline.

import type { Clip, Project } from './types.ts';
import { createClip } from './types.ts';
import { setPreviewFile } from './ClipDecoder.ts';
import { addTrack, link, mainTrack, settle, soundOf } from './TimelineEdits.ts';
import { clipEnd } from './Transitions.ts';
import type { MediaItem } from './ui/Editor.ts';

/**
 * Probe a media file without keeping a decoder alive. Returns null if the
 * browser can't decode it.
 */
export async function probeMedia(file: File): Promise<MediaItem | null> {
  const info = await new Promise<MediaItem | null>((resolve) => {
    const url = URL.createObjectURL(file);
    const v   = document.createElement('video');
    v.preload = 'metadata';
    v.onloadedmetadata = () => {
      resolve({ file, duration: v.duration, hasVideo: v.videoWidth > 0, width: v.videoWidth, height: v.videoHeight });
      v.removeAttribute('src');
      v.load();
      URL.revokeObjectURL(url);
    };
    v.onerror = () => { URL.revokeObjectURL(url); resolve(null); };
    v.src = url;
  });
  if (info && isFinite(info.duration) && info.duration > 0) return info;

  // Another container (e.g. MPEG-TS), or a recording without a duration
  try {
    const { probeWithMediabunny } = await import('./MediaFile.ts');
    const probed = await probeWithMediabunny(file, info !== null);
    if (!probed) return null;
    if (probed.preview !== file) setPreviewFile(file, probed.preview);
    return { file, duration: probed.duration, hasVideo: probed.hasVideo, width: info?.width, height: info?.height };
  } catch (e) {
    console.warn('[editor] could not read', file.name, e);
    return null;
  }
}

/** Puts a video after the last one on the main track, a sound after the last one on the first audio track. */
export function appendMedia(project: Project, { file, duration, hasVideo }: MediaItem): Clip {
  const track = (hasVideo ? mainTrack(project) : project.tracks.find(t => t.kind === 'audio' && !t.embedded))
    ?? addTrack(project, hasVideo ? 'video' : 'audio');
  const start = Math.max(0, ...track.clips.map(clipEnd));
  const clip = createClip(file, track.id, 0, duration, start);
  clip.mediaDuration = duration;
  track.clips.push(clip);
  const sounds = hasVideo && soundOf(project, track);
  if (sounds) {
    const sound = createClip(file, sounds.id, 0, duration, start);
    sound.mediaDuration = duration;
    link(clip, sound);
    sounds.clips.push(sound);
  }
  settle(project);
  return clip;
}
