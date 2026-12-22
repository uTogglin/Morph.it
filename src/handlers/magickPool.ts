/** Shares picture conversions between a few workers, each with an ImageMagick of its own. */
import type { FileData } from "../FormatHandler.ts";
import { isSmallDevice } from "../utils/small-device.ts";
import type { MagickReply, MagickRequest } from "./magick.worker.ts";
import type { PictureJob } from "./magickConvert.ts";

/** There is no worker for this job, so the page has to do it */
export class WorkerUnavailable extends Error {}

const START_LIMIT_MS = 30_000;
/** An engine takes a moment to start, but keeps the memory of its largest picture */
const IDLE_MS = 30_000;
/** Workers that had a job with more pixels than this are closed right after it */
const LARGE_PIXELS = 2.5e7;
const MAX_CRASHES = 3;

const isSmall = isSmallDevice();
const MAX_WORKERS = (() => {
  const cores = navigator.hardwareConcurrency || 4;
  if (isSmall || cores <= 2) return 1;
  // Only Chromium tells how much memory there is
  return cores >= 8 && "deviceMemory" in navigator ? 3 : 2;
})();
/** Pixels in all pictures that are converted at the same time, at up to 40 bytes each. One picture may always run. */
const MAX_PIXELS = 4e7;

interface Task {
  engine: WebAssembly.Module;
  job: PictureJob;
  pixels: number;
  /** Second try, with a new engine and all the memory there is */
  isRetry: boolean;
  resolve: (file: FileData) => void;
  reject: (reason: Error) => void;
}
interface Helper {
  worker: Worker;
  isReady: boolean;
  finished: number;
  task: Task | null;
  timer?: ReturnType<typeof setTimeout>;
}

const waiting: Task[] = [];
const helpers = new Set<Helper>();
let crashes = 0;
let isUnavailable = typeof Worker === "undefined";

/** Formats with many pixels in few bytes */
const COMPACT = new Set(["WEBP", "GIF", "AVIF", "HEIC", "HEIF", "JXL", "JP2", "J2K", "JPC", "JPT", "JPM", "JXR"]);

/** Reads the size from the start of a PNG or JPEG, and guesses it for others. */
function countPixels ({ bytes }: FileData, format: string): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length > 24 && view.getUint32(0) === 0x89504e47) return view.getUint32(16) * view.getUint32(20);
  if (bytes.length > 4 && view.getUint16(0) === 0xffd8) {
    for (let at = 2; at + 9 < bytes.length && bytes[at] === 0xff;) {
      const marker = bytes[at + 1];
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return view.getUint16(at + 5) * view.getUint16(at + 7);
      at += 2 + view.getUint16(at + 2);
    }
  }
  return bytes.length * (COMPACT.has(format) ? 8 : 1);
}

function estimatePixels (job: PictureJob): number {
  const { width = 0, height = 0 } = job.plan?.settings ?? {};
  const target = (width || height) * (height || width) * job.files.length;
  return Math.max(target, job.files.reduce((sum, file) => sum + countPixels(file, job.input), 0));
}

function close (helper: Helper) {
  clearTimeout(helper.timer);
  helper.worker.terminate();
  helpers.delete(helper);
}

/** Leaves the task of a worker that broke down to the page */
function onCrash (helper: Helper, reason: string) {
  if (!helpers.has(helper)) return;
  const { task, isReady } = helper;
  close(helper);
  // One that can't even start won't do so next time
  if (!isReady || ++crashes >= MAX_CRASHES) isUnavailable = true;
  task?.reject(new WorkerUnavailable(reason));
  if (isUnavailable) for (const other of waiting.splice(0)) other.reject(new WorkerUnavailable(reason));
  startNext();
}

function send (helper: Helper) {
  const { task } = helper;
  if (!task) return;
  try {
    // Copies, because the page may need the files again
    const files = task.job.files.map(({ name, bytes }) => ({ name, bytes: bytes.slice() }));
    const request: MagickRequest = { job: { ...task.job, files } };
    helper.worker.postMessage(request, files.map(file => file.bytes.buffer as ArrayBuffer));
  } catch (e) {
    finish(helper);
    task.reject(e instanceof Error ? e : new Error(String(e)));
  }
}

