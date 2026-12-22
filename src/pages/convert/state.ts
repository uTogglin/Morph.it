/** What the parts of the Convert page share: the lists and the running conversion. */
import type { ConvertSettings } from "../../convert-settings/model.ts";
import type { ConvertPathNode, FileData } from "../../FormatHandler.js";

export const convertState = {
  /** Files of the group that is converted next */
  selectedFiles: [] as File[],
  /** All chosen files, before they are split into groups */
  allUploadedFiles: [] as File[],
  /** Groups of files of different kinds, converted one after the other */
  conversionQueue: [] as File[][],
  currentQueueIndex: 0,
  /** All chosen files are of the same kind (pictures, videos...) */
  isSameCategoryBatch: false,
  /** Name of the folder picked with "Open folder", or null if files were added one by one */
  activeFolderName: null as string | null,
  /** The last results, to go on with them in another tool */
  lastConvertedFiles: [] as FileData[],

  /** Category filters of the input and output lists */
  inputCategory: "all",
  outputCategory: "all",
  /** Whether archive mode temporarily suspended queue grouping */
  queueSuspended: false,

  /** Settings of the conversion that is running, or null if they are all on Auto */
  settings: null as ConvertSettings | null,
  /** The current file was skipped or cancelled */
  cancelled: false,
  /** Everything was cancelled */
  batchCancelled: false,
  inBatch: false,
  /** Why the last file can't be converted by any route, and the route that showed it (fine for other files) */
  failure: null as { message: string, path: ConvertPathNode[] | null } | null,
};
