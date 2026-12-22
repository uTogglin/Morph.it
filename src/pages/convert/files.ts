import { escapeHtml } from "../../app/files.ts";
import { showRecentFiles } from "../../app/recent.ts";
import { updateConvertButton } from "./results.ts";
import { getCachedDetectedMime, prescanFiles } from "../../utils/detect-format.js";
import { pickInput } from "../../utils/pick-input.js";
import { filterButtonList, formatsReady } from "./formats.ts";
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
  convertState.selectedFiles = [];
  convertState.allUploadedFiles = [];
  convertState.conversionQueue = [];
  convertState.currentQueueIndex = 0;
  ui.fileSelectArea.classList.remove("has-file");
  ui.fileSelectArea.innerHTML = `
    <h2>Drop files here</h2>
    <p><span id="drop-hint-text">or </span>click to browse</p>
    <button class="browse-btn" onclick="document.getElementById('file-input').click(); event.stopPropagation();">Browse files</button>
  `;
  convertState.activeFolderName = null;
  showRecentFiles(true);
  ui.archivePanel.classList.remove("visible");
  appendFolderButton();
  // Clear format selections
  const prevInput = ui.inputList.querySelector(".selected");
  if (prevInput) prevInput.className = "";
  const prevOutput = ui.outputList.querySelector(".selected");
  if (prevOutput) prevOutput.className = "";
  ui.convertButton.className = "disabled";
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
  showRecentFiles(false);
  ui.fileSelectArea.innerHTML = "";

  const header = document.createElement("div");
  header.className = "file-preview-header";

  const countLabel = document.createElement("span");
  if (convertState.conversionQueue.length > 1) {
    countLabel.textContent = `Group ${convertState.currentQueueIndex + 1} of ${convertState.conversionQueue.length} — ${files.length} file${files.length !== 1 ? "s" : ""}`;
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
      const idx = convertState.selectedFiles.indexOf(file);
      if (idx !== -1) convertState.selectedFiles.splice(idx, 1);
      const allIdx = convertState.allUploadedFiles.indexOf(file);
      if (allIdx !== -1) convertState.allUploadedFiles.splice(allIdx, 1);

      // Also update conversionQueue if active
      if (convertState.conversionQueue.length > 1) {
        convertState.conversionQueue[convertState.currentQueueIndex] = convertState.selectedFiles;
        if (convertState.selectedFiles.length === 0) {
          convertState.conversionQueue.splice(convertState.currentQueueIndex, 1);
          if (convertState.conversionQueue.length === 0) {
            resetToUploadPrompt();
            return;
          }
          if (convertState.currentQueueIndex >= convertState.conversionQueue.length) convertState.currentQueueIndex = convertState.conversionQueue.length - 1;
          presentQueueGroup(convertState.currentQueueIndex);
          return;
        }
      }

      if (convertState.selectedFiles.length === 0) {
        resetToUploadPrompt();
      } else {
        renderFilePreviews(convertState.selectedFiles);
        autoSelectInputFormat(convertState.selectedFiles[0]);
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
  if (convertState.activeFolderName) {
    const indicator = document.createElement("div");
    indicator.className = "folder-indicator";
    indicator.innerHTML = `&#128193; <strong>${escapeHtml(convertState.activeFolderName)}</strong> &mdash; ${convertState.allUploadedFiles.length} file${convertState.allUploadedFiles.length !== 1 ? "s" : ""}`;
    header.insertBefore(indicator, header.firstChild);
  }
};

/** Adds files to the chosen ones, from the file picker, another tool, dropped or pasted */
export async function addFiles(newFiles: File[]) {
  if (newFiles.length === 0) return;

  // Append to existing files if any, deduplicating by name+size
  const existing = new Set(convertState.allUploadedFiles.map(f => `${f.name}|${f.size}`));
  const merged = [...convertState.allUploadedFiles, ...newFiles.filter(f => !existing.has(`${f.name}|${f.size}`))];
  merged.sort((a, b) => a.name === b.name ? 0 : (a.name < b.name ? -1 : 1));
  const files = merged;
  convertState.allUploadedFiles = files;

  // Pre-scan files for magic-byte MIME detection before categorization
  await prescanFiles(files);

  // Determine if all files share the same media category
  const categories = new Set(files.map(f => getMediaCategory(f)));
  convertState.isSameCategoryBatch = categories.size === 1;

  if (convertState.isSameCategoryBatch) {
    // Same category: show all files, auto-select input format from first file
    convertState.conversionQueue = [];
    convertState.currentQueueIndex = 0;
    convertState.selectedFiles = files;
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
    convertState.conversionQueue = Array.from(groupMap.values());
    convertState.currentQueueIndex = 0;
    presentQueueGroup(convertState.currentQueueIndex);
  }
  updateConvertButton();
}

/** Auto-select the input format button for a given file. */
export function autoSelectInputFormat(file: File) {
  if (!allOptions.length) {
    // Chosen while the lists were still being made
    void formatsReady.then(() => { if (allOptions.length && convertState.selectedFiles.includes(file)) autoSelectInputFormat(file); });
    return;
  }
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
    if (!convertState.isSameCategoryBatch || convertState.allUploadedFiles.length < 2) ui.convertButton.className = "disabled";
    ui.inputSearch.value = file.name.split(".").pop()?.toLowerCase() || "";
  }
  filterButtonList(ui.inputList, ui.inputSearch.value);
}

/** Present a specific queue group for conversion */
export function presentQueueGroup(index: number) {
  const group = convertState.conversionQueue[index];
  convertState.selectedFiles = group;
  renderFilePreviews(group);
  autoSelectInputFormat(group[0]);

  // Clear output selection
  const prevOutput = ui.outputList.querySelector(".selected");
  if (prevOutput) prevOutput.className = "";
  ui.convertButton.className = "disabled";
  updateConvertButton();
}

ui.fileInput.addEventListener("change", () => {
  const files = [...ui.fileInput.files ?? []];
  ui.fileInput.value = ""; // so that the same file can be chosen again
  void addFiles(files);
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
  convertState.activeFolderName = firstPath.split("/")[0] || "Folder";

  // Sort alphabetically for consistency
  files.sort((a, b) => a.name.localeCompare(b.name));

  // Pre-scan files for magic-byte MIME detection before categorization
  await prescanFiles(files);

  // Feed into the existing pipeline
  convertState.allUploadedFiles = files;
  const categories = new Set(files.map(f => getMediaCategory(f)));
  convertState.isSameCategoryBatch = categories.size === 1;

  if (convertState.isSameCategoryBatch) {
    convertState.conversionQueue = [];
    convertState.currentQueueIndex = 0;
    convertState.selectedFiles = files;
    renderFilePreviews(files);
    autoSelectInputFormat(files[0]);
  } else {
    const groupMap = new Map<string, File[]>();
    for (const file of files) {
      const cat = getMediaCategory(file);
      if (!groupMap.has(cat)) groupMap.set(cat, []);
      groupMap.get(cat)!.push(file);
    }
    convertState.conversionQueue = Array.from(groupMap.values());
    convertState.currentQueueIndex = 0;
    presentQueueGroup(convertState.currentQueueIndex);
  }
  updateConvertButton();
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
