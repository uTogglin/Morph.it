// ── PresetNames ───────────────────────────────────────────────────────────────

import type { Effect } from './types.ts';
import { FILTERS, GRADES } from './Filters.ts';
import { motionPreset } from './MotionPresets.ts';
import { LAYOUTS } from './Layouts.ts';

const TOOL_NAMES: Record<string, string> = {
  anim: 'Animation', pan: 'Pan and Zoom', layout: 'Picture in Picture', filter: 'Filter', grade: 'Color',
};

/** The name of the preset that made an effect, e.g. "Animation: Hill", or null. */
export function presetName(effect: Effect): string | null {
  const [tool, id] = effect.tag?.split(':') ?? [];
  if (!tool || !(tool in TOOL_NAMES)) return null;
  const preset = tool === 'filter' ? FILTERS.find(p => p.id === id)
    : tool === 'grade' ? GRADES.find(p => p.id === id)
    : tool === 'layout' ? LAYOUTS.find(p => p.id === id)
    : motionPreset(tool as 'anim' | 'pan', id);
  return preset ? `${TOOL_NAMES[tool]}: ${preset.label}` : TOOL_NAMES[tool];
}
