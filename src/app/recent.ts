/** The names of the last finished files, kept on this device */
import { TOOLS, type Tool } from "../ui/tools.ts";

export interface RecentFile { name: string; tool: Tool; time: number }

const KEY = "convert-recent-files";
const MAX_FILES = 10;
const NAMES = new Set<string>([...TOOLS.map(t => t.tool), "image"]);

export function getRecentFiles(): RecentFile[] {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) || "[]") as RecentFile[];
    return list.map(f => NAMES.has(f.tool) ? f : { ...f, tool: "convert" });
  } catch { return []; }
}

export function saveRecentFile(name: string, tool: string) {
  const list = [{ name, tool, time: Date.now() }, ...getRecentFiles().filter(f => f.name !== name || f.tool !== tool)];
  try { localStorage.setItem(KEY, JSON.stringify(list.slice(0, MAX_FILES))); } catch {}
}

export function clearRecentFiles() {
  try { localStorage.removeItem(KEY); } catch {}
}

export function timeAgo(time: number): string {
  const minutes = Math.floor((Date.now() - time) / 60_000);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const midnight = new Date().setHours(0, 0, 0, 0);
  if (time >= midnight) { const hours = Math.floor(minutes / 60); return `${hours} hour${hours === 1 ? "" : "s"} ago`; }
  const days = Math.ceil((midnight - time) / 86_400_000);
  if (days === 1) return "Yesterday";
  return days < 7 ? `${days} days ago` : new Date(time).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}
