export interface TimelineRow { t: number; source: string; raw: string; line: string }

// Bridge and kernel wall times drift with each uptime estimate. Compare the
// source timestamp and text instead, keeping duplicate rows within one tick.
export class TimelineWindow {
  private previous = new Map<string, number>();

  push(rows: TimelineRow[], limit = Infinity): string[] {
    const next = new Map<string, number>(), counts = new Map<string, number>();
    const fresh: string[] = [];
    for (let i = rows.length - 1; i >= 0; i--) {
      const { source, raw, line } = rows[i];
      const count = counts.get(source) ?? 0;
      counts.set(source, count + 1);
      const key = source + "\0" + raw;
      const occurrence = (next.get(key) ?? 0) + 1;
      next.set(key, occurrence);
      if (count < limit && occurrence > (this.previous.get(key) ?? 0)) fresh.push(line);
    }
    this.previous = next;
    return fresh.reverse();
  }
}
