// ── TimelineLayout ────────────────────────────────────────────────────────────
// Where things are in the timeline: rows from the top title track down to the last
// audio track, and times along the ruler. No drawing and no events here.

import type { Project, Track } from '../types.ts';
import { itemEnd, itemsOf, mainTrack, type Item } from '../TimelineEdits.ts';

/** Width of the track headers, which are DOM elements over the canvas. */
export const HEADER_WIDTH = 54;
/** Space between the headers and second 0. */
const START_GAP = 6;
export const RULER_HEIGHT = 25;
export const SCROLLBAR = 12;

export const MIN_ZOOM = 1;
export const MAX_ZOOM = 1000;

const LANE = 32;

export interface Row {
  track: Track;
  /** The main track is drawn darker and has no link button. */
  main: boolean;
  /** Without scrolling. */
  y: number;
  height: number;
  clipHeight: number;
  /** Titles that overlap are stacked, the topmost picture on top. */
  lanes: Map<string, number>;
}

/** Everything about the view that isn't part of the project. */
export interface TimelineState {
  zoom: number;            // pixels per second
  scrollX: number;         // seconds
  scrollY: number;         // pixels
  playheadTime: number;    // seconds
  selection: Set<string>;  // clips, titles and stickers
  /** The clip after the selected transition. */
  transition: string | null;
}

export function layoutRows(project: Project): Row[] {
  const main = mainTrack(project);
  const of = (kind: string) => project.tracks.filter(t => t.kind === kind && !t.embedded);
  const order = [...of('text').reverse(), ...of('video').reverse(), ...of('audio')];
  let y = 0;
  return order.map(track => {
    const lanes = new Map<string, number>();
    let height: number, clipHeight: number;
    if (track.kind === 'text') {
      const count = Math.max(1, assignLanes(itemsOf(track), lanes));
      clipHeight = 30;
      height = 13 + LANE * count;
    } else if (track.kind === 'video') {
      clipHeight = 45;
      height = track === main ? 63 : 61;
    } else {
      clipHeight = 34;
      height = 49;
    }
    const row = { track, main: track === main, y, height, clipHeight, lanes };
    y += height;
    return row;
  });
}

function assignLanes(items: Item[], lanes: Map<string, number>): number {
  const ends: Item[][] = [];
  for (const item of items) {
    let lane = 0;
    while (ends[lane]?.some(o => o.timelineStart < itemEnd(item) && itemEnd(o) > item.timelineStart)) lane++;
    (ends[lane] ??= []).push(item);
    lanes.set(item.id, lane);
  }
  return ends.length;
}

export function rowsHeight(rows: Row[]): number {
  const last = rows.at(-1);
  return last ? last.y + last.height : 0;
}

export function xOf(state: TimelineState, time: number): number {
  return HEADER_WIDTH + START_GAP + (time - state.scrollX) * state.zoom;
}

export function timeOf(state: TimelineState, x: number): number {
  return (x - HEADER_WIDTH - START_GAP) / state.zoom + state.scrollX;
}

/** Top of a row on the canvas. */
export function rowTop(state: TimelineState, row: Row): number {
  return RULER_HEIGHT + row.y - state.scrollY;
}

/** Top of a clip on the canvas. */
export function clipTop(state: TimelineState, row: Row, item: Item): number {
  const top = rowTop(state, row);
  if (row.track.kind !== 'text') return top + (row.track.kind === 'audio' ? 8 : 9);
  return top + row.height - 8 - row.clipHeight - (row.lanes.get(item.id) ?? 0) * LANE;
}

export function rowAt(state: TimelineState, rows: Row[], y: number): Row | undefined {
  return rows.find(r => y >= rowTop(state, r) && y < rowTop(state, r) + r.height);
}

/** Seconds that fit into the visible part. */
export function visibleSeconds(state: TimelineState, width: number): number {
  return Math.max(1, width - HEADER_WIDTH - START_GAP) / state.zoom;
}

export interface Scrollbar { from: number; length: number; perPixel: number }

/** The horizontal scrollbar's handle, or null if everything fits. */
export function scrollbarX(state: TimelineState, project: Project, width: number): Scrollbar | null {
  const view = visibleSeconds(state, width), room = width - HEADER_WIDTH;
  const total = Math.max(project.duration + view * 0.1, state.scrollX + view);
  if (total <= view * 1.001 || room <= 0) return null;
  const length = Math.max(30, room * view / total);
  return { from: HEADER_WIDTH + (room - length) * state.scrollX / (total - view), length, perPixel: (total - view) / (room - length) };
}

export function scrollbarY(state: TimelineState, rows: Row[], height: number): Scrollbar | null {
  const view = height - RULER_HEIGHT - SCROLLBAR, total = rowsHeight(rows);
  if (total <= view || view <= 0) return null;
  const length = Math.max(24, view * view / total);
  return { from: RULER_HEIGHT + (view - length) * state.scrollY / (total - view), length, perPixel: (total - view) / (view - length) };
}

const STEPS = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600];

/** Seconds between two labels of the ruler. */
export function rulerStep(zoom: number): number {
  return STEPS.find(s => s * zoom >= 78) ?? 7200;
}

export function timecode(t: number, fraction = false): string {
  const s = Math.floor(t + 1e-6);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(Math.floor(s / 3600))}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}${fraction ? `.${Math.round((t - s) * 10)}` : ''}`;
}
