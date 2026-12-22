import { escapeHtml } from "../../app/files.ts";
import { updateProcessButton } from "../../app/processing.ts";
import { state } from "../../app/state.ts";
import { getCachedDetectedMime, prescanFiles } from "../../utils/detect-format.js";
import { pickInput } from "../../utils/pick-input.js";
import { imgLoadFiles } from "../image-editor/image-editor.ts";
import { filterButtonList } from "./formats.ts";
import { allOptions, getMediaCategory } from "./inputs.ts";
import { convertState } from "./state.ts";

const ui = {
  fileInput: document.querySelector("#file-input") as HTMLInputElement,
  fileSelectArea: document.querySelector("#file-area") as HTMLDivElement,
  convertButton: document.querySelector("#convert-button") as HTMLButtonElement,
  inputList: document.querySelector("#from-list") as HTMLDivElement,
  outputList: document.querySelector("#to-list") as HTMLDivElement,
  inputSearch: document.querySelector("#search-from") as HTMLInputElement,
  outputSearch: document.querySelector("#search-to") as HTMLInputElement,
  archivePanel: document.querySelector("#archive-panel") as HTMLDivElement,
};

// Map clicks in the file selection area to the file input element
ui.fileSelectArea.onclick = () => {
  ui.fileInput.click();
};

/** Reset UI back to the initial upload prompt state */
function resetToUploadPrompt() {
  state.selectedFiles = [];
  state.allUploadedFiles = [];
  state.conversionQueue = [];
  state.currentQueueIndex = 0;
  ui.fileSelectArea.classList.remove("has-file");
  ui.fileSelectArea.innerHTML = `
    <h2>Drop files here</h2>
    <p><span id="drop-hint-text">or </span>click to browse</p>
    <button class="browse-btn" onclick="document.getElementById('file-input').click(); event.stopPropagation();">Browse files</button>
  `;
  state.activeFolderName = null;
  ui.archivePanel.classList.remove("visible");
  appendFolderButton();
  // Clear format selections
  const prevInput = ui.inputList.querySelector(".selected");
  if (prevInput) prevInput.className = "";
  const prevOutput = ui.outputList.querySelector(".selected");
  if (prevOutput) prevOutput.className = "";
  ui.convertButton.className = "disabled";
  ui.convertButton.textContent = "Convert";
  ui.convertButton.removeAttribute("data-process-mode");
  ui.inputSearch.value = "";
  ui.outputSearch.value = "";
  convertState.inputCategory = "all";
  convertState.outputCategory = "all";
  // Reset active states on category pills
  for (const btn of Array.from(document.querySelectorAll(".category-filter-btn"))) {
    btn.classList.toggle("active", btn.textContent === "All");
  }
  filterButtonList(ui.inputList, "");
  filterButtonList(ui.outputList, "");
}

/**
 * Renders thumbnail previews for all selected files inside the upload card.
 * Images show a real thumbnail; other file types show an extension badge.
 */
