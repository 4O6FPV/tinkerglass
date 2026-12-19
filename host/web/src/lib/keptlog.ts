const KEY = "tg.host-log";
const LIMIT = 400;
export function readKeptLog(): string[] {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(value) ? value.filter((x): x is string => typeof x === "string").slice(-LIMIT) : [];
  } catch { return []; }
}
export function writeKeptLog(line: string): void {
  try {
    const stored = readKeptLog();
    localStorage.setItem(KEY, JSON.stringify([...stored, line].slice(-LIMIT)));
  } catch { /* private mode or quota */ }
}
