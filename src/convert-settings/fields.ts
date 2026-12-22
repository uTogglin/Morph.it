/** What can be set for a format: a short row below the formats, and all of it on a page of its own. */
import type { FileFormat } from "../FormatHandler.ts";
import { settings as store } from "../settings/store.ts";
import { getSvgTraceOptions, setSvgTraceOptions, SVG_TRACE_MODES, usesSvgTrace } from "../svg-trace-options.ts";
import { icon } from "../ui/icons.ts";
import { choice, escapeHtml, html, switchButton } from "../ui/kit.ts";
import {
  AUDIO_CODECS, BROWSER_ONLY, SPEED_CODECS, audioBitratesFor, audioCodecOf, frameRatesFor, getSpec, isAnimationFromVideo,
  reconcile, sampleRatesFor, videoCodecOf, type Choice, type ConvertSettings, type SettingsSpec,
} from "./model.ts";
import { canWriteImage } from "./run.ts";

/** A conversion that has settings of its own */
export interface Target {
  /** Keeps the settings of a group of files apart from those of other groups */
  group: string;
  from: FileFormat | null;
  to: FileFormat;
  /** The format in short, for texts */
  name: string;
}

interface Saved { settings: ConvertSettings; ownSize: boolean; ownBitrate: boolean }
/** Kept until the page is closed */
const saved = new Map<string, Saved>();
const savedOf = ({ group, to }: Target): Saved => {
  const key = `${group}|${to.mime}|${to.format}`;
  if (!saved.has(key)) saved.set(key, { settings: {}, ownSize: false, ownBitrate: false });
  return saved.get(key)!;
};

const specOf = (t: Target) => getSpec(t.from, t.to, canWriteImage);
export const isTraced = (t: Target) => usesSvgTrace(t.from?.mime ?? "", t.to.mime);
export const hasSettings = (t: Target) => !!specOf(t);

const SIZES = [2160, 1440, 1080, 720, 480, 360, 240];
const LEVELS: Record<string, string> = { best: "Very high", high: "High", medium: "Medium", low: "Low, small file" };
const FITS = [["contain", "Show everything"], ["cover", "Crop the edges"], ["stretch", "Stretch"]] as const;

/** Codecs that this browser turned out to lack */
const missingCodecs = new Set<string>(BROWSER_ONLY);
let codecCheck: Promise<void> | undefined;
const checkCodecs = () => codecCheck ??= (async () => {
  if (typeof VideoEncoder === "undefined") return;
  const strings: Record<string, string> = { h265: "hev1.1.6.L93.B0", av1: "av01.0.05M.08" };
  await Promise.all(Object.entries(strings).map(async ([id, codec]) => {
    const { supported } = await VideoEncoder.isConfigSupported({ codec, width: 1280, height: 720, bitrate: 2e6 })
      .catch(() => ({ supported: false }));
    if (supported) missingCodecs.delete(id);
  }));
})();

/** Settings that this conversion knows. Others can be left from another kind of file, e.g. the frame rate of a GIF made from a video. */
function known(spec: SettingsSpec, s: ConvertSettings): ConvertSettings {
  const keys = new Set<string>(["width", "height", "shortSide", "fit",
    ...(spec.quality ? ["quality"] : []), ...(spec.colors ? ["colors"] : []), ...(spec.metadata ? ["metadata"] : []),
    ...(spec.frameRates ? ["frameRate"] : []), ...(spec.kind === "video" ? ["videoCodec", "videoLevel", "videoBitrate", "speed"] : []),
    ...(spec.audio ? ["audioCodec", "audioBitrate", "sampleRate", "channels"] : [])]);
  return Object.fromEntries(Object.entries(s).filter(([key]) => keys.has(key)));
}

const countOf = (s: ConvertSettings) => [s.width || s.height || s.shortSide, s.quality, s.colors, s.metadata, s.videoCodec,
  s.videoLevel || s.videoBitrate, s.frameRate, s.speed, s.audioCodec, s.audioBitrate, s.sampleRate, s.channels].filter(Boolean).length;

