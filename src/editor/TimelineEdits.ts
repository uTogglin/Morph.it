// ── TimelineEdits ─────────────────────────────────────────────────────────────
// Changes to the arrangement of clips and tracks. Plain functions on the project
// tree, which they change in place; the caller records the undo step and redraws.
//
// Tracks are stored from the bottom of the picture to the top. The first video track
// is the main one. Every video track has a paired audio track for the sound of its
// clips (`embedded`), which has no row of its own.

import type { Clip, Effect, KeyframeTrack, Marker, Project, Track } from './types.ts';
import { clipTimelineDuration, createTrack, recomputeDuration } from './types.ts';
import { createTextTrack, type TextClip } from './TextClip.ts';
import { TOUCH, clipBefore, clipEnd } from './Transitions.ts';

export type Item = Clip | TextClip;
export type RowKind = 'video' | 'text' | 'audio';

export const isText = (item: Item): item is TextClip => 'content' in item;
export const itemDuration = (item: Item): number => isText(item) ? item.duration : clipTimelineDuration(item);
export const itemEnd = (item: Item): number => item.timelineStart + itemDuration(item);
export const itemsOf = (track: Track): Item[] => track.kind === 'text' ? track.textClips ?? [] : track.clips;

const MIN_SECONDS = 0.1;

// ── Finding ───────────────────────────────────────────────────────────────────

export function findItem(project: Project, id: string | null | undefined): { item: Item; track: Track } | null {
  if (!id) return null;
  for (const track of project.tracks) {
    const item = itemsOf(track).find(i => i.id === id);
    if (item) return { item, track };
  }
  return null;
}

export function findClip(project: Project, id: string | null | undefined): { clip: Clip; track: Track } | null {
  const found = findItem(project, id);
  return found && !isText(found.item) ? { clip: found.item, track: found.track } : null;
}

export function mainTrack(project: Project): Track | undefined {
  return project.tracks.find(t => t.kind === 'video');
}

/** The track with the sound of a video track's clips. */
export function soundOf(project: Project, track: Track): Track | undefined {
  return project.tracks.find(t => t.id === track.linkedTrackId && t.kind === 'audio');
}

/** The sound of a video clip, or the picture of a sound. */
export function partnerOf(project: Project, item: Item): Clip | null {
  return isText(item) ? null : findClip(project, item.linkedClipId)?.clip ?? null;
}

/** Whether nothing but the clip's own sound is on the timeline. */
export function isEmpty(project: Project): boolean {
  return project.tracks.every(t => itemsOf(t).length === 0);
}

// ── Tracks ────────────────────────────────────────────────────────────────────

const TRACK_NAMES: Record<RowKind, string> = { video: 'Video', text: 'Titles', audio: 'Audio' };

/** Adds a track above those of its kind (audio: below). Returns the new one. */
export function addTrack(project: Project, kind: RowKind): Track {
  const count = project.tracks.filter(t => t.kind === kind && !t.embedded).length;
  const name = `${TRACK_NAMES[kind]} ${count + 1}`;
  if (kind === 'text') {
    const track = createTextTrack(name);
    project.tracks.push(track);
    return track;
  }
  const track = createTrack(kind, name);
  project.tracks.push(track);
  if (kind === 'video') {
    const sound = createTrack('audio', `${name} sound`);
    sound.embedded = true;
    sound.linkedTrackId = track.id;
    track.linkedTrackId = sound.id;
    project.tracks.push(sound);
  }
  return track;
}

/** The tracks every new project starts with. */
export function addDefaultTracks(project: Project): void {
  addTrack(project, 'video');
  addTrack(project, 'text');
  addTrack(project, 'audio');
}

/** Removes a track with everything on it. The main track can't be removed. */
export function removeTrack(project: Project, track: Track): boolean {
  if (track === mainTrack(project)) return false;
  project.tracks = project.tracks.filter(t => t !== track && !(t.embedded && t.linkedTrackId === track.id));
  settle(project);
  return true;
}

// ── Copies ────────────────────────────────────────────────────────────────────

const shifted = (tracks: KeyframeTrack[], by: number): KeyframeTrack[] => structuredClone(tracks).map(track => {
  for (const k of track.keyframes) k.t += by;
  return track;
});

/** An independent copy. Its keyframes are moved by `shift` seconds, so that they stay in place after a cut. */
export function copyItem<T extends Item>(item: T, shift = 0): T {
  if (isText(item)) {
    return { ...structuredClone(item), id: crypto.randomUUID(), keyframeTracks: shifted(item.keyframeTracks, shift) } as T;
  }
  const clip = item as Clip;
  const ids = new Map<string, string>();
  const effects = clip.effects.map((e): Effect => {
    ids.set(e.id, crypto.randomUUID());
    return { ...e, id: ids.get(e.id)!, params: structuredClone(e.params) };
  });
  const keyframeTracks = shifted(clip.keyframeTracks, shift);
  for (const track of keyframeTracks) {
    const dot = track.property.indexOf('.');
    const id = ids.get(track.property.slice(0, dot));
    if (id) track.property = id + track.property.slice(dot);
  }
  return {
    ...clip, id: crypto.randomUUID(), effects, keyframeTracks,
    framing: clip.framing && { ...clip.framing },
    transitionIn: clip.transitionIn && { ...clip.transitionIn },
  } as T;
}

