import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CustomModel } from "../src/config.js";
import { PROBE_EVERY_MS, probeProvider, readHealth, recovered, writeHealth } from "../src/provider-health.js";

const at = (h: number) => new Date(Date.UTC(2026, 11, 11, h, 0));
const model = (over: Partial<CustomModel> = {}): CustomModel => ({
  provider: "opencode-go", model: "deepseek-v4.1-flash", api: "openai-completions", baseUrl: "https://example.test/v1", apiKeyEnv: "KEY",
  contextWindow: 1000, maxTokens: 100, reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, ...over,
});

describe("a provider that answers again comes back by itself", () => {
  it("is probed with a tiny request, and only a 200 counts", async () => {
    const ok = await probeProvider(model(), { KEY: "k" }, at(0)); // fetch is not mocked: a bad URL is "not ok"
    expect(ok.ok).toBe(false);
    const noKey = await probeProvider(model(), {}, at(0));
    expect(noKey).toMatchObject({ ok: false, why: "KEY is not set" });
  });

  it("is let back into the choice for six hours after a good probe, and not after that", () => {
    const dir = mkdtempSync(join(tmpdir(), "health-"));
    const good = { at: at(0).toISOString(), ok: true };
    writeHealth(dir, { "opencode-go": good });
    expect(readHealth(dir)["opencode-go"]).toMatchObject({ ok: true });
    expect(recovered(readHealth(dir), ["opencode-go"], at(1))).toEqual(["opencode-go"]);
    // the six-hour window has passed: the next probe decides again
    expect(recovered(readHealth(dir), ["opencode-go"], new Date(at(0).getTime() + PROBE_EVERY_MS + 60_000))).toEqual([]);
    // a failed probe never brings one back
    writeHealth(dir, { "opencode-go": { at: at(0).toISOString(), ok: false, why: "HTTP 429" } });
    expect(recovered(readHealth(dir), ["opencode-go"], at(1))).toEqual([]);
  });
});

describe("a retired provider is never recovered by a probe (#304)", () => {
  it("usableAgainFor leaves it out even when it answered", async () => {
    const { usableAgainFor } = await import("../src/provider-health.js");
    const at = (n: number) => new Date(Date.UTC(2026, 11, 7, n, 30));
    const health = { "ollama-cloud": { at: at(1).toISOString(), ok: true }, "opencode-go": { at: at(1).toISOString(), ok: true } };
    const project = { unavailable: ["ollama-cloud", "opencode-go"], retired: ["ollama-cloud"] };
    expect(usableAgainFor(project, health, at(2))).toEqual(["opencode-go"]);
    expect(usableAgainFor(project, health, new Date(at(1).getTime() + PROBE_EVERY_MS + 60_000))).toEqual([]);
  });
});
