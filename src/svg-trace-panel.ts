import "./svg-trace-panel.css";
import { SVG_TRACE_MODES, getSvgTraceOptions, setSvgTraceOptions, usesSvgTrace } from "./svg-trace-options.ts";

/** Shows the tracing settings above the output formats while a picture is about to become an SVG */
export function initSvgTracePanel (inputList: HTMLElement, outputList: HTMLElement, getFiles: () => File[]) {
  const panel = document.createElement("div");
  panel.id = "svg-trace-panel";
  panel.className = "hidden";
  panel.innerHTML = `<div class="svg-trace-modes" role="group" aria-label="SVG style">${
    SVG_TRACE_MODES.map(m => `<button type="button" class="category-filter-btn" data-mode="${m.value}">${m.label.replace("&", "&amp;")}</button>`).join("")
  }</div>
    <p aria-live="polite"></p>
    <label class="sm-switch-row">
      <span class="sm-switch-label">Optimize for a smaller file</span>
      <button type="button" class="sm-switch" role="switch"></button>
    </label>`;
  outputList.before(panel);

  const modes = panel.querySelectorAll<HTMLButtonElement>("[data-mode]");
  const hint = panel.querySelector("p")!;
  const toggle = panel.querySelector<HTMLButtonElement>(".sm-switch")!;
  const render = () => {
    const { mode, optimize } = getSvgTraceOptions();
    modes.forEach(button => {
      button.classList.toggle("active", button.dataset.mode === mode);
      button.setAttribute("aria-pressed", String(button.dataset.mode === mode));
    });
    hint.textContent = SVG_TRACE_MODES.find(m => m.value === mode)!.hint;
    toggle.classList.toggle("active", optimize);
    toggle.setAttribute("aria-checked", String(optimize));
  };
  modes.forEach((button, i) => button.addEventListener("click", () => {
    setSvgTraceOptions({ mode: SVG_TRACE_MODES[i].value });
    render();
  }));
  toggle.addEventListener("click", () => {
    setSvgTraceOptions({ optimize: !getSvgTraceOptions().optimize });
    render();
  });
  render();

  const update = () => {
    const mime = (list: HTMLElement) => list.querySelector(".selected")?.getAttribute("mime-type");
    // With mixed files there is no single input format
    const input = mime(inputList) ?? getFiles().find(f => f.type.startsWith("image/") && f.type !== "image/svg+xml")?.type ?? "";
    panel.classList.toggle("hidden", !usesSvgTrace(input, mime(outputList) ?? ""));
  };
  const observer = new MutationObserver(update);
  for (const list of [inputList, outputList]) {
    observer.observe(list, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
  }
  update();
}
