import "./convert.css";
import type { Page } from "../../app/shell.ts";
import { addFiles, escape, showPage } from "./page.ts";

export const page: Page = {
  show: showPage,
  addFiles: files => void addFiles(files),
  escape,
};
