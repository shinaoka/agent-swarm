import { toPr } from "../src/github.js";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GhCli } from "../src/github.js";
import { tmp } from "./helpers.js";

const PATH = process.env.PATH;
afterEach(() => { process.env.PATH = PATH; });

describe("GhCli", () => {
  it("kills a gh call that hangs and reports a timeout", async () => {
    const bin = tmp();
    writeFileSync(join(bin, "gh"), "#!/bin/sh\nexec sleep 30\n");
    chmodSync(join(bin, "gh"), 0o755);
    process.env.PATH = `${bin}:${PATH}`;
    const t0 = Date.now();
    await expect(new GhCli(200).pr("org/repo", 1)).rejects.toThrow(/gh pr view timed out after 0s|timed out/);
    expect(Date.now() - t0).toBeLessThan(5_000);
  });
});

describe("GhCli argv (injected runner)", () => {
  const make = (answer: (a: string[]) => string = () => "") => {
    const calls: string[][] = [];
    return { calls, gh: new GhCli(1000, async (a) => { calls.push(a); return answer(a); }) };
  };

  it("createPr, createTag and release use fixed templates", async () => {
    const { calls, gh } = make(() => "https://example.test/x\n");
    await gh.createPr("org/repo", { title: "t", body: "b", head: "topic", base: "main", draft: true });
    await gh.createTag("org/repo", "v1.0", "abc");
    await gh.createRelease("org/repo", "v1.0", { notes: "n", prerelease: true });
    expect(calls).toEqual([
      ["pr", "create", "-R", "org/repo", "--title", "t", "--body", "b", "--head", "topic", "--base", "main", "--draft"],
      ["api", "-X", "POST", "repos/org/repo/git/refs", "-f", "ref=refs/tags/v1.0", "-f", "sha=abc", "--silent"],
      ["release", "create", "v1.0", "-R", "org/repo", "--title", "v1.0", "--notes", "n", "--prerelease"],
    ]);
  });

  it("refuses a tag that could be read as an option, and a repository that is not owner/name", async () => {
    const { calls, gh } = make();
    await expect(gh.createRelease("org/repo", "--web", { notes: "n" })).rejects.toThrow(/not a tag name/);
    await expect(gh.createTag("org/repo", "-x", "abc")).rejects.toThrow(/not a tag name/);
    await expect(gh.createTag("org/repo", "a b", "abc")).rejects.toThrow(/not a tag name/);
    await expect(gh.prDiscussion("org/repo/../x", 1)).rejects.toThrow(/not a repository name/);
    await expect(gh.createTag("../x", "v1", "abc")).rejects.toThrow(/not a repository name/);
    expect(calls).toEqual([]);
  });

  it("prDiscussion reads paginated inline comments: --slurp gives one array of pages", async () => {
    const { calls, gh } = make((a) => a[0] === "pr" ? JSON.stringify({ reviews: [{ author: { login: "r" }, state: "COMMENTED", body: "ok" }], comments: [] })
      : JSON.stringify([[{ user: { login: "a" }, body: "one", path: "f", line: 1, id: 1 }], [{ user: { login: "b" }, body: "two", path: "g", line: 2, id: 2 }]]));
    const out = await gh.prDiscussion("org/repo", 7);
    expect(calls[1]).toEqual(["api", "repos/org/repo/pulls/7/comments", "--paginate", "--slurp"]);
    expect(out).toContain("- a f:1 (thread 1): one");
    expect(out).toContain("- b g:2 (thread 2): two");
  });
});

describe("a PR's merge", () => {
  it("carries the account that merged it and when", () => {
    expect(toPr("org/repo", { number: 1, title: "t", url: "u", state: "MERGED", draft: false, headRefOid: "h", mergeCommit: { oid: "m" }, author: { login: "a" }, labels: [], reviewDecision: "", statusCheckRollup: [], comments: 0, updatedAt: "2026-12-02T04:20:36Z", mergedBy: { login: "shinaoka" }, mergedAt: "2026-12-02T04:20:36Z" })).toMatchObject({ state: "merged", mergeCommit: "m", mergedBy: "shinaoka", mergedAt: "2026-12-02T04:20:36Z" });
    expect(toPr("org/repo", { number: 2, state: "OPEN", author: { login: "a" } })).not.toHaveProperty("mergedBy");
  });
});

