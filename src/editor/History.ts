// ── History ───────────────────────────────────────────────────────────────────
// Undo/redo. Holds copies of the project after every finished edit; the last one
// is compared with the live project, so an edit is recorded whether commit() is
// called before or after it, and calls without a change add nothing.

import type { Project } from './types.ts';
import { cloneProject } from './types.ts';

const MAX_STATES = 50;

export class History {
  private states: Project[] = [];
  private index = -1;

  constructor(project: Project) {
    this.reset(project);
  }

  /** Forget everything and start with this project. */
  reset(project: Project): void {
    this.states = [cloneProject(project)];
    this.index = 0;
  }

  /** Record the edits made since the last call as one step. */
  commit(project: Project): void {
    if (sameProject(project, this.states[this.index])) return;
    this.states.splice(this.index + 1);
    this.states.push(cloneProject(project));
    if (this.states.length > MAX_STATES) this.states.shift();
    this.index = this.states.length - 1;
  }

  canUndo(project: Project): boolean {
    return this.index > 0 || !sameProject(project, this.states[this.index]);
  }

  canRedo(project: Project): boolean {
    return this.index < this.states.length - 1 && sameProject(project, this.states[this.index]);
  }

  /** The project before the latest edit, or null if there is none. */
  undo(project: Project): Project | null {
    this.commit(project);
    return this.index > 0 ? cloneProject(this.states[--this.index]) : null;
  }

  /** The project after the edit that was undone last, or null if there is none. */
  redo(project: Project): Project | null {
    this.commit(project); // An edit after undoing discards what could be redone
    return this.index < this.states.length - 1 ? cloneProject(this.states[++this.index]) : null;
  }
}

function sameProject(a: Project, b: Project): boolean {
  // The length follows from the clips and may not be up to date yet
  return same({ ...a, modifiedAt: 0, duration: 0 }, { ...b, modifiedAt: 0, duration: 0 });
}

/** Deep equality of project data. Files are shared between copies, so they are compared by identity. */
function same(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return false;
  if (a instanceof Blob || b instanceof Blob || Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  if (Array.isArray(a) || ArrayBuffer.isView(a)) {
    const x = a as ArrayLike<unknown>, y = b as ArrayLike<unknown>;
    if (x.length !== y.length) return false;
    for (let i = 0; i < x.length; i++) if (!same(x[i], y[i])) return false;
    return true;
  }
  const x = a as Record<string, unknown>, y = b as Record<string, unknown>;
  for (const key of new Set([...Object.keys(x), ...Object.keys(y)])) if (!same(x[key], y[key])) return false;
  return true;
}
