/** The settings button and panel on the Convert page. Closed and all on Auto until someone wants more. */
import "./panel.css";
import type { FileFormat } from "../FormatHandler.ts";
import {
  BROWSER_ONLY, SPEED_CODECS, audioBitratesFor, audioCodecOf, frameRatesFor, getSpec, isAnimationFromVideo,
  reconcile, sampleRatesFor, videoCodecOf, type Choice, type ConvertSettings, type SettingsSpec,
} from "./model.ts";
import { canWriteImage } from "./run.ts";

interface PanelOptions {
  inputList: HTMLElement;
  outputList: HTMLElement;
  /** The panel goes in front of this */
  convertButton: HTMLElement;
  /** What the `format-index` of the list buttons points to */
  allOptions: { format: FileFormat }[];
}

const AUTO: Choice = { id: "", label: "Auto" };
const SIZE_PRESETS = [2160, 1440, 1080, 720, 480, 360, 240];
const LEVELS: Choice[] = [
  { id: "best", label: "Very high" }, { id: "high", label: "High" },
  { id: "medium", label: "Medium" }, { id: "low", label: "Low, small file" },
];

/** Codecs that this browser turned out to lack */
const missingCodecs = new Set<string>(BROWSER_ONLY);
async function checkCodecs() {
  if (typeof VideoEncoder === "undefined") return;
  const strings: Record<string, string> = { h265: "hev1.1.6.L93.B0", av1: "av01.0.05M.08" };
  await Promise.all(Object.entries(strings).map(async ([id, codec]) => {
    const { supported } = await VideoEncoder.isConfigSupported({ codec, width: 1280, height: 720, bitrate: 2e6 })
      .catch(() => ({ supported: false }));
    if (supported) missingCodecs.delete(id);
  }));
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}

const isPrivate = () => {
  try { return localStorage.getItem("convert-privacy") === "true"; } catch { return false; }
};

