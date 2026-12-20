const KEY = "tg.host-log";
const LIMIT = 400;
let pending: string[] = [];
const sanitize = (line: string) => line.replace(/^connected \(USB .*\)$/, "connected (goggles)");

export function readKeptLog(): string[] {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(value)
      ? value.filter((x): x is string => typeof x === "string").map(sanitize).slice(-LIMIT)
      : [];
  } catch { return []; }
}

export function writeKeptLog(line: string): void {
  const safeLine = sanitize(line);
  try {
    const stored = readKeptLog();
    const next = [...stored, ...pending, safeLine].slice(-LIMIT);
    localStorage.setItem(KEY, JSON.stringify(next));
    pending = [];
  } catch {
    pending = [...pending, safeLine].slice(-LIMIT);
  }
}
