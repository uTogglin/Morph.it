/** What the engine and the page share about the running conversion */
import type { ConvertSettings } from "../../convert-settings/model.ts";
import type { ConvertPathNode } from "../../FormatHandler.js";

export const convertState = {
  /** Settings of the conversion that is running, or null if they are all on Auto */
  settings: null as ConvertSettings | null,
  /** The current file was skipped or cancelled */
  cancelled: false,
  /** Everything was cancelled */
  batchCancelled: false,
  /** Why the last file can't be converted by any route, and the route that showed it (fine for other files) */
  failure: null as { message: string, path: ConvertPathNode[] | null } | null,
};
