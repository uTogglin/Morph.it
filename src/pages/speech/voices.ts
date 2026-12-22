/** "Choose a voice": every language and voice in a popup */
import { settings } from "../../settings/store.ts";
import { firstVoice, languageOfVoice, voiceLanguages, voiceLists, voiceName, type VoiceList } from "../../tts-voices.ts";
import { arrowKeys, dropdown, escapeHtml, markChosen, openPopup } from "../../ui/kit.ts";

export const voiceButton = ({ id, name }: { id: string; name: string }) =>
  `<button type="button" class="st-b nm-b" role="radio" data-voice="${id}">${escapeHtml(name)}<i></i></button>`;

export const markVoice = (el: HTMLElement, id: string) =>
  markChosen([...el.querySelectorAll<HTMLElement>("[data-voice]")], b => b.dataset.voice === id);

export function chooseVoice() {
  const popup = openPopup(`<header><h2>Choose a voice</h2><button type="button" class="go" data-close autofocus></button></header>
    <div class="lgs"></div><div class="lg" role="group" aria-label="Language"></div><div class="ppl"></div>`);
  popup.el.classList.add("voice-pop");
  const q = (s: string) => popup.el.querySelector<HTMLElement>(s)!;
  const setLanguage = async (lang: string) => { settings.ttsVoice = await firstVoice(lang); draw(); };
  const small = dropdown({ label: "Language", options: voiceLanguages(), value: "en", onChange: setLanguage });
  q(".lgs").append(small.el);
  q(".lg").innerHTML = voiceLanguages().map(([code, name]) =>
    `<button type="button" data-lang="${code}">${name}<span>${voiceLists(code).reduce((n, l) => n + l.voices.length, 0)}</span></button>`).join("");
  q(".lg").addEventListener("click", e => { const b = (e.target as HTMLElement).closest<HTMLElement>("[data-lang]"); if (b) void setLanguage(b.dataset.lang!); });

  const showChosen = () => {
    markVoice(q(".ppl"), settings.ttsVoice);
    q("header .go").textContent = `Use ${voiceName(settings.ttsVoice)}`;
  };
  let shown = "";
  function draw() {
    const lang = languageOfVoice(settings.ttsVoice), lists = voiceLists(lang, settings.ttsVoice);
    if (lang !== shown) {
      shown = lang;
      small.set(lang);
      for (const b of q(".lg").children as HTMLCollectionOf<HTMLElement>) b.setAttribute("aria-pressed", String(b.dataset.lang === lang));
      const people = document.createElement("div");
      people.setAttribute("role", "radiogroup");
      people.setAttribute("aria-label", "Voice");
      let size = 0;
      const section = (l: VoiceList) => {
        const about = l.download === size ? "" : `<p class="part">Up to ${size = l.download} MB to download${settings.cacheModels === "yes" ? " the first time" : ""}</p>`;
        return `${about}<section><h3>${l.title}</h3><div class="vs">${l.voices.map(voiceButton).join("")}</div></section>`;
      };
      people.innerHTML = lists.map(section).join("");
      people.addEventListener("click", e => { const b = (e.target as HTMLElement).closest<HTMLElement>("[data-voice]"); if (b) pick(b); });
      arrowKeys(people, [...people.querySelectorAll<HTMLElement>("[data-voice]")], pick);
      q(".ppl").replaceChildren(people);
      q(".ppl").scrollTop = 0;
    }
    showChosen();
  }
  const pick = (b: HTMLElement) => { settings.ttsVoice = b.dataset.voice!; showChosen(); };
  draw();
  q(".ppl [aria-checked=true]")?.scrollIntoView({ block: "nearest" });
}
