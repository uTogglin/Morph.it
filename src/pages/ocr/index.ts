import "./legacy.css";
import type { Page } from "../../app/shell.ts";
import { initOcrTool } from "../../ocr-tool.ts";

const tool = initOcrTool();
const overlay = document.getElementById("ocr-tts-overlay");

export const page: Page = {
  hide: () => tool?.stopTts(),
  escape() {
    if (!overlay || overlay.classList.contains("hidden")) return false;
    tool?.stopTts();
    return true;
  },
};
