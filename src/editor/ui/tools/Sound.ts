// ── Sound ─────────────────────────────────────────────────────────────────────
// Speed and volume of a clip, and the mixer for whole tracks.

import { detachSound, findItem, itemDuration, itemEnd, partnerOf, setSpeed, settle } from '../../TimelineEdits.ts';
import type { Clip, Track } from '../../types.ts';
import { icon } from '../../../pages/video/icons.ts';
import { trackLabel } from '../../timeline/TimelineLayout.ts';
import { button, hint, labelled, low, make, need, pick, select, show, slider, two, wide } from '../Dom.ts';
import type { Editor, View } from '../Editor.ts';

const SPEEDS = [0.25, 0.5, 0.75, 1, 1.5, 2, 4];

function speedControls(editor: Editor, clip: Clip): { steps: HTMLElement; exact: HTMLElement; length: HTMLElement } {
  const set = (v: number) => { setSpeed(editor.project, clip, v); settle(editor.project); };
  const length = make('span', 'q', ''), say = () => { length.textContent = `${itemDuration(clip).toFixed(1)} s long`; };
  say();
  const steps = pick('Speed', SPEEDS.map(v => [v, `${v}×`] as const), clip.speed, v => editor.edit(() => set(v)), 7);
  steps.classList.add('v-spd');
  return {
    steps: wide(labelled('Speed', steps, length)), length,
    exact: slider({
      label: 'Exact speed', min: 0.1, max: 4, step: 0.05, value: clip.speed, show: show.times,
      input: v => { set(v); say(); editor.live(); }, done: () => editor.refresh(),
    }),
  };
}

function volumeControls(editor: Editor, sound: Clip, names: [string, string, string]): HTMLElement[] {
  const longest = Math.max(0.1, Math.min(10, itemDuration(sound)));
  return [
    slider({ label: names[0], min: 0, max: 2, step: 0.01, value: sound.audioGain, show: show.percent, key: 'gain', input: v => { sound.audioGain = v; editor.live(); } }),
    slider({ label: names[1], min: 0, max: longest, step: 0.1, value: sound.fadeIn ?? 0, show: show.seconds, key: 'fade-in', input: v => { sound.fadeIn = v || undefined; editor.live(); } }),
    slider({ label: names[2], min: 0, max: longest, step: 0.1, value: sound.fadeOut ?? 0, show: show.seconds, key: 'fade-out', input: v => { sound.fadeOut = v || undefined; editor.live(); } }),
  ];
}

export const clipSound: View = {
  label: 'Speed and sound',
  render({ body }, editor) {
    const { clip } = editor;
    if (!clip) return;
    const { steps, exact } = speedControls(editor, clip);
    const sound = partnerOf(editor.project, clip);
    const slow = hint('Below 1× is slow motion, and the sound changes with it.', 'middle');
    if (!sound) {
      body.append(two(steps, exact, slow, wide(hint('This clip has no sound, or its sound is a clip of its own.'))));
      return;
    }
    const [volume, fadeIn, fadeOut] = volumeControls(editor, sound, ['Volume', 'Fade sound in', 'Fade sound out']);
    body.append(two(steps, exact, slow, volume, low(button('Detach sound', () => detach(editor), { name: 'split', title: 'Makes the sound a clip of its own' })), fadeIn, fadeOut));
  },
};

export const soundOptions: View = {
  label: 'Sound clip',
  render({ body }, editor) {
    const clip = editor.soundClip;
    if (!clip) return;
    const { steps, exact } = speedControls(editor, clip);
    const [volume, fadeIn, fadeOut] = volumeControls(editor, clip, ['Volume', 'Fade in', 'Fade out']);
    body.append(two(wide(volume), fadeIn, fadeOut, steps, exact, low(button('Volume of the whole track', () => editor.open('sound'), { name: 'gear' }))));
  },
};

export function detach(editor: Editor): void {
  const { clip } = editor;
  if (!clip) return;
  let id: string | null = null;
  editor.edit(() => { id = detachSound(editor.project, clip); });
  if (!id) return;
  editor.select(id);
  editor.notify('The sound is now a clip of its own.');
}

// ── Mixer ─────────────────────────────────────────────────────────────────────

