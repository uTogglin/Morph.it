const ui = {
  popupBox: document.querySelector("#popup") as HTMLDivElement,
  popupBackground: document.querySelector("#popup-bg") as HTMLDivElement,
};

/**
 * Display an on-screen popup.
 * @param html HTML content of the popup box.
 */
window.showPopup = function (html: string) {
  ui.popupBox.innerHTML = html;
  ui.popupBox.style.display = "block";
  ui.popupBackground.style.display = "block";
}
/** The button that had focus last outside the popup, to return to when it closes */
let popupOpener: HTMLButtonElement | null = null;
document.addEventListener("focusin", ({ target }) => {
  if (target instanceof Node && ui.popupBox.contains(target)) return;
  popupOpener = target instanceof HTMLButtonElement ? target : null;
});
/**
 * Hide the on-screen popup.
 */
window.hidePopup = function () {
  const wasOpen = ui.popupBox.style.display === "block";
  ui.popupBox.style.display = "none";
  ui.popupBackground.style.display = "none";
  if (wasOpen) popupOpener?.focus({ preventScroll: true });
}