export const renderFilePreviews = (files: File[]) => {
  ui.fileSelectArea.classList.add("has-file");
  ui.fileSelectArea.innerHTML = "";

  const header = document.createElement("div");
  header.className = "file-preview-header";

  const countLabel = document.createElement("span");
  if (state.conversionQueue.length > 1) {
    countLabel.textContent = `Group ${state.currentQueueIndex + 1} of ${state.conversionQueue.length} — ${files.length} file${files.length !== 1 ? "s" : ""}`;
  } else {
    countLabel.textContent = files.length === 1
      ? "1 file selected"
      : `${files.length} files selected`;
  }

  const addMoreBtn = document.createElement("button");
  addMoreBtn.className = "browse-btn";
  addMoreBtn.textContent = "+ Add more";
  addMoreBtn.onclick = (e) => {
    e.stopPropagation();
    ui.fileInput.click();
  };

  header.appendChild(countLabel);
  header.appendChild(addMoreBtn);
  ui.fileSelectArea.appendChild(header);

  const grid = document.createElement("div");
  grid.className = "file-preview-grid";

  for (const file of files) {
    const item = document.createElement("div");
    item.className = "file-preview-item";

    const thumb = document.createElement("div");
    thumb.className = "file-preview-thumb";

    if (file.type.startsWith("image/")) {
      const img = document.createElement("img");
      const url = URL.createObjectURL(file);
      img.onload = img.onerror = () => URL.revokeObjectURL(url);
      img.src = url;
      img.alt = file.name;
      thumb.appendChild(img);
    } else {
      const badge = document.createElement("div");
      badge.className = "file-ext-badge";
      badge.textContent = file.name.split(".").pop()?.toUpperCase() ?? "?";
      thumb.appendChild(badge);
    }

    const nameEl = document.createElement("div");
    nameEl.className = "file-preview-name";
    nameEl.textContent = file.name;
    nameEl.title = file.name;

    // Remove button
    const removeBtn = document.createElement("button");
    removeBtn.className = "file-remove-btn";
    removeBtn.textContent = "\u00D7";
    removeBtn.title = "Remove file";
    removeBtn.onclick = (e) => {
      e.stopPropagation();
      const idx = state.selectedFiles.indexOf(file);
      if (idx !== -1) state.selectedFiles.splice(idx, 1);
      const allIdx = state.allUploadedFiles.indexOf(file);
      if (allIdx !== -1) state.allUploadedFiles.splice(allIdx, 1);

      // Also update conversionQueue if active
      if (state.conversionQueue.length > 1) {
        state.conversionQueue[state.currentQueueIndex] = state.selectedFiles;
        if (state.selectedFiles.length === 0) {
          state.conversionQueue.splice(state.currentQueueIndex, 1);
          if (state.conversionQueue.length === 0) {
            resetToUploadPrompt();
            return;
          }
          if (state.currentQueueIndex >= state.conversionQueue.length) state.currentQueueIndex = state.conversionQueue.length - 1;
          presentQueueGroup(state.currentQueueIndex);
          return;
        }
      }

      if (state.selectedFiles.length === 0) {
        resetToUploadPrompt();
      } else {
        renderFilePreviews(state.selectedFiles);
        autoSelectInputFormat(state.selectedFiles[0]);
      }
    };

    item.appendChild(removeBtn);
    item.appendChild(thumb);
    item.appendChild(nameEl);
    grid.appendChild(item);
  }

  ui.fileSelectArea.appendChild(grid);
  ui.archivePanel.classList.add("visible");

  // Show folder indicator when in folder mode
  if (state.activeFolderName) {
    const indicator = document.createElement("div");
    indicator.className = "folder-indicator";
    indicator.innerHTML = `&#128193; <strong>${escapeHtml(state.activeFolderName)}</strong> &mdash; ${state.allUploadedFiles.length} file${state.allUploadedFiles.length !== 1 ? "s" : ""}`;
    header.insertBefore(indicator, header.firstChild);
  }
};

/**
 * Validates and stores user selected files. Works for both manual
 * selection and file drag-and-drop.
 * @param event Either a file input element's "change" event,
 * or a "drop" event.
 */
