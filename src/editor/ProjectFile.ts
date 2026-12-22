// ── ProjectFile ───────────────────────────────────────────────────────────────
// Saves a project as a small file and opens it again. The videos and sounds are not in it,
// only what identifies them, so they have to be chosen again.

import type { Clip, Effect, LutParams, Project } from './types.ts';
import { createProject, recomputeDuration } from './types.ts';
import { DEFAULT_FRAMING } from './types.ts';

const VERSION = 2;

/** A file that the project uses. */
export interface NeededMedia { name: string; size?: number; lastModified?: number; type?: string }

type SavedClip = Omit<Clip, 'sourceFile'> & { sourceFile: string; media?: number };

// ── Saving ────────────────────────────────────────────────────────────────────

function toBase64(data: Float32Array): string {
  const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

const savedEffect = (e: Effect) => e.kind === 'lut' ? { ...e, params: { ...e.params, lutData: toBase64((e.params as LutParams).lutData) } } : e;

export function writeProject(project: Project): Blob {
  const files: File[] = [];
  const indexOf = (file: File) => { if (!files.includes(file)) files.push(file); return files.indexOf(file); };
  const tracks = project.tracks.map(t => ({
    ...t, clips: t.clips.map(c => ({ ...c, sourceFile: c.sourceFile.name, media: indexOf(c.sourceFile), effects: c.effects.map(savedEffect) })),
  }));
  const media: NeededMedia[] = files.map(({ name, size, lastModified, type }) => ({ name, size, lastModified, type }));
  return new Blob([JSON.stringify({ app: 'morph.it video', version: VERSION, ...project, media, tracks }, null, 2)], { type: 'application/json' });
}

export const projectFileName = (project: Project) =>
  `${project.name.replace(/[^\w\s.-]/g, '').replace(/\s+/g, '_').slice(0, 80) || 'project'}.morphit.json`;

// ── Opening ───────────────────────────────────────────────────────────────────

const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const number = (v: unknown, otherwise: number) => isNumber(v) ? v : otherwise;
const list = <T>(v: unknown): T[] => Array.isArray(v) ? v.filter(x => x && typeof x === 'object') : [];

/** Files from before version 2 have a colour table as an object with numbers as keys. */
function readTable(data: unknown): Float32Array {
  if (typeof data === 'string') return new Float32Array(Uint8Array.from(atob(data), c => c.charCodeAt(0)).buffer);
  return data && typeof data === 'object' ? Float32Array.from(Object.values(data as Record<string, number>)) : new Float32Array(0);
}

function readEffect(e: Effect): Effect {
  if (e.kind !== 'lut') return { ...e };
  const params = e.params as LutParams, lutData = readTable(params.lutData);
  return { ...e, params: lutData.length === params.size ** 3 * 3 ? { ...params, lutData } : { ...params, lutData: new Float32Array(0), size: 0 } };
}

export interface OpenedProject {
  needed: NeededMedia[];
  /** The project with these files, in the order of `needed`. Clips without a file are left out. */
  build(files: (File | undefined)[]): Project;
}

/** Throws if it isn't a saved project. */
export function readProject(text: string): OpenedProject {
  const data = JSON.parse(text) as Project & { media?: NeededMedia[] };
  if (!data || typeof data !== 'object' || !Array.isArray(data.tracks) || !isNumber(data.width) || !isNumber(data.height) || !(data.width > 0) || !(data.height > 0)) throw new Error('not a project');
  const needed: NeededMedia[] = list<NeededMedia>(data.media).filter(m => typeof m.name === 'string');
  // Older files only have the names
  const indexOf = ({ media, sourceFile }: SavedClip) => {
    if (isNumber(media) && needed[media]) return media;
    const at = needed.findIndex(m => m.name === sourceFile);
    return at >= 0 ? at : needed.push({ name: String(sourceFile) }) - 1;
  };
  const clipsOf = new Map(data.tracks.map(t => [t, list<SavedClip>(t.clips as unknown).filter(c => isNumber(c.timelineStart) && isNumber(c.sourceStart) && isNumber(c.sourceEnd) && c.sourceEnd > c.sourceStart)
    .map(clip => ({ clip, media: indexOf(clip) }))]));

  return {
    needed,
    build(files) {
      const project: Project = {
        ...createProject(typeof data.name === 'string' ? data.name : undefined),
        frameRate: number(data.frameRate, 30), width: data.width, height: data.height, sampleRate: number(data.sampleRate, 48000),
        markers: list<{ id: string; t: number }>(data.markers).filter(m => isNumber(m.t)).map(m => ({ id: String(m.id), t: m.t })),
        tracks: list<Project['tracks'][number]>(data.tracks).filter(t => ['video', 'audio', 'text', 'adjustment'].includes(t.kind)).map(t => ({
          ...t, volume: number(t.volume, 1), pan: number(t.pan, 0),
          clips: (clipsOf.get(t) ?? []).flatMap(({ clip, media }) => {
            const file = files[media];
            if (!file) return [];
            const { media: _, ...rest } = clip as SavedClip;
            return [{
              ...rest, sourceFile: file, speed: number(clip.speed, 1) || 1, audioGain: number(clip.audioGain, 1),
              framing: clip.framing && { ...DEFAULT_FRAMING, ...clip.framing },
              effects: list<Effect>(clip.effects).map(readEffect), keyframeTracks: list(clip.keyframeTracks),
            } satisfies Clip];
          }),
          textClips: t.textClips && list<NonNullable<typeof t.textClips>[number]>(t.textClips).filter(c => typeof c.content === 'string' && isNumber(c.timelineStart) && isNumber(c.duration) && !!c.style)
            .map(c => ({ ...c, keyframeTracks: list(c.keyframeTracks) })),
        })),
      };
      project.duration = recomputeDuration(project);
      return project;
    },
  };
}

/** The file among these that was meant. `other` if only the name is the same. */
export function matchMedia(wanted: NeededMedia, files: readonly File[]): { file: File; other: boolean } | undefined {
  const named = files.filter(f => f.name === wanted.name);
  const same = named.find(f => wanted.size === undefined || f.size === wanted.size);
  const file = same ?? named[0];
  return file && { file, other: !same };
}
