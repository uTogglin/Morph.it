import "./image.css";
import type { Page } from "../../app/shell.ts";
import { addFiles, escape, onShow } from "./image.ts";

export const page: Page = { show: onShow, addFiles, escape };
