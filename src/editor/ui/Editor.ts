// ── Editor ────────────────────────────────────────────────────────────────────
// What the tools and bars know about the rest of the editor.

import type { Clip, Project } from '../types.ts';
import type { TextClip } from '../TextClip.ts';
import type { PlaybackEngine } from '../PlaybackEngine.ts';
import type { Timeline } from '../timeline/Timeline.ts';
import type { Filmstrip } from '../Filmstrip.ts';
import type { Stage } from './Stage.ts';
import type { ColorGradingPanel } from '../ColorGradingPanel.ts';
import type { TextInspectorPanel } from '../TextInspectorPanel.ts';
import type { AudioTrackPanel } from '../AudioTrackPanel.ts';
import type { TilePictures } from './Tiles.ts';

export interface MediaItem { file: File; duration: number; hasVideo: boolean; width?: number; height?: number }

export interface Editor {
  readonly project: Project;
  readonly engine: PlaybackEngine;
  readonly timeline: Timeline;
  readonly strips: Filmstrip;
  readonly pictures: TilePictures;
  readonly stage: Stage;
  /** Files that were opened, for the import panel. */
  readonly media: MediaItem[];
  /** The three panels that existed before the tools, and their places. */
  readonly inspectors: {
    grading: { panel: ColorGradingPanel; element: HTMLElement };
    text: { panel: TextInspectorPanel; element: HTMLElement };
    audio: { panel: AudioTrackPanel; element: HTMLElement };
  };

  /** The selected clip of a video track. */
  readonly clip: Clip | null;
  /** The selected title or sticker. */
  readonly text: TextClip | null;
  /** The selected clip of any kind that has sound. */
  readonly soundClip: Clip | null;
  /** The selected video clip. If nothing is selected, selects the one that is visible. */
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
  openTool(id: ToolId, tab?: number): void;
  /** Builds the open tool again. */
  refreshTool(): void;
  /** The size of a clip's picture in pixels. */
  sizeOf(clip: Clip): { width: number; height: number };
  addFiles(): void;
  addToTimeline(item: MediaItem): void;
}

export type ToolId =
  | 'import' | 'filters' | 'transitions' | 'titles' | 'stickers'
  | 'all' | 'color' | 'crop' | 'animation' | 'pan' | 'pip' | 'conceal' | 'chroma' | 'speed' | 'scenes' | 'properties'
  | 'volume' | 'mixer';

export interface Tool {
  title: string;
  tabs?: string[];
  /** Groups in the list at the left; the chosen one is given to `render`. */
  groups?: string[];
  /** Builds the panel. Called again after edits and when the selection changes. */
  render(body: HTMLElement, editor: Editor, tab: number, group: string): void;
  /** The playhead moved, or a picture for the tiles got ready. */
  update?(editor: Editor): void;
  /** Called when another tool or tab opens. */
  close?(editor: Editor): void;
}
