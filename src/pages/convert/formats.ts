import { type DeadRoute, TraversionGraph } from "../../TraversionGraph.js";
import { updateConvertButton } from "./results.ts";
import handlers from "../../handlers";
import { checkFFmpegCache, withFFmpegCacheKey } from "../../handlers/ffmpeg-cache.ts";
import requestedHandlers from "../../handlers/requested/index.ts";
import { onSetting, settings } from "../../settings/store.ts";
import { sortFormatCache } from "../../utils/handler-order.ts";
import { cancelWarmUp, planWarmUp } from "../../warm-up.ts";
import { restoreQueueFromArchive } from "./archive.ts";
import { canTryWebCodecs, getImpossibleReason } from "./engine.ts";
import { autoSelectInputFormat } from "./files.ts";
import { allOptions } from "./inputs.ts";
import { convertState } from "./state.ts";

const ui = {
  convertButton: document.querySelector("#convert-button") as HTMLButtonElement,
  inputList: document.querySelector("#from-list") as HTMLDivElement,
  outputList: document.querySelector("#to-list") as HTMLDivElement,
  inputSearch: document.querySelector("#search-from") as HTMLInputElement,
  outputSearch: document.querySelector("#search-to") as HTMLInputElement,
  archiveFmtBtns: document.querySelectorAll(".archive-fmt-btn") as NodeListOf<HTMLButtonElement>,
  createArchiveBtn: document.querySelector("#create-archive-btn") as HTMLButtonElement,
};

/** Maps a format's category field to a filter group */
function getCategoryGroup(cat: string | string[] | undefined): string {
  const cats = Array.isArray(cat) ? cat : cat ? [cat] : [];
  for (const c of cats) {
    const lc = c.toLowerCase();
    if (lc === "image" || lc === "vector") return "image";
    if (lc === "video") return "video";
    if (lc === "data" || lc === "text") return "code";
  }
  if (cats.length === 0) return "other";
  return "other";
}

/** Applies both text search and category filter to a format list */
function applyCombinedFilter(list: HTMLDivElement, isInput: boolean) {
  const searchStr = (isInput ? ui.inputSearch : ui.outputSearch).value.trim().replace(/^\*?\./, "").toLowerCase();
  const activeCat = isInput ? convertState.inputCategory : convertState.outputCategory;

  for (const button of Array.from(list.children)) {
    if (!(button instanceof HTMLButtonElement)) continue;
    const formatIndex = button.getAttribute("format-index");

    // Text match
    let textMatch = true;
    if (searchStr) {
      let hasExtension = false;
      if (formatIndex) {
        const format = allOptions[parseInt(formatIndex)];
        hasExtension = format?.format.extension.toLowerCase().includes(searchStr);
      }
      const hasText = button.textContent!.toLowerCase().includes(searchStr);
      textMatch = hasExtension || hasText;
    }

    // Category match
    let catMatch = true;
    if (activeCat !== "all" && formatIndex) {
      const opt = allOptions[parseInt(formatIndex)];
      catMatch = getCategoryGroup(opt?.format.category) === activeCat;
    }

    button.style.display = (textMatch && catMatch) ? "" : "none";
  }
}

/**
 * Filters a list of butttons to exclude those not matching a substring.
 * @param list Button list (div) to filter.
 * @param string Substring for which to search.
 */
export const filterButtonList = (list: HTMLDivElement, _string: string) => {
  const isInput = list === ui.inputList;
  applyCombinedFilter(list, isInput);
}

/**
 * Handles search box input by filtering its parent container.
 * @param event Input event from an {@link HTMLInputElement}
 */
const searchHandler = (event: Event) => {
  const target = event.target;
  if (!(target instanceof HTMLInputElement)) return;

  const targetParentList = target.parentElement?.querySelector(".format-list");
  if (!(targetParentList instanceof HTMLDivElement)) return;

  const isInput = targetParentList === ui.inputList;
  applyCombinedFilter(targetParentList, isInput);
};

// Assign search handler to both search boxes
ui.inputSearch.oninput = searchHandler;
ui.outputSearch.oninput = searchHandler;

window.supportedFormatCache = new Map();
window.traversionGraph = new TraversionGraph();

