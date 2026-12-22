// ── TimelineLayout ────────────────────────────────────────────────────────────
// Where things are in the timeline: rows from the top title track down to the last
// audio track, and times along the ruler. No drawing and no events here.

import type { Project, Track } from '../types.ts';
import { itemEnd, itemsOf, mainTrack, type Item } from '../TimelineEdits.ts';

/** Width of the track headers, which are DOM elements over the canvas. Less on small screens. */
export let headerWidth = 146;
let phone = false;
export function setSizes(screen: number): void {
  phone = screen <= 700;
  headerWidth = phone ? 56 : screen <= 1000 ? 122 : 146;
}
/** Space between the headers and second 0. */
const START_GAP = 1;
export const RULER_HEIGHT = 26;
export const SCROLLBAR = 12;

export const MIN_ZOOM = 1;
export const MAX_ZOOM = 1000;

/** Space above every row. */
const GAP = 12;
/** Titles that overlap lie above each other. */
const LANE = 44;
/** Space around the clips of the main track, where the holes of the film are. */
export const FILM_EDGE = 24;
/** Below the rows is the button for a new track. */
const FOOT = 34;

export interface Row {
  track: Track;
  /** The main track is drawn as film. */
  main: boolean;
  /** Without scrolling. */
  y: number;
  /** With the space above. */
  height: number;
  /** Top of the clips, from the top of the row. */
  clipY: number;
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

/** @param view Height of the timeline: rows grow into the space that would be empty. */
export function layoutRows(project: Project, view = 0): Row[] {
  const main = mainTrack(project);
  const of = (kind: string) => project.tracks.filter(t => t.kind === kind && !t.embedded);
  const order = [...of('text').reverse(), ...of('video').reverse(), ...of('audio')];
  const rows = order.map((track): Row => {
    const lanes = new Map<string, number>();
    const row = (space: number, clipHeight: number, height = clipHeight + 2 * space) => ({ track, main: track === main, y: 0, height: GAP + height, clipY: GAP + space, clipHeight, lanes });
    if (track.kind === 'text') return row(0, 40, LANE * Math.max(1, assignLanes(itemsOf(track), lanes)) - 4);
    if (track.kind === 'audio') return row(0, phone ? 54 : 66);
    return track === main ? row(FILM_EDGE, phone ? 52 : order.filter(t => t.kind === 'video').length > 1 ? 56 : 90) : row(4, 46);
  });
  const free = Math.max(0, Math.min(170, view - RULER_HEIGHT - SCROLLBAR - FOOT - rows.reduce((sum, r) => sum + r.height, 0)));
  const grow = (row: Row | undefined, by: number) => { if (row) { row.height += by; row.clipHeight += by; } };
  grow(rows.find(r => r.main), Math.round(free * 0.65));
  grow(rows.find(r => r.track.kind === 'audio'), Math.round(free * 0.35));
  let y = 0;
  for (const row of rows) { row.y = y; y += row.height; }
  return rows;
}

const NAMES: Record<string, string> = { text: 'Titles', video: 'Video', audio: 'Sound' };

/** What a track is called in the timeline. The first of a kind has no number. */
export function trackLabel(project: Project, track: Track): string {
  const at = project.tracks.filter(t => t.kind === track.kind && !t.embedded).indexOf(track);
  return `${NAMES[track.kind] ?? track.name}${at > 0 ? ` ${at + 1}` : ''}`;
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

/** With the space below them. */
export function rowsHeight(rows: Row[]): number {
  const last = rows.at(-1);
  return (last ? last.y + last.height : 0) + FOOT;
}

export function xOf(state: TimelineState, time: number): number {
  return headerWidth + START_GAP + (time - state.scrollX) * state.zoom;
}

export function timeOf(state: TimelineState, x: number): number {
  return (x - headerWidth - START_GAP) / state.zoom + state.scrollX;
}

/** Top of a row on the canvas. */
export function rowTop(state: TimelineState, row: Row): number {
  return RULER_HEIGHT + row.y - state.scrollY;
}

/** Top of a clip on the canvas. */
export function clipTop(state: TimelineState, row: Row, item: Item): number {
  if (row.track.kind !== 'text') return rowTop(state, row) + row.clipY;
  return rowTop(state, row) + row.height - row.clipHeight - (row.lanes.get(item.id) ?? 0) * LANE;
}

export function rowAt(state: TimelineState, rows: Row[], y: number): Row | undefined {
  return rows.find(r => y >= rowTop(state, r) && y < rowTop(state, r) + r.height);
}

/** Seconds that fit into the visible part. */
export function visibleSeconds(state: TimelineState, width: number): number {
  return Math.max(1, width - headerWidth - START_GAP) / state.zoom;
}

export interface Scrollbar { from: number; length: number; perPixel: number }

/** The horizontal scrollbar's handle, or null if everything fits. */
export function scrollbarX(state: TimelineState, project: Project, width: number): Scrollbar | null {
  const view = visibleSeconds(state, width), room = width - headerWidth;
  const total = Math.max(project.duration + view * 0.1, state.scrollX + view);
  if (total <= view * 1.001 || room <= 0) return null;
  const length = Math.max(30, room * view / total);
  return { from: headerWidth + (room - length) * state.scrollX / (total - view), length, perPixel: (total - view) / (room - length) };
}

export function scrollbarY(state: TimelineState, rows: Row[], height: number): Scrollbar | null {
  const view = height - RULER_HEIGHT - SCROLLBAR, total = rowsHeight(rows);
  if (total <= view || view <= 0) return null;
  const length = Math.max(24, view * view / total);
  return { from: RULER_HEIGHT + (view - length) * state.scrollY / (total - view), length, perPixel: (total - view) / (view - length) };
}

const STEPS = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600];

/** Seconds between two labels of the ruler, and the number of parts between them. */
export function rulerStep(zoom: number): { step: number; parts: number } {
  const step = STEPS.find(s => s * zoom >= 78) ?? 7200;
  return { step, parts: ({ 0.2: 4, 2: 4, 15: 3, 30: 6, 60: 6, 120: 4, 1800: 6, 3600: 6, 7200: 4 } as Record<number, number>)[step] ?? 5 };
}

export function timecode(t: number, fraction = false): string {
  const s = Math.floor(t + 1e-6);
  const two = (n: number) => String(n).padStart(2, '0');
  const minutes = s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}` : String(Math.floor(s / 60));
  return `${minutes}:${two(s % 60)}${fraction ? `.${Math.round((t - s) * 10)}` : ''}`;
}
