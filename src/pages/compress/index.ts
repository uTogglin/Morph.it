import "./compress.css";
import type { Page } from "../../app/shell.ts";
import { addFiles } from "./compress.ts";

// The table stays as it is when another page is opened, and so does work that is going on
export const page: Page = { addFiles };