/** Frees a worker for the next task */
function finish (helper: Helper) {
  const pixels = helper.task?.pixels ?? 0;
  helper.task = null;
  helper.finished++;
  if (pixels > LARGE_PIXELS) close(helper);
  else helper.timer = setTimeout(() => close(helper), IDLE_MS);
  startNext();
}

function onReply (helper: Helper, reply: MagickReply) {
  if (!helpers.has(helper)) return;
  if ("ready" in reply) {
    clearTimeout(helper.timer);
    helper.isReady = true;
    return send(helper);
  }
  if (!helper.isReady) return onCrash(helper, "error" in reply ? reply.error : "The worker could not be started.");
  const { task } = helper;
  if (!task) return;
  if ("result" in reply) {
    finish(helper);
    return task.resolve(reply.result);
  }
  if (!reply.broken) {
    finish(helper);
    return task.reject(new Error(reply.error));
  }
  // Earlier pictures, or others at the same time, may have left too little memory. The page's own
  // engine has the same limits, and would stay broken until a reload.
  const mayWorkAlone = !task.isRetry && (helper.finished > 0 || helpers.size > 1);
  close(helper);
  if (mayWorkAlone) waiting.unshift({ ...task, isRetry: true });
  else task.reject(new Error(reply.error));
  startNext();
}

function openHelper (engine: WebAssembly.Module): Helper {
  const worker = new Worker(new URL("./magick.worker.ts", import.meta.url), { type: "module" });
  const helper: Helper = { worker, isReady: false, finished: 0, task: null };
  helpers.add(helper);
  worker.onmessage = ({ data }: MessageEvent<MagickReply>) => onReply(helper, data);
  worker.onerror = event => { event.preventDefault(); onCrash(helper, event.message || "The worker could not be loaded."); };
  worker.onmessageerror = () => onCrash(helper, "The worker's answer could not be read.");
  helper.timer = setTimeout(() => onCrash(helper, "The worker took too long to start."), START_LIMIT_MS);
  const request: MagickRequest = { engine };
  try {
    worker.postMessage(request);
  } catch (e) {
    close(helper);
    throw e;
  }
  return helper;
}

function startNext () {
  while (waiting.length > 0) {
    const [task] = waiting;
    const busy = [...helpers].filter(helper => helper.task);
    if (busy.length > 0) {
      const pixels = busy.reduce((sum, helper) => sum + helper.task!.pixels, task.pixels);
      if (task.isRetry || busy.some(helper => helper.task!.isRetry) || busy.length >= MAX_WORKERS || pixels > MAX_PIXELS) return;
    }
    if (task.isRetry) for (const helper of helpers) close(helper);
    waiting.shift();
    let helper = [...helpers].find(helper => !helper.task);
    if (helper) {
      clearTimeout(helper.timer);
      helper.task = task;
      send(helper);
      continue;
    }
    try {
      helper = openHelper(task.engine);
      helper.task = task;
    } catch (e) {
      isUnavailable = true;
      for (const other of [task, ...waiting.splice(0)]) other.reject(new WorkerUnavailable(String(e)));
    }
  }
}

/** @throws A {@link WorkerUnavailable} if the page has to convert the pictures itself. */
export async function convertInWorker (engine: WebAssembly.Module, job: PictureJob): Promise<FileData> {
  if (isUnavailable) throw new WorkerUnavailable("There are no workers.");
  return new Promise((resolve, reject) => {
    waiting.push({ engine, job, pixels: estimatePixels(job), isRetry: false, resolve, reject });
    startNext();
  });
}

/** Stops the conversions of these files at once, or all of them. */
export function cancelJobs (files?: FileData[]) {
  const isMeant = (task: Task | null) => !!task && (!files || task.job.files.some(file => files.includes(file)));
  const stopped = waiting.filter(isMeant);
  for (const task of stopped) waiting.splice(waiting.indexOf(task), 1);
  for (const helper of [...helpers]) {
    if (!isMeant(helper.task)) continue;
    stopped.push(helper.task!);
    close(helper);
  }
  for (const task of stopped) task.reject(new Error("Cancelled"));
  startNext();
}
