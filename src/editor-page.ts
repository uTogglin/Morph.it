// ── Editor page ────────────────────────────────────────────────────────────────
// Connects the project, the engine, the timeline, the preview and the panels. What they do is
// in src/editor, their looks in src/pages/video.

import type { Page } from './app/shell.ts';
import { triggerDownload } from './app/files.ts';
import { initStart } from './ui/kit.ts';
import { icon } from './pages/video/icons.ts';
import { createProject, recomputeDuration, type Clip, type Project } from './editor/types.ts';
import { PlaybackEngine, type EngineState } from './editor/PlaybackEngine.ts';
import { TextEditOverlay } from './editor/TextEditOverlay.ts';
import { WaveformCache } from './editor/WaveformCache.ts';
import { Filmstrip } from './editor/Filmstrip.ts';
import { History } from './editor/History.ts';
import { exportVideo } from './editor/ExportDialog.ts';
import { matchMedia as fileFor, projectFileName, readProject, writeProject, type OpenedProject } from './editor/ProjectFile.ts';
import { clipsOf, layersAt } from './editor/Compositor.ts';
import {
  addDefaultTracks, addTrack, closeGaps, duplicateItem, findClip, findItem, isEmpty, isText, itemEnd, mainTrack, partnerOf,
  removeItems, removeTrack, splitItems, toggleMarker, markerAt, type Item, type RowKind,
} from './editor/TimelineEdits.ts';
import { appendMedia, probeMedia } from './editor/ImportMedia.ts';
import { Timeline } from './editor/timeline/Timeline.ts';
import { trackToggles } from './editor/timeline/TrackHeaders.ts';
import { MAX_ZOOM, MIN_ZOOM } from './editor/timeline/TimelineLayout.ts';
import type { Editor, MediaItem } from './editor/ui/Editor.ts';
import { closeMenu, confirmPopup, isPhone, menuOpen, openMenu, popup, type MenuEntry, type MenuItem } from './editor/ui/Menu.ts';
import { showNotices, showToast } from './editor/ui/Notices.ts';
import { CROP_TAB, Panel } from './editor/ui/Panel.ts';
import { PreviewBar } from './editor/ui/PreviewBar.ts';
import { initPreviewText } from './editor/ui/PreviewText.ts';
import { Stage } from './editor/ui/Stage.ts';
import { TilePictures, redrawTiles } from './editor/ui/Tiles.ts';
import { detach } from './editor/ui/tools/Sound.ts';
import { loadFont } from './editor/ui/tools/Words.ts';

export { showToast };

function el<T extends HTMLElement>(id: string): T {
  const n = document.getElementById(id);
  if (!n) throw new Error(`[editor-page] missing #${id}`);
  return n as T;
}

/** What the list of shortcuts says. `[Key]` is drawn as a key. */
const KEYS: [string, string][] = [
  ['Play or pause', '[Space]'], ['Split at the playhead', '[S]'], ['Delete the chosen clips', '[Delete] or [Backspace]'],
  ['One frame back or on', '[←] [→]'], ['Ten frames back or on', '[Shift] [←] [→]'], ['Start or end', '[Home] [End]'],
  ['Clip before or after', '[↑] [↓]'], ['Undo', '[Ctrl] [Z]'], ['Redo', '[Ctrl] [Y]'], ['Duplicate the clip', '[Ctrl] [D]'],
  ['Add or remove a marker', '[M]'], ['Show this list', '[?]'],
];
const MOUSE: [string, string][] = [
  ['Go to a moment', 'Click the timeline'], ['Choose several clips', '[Shift] and click'], ['Clip options', 'Double-click'],
  ['Clip menu', 'Right-click'], ['Shorten a clip', 'Drag its edge'], ['Move a clip', 'Drag it, also to another track'],
  ['New track', 'Drag past the last track'], ['Zoom', '[Ctrl] and wheel'], ['Move left and right', 'Wheel'], ['Move up and down', '[Shift] and wheel'],
];

let current: Editor | null = null;
/** The open editor, for tests. */
export const getEditor = (): Editor | null => current;

