/** What the pages share while the site is open. Settings that are kept are in settings/store.ts. */
import type { Tool } from "../ui/tools.ts";

export type { Tool };

export const state = {
  /** The open tool, or null on the home page */
  activeTool: null as Tool | null,
};