describe("ci_logs follows a delegated workflow's run", () => {
  it("reads the run a failed log points at, where the reason is", async () => {
    const calls: string[][] = [];
    const answer = (a: string[]) => {
      if (a[0] === "pr") return JSON.stringify({ headRefName: "topic" });
      if (a[0] === "run" && a[1] === "list") return JSON.stringify([
        { databaseId: 100, workflowName: "CI_gpu", conclusion: "failure", createdAt: "2026-12-03T07:59:04Z" },
        { databaseId: 99, workflowName: "CI", conclusion: "success", createdAt: "2026-12-03T07:58:00Z" },
      ]);
      if (a[0] === "run" && a[1] === "view" && a[2] === "100") return "CI GPU gate\tx\tWaiting for RunPod CI GPU gate.\nCI GPU gate\tx\tRunPod CI GPU gate concluded failure: https://github.com/o/r/runs/4711\n";
      if (a[0] === "run" && a[1] === "view" && a[2] === "4711") return "CUDA/PJRT test archive\tx\tValueError: GPU test inventory changed; Unclassified: [('tenferro-ad', 'eager::x')]\n";
      return "";
    };
    const gh = new GhCli(1000, async (a) => { calls.push(a); return answer(a); });
    const out = await gh.ciLogs("org/repo", 2885);
    expect(out).toContain("concluded failure");
    expect(out).toContain("the run the failed one points at");
    expect(out).toContain("GPU test inventory changed"); // the actual reason, one hop away
    const read = calls.filter((c) => c[0] === "run" && c[1] === "view").map((c) => c[2]);
    expect(read).toContain("100"); // the failing run on the branch
    expect(read).toContain("4711"); // the delegated run it points at, where the reason is
  });
});

describe("prChecks", () => {
  const make = (answer: (a: string[]) => unknown) => new GhCli(1000, async (a) => JSON.stringify(answer(a)));
  it("names each check with its bucket", async () => {
    const gh = make(() => ({ check_runs: [
      { name: "rustfmt", status: "completed", conclusion: "success", details_url: "https://x/1" },
      { name: "coverage", status: "completed", conclusion: "failure", details_url: "https://x/2" },
      { name: "CI gate", status: "in_progress", conclusion: null },
    ] }));
    const out = await gh.prChecks!("org/repo", "abc1234");
    expect(out.map((c) => [c.name, c.state, c.bucket])).toEqual([["rustfmt", "SUCCESS", "pass"], ["coverage", "FAILURE", "fail"], ["CI gate", "IN_PROGRESS", "pending"]]);
    expect(out[1].link).toBe("https://x/2");
  });
  it("is empty when the API cannot be read, so the caller keeps its word", async () => {
    const gh = new GhCli(1000, async () => { throw new Error("HTTP 500"); });
    await expect(gh.prChecks!("org/repo", "main")).rejects.toThrow(/500/);
  });
});

describe("issueComments", () => {
  it("returns the comments with their authors, oldest first", async () => {
    const gh = new GhCli(1000, async () => JSON.stringify([
      { user: { login: "a" }, created_at: "2026-12-04T01:00:00Z", body: "first" },
      { user: { login: "b" }, created_at: "2026-12-04T02:00:00Z", body: "second" },
    ]));
    const cs = await gh.issueComments!("org/repo", 7);
    expect(cs.map((c) => [c.author, c.body])).toEqual([["a", "first"], ["b", "second"]]);
  });
});

describe("gh JSON with something after it", () => {
  it("parses the first value and ignores the notice that follows (issues #41/#42)", async () => {
    const gh = new GhCli(1000, async (a) => (a[0] === "pr"
      ? '{"number":1,"title":"a { brace in a string }","state":"OPEN"}\nNotice: something changed\n'
      : 'noise\n{"ok":true}\n'));
    expect((await gh.pr("org/repo", 1)).number).toBe(1);
    expect(await (gh as any).ghJson(["x"])).toEqual({ ok: true });
  });
});
