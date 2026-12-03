import { describe, expect, it } from "vitest";
import { requiredContexts } from "../src/gates/contexts.js";

/** A fake `gh api` over a fixed world. */
function api(world: Record<string, unknown>) {
  return async (path: string) => {
    if (path in world) return world[path];
    throw new Error(`404 ${path}`);
  };
}

const repos = ["org/repo"];

describe("required-contexts", () => {
  it("reports a required context that no recent PR head produced", async () => {
    const world = {
      "repos/org/repo": { default_branch: "main" },
      "repos/org/repo/branches/main/protection/required_status_checks": { contexts: ["rustfmt", "repository rules review gate"] },
      "repos/org/repo/pulls?state=all&per_page=5&sort=created&direction=desc": [{ head: { sha: "a" } }, { head: { sha: "b" } }],
      "repos/org/repo/commits/a/check-runs?per_page=100": { check_runs: [{ name: "rustfmt" }] },
      "repos/org/repo/commits/a/status": { statuses: [] },
      "repos/org/repo/commits/b/check-runs?per_page=100": { check_runs: [{ name: "rustfmt" }, { name: "coverage" }] },
      "repos/org/repo/commits/b/status": { statuses: [] },
    };
    const out = await requiredContexts(["--repos", "org/repo"], { apiJson: api(world) });
    expect(out).toBe('org/repo: required context "repository rules review gate" (branch protection) was produced by none of the 2 most recent PR heads\n');
  });

  it("reads a ruleset's requirement too, and says nothing when everything is produced", async () => {
    const world = {
      "repos/org/repo": { default_branch: "main" },
      "repos/org/repo/rulesets": [{ id: 7, target: "branch" }],
      "repos/org/repo/rulesets/7": { name: "PR verification", rules: [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "PR verification section / body" }] } }] },
      "repos/org/repo/pulls?state=all&per_page=5&sort=created&direction=desc": [{ head: { sha: "a" } }],
      "repos/org/repo/commits/a/check-runs?per_page=100": { check_runs: [{ name: "PR verification section / body" }] },
      "repos/org/repo/commits/a/status": { statuses: [] },
    };
    expect(await requiredContexts(["--repos", "org/repo"], { apiJson: api(world) })).toBe("");
    // the same world without the producing check run
    const bad = { ...world, "repos/org/repo/commits/a/check-runs?per_page=100": { check_runs: [] } };
    expect(await requiredContexts(["--repos", "org/repo"], { apiJson: api(bad) })).toContain('"PR verification section / body" (ruleset "PR verification")');
  });

  it("counts a legacy commit status as produced, and needs --repos", async () => {
    const world = {
      "repos/org/repo": { default_branch: "main" },
      "repos/org/repo/branches/main/protection/required_status_checks": { contexts: ["ci/legacy"] },
      "repos/org/repo/pulls?state=all&per_page=5&sort=created&direction=desc": [{ head: { sha: "a" } }],
      "repos/org/repo/commits/a/check-runs?per_page=100": { check_runs: [] },
      "repos/org/repo/commits/a/status": { statuses: [{ context: "ci/legacy" }] },
    };
    expect(await requiredContexts(["--repos", "org/repo"], { apiJson: api(world) })).toBe("");
    await expect(requiredContexts([], { apiJson: api(world) })).rejects.toThrow(/--repos/);
  });
});
