import "./shared.css";
import "./speech.css";
import type { Page } from "../../app/shell.ts";
import { reading } from "./read.ts";
import { writing } from "./write.ts";

const tabs = ["read", "write"].map(name => document.getElementById(`speech-tab-${name}`) as HTMLButtonElement);
const panels = ["read", "write"].map(name => document.getElementById(`speech-${name}`)!);

/** False if a recording is running and should go on */
function open(at: number): boolean {
  if (tabs[at].getAttribute("aria-selected") === "true") return true;
  if (!writing.mayLeave()) return false;
  reading.pause();
  tabs.forEach((tab, i) => { tab.setAttribute("aria-selected", String(i === at)); tab.tabIndex = i === at ? 0 : -1; });
  panels.forEach((panel, i) => { panel.hidden = i !== at; });
  if (at) writing.show();
  return true;
}
tabs.forEach((tab, i) => {
  tab.addEventListener("click", () => open(i));
  tab.addEventListener("keydown", e => {
    if (!["ArrowRight", "ArrowLeft"].includes(e.key)) return;
    e.preventDefault();
    if (open(1 - i)) tabs[1 - i].focus();
  });
});

export const page: Page = {
  show: () => { if (!panels[1].hidden) writing.show(); },
  hide: () => reading.pause(),
  mayLeave: () => writing.mayLeave(),
  addFiles(files) { if (open(1)) writing.addFile(files[0]); },
  escape: () => !panels[0].hidden && reading.back(),
};