export function initConvertSettings({ inputList, outputList, convertButton, allOptions }: PanelOptions) {
  /** Kept per output format until the page is closed, so a group of files can't get another group's settings */
  const saved = new Map<string, ConvertSettings>();
  let from: FileFormat | null = null, to: FileFormat | null = null;
  let spec: SettingsSpec | null = null;
  let settings: ConvertSettings = {};
  /** Choices that show more fields, before those are filled in */
  let customSize = false, customBitrate = false;
  let syncFields: (() => void)[] = [];
  let checkedCodecs = false;

  const toggle = element("button");
  toggle.id = "convert-settings-toggle";
  toggle.type = "button";
  toggle.hidden = true;
  toggle.setAttribute("aria-expanded", "false");
  toggle.setAttribute("aria-controls", "convert-settings");
  toggle.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/></svg>`;
  const toggleText = element("span");
  const badge = element("span", "cs-badge");
  toggle.append(toggleText, badge);

  const panel = element("section");
  panel.id = "convert-settings";
  panel.hidden = true;
  const title = element("h3");
  title.id = "convert-settings-title";
  panel.setAttribute("aria-labelledby", title.id);
  const reset = element("button", "cs-reset", "Reset to Auto");
  reset.type = "button";
  const close = element("button", "cs-close", "\u00d7");
  close.type = "button";
  close.setAttribute("aria-label", "Close settings");
  const head = element("div", "cs-head");
  head.append(title, reset, close);
  const body = element("div", "cs-body");
  const notes = element("p", "cs-notes");
  notes.setAttribute("role", "status");
  panel.append(head, body, notes);
  convertButton.before(toggle, panel);

  function countChanges(): number {
    const s = settings;
    return [s.width || s.height || s.shortSide, s.quality, s.colors, s.metadata, s.videoCodec, s.videoLevel || s.videoBitrate,
      s.frameRate, s.speed, s.audioCodec, s.audioBitrate, s.sampleRate, s.channels].filter(Boolean).length;
  }

  function sync() {
    const count = countChanges();
    badge.hidden = count === 0;
    badge.textContent = String(count);
    badge.setAttribute("aria-label", `, ${count} changed`);
    toggle.classList.toggle("changed", count > 0);
    reset.disabled = count === 0;
    for (const syncField of syncFields) syncField();
  }

  function change(values: ConvertSettings) {
    if (!spec || !to) return;
    const result = reconcile(spec, to, { ...settings, ...values });
    settings = Object.fromEntries(Object.entries(result.settings).filter(([, v]) => v !== undefined));
    saved.set(`${to.mime}|${to.format}`, settings);
    const hints = [...result.notes];
    if (settings.speed === "balanced" || settings.speed === "slow") {
      hints.push("This speed can take many times longer, because it can't use your browser's fast encoder.");
    }
    notes.textContent = hints.join(" ");
    sync();
  }

  // ── Fields ──

  function addField(parent: HTMLElement, label: string, control: HTMLElement, isShown: () => boolean = () => true) {
    const field = element("label", "cs-field");
    field.append(element("span", "", label), control);
    parent.append(field);
    syncFields.push(() => { field.hidden = !isShown(); });
  }

  function addSelect(
    parent: HTMLElement, label: string, getChoices: () => Choice[], getValue: () => string | number | undefined,
    onChange: (value: string) => void, isShown?: () => boolean, isLocked?: () => boolean
  ) {
    const select = element("select", "sm-select");
    let shown = "";
    syncFields.push(() => {
      const choices = [AUTO, ...getChoices()];
      const key = JSON.stringify(choices) + missingCodecs.size;
      if (key !== shown) {
        shown = key;
        select.replaceChildren(...choices.map(({ id, label }) => {
          const isMissing = missingCodecs.has(id);
          const option = new Option(isMissing ? `${label} (not in this browser)` : label, id);
          option.disabled = isMissing;
          return option;
        }));
      }
      select.value = String(getValue() ?? "");
      select.disabled = isLocked?.() ?? false;
    });
    select.addEventListener("change", () => onChange(select.value));
    addField(parent, label, select, isShown);
    return select;
  }

  function addNumber(parent: HTMLElement, label: string, key: "width" | "height" | "quality" | "videoBitrate", max: number, isShown?: () => boolean) {
    const input = element("input", "cs-number");
    input.type = "number";
    input.inputMode = "numeric";
    input.min = "1";
    input.max = String(max);
    input.placeholder = "Auto";
    syncFields.push(() => { input.value = String(settings[key] ?? ""); });
    input.addEventListener("change", () => {
      const value = Math.round(Number(input.value));
      const isSet = input.value !== "" && Number.isFinite(value);
      change({ [key]: isSet ? value : undefined, ...(key === "videoBitrate" ? { videoLevel: undefined } : {}) });
    });
    addField(parent, label, input, isShown);
    return input;
  }

  const toChoices = (numbers: number[], label: (n: number) => string): Choice[] => numbers.map(n => ({ id: String(n), label: label(n) }));
  const toNumber = (value: string) => value ? Number(value) : undefined;

  function addSize(parent: HTMLElement, s: SettingsSpec) {
    const isFree = () => !s.presets || customSize;
    if (s.presets) {
      addSelect(parent, "Size",
        () => [...toChoices(SIZE_PRESETS, n => `${n}p${n === 2160 ? " (4K)" : ""}`), { id: "custom", label: "Custom\u2026" }],
        () => customSize ? "custom" : settings.shortSide,
        value => {
          customSize = value === "custom";
          change({ shortSide: customSize ? undefined : toNumber(value), width: undefined, height: undefined });
        });
    }
    addNumber(parent, "Width (pixels)", "width", s.maxSize ?? 16384, isFree);
    addNumber(parent, "Height (pixels)", "height", s.maxSize ?? 16384, isFree);
    // Has no Auto of its own: it only matters once both sizes are set
    const fit = element("select", "sm-select");
    fit.append(new Option("Fit (show all)", "contain"), new Option("Fill (crop edges)", "cover"), new Option("Stretch", "stretch"));
    fit.addEventListener("change", () => change({ fit: fit.value as ConvertSettings["fit"] }));
    syncFields.push(() => {
      fit.value = settings.fit ?? "contain";
      fit.disabled = !settings.width || !settings.height;
      fit.title = fit.disabled ? "Set both width and height to choose this" : "";
    });
    addField(parent, "If the shape differs", fit, isFree);
  }

  function addFrameRate(parent: HTMLElement, s: SettingsSpec) {
    addSelect(parent, "Frames per second", () => toChoices(frameRatesFor(s, videoCodecOf(s, settings)), String),
      () => settings.frameRate, v => change({ frameRate: toNumber(v) }));
  }

  function build(s: SettingsSpec, to: FileFormat) {
    body.replaceChildren();
    notes.textContent = "";
    syncFields = [];
    const addGroup = (name: string) => {
      const group = element("div", "cs-group");
      group.setAttribute("role", "group");
      group.setAttribute("aria-label", name);
      if (s.kind === "video") group.append(element("h4", "", name));
      const grid = element("div", "cs-grid");
      group.append(grid);
      body.append(group);
      return grid;
    };

    if (s.kind === "image") {
      const grid = addGroup("Picture");
      addSize(grid, s);
      if (s.quality) addNumber(grid, "Quality (1\u2013100)", "quality", 100);
      if (s.colors) {
        addSelect(grid, "Colors", () => toChoices([256, 128, 64, 32, 16, 8, 4, 2], n => `At most ${n}`),
          () => settings.colors, v => change({ colors: toNumber(v) }));
      }
      if (s.frameRates) addFrameRate(grid, s);
      if (s.metadata) {
        addSelect(grid, "Camera info and location",
          () => [{ id: "keep", label: "Keep" }, { id: "remove", label: isPrivate() ? "Remove (privacy mode is on)" : "Remove" }],
          () => isPrivate() ? "remove" : settings.metadata,
          v => change({ metadata: (v || undefined) as ConvertSettings["metadata"] }), undefined, isPrivate);
      }
    }
    if (s.kind === "video") {
      const grid = addGroup("Video");
      addSize(grid, s);
      if (s.videoCodecs?.length) {
        addSelect(grid, "Video codec", () => s.videoCodecs!, () => settings.videoCodec, v => change({ videoCodec: v || undefined }));
      }
      addSelect(grid, "Video quality", () => [...LEVELS, { id: "bitrate", label: "Set bitrate\u2026" }],
        () => customBitrate ? "bitrate" : settings.videoLevel,
        value => {
          customBitrate = value === "bitrate";
          change({ videoBitrate: undefined, videoLevel: customBitrate ? undefined : (value || undefined) as ConvertSettings["videoLevel"] });
        });
      addNumber(grid, "Video bitrate (kbps)", "videoBitrate", 50000, () => customBitrate);
      addFrameRate(grid, s);
      addSelect(grid, "Encoding speed",
        () => [{ id: "fast", label: "Fast" }, { id: "balanced", label: "Balanced" }, { id: "slow", label: "Slow, smaller file" }],
        () => settings.speed, v => change({ speed: (v || undefined) as ConvertSettings["speed"] }),
        () => SPEED_CODECS.has(videoCodecOf(s, settings)));
    }
    if (s.audio) {
      const grid = addGroup("Sound");
      if (s.audioCodecs?.length) {
        addSelect(grid, s.audioCodecLabel ?? (s.kind === "video" ? "Sound codec" : "Codec"), () => s.audioCodecs!,
          () => settings.audioCodec, v => change({ audioCodec: v || undefined }));
      }
      const getBitrates = () => audioBitratesFor(audioCodecOf(s, settings), settings);
      addSelect(grid, s.kind === "video" ? "Sound bitrate" : "Bitrate", () => toChoices(getBitrates(), n => `${n} kbps`),
        () => settings.audioBitrate, v => change({ audioBitrate: toNumber(v) }), () => getBitrates().length > 0);
      addSelect(grid, "Sample rate", () => toChoices(sampleRatesFor(audioCodecOf(s, settings), to), n => `${n / 1000} kHz`),
        () => settings.sampleRate, v => change({ sampleRate: toNumber(v) }));
      addSelect(grid, "Channels", () => [{ id: "1", label: "Mono" }, { id: "2", label: "Stereo" }],
        () => settings.channels, v => change({ channels: toNumber(v) }));
    }
  }

  // ── Opening, closing and following the chosen formats ──

  function setOpen(open: boolean, focus = false) {
    if (open === !panel.hidden) return;
    panel.hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
    if (open) sync(); // privacy mode may have changed
    else if (focus) toggle.focus();
  }

  const getSelected = (list: HTMLElement) => {
    const index = list.querySelector(".selected")?.getAttribute("format-index");
    return index ? allOptions[Number(index)]?.format ?? null : null;
  };

  function update() {
    const newFrom = getSelected(inputList), newTo = getSelected(outputList);
    const newSpec = newTo && getSpec(newFrom, newTo, canWriteImage);
    const isSameTarget = to && newTo && to.mime === newTo.mime && to.format === newTo.format;
    const isSameSpec = isSameTarget && JSON.stringify(newSpec) === JSON.stringify(spec);
    from = newFrom;
    to = newTo;
    if (isSameSpec) return;
    spec = newSpec;
    toggle.hidden = !spec;
    document.body.classList.toggle("has-convert-settings", !!spec);
    if (!spec || !to) {
      setOpen(false);
      return;
    }
    const name = `${to.format.toUpperCase()} settings`;
    toggleText.textContent = title.textContent = name;
    settings = saved.get(`${to.mime}|${to.format}`) ?? {};
    customSize = !!(settings.width || settings.height);
    customBitrate = !!settings.videoBitrate;
    build(spec, to);
    // Settings that only exist for other inputs, e.g. the frame rate of a GIF made from a video
    const known: (keyof ConvertSettings)[] = ["width", "height", "shortSide", "fit",
      ...(spec.quality ? ["quality"] as const : []), ...(spec.colors ? ["colors"] as const : []),
      ...(spec.metadata ? ["metadata"] as const : []), ...(spec.frameRates ? ["frameRate"] as const : []),
      ...(spec.kind === "video" ? ["videoCodec", "videoLevel", "videoBitrate", "speed"] as const : []),
      ...(spec.audio ? ["audioCodec", "audioBitrate", "sampleRate", "channels"] as const : [])];
    settings = Object.fromEntries(Object.entries(settings).filter(([key]) => known.includes(key as keyof ConvertSettings)));
    if (spec.kind === "video" && !checkedCodecs) {
      checkedCodecs = true;
      void checkCodecs().then(sync);
    }
    sync();
  }

  toggle.addEventListener("click", () => setOpen(panel.hidden));
  close.addEventListener("click", () => setOpen(false, true));
  reset.addEventListener("click", () => {
    customSize = customBitrate = false;
    settings = {};
    change({});
    notes.textContent = "Everything is back on Auto.";
    panel.querySelector<HTMLElement>("select, input")?.focus();
  });
  panel.addEventListener("keydown", e => {
    if (e.key !== "Escape") return;
    e.stopPropagation();
    setOpen(false, true);
  });
  document.addEventListener("pointerdown", e => {
    if (!panel.hidden && e.target instanceof Node && !panel.contains(e.target) && !toggle.contains(e.target)) setOpen(false);
  });
  const observer = new MutationObserver(update);
  for (const list of [inputList, outputList]) {
    observer.observe(list, { subtree: true, childList: true, attributeFilter: ["class"] });
  }

  return {
    /** The settings for the conversion that starts now, or null if everything is on Auto */
    current (removesBackground: boolean): ConvertSettings | null {
      update();
      setOpen(false);
      if (!spec || !to || countChanges() === 0) return null;
      // Privacy mode removes metadata anyway
      if (isPrivate() && settings.metadata && countChanges() === 1) return null;
      const afterCutout = removesBackground && spec.kind === "image" && !isAnimationFromVideo(from, to);
      return { ...settings, ...(afterCutout ? { afterCutout } : {}) };
    },
  };
}
