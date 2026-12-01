/** Five-field cron (minute hour day-of-month month day-of-week), local time. Lists, ranges, steps. */
export interface Cron { min: Set<number>; hour: Set<number>; dom: Set<number>; mon: Set<number>; dow: Set<number>; domAny: boolean; dowAny: boolean }

function field(s: string, lo: number, hi: number): Set<number> {
  const out = new Set<number>();
  for (const part of s.split(",")) {
    const [range, stepS] = part.split("/");
    const step = stepS ? Number(stepS) : 1;
    if (!Number.isInteger(step) || step < 1) throw new Error(`bad cron step: ${part}`);
    let a = lo, b = hi;
    if (range !== "*") {
      const [x, y] = range.split("-");
      a = Number(x);
      b = y === undefined ? (stepS ? hi : a) : Number(y);
    }
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < lo || b > hi || a > b) throw new Error(`bad cron field: ${part}`);
    for (let v = a; v <= b; v += step) out.add(v);
  }
  return out;
}

export function parseCron(expr: string): Cron {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) throw new Error(`cron needs 5 fields: ${expr}`);
  const dow = field(f[4], 0, 7);
  if (dow.has(7)) dow.add(0);
  return { min: field(f[0], 0, 59), hour: field(f[1], 0, 23), dom: field(f[2], 1, 31), mon: field(f[3], 1, 12), dow, domAny: f[2] === "*", dowAny: f[4] === "*" };
}

/** The first matching minute strictly after `after`; undefined if none within five years. */
export function nextAfter(expr: string | Cron, after: Date): Date | undefined {
  const c = typeof expr === "string" ? parseCron(expr) : expr;
  const d = new Date(after.getTime());
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  const limit = after.getTime() + 5 * 366 * 86_400_000;
  while (d.getTime() < limit) {
    if (!c.mon.has(d.getMonth() + 1)) { d.setMonth(d.getMonth() + 1, 1); d.setHours(0, 0, 0, 0); continue; }
    const dom = c.dom.has(d.getDate()), dow = c.dow.has(d.getDay());
    const dayOk = c.domAny || c.dowAny ? dom && dow : dom || dow;
    if (!dayOk) { d.setDate(d.getDate() + 1); d.setHours(0, 0, 0, 0); continue; }
    if (!c.hour.has(d.getHours())) { d.setHours(d.getHours() + 1, 0, 0, 0); continue; }
    if (!c.min.has(d.getMinutes())) { d.setMinutes(d.getMinutes() + 1); continue; }
    return d;
  }
  return undefined;
}

/**
 * The shortest gap, in minutes, between two consecutive firings of a schedule, found over its next `samples` firings
 * from a fixed reference time (so the answer does not depend on when it is asked). A schedule that fires once has no gap.
 */
export function minGapMinutes(expr: string, samples = 400): number {
  const c = parseCron(expr);
  let prev = nextAfter(c, new Date(2026, 0, 1, 0, 0, 0));
  let gap = Infinity;
  for (let i = 0; i < samples && prev; i++) {
    const next = nextAfter(c, prev);
    if (!next) break;
    gap = Math.min(gap, (next.getTime() - prev.getTime()) / 60_000);
    prev = next;
  }
  return gap;
}
