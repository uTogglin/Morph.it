/** Popups that the image tools and the full editor share */
import "./popups.css";
import { settings } from "../../settings/store.ts";
import { openPopup } from "../../ui/kit.ts";

/** A popup in the look of these two pages */
export function popup(content: string) {
  const it = openPopup(content);
  it.el.parentElement!.classList.add("qi-pop");
  return it;
}

/** Asks a question; the name of the button that was pressed, or null */
export function askWhat<T extends string>(title: string, text: string, buttons: readonly (readonly [answer: T, name: string])[]): Promise<T | null> {
  return new Promise(resolve => {
    const last = buttons.length - 1;
    const it = popup(`<h2>${title}</h2><p>${text}</p><div class="acts"><button class="st-b" data-close>Cancel</button>${buttons.map(([a, name], i) => `<button class="${i === last ? "go" : "st-b"}" data-answer="${a}">${name}</button>`).join("")}</div>`);
    it.el.addEventListener("click", e => {
      const answer = (e.target as HTMLElement).closest<HTMLElement>("[data-answer]")?.dataset.answer;
      if (answer) { resolve(answer as T); it.close(); }
    });
    void it.closed.then(() => resolve(null));
  });
}

const KEYS = {
  openrouterKey: ["Add your OpenRouter key", "Making and changing pictures runs online with OpenRouter, using your own account. Your words, and the picture you want changed, are sent there.", "https://openrouter.ai/settings/keys"],
  bgApiKey: ["Add your remove.bg key", "Your pictures are sent to remove.bg. The service is closing down, so it may stop working. Removing backgrounds on this device needs no key.", "https://www.remove.bg/api"],
} as const;

/** Asks for a key; true when there is one now */
export async function askKey(name: keyof typeof KEYS): Promise<boolean> {
  const [title, text, link] = KEYS[name];
  const it = popup(`<h2>${title}</h2><p>${text}</p><form><div class="st-key"><input type="password" placeholder="Paste your key" autocomplete="off" aria-label="Key" autofocus><button type="button">Show</button></div>
    <a class="st-link" href="${link}" target="_blank" rel="noopener noreferrer">Get a key</a><div class="acts"><button type="button" class="st-b" data-close>Cancel</button><button class="go">Save key</button></div></form>`);
  const field = it.el.querySelector("input")!, eye = it.el.querySelector<HTMLButtonElement>(".st-key button")!;
  eye.addEventListener("click", () => {
    const hidden = field.type === "password";
    field.type = hidden ? "text" : "password";
    eye.textContent = hidden ? "Hide" : "Show";
  });
  it.el.querySelector("form")!.addEventListener("submit", e => {
    e.preventDefault();
    if (!field.value.trim()) return field.focus();
    settings[name] = field.value.trim();
    it.close();
  });
  await it.closed;
  return !!settings[name];
}
