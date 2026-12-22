import { icon } from "../ui/icons.ts";
import { escapeHtml, html } from "../ui/kit.ts";
import { infoOf, TOOLS, type Tool } from "../ui/tools.ts";

const TOOL_NAMES = new Set<string>([...TOOLS.map(t => t.tool), "image"]);

// ── Recent file history ─────────────────────────────────────────────────────
interface RecentEntry { name: string; tool: string; time: number; }
const RECENT_KEY = "convert-recent-files";
const RECENT_MAX = 10;

function getRecentFiles(): RecentEntry[] {
  try { return JSON.parse(localStorage.getItem(RECENT_KEY) || "[]"); } catch { return []; }
}
export function saveRecentFile(name: string, tool: string) {
  const list = getRecentFiles();
  list.unshift({ name, tool, time: Date.now() });
  // Deduplicate by name+tool, keep latest
  const seen = new Set<string>();
  const deduped = list.filter(e => {
    const key = e.name + "|" + e.tool;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(deduped.slice(0, RECENT_MAX))); } catch {}
}

/** Shows the list on the empty Convert page, if there is anything in it */
export function showRecentFiles(show: boolean) {
  const entries = show ? getRecentFiles() : [];
  document.getElementById("recent-history")!.classList.toggle("hidden", entries.length === 0);
  document.getElementById("recent-list")!.replaceChildren(...entries.map(entry => {
    const info = infoOf(TOOL_NAMES.has(entry.tool) ? entry.tool as Tool : "convert");
    return html<HTMLAnchorElement>(`<a class="recent-item" href="#${info.hash}">
      <div class="recent-item-icon">${icon(info.icon)}</div>
      <div class="recent-item-info">
        <div class="recent-item-name">${escapeHtml(entry.name)}</div>
        <div class="recent-item-meta">${info.name}</div>
      </div>
      <span class="recent-item-time">${formatTimeAgo(entry.time)}</span></a>`);
  }));
}
function formatTimeAgo(ts: number) {
  const diff = Date.now() - ts;
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "Just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(ts).toLocaleDateString();
}

// Clear recent history
document.getElementById("recent-clear")?.addEventListener("click", () => {
  try { localStorage.removeItem(RECENT_KEY); } catch {}
  showRecentFiles(false);
});
