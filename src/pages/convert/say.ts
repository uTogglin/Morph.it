/** A short message at the lower edge that goes away by itself */
let timer: ReturnType<typeof setTimeout> | undefined;
let box: HTMLElement | undefined;

export function say(text: string) {
  if (!box) {
    box = document.createElement("p");
    box.className = "cv-say";
    box.setAttribute("role", "status");
    document.body.append(box);
  }
  box.textContent = text;
  box.hidden = false;
  clearTimeout(timer);
  timer = setTimeout(() => { box!.hidden = true; }, 2600);
}
