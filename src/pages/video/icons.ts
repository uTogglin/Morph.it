/** Icons only this page uses. {icon:name} in its html finds them too. */
import { iconsWith, type Icon } from "../../ui/icons.ts";

const OWN = {
  back: '<path d="M20 12H5M11 5l-7 7 7 7"/>',
  eye: '<path d="M2 12s4-6.500 10-6.500S22 12 22 12s-4 6.500-10 6.500S2 12 2 12z"/><circle cx="12" cy="12" r="2.8"/>',
  eyeoff: '<path d="M2 12s4-6.500 10-6.500S22 12 22 12s-4 6.500-10 6.500S2 12 2 12zM4 21L20 3"/>',
  mute: '<path d="M4 9v6h4l5 4V5L8 9zM17 9l5 6M22 9l-5 6"/>',
  flag: '<path d="M6 21V4h12l-3 4 3 4H6"/>',
  grip: '<path d="M9 6v.01M15 6v.01M9 12v.01M15 12v.01M9 18v.01M15 18v.01" stroke-width="2.6" stroke-linecap="round"/>',
  pop: '<path d="M10 5H4v14h16v-5M14 4h6v6M20 4l-8 8"/>',
  dia: '<path d="M12 4l8 8-8 8-8-8z"/>',
  ok: '<path d="M5 12.500l5 5L19.5 7"/>',
  drop: '<path d="M14 6l4 4M13 7l4 4-8.5 8.500L4 21l1.5-4.500zM15 9l2.5-4.500a2 2 0 0 1 3 3L16 10"/>',
  flipx: '<path d="M12 3v18M9 7L3 18h6zM15 7l6 11h-6z"/>',
  flipy: '<path d="M3 12h18M7 9L18 3v6zM7 15l11 6v-6z"/>',
  pause: '<path d="M7 4h3.500v16H7zM13.5 4H17v16h-3.500z" fill="currentColor"/>',
  more: '<path d="M5 12v.01M12 12v.01M19 12v.01" stroke-width="3" stroke-linecap="round"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V4H4v12h4"/>',
};

export type IconName = Icon | keyof typeof OWN;
export const icon = iconsWith(OWN);
