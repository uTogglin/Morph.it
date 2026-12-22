/** Settings for turning a picture into an SVG */

export type SvgTraceMode = "auto" | "bw" | "flat" | "photo";

export interface SvgTraceOptions {
  mode: SvgTraceMode;
  /** Make a smaller file by simplifying the shapes */
  optimize: boolean;
}

export const SVG_TRACE_MODES: { value: SvgTraceMode; label: string; hint: string }[] = [
  { value: "auto", label: "Auto", hint: "Picks the style that suits each picture." },
  { value: "bw", label: "Black & white", hint: "Best for line drawings, scans and signatures." },
  { value: "flat", label: "Flat colors", hint: "Best for logos, icons and drawings." },
  { value: "photo", label: "Photo", hint: "Best for photos and soft gradients. Makes bigger files." }
];

export const SVG_TRACE_DEFAULTS: SvgTraceOptions = { mode: "auto", optimize: true };

const STORAGE_KEY = "convert-svg-trace";
let current: SvgTraceOptions | null = null;

export function getSvgTraceOptions (): SvgTraceOptions {
  if (current) return { ...current };
  current = { ...SVG_TRACE_DEFAULTS };
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}");
    if (SVG_TRACE_MODES.some(m => m.value === saved.mode)) current.mode = saved.mode;
    if (typeof saved.optimize === "boolean") current.optimize = saved.optimize;
  } catch {}
  return { ...current };
}

export function setSvgTraceOptions (changes: Partial<SvgTraceOptions>) {
  current = { ...getSvgTraceOptions(), ...changes };
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(current)); } catch {}
}

// Embroidery files hold few thread colours
const STITCHED = ["dst", "pes", "exp", "jef"];
let target: { mime: string; format: string } | undefined;

/** Tells the tracer what the conversion ends in. The SVG may be only a step on the way. */
export function setSvgTraceTarget (format: { mime: string; format: string }) {
  target = format;
}

/** The settings for the current conversion. The user's choices count only where they are shown. */
export function getSvgTraceJob (): { options: SvgTraceOptions; simple: boolean } {
  const final = !target || target.mime === "image/svg+xml";
  return { options: final ? getSvgTraceOptions() : { ...SVG_TRACE_DEFAULTS }, simple: !!target && STITCHED.includes(target.format) };
}

/** Whether these settings matter for a conversion */
export function usesSvgTrace (inputMime: string, outputMime: string): boolean {
  return outputMime === "image/svg+xml" && inputMime.startsWith("image/") && inputMime !== "image/svg+xml";
}
