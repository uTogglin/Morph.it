// ── Editor Page bootstrap ──────────────────────────────────────────────────────
// Call initEditorPage() from main.ts when navigating to the editor page.
// Connects the project, the engine, the timeline and the panels; what they do is in
// src/editor.

import './editor/video-editor.css';
import { createProject, recomputeDuration, type Clip, type Project } from './editor/types.ts';
import type { TextClip } from './editor/TextClip.ts';
import { PlaybackEngine, type EngineState } from './editor/PlaybackEngine.ts';
import { ColorGradingPanel } from './editor/ColorGradingPanel.ts';
import { AudioTrackPanel } from './editor/AudioTrackPanel.ts';
import { TextInspectorPanel } from './editor/TextInspectorPanel.ts';
import { TextEditOverlay } from './editor/TextEditOverlay.ts';
import { WaveformCache } from './editor/WaveformCache.ts';
import { Filmstrip } from './editor/Filmstrip.ts';
import { History } from './editor/History.ts';
import { openExportDialog, type ExportSettings } from './editor/ExportDialog.ts';
import { clipsOf, keyframeTime, layersAt } from './editor/Compositor.ts';
import {
  addDefaultTracks, addTrack, closeGaps, duplicateItem, findClip, findItem, isEmpty, isText, itemEnd, mainTrack, partnerOf,
  removeItems, removeTrack, setSpeed, settle, splitItems, toggleMarker, markerAt, type Item, type RowKind,
} from './editor/TimelineEdits.ts';
import { appendMedia, probeMedia } from './editor/ImportMedia.ts';
import { Timeline } from './editor/timeline/Timeline.ts';
import { trackToggles } from './editor/timeline/TrackHeaders.ts';
import { MAX_ZOOM, MIN_ZOOM } from './editor/timeline/TimelineLayout.ts';
import type { Editor, MediaItem, ToolId } from './editor/ui/Editor.ts';
import { icon, type IconName } from './editor/ui/Icons.ts';
import { fill } from './editor/ui/Dom.ts';
import { closeMenu, openMenu, type MenuItem } from './editor/ui/Menu.ts';
import { initNotices, showToast } from './editor/ui/Notices.ts';
import { PreviewBar } from './editor/ui/PreviewBar.ts';
import { initPreviewText } from './editor/ui/PreviewText.ts';
import { SidePanel } from './editor/ui/SidePanel.ts';
import { Stage } from './editor/ui/Stage.ts';
import { TilePictures } from './editor/ui/Tiles.ts';
import { goHome } from './app/shell.ts';
import { addToAllCuts } from './editor/ui/tools/Library.ts';
import { turn } from './editor/ui/tools/Picture.ts';
import { detach } from './editor/ui/tools/Sound.ts';

export { showToast };

function el<T extends HTMLElement>(id: string): T {
  const n = document.getElementById(id);
  if (!n) throw new Error(`[editor-page] missing #${id}`);
  return n as T;
}

const two = (n: number) => String(n).padStart(2, '0');

let initialized = false;
let current: Editor | null = null;
/** The open editor, for tests. */
export const getEditor = (): Editor | null => current;

