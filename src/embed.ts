/** The start of embed.html: the converter alone, for a page that has it in a hidden frame (see app/embed-api.ts) */
import "./app/embed-api.ts";
import { requestPersistentStorage } from "./cached-fetch.ts";

void requestPersistentStorage();

// The frame is opened because a file is on its way: its code comes meanwhile, all at once instead of one import after
// another. The encoders in WebAssembly are fetched only when a file needs one.
for (const load of [
  () => import("./compress.ts"),
  () => import("./webcodecs-compress.ts"),
  () => import("./webcodecs-av1.ts"),
  () => import("./webcodecs-convert.ts"),
]) load().catch(() => { /* asked for again by the job, which reports it */ });
