/** Icons only this page uses. {icon:name} in its html finds them too. */
import { iconsWith } from "../../ui/icons.ts";

export const icon = iconsWith({
  copy: '<rect x="8" y="8" width="12" height="13" rx="2"/><path d="M16 8V3H4v13h4"/>',
  down: '<path d="M12 4v12M7 11l5 5 5-5M4 20h16"/>',
  pause: '<path d="M7 4h3v16H7zM14 4h3v16h-3z" fill="currentColor"/>',
});
