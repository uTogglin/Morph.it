/** Keeps the errors and warnings of this visit for "Problems" in the settings. They stay on the device. */
export interface LogEntry { level: "error" | "warn"; msg: string; time: string }

const entries: LogEntry[] = [];
const listeners = new Set<() => void>();
const MAX = 1000;

function textOf(a: unknown): string {
  if (a instanceof Error) return `${a.message}${a.stack ? "\n" + a.stack : ""}`;
  if (typeof a === "object" && a !== null) { try { return JSON.stringify(a, null, 2); } catch { return String(a); } }
  return String(a);
}
function add(level: LogEntry["level"], args: unknown[]) {
  const now = new Date();
  const time = [now.getHours(), now.getMinutes(), now.getSeconds()].map(n => String(n).padStart(2, "0")).join(":");
  entries.push({ level, msg: args.map(textOf).join(" "), time });
  if (entries.length > MAX) entries.splice(0, entries.length - MAX);
  for (const listener of listeners) listener();
}

export const log = {
  get entries(): readonly LogEntry[] { return entries; },
  /** To paste into a report */
  get text() { return entries.map(e => `[${e.time}] ${e.level.toUpperCase()} ${e.msg}`).join("\n"); },
  clear() { entries.length = 0; for (const listener of listeners) listener(); },
  onChange(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
};

const consoleError = console.error.bind(console), consoleWarn = console.warn.bind(console);
console.error = (...args: unknown[]) => { consoleError(...args); add("error", args); };
console.warn = (...args: unknown[]) => { consoleWarn(...args); add("warn", args); };