/** Puts a copy of a clip after it, or after what follows it. Returns the copy's id. */
export function duplicateItem(project: Project, id: string): string | null {
  const found = findItem(project, id);
  if (!found) return null;
  const { item, track } = found;
  const copy = copyItem(item);
  const partner = partnerOf(project, item);
  if (isText(copy)) {
    copy.timelineStart = itemEnd(item);
    track.textClips!.push(copy);
  } else {
    copy.timelineStart = freeStart(track, itemEnd(item), itemDuration(item));
    copy.transitionIn = undefined;
    copy.linkedClipId = undefined;
    track.clips.push(copy);
    if (partner) {
      const sound = copyItem(partner);
      sound.timelineStart = copy.timelineStart;
      link(copy, sound);
      findClip(project, partner.id)!.track.clips.push(sound);
    }
  }
  settle(project);
  return copy.id;
}

export function link(a: Clip, b: Clip): void {
  a.linkedClipId = b.id;
  b.linkedClipId = a.id;
}

// ── Cutting and removing ──────────────────────────────────────────────────────

/** Cuts the given clips and what belongs to them at a moment. Returns the ids of the right halves. */
export function splitItems(project: Project, ids: Iterable<string>, t: number): string[] {
  const all = withPartners(project, ids);
  const right = new Map<string, Item>();
  for (const track of project.tracks) {
    for (const item of [...itemsOf(track)]) {
      if (!all.has(item.id) || t <= item.timelineStart + 1e-3 || t >= itemEnd(item) - 1e-3) continue;
      const elapsed = t - item.timelineStart;
      if (isText(item)) {
        const half = copyItem(item, -elapsed);
        half.timelineStart = t;
        half.duration = item.duration - elapsed;
        item.duration = elapsed;
        track.textClips!.splice(track.textClips!.indexOf(item) + 1, 0, half);
        right.set(item.id, half);
        continue;
      }
      const cut = elapsed * item.speed;
      const half = copyItem(item, -Math.abs(cut));
      half.timelineStart = t;
      half.transitionIn = undefined;
      half.fadeIn = undefined;
      item.fadeOut = undefined;
      if (item.speed >= 0) half.sourceStart = item.sourceEnd = item.sourceStart + cut;
      else half.sourceEnd = item.sourceStart = item.sourceEnd + cut;
      track.clips.splice(track.clips.indexOf(item) + 1, 0, half);
      right.set(item.id, half);
    }
  }
  for (const half of right.values()) {
    if (isText(half) || !half.linkedClipId) continue;
    half.linkedClipId = right.get(half.linkedClipId)?.id;
  }
  settle(project);
  return [...ids].flatMap(id => right.get(id)?.id ?? []);
}

export function removeItems(project: Project, ids: Iterable<string>): void {
  const all = withPartners(project, ids);
  for (const track of project.tracks) {
    track.clips = track.clips.filter(c => !all.has(c.id));
    if (track.textClips) track.textClips = track.textClips.filter(c => !all.has(c.id));
  }
  settle(project);
}

export function withPartners(project: Project, ids: Iterable<string>): Set<string> {
  const all = new Set(ids);
  for (const id of [...all]) {
    const partner = findClip(project, id)?.clip.linkedClipId;
    if (partner) all.add(partner);
  }
  return all;
}

/** Moves the sound of a video clip to an audio track of its own. Returns the sound's id. */
export function detachSound(project: Project, clip: Clip): string | null {
  const found = findClip(project, clip.linkedClipId);
  if (!found?.track.embedded) return null;
  const { clip: sound, track: from } = found;
  const free = (t: Track) => t.kind === 'audio' && !t.embedded && freeStart(t, sound.timelineStart, itemDuration(sound)) === sound.timelineStart;
  const track = project.tracks.find(free) ?? addTrack(project, 'audio');
  from.clips = from.clips.filter(c => c !== sound);
  track.clips.push(sound);
  sound.trackId = track.id;
  sound.linkedClipId = clip.linkedClipId = undefined;
  return sound.id;
}

// ── Moving ────────────────────────────────────────────────────────────────────

