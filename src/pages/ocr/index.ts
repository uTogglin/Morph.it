import "./ocr.css";
import type { Page } from "../../app/shell.ts";
import { addFiles, escape, hide } from "./ocr.ts";

export const page: Page = { addFiles, escape, hide };
