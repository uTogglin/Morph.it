import "./legacy.css";
import type { Page } from "../../app/shell.ts";
import { showRecentFiles } from "../../app/recent.ts";
import { convertState } from "./state.ts";
import "./formats.ts";
import { addFiles } from "./files.ts";
import "./archive.ts";
import "./convert.ts";

export const page: Page = {
  show: () => showRecentFiles(convertState.allUploadedFiles.length === 0),
  addFiles: files => void addFiles(files),
};
