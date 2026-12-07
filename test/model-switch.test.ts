import { describe, expect, it } from "vitest";
import type { CustomModel } from "../src/config.js";
import { atPeak, chooseCustom } from "../src/model.js";

const spec = (provider: string, peakUtc: Array<[number, number]>): CustomModel => ({
  provider, model: "deepseek-v4.1-flash", api: "openai-completions", baseUrl: "https://example.test/v1", apiKeyEnv: "KEY",
  contextWindow: 1000, maxTokens: 100, reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, peakUtc,
});
// A weekday at a given UTC hour.
const at = (hour: number) => new Date(Date.UTC(2026, 11, 7, hour, 30)); // 2026-12-07 is a Monday

describe("peak windows choose the provider", () => {
  it("picks the off-peak one, and the primary when both are", () => {
    const opencode = spec("opencode-go", [[1, 4], [6, 10]]);
    const ollama = spec("ollama-cloud", [[12, 18]]);
    expect(chooseCustom(opencode, [ollama], at(2))).toBe(ollama); // opencode at peak → ollama
    expect(chooseCustom(opencode, [ollama], at(13))).toBe(opencode); // ollama at peak → opencode
    expect(chooseCustom(opencode, [ollama], at(20))).toBe(opencode); // both off-peak → the primary
    expect(chooseCustom(opencode, [ollama], new Date(Date.UTC(2026, 11, 12, 13)))).toBe(opencode); // Saturday: no peak
  });

  it("reads the windows as weekdays in UTC", () => {
    const ollama = spec("ollama-cloud", [[12, 18]]);
    expect(atPeak(ollama, at(12))).toBe(true);
    expect(atPeak(ollama, at(17))).toBe(true);
    expect(atPeak(ollama, at(18))).toBe(false);
    expect(atPeak(ollama, new Date(Date.UTC(2026, 11, 13, 13)))).toBe(false); // Sunday
  });
});
