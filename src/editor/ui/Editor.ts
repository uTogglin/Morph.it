// ── Editor ────────────────────────────────────────────────────────────────────
// What the panels and bars know about the rest of the editor.

import type { Clip, Project } from '../types.ts';
import type { TextClip } from '../TextClip.ts';
import type { PlaybackEngine } from '../PlaybackEngine.ts';
import type { Timeline } from '../timeline/Timeline.ts';
import type { Filmstrip } from '../Filmstrip.ts';
import type { WaveformCache } from '../WaveformCache.ts';
import type { Item } from '../TimelineEdits.ts';
import type { Stage } from './Stage.ts';
import type { TilePictures } from './Tiles.ts';

export interface MediaItem { file: File; duration: number; hasVideo: boolean; width?: number; height?: number }

/** The buttons at the far left. */
export type RailId = 'media' | 'titles' | 'effects' | 'moves' | 'colour' | 'sound';

export interface Editor {
  readonly project: Project;
  readonly engine: PlaybackEngine;
  readonly timeline: Timeline;
  readonly strips: Filmstrip;
  readonly waves: WaveformCache;
  readonly pictures: TilePictures;
  readonly stage: Stage;
  /** Files that were opened. */
  readonly media: MediaItem[];

  /** What is selected, if it's one thing. */
  readonly item: Item | null;
  /** The selected clip of a video track. */
  readonly clip: Clip | null;
  /** The selected title or sticker. */
  readonly text: TextClip | null;
  /** The selected clip of a sound track. */
  readonly soundClip: Clip | null;
  /** The video clip that the panels change: the selected one or, if nothing is selected, the one in the preview. */
  readonly shown: Clip | null;
  /** `shown`, selected from now on. */
  target(): Clip | null;

  /** Makes a change that is one step to undo, and updates everything. */
  edit(change: () => void): void;
  /** Records the changes made since the last call as one step. */
  commit(): void;
  /** After a change by a control that is still being used, e.g. a slider. */
  live(): void;
  select(id: string | null): void;
  seek(time: number): void;
  notify(message: string): void;
  /** Opens a panel of the rail. */
  open(rail: RailId, tab?: number): void;
  /** Opens the options of what is selected. */
  options(tab?: number): void;
  /** Builds the open panel again. */
  refresh(): void;
  /** The size of a clip's picture in pixels. */
  sizeOf(clip: Clip): { width: number; height: number };
  addFiles(): void;
  addToTimeline(item: MediaItem): void;
}

/** Where a view puts its parts: rows that stay in place, and below them what scrolls. */
export interface Place { top: HTMLElement; body: HTMLElement }

/** One tab of a panel. */
export interface View {
  label: string;
  /** Builds the tab. Called again after edits and when the selection changes. */
  render(place: Place, editor: Editor): void;
  /** The playhead moved, or playing began or stopped. */
  update?(editor: Editor): void;
  /** Called when another tab or panel opens. */
  close?(editor: Editor): void;
}
