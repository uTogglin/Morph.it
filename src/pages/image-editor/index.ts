import "./image-editor.css";
import type { Page } from "../../app/shell.ts";
import { mayLeave, onHide, openFiles } from "./image-editor.ts";

export const page: Page = { hide: onHide, mayLeave, addFiles: openFiles };