window.printSupportedFormatCache = () => {
  const entries = [];
  for (const entry of window.supportedFormatCache) {
    entries.push(withFFmpegCacheKey(entry));
  }
  return JSON.stringify(entries, null, 2);
}

/** Renders category filter pill buttons above a format list */
function renderCategoryFilters(container: HTMLDivElement, listEl: HTMLDivElement, isInput: boolean) {
  // Remove existing filter row if any
  container.querySelector(".category-filters")?.remove();

  const row = document.createElement("div");
  row.className = "category-filters";

  const categories = [
    { label: "All", value: "all" },
    { label: "Image", value: "image" },
    { label: "Video", value: "video" },
    { label: "Code", value: "code" },
    { label: "Other", value: "other" },
  ];

  for (const cat of categories) {
    const btn = document.createElement("button");
    btn.className = "category-filter-btn" + ((isInput ? convertState.inputCategory : convertState.outputCategory) === cat.value ? " active" : "");
    btn.textContent = cat.label;
    btn.type = "button";
    btn.onclick = () => {
      if (isInput) convertState.inputCategory = cat.value;
      else convertState.outputCategory = cat.value;
      // Update active states
      for (const b of Array.from(row.children) as HTMLButtonElement[]) {
        b.classList.remove("active");
      }
      btn.classList.add("active");
      applyCombinedFilter(listEl, isInput);
    };
    row.appendChild(btn);
  }

  // Insert between search input and the format-list div
  const formatList = container.querySelector(".format-list");
  if (formatList) {
    container.insertBefore(row, formatList);
  } else {
    container.appendChild(row);
  }
}

/** Start loading what the chosen conversion needs */
function warmUpSelection() {
  const [from, to] = [ui.inputList, ui.outputList].map(list => {
    const button = list.querySelector(".selected");
    return button ? allOptions[Number(button.getAttribute("format-index"))] : null;
  });
  if (convertState.selectedFiles.length && from && to && !getImpossibleReason(from.format, to.format)) {
    planWarmUp(from, to, settings.formatList === "simple", handlers, canTryWebCodecs);
  } else cancelWarmUp();
}

