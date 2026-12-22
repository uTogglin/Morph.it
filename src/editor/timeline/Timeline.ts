// ── Timeline ──────────────────────────────────────────────────────────────────
// The timeline's canvas with its input: seeking, selecting, moving, trimming, markers,
// scrolling and zooming. Layout and drawing are in the files next to this one.

import type { Clip, Marker, Project, Track } from '../types.ts';
import {
  addTrack, changeTrack, findItem, followersOf, freeStart, insertClip, isText, itemDuration, itemEnd, itemsOf,
  mainTrack, partnerOf, setStart, settle, trimItem, type Item, type RowKind,
} from '../TimelineEdits.ts';
import { transitionInto } from '../Transitions.ts';
import type { Filmstrip } from '../Filmstrip.ts';
import type { WaveformCache } from '../WaveformCache.ts';
import {
  headerWidth, setSizes, MAX_ZOOM, MIN_ZOOM, RULER_HEIGHT, SCROLLBAR, clipTop, layoutRows, rowAt, rowTop, rowsHeight,
  scrollbarX, scrollbarY, timeOf, visibleSeconds, xOf, type Row, type TimelineState,
} from './TimelineLayout.ts';
import { BADGE, TimelinePainter, type DragView } from './TimelinePainter.ts';
import { TrackHeaders } from './TrackHeaders.ts';
import { look } from '../../ui/look.ts';
import { findSticker } from '../Stickers.ts';

export interface TimelineHost {
  seek(time: number): void;
  /** Called before and after every edit, so that it's one step to undo. */
  commit(): void;
  /** The project was edited. `live` while the pointer is still down. */
  changed(live: boolean): void;
  selectionChanged(): void;
  /** Asks for the menu of an item, or of the empty timeline. */
  openMenu(x: number, y: number, item: Item | null, time: number): void;
  openTrackMenu(anchor: HTMLElement, track: Track): void;
  openAddMenu(anchor: HTMLElement): void;
  /** Double click. */
  openItem(item: Item): void;
  openTransition(clip: Clip): void;
  zoomChanged(): void;
}

const SNAP_PX = 8;
const EDGE_PX = 7;
const MOVE_PX = 4;

type Hit =
  | { kind: 'marker'; marker: Marker }
  | { kind: 'ruler' }
  | { kind: 'scrollX' | 'scrollY' }
  | { kind: 'badge'; clip: Clip }
  | { kind: 'edge'; item: Item; edge: 'start' | 'end' }
  | { kind: 'item'; item: Item; row: Row }
  | { kind: 'empty' };

/** What happens while the pointer is down. */
interface Gesture {
  move(x: number, y: number): void;
  /** `cancelled` if the pointer was taken away. */
  end(cancelled: boolean): void;
}

