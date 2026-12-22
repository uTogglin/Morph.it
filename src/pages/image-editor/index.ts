import "./legacy.css";
import type { Page } from "../../app/shell.ts";
import { imageEditor, imgLoadFiles, imgResetState } from "./image-editor.ts";

export const page: Page = {
  hide: imgResetState,
  mayLeave: () => imageEditor.mayLeave(),
  addFiles: imgLoadFiles,
};
