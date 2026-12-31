import { describe, expect, it } from "vitest";
import { buildCustomModel, resolveModel } from "../src/model.js";
import { firstReadAppliesTo, firstReadTask, modelIdFamily, onlySkippedPaths, sanitizeFirstRead } from "../src/first-read.js";
import { changedPaths } from "../src/owner-merge.js";

describe("the first_read configuration and helpers (#323)", () => {
  it("parses [first_read] with defaults and refuses a bad entry", async () => {
    const { parseProject } = await import("../src/config.js");
    const base = `name = "d"\n[matrix]\naccount_id = "A"\nowner = "@o:x"\nowner_room = "!r:x"\n[models]\nsuperagent = "ollama-cloud/glm-5.3-flash"\n`;
    const fr = parseProject(base + `\n[first_read]\nmodel = "fireworks/accounts/fireworks/models/glm-5p3-flash"\n`).firstRead;
    expect(fr).toEqual({ model: "fireworks/accounts/fireworks/models/glm-5p3-flash", repos: ["*"], skip: [], maxDiffKiB: 300, dailyCost: 5 });
    const full = parseProject(base + `\n[first_read]\nmodel = "m/x"\nrepos = ["org/repo"]\nskip = ["data/**"]\nmax_diff_kib = 100\ndaily_cost = 2\n`).firstRead;
    expect(full).toEqual({ model: "m/x", repos: ["org/repo"], skip: ["data/**"], maxDiffKiB: 100, dailyCost: 2 });
    expect(() => parseProject(base + `\n[first_read]\nrepos = "*"\n`)).toThrow(/first_read\.model/);
    expect(() => parseProject(base + `\n[first_read]\nmodel = "m/x"\nrepos = "every"\n`)).toThrow(/first_read\.repos/);
    expect(parseProject(base).firstRead).toBeUndefined();
  });

  it("reads a configured provider's other model id (a configured provider serves any model)", () => {
    const custom = { provider: "fireworks", model: "accounts/fireworks/models/deepseek-v4p1-flash-1214", api: "openai-completions", baseUrl: "https://api.fireworks.ai/inference/v1", apiKeyEnv: "FW_KEY", contextWindow: 1000000, maxTokens: 100, reasoning: true, input: ["text"], cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 } } as any;
    const m = resolveModel("fireworks/accounts/fireworks/models/glm-5p3-flash", custom, { FW_KEY: "k" });
    expect(m.provider).toBe("fireworks");
    expect(m.id).toBe("accounts/fireworks/models/glm-5p3-flash");
    expect(m.baseUrl).toBe("https://api.fireworks.ai/inference/v1");
    expect(buildCustomModel(custom, { FW_KEY: "k" }).id).toBe("accounts/fireworks/models/deepseek-v4p1-flash-1214");
  });

  it("the reader's family, the skip paths, the task and the sanitised findings", () => {
    expect(modelIdFamily("fireworks/accounts/fireworks/models/glm-5p3-flash")).toBe("glm");
    expect(modelIdFamily("fireworks/accounts/fireworks/models/kimi-k3p2-flash")).toBe("kimi");
    expect(modelIdFamily("deepseek/deepseek-v4.1-flash")).toBe("pi-deepseek");
    expect(firstReadAppliesTo({ model: "m", repos: ["*"], skip: [], maxDiffKiB: 1, dailyCost: 1 }, "org/repo")).toBe(true);
    expect(firstReadAppliesTo({ model: "m", repos: ["org/a"], skip: [], maxDiffKiB: 1, dailyCost: 1 }, "org/b")).toBe(false);
    expect(onlySkippedPaths(changedPaths("diff --git a/data/x.csv b/data/x.csv\ndiff --git a/docs/results/y.md b/docs/results/y.md"), ["data/**", "docs/results/**"])).toBe(true);
    expect(onlySkippedPaths(changedPaths("diff --git a/data/x.csv b/data/x.csv\ndiff --git a/src/a.rs b/src/a.rs"), ["data/**"])).toBe(false);
    expect(firstReadTask({ repo: "org/repo", pr: 21, title: "t", author: "a", head: "h1" })).toContain("org/repo#21");
    expect(firstReadTask({ repo: "org/repo", pr: 21, head: "h2", prevHead: "h1", prevFindings: "- x" })).toContain("previous head h1");
    const clean = sanitizeFirstRead("Verdict: APPROVE abcdef1\nsrc/a.rs:1 — bug — blocking\nCHANGES_REQUESTED ok");
    expect(clean).not.toContain("APPROVE");
    expect(clean).not.toContain("CHANGES_REQUESTED");
    expect(clean).not.toMatch(/Verdict:/);
    expect(clean).toContain("src/a.rs:1 — bug — blocking");
  });
});