export class Timeline {
  readonly state: TimelineState = {
    zoom: 100, scrollX: 0, scrollY: 0, playheadTime: 0, selection: new Set(), transition: null,
  };
  rows: Row[] = [];
  private painter: TimelinePainter;
  private headers: TrackHeaders;
  private drag: DragView | null = null;
  private gesture: Gesture | null = null;
  private pointer = { x: 0, y: 0 };
  /** The clip under the mouse, which shows its handles. */
  private hovered: string | null = null;
  private frame = 0;
  private scrollTimer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private canvas: HTMLCanvasElement, headers: HTMLElement, private project: Project,
    strips: Filmstrip, waves: WaveformCache, private host: TimelineHost,
  ) {
    this.painter = new TimelinePainter(canvas, strips, waves, () => this.draw());
    this.headers = new TrackHeaders(headers, {
      commit: () => host.commit(),
      changed: () => { this.update(); host.changed(false); },
      menu: (anchor, track) => host.openTrackMenu(anchor, track),
      add: anchor => host.openAddMenu(anchor),
    });
    setSizes(innerWidth);
    this.rows = layoutRows(project);
    new ResizeObserver(() => { setSizes(innerWidth); this.update(); }).observe(canvas);
    const restyle = () => { this.painter.restyle(); this.draw(); };
    look.onChange(restyle);
    void document.fonts.ready.then(restyle);
    canvas.addEventListener('pointerleave', () => { if (this.hovered) { this.hovered = null; this.draw(); } });
    canvas.addEventListener('pointerdown', e => this.down(e));
    canvas.addEventListener('pointermove', e => this.moved(e));
    canvas.addEventListener('pointerup', e => this.up(e, false));
    canvas.addEventListener('pointercancel', e => this.up(e, true));
    canvas.addEventListener('dblclick', e => {
      const hit = this.hit(...this.point(e));
      if (hit.kind === 'item') host.openItem(hit.item);
    });
    canvas.addEventListener('contextmenu', e => {
      e.preventDefault();
      this.gesture?.end(true);
      this.gesture = null;
      const [x, y] = this.point(e);
      const hit = this.hit(x, y);
      const item = hit.kind === 'item' || hit.kind === 'edge' ? hit.item : null;
      if (item && !this.state.selection.has(item.id)) this.select([item.id]);
      host.openMenu(e.clientX, e.clientY, item, Math.max(0, timeOf(this.state, x)));
    });
    const wheel = (e: WheelEvent) => this.wheel(e);
    canvas.addEventListener('wheel', wheel, { passive: false });
    headers.addEventListener('wheel', wheel, { passive: false });
  }

  // ── View ────────────────────────────────────────────────────────────────────

  setProject(project: Project): void {
    this.project = project;
    for (const id of this.state.selection) if (!findItem(project, id)) this.state.selection.delete(id);
    if (this.state.transition && !findItem(project, this.state.transition)) this.state.transition = null;
    this.drag = null;
    this.update();
  }

  /** After an edit. */
  update(): void {
    this.rows = layoutRows(this.project, this.canvas.clientHeight);
    this.clampScroll();
    this.draw();
  }

  /** Draws with the next frame, however often it's called. */
  draw(): void {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.headers.sync(this.project, this.rows, this.state.scrollY);
      this.painter.paint({ project: this.project, state: this.state, rows: this.rows, drag: this.drag, hovered: this.hovered });
    });
  }

  setPlayhead(time: number, follow: boolean): void {
    this.state.playheadTime = time;
    if (follow && !this.gesture) {
      const x = xOf(this.state, time), width = this.canvas.clientWidth;
      if (x < headerWidth || x > width * 0.9) this.state.scrollX = Math.max(0, time - visibleSeconds(this.state, width) * 0.1);
    }
    this.draw();
  }

  /** Changes the zoom and keeps the time at `x` (default: the playhead, if it's in view) in place. */
  setZoom(zoom: number, x?: number): void {
    const { state } = this;
    const width = this.canvas.clientWidth;
    const playhead = xOf(state, state.playheadTime);
    x ??= playhead >= headerWidth && playhead <= width ? playhead : (headerWidth + width) / 2;
    const time = timeOf(state, x);
    state.zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
    state.scrollX = Math.max(0, state.scrollX + time - timeOf(state, x));
    this.clampScroll();
    this.draw();
    this.host.zoomChanged();
  }

  /** Shows the whole project. */
  fit(): void {
    this.state.scrollX = 0;
    const room = this.canvas.clientWidth - headerWidth;
    if (this.project.duration > 0 && room > 0) this.setZoom(room * 0.92 / this.project.duration, headerWidth);
  }

  private clampScroll(): void {
    const { state } = this;
    const view = this.canvas.clientHeight - RULER_HEIGHT - SCROLLBAR;
    state.scrollY = Math.max(0, Math.min(state.scrollY, rowsHeight(this.rows) - view));
    state.scrollX = Math.max(0, Math.min(state.scrollX, Math.max(this.project.duration, state.playheadTime)));
  }

  /** Scrolls so that an item is visible. */
  reveal(item: Item): void {
    const { state } = this;
    const row = this.rows.find(r => itemsOf(r.track).includes(item));
    const seconds = visibleSeconds(state, this.canvas.clientWidth);
    if (item.timelineStart > state.scrollX + seconds * 0.95 || itemEnd(item) < state.scrollX) state.scrollX = Math.max(0, item.timelineStart - seconds * 0.1);
    if (row) {
      const top = rowTop(state, row), bottom = this.canvas.clientHeight - SCROLLBAR;
      if (top < RULER_HEIGHT) state.scrollY -= RULER_HEIGHT - top;
      else if (top + row.height > bottom) state.scrollY += top + row.height - bottom;
    }
    this.clampScroll();
    this.draw();
  }

  select(ids: Iterable<string>, transition: string | null = null): void {
    this.state.selection = new Set(ids);
    this.state.transition = transition;
    this.draw();
    this.host.selectionChanged();
  }

  /** Selects the next (or previous) item, in the order of their start. */
  selectNext(direction: 1 | -1): Item | null {
    const items = this.rows.flatMap(r => itemsOf(r.track)).sort((a, b) => a.timelineStart - b.timelineStart);
    if (items.length === 0) return null;
    const current = items.findIndex(i => this.state.selection.has(i.id));
    const item = items[current < 0 ? (direction > 0 ? 0 : items.length - 1) : Math.max(0, Math.min(items.length - 1, current + direction))];
    this.select([item.id]);
    this.reveal(item);
    return item;
  }

  // ── Finding what is under the pointer ───────────────────────────────────────

  private point(e: MouseEvent): [number, number] {
    const rect = this.canvas.getBoundingClientRect();
    return [e.clientX - rect.left, e.clientY - rect.top];
  }

  private hit(x: number, y: number, touch = false): Hit {
    const { state, project, rows } = this;
    const width = this.canvas.clientWidth, height = this.canvas.clientHeight;
    if (y >= height - SCROLLBAR && scrollbarX(state, project, width)) return { kind: 'scrollX' };
    if (x >= width - SCROLLBAR && y > RULER_HEIGHT && scrollbarY(state, rows, height)) return { kind: 'scrollY' };
    if (y < RULER_HEIGHT + 2) {
      const marker = project.markers?.find(m => Math.abs(xOf(state, m.t) - x) <= 6);
      return marker && y > 11 ? { kind: 'marker', marker } : { kind: 'ruler' };
    }
    const row = rowAt(state, rows, y);
    if (!row) return { kind: 'empty' };
    if (row.track.kind === 'video') {
      for (const clip of row.track.clips) {
        if (Math.abs(xOf(state, clip.timelineStart) - x) > BADGE / 2 || !transitionInto(row.track, clip)) continue;
        if (Math.abs(clipTop(state, row, clip) + row.clipHeight / 2 - y) <= BADGE / 2) return { kind: 'badge', clip };
      }
    }
    const grip = touch ? 14 : EDGE_PX;
    const inRow = (item: Item) => {
      const top = clipTop(state, row, item);
      return y >= top - 2 && y <= top + row.clipHeight + 2;
    };
    const items = itemsOf(row.track).filter(inRow);
    // The selected one first, so that its handles win over a neighbor's
    items.sort((a, b) => Number(state.selection.has(b.id)) - Number(state.selection.has(a.id)));
    for (const item of items) {
      const from = xOf(state, item.timelineStart), to = xOf(state, itemEnd(item));
      if (x < from - 1 || x > to + 1) continue;
      const room = Math.min(grip, (to - from) / 4);
      if (!touch || state.selection.has(item.id)) {
        if (x <= from + room) return { kind: 'edge', item, edge: 'start' };
        if (x >= to - room) return { kind: 'edge', item, edge: 'end' };
      }
      return { kind: 'item', item, row };
    }
    return { kind: 'empty' };
  }

  // ── Pointer ─────────────────────────────────────────────────────────────────

  private down(e: PointerEvent): void {
    if (e.button !== 0 || this.gesture) return;
    this.canvas.focus({ preventScroll: true });
    try { this.canvas.setPointerCapture(e.pointerId); } catch { /* not a real pointer */ }
    const [x, y] = this.point(e);
    this.pointer = { x, y };
    const touch = e.pointerType === 'touch';
    const hit = this.hit(x, y, touch);
    const add = e.shiftKey || e.ctrlKey || e.metaKey;
    this.gesture = this.start(hit, x, y, touch, add);
  }

  private moved(e: PointerEvent): void {
    const [x, y] = this.point(e);
    if (!this.gesture) {
      const hit = this.hit(x, y);
      this.canvas.style.cursor = hit.kind === 'edge' ? 'ew-resize' : hit.kind === 'marker' || hit.kind === 'badge' || hit.kind === 'item' ? 'pointer' : 'default';
      const item = hit.kind === 'edge' || hit.kind === 'item' ? hit.item : null;
      this.canvas.title = !item ? '' : !isText(item) ? item.sourceFile.name : item.shape ? findSticker(item.shape).label : item.content;
      const id = e.pointerType === 'mouse' ? item?.id ?? null : null;
      if (id !== this.hovered) { this.hovered = id; this.draw(); }
      return;
    }
    this.pointer = { x, y };
    this.gesture.move(x, y);
  }

  private up(_: PointerEvent, cancelled: boolean): void {
    const { gesture } = this;
    this.gesture = null;
    this.stopScrolling();
    gesture?.end(cancelled);
    this.draw();
  }

  /** Stops what the pointer is doing, without an edit. Returns whether there was something. */
  cancel(): boolean {
    if (!this.gesture) return false;
    this.gesture.end(true);
    this.gesture = null;
    this.stopScrolling();
    this.draw();
    return true;
  }

  private start(hit: Hit, x: number, y: number, touch: boolean, add: boolean): Gesture {
    const { state, host } = this;
    switch (hit.kind) {
      case 'ruler': return this.scrub(x);
      case 'marker': return this.moveMarker(hit.marker, x);
      case 'scrollX': case 'scrollY': return this.scroll(hit.kind, x, y);
      case 'badge':
        this.select([], hit.clip.id);
        host.openTransition(hit.clip);
        return { move() {}, end() {} };
      case 'empty':
        if (touch) return this.pan(x, y, () => { this.select([]); this.seekTo(x); });
        if (!add) this.select([]);
        return this.scrub(x);
      case 'edge':
        if (!state.selection.has(hit.item.id) || state.selection.size > 1) this.select([hit.item.id]);
        return this.trim(hit.item, hit.edge, x);
      case 'item': {
        const { item } = hit;
        const wasSelected = state.selection.has(item.id);
        if (touch && !wasSelected) return this.pan(x, y, () => { this.select([item.id]); this.seekTo(x); });
        if (add) {
          const ids = new Set(state.selection);
          if (wasSelected) ids.delete(item.id); else ids.add(item.id);
          this.select(ids);
          if (wasSelected) return { move() {}, end() {} };
        } else if (!wasSelected) this.select([item.id]);
        return this.moveItems(item, hit.row, x, y, () => {
          if (add) return;
          if (state.selection.size > 1) this.select([item.id]);
          this.seekTo(x);
        });
      }
    }
  }

  private seekTo(x: number): void {
    this.host.seek(Math.max(0, Math.min(this.project.duration, timeOf(this.state, x))));
  }

  private scrub(x: number): Gesture {
    this.seekTo(x);
    return {
      move: x => { this.seekTo(x); this.scrollAtEdge(() => this.seekTo(this.pointer.x)); },
      end() {},
    };
  }

  private pan(x: number, y: number, tap: () => void): Gesture {
    const { state } = this;
    const from = { x: state.scrollX, y: state.scrollY };
    let moving = false;
    return {
      move: (px, py) => {
        moving ||= Math.hypot(px - x, py - y) > 8;
        if (!moving) return;
        state.scrollX = Math.max(0, from.x - (px - x) / state.zoom);
        state.scrollY = from.y - (py - y);
        this.clampScroll();
        this.draw();
      },
      end: cancelled => { if (!moving && !cancelled) tap(); },
    };
  }

  private scroll(kind: 'scrollX' | 'scrollY', x: number, y: number): Gesture {
    const { state } = this;
    const width = this.canvas.clientWidth, height = this.canvas.clientHeight;
    const bar = kind === 'scrollX' ? scrollbarX(state, this.project, width)! : scrollbarY(state, this.rows, height)!;
    const at = kind === 'scrollX' ? x : y;
    // A click beside the handle puts its middle there
    const jump = at < bar.from || at > bar.from + bar.length ? (at - bar.from - bar.length / 2) * bar.perPixel : 0;
    const from = (kind === 'scrollX' ? state.scrollX : state.scrollY) + jump;
    const set = (px: number, py: number) => {
      const to = Math.max(0, from + ((kind === 'scrollX' ? px : py) - at) * bar.perPixel);
      if (kind === 'scrollX') state.scrollX = to; else state.scrollY = to;
      this.clampScroll();
      this.draw();
    };
    set(x, y);
    return { move: set, end() {} };
  }

  private moveMarker(marker: Marker, x: number): Gesture {
    const from = marker.t;
    let moving = false;
    return {
      move: px => {
        if (!moving && Math.abs(px - x) <= MOVE_PX) return;
        if (!moving) { moving = true; this.host.commit(); }
        marker.t = this.snap([Math.max(0, from + (px - x) / this.state.zoom)], new Set(), marker).time;
        this.draw();
      },
      end: cancelled => {
        if (!moving) { if (!cancelled) this.host.seek(Math.min(marker.t, this.project.duration)); return; }
        if (cancelled) marker.t = from;
        this.project.markers!.sort((a, b) => a.t - b.t);
        this.host.commit();
        this.host.changed(false);
      },
    };
  }

  private trim(item: Item, edge: 'start' | 'end', x: number): Gesture {
    const { project, host } = this;
    const partner = partnerOf(project, item);
    const targets: Item[] = partner ? [item, partner] : [item];
    const before = targets.map(i => ({ ...i, keyframeTracks: structuredClone(i.keyframeTracks) }));
    const restore = () => targets.forEach((target, i) => Object.assign(target, { ...before[i], keyframeTracks: structuredClone(before[i].keyframeTracks) }));
    const from = edge === 'start' ? item.timelineStart : itemEnd(item);
    let moving = false;
    const apply = (px: number) => {
      restore();
      trimItem(project, item, edge, this.snap([from + (px - x) / this.state.zoom], new Set([item.id])).time);
      this.update();
      host.changed(true);
    };
    return {
      move: px => {
        if (!moving && Math.abs(px - x) <= 2) return;
        if (!moving) { moving = true; host.commit(); }
        apply(px);
        this.scrollAtEdge(() => apply(this.pointer.x));
      },
      end: cancelled => {
        if (!moving) { if (!cancelled) this.seekTo(x); return; }
        if (cancelled) restore();
        settle(project);
        host.commit();
        this.update();
        host.changed(false);
      },
    };
  }

  // ── Moving clips ────────────────────────────────────────────────────────────

  private moveItems(item: Item, row: Row, x: number, y: number, click: () => void): Gesture {
    const { host, state } = this;
    let moving = false;
    let drop: (() => void) | null = null;
    const grabbed = timeOf(state, x) - item.timelineStart;
    const follow = () => {
      drop = state.selection.size > 1
        ? this.planGroup(item, timeOf(state, this.pointer.x) - grabbed)
        : this.planOne(item, row, timeOf(state, this.pointer.x) - grabbed);
      this.draw();
    };
    return {
      move: (px, py) => {
        if (!moving && Math.hypot(px - x, py - y) <= MOVE_PX) return;
        moving = true;
        this.canvas.style.cursor = 'grabbing';
        follow();
        this.scrollAtEdge(follow);
      },
      end: cancelled => {
        this.drag = null;
        if (!moving) { if (!cancelled) click(); return; }
        if (cancelled || !drop) return;
        host.commit();
        drop();
        settle(this.project);
        host.commit();
        this.update();
        host.changed(false);
      },
    };
  }

  /** Several clips keep their tracks and distances. */
  private planGroup(item: Item, wanted: number): () => void {
    const { project, state } = this;
    const all = [...state.selection].flatMap(id => findItem(project, id) ?? []);
    const ids = new Set(all.map(f => f.item.id));
    const first = Math.min(...all.map(f => f.item.timelineStart));
    let by = this.snap([wanted, wanted + itemDuration(item)], ids).time - item.timelineStart;
    by = Math.max(by, -first);
    const fits = (offset: number) => all.every(({ item: i, track }) =>
      Math.abs(freeStart(track, i.timelineStart + offset, itemDuration(i), ids) - i.timelineStart - offset) < 1e-6);
    if (!fits(by)) by = this.drag?.floating.length ? this.drag.floating[0].start - this.drag.floating[0].item.timelineStart : 0;
    this.drag = {
      floating: all.flatMap(({ item: i, track }) => {
        const row = this.rows.find(r => r.track === track);
        return row ? { item: i, row, start: i.timelineStart + by, top: clipTop(state, row, i) } : [];
      }),
    };
    return () => {
      const moved = new Set<Item>(all.map(f => f.item));
      for (const { item: i } of all) if (!isText(i)) for (const f of followersOf(project, i)) moved.add(f);
      for (const i of moved) setStart(project, i, Math.max(0, i.timelineStart + by));
    };
  }

  /** One clip can go to another track of its kind, between two clips, or to a new track. */
  private planOne(item: Item, from: Row, wanted: number): () => void {
    const { project, state, rows } = this;
    const kind = from.track.kind as RowKind;
    const duration = itemDuration(item);
    const ignore = new Set([item.id]);
    const { y } = this.pointer;
    const same = rows.filter(r => r.track.kind === kind);
    const first = same[0], last = same[same.length - 1];
    const top = rowTop(state, first), bottom = rowTop(state, last) + last.height;
    const start = Math.max(0, this.snap([wanted, wanted + duration], ignore).time);

    const outside = kind === 'audio' ? y > bottom + 4 : y < top - 4;
    if (outside && !(itemsOf(from.track).length === 1 && from !== this.rows.find(r => r.main) && from === (kind === 'audio' ? last : first))) {
      const newTrackY = kind === 'audio' ? bottom : top;
      this.drag = { floating: [{ item, row: from, start, top: y - from.clipHeight / 2 }], newTrackY };
      return () => {
        this.moveWithFollowers(item, start);
        changeTrack(project, item, addTrack(project, kind));
      };
    }

    const row = y < top ? first : y >= bottom ? last : rowAt(state, same, y) ?? from;
    const at = (time: number) => ({ item, row, start: time, top: rowTop(state, row) + (kind === 'text' ? row.height - row.clipHeight : row.clipY) });
    if (isText(item)) {
      const floating = at(start);
      if (row === from) floating.top = clipTop(state, row, item);
      this.drag = { floating: [floating] };
      return () => { item.timelineStart = start; changeTrack(project, item, row.track); };
    }

    // Over another clip: before or after it
    const time = timeOf(state, this.pointer.x);
    const over = row.track.clips.find(c => c !== item && time >= c.timelineStart && time < itemEnd(c));
    if (over && Math.abs(freeStart(row.track, start, duration, ignore) - start) > 1e-6) {
      const cut = time < over.timelineStart + itemDuration(over) / 2 ? over.timelineStart : itemEnd(over);
      this.drag = { floating: [{ ...at(start), top: y - row.clipHeight / 2 }], insertAt: { row, time: cut } };
      return () => insertClip(project, item, row.track, cut);
    }
    const free = freeStart(row.track, start, duration, ignore);
    this.drag = { floating: [at(free)] };
    return () => {
      this.moveWithFollowers(item, free);
      changeTrack(project, item, row.track);
    };
  }

  private moveWithFollowers(item: Item, start: number): void {
    const { project } = this;
    const followers = isText(item) || !mainTrack(project)?.clips.includes(item) ? [] : followersOf(project, item);
    const by = start - item.timelineStart;
    for (const f of followers) setStart(project, f, Math.max(0, f.timelineStart + by));
    setStart(project, item, start);
  }

  /**
   * Moves a time to a clip's edge, a marker or the playhead nearby. With several times (the start
   * and end of a clip), the one closest to something decides. Returns the first.
   */
  private snap(times: number[], ignore: Set<string>, without?: Marker): { time: number } {
    const { project, state } = this;
    const targets = [0, state.playheadTime, ...(project.markers ?? []).filter(m => m !== without).map(m => m.t)];
    for (const row of this.rows) for (const i of itemsOf(row.track)) if (!ignore.has(i.id)) targets.push(i.timelineStart, itemEnd(i));
    let best = SNAP_PX / state.zoom, by = 0;
    for (const time of times) {
      for (const target of targets) {
        if (Math.abs(target - time) < best) { best = Math.abs(target - time); by = target - time; }
      }
    }
    return { time: times[0] + by };
  }

  /** Scrolls while the pointer is held at the left or right end. */
  private scrollAtEdge(then: () => void): void {
    const width = this.canvas.clientWidth;
    const speed = () => this.pointer.x > width - 24 ? 1 : this.pointer.x < headerWidth + 12 ? -1 : 0;
    if (speed() === 0) { this.stopScrolling(); return; }
    this.scrollTimer ??= setInterval(() => {
      this.state.scrollX = Math.max(0, this.state.scrollX + speed() * 12 / this.state.zoom);
      this.clampScroll();
      then();
      this.draw();
    }, 16);
  }

  private stopScrolling(): void {
    clearInterval(this.scrollTimer);
    this.scrollTimer = undefined;
  }

  // ── Wheel ───────────────────────────────────────────────────────────────────

  private wheel(e: WheelEvent): void {
    e.preventDefault();
    const { state } = this;
    if (e.ctrlKey || e.metaKey) {
      this.setZoom(state.zoom * Math.exp(-e.deltaY * 0.0015), Math.max(headerWidth, this.point(e)[0]));
      return;
    }
    if (e.shiftKey) state.scrollY += e.deltaY || e.deltaX;
    else state.scrollX = Math.max(0, state.scrollX + (e.deltaX || e.deltaY) / state.zoom);
    this.clampScroll();
    this.draw();
  }
}