/** The settings for a conversion that starts now, or null if everything is automatic */
export function settingsFor(target: Target, removesBackground: boolean): ConvertSettings | null {
  const spec = specOf(target);
  if (!spec) return null;
  const s = known(spec, savedOf(target).settings), count = countOf(s);
  // Privacy mode removes metadata anyway
  if (count === 0 || (store.privacy && s.metadata && count === 1)) return null;
  const afterCutout = removesBackground && spec.kind === "image" && !isAnimationFromVideo(target.from, target.to);
  return { ...s, ...(afterCutout ? { afterCutout } : {}) };
}

/** Changes settings, and says in words what else had to change */
function change(target: Target, spec: SettingsSpec, values: ConvertSettings): string {
  const mine = savedOf(target);
  const result = reconcile(spec, target.to, { ...known(spec, mine.settings), ...values });
  mine.settings = Object.fromEntries(Object.entries(result.settings).filter(([, v]) => v !== undefined));
  const slow = mine.settings.speed === "balanced" || mine.settings.speed === "slow" ? ["This speed can take many times longer."] : [];
  return [...result.notes, ...slow].join(" ");
}

// ── Parts of both ──

function qualityOf(target: Target, spec: SettingsSpec, say: (text: string) => void) {
  const el = html(`<div class="knob"><h3>Quality<output></output></h3>
    <input class="scale" type="range" min="1" max="100" aria-label="Quality"></div>`);
  const input = el.querySelector("input")!, output = el.querySelector("output")!;
  const sync = () => {
    const { quality } = savedOf(target).settings;
    input.value = String(quality ?? 80);
    output.textContent = quality ? String(quality) : "Automatic";
    output.classList.toggle("auto", !quality);
    input.setAttribute("aria-valuetext", output.textContent);
    el.classList.toggle("auto", !quality);
  };
  input.addEventListener("input", () => { say(change(target, spec, { quality: Number(input.value) })); sync(); });
  sync();
  return { el, sync };
}

function detailsOf(target: Target, spec: SettingsSpec, say: (text: string) => void) {
  const el = html(`<div class="details"><h3>Place, date, camera</h3></div>`);
  if (store.privacy) {
    el.append(html(`<p class="q">Removed, privacy mode is on</p>`));
    return { el, sync() {} };
  }
  const row = html(`<div class="pick2" role="group" aria-label="Place, date, camera">${[["", "Auto"], ["keep", "Keep"], ["remove", "Remove"]]
    .map(([v, name]) => `<button type="button" data-v="${v}">${name}</button>`).join("")}</div>`);
  const sync = () => { for (const b of row.children as HTMLCollectionOf<HTMLElement>) b.setAttribute("aria-pressed", String(b.dataset.v === (savedOf(target).settings.metadata ?? ""))); };
  row.addEventListener("click", e => {
    const b = (e.target as HTMLElement).closest("button");
    if (b) { say(change(target, spec, { metadata: (b.dataset.v || undefined) as ConvertSettings["metadata"] })); sync(); }
  });
  sync();
  el.append(row);
  return { el, sync };
}

function traceOptions(): HTMLElement {
  const { mode, optimize } = getSvgTraceOptions();
  const el = html(`<div class="opts tr"><h3>How to draw the picture</h3></div>`);
  el.append(choice({ label: "How to draw the picture", value: mode, options: SVG_TRACE_MODES.map(m => [m.value, m.label, m.hint] as const),
    onChange: value => setSvgTraceOptions({ mode: value }) }).el);
  const row = html(`<div class="st-row"><label for="cv-lean">Simpler shapes for a smaller file</label></div>`);
  const lean = switchButton({ label: "Simpler shapes for a smaller file", value: optimize, onChange: on => setSvgTraceOptions({ optimize: on }) });
  lean.el.id = "cv-lean";
  row.append(lean.el);
  el.append(row);
  return el;
}

