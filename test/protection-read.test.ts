import { describe, expect, it } from "vitest";
import { GhCli } from "../src/github.js";

const REPO = "tensor4all/tenferro-rs";

describe("a branch protection that cannot be read is unknown, not 'no requirements' (#226)", () => {
  it("GhCli.protection omits `protected` and reports the 403 as an error, and reads rulesets separately", async () => {
    const calls: string[][] = [];
    const gh = new GhCli(60_000, (async (args: string[]) => {
        calls.push(args);
        const p = args.join(" ");
        if (p.includes("/branches/main/protection")) throw Object.assign(new Error("gh: Resource not accessible by integration (HTTP 403)"), { stderr: "Resource not accessible by integration" });
        if (p.includes("/rules/branches/main")) return JSON.stringify([{ type: "pull_request", ruleset_source_type: "Repository", ruleset_source: "main", parameters: { required_status_checks: [{ context: "verdict at head" }] } }]);
        if (p.endsWith("/rulesets")) return JSON.stringify([{ id: 7, name: "main", target: "branch", enforcement: "active" }]);
        if (p.endsWith("/rulesets/7")) return JSON.stringify({ id: 7, name: "main", target: "branch", enforcement: "active", conditions: { ref_name: { include: ["~DEFAULT_BRANCH"] } }, rules: [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "verdict at head" }] } }, { type: "pull_request", parameters: { required_approving_review_count: 1 } }] });
        if (p === "api repos/tensor4all/tenferro-rs --jq .default_branch") return JSON.stringify("main");
        return JSON.stringify({});
      }) as any, {});

    const p = await gh.protection(REPO);
    expect(p.protected).toBeUndefined(); // unknown, not false
    expect(p.error).toMatch(/protection read failed/);
    expect(p.error).toMatch(/403/);
    // the branch rules still name the required context, so a caller is not blind
    expect(p.rules[0]).toMatchObject({ type: "pull_request", required: ["verdict at head"] });

    const rs = await gh.rulesets(REPO);
    expect(rs.error).toBeUndefined();
    expect(rs.rulesets[0]).toMatchObject({ id: 7, name: "main", enforcement: "active", branches: ["~DEFAULT_BRANCH"] });
    expect(rs.rulesets[0].rules).toEqual([
      { type: "required_status_checks", required: ["verdict at head"] },
      { type: "pull_request", approvals: 1 },
    ]);
  });

  it("a 404 on the protection endpoint still means 'not protected' (no error)", async () => {
    const gh = new GhCli(60_000, (async (args: string[]) => {
        const p = args.join(" ");
        if (p.includes("/branches/main/protection")) throw Object.assign(new Error("gh: Branch not protected (HTTP 404)"), { stderr: "Branch not protected" });
        if (p.endsWith("/rules/branches/main")) return JSON.stringify([]);
        if (p === "api repos/org/repo --jq .default_branch") return JSON.stringify("main");
        return JSON.stringify({});
      }) as any, {});
    const p = await gh.protection("org/repo");
    expect(p.protected).toBe(false);
    expect(p.error).toBeUndefined();
  });

  it("a rulesets read that fails names the failure", async () => {
    const gh = new GhCli(60_000, (async (args: string[]) => {
        const p = args.join(" ");
        if (p.includes("/rulesets")) throw Object.assign(new Error("gh: Resource not accessible by integration (HTTP 403)"), { stderr: "Resource not accessible by integration" });
        return JSON.stringify({});
      }) as any, {});
    const rs = await gh.rulesets(REPO);
    expect(rs.rulesets).toEqual([]);
    expect(rs.error).toMatch(/403/);
  });
});
