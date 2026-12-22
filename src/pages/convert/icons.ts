/** Icons only this page uses. {icon:name} in its html finds them too. */
import { iconsWith } from "../../ui/icons.ts";

export const icon = iconsWith({
  down: '<path d="M12 4v11M7 10.500l5 5 5-5M5 20h14"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V4H4v12h4"/>',
  ok: '<path d="M5 12.500l4.5 4.500L19 7"/>',
  warn: '<path d="M12 4l9 16H3zM12 10v5M12 17.200v.6"/>',
  file: '<path d="M6 3h8l5 5v13H6zM14 3v5h5"/>',
});