/** The row below the formats. Values that need more room open the settings at that field. */
export function shortOptions(target: Target, open: (field: string) => void): HTMLElement {
  if (isTraced(target)) return traceOptions();
  const spec = specOf(target);
  if (!spec) return html(`<div class="opts plain"><p class="q">${escapeHtml(target.name)} has nothing to set.</p></div>`);
  const s = known(spec, savedOf(target).settings);
  const value = (label: string, text: string, field: string) => {
    const el = html(`<div><h3>${label}</h3><button type="button" class="v" aria-label="${label}: ${escapeHtml(text)}">${escapeHtml(text)} ${icon("chev")}</button></div>`);
    el.querySelector("button")!.addEventListener("click", () => open(field));
    return el;
  };
  const size = s.width || s.height ? `${s.width ?? "Auto"} × ${s.height ?? "auto"}` : s.shortSide ? `${s.shortSide}p` : "Original";
  const kbps = (n?: number) => n ? `${n} kbps` : "Automatic";
  const row = html(`<div class="opts"></div>`);
  if (spec.kind === "image") {
    row.append(value("Size", size, spec.presets ? "size" : "width"));
    if (spec.quality) row.append(qualityOf(target, spec, () => {}).el);
    else if (spec.colors) row.append(value("Colours", s.colors ? `At most ${s.colors}` : "All of them", "colors"));
    if (spec.frameRates) row.append(value("Frames per second", String(s.frameRate ?? "Automatic"), "frameRate"));
    if (spec.metadata) row.append(detailsOf(target, spec, () => {}).el);
    row.classList.toggle("three", !(spec.quality && spec.metadata));
  } else {
    row.classList.add("three");
    if (spec.kind === "video") {
      row.append(value("Size", size, "size"),
        value("Quality", s.videoBitrate ? kbps(s.videoBitrate) : s.videoLevel ? LEVELS[s.videoLevel].split(",")[0] : "Automatic", "level"),
        value("Sound", s.audioBitrate ? kbps(s.audioBitrate) : s.audioCodec ? AUDIO_CODECS[s.audioCodec] : "Automatic", spec.audioCodecs?.length ? "audioCodec" : "audioBitrate"));
    } else {
      const rates = audioBitratesFor(audioCodecOf(spec, s), s);
      if (rates.length) row.append(value("Quality", kbps(s.audioBitrate), "audioBitrate"));
      else if (spec.audioCodecs?.length) row.append(value(spec.audioCodecLabel ?? "Sound type", s.audioCodec ? AUDIO_CODECS[s.audioCodec] : "Automatic", "audioCodec"));
      row.append(value("Sample rate", s.sampleRate ? `${s.sampleRate / 1000} kHz` : "Automatic", "sampleRate"),
        value("Channels", { 1: "Mono", 2: "Stereo" }[s.channels ?? 0] ?? "Automatic", "channels"));
    }
  }
  return row;
}

