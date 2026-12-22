/**
 * The way into the settings. The panel itself is loaded when it is opened for the first time.
 *   openSettings()            the Settings button of the menu
 *   openSettings("compress")  one section; a button with data-open-panel="compress" does the same
 * Sections: convert, privacy, ai, compress, image, speech, summarize, ocr, pdf, log
 */
import type { SectionId } from "./items.ts";

export async function openSettings(section?: SectionId | "log") {
  const opener = document.activeElement as HTMLElement | null;
  const { openPanel } = await import("./panel.ts");
  openPanel(section, opener);
}

document.addEventListener("click", e => {
  const button = (e.target as HTMLElement).closest?.<HTMLElement>(".setb, [data-open-panel]");
  if (!button) return;
  e.preventDefault();
  button.focus({ preventScroll: true });
  openSettings(button.dataset.openPanel as SectionId | undefined)
    .catch(error => console.error("The settings could not be opened:", error));
});
