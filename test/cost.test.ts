import { describe, expect, it } from "vitest";
import { costOf, ratesAt } from "../src/cost.js";

const base = { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 };
const windows = [{ from: 16 * 60 + 30, to: 30, input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 }];
const usage = { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 0 };

describe("the cost of a message", () => {
  it("uses the base rates outside the windows and the window's rates inside", () => {
    const peak = Date.parse("2026-12-02T12:00:00Z");
    expect(ratesAt(base, windows, peak)).toEqual(base);
    const off = Date.parse("2026-12-02T18:00:00Z"); // 18:00 UTC: inside 16:30..00:30
    expect(ratesAt(base, windows, off)).toEqual({ input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 });
    const afterMidnight = Date.parse("2026-12-02T00:10:00Z"); // the window wraps
    expect(ratesAt(base, windows, afterMidnight)).toEqual({ input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 });
  });
  it("prices each token kind at the rate in effect", () => {
    expect(costOf(usage, Date.parse("2026-12-02T12:00:00Z"), base, windows)).toBeCloseTo(0.3 + 1.2 + 0.006, 6);
    expect(costOf(usage, Date.parse("2026-12-02T18:00:00Z"), base, windows)).toBeCloseTo(0.15 + 0.6 + 0.003, 6);
  });
  it("has no window at the boundary (to is exclusive)", () => {
    expect(ratesAt(base, windows, Date.parse("2026-12-02T16:30:00Z"))).toEqual({ input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 });
    expect(ratesAt(base, windows, Date.parse("2026-12-02T00:30:00Z"))).toEqual(base);
  });
});
