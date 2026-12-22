/**
 * Explains why a part of the site doesn't load. Mostly the site was updated while this page
 * was open, and the files it asks for are gone. Reloading would lose the chosen files, so
 * that is left to the user.
 */
import { html } from "./ui/kit.ts";
import { isWarmingUp } from "./warm-up.ts";

/** Whether the site now serves another version than this page. */
async function isOutdated(): Promise<boolean> {
  const script = document.querySelector<HTMLScriptElement>('script[type="module"][src]')?.src.split("/").pop();
  try {
    const response = await fetch(location.pathname, { cache: "no-store" });
    return !!script && response.ok && !(await response.text()).includes(script);
  } catch {
    return false;
  }
}

function showNotice(text: string) {
  document.getElementById("load-error")?.remove();
  const box = html(`<div class="toast" id="load-error" role="alert"><div></div>
    <div class="acts"><button class="st-b" data-no><b>Not now</b></button><button class="st-b" data-yes><b>Load again</b></button></div></div>`);
  box.firstElementChild!.textContent = text;
  box.querySelector("[data-no]")!.addEventListener("click", () => box.remove());
  box.querySelector("[data-yes]")!.addEventListener("click", () => location.reload());
  document.body.append(box);
}

/** Vite sends this event when a file of the site can't be loaded. The error itself still reaches the caller. */
window.addEventListener("vite:preloadError", async () => {
  const quiet = isWarmingUp();
  if (await isOutdated()) showNotice("Morph.it was updated since you opened this page. Reload it to go on.");
  else if (!quiet) showNotice("A part of Morph.it could not be loaded. Check your connection, then reload the page.");
});
