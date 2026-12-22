import { onSetting, settings } from "../settings/store.ts";
import { html } from "../ui/kit.ts";

/** Asks on the first visit whether to keep AI models. A notice at the lower edge, so nothing has to wait for the answer. */
export function showCachePrompt(): void {
  if (settings.cacheModels !== "") return; // already decided
  const box = html(`<div class="toast" role="region" aria-label="Storage">
    <div><b>Keep AI models on this device?</b><br>Some tools download a model of 75 MB to 1.6 GB. If it is kept, it starts at once next time. You can change this in the settings.</div>
    <div class="acts"><button class="st-b" id="cache-prompt-no"><b>No thanks</b></button><button class="st-b" id="cache-prompt-yes"><b>Keep them</b></button></div>
  </div>`);
  box.querySelector("#cache-prompt-yes")!.addEventListener("click", () => { settings.cacheModels = "yes"; });
  box.querySelector("#cache-prompt-no")!.addEventListener("click", () => { settings.cacheModels = "no"; });
  const off = onSetting("cacheModels", () => { box.remove(); off(); });
  document.body.append(box);
}