/** Everything that can be set. `focus` puts the keyboard into a field. */
export function allSettings(target: Target): { el: HTMLElement; focus: (field: string) => void } | null {
  const spec = specOf(target);
  if (!spec) return null;
  const mine = savedOf(target);
  const get = () => known(spec, mine.settings);
  const syncs: (() => void)[] = [];
  const el = html(`<div class="all-set"></div>`);
  const status = html(`<p class="q" role="status"></p>`);
  const say = (text: string) => { status.textContent = text; };
  const sync = () => { for (const one of syncs) one(); };
  const set = (values: ConvertSettings) => { say(change(target, spec, values)); sync(); };

  function field(grid: HTMLElement, id: string, label: string, control: HTMLElement, isShown?: () => boolean) {
    const box = html(`<div class="fld"><label for="cs-${id}">${escapeHtml(label)}</label></div>`);
    box.append(control);
    grid.append(box);
    if (isShown) syncs.push(() => { box.hidden = !isShown(); });
  }
  function select(grid: HTMLElement, id: string, label: string, choices: () => Choice[], value: () => string | number | undefined,
    onChange: (value: string) => void, isShown?: () => boolean) {
    const box = html(`<div class="st-sel"><select id="cs-${id}"></select>${icon("chev")}</div>`), input = box.querySelector("select")!;
    let shown = "";
    syncs.push(() => {
      const list = [{ id: "", label: "Automatic" }, ...choices()], key = JSON.stringify(list) + missingCodecs.size;
      if (key !== shown) {
        shown = key;
        input.replaceChildren(...list.map(({ id, label }) => {
          const isMissing = missingCodecs.has(id), option = new Option(isMissing ? `${label} (not in this browser)` : label, id);
          option.disabled = isMissing;
          return option;
        }));
      }
      input.value = String(value() ?? "");
    });
    input.addEventListener("change", () => onChange(input.value));
    field(grid, id, label, box, isShown);
  }
  function number(grid: HTMLElement, id: string, label: string, key: "width" | "height" | "videoBitrate", unit: string, max: number, empty: () => string, isShown?: () => boolean) {
    const box = html(`<div class="st-wh one"><label><input id="cs-${id}" type="text" inputmode="numeric" maxlength="5" autocomplete="off"><span>${unit}</span></label></div>`);
    const input = box.querySelector("input")!;
    input.setAttribute("aria-label", `${label}, up to ${max}`);
    syncs.push(() => { input.value = String(get()[key] ?? ""); input.placeholder = empty(); });
    input.addEventListener("input", () => { input.value = input.value.replace(/\D/g, ""); });
    input.addEventListener("change", () => {
      const value = Number(input.value);
      set({ [key]: value ? value : undefined, ...(key === "videoBitrate" ? { videoLevel: undefined } : {}) });
    });
    field(grid, id, label, box, isShown);
  }
  const numbers = (list: number[], label: (n: number) => string): Choice[] => list.map(n => ({ id: String(n), label: label(n) }));
  const toNumber = (value: string) => value ? Number(value) : undefined;

  function size(grid: HTMLElement) {
    const isFree = () => !spec!.presets || mine.ownSize;
    if (spec!.presets) select(grid, "size", "Size",
      () => [...numbers(SIZES, n => `${n}p${n === 2160 ? " (4K)" : ""}`), { id: "own", label: "Your own size" }],
      () => mine.ownSize ? "own" : get().shortSide,
      value => {
        mine.ownSize = value === "own";
        set({ shortSide: mine.ownSize ? undefined : toNumber(value), width: undefined, height: undefined });
      });
    return () => {
      const max = spec!.maxSize ?? 16384;
      number(grid, "width", "Width", "width", "px", max, () => get().height ? "Follows" : "Same", isFree);
      number(grid, "height", "Height", "height", "px", max, () => get().width ? "Follows" : "Same", isFree);
      const box = html(`<div class="fld wide"><h3>If the shape is different<span>Fill in both sides to choose</span></h3></div>`);
      const fit = choice({ label: "If the shape is different", options: FITS, value: "contain", onChange: value => set({ fit: value }) });
      box.append(fit.el);
      grid.append(box);
      syncs.push(() => {
        const s = get(), isOff = !s.width || !s.height;
        box.hidden = !isFree();
        box.querySelector("span")!.hidden = !isOff;
        fit.disable(isOff);
        fit.set((isOff ? "" : s.fit ?? "contain") as typeof FITS[number][0]);
      });
    };
  }
  const frameRate = (grid: HTMLElement) => select(grid, "frameRate", "Frames per second",
    () => numbers(frameRatesFor(spec, videoCodecOf(spec, get())), String), () => get().frameRate, v => set({ frameRate: toNumber(v) }));

  if (spec.kind === "image") {
    const grid = html(`<div class="grid two"></div>`);
    size(grid)();
    if (spec.quality) {
      const quality = qualityOf(target, spec, say);
      quality.el.classList.add("fld", "wide");
      quality.el.querySelector("input")!.id = "cs-quality";
      grid.append(quality.el);
      syncs.push(quality.sync);
    }
    if (spec.colors) select(grid, "colors", "Colours", () => numbers([256, 128, 64, 32, 16, 8, 4, 2], n => `At most ${n}`), () => get().colors, v => set({ colors: toNumber(v) }));
    if (spec.frameRates) frameRate(grid);
    if (spec.metadata) {
      const details = detailsOf(target, spec, say);
      details.el.classList.add("fld");
      grid.append(details.el);
      syncs.push(details.sync);
    }
    el.append(grid);
  }
  if (spec.kind === "video") {
    const grid = html(`<div class="grid three"></div>`);
    const addSides = size(grid);
    if (spec.videoCodecs?.length) select(grid, "videoCodec", "Video type", () => spec.videoCodecs!, () => get().videoCodec, v => set({ videoCodec: v || undefined }));
    select(grid, "level", "Quality", () => [...Object.entries(LEVELS).map(([id, label]) => ({ id, label })), { id: "bitrate", label: "Set a bitrate" }],
      () => mine.ownBitrate ? "bitrate" : get().videoLevel,
      value => {
        mine.ownBitrate = value === "bitrate";
        set({ videoBitrate: undefined, videoLevel: mine.ownBitrate ? undefined : (value || undefined) as ConvertSettings["videoLevel"] });
      });
    number(grid, "videoBitrate", "Bitrate", "videoBitrate", "kbps", 50000, () => "Auto", () => mine.ownBitrate);
    addSides();
    frameRate(grid);
    select(grid, "speed", "Speed", () => [{ id: "fast", label: "Fast" }, { id: "balanced", label: "Balanced" }, { id: "slow", label: "Slow, smaller file" }],
      () => get().speed, v => set({ speed: (v || undefined) as ConvertSettings["speed"] }), () => SPEED_CODECS.has(videoCodecOf(spec, get())));
    el.append(html("<h2>Picture</h2>"), grid);
    void checkCodecs().then(sync);
  }
  if (spec.audio) {
    const isVideo = spec.kind === "video", grid = html(`<div class="grid ${isVideo ? "three" : "two"}"></div>`);
    if (spec.audioCodecs?.length) select(grid, "audioCodec", spec.audioCodecLabel ?? "Sound type", () => spec.audioCodecs!, () => get().audioCodec, v => set({ audioCodec: v || undefined }));
    const rates = () => audioBitratesFor(audioCodecOf(spec, get()), get());
    select(grid, "audioBitrate", isVideo ? "Sound quality" : "Quality", () => numbers(rates(), n => `${n} kbps`), () => get().audioBitrate,
      v => set({ audioBitrate: toNumber(v) }), () => rates().length > 0);
    select(grid, "sampleRate", "Sample rate", () => numbers(sampleRatesFor(audioCodecOf(spec, get()), target.to), n => `${n / 1000} kHz`),
      () => get().sampleRate, v => set({ sampleRate: toNumber(v) }));
    select(grid, "channels", "Channels", () => [{ id: "1", label: "Mono" }, { id: "2", label: "Stereo" }], () => get().channels, v => set({ channels: toNumber(v) }));
    if (isVideo) el.append(html("<h2>Sound</h2>"));
    el.append(grid);
  }

  const foot = html(`<div class="setf"><button type="button" class="st-all">${icon("undo")}Put all back to standard</button></div>`);
  foot.append(status);
  foot.querySelector("button")!.addEventListener("click", () => {
    mine.ownSize = mine.ownBitrate = false;
    mine.settings = {};
    sync();
    say("Everything is back to standard.");
  });
  el.append(foot);
  sync();
  return { el, focus: id => el.querySelector<HTMLElement>(`#cs-${id}`)?.focus() };
}