/** The start nearest to the wanted one where nothing else is in the way. */
export function freeStart(track: Track, wanted: number, duration: number, ignore: Set<string> = new Set()): number {
  wanted = Math.max(0, wanted);
  if (track.kind === 'text') return wanted; // Titles may overlap
  const others = track.clips.filter(c => !ignore.has(c.id)).sort((a, b) => a.timelineStart - b.timelineStart);
  let best = Infinity, from = 0;
  for (const next of [...others, null]) {
    const to = next ? next.timelineStart : Infinity;
    if (to - from >= duration - 1e-6) {
      const start = Math.max(from, Math.min(wanted, to - duration));
      if (Math.abs(start - wanted) < Math.abs(best - wanted)) best = start;
    }
    if (next) from = Math.max(from, clipEnd(next));
  }
  return best;
}

/** Puts an item on another track of the same kind, with its sound. */
export function changeTrack(project: Project, item: Item, to: Track): void {
  const from = findItem(project, item.id)?.track;
  if (!from || from === to || from.kind !== to.kind) return;
  if (isText(item)) {
    from.textClips = from.textClips!.filter(c => c !== item);
    (to.textClips ??= []).push(item);
  } else {
    from.clips = from.clips.filter(c => c !== item);
    to.clips.push(item);
    const sound = findClip(project, item.linkedClipId);
    const target = soundOf(project, to);
    if (sound?.track.embedded && target) {
      sound.track.clips = sound.track.clips.filter(c => c !== sound.clip);
      target.clips.push(sound.clip);
      sound.clip.trackId = target.id;
    }
  }
  item.trackId = to.id;
}

export function setStart(project: Project, item: Item, start: number): void {
  item.timelineStart = start;
  const partner = partnerOf(project, item);
  if (partner) partner.timelineStart = start;
}

/** What moves along with a clip of the main track: everything on linked tracks that starts during it. */
export function followersOf(project: Project, clip: Clip): Item[] {
  const main = mainTrack(project);
  if (!main?.clips.includes(clip)) return [];
  const end = clipEnd(clip);
  return project.tracks
    .filter(t => t !== main && !t.unlinked && !t.embedded)
    .flatMap(itemsOf)
    .filter(i => i.timelineStart >= clip.timelineStart - TOUCH && i.timelineStart < end - TOUCH);
}

/**
 * Puts a clip between others: closes the gap it leaves on its track, and makes room at
 * `at` (a moment on the target track before the clip is taken out).
 */
export function insertClip(project: Project, clip: Clip, to: Track, at: number): void {
  const from = findClip(project, clip.id)?.track;
  if (!from) return;
  const duration = clipTimelineDuration(clip);
  const start = clip.timelineStart;
  const shift = (track: Track, after: number, by: number) => {
    const moved = track.clips.filter(c => c !== clip && c.timelineStart >= after - TOUCH);
    const items = new Set<Item>(moved.flatMap(c => [c, ...followersOf(project, c)]));
    for (const item of items) setStart(project, item, Math.max(0, item.timelineStart + by));
  };
  const own = followersOf(project, clip);
  const offsets = own.map(i => i.timelineStart - start);
  if (from === to) {
    shift(from, start + duration, -duration);
    if (at > start) at -= duration;
  }
  changeTrack(project, clip, to);
  shift(to, at, duration);
  setStart(project, clip, at);
  own.forEach((item, i) => setStart(project, item, at + offsets[i]));
  settle(project);
}

/** Moves the start or end of a clip, within its file and up to its neighbors. */
export function trimItem(project: Project, item: Item, edge: 'start' | 'end', t: number): void {
  const track = findItem(project, item.id)?.track;
  if (!track) return;
  const start = item.timelineStart, end = itemEnd(item);
  if (isText(item)) {
    if (edge === 'end') { item.duration = Math.max(MIN_SECONDS, t - start); return; }
    const to = Math.max(0, Math.min(t, end - MIN_SECONDS));
    for (const kt of item.keyframeTracks) for (const k of kt.keyframes) k.t -= to - start;
    item.timelineStart = to;
    item.duration = end - to;
    return;
  }
  const others = track.clips.filter(c => c !== item);
  const speed = Math.abs(item.speed);
  if (edge === 'end') {
    const next = Math.min(...others.map(c => c.timelineStart).filter(s => s >= end - TOUCH));
    const media = start + ((item.mediaDuration ?? Infinity) - item.sourceStart) / speed;
    t = Math.max(start + MIN_SECONDS, Math.min(t, next, media));
    item.sourceEnd = item.sourceStart + (t - start) * speed;
  } else {
    const previous = Math.max(0, ...others.map(clipEnd).filter(e => e <= start + TOUCH));
    t = Math.min(end - MIN_SECONDS, Math.max(t, previous, start - item.sourceStart / speed));
    const by = (t - start) * speed;
    item.sourceStart += by;
    item.timelineStart = t;
    for (const kt of item.keyframeTracks) for (const k of kt.keyframes) k.t -= by;
  }
  const partner = partnerOf(project, item);
  if (partner) {
    partner.sourceStart = item.sourceStart;
    partner.sourceEnd = item.sourceEnd;
    partner.timelineStart = item.timelineStart;
  }
}