const fileSelectHandler = async (event: Event) => {

  let inputFiles;

  if (event instanceof DragEvent) {
    inputFiles = event.dataTransfer?.files;
    if (inputFiles) event.preventDefault();
  } else if (event instanceof ClipboardEvent) {
    const clipFiles = getClipboardFiles(event);
    if (clipFiles.length === 0) return;
    event.preventDefault();
    inputFiles = clipFiles as unknown as FileList;
  } else {
    const target = event.target;
    if (!(target instanceof HTMLInputElement)) return;
    inputFiles = target.files;
  }

  if (!inputFiles) return;
  const newFiles = Array.from(inputFiles);
  if (newFiles.length === 0) return;

  // Append to existing files if any, deduplicating by name+size
  const existing = new Set(state.allUploadedFiles.map(f => `${f.name}|${f.size}`));
  const merged = [...state.allUploadedFiles, ...newFiles.filter(f => !existing.has(`${f.name}|${f.size}`))];
  merged.sort((a, b) => a.name === b.name ? 0 : (a.name < b.name ? -1 : 1));
  const files = merged;
  state.allUploadedFiles = files;

  // Pre-scan files for magic-byte MIME detection before categorization
  await prescanFiles(files);

  // Determine if all files share the same media category
  const categories = new Set(files.map(f => getMediaCategory(f)));
  state.isSameCategoryBatch = categories.size === 1;

  if (state.isSameCategoryBatch) {
    // Same category: show all files, auto-select input format from first file
    state.conversionQueue = [];
    state.currentQueueIndex = 0;
    state.selectedFiles = files;
    renderFilePreviews(files);
    autoSelectInputFormat(files[0]);
  } else {
    // Mixed categories: group by media category and start queue
    const groupMap = new Map<string, File[]>();
    for (const file of files) {
      const cat = getMediaCategory(file);
      if (!groupMap.has(cat)) groupMap.set(cat, []);
      groupMap.get(cat)!.push(file);
    }
    state.conversionQueue = Array.from(groupMap.values());
    state.currentQueueIndex = 0;
    presentQueueGroup(state.currentQueueIndex);
  }
  updateProcessButton();

  // Reset file input so re-selecting the same file triggers change
  ui.fileInput.value = "";
};

/** Auto-select the input format button for a given file. */
export function autoSelectInputFormat(file: File) {
  const buttons = Array.from(ui.inputList.children)
    .filter(button => button instanceof HTMLButtonElement && button.hasAttribute("format-index"))
    .map(button => ({ button: button as HTMLButtonElement, ...allOptions[Number(button.getAttribute("format-index"))] }));
  const match = pickInput(buttons, file, getCachedDetectedMime(file));

  if (match) {
    match.button.click();
    ui.inputSearch.value = match.format.mime;
  } else {
    // Don't keep the format of an earlier file
    const previous = ui.inputList.querySelector(".selected");
    if (previous) previous.className = "";
    if (!state.isSameCategoryBatch || state.allUploadedFiles.length < 2) ui.convertButton.className = "disabled";
    ui.inputSearch.value = file.name.split(".").pop()?.toLowerCase() || "";
  }
  filterButtonList(ui.inputList, ui.inputSearch.value);
}

/** Present a specific queue group for conversion */
export function presentQueueGroup(index: number) {
  const group = state.conversionQueue[index];
  state.selectedFiles = group;
  renderFilePreviews(group);
  autoSelectInputFormat(group[0]);

  // Clear output selection
  const prevOutput = ui.outputList.querySelector(".selected");
  if (prevOutput) prevOutput.className = "";
  ui.convertButton.className = "disabled";
  updateProcessButton();
}

// Add the file selection handler to both the file input element and to
// the window as a drag-and-drop event, and to the clipboard paste event.
ui.fileInput.addEventListener("change", fileSelectHandler);
window.addEventListener("drop", (e) => {
  // On dedicated tool pages, let those tools handle drops
  if (state.activeTool === "compress" || state.activeTool === "image" || state.activeTool === "speech" || state.activeTool === "summarize" || state.activeTool === "ocr" || state.activeTool === "pdf-editor") return;
  fileSelectHandler(e);
});
window.addEventListener("dragover", e => e.preventDefault());
/** Extract File objects from a ClipboardEvent, checking both items and files.
 *  Renames generic clipboard image names (e.g. "image.png") to timestamped
 *  names so users can distinguish multiple pastes. */