export function initEditorPage(): Page {
  const page = el('editor-page');

  // ── State ───────────────────────────────────────────────────────────────────
  let project: Project = createProject('Untitled Project');
  addDefaultTracks(project);
  const history = new History(project);
  let engine!: PlaybackEngine;
  let exporting = false;
  const media: MediaItem[] = [];

  // ── DOM ─────────────────────────────────────────────────────────────────────
  const previewCanvas  = el<HTMLCanvasElement>('editor-preview-canvas');
  const previewArea    = previewCanvas.closest('.editor-preview-canvas-area') as HTMLElement;
  const timelineCanvas = el<HTMLCanvasElement>('editor-timeline-canvas');
  const fileInput      = el<HTMLInputElement>('editor-file-input');
  const projectInput   = el<HTMLInputElement>('ve-project-input');
  const exportBtn      = el<HTMLButtonElement>('editor-export-btn');
  const scale          = el<HTMLInputElement>('ve-scale');

  // ── Pictures and waveforms ──────────────────────────────────────────────────
  const waves = new WaveformCache();
  const strips = new Filmstrip(() => {
    timeline.draw();
    if (pictures.arrived()) redrawTiles();
  });
  const pictures = new TilePictures(strips);

  // ── Engine ──────────────────────────────────────────────────────────────────

  function createEngine(): void {
    engine = new PlaybackEngine(project, previewCanvas, {
      onTimeUpdate(time) {
        bar.setTime(time);
        timeline.setPlayhead(time, engine.playing);
        panel.update();
        text.update();
        updateMarkerButton();
        rest();
      },
      onEnded: () => stateChanged('paused'),
      onStateChange: stateChanged,
      onWarning: showToast,
    });
  }

  function stateChanged(state: EngineState): void {
    if (state === 'seeking') return;
    strips.paused = state === 'playing';
    bar.setState(state, exporting);
    panel.update();
    text.update();
    rest();
    if (engine?.view) engine.refresh();
  }

  /** Once the playhead rests, the previews show what is there. */
  let resting: ReturnType<typeof setTimeout> | undefined;
  function rest(): void {
    clearTimeout(resting);
    if (engine && !engine.playing) resting = setTimeout(() => { if (pictures.setMoment(engine.time)) redrawTiles(); }, 350);
  }

  // ── What the panels can do ──────────────────────────────────────────────────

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
    strips, waves, pictures, media,
    get item() {
      const items = selected();
      return items.length === 1 ? items[0] : null;
    },
    get clip() { return single('video'); },
    get soundClip() { return single('audio'); },
    get text() {
      const { item } = this;
      return item && isText(item) ? item : null;
    },
    get shown() {
      const { clip } = this;
      if (clip || timeline.state.selection.size > 0) return clip;
      return clipsOf(layersAt(project, Math.max(0, Math.min(engine.time, project.duration - 0.001)))).at(-1) ?? null;
    },
    target() {
      const { shown } = this;
      if (shown && shown !== this.clip) timeline.select([shown.id]);
      return shown;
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
    notify: message => showToast(message),
    open(rail, tab) { panel.open(rail, tab); },
    options(tab) { panel.options(tab); },
    refresh() { panel.refresh(); },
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
    showProject();
    if (engine.time > project.duration) void engine.seekTo(project.duration);
    else engine.refresh();
    text.update();
    clearTimeout(buttonsTimer);
    if (live) { buttonsTimer = setTimeout(updateButtons, 150); return; }
    timeline.setProject(project);
    panel.refresh();
    updateButtons();
  }

  /** The parts that depend on whether there is anything yet. */
  function showProject(): void {
    const empty = isEmpty(project);
    page.classList.toggle('empty', empty && media.length === 0);
    stage.element.classList.toggle('no', empty);
    bar.update();
  }

  /** Shows another version of the project, after undo and redo. */
  function applyProject(p: Project): void {
    project = p;
    engine.updateProject(project);
    timeline.setProject(project);
    changed(false);
  }
  function step(to: 'undo' | 'redo'): void {
    if (exporting) return;
    timeline.cancel();
    const other = history[to](project);
    if (other) applyProject(other);
  }
  const undo = () => step('undo'), redo = () => step('redo');

  // Whatever was changed until the next click or focus change is one step, so that
  // dragging a slider or typing doesn't add many. The panels rely on this.
  const hidden = () => page.classList.contains('hidden');
  const snapshot = () => { if (!hidden()) history.commit(project); };
  document.addEventListener('pointerdown', snapshot, true);
  document.addEventListener('focusin',     snapshot, true);

  // ── Timeline ────────────────────────────────────────────────────────────────

  const timeline: Timeline = new Timeline(timelineCanvas, el('ve-track-headers'), project, strips, waves, {
    seek: time => { void engine.seekTo(time); },
    commit: () => history.commit(project),
    changed,
    selectionChanged() {
      panel.selectionChanged();
      text.update();
      updateButtons();
      const items = selected();
      el('ve-status').textContent = items.length === 1 ? `${nameOf(items[0])} selected` : items.length ? `${items.length} clips selected` : '';
    },
    openMenu: (x, y, item, time) => openMenu({ x, y }, item ? itemMenu(item) : timelineMenu(time)),
    openTrackMenu(anchor, track) {
      const main = track === mainTrack(project), sound = track.kind !== 'text';
      openMenu(anchor, [
        ...trackToggles(project, track).map((t): MenuItem => ({ label: t.labels[t.on ? 0 : 1], run: () => editor.edit(t.run) })),
        ...(main ? [] : [{
          label: track.unlinked ? 'Move along with the main track' : 'Let it stay when the main track moves',
          run: () => editor.edit(() => { track.unlinked = !track.unlinked; }),
        }]),
        '-',
        ...(sound ? [
          { label: 'Volume and equaliser', run: () => { const c = track.clips[0]; if (c) timeline.select([c.id]); panel.open('sound'); } },
          { label: 'Close gaps', disabled: track.clips.length === 0, run: () => editor.edit(() => closeGaps(project, track)) },
        ] : []),
        { label: 'Delete track', disabled: main, run: () => editor.edit(() => { removeTrack(project, track); }) },
      ]);
    },
    openAddMenu: anchor => openMenu(anchor, trackItems()),
    openItem: () => panel.options(0),
    openTransition: () => panel.open('moves', 0),
    zoomChanged: showScale,
  });

  const nameOf = (item: Item) => isText(item) ? item.content : item.sourceFile.name;

  function itemMenu(item: Item): MenuEntry[] {
    const clip = isText(item) ? null : item;
    const track = findItem(project, item.id)?.track, video = track?.kind === 'video';
    return [
      { label: 'Split at the playhead', key: 'S', disabled: !canSplit(), run: split },
      { label: 'Duplicate', key: 'Ctrl+D', run: duplicate },
      { label: 'Delete', key: 'Del', run: remove },
      '-',
      ...(clip && video ? [{ label: 'Detach sound', disabled: !partnerOf(project, clip), run: () => detach(editor) }] : []),
      ...(clip && track ? [{ label: 'Close gaps', run: () => editor.edit(() => closeGaps(project, track)) }] : []),
      {
        label: isText(item) ? (item.shape ? 'Edit sticker' : 'Edit title') : video ? 'Clip options' : 'Sound options', key: 'Double-click',
        disabled: timeline.state.selection.size !== 1, run: () => panel.options(0),
      },
    ];
  }

  const addMarker = (time: number) => editor.edit(() => { if (!markerAt(project, time, 0.01)) toggleMarker(project, time, 0.01); });

  function timelineMenu(time: number): MenuEntry[] {
    return [
      { label: 'Add files', run: () => fileInput.click() },
      { label: 'Add marker here', disabled: isEmpty(project), run: () => addMarker(time) },
      { label: 'Show whole project', disabled: project.duration === 0, run: () => timeline.fit() },
      '-',
      ...trackItems(),
    ];
  }

  const trackItems = (): MenuItem[] => ([['video', 'Add video track'], ['text', 'Add title track'], ['audio', 'Add sound track']] as [RowKind, string][])
    .map(([kind, label]) => ({ label, run: () => editor.edit(() => { addTrack(project, kind); }) }));

  // ── Panels and preview ──────────────────────────────────────────────────────

  const stage = new Stage(el('ve-stage'), previewCanvas);
  const bar: PreviewBar = new PreviewBar({
    engine: () => engine, project: () => project, edit: change => editor.edit(change), seek: time => { void engine.seekTo(time); }, notify: showToast,
  }, previewCanvas, previewArea);

  const textOverlay = new TextEditOverlay(previewCanvas);
  const text = initPreviewText(previewCanvas, textOverlay, {
    project: () => project,
    time: () => engine.time,
    selected: () => editor.text,
    resting: () => !engine.playing && !stage.showsRect && !stage.picking,
    select: id => timeline.select([id]),
    commit: () => history.commit(project),
    live() { changed(true); panel.update(); },
    typing(id) { engine.typing = id; engine.refresh(); },
    edited: () => changed(false),
  });
  const panel: Panel = new Panel(el('ve-rail'), el('ve-panel'), page, editor, () => { updateButtons(); text.update(); });

  // ── Toolbar ─────────────────────────────────────────────────────────────────

  const press = (id: string, run: () => void) => {
    const b = el<HTMLButtonElement>(id);
    b.addEventListener('click', run);
    return b;
  };
  const buttons = {
    undo: press('ve-undo-btn', undo), redo: press('ve-redo-btn', redo), split: press('ve-split-btn', split), remove: press('ve-delete-btn', remove),
    crop: press('ve-crop-btn', () => { if (panel.isAt(CROP_TAB)) panel.back(); else panel.options(CROP_TAB); }),
    options: press('ve-options-btn', () => {
      if (!optionsOpen()) panel.options(); else if (isPhone()) panel.closeSheet(); else panel.back();
    }),
    marker: press('ve-marker-btn', toggleMarkerHere),
  };
  const optionsOpen = () => panel.showsOptions && (!isPhone() || panel.sheet);

  function updateButtons(): void {
    const { selection, transition } = timeline.state;
    const empty = isEmpty(project);
    buttons.undo.disabled = exporting || !history.canUndo(project);
    buttons.redo.disabled = exporting || !history.canRedo(project);
    buttons.remove.disabled = selection.size === 0 && !transition;
    buttons.split.disabled = empty;
    buttons.crop.disabled = !editor.clip;
    buttons.options.disabled = selection.size !== 1;
    buttons.marker.disabled = empty;
    exportBtn.disabled = exporting || project.duration <= 0;
    buttons.crop.setAttribute('aria-pressed', String(panel.isAt(CROP_TAB) && !!editor.clip));
    buttons.options.setAttribute('aria-pressed', String(optionsOpen()));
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

  const span = Math.log(MAX_ZOOM / MIN_ZOOM);
  function showScale(): void { scale.value = String(Math.log(timeline.state.zoom / MIN_ZOOM) / span); }
  const zoomBy = (factor: number) => timeline.setZoom(timeline.state.zoom * factor);
  scale.addEventListener('input', () => timeline.setZoom(MIN_ZOOM * Math.exp(Number(scale.value) * span)));
  press('editor-zoom-in-btn', () => zoomBy(1.5));
  press('editor-zoom-out-btn', () => zoomBy(1 / 1.5));

  // ── Files ───────────────────────────────────────────────────────────────────

  const same = (a: File, b: File) => a.name === b.name && a.size === b.size && a.lastModified === b.lastModified;

  /** Reads what is known about files, and says which can't be opened. A file that was opened before is used again. */
  async function readMedia(files: readonly File[]): Promise<MediaItem[]> {
    // Browsers don't know the type of every media file (e.g. .mts), so try the unknown ones too
    const infos = await Promise.all(files.map(f => /^(image|text|font)\//.test(f.type) ? null : probeMedia(f)));
    const unreadable = files.filter((_, i) => !infos[i]);
    if (unreadable.length > 0) showToast(`This browser can’t open ${unreadable.map(f => `“${f.name}”`).join(', ')}.`);
    const items: MediaItem[] = [];
    files.forEach((f, i) => {
      const info = infos[i];
      if (info) items.push([...media, ...items].find(m => same(m.file, f)) ?? info);
    });
    return items;
  }

  async function openFiles(files: readonly File[]): Promise<void> {
    if (exporting) return;
    const saved = files.find(f => /\.json$/i.test(f.name));
    if (saved) { await openProject(saved, files.filter(f => f !== saved)); return; }
    const added = await readMedia(files);
    if (added.length === 0) return;
    const first = isEmpty(project);
    editor.edit(() => { for (const item of added) { if (!media.includes(item)) media.push(item); appendMedia(project, item); } });
    if (first && project.duration * timeline.state.zoom > timelineCanvas.clientWidth) timeline.fit();
    if (!engine.playing) void engine.seekTo(engine.time); // Shows the first frame right away
  }

  /** Puts another project into the editor, with an empty history. */
  function load(next: Project, files: MediaItem[]): void {
    engine.pause();
    textOverlay.stopEdit();
    stage.cancelPicking();
    engine.dispose();
    waves.clear();
    strips.clear();
    pictures.clear();
    media.splice(0, media.length, ...files);
    project = next;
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
    showProject();
    panel.open('media');
    panel.closeSheet();
    changed(false);
    if (project.duration * timeline.state.zoom > timelineCanvas.clientWidth) timeline.fit();
    if (project.duration > 0) void engine.seekTo(0);
  }

  const mayReplace = async (yes: string, title: string) =>
    isEmpty(project) || await confirmPopup(title, 'The one you have open is not kept unless you save it first.', yes);

  async function newProject(): Promise<void> {
    if (!await mayReplace('Start new', 'Start a new project?')) return;
    const next = createProject('Untitled Project');
    addDefaultTracks(next);
    load(next, []);
  }

  function saveProject(): void {
    const url = URL.createObjectURL(writeProject(project)), name = projectFileName(project);
    triggerDownload(url, name);
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    showToast(`${name} saved to your downloads. Keep your videos and sounds too, they are not inside it.`);
  }

  /** Opens a saved project. Its videos and sounds are looked for among these files and those on the table. */
  async function openProject(file: File, files: readonly File[] = []): Promise<void> {
    let saved: OpenedProject;
    try { saved = readProject(await file.text()); }
    catch (e) {
      console.warn('[editor] could not read the project:', e);
      showToast(`“${file.name}” is not a project of this editor.`);
      return;
    }
    if (!await mayReplace('Open it', 'Open another project?')) return;
    const known = new Map(media.map(m => [m.file, m]));
    const found = await chooseMedia(saved, async more => {
      for (const item of await readMedia(more)) known.set(item.file, item);
      return [...known.keys()];
    }, files);
    if (!found) return;
    const next = saved.build(found);
    if (next.tracks.length === 0) addDefaultTracks(next);
    load(next, [...new Set(found)].flatMap(f => f && known.get(f) || []));
    const titles = next.tracks.flatMap(t => t.textClips ?? []);
    void Promise.all(titles.map(loadFont)).then(() => { if (project.id === next.id) engine.refresh(); });
  }

  /** Lists the files that a project needs until they are there. Null if it was closed. */
  async function chooseMedia(saved: OpenedProject, read: (files: readonly File[]) => Promise<File[]>, first: readonly File[]): Promise<(File | undefined)[] | null> {
    let all = await read(first);
    const matches = () => saved.needed.map(n => fileFor(n, all));
    if (matches().every(m => m && !m.other)) return matches().map(m => m?.file);

    const box = document.createElement('div');
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.accept = fileInput.accept;
    let result: (File | undefined)[] | null = null;
    const shown = popup(box, { label: 'Choose the files of this project' });
    const draw = () => {
      const now = matches(), missing = now.filter(m => !m).length;
      box.innerHTML = `<h2>${missing ? 'Choose its videos and sounds' : 'All files are here'}</h2>
        <p>A saved project only knows the names of its files. ${missing ? 'Choose them again to go on where you stopped.' : ''}</p>
        <ul class="v-need"></ul><div class="acts"><button type="button" class="st-b" data-a="without">${missing ? 'Open without them' : 'Choose others'}</button><button type="button" class="go" data-a="go">${missing ? 'Choose files' : 'Open project'}</button></div>`;
      box.querySelector('ul')!.append(...saved.needed.map((n, i) => {
        const li = document.createElement('li'), m = now[i];
        li.className = m ? 'here' : '';
        if (m) li.innerHTML = icon('ok');
        li.append(Object.assign(document.createElement('b'), { textContent: n.name }), Object.assign(document.createElement('span'), { textContent: !m ? 'missing' : m.other ? 'here, but another size' : 'here' }));
        return li;
      }));
      const open = () => { result = matches().map(m => m?.file); shown.close(); };
      box.querySelector<HTMLElement>('[data-a=go]')!.onclick = missing ? () => input.click() : open;
      box.querySelector<HTMLElement>('[data-a=without]')!.onclick = missing ? open : () => input.click();
      box.querySelector<HTMLElement>('[data-a=go]')!.focus({ preventScroll: true });
    };
    input.addEventListener('change', () => {
      const chosen = [...input.files ?? []];
      input.value = '';
      void read(chosen).then(now => { all = [...chosen.filter(f => now.includes(f)), ...now]; if (box.isConnected) draw(); });
    });
    draw();
    await shown.closed;
    return result;
  }

  // ── Export ──────────────────────────────────────────────────────────────────

  let exportOpen = false;
  async function runExport(): Promise<void> {
    if (exportOpen || project.duration <= 0) return;
    exportOpen = true;
    engine.pause();
    try {
      await exportVideo({
        project: () => project, preview: previewCanvas, notify: showToast,
        busy(on) {
          exporting = strips.paused = on;
          bar.setState('paused', on);
          updateButtons();
        },
      });
    } finally { exportOpen = false; }
  }
  exportBtn.addEventListener('click', () => { void runExport(); });

  // ── Project menu ────────────────────────────────────────────────────────────

  let keysOpen: (() => void) | null = null;
  function showKeys(): void {
    const list = (title: string, rows: [string, string][]) => `<div><h3>${title}</h3><dl>${rows.map(([what, how]) =>
      `<div><dt>${what}</dt><dd>${how.replace(/\[(.+?)\]/g, '<kbd>$1</kbd>')}</dd></div>`).join('')}</dl></div>`;
    const shown = popup(`<div class="v-kh"><h2>Keyboard shortcuts</h2><button type="button" data-close autofocus aria-label="Close">${icon('x')}</button></div>
      <div class="v-kc">${list('Keys', KEYS)}${list('On the timeline', MOUSE)}</div>`, { label: 'Keyboard shortcuts', wide: true });
    keysOpen = () => shown.close();
    void shown.closed.then(() => { keysOpen = null; });
  }

  const menuButton: HTMLButtonElement = press('ve-menu-btn', () => openMenu(menuButton, [
    // These have no buttons of their own on phones
    ...(isPhone() ? [
      { label: 'Add marker here', disabled: isEmpty(project), run: () => addMarker(engine.time) },
      { label: 'Zoom in', run: () => zoomBy(1.5) },
      { label: 'Zoom out', run: () => zoomBy(1 / 1.5) },
      { label: 'Preview volume', run: () => bar.showVolume(menuButton) },
      '-' as const,
    ] : []),
    { label: 'Add files', run: () => fileInput.click() },
    { label: 'New project', id: 'editor-new-btn', run: () => { void newProject(); } },
    { label: 'Open project', id: 'editor-open-btn', run: () => projectInput.click() },
    { label: 'Save project', id: 'editor-save-btn', disabled: isEmpty(project), run: saveProject },
    '-',
    { label: 'Show whole project', disabled: project.duration === 0, run: () => timeline.fit() },
    ...(document.fullscreenEnabled ? [{
      label: document.fullscreenElement ? 'Leave full screen' : 'Full screen', id: 'editor-app-fs-btn',
      run: () => { if (document.fullscreenElement) void document.exitFullscreen(); else void page.requestFullscreen(); },
    }] : []),
    { label: 'Keyboard shortcuts', id: 'editor-keybinds-btn', key: '?', run: showKeys },
    { label: 'Recent messages', id: 've-notices-btn', run: () => showNotices(menuButton) },
  ]));

  // ── Choosing and dropping files ─────────────────────────────────────────────

  initStart(el('ve-start'), { input: fileInput, onFiles: files => { void openFiles(files); } });
  projectInput.addEventListener('change', () => {
    const [file] = projectInput.files ?? [];
    projectInput.value = '';
    if (file) void openProject(file);
  });
  page.addEventListener('dragover', e => {
    if (!e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    page.classList.add('over');
  });
  page.addEventListener('dragleave', e => { if (!page.contains(e.relatedTarget as Node | null)) page.classList.remove('over'); });
  // Also for the area for the first files, which keeps the event for itself
  page.addEventListener('drop', () => page.classList.remove('over'), true);
  page.addEventListener('drop', e => {
    if (!e.dataTransfer?.files.length) return;
    e.preventDefault();
    e.stopPropagation(); // Otherwise the shell gives them to the page once more
    void openFiles([...e.dataTransfer.files]);
  });

  // ── Keyboard ────────────────────────────────────────────────────────────────

  const typing = (target: HTMLElement | null) => !!target && (target.isContentEditable || target.tagName === 'TEXTAREA'
    || target instanceof HTMLInputElement && !/^(range|color|checkbox|radio|button)$/.test(target.type));
  /** Whether the key belongs to the control that has the focus. */
  function usedByControl(e: KeyboardEvent, target: HTMLElement | null): boolean {
    if (!target || target === document.body || target === timelineCanvas) return false;
    if (target instanceof HTMLInputElement && target.type === 'range') return /^(Arrow|Home|End|Page)/.test(e.key);
    if (/^(INPUT|SELECT)$/.test(target.tagName)) return true;
    if (target.getAttribute('role') === 'radio') return /^(Arrow| |Enter)/.test(e.key);
    return target.matches('button, a, [role=button]') && (e.key === ' ' || e.key === 'Enter') && target.matches(':focus-visible');
  }
  /** Something lies over the page: the settings, the menu of the site, a popup or a menu. */
  const covered = () => exporting || menuOpen() || document.body.classList.contains('navopen')
    || !!document.querySelector('#st.open, .pop') || document.getElementById('popup')?.checkVisibility() === true;

  document.addEventListener('keydown', (e: KeyboardEvent) => {
    if (hidden() || e.defaultPrevented) return;
    if (keysOpen && e.key === '?') { e.preventDefault(); keysOpen(); return; }
    if (covered()) return;
    const target = document.activeElement as HTMLElement | null;
    if (typing(target) || textOverlay.isEditing || e.altKey) return;
    const mod = e.ctrlKey || e.metaKey, key = e.key.toLowerCase();
    if (mod && (key === 'z' || key === 'y')) {
      e.preventDefault();
      if (key === 'y' || e.shiftKey) redo(); else undo();
      return;
    }
    if (mod ? key !== 'd' : key === 'd' || usedByControl(e, target)) return;

    const jump = (frames: number) => bar.step(frames * (e.shiftKey ? 10 : 1));
    const actions: Record<string, () => void> = {
      ' ': () => bar.toggle(),
      '?': showKeys,
      s: split,
      d: duplicate,
      m: toggleMarkerHere,
      delete: remove,
      backspace: remove,
      arrowleft: () => jump(-1),
      arrowright: () => jump(1),
      arrowup: () => { timeline.selectNext(-1); },
      arrowdown: () => { timeline.selectNext(1); },
      home: () => editor.seek(0),
      end: () => editor.seek(project.duration),
    };
    if (!Object.hasOwn(actions, key)) return;
    e.preventDefault();
    actions[key]();
  });

  // ── Start ───────────────────────────────────────────────────────────────────
  createEngine();
  showProject();
  panel.open('media');
  panel.closeSheet();
  bar.setState('idle');
  bar.setTime(0);
  bar.applyVolume();
  showScale();
  updateButtons();
  timeline.draw();
  page.style.visibility = '';

  return {
    show: () => timeline.update(),
    hide() {
      engine.pause();
      closeMenu();
      bar.closePopOut();
      stage.cancelPicking();
      if (document.fullscreenElement) void document.exitFullscreen();
    },
    mayLeave: () => !exporting,
    addFiles: files => { void openFiles(files); },
    escape() {
      if (timeline.cancel()) return true;
      if (stage.picking) { stage.cancelPicking(); return true; }
      if (textOverlay.isEditing) return true;
      if (panel.closeSheet() && isPhone()) return true;
      if (panel.showsOptions) { panel.back(); return true; }
      if (timeline.state.selection.size > 0 || timeline.state.transition) { timeline.select([]); return true; }
      return false;
    },
  };
}
