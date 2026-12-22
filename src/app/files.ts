import type { FileData, FileFormat } from "../FormatHandler.js";

export function escapeHtml(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Trigger a browser download from a blob URL */
export function triggerDownload(blobUrl: string, name: string) {
  const link = document.createElement("a");
  link.href = blobUrl;
  link.download = name;
  link.click();
}

/** Format byte count as human-readable size */
export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  return (bytes / (1024 * 1024 * 1024)).toFixed(1) + " GB";
}

/** Format elapsed milliseconds as human-readable duration */
export function formatElapsed(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const min = Math.floor(seconds / 60);
  const sec = seconds % 60;
  return `${min}m ${sec}s`;
}

/** Play a short chime via Web Audio API to signal conversion completion */
function playCompletionChime() {
  try {
    const ctx = new AudioContext();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.type = "sine";
    osc.frequency.setValueAtTime(880, ctx.currentTime);
    osc.frequency.setValueAtTime(1108.73, ctx.currentTime + 0.1);
    gain.gain.setValueAtTime(0.15, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.3);
    osc.start(ctx.currentTime);
    osc.stop(ctx.currentTime + 0.3);
    osc.onended = () => ctx.close();
  } catch { /* audio not available */ }
}

/** Send a browser notification if the tab is in the background */
function notifyIfBackground(title: string, body: string) {
  if (!document.hidden) return;
  if (Notification.permission === "granted") {
    new Notification(title, { body });
  } else if (Notification.permission !== "denied") {
    Notification.requestPermission().then(p => {
      if (p === "granted") new Notification(title, { body });
    });
  }
}

/** Notify + chime on conversion completion */
export function onConversionComplete(summary: string) {
  playCompletionChime();
  notifyIfBackground("Conversion complete", summary);
}

/** Copy file bytes to clipboard (images only — converts to PNG for clipboard compat) */
export async function copyToClipboard(bytes: Uint8Array, mime: string): Promise<boolean> {
  try {
    let blob: Blob;
    if (mime === "image/png") {
      blob = new Blob([bytes as BlobPart], { type: "image/png" });
    } else if (mime.startsWith("image/")) {
      // Clipboard API only supports PNG; convert via canvas
      const imgBlob = new Blob([bytes as BlobPart], { type: mime });
      const bitmap = await createImageBitmap(imgBlob);
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      canvas.getContext("2d")!.drawImage(bitmap, 0, 0);
      bitmap.close();
      blob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(b => b ? resolve(b) : reject(new Error("Canvas toBlob failed")), "image/png");
      });
    } else {
      return false;
    }
    await navigator.clipboard.write([
      new ClipboardItem({ [blob.type]: blob })
    ]);
    return true;
  } catch (e) {
    console.error("Copy to clipboard failed:", e);
    return false;
  }
}

// Expose for popup onclick handlers
(window as any)._copyToClipboard = copyToClipboard;

/** Image MIME prefixes eligible for clipboard copy */
const clipboardImageMimes = new Set([
  "image/png", "image/jpeg", "image/webp", "image/gif", "image/bmp",
  "image/avif", "image/svg+xml", "image/tiff"
]);

/**
 * What a batch was really saved as. Background removal turns formats without
 * transparency into .png, so the chosen output format may not match the files.
 */
export function getSavedFormat(files: FileData[], chosen: FileFormat): { label: string; mime: string } {
  const isPng = (f: FileData) => f.name.toLowerCase().endsWith(".png");
  if (chosen.extension === "png" || !files.some(isPng)) return { label: chosen.format, mime: chosen.mime };
  return files.every(isPng)
    ? { label: "png", mime: "image/png" }
    : { label: `${chosen.format} and png`, mime: chosen.mime };
}

/**
 * Build "Copy to Clipboard" button HTML for success popups.
 * Only returns markup when there's a single image output and the API is available.
 * Stores the bytes in a temporary window slot so the onclick can access them.
 */
export function getClipboardCopyHtml(files: FileData[], mime: string): string {
  if (files.length !== 1) return "";
  if (!clipboardImageMimes.has(mime)) return "";
  if (typeof navigator.clipboard?.write !== "function") return "";
  // Stash bytes so the inline onclick can reach them
  (window as any)._clipboardBytes = files[0].bytes;
  (window as any)._clipboardMime = mime;
  return `<button id="popup-copy-btn" class="popup-secondary-btn" onclick="(async()=>{` +
    `const btn=document.getElementById('popup-copy-btn');` +
    `btn.disabled=true;btn.textContent='Copying...';` +
    `const ok=await window._copyToClipboard(window._clipboardBytes,window._clipboardMime);` +
    `btn.textContent=ok?'Copied!':'Failed';` +
    `setTimeout(()=>{btn.disabled=false;btn.textContent='Copy to Clipboard'},1500)` +
    `})()">Copy to Clipboard</button>`;
}
