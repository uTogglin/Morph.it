import "./legacy.css";
import type { Page } from "../../app/shell.ts";
import { addFiles, compressResetState } from "./compress.ts";

export const page: Page = { hide: compressResetState, addFiles };