function getClipboardFiles(e: ClipboardEvent): File[] {
  const files: File[] = [];
  const items = e.clipboardData?.items;
  if (items) {
    for (const item of items) {
      if (item.kind === "file") {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
  }
  // Fall back to clipboardData.files if items yielded nothing
  if (files.length === 0 && e.clipboardData?.files.length) {
    files.push(...Array.from(e.clipboardData.files));
  }
  // Rename generic clipboard image names like "image.png"
  return files.map(f => {
    if (/^image\.\w+$/.test(f.name)) {
      const ext = f.name.split(".").pop();
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      return new File([f], `clipboard-${stamp}.${ext}`, { type: f.type, lastModified: f.lastModified });
    }
    return f;
  });
}

window.addEventListener("paste", (e) => {
  // Don't intercept paste if the user is typing in an input, textarea, or
  // contentEditable element — let the browser handle normal text paste
  const active = document.activeElement;
  if (active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA" || (active as HTMLElement).isContentEditable)) {
    return;
  }

  const pastedFiles = getClipboardFiles(e);

  // On image page, redirect paste to image tools
  if (state.activeTool === "image" && pastedFiles.length > 0) {
    e.preventDefault();
    imgLoadFiles(pastedFiles);
    return;
  }

  fileSelectHandler(e);
});

// ── Folder input via hidden webkitdirectory input ──

/** Hidden input element for folder selection (works on all browsers) */
const folderInput = document.createElement("input");
folderInput.type = "file";
folderInput.setAttribute("webkitdirectory", "");
folderInput.style.display = "none";
document.body.appendChild(folderInput);

folderInput.addEventListener("change", async () => {
  const fileList = folderInput.files;
  if (!fileList || fileList.length === 0) return;

  // Filter out hidden/system files
  const files: File[] = [];
  for (let i = 0; i < fileList.length; i++) {
    const f = fileList[i];
    if (f.name.startsWith(".") || f.name.startsWith("_")) continue;
    files.push(f);
  }

  if (files.length === 0) {
    window.showPopup(
      `<h2>Empty folder</h2>` +
      `<p>No supported files found in this folder.</p>` +
      `<button onclick="window.hidePopup()">OK</button>`
    );
    folderInput.value = "";
    return;
  }

  // Extract folder name from webkitRelativePath (format: "FolderName/file.ext")
  const firstPath = (fileList[0] as any).webkitRelativePath as string || "";
  state.activeFolderName = firstPath.split("/")[0] || "Folder";

  // Sort alphabetically for consistency
  files.sort((a, b) => a.name.localeCompare(b.name));

  // Pre-scan files for magic-byte MIME detection before categorization
  await prescanFiles(files);

  // Feed into the existing pipeline
  state.allUploadedFiles = files;
  const categories = new Set(files.map(f => getMediaCategory(f)));
  state.isSameCategoryBatch = categories.size === 1;

  if (state.isSameCategoryBatch) {
    state.conversionQueue = [];
    state.currentQueueIndex = 0;
    state.selectedFiles = files;
    renderFilePreviews(files);
    autoSelectInputFormat(files[0]);
  } else {
    const groupMap = new Map<string, File[]>();
    for (const file of files) {
      const cat = getMediaCategory(file);
      if (!groupMap.has(cat)) groupMap.set(cat, []);
      groupMap.get(cat)!.push(file);
    }
    state.conversionQueue = Array.from(groupMap.values());
    state.currentQueueIndex = 0;
    presentQueueGroup(state.currentQueueIndex);
  }
  updateProcessButton();
  folderInput.value = "";
});

/** Append the "Open Folder" button to the file area */
function appendFolderButton() {
  const btn = document.createElement("button");
  btn.className = "browse-btn folder-btn";
  btn.textContent = "Open Folder";
  btn.onclick = (e) => {
    e.stopPropagation();
    folderInput.click();
  };
  ui.fileSelectArea.appendChild(btn);
}

// Inject the folder button on initial load
appendFolderButton();
