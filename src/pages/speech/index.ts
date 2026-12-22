import "./legacy.css";
import type { Page } from "../../app/shell.ts";
import { initSpeechTool } from "../../speech-tool.ts";

const tool = initSpeechTool();
const overlay = document.getElementById("speech-tts-overlay");

export const page: Page = {
  hide: () => tool?.stopTts(),
  escape() {
    if (!overlay || overlay.classList.contains("hidden")) return false;
    tool?.stopTts();
    return true;
  },
};
