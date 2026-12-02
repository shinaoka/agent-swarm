import { describe, expect, it } from "vitest";
import { nextAfter } from "../src/cron.js";

const LOCAL = Intl.DateTimeFormat().resolvedOptions().timeZone;
const at = (...a: [number, number, number, number, number]) => new Date(a[0], a[1] - 1, a[2], a[3], a[4]);
const next = (expr: string, after: Date) => nextAfter(expr, after, LOCAL);

describe("cron", () => {
  it("every ten minutes", () => {
    expect(next("*/10 * * * *", at(2026, 1, 1, 10, 3))).toEqual(at(2026, 1, 1, 10, 10));
    expect(next("*/10 * * * *", at(2026, 1, 1, 10, 50))).toEqual(at(2026, 1, 1, 11, 0));
  });
  it("daily, rolling to the next day and month", () => {
    expect(next("0 8 * * *", at(2026, 1, 31, 9, 0))).toEqual(at(2026, 2, 1, 8, 0));
  });
  it("day of week", () => {
    // 2026-01-05 is a Monday
    expect(next("30 9 * * 1", at(2026, 1, 1, 0, 0))).toEqual(at(2026, 1, 5, 9, 30));
  });
  it("rejects a bad expression", () => {
    expect(() => nextAfter("*/0 * * * *", new Date())).toThrow();
    expect(() => nextAfter("* * *", new Date())).toThrow();
  });
});
