import "../speech/legacy.css"; // it uses the tabs, the progress bar and the player from there
import "./legacy.css";
import type { Page } from "../../app/shell.ts";
import { initSummarizeTool } from "../../summarize-tool.ts";

initSummarizeTool();

export const page: Page = {};
