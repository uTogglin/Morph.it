/** What the parts of the Convert page share: the lists and the running conversion. */
import type { ConvertSettings } from "../../convert-settings/model.ts";
import type { ConvertPathNode } from "../../FormatHandler.js";

export const convertState = {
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
