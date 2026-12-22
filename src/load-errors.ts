/**
 * Explains why a part of the site doesn't load. Mostly the site was updated while this page
 * was open, and the files it asks for are gone. Reloading would lose the chosen files, so
 * that is left to the user.
 */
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
  const box = document.createElement("div");
  box.id = "load-error";
  box.setAttribute("role", "alert");
  box.style.cssText =
    "position:fixed;left:50%;bottom:20px;transform:translateX(-50%);z-index:400;width:max-content;max-width:min(90vw,520px);" +
    "box-sizing:border-box;display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:center;padding:14px 18px;" +
    "background:var(--card-bg);color:var(--text-main);border:1px solid var(--input-border);border-radius:var(--radius);" +
    "box-shadow:var(--shadow-md);font-size:0.9rem;";
  const message = document.createElement("span");
  message.textContent = text;
  box.append(message);
  for (const [label, action] of [["Reload", () => location.reload()], ["Not now", () => box.remove()]] as const) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    const main = label === "Reload";
    button.style.cssText = `font-size:0.9rem;padding:8px 20px;border-radius:var(--radius-sm);cursor:pointer;` + (main
      ? "border:1px solid var(--accent);background:var(--accent);color:white;"
      : "border:1px solid var(--input-border);background:var(--surface-color);color:var(--text-main);");
    button.onclick = action;
    box.append(button);
  }
  document.body.append(box);
}

/** Vite sends this event when a file of the site can't be loaded. The error itself still reaches the caller. */
window.addEventListener("vite:preloadError", async () => {
  const quiet = isWarmingUp();
  if (await isOutdated()) showNotice("Morph.it was updated since you opened this page. Reload it to go on.");
  else if (!quiet) showNotice("A part of Morph.it could not be loaded. Check your connection, then reload the page.");
});
