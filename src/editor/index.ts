// ── Editor module public API ───────────────────────────────────────────────────

export type {
  Project,
  Track,
  TrackKind,
  Clip,
  AdjustmentClip,
  Effect,
  EffectKind,
  EffectParams,
  ColorCorrectParams,
  LutParams,
  BlurParams,
  SharpenParams,
  VignetteParams,
  TransformParams,
  InterpolationType,
  Keyframe,
  KeyframeTrack,
} from './types.ts';

export {
  createProject,
  createTrack,
  createClip,
  createAdjustmentTrack,
  createAdjustmentClip,
  createColorCorrectEffect,
  createBlurEffect,
  createSharpenEffect,
  createVignetteEffect,
  createTransformEffect,
  clipActiveAt,
  clipSourceTime,
  clipTimelineDuration,
  adjustmentClipActiveAt,
  recomputeDuration,
  cloneProject,
} from './types.ts';

export { EffectChain } from './EffectChain.ts';

export {
  evaluateTrack,
  evaluateEffectParam,
  addKeyframe,
  removeKeyframe,
} from './KeyframeEngine.ts';

export type { FrameCallback } from './ClipDecoder.ts';
export { ClipDecoder, ClipDecoderPool } from './ClipDecoder.ts';

export type { TrackAudioConfig, EQBand } from './AudioMixer.ts';
export { AudioMixer } from './AudioMixer.ts';

export type { EngineState, PlaybackEngineOptions } from './PlaybackEngine.ts';
export { PlaybackEngine, computeTimelineDuration } from './PlaybackEngine.ts';

export type { TimelineState, TimelineCallbacks } from './TimelineController.ts';
export { TimelineController, TRACK_HEADER_WIDTH, RULER_HEIGHT, TRACK_HEIGHT } from './TimelineController.ts';

export { TimelineRenderer } from './TimelineRenderer.ts';

export type { ParsedLut } from './LutParser.ts';
export { parseCubeLut, loadCubeLutFile } from './LutParser.ts';

export type { PanelChangeCallback } from './ColorGradingPanel.ts';
export { ColorGradingPanel } from './ColorGradingPanel.ts';

// Exporter.ts and MediaFile.ts pull in mediabunny, so they are only imported when needed
export type { ExportOptions, ExportResult } from './Exporter.ts';
export { openExportDialog } from './ExportDialog.ts';

export { WaveformCache }   from './WaveformCache.ts';
export { ThumbnailCache } from './ThumbnailCache.ts';

export type { AudioPanelChangeCallback } from './AudioTrackPanel.ts';
export { AudioTrackPanel } from './AudioTrackPanel.ts';

export { GraphEditorPanel } from './GraphEditorPanel.ts';

export type { TextClip, TextClipStyle } from './TextClip.ts';
export {
  createTextClip,
  createTextTrack,
  textClipActiveAt,
  evaluateTextProp,
} from './TextClip.ts';

export { TextRenderer } from './TextRenderer.ts';

export type { FontEntry } from './FontPicker.ts';
export { fetchFontsourceList, loadFontsourceFont } from './FontPicker.ts';

export type { TextPreset } from './TextPresets.ts';
export { applyTextPreset, TEXT_PRESETS } from './TextPresets.ts';

export { TextInspectorPanel } from './TextInspectorPanel.ts';
export { TextEditOverlay } from './TextEditOverlay.ts';
