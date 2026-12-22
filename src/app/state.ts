/** What the pages share while the site is open. Settings that are kept are in settings/store.ts. */
import type { FileData } from "../FormatHandler.js";

export type Tool = "convert" | "compress" | "image" | "quick-image" | "speech" | "summarize" | "ocr" | "pdf-editor" | "editor";

export const state = {
  /** The open tool, or null on the home page */
  activeTool: null as Tool | null,
  /** Files selected for conversion */
  selectedFiles: [] as File[],
  /** All files from the original upload (before queue splitting) */
  allUploadedFiles: [] as File[],
  /** Queue for mixed-category batch conversion */
  conversionQueue: [] as File[][],
  currentQueueIndex: 0,
  /** True when all uploaded files share the same media category */
  isSameCategoryBatch: false,
  /** Name of the folder picked via "Open Folder", or null if files were added individually */
  activeFolderName: null as string | null,
  /** Last converted files (for redirect to another tool) */
  lastConvertedFiles: [] as FileData[],
};
