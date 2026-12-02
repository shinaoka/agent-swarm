/** Five-field cron (minute hour day-of-month month day-of-week), wall-clock in the configured zone. Lists, ranges, steps. */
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

import { offsetMs } from "./time.js";

export function parseCron(expr: string): Cron {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) throw new Error(`cron needs 5 fields: ${expr}`);
  const dow = field(f[4], 0, 7);
  if (dow.has(7)) dow.add(0);
  return { min: field(f[0], 0, 59), hour: field(f[1], 0, 23), dom: field(f[2], 1, 31), mon: field(f[3], 1, 12), dow, domAny: f[2] === "*", dowAny: f[4] === "*" };
}

/**
 * The first matching minute strictly after `after`, in `tz` (an IANA zone; the cron fields are wall-clock there). The
 * walk is done on a wall-clock Date (its UTC getters read as the zone's local fields); the offset is recomputed at the
 * answer, so a fixed-offset zone (Asia/Tokyo, UTC) is exact and a DST zone is right except within the change itself.
 */
export function nextAfter(expr: string | Cron, after: Date, tz = "UTC"): Date | undefined {
  const c = typeof expr === "string" ? parseCron(expr) : expr;
  const d = new Date(after.getTime() + offsetMs(after.getTime(), tz));
  d.setSeconds(0, 0);
  d.setUTCMinutes(d.getUTCMinutes() + 1);
  const limit = d.getTime() + 5 * 366 * 86_400_000;
  while (d.getTime() < limit) {
    if (!c.mon.has(d.getUTCMonth() + 1)) { d.setUTCMonth(d.getUTCMonth() + 1, 1); d.setUTCHours(0, 0, 0, 0); continue; }
    const dom = c.dom.has(d.getUTCDate()), dow = c.dow.has(d.getUTCDay());
    const dayOk = c.domAny || c.dowAny ? dom && dow : dom || dow;
    if (!dayOk) { d.setUTCDate(d.getUTCDate() + 1); d.setUTCHours(0, 0, 0, 0); continue; }
    if (!c.hour.has(d.getUTCHours())) { d.setUTCHours(d.getUTCHours() + 1, 0, 0, 0); continue; }
    if (!c.min.has(d.getUTCMinutes())) { d.setUTCMinutes(d.getUTCMinutes() + 1); continue; }
    return new Date(d.getTime() - offsetMs(d.getTime(), tz));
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
