/** Icons only this page uses. {icon:name} in its html finds them too. */
import { iconsWith } from "../../ui/icons.ts";

export const icon = iconsWith({
  mic: '<rect x="8.5" y="2.5" width="7" height="12" rx="3.5"/><path d="M5 11.500a7 7 0 0 0 14 0M12 18.500v3M8.5 21.500h7"/>',
  copy: '<rect x="8" y="8" width="12.5" height="12.5" rx="2"/><path d="M16 5V3.500H3.500V16H5"/>',
  down: '<path d="M12 3.500v12M7 11l5 5 5-5M4 20.500h16"/>',
  pause: '<path d="M7 4h3.500v16H7zM13.5 4H17v16h-3.500z" fill="currentColor" stroke="none"/>',
  b10: '<path d="M7.5 3.500L4 7l3.5 3.500M4 7h9.500a6.5 6.5 0 1 1-6.3 8.2"/>',
  f10: '<path d="M16.5 3.500L20 7l-3.5 3.500M20 7h-9.500a6.5 6.5 0 1 0 6.3 8.2"/>',
});