/** Changes the speed. Later clips that touch this one, and what follows them, move with its end. */
export function setSpeed(project: Project, clip: Clip, speed: number): void {
  const track = findClip(project, clip.id)?.track;
  if (!track) return;
  const before = clipEnd(clip);
  clip.speed = speed;
  const partner = partnerOf(project, clip);
  if (partner) partner.speed = speed;
  moveFollowing(project, track, clip, before);
}

/** After the end of a clip moved: later clips keep touching it, or at least don't overlap it. */
export function moveFollowing(project: Project, track: Track, clip: Clip, oldEnd: number): void {
  const later = track.clips.filter(c => c !== clip && c.timelineStart >= oldEnd - TOUCH)
    .sort((a, b) => a.timelineStart - b.timelineStart);
  if (later.length === 0) return;
  const touched = later[0].timelineStart - oldEnd <= TOUCH;
  const by = touched ? clipEnd(clip) - later[0].timelineStart : Math.max(0, clipEnd(clip) - later[0].timelineStart);
  if (by === 0) return;
  const items = new Set<Item>(later.flatMap(c => [c, ...followersOf(project, c)]));
  for (const item of items) setStart(project, item, Math.max(0, item.timelineStart + by));
}

/** Moves the clips of a track together, with what follows them. */
export function closeGaps(project: Project, track: Track): void {
  let end = 0;
  for (const clip of [...track.clips].sort((a, b) => a.timelineStart - b.timelineStart)) {
    const by = end - clip.timelineStart;
    if (by < 0) for (const item of [clip, ...followersOf(project, clip)]) setStart(project, item, Math.max(0, item.timelineStart + by));
    end = clipEnd(clip);
  }
  settle(project);
}

/** Tidies up after an edit: no overlaps, no transitions without a neighbor, right length. */
export function settle(project: Project): void {
  for (const track of project.tracks) {
    if (track.kind === 'text' || track.embedded) continue;
    let end = 0;
    for (const clip of [...track.clips].sort((a, b) => a.timelineStart - b.timelineStart)) {
      if (clip.timelineStart < end - 1e-6) setStart(project, clip, end);
      end = clipEnd(clip);
    }
    for (const clip of track.clips) if (clip.transitionIn && !clipBefore(track, clip)) clip.transitionIn = undefined;
  }
  project.duration = recomputeDuration(project);
  project.modifiedAt = Date.now();
}

// ── Transitions, markers, frame ───────────────────────────────────────────────

/** The clips that touch the one before them, so that a transition fits. */
export function cutsOf(track: Track): Clip[] {
  return track.clips.filter(c => clipBefore(track, c)).sort((a, b) => a.timelineStart - b.timelineStart);
}

export function markerAt(project: Project, t: number, tolerance: number): Marker | undefined {
  return project.markers?.find(m => Math.abs(m.t - t) <= tolerance);
}

/** Adds a marker, or removes the one that is there. Returns whether there is one now. */
export function toggleMarker(project: Project, t: number, tolerance: number): boolean {
  const existing = markerAt(project, t, tolerance);
  project.markers = existing
    ? project.markers!.filter(m => m !== existing)
    : [...project.markers ?? [], { id: crypto.randomUUID(), t }].sort((a, b) => a.t - b.t);
  return !existing;
}

/** Changes the shape of the picture. Titles, stickers and movements keep their relative place. */
export function setFrameSize(project: Project, width: number, height: number): void {
  const sx = width / project.width, sy = height / project.height;
  if (sx === 1 && sy === 1) return;
  const scaleTracks = (tracks: KeyframeTrack[], matches: (property: string, axis: 'x' | 'y') => boolean) => {
    for (const track of tracks) {
      const by = matches(track.property, 'x') ? sx : matches(track.property, 'y') ? sy : 1;
      if (by !== 1) for (const k of track.keyframes) { k.value *= by; k.handleIn[1] *= by; k.handleOut[1] *= by; }
    }
  };
  for (const track of project.tracks) {
    for (const clip of track.clips) {
      const moves = clip.effects.filter(e => e.kind === 'transform');
      for (const { params } of moves) {
        const p = params as unknown as { x: number; y: number };
        p.x *= sx;
        p.y *= sy;
      }
      scaleTracks(clip.keyframeTracks, (property, axis) => moves.some(e => property === `${e.id}.${axis}`));
    }
    for (const clip of track.textClips ?? []) {
      clip.x *= sx;
      clip.y *= sy;
      scaleTracks(clip.keyframeTracks, (property, axis) => property === axis);
    }
  }
  project.width = width;
  project.height = height;
}
