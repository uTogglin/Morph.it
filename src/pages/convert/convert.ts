import type { ConvertPathNode, FileData, FileFormat, FormatHandler } from "../../FormatHandler.js";
import { formatElapsed, formatFileSize, getClipboardCopyHtml, getSavedFormat, onConversionComplete } from "../../app/files.ts";
import { downloadFile } from "../../app/output-tray.ts";
import { applyToolProcessing, attachRedirectHandlers, getRedirectSuggestionHtml, getVideoCompressionHtml } from "../../app/processing.ts";
import { state } from "../../app/state.ts";
import { initConvertSettings } from "../../convert-settings/panel.ts";
import { settings } from "../../settings/store.ts";
import { initSvgTracePanel } from "../../svg-trace-panel.ts";
import { withUniqueNames } from "../../utils/file-utils.ts";
import { cancelWarmUp } from "../../warm-up.ts";
import { getCompressionNotesHtml } from "../compress/compress.ts";
import { _failureReasons, type BatchFileState, checkMemoryForFiles, convertFileDirectly, getFailureReasonsHtml, runConcurrent, showBatchProgressPopup, showConversionFailedPopup } from "./engine.ts";
import { presentQueueGroup } from "./files.ts";
import { allOptions, findInputOption, getGroupInputOptions, inputKey } from "./inputs.ts";
import { convertState } from "./state.ts";
import JSZip from "jszip";

const ui = {
  convertButton: document.querySelector("#convert-button") as HTMLButtonElement,
  inputList: document.querySelector("#from-list") as HTMLDivElement,
  outputList: document.querySelector("#to-list") as HTMLDivElement,
};

initSvgTracePanel(ui.inputList, ui.outputList, () => state.selectedFiles);
const convertSettings = initConvertSettings({
  inputList: ui.inputList, outputList: ui.outputList, convertButton: ui.convertButton, allOptions
});

