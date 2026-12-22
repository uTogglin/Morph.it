import type { FileData } from "../../FormatHandler.js";
import { downloadFile } from "../../app/output-tray.ts";
import { updateConvertButton } from "./results.ts";
import { createTar } from "../../handlers/archive.js";
import { withUniqueNames } from "../../utils/file-utils.ts";
import { autoSelectInputFormat, presentQueueGroup, renderFilePreviews } from "./files.ts";
import { filterButtonList } from "./formats.ts";
import { convertState } from "./state.ts";
import JSZip from "jszip";
import { gzip as pakoGzip } from "pako";

const ui = {
  convertButton: document.querySelector("#convert-button") as HTMLButtonElement,
  inputList: document.querySelector("#from-list") as HTMLDivElement,
  outputList: document.querySelector("#to-list") as HTMLDivElement,
  inputSearch: document.querySelector("#search-from") as HTMLInputElement,
  archiveFmtBtns: document.querySelectorAll(".archive-fmt-btn") as NodeListOf<HTMLButtonElement>,
  createArchiveBtn: document.querySelector("#create-archive-btn") as HTMLButtonElement,
};

/** Temporarily exit queue mode so archive sees all files */
function suspendQueueForArchive() {
  if (!convertState.queueSuspended && convertState.allUploadedFiles.length > 0) {
    convertState.queueSuspended = true;
    convertState.selectedFiles = [...convertState.allUploadedFiles];
    renderFilePreviews(convertState.selectedFiles);
    // Clear format selections since all-files view doesn't map to one input format
    const prevInput = ui.inputList.querySelector(".selected");
    if (prevInput) prevInput.className = "";
    const prevOutput = ui.outputList.querySelector(".selected");
    if (prevOutput) prevOutput.className = "";
    ui.convertButton.className = "disabled";
    updateConvertButton();
    ui.inputSearch.value = "";
    filterButtonList(ui.inputList, "");
  }
}

/** Restore queue grouping after archive mode is exited */
export function restoreQueueFromArchive() {
  if (!convertState.queueSuspended) return;
  convertState.queueSuspended = false;
  if (convertState.conversionQueue.length > 1) {
    presentQueueGroup(convertState.currentQueueIndex);
  } else if (convertState.allUploadedFiles.length > 0) {
    convertState.selectedFiles = [...convertState.allUploadedFiles];
    renderFilePreviews(convertState.selectedFiles);
    autoSelectInputFormat(convertState.selectedFiles[0]);
  }
}

// Archive format toggle buttons
ui.archiveFmtBtns.forEach(btn => {
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    btn.classList.toggle("selected");
    const anySelected = Array.from(ui.archiveFmtBtns).some(b => b.classList.contains("selected"));
    ui.createArchiveBtn.className = anySelected ? "" : "disabled";

    if (anySelected) {
      suspendQueueForArchive();
    } else {
      restoreQueueFromArchive();
    }
  });
});

ui.createArchiveBtn.addEventListener("click", async () => {
  const selectedFormats = Array.from(ui.archiveFmtBtns)
    .filter(b => b.classList.contains("selected"))
    .map(b => b.getAttribute("data-format")!);

  if (!selectedFormats.length) return;
  const archiveFiles = convertState.allUploadedFiles.length ? convertState.allUploadedFiles : convertState.selectedFiles;
  if (!archiveFiles.length) return alert("No files uploaded.");

  let inputFileData: FileData[] = [];
  for (const file of archiveFiles) {
    const buffer = await file.arrayBuffer();
    inputFileData.push({ name: file.name, bytes: new Uint8Array(buffer) });
  }
  inputFileData = withUniqueNames(inputFileData);

  window.showPopup("<h2>Creating archives...</h2>");
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));

  try {
    for (const fmt of selectedFormats) {
      window.showPopup(`<h2>Creating ${fmt.toUpperCase()} archive...</h2>`);
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));

      switch (fmt) {
        case "zip": {
          const zip = new JSZip();
          for (let i = 0; i < inputFileData.length; i++) {
            zip.file(inputFileData[i].name, inputFileData[i].bytes);
            if (i % 10 === 9) {
              await new Promise(r => requestAnimationFrame(r));
            }
          }
          const out = await zip.generateAsync({ type: "uint8array" });
          downloadFile(out, "archive.zip");
          break;
        }
        case "tar": {
          downloadFile(await createTar(inputFileData), "archive.tar");
          break;
        }
        case "tgz": {
          downloadFile(pakoGzip(await createTar(inputFileData)), "archive.tar.gz");
          break;
        }
        case "gz": {
          for (const f of inputFileData) {
            downloadFile(pakoGzip(f.bytes), f.name + ".gz");
          }
          break;
        }
        case "7z": {
          window.showPopup("<h2>Loading 7-Zip tools...</h2>");
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const SevenZip = (await import("7z-wasm")).default;
          const { cdnUrlPreload: _preload, cdnUrlSync: _sync } = await import("../../cdn.js");
          await _preload("sevenZip");
          const sz = await SevenZip({ locateFile: () => _sync("sevenZip") });
          for (let i = 0; i < inputFileData.length; i++) {
            sz.FS.writeFile(inputFileData[i].name, inputFileData[i].bytes);
            if (i % 10 === 9) {
              await new Promise(r => requestAnimationFrame(r));
            }
          }
          sz.callMain(["a", "-t7z", "archive.7z", ...inputFileData.map(f => f.name)]);
          downloadFile(sz.FS.readFile("archive.7z"), "archive.7z");
          break;
        }
      }
    }

    window.showPopup(
      `<h2>Done!</h2>` +
      `<p>Created ${selectedFormats.length} archive${selectedFormats.length > 1 ? "s" : ""}.</p>` +
      `<button onclick="window.hidePopup()">OK</button>`
    );
  } catch (e) {
    window.hidePopup();
    alert("Error creating archive:\n" + e);
    console.error(e);
  }
});
