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
  it("honours the weekdays: a weekday peak band does not apply on the weekend", () => {
    const peak = { from: 12 * 60, to: 18 * 60, input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0, days: [1, 2, 3, 4, 5] };
    const monday = Date.parse("2026-12-07T13:00:00Z"); // a Monday
    const saturday = Date.parse("2026-12-05T13:00:00Z");
    expect(ratesAt(base, [peak], monday)).toEqual({ input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 });
    expect(ratesAt(base, [peak], saturday)).toEqual(base);
    expect(ratesAt(base, [peak], Date.parse("2026-12-07T11:59:00Z"))).toEqual(base);
  });
  it("has no window at the boundary (to is exclusive)", () => {
    expect(ratesAt(base, windows, Date.parse("2026-12-02T16:30:00Z"))).toEqual({ input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 });
    expect(ratesAt(base, windows, Date.parse("2026-12-02T00:30:00Z"))).toEqual(base);
  });
});

describe("the cost of a call is the answering provider's (#307)", () => {
  const model = (provider: string, cost: any, windows?: any) => ({ provider, model: "m", api: "openai-completions", baseUrl: "https://example.test/v1", apiKeyEnv: "K", contextWindow: 1000, maxTokens: 100, reasoning: false, input: ["text"], cost, ...(windows ? { costWindows: windows } : {}) }) as any;
  it("prices with the provider that answered, and its own price windows", async () => {
    const { costFnFor } = await import("../src/cost.js");
    const first = model("commandcode", { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, [{ from: 0, to: 24 * 60, input: 99, output: 99, cacheRead: 0, cacheWrite: 0 }]);
    const second = model("fireworks", { input: 0.5, output: 1, cacheRead: 0, cacheWrite: 0 });
    const fn = costFnFor({ custom: first, alternates: [second] })!;
    const u = { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 };
    const t = Date.parse("2026-12-02T05:00:00Z");
    // the second provider answered: its base rate, and the first provider's window has no effect
    expect(fn(u, t, "fireworks")).toBeCloseTo(0.5, 6);
    expect(fn(u, t, "commandcode")).toBeCloseTo(99, 6); // its own window
    // a provider without configured rates: undefined, the caller uses the message's cost
    expect(fn(u, t, "openai")).toBeUndefined();
  });
});