export async function buildOptionList () {

  // Track already-added formats for O(1) dedup in simple mode
  const seenInputs = new Set<string>();
  const seenOutputs = new Set<string>();

  // Parallel init: initialize all uncached handlers concurrently
  const uninitializedHandlers = handlers.filter(h => !window.supportedFormatCache.has(h.name));
  if (uninitializedHandlers.length > 0) {
    await Promise.all(uninitializedHandlers.map(async (handler) => {
      console.warn(`Cache miss for formats of handler "${handler.name}".`);
      try {
        await handler.init();
        if (handler.supportedFormats) {
          window.supportedFormatCache.set(handler.name, handler.supportedFormats);
          console.info(`Updated supported format cache for "${handler.name}".`);
        }
      } catch (e) {
        console.warn(`Handler "${handler.name}" init failed:`, e);
      }
    }));
  }
  allOptions.length = 0;
  ui.inputList.innerHTML = "";
  ui.outputList.innerHTML = "";

  window.supportedFormatCache = sortFormatCache(window.supportedFormatCache, handlers, requestedHandlers);

  for (const handler of handlers) {
    const supportedFormats = window.supportedFormatCache.get(handler.name);
    if (!supportedFormats) {
      console.warn(`Handler "${handler.name}" doesn't support any formats.`);
      continue;
    }
    for (const format of supportedFormats) {

      if (!format.mime) continue;

      allOptions.push({ format, handler });

      // In simple mode, display each input/output format only once
      let addToInputs = true, addToOutputs = true;
      if (settings.formatList === "simple") {
        const key = `${format.mime}|${format.format}`;
        addToInputs = !seenInputs.has(key);
        addToOutputs = !seenOutputs.has(key);
        if ((!format.from || !addToInputs) && (!format.to || !addToOutputs)) continue;
        if (format.from && addToInputs) seenInputs.add(key);
        if (format.to && addToOutputs) seenOutputs.add(key);
      }

      const newOption = document.createElement("button");
      newOption.setAttribute("format-index", (allOptions.length - 1).toString());
      newOption.setAttribute("mime-type", format.mime);

      const formatDescriptor = format.format.toUpperCase();
      if (settings.formatList === "simple") {
        // Hide any handler-specific information in simple mode
        const cleanName = format.name
          .split("(").join(")").split(")")
          .filter((_, i) => i % 2 === 0)
          .filter(c => c != "")
          .join(" ");
        newOption.appendChild(document.createTextNode(`${formatDescriptor} - ${cleanName} (${format.mime})`));
      } else {
        newOption.appendChild(document.createTextNode(`${formatDescriptor} - ${format.name} (${format.mime}) ${handler.name}`));
      }

      const clickHandler = (event: Event) => {
        if (!(event.target instanceof HTMLButtonElement)) return;

        // Restore queue grouping if archive mode had suspended it
        if (convertState.queueSuspended) {
          // Deselect archive buttons
          ui.archiveFmtBtns.forEach(b => b.classList.remove("selected"));
          ui.createArchiveBtn.className = "disabled";
          restoreQueueFromArchive();
        }

        const targetParent = event.target.parentElement;
        const previous = targetParent?.getElementsByClassName("selected")?.[0];
        if (previous) previous.className = "";
        event.target.className = "selected";
        const inputSelected = ui.inputList.querySelector(".selected");
        // In same-category batch mode with mixed exact formats, only output selection is needed
        const outputSelected = ui.outputList.querySelector(".selected");
        if (convertState.isSameCategoryBatch && convertState.allUploadedFiles.length > 1 && outputSelected) {
          ui.convertButton.className = "";
        } else if (inputSelected && outputSelected) {
          ui.convertButton.className = "";
        } else {
          ui.convertButton.className = "disabled";
        }
        updateConvertButton();
        warmUpSelection();
      };

      if (format.from && addToInputs) {
        const clone = newOption.cloneNode(true) as HTMLButtonElement;
        clone.onclick = clickHandler;
        ui.inputList.appendChild(clone);
      }
      if (format.to && addToOutputs) {
        const clone = newOption.cloneNode(true) as HTMLButtonElement;
        clone.onclick = clickHandler;
        ui.outputList.appendChild(clone);
      }

    }
  }
  window.traversionGraph.init(window.supportedFormatCache, handlers, false, _deadRoutes);

  // Render category filters above each format list
  const inputContainer = ui.inputList.parentElement as HTMLDivElement;
  const outputContainer = ui.outputList.parentElement as HTMLDivElement;
  if (inputContainer) renderCategoryFilters(inputContainer, ui.inputList, true);
  if (outputContainer) renderCategoryFilters(outputContainer, ui.outputList, false);

  // Reset category filters on rebuild
  convertState.inputCategory = "all";
  convertState.outputCategory = "all";

  filterButtonList(ui.inputList, ui.inputSearch.value);
  filterButtonList(ui.outputList, ui.outputSearch.value);

}

// Expose handlers for the dead-route discovery script
(window as any)._handlers = handlers;

let _deadRoutes: DeadRoute[] | undefined;
/** The lists are there. Formats of files can't be found before. */
export const formatsReady = (async () => {
  try {
    const [cacheRes, deadRes] = await Promise.all([
      fetch("cache.json").then(r => r.ok ? r.json() : null).catch(() => null),
      fetch("dead-routes.json").then(r => r.ok ? r.json() : null).catch(() => null),
    ]);
    if (cacheRes) {
      window.supportedFormatCache = new Map(cacheRes);
      checkFFmpegCache(cacheRes);
    }
    else console.warn("Missing supported format precache.\n\nConsider saving the output of printSupportedFormatCache() to cache.json.");
    if (deadRes) _deadRoutes = deadRes as DeadRoute[];
  } catch {
    console.warn("Error loading precache files.");
  } finally {
    await buildOptionList();
    console.log("Built initial format list.");
  }
})();

// One entry per format, or one per format and tool
onSetting("formatList", async () => {
  await formatsReady;
  await buildOptionList();
  updateConvertButton();
  if (convertState.selectedFiles.length) autoSelectInputFormat(convertState.selectedFiles[0]);
});