const BANDS: [freq: number, name: string, shown: string][] = [
  [60, 'Deep', '60 Hz'], [230, 'Warm', '230 Hz'], [910, 'Middle', '910 Hz'], [3600, 'Clear', '3.6 kHz'], [14000, 'Bright', '14 kHz'],
];

/** The track chosen in the list, as long as the selection doesn't change. */
let chosen: { track: string; selection: string } | null = null;

const nameOf = (track: Track, { project }: Editor) => {
  if (!track.embedded) return trackLabel(project, track);
  const video = project.tracks.find(t => t.id === track.linkedTrackId);
  return `${video ? trackLabel(project, video) : 'Video'} (its own sound)`;
};

export const mixer: View = {
  label: 'Sound',
  render({ top, body }, editor) {
    const { project } = editor;
    const tracks = project.tracks.filter(t => t.kind === 'audio' && (!t.embedded || t.clips.length > 0)).sort((a, b) => Number(!!a.embedded) - Number(!!b.embedded));
    const clip = editor.soundClip ?? (editor.clip && partnerOf(project, editor.clip));
    const selection = clip?.id ?? '';
    if (chosen?.selection !== selection) chosen = null;
    const track = tracks.find(t => t.id === chosen?.track) ?? tracks.find(t => t === findItem(project, clip?.id)?.track)
      ?? tracks.find(t => t.clips.length > 0) ?? tracks[0];
    if (!track || tracks.every(t => t.clips.length === 0)) { top.append(need('Add a clip with sound first.')); return; }

    const toggle = (label: string, on: boolean, run: () => void) => button(label, () => editor.edit(run), { className: 'st-b', pressed: on });
    const eq = make('div', 'v-eq', ...BANDS.map(([freq, name, shown], i) => {
      const input = make('input');
      Object.assign(input, { type: 'range', min: '-12', max: '12', step: '0.5', value: String(track.eq?.[i]?.gain ?? 0) });
      input.dataset.key = `eq-${freq}`;
      input.setAttribute('aria-label', `${name}, ${shown}`);
      input.setAttribute('aria-orientation', 'vertical');
      const value = make('b'), say = () => { value.textContent = show.decibels(Number(input.value)); input.setAttribute('aria-valuetext', value.textContent); };
      say();
      input.addEventListener('input', () => {
        say();
        track.eq ??= BANDS.map(([f]) => ({ freq: f, gain: 0 }));
        track.eq[i].gain = Number(input.value);
        editor.live();
      });
      const reset = () => { if (Number(input.value) !== 0) { input.value = '0'; input.dispatchEvent(new Event('input')); editor.commit(); } };
      input.addEventListener('dblclick', reset);
      return make('label', '', value, input, make('span', '', name, make('br'), shown));
    }));
    const mine = clip && track.clips.includes(clip) ? clip : track.clips.find(c => editor.engine.time >= c.timelineStart && editor.engine.time < itemEnd(c)) ?? track.clips[0];
    body.append(two(
      labelled('Track', select('Track', tracks.map(t => [t.id, nameOf(t, editor)] as const), track.id, id => { chosen = { track: id, selection }; editor.refresh(); })),
      labelled('Play', make('div', 'v-mix', toggle('Mute', track.muted, () => { track.muted = !track.muted; }), toggle('Only this', track.solo, () => { track.solo = !track.solo; }))),
      slider({ label: 'Volume', min: 0, max: 2, step: 0.01, value: track.volume, show: show.percent, key: 'track-volume', input: v => { track.volume = v; editor.live(); } }),
      slider({ label: 'Left or right', min: -1, max: 1, step: 0.01, value: track.pan, show: show.side, key: 'track-pan', input: v => { track.pan = v; editor.live(); } }),
      wide(labelled('Equaliser', eq)),
    ));
    if (!mine) return;
    const owner = track.embedded ? partnerOf(project, mine) ?? mine : mine;
    const go = button('', () => { editor.select(owner.id); editor.options(0); }, { name: 'music', className: 'st-b v-go', key: 'to-clip' });
    go.append(make('b', '', `Volume and fades of ${mine.sourceFile.name}`));
    go.insertAdjacentHTML('beforeend', icon('chev'));
    body.append(go);
  },
};
