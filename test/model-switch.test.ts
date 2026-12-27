import { describe, expect, it } from "vitest";
import type { CustomModel } from "../src/config.js";
import { atPeak, chooseCustom, resolveWithPlan } from "../src/model.js";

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

describe("a provider whose quota is gone (2026-12-10)", () => {
  it("is skipped whatever the clock says, and the other one is used", () => {
    const opencode = spec("opencode-go", [[1, 4], [6, 10]]);
    const ollama = spec("ollama-cloud", [[12, 18]]);
    // at 13 UTC ollama is at peak, so the clock would pick opencode — which is out of quota
    expect(chooseCustom(opencode, [ollama], at(13))?.provider).toBe("opencode-go");
    expect(chooseCustom(opencode, [ollama], at(13), ["opencode-go"])?.provider).toBe("ollama-cloud");
    // and if nothing is left, the configured provider is tried rather than failing in the chooser
    expect(chooseCustom(opencode, [ollama], at(13), ["opencode-go", "ollama-cloud"])?.provider).toBe("opencode-go");
  });
});

describe("a spec that names an exhausted provider (#2026-12-11)", () => {
  it("is rewritten to the chosen provider, so a subagent role cannot pin it", () => {
    const opencode = { ...spec("opencode-go", []), apiKeyEnv: "K" };
    const ollama = { ...spec("ollama-cloud", [[12, 18]]), apiKeyEnv: "K" };
    const cfg = { custom: opencode, alternates: [ollama], unavailable: ["opencode-go"] };
    const picked = resolveWithPlan("opencode-go/deepseek-v4.1-flash", cfg, at(13), { K: "x" });
    expect(picked.provider).toBe("ollama-cloud");
    // and a spec that names a healthy provider is left alone
    const kept = resolveWithPlan("ollama-cloud/deepseek-v4.1-flash", cfg, at(13), { K: "x" });
    expect(kept.provider).toBe("ollama-cloud");
  });
});

describe("a bare model name follows the chosen provider (2026-12-11)", () => {
  it("does not fall back to whichever alternate spells the name the same way", () => {
    const command = { ...spec("commandcode", []), model: "deepseek/deepseek-v4.1-flash", apiKeyEnv: "K" };
    const ollama = { ...spec("ollama-cloud", [[12, 18]]), apiKeyEnv: "K" };
    const cfg = { custom: command, alternates: [ollama], unavailable: [] as string[] };
    // the project's model is spelled the ollama way; the primary is Command Code
    const picked = resolveWithPlan("deepseek-v4.1-flash", cfg, at(2), { K: "x" });
    expect(picked.provider).toBe("commandcode");
  });
});

describe("a provider that answered the probe is used even though it is listed (#2026-12-11)", () => {
  it("comes back without editing the list, and goes out again when the probe says so", () => {
    const opencode = spec("opencode-go", [[1, 4], [6, 10]]);
    const ollama = spec("ollama-cloud", [[12, 18]]);
    // 13 UTC: the clock would take opencode, which is listed as unavailable
    expect(chooseCustom(opencode, [ollama], at(13), ["opencode-go"])?.provider).toBe("ollama-cloud");
    // …unless it answered the six-hourly probe
    expect(chooseCustom(opencode, [ollama], at(13), ["opencode-go"], ["opencode-go"])?.provider).toBe("opencode-go");
  });
});

describe("a provider the owner moved away from is retired (#304)", () => {
  const command = spec("commandcode", []);
  const ollama = spec("ollama-cloud", []);
  const fireworks = { ...spec("fireworks", []), model: "accounts/fireworks/models/deepseek-v4p1-flash-1214" };

  it("is never chosen, also when a stored probe says it is healthy", () => {
    const chosen = chooseCustom(command, [ollama, fireworks], at(20), ["commandcode", "ollama-cloud"], ["ollama-cloud"], ["ollama-cloud"]);
    expect(chosen?.provider).toBe("fireworks");
  });

  it("a spec naming a retired provider is rewritten to the chosen one", () => {
    const picked = resolveWithPlan("ollama-cloud/deepseek-v4.1-flash", { custom: command, alternates: [ollama, fireworks], unavailable: ["commandcode", "ollama-cloud"], retired: ["ollama-cloud"] }, at(20), { KEY: "x" });
    expect(picked.provider).toBe("fireworks");
  });

  it("the superagent and the leads choose the same provider from the same state", async () => {
    const { usableAgainFor } = await import("../src/provider-health.js");
    const { providerLabel } = await import("../src/model.js");
    const project = { custom: command, alternates: [ollama, fireworks], unavailable: ["commandcode", "ollama-cloud"], retired: ["ollama-cloud"] };
    // a stored healthy probe for the retired provider: it is ignored by both
    const health = { "ollama-cloud": { at: at(19).toISOString(), ok: true }, commandcode: { at: at(19).toISOString(), ok: true } };
    const usableAgain = usableAgainFor(project, health, at(20));
    expect(usableAgain).toEqual(["commandcode"]);
    const superagent = providerLabel({ ...project, usableAgain }, at(20));
    const lead = resolveWithPlan(project.custom.model, { ...project, usableAgain }, at(20), { KEY: "x" });
    expect(superagent).toBe("commandcode/deepseek-v4.1-flash");
    expect(`${lead.provider}/${lead.id}`).toBe(superagent);
  });
});