export function initEditorPage(): void {
  if (initialized) return;
  initialized = true;

  const page = el('editor-page');
  for (const b of page.querySelectorAll<HTMLElement>('[data-icon]')) {
    b.insertAdjacentHTML('afterbegin', icon(b.dataset.icon as IconName));
    (b as HTMLButtonElement).type = 'button';
    if (b.title && !b.hasAttribute('aria-label') && !b.textContent?.trim()) b.setAttribute('aria-label', b.title.replace(/ \(.*\)$/, ''));
  }

  // ── State ───────────────────────────────────────────────────────────────────
  let project: Project = createProject('Untitled Project');
  addDefaultTracks(project);
  const history = new History(project);
  let engine!: PlaybackEngine;
  let exporting = false;
  let exportAbort: AbortController | null = null;
  const media: MediaItem[] = [];

  // ── DOM ─────────────────────────────────────────────────────────────────────
  const previewCanvas  = el<HTMLCanvasElement>('editor-preview-canvas');
  const previewArea    = previewCanvas.closest('.editor-preview-canvas-area') as HTMLElement;
  const timelineCanvas = el<HTMLCanvasElement>('editor-timeline-canvas');
  const fileInput      = el<HTMLInputElement>('editor-file-input');
  const inspectorBody  = el('editor-inspector-body');
  const exportProgress = el('editor-export-progress');
  const exportBtn      = el<HTMLButtonElement>('editor-export-btn');
  const keybindsModal  = el('editor-keybinds-modal');
  const scale          = el<HTMLInputElement>('ve-scale');

  // ── Pictures and waveforms ──────────────────────────────────────────────────
  const waves = new WaveformCache();
  const strips = new Filmstrip(() => {
    timeline.draw();
    if (pictures.arrived()) panel.refresh();
  });
  const pictures = new TilePictures(strips, () => panel.refresh());

  // ── Engine ──────────────────────────────────────────────────────────────────

  function createEngine(): void {
    engine = new PlaybackEngine(project, previewCanvas, {
      onTimeUpdate(time) {
        bar.setTime(time);
        timeline.setPlayhead(time, engine.playing);
        const clip = editor.clip;
        if (clip) inspectors.grading.panel.updatePlayheadTime(keyframeTime(clip, time));
        panel.update();
        updateMarkerButton();
      },
      onEnded: () => stateChanged('paused'),
      onStateChange: stateChanged,
      onWarning: showToast,
    });
    inspectors.audio.panel = new AudioTrackPanel(inspectors.audio.element, engine.audioMixer, () => { editor.live(); });
  }

  function stateChanged(state: EngineState): void {
    if (state === 'seeking') return;
    strips.paused = state === 'playing';
    bar.setState(state, exporting);
    panel.update();
    if (engine?.view) engine.refresh();
  }

  // ── The original panels ─────────────────────────────────────────────────────

  const place = () => {
    const element = document.createElement('div');
    element.className = 've-inspector';
    element.hidden = true;
    inspectorBody.append(element);
    return element;
  };
  const gradingPlace = place(), audioPlace = place(), textPlace = place();
  const inspectors = {
    grading: { element: gradingPlace, panel: new ColorGradingPanel(gradingPlace, () => editor.live(), showToast, () => {}) },
    audio: { element: audioPlace, panel: null as unknown as AudioTrackPanel },
    text: { element: textPlace, panel: new TextInspectorPanel(textPlace, () => editor.live(), project.width) },
  };
  inspectors.grading.panel.onSpeed = (clip, speed) => { setSpeed(project, clip, speed); settle(project); };

  function showInspected(): void {
    const { clip, text, soundClip } = editor;
    inspectors.grading.panel.render(clip, 'video');
    if (clip) inspectors.grading.panel.updatePlayheadTime(keyframeTime(clip, engine.time));
    if (text) inspectors.text.panel.show(text); else inspectors.text.panel.hide();
    inspectors.audio.panel.render(findItem(project, soundClip?.id ?? (clip && partnerOf(project, clip)?.id))?.track ?? null);
  }

  // ── What the tools can do ───────────────────────────────────────────────────

  function selected(): Item[] {
    return [...timeline.state.selection].flatMap(id => findItem(project, id)?.item ?? []);
  }
  function single(kind: 'video' | 'audio'): Clip | null {
    if (timeline.state.selection.size !== 1) return null;
    const found = findClip(project, [...timeline.state.selection][0]);
    return found?.track.kind === kind ? found.clip : null;
  }

  const editor: Editor = {
    get project() { return project; },
    get engine() { return engine; },
    get timeline() { return timeline; },
    get stage() { return stage; },
    strips, pictures, media, inspectors,
    get clip() { return single('video'); },
    get soundClip() { return single('audio'); },
    get text() {
      const items = selected();
      return items.length === 1 && isText(items[0]) ? items[0] : null;
    },
    target() {
      const clip = this.clip;
      if (clip || timeline.state.selection.size > 0) return clip;
      const visible = clipsOf(layersAt(project, engine.time)).at(-1);
      if (visible) timeline.select([visible.id]);
      return visible ?? null;
    },
    commit() { history.commit(project); },
    edit(change) {
      history.commit(project);
      change();
      history.commit(project);
      changed(false);
    },
    live() { changed(true); },
    select(id) { timeline.select(id ? [id] : []); },
    seek(time) { void engine.seekTo(Math.max(0, Math.min(project.duration, time))); },
    notify: showToast,
    openTool(id, tab) { panel.open(id, tab); },
    refreshTool() { panel.refresh(); },
    sizeOf(clip) {
      const known = media.find(m => m.file === clip.sourceFile);
      if (known?.width && known.height) return { width: known.width, height: known.height };
      const picture = strips.get(clip.sourceFile, 0);
      return picture ? { width: picture.width, height: picture.height } : { width: project.width, height: project.height };
    },
    addFiles() { fileInput.click(); },
    addToTimeline(item) {
      let clip!: Clip;
      this.edit(() => { clip = appendMedia(project, item); });
      timeline.select([clip.id]);
      timeline.reveal(clip);
      this.seek(clip.timelineStart);
    },
  };

  current = editor;
  let buttonsTimer: ReturnType<typeof setTimeout> | undefined;

  /** Shows an edit everywhere. While a control is being moved, the panels stay as they are. */
  function changed(live: boolean): void {
    project.duration = recomputeDuration(project);
    project.modifiedAt = Date.now();
    engine.updateProject(project);
    timeline.update();
    refreshProject();
    if (engine.time > project.duration) void engine.seekTo(project.duration);
    else engine.refresh();
    clearTimeout(buttonsTimer);
    if (live) { buttonsTimer = setTimeout(updateButtons, 150); return; }
    timeline.setProject(project);
    showInspected();
    panel.refresh();
    updateButtons();
  }

  /** Shows another version of the project, after undo and redo. */
  function applyProject(p: Project): void {
    project = p;
    engine.updateProject(project);
    timeline.setProject(project);
    changed(false);
  }
  function undo(): void {
    if (exporting) return;
    timeline.cancel();
    const previous = history.undo(project);
    if (previous) applyProject(previous);
  }
  function redo(): void {
    if (exporting) return;
    timeline.cancel();
    const next = history.redo(project);
    if (next) applyProject(next);
  }

  // Whatever was changed until the next click or focus change is one step, so that
  // dragging a slider or typing doesn't add many. The panels rely on this.
  const snapshot = () => { if (!hidden()) history.commit(project); };
  document.addEventListener('pointerdown', snapshot, true);
  document.addEventListener('focusin',     snapshot, true);

  // ── Timeline ────────────────────────────────────────────────────────────────

  const timeline: Timeline = new Timeline(timelineCanvas, el('ve-track-headers'), project, strips, waves, {
    seek: time => { void engine.seekTo(time); },
    commit: () => history.commit(project),
    changed,
    selectionChanged() {
      const { text } = editor;
      if (text && panel.tool === 'titles' && !text.shape) panel.open('titles', 1);
      if (text?.shape && panel.tool === 'titles') panel.open('stickers', 1);
      showInspected();
      panel.refresh();
      updateButtons();
      const items = selected();
      el('ve-status').textContent = items.length === 1 ? `${nameOf(items[0])} selected` : items.length ? `${items.length} clips selected` : '';
    },
    openMenu: (x, y, item, time) => openMenu({ x, y }, item ? itemMenu(item) : timelineMenu(time)),
    openTrackMenu(anchor, track) {
      const main = track === mainTrack(project);
      openMenu(anchor, [
        ...trackToggles(project, track, main).map((t): MenuItem => ({ label: t.labels[t.on ? 0 : 1], run: () => editor.edit(t.run) })),
        '-',
        ...(track.kind === 'text' ? [] : [
          { label: 'Volume and equalizer', run: () => { const c = track.clips[0]; if (c) timeline.select([c.id]); panel.open('mixer'); } },
          { label: 'Close gaps', disabled: track.clips.length === 0, run: () => editor.edit(() => closeGaps(project, track)) },
        ]),
        { label: 'Delete track', disabled: main, run: () => editor.edit(() => { removeTrack(project, track); }) },
      ]);
    },
    openItem(item) {
      if (isText(item)) panel.open(item.shape ? 'stickers' : 'titles', 1);
      else openTool(editor.soundClip ? 'volume' : 'properties');
    },
    openTransition: () => openTool('transitions'),
    zoomChanged: showScale,
  });

  const nameOf = (item: Item) => isText(item) ? item.content : item.sourceFile.name;

  function itemMenu(item: Item): (MenuItem | '-')[] {
    const clip = isText(item) ? null : item;
    const track = findItem(project, item.id)?.track;
    return [
      { label: 'Split at the playhead', key: 'S', disabled: !canSplit(), run: split },
      { label: 'Duplicate', key: 'Ctrl+D', run: duplicate },
      { label: 'Delete', key: 'Del', run: remove },
      '-',
      ...(clip && track?.kind === 'video' ? [
        { label: 'Detach sound', disabled: !partnerOf(project, clip), run: () => detach(editor) },
      ] : []),
      ...(clip && track ? [{ label: 'Close gaps', run: () => editor.edit(() => closeGaps(project, track)) }] : []),
      { label: isText(item) ? (item.shape ? 'Edit sticker' : 'Edit title') : 'Clip properties', run: () => {
        if (isText(item)) panel.open(item.shape ? 'stickers' : 'titles', 1); else panel.open('properties');
      } },
    ];
  }

  function timelineMenu(time: number): (MenuItem | '-')[] {
    return [
      { label: 'Add files', run: () => fileInput.click() },
      { label: 'Add marker here', run: () => editor.edit(() => { if (!markerAt(project, time, 0.01)) toggleMarker(project, time, 0.01); }) },
      { label: 'Show whole project', disabled: project.duration === 0, run: () => timeline.fit() },
      '-',
      ...trackItems(),
    ];
  }

  const trackItems = (): MenuItem[] => ([['video', 'Add video track'], ['text', 'Add title track'], ['audio', 'Add audio track']] as [RowKind, string][])
    .map(([kind, label]) => ({ label, run: () => editor.edit(() => { addTrack(project, kind); }) }));

  // ── Panels and preview ──────────────────────────────────────────────────────

  const stage = new Stage(el('ve-stage'), previewCanvas);
  const panel: SidePanel = new SidePanel({
    rail: el('ve-rail'), list: el('ve-list'), panel: el('ve-panel'), title: el('ve-panel-title'), tabs: el('ve-panel-tabs'), body: inspectorBody,
  }, editor, () => { page.classList.add('ve-sheet'); updateButtons(); });
  el('ve-rail').append(el('ve-rail').querySelector('.ve-rail-end')!); // After the tools
  el('ve-sheet-close').addEventListener('click', closeSheet);

  /** On small screens, the tools cover the timeline until they are closed. */
  function closeSheet(): void {
    page.classList.remove('ve-sheet');
    if (matchMedia('(max-width: 860px)').matches) { stage.hideRect(); stage.cancelPicking(); if (engine.view) { engine.view = undefined; engine.refresh(); } }
  }
  function openTool(id: ToolId, tab?: number): void { panel.open(id, tab); }

  const bar: PreviewBar = new PreviewBar({
    engine: () => engine, project: () => project, edit: change => editor.edit(change), seek: time => { void engine.seekTo(time); }, notify: showToast,
  }, previewCanvas, previewArea);

  const textOverlay = new TextEditOverlay(previewCanvas);
  initPreviewText(previewCanvas, textOverlay, {
    project: () => project,
    time: () => engine.time,
    selected: () => editor.text as TextClip | null,
    select: id => timeline.select([id]),
    commit: () => history.commit(project),
    live() { changed(true); if (editor.text) inspectors.text.panel.update(editor.text); panel.update(); },
    edited: () => changed(false),
  });
  initNotices(el('ve-notices-btn'));

  // ── Toolbar ─────────────────────────────────────────────────────────────────

  const buttons = {
    undo: el<HTMLButtonElement>('ve-undo-btn'), redo: el<HTMLButtonElement>('ve-redo-btn'), remove: el<HTMLButtonElement>('ve-delete-btn'),
    split: el<HTMLButtonElement>('ve-split-btn'), rotate: el<HTMLButtonElement>('ve-rotate-btn'), crop: el<HTMLButtonElement>('ve-crop-btn'),
    color: el<HTMLButtonElement>('ve-color-btn'), properties: el<HTMLButtonElement>('ve-properties-btn'),
    wizard: el<HTMLButtonElement>('ve-wizard-btn'), marker: el<HTMLButtonElement>('ve-marker-btn'),
  };
  /** The tool to return to when a toolbar button is pressed again. */
  let before: ToolId = 'import';
  function toggleTool(id: ToolId): void {
    if (panel.tool === id && (!matchMedia('(max-width: 860px)').matches || page.classList.contains('ve-sheet'))) {
      panel.open(before);
      closeSheet();
      return;
    }
    before = panel.tool;
    panel.open(id);
  }
  buttons.undo.addEventListener('click', undo);
  buttons.redo.addEventListener('click', redo);
  buttons.remove.addEventListener('click', remove);
  buttons.split.addEventListener('click', split);
  buttons.rotate.addEventListener('click', () => { const { clip } = editor; if (clip) editor.edit(() => turn(clip, 90)); });
  buttons.crop.addEventListener('click', () => toggleTool('crop'));
  buttons.color.addEventListener('click', () => toggleTool('color'));
  buttons.properties.addEventListener('click', () => toggleTool('properties'));
  buttons.wizard.addEventListener('click', () => addToAllCuts(editor));
  buttons.marker.addEventListener('click', toggleMarkerHere);

  function updateButtons(): void {
    const video = !!editor.clip, any = timeline.state.selection.size > 0;
    const empty = isEmpty(project);
    buttons.undo.disabled = exporting || !history.canUndo(project);
    buttons.redo.disabled = exporting || !history.canRedo(project);
    buttons.remove.disabled = !any && !timeline.state.transition;
    buttons.split.disabled = empty;
    buttons.rotate.disabled = buttons.crop.disabled = buttons.color.disabled = !video;
    buttons.properties.disabled = !any;
    buttons.wizard.disabled = !project.tracks.some(t => t.kind === 'video' && t.clips.length > 1);
    buttons.marker.disabled = empty;
    exportBtn.disabled = exporting;
    for (const id of ['crop', 'color', 'properties'] as const) buttons[id].setAttribute('aria-pressed', String(panel.tool === id && !buttons[id].disabled));
    updateMarkerButton();
  }
  const tolerance = () => Math.max(0.02, 3 / timeline.state.zoom);
  function updateMarkerButton(): void {
    buttons.marker.setAttribute('aria-pressed', String(!!markerAt(project, engine.time, tolerance())));
  }

  function toggleMarkerHere(): void {
    if (isEmpty(project)) return;
    editor.edit(() => { toggleMarker(project, engine.time, tolerance()); });
  }

  /** The selected clips, or without a selection what lies under the playhead on the main track. */
  function toSplit(): string[] {
    const items = selected();
    const all: Item[] = items.length > 0 ? items : mainTrack(project)?.clips ?? [];
    return all.filter(i => engine.time > i.timelineStart + 1e-3 && engine.time < itemEnd(i) - 1e-3).map(i => i.id);
  }
  function canSplit(): boolean { return toSplit().length > 0; }

  function split(): void {
    const ids = toSplit();
    if (ids.length === 0) { showToast('Move the playhead over the clip to split it.'); return; }
    timeline.select([]);
    editor.edit(() => { splitItems(project, ids, engine.time); });
  }

  function remove(): void {
    const { selection, transition } = timeline.state;
    const cut = findClip(project, transition)?.clip;
    if (selection.size === 0 && !cut) return;
    const ids = [...selection];
    timeline.select([]);
    editor.edit(() => { if (cut) cut.transitionIn = undefined; else removeItems(project, ids); });
  }

  function duplicate(): void {
    const ids = [...timeline.state.selection];
    if (ids.length === 0) return;
    let copies: string[] = [];
    editor.edit(() => { copies = ids.flatMap(id => duplicateItem(project, id) ?? []); });
    timeline.select(copies);
  }

  // ── Bottom bar ──────────────────────────────────────────────────────────────

  const span = Math.log(MAX_ZOOM / MIN_ZOOM);
  function showScale(): void {
    scale.value = String(Math.log(timeline.state.zoom / MIN_ZOOM) / span);
    fill(scale);
  }
  scale.addEventListener('input', () => timeline.setZoom(MIN_ZOOM * Math.exp(Number(scale.value) * span)));
  el('editor-zoom-in-btn').addEventListener('click', () => timeline.setZoom(timeline.state.zoom * 1.5));
  el('editor-zoom-out-btn').addEventListener('click', () => timeline.setZoom(timeline.state.zoom / 1.5));

  function refreshProject(): void {
    const { duration } = project;
    const length = el('editor-duration'), s = Math.round(duration);
    length.textContent = `${s >= 3600 ? `${two(Math.floor(s / 3600))}:` : ''}${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
    length.dataset.seconds = String(duration);
    const empty = isEmpty(project);
    el('editor-drop-hint').classList.toggle('hidden', !empty);
    el('editor-empty-timeline').classList.toggle('hidden', !empty);
    bar.update();
  }

  // ── Files ───────────────────────────────────────────────────────────────────

  async function openFiles(files: FileList | null): Promise<void> {
    if (!files || files.length === 0) return;
    const all = Array.from(files);
    // Browsers don't know the type of every media file (e.g. .mts), so try the unknown ones too
    const candidates = all.filter(f => !/^(image|text|font)\//.test(f.type));
    const infos = new Map<File, MediaItem>();
    await Promise.all(candidates.map(async f => {
      const info = await probeMedia(f);
      if (info) infos.set(f, info);
    }));
    const unreadable = all.filter(f => !infos.has(f));
    if (unreadable.length > 0) showToast(`This browser can't open ${unreadable.map(f => `"${f.name}"`).join(', ')}.`);
    // A file that was opened before is used again, so that it's listed once and read once
    const same = (a: File, b: File) => a.name === b.name && a.size === b.size && a.lastModified === b.lastModified;
    const added: MediaItem[] = [];
    for (const f of all) {
      const info = infos.get(f);
      if (info) added.push([...media, ...added].find(m => same(m.file, f)) ?? info);
    }
    if (added.length === 0) return;
    const first = isEmpty(project);
    editor.edit(() => { for (const item of added) { if (!media.includes(item)) media.push(item); appendMedia(project, item); } });
    if (first && project.duration * timeline.state.zoom > timelineCanvas.clientWidth) timeline.fit();
    if (!engine.playing) void engine.seekTo(engine.time); // Shows the first frame right away
  }

  function newProject(): void {
    if (!isEmpty(project) && !confirm('Start a new project? The current one is not kept unless you saved it.')) return;
    engine.pause();
    panel.close();
    engine.dispose();
    waves.clear();
    strips.clear();
    media.length = 0;
    project = createProject('Untitled Project');
    addDefaultTracks(project);
    history.reset(project);
    createEngine();
    bar.applyVolume();
    timeline.state.scrollX = timeline.state.scrollY = 0;
    timeline.select([]);
    timeline.setProject(project);
    timeline.setZoom(100);
    bar.setTime(0);
    timeline.setPlayhead(0, false);
    bar.setState('idle');
    changed(false);
  }

  function saveProject(): void {
    const json = JSON.stringify({ ...project, tracks: project.tracks.map(t => ({
      ...t, clips: t.clips.map(c => ({ ...c, sourceFile: c.sourceFile.name })),
    })) }, null, 2);
    const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
    const a   = document.createElement('a');
    a.href = url;
    a.download = `${project.name.replace(/[^\w\s.-]/g, '').replace(/\s+/g, '_').slice(0, 80) || 'project'}.morphit.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  // ── Export ──────────────────────────────────────────────────────────────────

  function showExportProgress(show: boolean): void {
    exportProgress.classList.toggle('hidden', !show);
    exporting = show;
    bar.setState('paused', show);
    updateButtons();
  }

  function updateExportProgress(p: number): void {
    const pct = Math.round(p * 100) + '%';
    el('editor-export-bar').style.width = pct;
    el('editor-export-pct').textContent = pct;
  }

  let exportOpen = false;
  async function runExport(): Promise<void> {
    if (exportOpen) return;
    if (project.duration <= 0) { showToast('Nothing to export yet. Add some clips first.'); return; }
    exportOpen = true;
    engine.pause();
    try {
      let error: string | undefined;
      do {
        const settings = await openExportDialog(page, project, error);
        if (!settings) return;
        error = await exportWith(settings);
      } while (error);
    } finally {
      exportOpen = false;
    }
  }

  /** Returns a message if the export failed. */
  async function exportWith(settings: ExportSettings): Promise<string | undefined> {
    exportAbort = new AbortController();
    showExportProgress(true);
    updateExportProgress(0);
    strips.paused = true;
    try {
      const { Exporter } = await import('./editor/Exporter.ts');
      const result = await Exporter.export(project, {
        ...settings,
        signal: exportAbort.signal,
        onProgress: updateExportProgress,
        onWarning: showToast,
      });
      const url = URL.createObjectURL(result.blob);
      const a   = document.createElement('a');
      a.href = url; a.download = result.filename; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000); // Large downloads may start late
      showToast(`Exported ${result.filename}.`);
    } catch (err: unknown) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        console.error('[editor] export failed:', err);
        return `Export failed: ${err instanceof Error ? err.message : String(err)}`;
      }
    } finally {
      exportAbort = null;
      strips.paused = false;
      showExportProgress(false);
    }
  }

  // ── Menu, dialogs, leaving ──────────────────────────────────────────────────

  // Hidden buttons keep their old ids, the menu presses them
  const menuActions: [string, string, () => void, string?][] = [
    ['editor-new-btn', 'New project', newProject],
    ['editor-open-btn', 'Open files', () => fileInput.click()],
    ['editor-save-btn', 'Save project', saveProject],
    ['editor-keybinds-btn', 'Keyboard shortcuts', () => showKeybinds(true), '?'],
    ['editor-app-fs-btn', 'Full screen', () => {
      if (document.fullscreenElement) void document.exitFullscreen(); else void page.requestFullscreen();
    }],
  ];
  const menuButton = el('ve-menu-btn');
  menuButton.addEventListener('click', () => openMenu(menuButton, menuActions
    .filter(([id]) => id !== 'editor-app-fs-btn' || document.fullscreenEnabled)
    .map(([id, label, run, key]) => ({
      id, key, run, label: id === 'editor-app-fs-btn' && document.fullscreenElement ? 'Leave full screen' : label,
    }))));

  let focusBefore: HTMLElement | null = null;
  function showKeybinds(show: boolean): void {
    if (show) focusBefore = document.activeElement as HTMLElement | null;
    keybindsModal.classList.toggle('hidden', !show);
    if (show) el('editor-keybinds-close').focus(); else focusBefore?.focus({ preventScroll: true });
  }
  el('editor-keybinds-close').addEventListener('click', () => showKeybinds(false));
  keybindsModal.addEventListener('click', e => { if (e.target === keybindsModal) showKeybinds(false); });

  el('ve-back-btn').addEventListener('click', () => goHome());
  const hidden = () => page.classList.contains('hidden');
  new MutationObserver(() => {
    if (!hidden()) { timeline.update(); return; }
    engine.pause();
    closeMenu();
    bar.closePopOut();
    if (document.fullscreenElement) void document.exitFullscreen();
  }).observe(page, { attributes: true, attributeFilter: ['class'] });

  exportBtn.addEventListener('click', () => { void runExport(); });
  el('editor-export-cancel-btn').addEventListener('click', () => exportAbort?.abort());
  el('editor-drop-hint-open').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => { void openFiles(fileInput.files); fileInput.value = ''; });

  const addTrackButton = el('ve-add-track-btn');
  addTrackButton.addEventListener('click', () => openMenu(addTrackButton, trackItems()));

  page.addEventListener('dragover', e => {
    if (!e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    page.classList.add('ve-dropping');
  });
  page.addEventListener('dragleave', e => { if (!page.contains(e.relatedTarget as Node | null)) page.classList.remove('ve-dropping'); });
  page.addEventListener('drop', e => {
    page.classList.remove('ve-dropping');
    if (!e.dataTransfer?.files.length) return;
    e.preventDefault();
    e.stopPropagation(); // The converter takes files too
    void openFiles(e.dataTransfer.files);
  });

  // ── Keyboard ────────────────────────────────────────────────────────────────

  /** Whether the key belongs to the control that has the focus. */
  function usedByControl(e: KeyboardEvent): boolean {
    const target = document.activeElement as HTMLElement | null;
    if (!target || target === document.body) return false;
    if (target instanceof HTMLInputElement && target.type === 'range') return /^(Arrow|Home|End|Page)/.test(e.key);
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable) return true;
    return target instanceof HTMLButtonElement && (e.key === ' ' || e.key === 'Enter') && target.matches(':focus-visible');
  }

  document.addEventListener('keydown', (e: KeyboardEvent) => {
    if (hidden()) return;
    if (e.key === 'Escape') e.stopPropagation(); // On other pages it leads back to the start page
    if (e.defaultPrevented) return;
    if (!keybindsModal.classList.contains('hidden')) {
      if (e.key === 'Escape' || e.key === '?') { e.preventDefault(); showKeybinds(false); }
      return;
    }
    if (exporting) return;
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    if (mod && (key === 'z' || key === 'y')) {
      e.preventDefault();
      if (key === 'y' || e.shiftKey) redo(); else undo();
      return;
    }
    if (usedByControl(e) || textOverlay.isEditing || e.altKey) return;
    if (mod && key !== 'd') return;

    const jump = (frames: number) => bar.step(frames * (e.shiftKey ? 10 : 1));
    const actions: Record<string, () => void> = {
      ' ': () => { if (engine.playing) engine.pause(); else void engine.play(); },
      '?': () => showKeybinds(true),
      s: split,
      d: () => { if (mod) duplicate(); },
      m: toggleMarkerHere,
      delete: remove,
      backspace: remove,
      arrowleft: () => jump(-1),
      arrowright: () => jump(1),
      arrowup: () => { timeline.selectNext(-1); },
      arrowdown: () => { timeline.selectNext(1); },
      home: () => editor.seek(0),
      end: () => editor.seek(project.duration),
      escape: () => { if (!timeline.cancel() && !stage.picking) timeline.select([]); stage.cancelPicking(); },
    };
    const action = actions[key];
    if (!action || (key === 'd' && !mod)) return;
    e.preventDefault();
    action();
  });

  // ── Start ───────────────────────────────────────────────────────────────────
  createEngine();
  showInspected();
  panel.open('import');
  page.classList.remove('ve-sheet');
  bar.setState('idle');
  bar.setTime(0);
  refreshProject();
  showScale();
  updateButtons();
  timeline.draw();
  page.style.visibility = '';
}
