// ── In-app console log capture ─────────────────────────────────────────────
interface AppLogEntry { level: "error" | "warn" | "info"; msg: string; time: string; }
export const appLogBuffer: AppLogEntry[] = [];

function _fmtArg(a: unknown): string {
  if (a instanceof Error) return `${a.message}${a.stack ? "\n" + a.stack : ""}`;
  if (typeof a === "object" && a !== null) { try { return JSON.stringify(a, null, 2); } catch { return String(a); } }
  return String(a);
}

let _errorCount = 0;
function _appendAppLog(level: AppLogEntry["level"], args: unknown[]) {
  const msg = args.map(_fmtArg).join(" ");
  const now = new Date();
  const time = [now.getHours(), now.getMinutes(), now.getSeconds()]
    .map(n => n.toString().padStart(2, "0")).join(":");
  const entry: AppLogEntry = { level, msg, time };
  appLogBuffer.push(entry);
  if (appLogBuffer.length > 1000) appLogBuffer.splice(0, appLogBuffer.length - 1000);
  if (level === "error") _errorCount++;
  const badge = document.getElementById("log-badge");
  if (badge) {
    badge.textContent = String(_errorCount);
    badge.classList.toggle("hidden", _errorCount === 0);
  }
  const list = document.getElementById("app-log-list");
  if (list) {
    // Prepend new entry instead of full rebuild
    const empty = list.querySelector(".app-log-empty");
    if (empty) empty.remove();
    const row = document.createElement("div");
    row.className = `app-log-row app-log-${entry.level}`;
    const timeEl = document.createElement("span"); timeEl.className = "app-log-time"; timeEl.textContent = entry.time;
    const lbl = document.createElement("span"); lbl.className = "app-log-level"; lbl.textContent = entry.level.toUpperCase();
    const msgEl = document.createElement("span"); msgEl.className = "app-log-msg"; msgEl.textContent = entry.msg;
    row.append(timeEl, lbl, msgEl);
    list.prepend(row);
  }
}

export function _renderAppLogInto(list: HTMLElement) {
  list.innerHTML = "";
  if (appLogBuffer.length === 0) {
    const empty = document.createElement("p");
    empty.className = "app-log-empty";
    empty.textContent = "No activity logged yet.";
    list.appendChild(empty);
    return;
  }
  for (const entry of [...appLogBuffer].reverse()) {
    const row = document.createElement("div");
    row.className = `app-log-row app-log-${entry.level}`;
    const time = document.createElement("span"); time.className = "app-log-time"; time.textContent = entry.time;
    const lbl  = document.createElement("span"); lbl.className  = "app-log-level"; lbl.textContent = entry.level.toUpperCase();
    const msgEl = document.createElement("span"); msgEl.className = "app-log-msg"; msgEl.textContent = entry.msg;
    row.append(time, lbl, msgEl);
    list.appendChild(row);
  }
}

const _origConsoleError = console.error.bind(console);
const _origConsoleWarn  = console.warn.bind(console);
console.error = (...args: unknown[]) => { _origConsoleError(...args); _appendAppLog("error", args); };
console.warn  = (...args: unknown[]) => { _origConsoleWarn(...args);  _appendAppLog("warn",  args); };
