import type { FileData, FileFormat } from "../FormatHandler.ts";
import { categoriesOf } from "./final-error.ts";

/** Most bytes of finished steps to keep for other routes */
const MAX_KEPT_BYTES = 64 * 1024 * 1024;
/** One slow attempt, e.g. with a long video or a download, may use this much of the time limit */
const MAX_ATTEMPT_MS = 5_000;

/** Steps that pass a file on without reading it, so they say nothing about whether it is damaged */
const WRAPPERS = new Set(["htmlEmbed", "renamezip", "envelope"]);

const copyOf = (files: FileData[]): FileData[] => files.map(f => ({ ...f, bytes: f.bytes.slice() }));

/** What the routes tried so far for one conversion have shown. Nothing of it applies to other files. */
export class RouteAttempts {
  /** Routes that were tried and failed */
  failures = 0;
  /** Whether a tool could read the input files */
  inputWasRead = false;

  #kept = new Map<string, FileData[]>();
  #keptBytes = 0;
  /** Time used up by the attempts, and by searching before the last of them */
  #usedMs = 0;
  #searchingSince = performance.now();

  /** Keeps the result of the first steps of a route. Tools may change what they are given, so it's a copy. */
  keep (steps: string, files: FileData[]) {
    const size = files.reduce((sum, f) => sum + f.bytes.length, 0);
    if (this.#kept.has(steps) || this.#keptBytes + size > MAX_KEPT_BYTES) return;
    this.#kept.set(steps, copyOf(files));
    this.#keptBytes += size;
  }

  /** The kept result of these steps, if any */
  resultOf (steps: string): FileData[] | null {
    const files = this.#kept.get(steps);
    return files ? copyOf(files) : null;
  }

  stepDone (index: number, handlerName: string, from: FileFormat, to: FileFormat) {
    const isPacked = (to.format === "cbz" || categoriesOf(to).includes("archive")) && !categoriesOf(from).includes("archive");
    if (index === 0 && !isPacked && !WRAPPERS.has(handlerName)) this.inputWasRead = true;
  }

  startAttempt () {
    this.#usedMs += performance.now() - this.#searchingSince;
    this.#searchingSince = performance.now();
  }

  endAttempt () {
    this.#usedMs += Math.min(performance.now() - this.#searchingSince, MAX_ATTEMPT_MS);
    this.#searchingSince = performance.now();
  }

  /** Time spent on searching and on failed attempts, without most of the time of slow ones */
  get usedMs (): number {
    return this.#usedMs + performance.now() - this.#searchingSince;
  }
}
