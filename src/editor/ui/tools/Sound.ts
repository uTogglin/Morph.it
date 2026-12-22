// ── Sound ─────────────────────────────────────────────────────────────────────

import { itemDuration, detachSound, findItem, partnerOf } from '../../TimelineEdits.ts';
import type { Track } from '../../types.ts';
import { button, hint, make, row, slider } from '../Dom.ts';
import type { Editor, Tool } from '../Editor.ts';
import { showInspector } from './Picture.ts';

export const volume: Tool = {
  title: 'Volume and Fades',
  render(body, editor) {
    const selected = editor.clip ?? editor.soundClip;
    if (!selected) { body.append(hint('Select a clip on the timeline first.')); return; }
    const sound = editor.soundClip ?? partnerOf(editor.project, selected);
    if (!sound) { body.append(hint('The sound of this clip is on a track of its own, or was deleted.')); return; }
    const longest = Math.max(0.1, Math.min(10, itemDuration(sound)));
    const seconds = (v: number) => `${v.toFixed(1)} s`;
    body.append(
      slider({ label: 'Volume', min: 0, max: 2, step: 0.01, value: sound.audioGain, show: v => `${Math.round(v * 100)} %`, key: 'gain', input: v => { sound.audioGain = v; editor.live(); } }),
      slider({ label: 'Fade in', min: 0, max: longest, step: 0.1, value: sound.fadeIn ?? 0, show: seconds, key: 'fade-in', input: v => { sound.fadeIn = v || undefined; editor.live(); } }),
      slider({ label: 'Fade out', min: 0, max: longest, step: 0.1, value: sound.fadeOut ?? 0, show: seconds, key: 'fade-out', input: v => { sound.fadeOut = v || undefined; editor.live(); } }),
    );
    if (editor.clip) {
      body.append(row(button('Detach sound', () => detach(editor), { title: 'Move the sound to an audio track' })));
    }
  },
};

export function detach(editor: Editor): void {
  const { clip } = editor;
  if (!clip) return;
  let id: string | null = null;
  editor.edit(() => { id = detachSound(editor.project, clip); });
  if (id) editor.select(id);
}

const nameOf = (track: Track, project: Editor['project']) =>
  track.embedded ? `${project.tracks.find(t => t.id === track.linkedTrackId)?.name ?? 'Video'} (sound)` : track.name;

/** The track chosen in the list, as long as the selection doesn't change. */
let chosen: { track: string; selection: string } | null = null;

export const mixer: Tool = {
  title: 'Mixer and Equalizer',
  render(body, editor) {
    const { project } = editor;
    const tracks = project.tracks.filter(t => t.kind === 'audio');
    const clip = editor.soundClip ?? (editor.clip && partnerOf(project, editor.clip));
    const selection = clip?.id ?? '';
    if (chosen?.selection !== selection) chosen = null;
    const track = tracks.find(t => t.id === chosen?.track) ?? findItem(project, clip?.id)?.track ?? tracks[0];
    if (!track) { body.append(hint('Add a clip with sound first.')); return; }
    const select = make('select', 've-select');
    select.id = 've-mixer-track';
    for (const t of tracks) select.add(new Option(nameOf(t, project), t.id, false, t === track));
    select.addEventListener('change', () => { chosen = { track: select.value, selection }; editor.refreshTool(); });
    body.append(make('label', 've-slider', make('span', 've-slider-label', 'Track'), select));
    editor.inspectors.audio.panel.render(track);
    showInspector(body, editor, 'audio');
  },
};
