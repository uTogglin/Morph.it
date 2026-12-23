import "./pdf.css";
import type { Page } from "../../app/shell.ts";
import { initPdfEditor } from "../../pdf-editor-tool.ts";

export const page: Page = initPdfEditor();