ui.convertButton.onclick = async function () {

  cancelWarmUp();

  const inputFiles = state.selectedFiles;

  if (inputFiles.length === 0) {
    return alert("Select an input file.");
  }

  // ── Memory safety check ──
  if (!checkMemoryForFiles(inputFiles)) return;

  // ── Process mode: resize / remove background without conversion ──
  if (ui.convertButton.hasAttribute("data-process-mode")) {
    try {
      window.showPopup("<h2>Processing...</h2>");
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

      let fileData: FileData[] = [];
      for (const file of inputFiles) {
        const buf = await file.arrayBuffer();
        fileData.push({ name: file.name, bytes: new Uint8Array(buf) });
      }

      fileData = withUniqueNames(await applyToolProcessing(fileData));

      // Image tools: processing now handled via miniPaint action bar
      {
        if (fileData.length === 1) {
          downloadFile(fileData[0].bytes, fileData[0].name);
        } else if (settings.zipResults) {
          const zip = new JSZip();
          for (let i = 0; i < fileData.length; i++) {
            zip.file(fileData[i].name, fileData[i].bytes);
            if (i % 10 === 9) {
              await new Promise(r => requestAnimationFrame(r));
            }
          }
          const zipBytes = await zip.generateAsync({ type: "uint8array" });
          downloadFile(zipBytes, "processed.zip");
        } else {
          for (const f of fileData) {
            downloadFile(f.bytes, f.name);
          }
        }

        const totalSize = fileData.reduce((s, f) => s + f.bytes.length, 0);
        const compressionHtml = getVideoCompressionHtml(inputFiles, fileData);
        window.showPopup(
          `<h2>Processed ${fileData.length} file${fileData.length !== 1 ? "s" : ""}!</h2>` +
          `<p>Total size: ${formatFileSize(totalSize)}</p>` +
          compressionHtml +
          (state.activeTool === "compress" ? getCompressionNotesHtml() : "") +
          (fileData.length > 1 && settings.zipResults ? `<p>Results delivered as a ZIP archive.</p>` : ``) +
          `<button onclick="window.hidePopup()">OK</button>`
        );
      }
    } catch (e) {
      window.hidePopup();
      alert("Error during processing:\n" + e);
      console.error(e);
    }
    return;
  }

  const outputButton = document.querySelector("#to-list .selected");
  if (!outputButton) return alert("Specify output file format.");
  const outputOption = allOptions[Number(outputButton.getAttribute("format-index"))];
  const outputFormat = outputOption.format;
  const _convertStartTime = Date.now();
  _failureReasons.clear();
  convertState.settings = convertSettings.current(settings.removeBg);

  try {

    if (state.isSameCategoryBatch && state.allUploadedFiles.length > 1) {
      // ── Same-category batch: group by exact MIME, convert all, zip if multiple outputs ──
      const groups = new Map<string, { files: File[], inputOption: { format: FileFormat; handler: FormatHandler } }>();
      for (const file of inputFiles) {
        const opt = findInputOption(file);
        if (!opt) {
          alert(`Could not determine format for "${file.name}".`);
          return;
        }
        const key = `${opt.format.mime}|${opt.format.format}`;
        if (!groups.has(key)) groups.set(key, { files: [], inputOption: opt });
        groups.get(key)!.files.push(file);
      }

      // Flatten all files across groups for individual processing
      const allFileEntries: { file: File; inputOption: { format: FileFormat; handler: FormatHandler } }[] = [];
      for (const group of groups.values()) {
        for (const f of group.files) {
          allFileEntries.push({ file: f, inputOption: group.inputOption });
        }
      }

      // Pre-read all files into memory in parallel
      window.showPopup("<h2>Loading files...</h2>");
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const fileDataMap = new Map<File, FileData>();
      await Promise.all(allFileEntries.map(async ({ file }) => {
        const buf = await file.arrayBuffer();
        fileDataMap.set(file, { name: file.name, bytes: new Uint8Array(buf) });
      }));

      // Batch state for progress tracking and per-file cancel
      const batchStates: BatchFileState[] = allFileEntries.map(({ file, inputOption }) => ({
        file,
        inputOption,
        status: "queued" as const,
        result: null,
        cancelToken: { cancelled: false },
      }));

      convertState.batchCancelled = false;
      convertState.inBatch = true;

      // ── Step 1: find a conversion route per input format, using its first file ──
      // A route found for JPG may go through a handler that can't read TIFF.
      const routeKey = (s: BatchFileState) => `${s.inputOption.format.mime}|${s.inputOption.format.format}`;
      const cachedRoutes = new Map<string, ConvertPathNode[] | null>();

      for (const state of batchStates) {
        const { format } = state.inputOption;
        if (!convertState.settings && format.mime === outputFormat.mime && format.format === outputFormat.format) continue;
        if (convertState.batchCancelled) break;
        if (cachedRoutes.has(routeKey(state))) continue;
        if (state.cancelToken.cancelled) continue;

        state.status = "converting";
        showBatchProgressPopup(batchStates);
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

        const fd = fileDataMap.get(state.file)!;
        const output = await window.tryConvertByTraversing([fd], state.inputOption, outputOption);
        // A file at fault says nothing about the others, so they take the same route
        cachedRoutes.set(routeKey(state), output ? output.path : convertState.failure?.path ?? null);
        if (output) {
          state.result = output.files;
          state.status = "done";
        } else {
          state.status = convertState.cancelled ? "skipped" : "failed";
        }
      }

      // ── Step 2: convert remaining files in parallel using cached route ──
      const concurrency = Math.min(navigator.hardwareConcurrency || 4, 6);

      // Handle same-format pass-throughs immediately
      for (const state of batchStates) {
        if (state.status !== "queued") continue;
        if (!convertState.settings && state.inputOption.format.mime === outputFormat.mime && state.inputOption.format.format === outputFormat.format) {
          state.result = [fileDataMap.get(state.file)!];
          state.status = "done";
        }
      }

      showBatchProgressPopup(batchStates);

      if (!convertState.batchCancelled) {
        const remaining = batchStates.filter(s => s.status === "queued" && cachedRoutes.get(routeKey(s)));

        const tasks = remaining.map(state => async () => {
          if (convertState.batchCancelled || state.cancelToken.cancelled) {
            state.status = "skipped";
            showBatchProgressPopup(batchStates);
            return;
          }

          state.status = "converting";
          showBatchProgressPopup(batchStates);

          const fd = fileDataMap.get(state.file)!;
          try {
            const result = await convertFileDirectly(fd, cachedRoutes.get(routeKey(state))!, state.cancelToken);
            if (result) {
              state.result = result;
              state.status = "done";
            } else {
              state.status = state.cancelToken.cancelled ? "skipped" : "failed";
            }
          } catch (e) {
            console.error(`Failed to convert ${fd.name}:`, e);
            state.status = "failed";
          }

          showBatchProgressPopup(batchStates);
        });

        await runConcurrent(tasks, concurrency);
      }

      // Mark any still-queued files as skipped (e.g. if route was never found)
      for (const state of batchStates) {
        if (state.status === "queued") state.status = "skipped";
      }

      convertState.inBatch = false;

      // Collect results
      const allOutputFiles: FileData[] = [];
      const batchFailures: string[] = [];
      const batchSkipped: string[] = [];
      for (const state of batchStates) {
        if (state.status === "done" && state.result) {
          allOutputFiles.push(...state.result);
        } else if (state.status === "failed") {
          batchFailures.push(state.file.name);
        } else if (state.status === "skipped") {
          batchSkipped.push(state.file.name);
        }
      }

      if (allOutputFiles.length === 0) {
        if (batchFailures.length > 0) {
          window.showPopup(
            `<h2>Conversion failed</h2>` +
            `<p>All ${batchFailures.length} file${batchFailures.length !== 1 ? "s" : ""} failed to convert.</p>` +
            `<p style="opacity:0.7;font-size:0.9em">${batchFailures.join(", ")}</p>` +
            getFailureReasonsHtml() +
            `<button onclick="window.hidePopup()">OK</button>`
          );
        } else {
          window.hidePopup();
        }
        return;
      }

      const processedOutputFiles = withUniqueNames(await applyToolProcessing(allOutputFiles));

      if (processedOutputFiles.length === 1) {
        downloadFile(processedOutputFiles[0].bytes, processedOutputFiles[0].name);
      } else if (settings.zipResults) {
        const zip = new JSZip();
        for (let i = 0; i < processedOutputFiles.length; i++) {
          zip.file(processedOutputFiles[i].name, processedOutputFiles[i].bytes);
          if (i % 10 === 9) {
            await new Promise(r => requestAnimationFrame(r));
          }
        }
        const zipBytes = await zip.generateAsync({ type: "uint8array" });
        downloadFile(zipBytes, "converted.zip");
      } else {
        for (const f of processedOutputFiles) downloadFile(f.bytes, f.name);
      }

      const totalSize = processedOutputFiles.reduce((s, f) => s + f.bytes.length, 0);
      const compressionHtml = getVideoCompressionHtml(inputFiles, processedOutputFiles);
      state.lastConvertedFiles = processedOutputFiles;
      const saved = getSavedFormat(processedOutputFiles, outputFormat);
      const redirectHtml1 = getRedirectSuggestionHtml(processedOutputFiles);
      const failureHtml1 = batchFailures.length > 0
        ? `<p style="color:#e74c3c"><b>${batchFailures.length} file${batchFailures.length !== 1 ? "s" : ""} failed:</b> ${batchFailures.join(", ")}</p>`
        : ``;
      const skippedHtml1 = batchSkipped.length > 0
        ? `<p style="opacity:0.7"><b>${batchSkipped.length} file${batchSkipped.length !== 1 ? "s" : ""} skipped</b></p>`
        : ``;
      window.showPopup(
        `<h2>Converted ${processedOutputFiles.length} file${processedOutputFiles.length !== 1 ? "s" : ""} to ${saved.label}!</h2>` +
        `<p>Total size: ${formatFileSize(totalSize)} — took ${formatElapsed(Date.now() - _convertStartTime)}</p>` +
        compressionHtml +
        failureHtml1 +
        getFailureReasonsHtml() +
        skippedHtml1 +
        (processedOutputFiles.length > 1 && settings.zipResults ? `<p>Results delivered as a ZIP archive.</p>` : ``) +
        `<div class="popup-actions">` +
        getClipboardCopyHtml(processedOutputFiles, saved.mime) +
        `<button onclick="window.hidePopup()">OK</button>` +
        `</div>` +
        redirectHtml1
      );
      attachRedirectHandlers();
      onConversionComplete(`${processedOutputFiles.length} file${processedOutputFiles.length !== 1 ? "s" : ""} converted to ${saved.label}`);

    } else if (state.conversionQueue.length > 1) {
      // ── Mixed-category queue: convert current group, advance queue ──
      const inputButton = document.querySelector("#from-list .selected");
      if (!inputButton) return alert("Specify input file format.");
      const inputOption = allOptions[Number(inputButton.getAttribute("format-index"))];
      const inputOptions = getGroupInputOptions(inputFiles, inputOption);

      // Pre-read files in parallel
      const inputFileData: FileData[] = [];
      const fileOptions: typeof inputOption[] = [];
      const passThroughFiles: { name: string; bytes: Uint8Array }[] = [];
      const readResults = await Promise.all(inputFiles.map(async (inputFile) => {
        const inputBuffer = await inputFile.arrayBuffer();
        return { file: inputFile, bytes: new Uint8Array(inputBuffer) };
      }));
      for (const { file, bytes } of readResults) {
        const option = inputOptions.get(file)!;
        if (!convertState.settings && inputKey(option) === inputKey(outputOption)) {
          downloadFile(bytes, file.name);
          passThroughFiles.push({ name: file.name, bytes });
        } else {
          inputFileData.push({ name: file.name, bytes });
          fileOptions.push(option);
        }
      }

      const queueSuccessFiles: FileData[] = [];
      const queueFailures: string[] = [];
      const queueSkipped: string[] = [];

      if (inputFileData.length > 0) {
        // Build batch states for per-file cancel UI
        const queueBatchStates: BatchFileState[] = inputFileData.map((fd, i) => ({
          file: new File([], fd.name), // only the name is used
          inputOption: fileOptions[i],
          status: "queued" as const,
          result: null,
          cancelToken: { cancelled: false },
        }));

        convertState.batchCancelled = false;
        convertState.inBatch = true;

        // Step 1: find a route per input format, with its first file
        const cachedRoutes = new Map<string, ConvertPathNode[] | null>();
        for (const [i, state] of queueBatchStates.entries()) {
          const key = inputKey(state.inputOption);
          if (convertState.batchCancelled) break;
          if (cachedRoutes.has(key) || state.cancelToken.cancelled) continue;
          state.status = "converting";
          if (inputFileData.length > 1) showBatchProgressPopup(queueBatchStates);
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

          const output = await window.tryConvertByTraversing([inputFileData[i]], state.inputOption, outputOption);
          cachedRoutes.set(key, output ? output.path : convertState.failure?.path ?? null);
          if (output) {
            queueSuccessFiles.push(...output.files);
            state.status = "done";
          } else {
            state.status = convertState.cancelled ? "skipped" : "failed";
            (convertState.cancelled ? queueSkipped : queueFailures).push(inputFileData[i].name);
          }
        }

        // Step 2: convert remaining files in parallel
        if (!convertState.batchCancelled && inputFileData.length > 1) {
          const concurrency = Math.min(navigator.hardwareConcurrency || 4, 6);
          const remaining = queueBatchStates.filter(s => s.status === "queued" && cachedRoutes.get(inputKey(s.inputOption)));
          const remainingData = inputFileData.filter((_, idx) => remaining.includes(queueBatchStates[idx]));

          showBatchProgressPopup(queueBatchStates);

          const tasks = remaining.map((state, taskIdx) => async () => {
            if (convertState.batchCancelled || state.cancelToken.cancelled) {
              state.status = "skipped";
              queueSkipped.push(remainingData[taskIdx].name);
              showBatchProgressPopup(queueBatchStates);
              return;
            }

            state.status = "converting";
            showBatchProgressPopup(queueBatchStates);

            const fd = remainingData[taskIdx];
            try {
              const result = await convertFileDirectly(fd, cachedRoutes.get(inputKey(state.inputOption))!, state.cancelToken);
              if (result) {
                state.result = result;
                state.status = "done";
              } else {
                state.status = state.cancelToken.cancelled ? "skipped" : "failed";
                (state.cancelToken.cancelled ? queueSkipped : queueFailures).push(fd.name);
              }
            } catch (e) {
              console.error(`Failed to convert ${fd.name}:`, e);
              state.status = "failed";
              queueFailures.push(fd.name);
            }

            showBatchProgressPopup(queueBatchStates);
          });

          await runConcurrent(tasks, concurrency);
          // In the order of the files, whichever was done first
          for (const state of remaining) if (state.result) queueSuccessFiles.push(...state.result);
        }

        // Mark any still-queued as skipped
        for (const state of queueBatchStates) {
          if (state.status === "queued") {
            state.status = "skipped";
            queueSkipped.push(state.file.name);
          }
        }

        convertState.inBatch = false;

        if (queueSuccessFiles.length > 0) {
          const processedQueueFiles = withUniqueNames(await applyToolProcessing(queueSuccessFiles));
          if (processedQueueFiles.length === 1) {
            downloadFile(processedQueueFiles[0].bytes, processedQueueFiles[0].name);
          } else if (settings.zipResults) {
            const zip = new JSZip();
            for (let i = 0; i < processedQueueFiles.length; i++) {
              zip.file(processedQueueFiles[i].name, processedQueueFiles[i].bytes);
              if (i % 10 === 9) {
                await new Promise(r => requestAnimationFrame(r));
              }
            }
            const zipBytes = await zip.generateAsync({ type: "uint8array" });
            downloadFile(zipBytes, "converted.zip");
          } else {
            for (const file of processedQueueFiles) {
              downloadFile(file.bytes, file.name);
            }
          }
        } else if (queueFailures.length > 0) {
          window.showPopup(
            `<h2>Conversion failed</h2>` +
            `<p>All ${queueFailures.length} file${queueFailures.length !== 1 ? "s" : ""} in this group failed to convert.</p>` +
            `<p style="opacity:0.7;font-size:0.9em">${queueFailures.join(", ")}</p>` +
            getFailureReasonsHtml() +
            `<button onclick="window.hidePopup()">OK</button>`
          );
          return;
        } else if (convertState.batchCancelled) {
          window.hidePopup();
          return;
        }
      }

      // Advance to next queue group
      state.currentQueueIndex++;
      if (state.currentQueueIndex < state.conversionQueue.length) {
        const queueFailureHtml = queueFailures.length > 0
          ? `<p style="color:#e74c3c"><b>${queueFailures.length} file${queueFailures.length !== 1 ? "s" : ""} failed:</b> ${queueFailures.join(", ")}</p>`
          : ``;
        window.showPopup(
          `<h2>Group ${state.currentQueueIndex} of ${state.conversionQueue.length} done!</h2>` +
          `<p>Advancing to next group...</p>` +
          queueFailureHtml +
          `<button onclick="window.hidePopup()">OK</button>`
        );
        setTimeout(() => {
          window.hidePopup();
          presentQueueGroup(state.currentQueueIndex);
        }, 1000);
      } else {
        state.conversionQueue = [];
        state.currentQueueIndex = 0;
        const queueFailureHtml = queueFailures.length > 0
          ? `<p style="color:#e74c3c"><b>${queueFailures.length} file${queueFailures.length !== 1 ? "s" : ""} failed:</b> ${queueFailures.join(", ")}</p>`
          : ``;
        window.showPopup(
          `<h2>All conversions complete!</h2>` +
          `<p>All ${state.allUploadedFiles.length} files have been converted — took ${formatElapsed(Date.now() - _convertStartTime)}</p>` +
          queueFailureHtml +
          `<button onclick="window.hidePopup()">OK</button>`
        );
        onConversionComplete(`All ${state.allUploadedFiles.length} files converted`);
      }

    } else {
      // ── Single file or single-type group ──
      const inputButton = document.querySelector("#from-list .selected");
      if (!inputButton) return alert("Specify input file format.");
      const inputOption = allOptions[Number(inputButton.getAttribute("format-index"))];
      const inputOptions = getGroupInputOptions(inputFiles, inputOption);

      // Pre-read all files in parallel
      const readResults = await Promise.all(inputFiles.map(async (inputFile) => {
        const inputBuffer = await inputFile.arrayBuffer();
        return { file: inputFile, bytes: new Uint8Array(inputBuffer) };
      }));

      const inputFileData: FileData[] = [];
      const fileOptions: typeof inputOption[] = [];
      for (const { file, bytes } of readResults) {
        const option = inputOptions.get(file)!;
        if (!convertState.settings && inputKey(option) === inputKey(outputOption)) {
          downloadFile(bytes, file.name);
        } else {
          inputFileData.push({ name: file.name, bytes });
          fileOptions.push(option);
        }
      }

      if (inputFileData.length === 0) return;

      const singleResults: FileData[] = [];
      const singleFailures: string[] = [];
      const singleSkipped: string[] = [];
      const isMultiFile = inputFileData.length > 1;

      // Build batch states for multi-file per-file cancel UI
      const singleBatchStates: BatchFileState[] = inputFileData.map((fd, i) => ({
        file: new File([], fd.name), // only the name is used
        inputOption: fileOptions[i],
        status: "queued" as const,
        result: null,
        cancelToken: { cancelled: false },
      }));

      convertState.batchCancelled = false;
      convertState.inBatch = isMultiFile;

      if (!isMultiFile) {
        // Single file — use existing sequential approach
        window.showPopup("<h2>Finding conversion route...</h2>");
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));

        const singleFile = inputFileData[0];
        const state = singleBatchStates[0];
        state.status = "converting";
        try {
          const output = await window.tryConvertByTraversing([singleFile], inputOption, outputOption);
          if (output) {
            singleResults.push(...output.files);
            state.status = "done";
          } else {
            state.status = convertState.cancelled ? "skipped" : "failed";
            (convertState.cancelled ? singleSkipped : singleFailures).push(singleFile.name);
          }
        } catch (e) {
          console.error(`Failed to convert ${singleFile.name}:`, e);
          state.status = "failed";
          singleFailures.push(singleFile.name);
        }
      } else {
        // Multi-file — parallel conversion with route caching

        // Step 1: find a route per input format, with its first file
        const cachedRoutes = new Map<string, ConvertPathNode[] | null>();
        for (const [i, state] of singleBatchStates.entries()) {
          const key = inputKey(state.inputOption);
          if (convertState.batchCancelled) break;
          if (cachedRoutes.has(key) || state.cancelToken.cancelled) continue;
          state.status = "converting";
          if (inputFileData.length > 1) showBatchProgressPopup(singleBatchStates);
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

          const output = await window.tryConvertByTraversing([inputFileData[i]], state.inputOption, outputOption);
          cachedRoutes.set(key, output ? output.path : convertState.failure?.path ?? null);
          if (output) {
            singleResults.push(...output.files);
            state.status = "done";
          } else {
            state.status = convertState.cancelled ? "skipped" : "failed";
            (convertState.cancelled ? singleSkipped : singleFailures).push(inputFileData[i].name);
          }
        }

        // Step 2: convert remaining files in parallel
        if (!convertState.batchCancelled && inputFileData.length > 1) {
          const concurrency = Math.min(navigator.hardwareConcurrency || 4, 6);
          const remaining = singleBatchStates.filter(s => s.status === "queued" && cachedRoutes.get(inputKey(s.inputOption)));
          const remainingData = inputFileData.filter((_, idx) => remaining.includes(singleBatchStates[idx]));

          showBatchProgressPopup(singleBatchStates);

          const tasks = remaining.map((state, taskIdx) => async () => {
            if (convertState.batchCancelled || state.cancelToken.cancelled) {
              state.status = "skipped";
              singleSkipped.push(remainingData[taskIdx].name);
              showBatchProgressPopup(singleBatchStates);
              return;
            }

            state.status = "converting";
            showBatchProgressPopup(singleBatchStates);

            const fd = remainingData[taskIdx];
            try {
              const result = await convertFileDirectly(fd, cachedRoutes.get(inputKey(state.inputOption))!, state.cancelToken);
              if (result) {
                state.result = result;
                state.status = "done";
              } else {
                state.status = state.cancelToken.cancelled ? "skipped" : "failed";
                (state.cancelToken.cancelled ? singleSkipped : singleFailures).push(fd.name);
              }
            } catch (e) {
              console.error(`Failed to convert ${fd.name}:`, e);
              state.status = "failed";
              singleFailures.push(fd.name);
            }

            showBatchProgressPopup(singleBatchStates);
          });

          await runConcurrent(tasks, concurrency);
          // In the order of the files, whichever was done first
          for (const state of remaining) if (state.result) singleResults.push(...state.result);
        }

        // Mark any still-queued as skipped
        for (const state of singleBatchStates) {
          if (state.status === "queued") {
            state.status = "skipped";
            singleSkipped.push(state.file.name);
          }
        }
      }

      convertState.inBatch = false;

      if (singleResults.length === 0) {
        if (singleFailures.length > 0) {
          if (singleFailures.length === 1 && inputFileData.length === 1) {
            showConversionFailedPopup(inputOption.format.format, outputOption.format.format);
          } else {
            window.showPopup(
              `<h2>Conversion failed</h2>` +
              `<p>All ${singleFailures.length} files failed to convert.</p>` +
              `<p style="opacity:0.7;font-size:0.9em">${singleFailures.join(", ")}</p>` +
              getFailureReasonsHtml() +
              `<button onclick="window.hidePopup()">OK</button>`
            );
          }
        } else {
          // Nothing failed, so the user cancelled
          window.hidePopup();
        }
        return;
      }

      const processedSingleFiles = withUniqueNames(await applyToolProcessing(singleResults));
      if (processedSingleFiles.length === 1) {
        downloadFile(processedSingleFiles[0].bytes, processedSingleFiles[0].name);
      } else if (settings.zipResults) {
        const zip = new JSZip();
        for (let i = 0; i < processedSingleFiles.length; i++) {
          zip.file(processedSingleFiles[i].name, processedSingleFiles[i].bytes);
          if (i % 10 === 9) {
            await new Promise(r => requestAnimationFrame(r));
          }
        }
        const zipBytes = await zip.generateAsync({ type: "uint8array" });
        downloadFile(zipBytes, "converted.zip");
      } else {
        for (const file of processedSingleFiles) {
          downloadFile(file.bytes, file.name);
        }
      }

      const singleTotalSize = processedSingleFiles.reduce((s, f) => s + f.bytes.length, 0);
      const compressionHtml = getVideoCompressionHtml(inputFiles, processedSingleFiles);
      state.lastConvertedFiles = processedSingleFiles;
      const saved = getSavedFormat(processedSingleFiles, outputOption.format);
      const redirectHtml3 = getRedirectSuggestionHtml(processedSingleFiles);
      const singleFailureHtml = singleFailures.length > 0
        ? `<p style="color:#e74c3c"><b>${singleFailures.length} file${singleFailures.length !== 1 ? "s" : ""} failed:</b> ${singleFailures.join(", ")}</p>`
        : ``;
      const singleSkippedHtml = singleSkipped.length > 0
        ? `<p style="opacity:0.7"><b>${singleSkipped.length} file${singleSkipped.length !== 1 ? "s" : ""} skipped</b></p>`
        : ``;
      window.showPopup(
        `<h2>Converted ${processedSingleFiles.length} file${processedSingleFiles.length !== 1 ? "s" : ""} to ${saved.label}!</h2>` +
        `<p>Size: ${formatFileSize(singleTotalSize)} — took ${formatElapsed(Date.now() - _convertStartTime)}</p>` +
        compressionHtml +
        singleFailureHtml +
        getFailureReasonsHtml() +
        singleSkippedHtml +
        (processedSingleFiles.length > 1 && settings.zipResults ? `<p>Results delivered as a ZIP archive.</p>` : ``) +
        `<div class="popup-actions">` +
        getClipboardCopyHtml(processedSingleFiles, saved.mime) +
        `<button onclick="window.hidePopup()">OK</button>` +
        `</div>` +
        redirectHtml3
      );
      attachRedirectHandlers();
      onConversionComplete(`${processedSingleFiles.length} file${processedSingleFiles.length !== 1 ? "s" : ""} converted to ${saved.label}`);
    }

  } catch (e) {

    console.error(e);
    window.showPopup(
      `<h2>Conversion failed</h2>` +
      `<p>An unexpected error occurred during conversion.</p>` +
      `<p style="opacity:0.7;font-size:0.9em">${e instanceof Error ? e.message : String(e)}</p>` +
      `<p style="opacity:0.7;font-size:0.9em">Check the activity log in the top-right corner for details.</p>` +
      `<button onclick="window.hidePopup()">OK</button>`
    );

  } finally {
    convertState.settings = null;
  }

};
