import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GhCli, callerSite } from "../src/github.js";
import { tmp } from "./helpers.js";

describe("every GitHub call leaves a line (#130)", () => {
  it("records the time, the agent, the program path and the command, and its failure", async () => {
    const dir = tmp();
    const log = join(dir, "gh-calls.jsonl");
    const gh = new GhCli(1000, async (args) => {
      if (args[1] === "repos/org/repo/pulls/1") return JSON.stringify({ number: 1, title: "t", state: "open", head: { sha: "abc" }, user: { login: "x" }, labels: [], comments: 0, updated_at: "2026-12-13T04:00:00Z" });
      if (args[1]?.startsWith("repos/org/repo/pulls/1/reviews")) return "[]";
      if (args[0] === "api" && args[1] === "rate_limit") return JSON.stringify({ resources: { graphql: { used: 1, remaining: 4999, reset: 1797300000 }, core: { used: 1, remaining: 4999, reset: 1797300000 } } });
      if (args[1]?.startsWith("repos/org/repo/pulls/2")) throw new Error("GraphQL: API rate limit already exceeded");
      return "{}";
    }, { logPath: log, agent: "lead-demo", now: () => new Date("2026-12-13T04:10:00Z") });
    await gh.pr("org/repo", 1).catch(() => undefined);
    await gh.pr("org/repo", 2).catch(() => undefined);
    const lines = readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const calls = lines.filter((l) => l.site !== "quota");
    expect(calls[0]).toMatchObject({ at: "2026-12-13T04:10:00.000Z", agent: "lead-demo", status: "ok" });
    expect(calls[0].cmd).toContain("pulls/1"); // the PR read is REST now (#166)
    expect(calls[0].site).toMatch(/test|gh-log|unknown/);
    expect(calls.some((l) => /^fail .*rate limit/.test(l.status))).toBe(true);
  });

  it("names the calling file, not this one", () => {
    expect(callerSite()).not.toMatch(/github\.(ts|js)$/);
  });
});

describe("a number that cannot be an artifact (#130)", () => {
  it("is refused before the call, so a check cannot poll it once a tick", async () => {
    const calls: string[][] = [];
    const gh = new GhCli(1000, async (args) => { calls.push(args); return "{}"; });
    await expect(gh.issue("org/repo", 0)).rejects.toThrow(/positive integer/);
    await expect(gh.pr("org/repo", -3)).rejects.toThrow(/positive integer/);
    expect(calls).toHaveLength(0);
  });
});
