const KEY = "tg.host-log";
const LIMIT = 400;
let pending: string[] = [];
export function readKeptLog(): string[] {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(value) ? value.filter((x): x is string => typeof x === "string").slice(-LIMIT) : [];
  } catch { return []; }
}
export function writeKeptLog(line: string): void {
  try {
    const stored = readKeptLog();
    const next = [...stored, ...pending, line].slice(-LIMIT);
    localStorage.setItem(KEY, JSON.stringify(next));
    pending = [];
  } catch { pending.push(line); /* private mode or quota */ }
}
