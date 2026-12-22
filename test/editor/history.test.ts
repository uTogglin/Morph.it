// Unit tests for undo/redo.

import { describe, test, expect } from 'bun:test';
import { History } from '../../src/editor/History.ts';
import { createBlurEffect, createClip, createProject, createTrack } from '../../src/editor/types.ts';
import { createTextClip, createTextTrack } from '../../src/editor/TextClip.ts';
import type { LutParams, Project } from '../../src/editor/types.ts';

const file = new File(['x'], 'a.mp4');

function example(): Project {
  const project = createProject('Test');
  const track = createTrack('video');
  track.clips.push(createClip(file, track.id, 0, 10, 0), createClip(file, track.id, 0, 5, 10));
  const text = createTextTrack('Text');
  text.textClips = [createTextClip(text.id, 1, 3, 'Hello')];
  project.tracks.push(track, text);
  return project;
}

const edits: [string, (p: Project) => void][] = [
  ['add',     p => { p.tracks[0].clips.push(createClip(file, p.tracks[0].id, 0, 1, 20)); }],
  ['move',    p => { p.tracks[0].clips[0].timelineStart = 3; }],
  ['trim',    p => { p.tracks[0].clips[0].sourceEnd = 7; }],
  ['split',   p => {
    const [clip, ...rest] = p.tracks[0].clips;
    p.tracks[0].clips = [{ ...clip, id: 'l', sourceEnd: 4 }, { ...clip, id: 'r', sourceStart: 4, timelineStart: 4 }, ...rest];
  }],
  ['delete',  p => { p.tracks[0].clips.pop(); }],
  ['effect',  p => { p.tracks[0].clips[0].effects.push(createBlurEffect()); }],
  ['keyframe', p => {
    p.tracks[0].clips[0].keyframeTracks.push({ property: 'speed', keyframes: [{ t: 0, value: 1, interpolation: 'linear' }] });
  }],
  ['text',    p => { p.tracks[1].textClips![0].content = 'Bye'; }],
  ['volume',  p => { p.tracks[0].volume = 0.4; }],
  ['EQ',      p => { p.tracks[0].eq = [{ freq: 60, gain: -6 }]; }],
  ['speed',   p => { p.tracks[0].clips[0].speed = 2; }],
];

describe('History', () => {
  for (const [name, edit] of edits) {
    for (const when of ['before', 'after'] as const) {
      test(`undo and redo ${name}, recorded ${when} the edit`, () => {
        let project = example();
        const history = new History(project);
        const original = structuredClone(project.tracks.map(t => ({ ...t, clips: t.clips.map(c => ({ ...c, sourceFile: 0 })) })));
        const plain = (p: Project) => structuredClone(p.tracks.map(t => ({ ...t, clips: t.clips.map(c => ({ ...c, sourceFile: 0 })) })));

        if (when === 'before') history.commit(project);
        edit(project);
        if (when === 'after') history.commit(project);
        const edited = plain(project);

        project = history.undo(project)!;
        expect(plain(project)).toEqual(original);
        expect(history.undo(project)).toBeNull();
        project = history.redo(project)!;
        expect(plain(project)).toEqual(edited);
        expect(project.tracks[0].clips[0].sourceFile).toBe(file);
        expect(history.redo(project)).toBeNull();
      });
    }
  }

  test('every edit is a step', () => {
    let project = example();
    const history = new History(project);
    for (const start of [1, 2, 3]) { history.commit(project); project.tracks[0].clips[0].timelineStart = start; }
    const seen: number[] = [];
    for (let p; (p = history.undo(project)); project = p) seen.push(p.tracks[0].clips[0].timelineStart);
    for (let p; (p = history.redo(project)); project = p) seen.push(p.tracks[0].clips[0].timelineStart);
    expect(seen).toEqual([2, 1, 0, 1, 2, 3]);
  });

  test('a new edit discards what could be redone, a new date does not', () => {
    let project = example();
    const history = new History(project);
    project.tracks[0].volume = 0.5;
    project = history.undo(project)!;
    project.modifiedAt++;
    history.commit(project);
    project = history.redo(project)!;
    expect(project.tracks[0].volume).toBe(0.5);
    project = history.undo(project)!;
    project.tracks[0].pan = 1;
    expect(history.redo(project)).toBeNull();
    expect(project.tracks[0].pan).toBe(1);
  });

  test('changing LUT data is an edit', () => {
    let project = example();
    const lutData = new Float32Array([0, 1]);
    project.tracks[0].clips[0].effects.push({ ...createBlurEffect(), kind: 'lut', params: { lutData, size: 1, opacity: 1 } });
    const history = new History(project);
    lutData[1] = 0.5;
    project = history.undo(project)!;
    expect((project.tracks[0].clips[0].effects[0].params as LutParams).lutData[1]).toBe(1);
  });

  test('keeps at most 49 undo steps, and reset() forgets them', () => {
    let project = example();
    const history = new History(project);
    for (let i = 1; i <= 80; i++) { project.tracks[0].clips[0].timelineStart = i; history.commit(project); }
    let steps = 0;
    for (let p; (p = history.undo(project)); project = p) steps++;
    expect(steps).toBe(49);
    history.reset(project);
    expect(history.redo(project)).toBeNull();
  });
});
