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
    const gh = new GhCli(1000, async (a) => (a[0] === "api" && a[1] === "repos/org/repo/pulls/1"
      ? '{"number":1,"title":"a { brace in a string }","state":"open"}\nNotice: something changed\n'
      : a[0] === "api" && String(a[1] ?? "").includes("/pulls/1/") ? "[]" : 'noise\n{"ok":true}\n'));
    expect((await gh.pr("org/repo", 1)).number).toBe(1);
    expect(await (gh as any).ghJson(["x"])).toEqual({ ok: true });
  });
});

describe("contributorClass (#64)", () => {
  it("says member for an org member, and outside only for neither", async () => {
    const seen: string[] = [];
    const gh = new GhCli(1000, async (a) => {
      seen.push(a.join(" "));
      if (a[0] === "api" && a[1].startsWith("orgs/tensor4all/members/lingrui96")) return ""; // 204
      if (a[0] === "api" && a[1].startsWith("orgs/tensor4all/members/")) throw Object.assign(new Error("Not Found"), { stderr: "HTTP 404" });
      if (a[0] === "api" && a[1].startsWith("search/issues")) return JSON.stringify({ total_count: 0 });
      return "";
    });
    expect(await gh.contributorClass("tensor4all/tenferro-rs", "lingrui96")).toMatchObject({ class: "member" });
    expect(await gh.contributorClass("tensor4all/tenferro-rs", "bschindler37")).toMatchObject({ class: "outside" });
    expect(await gh.contributorClass("tensor4all/tenferro-rs", "tensor4all")).toMatchObject({ class: "owner" }); // the repository's owner
    // the project's own owner account is an insider: the caller passes it with the members
    expect(await gh.contributorClass("tensor4all/tenferro-rs", "shinaoka", ["shinaoka"])).toMatchObject({ class: "member" });
    // the configured list is additive, not a replacement
    expect(await gh.contributorClass("tensor4all/tenferro-rs", "someone", ["someone"])).toMatchObject({ class: "member" });
    expect(await gh.isOutsideContributor("tensor4all/tenferro-rs", "lingrui96")).toBe(false);
  });
});

describe("an organisation that refuses the classic token", () => {
  it("gets a fine-grained token from GH_TOKEN_<OWNER> and the rest keep the default", async () => {
    const seen: Array<{ args: string[]; token: string | undefined }> = [];
    const gh = new GhCli(1000, async (a, _t, env) => { seen.push({ args: a, token: env?.GH_TOKEN }); return JSON.stringify({ number: 1, labels: [], reviews: [], head: { sha: "abc" } }); });
    process.env.GH_TOKEN_ATELIERARITH = "github_pat_test";
    try {
      await gh.pr("AtelierArith/mvmc-rs", 1);
      await gh.pr("tensor4all/tenferro-rs", 1);
      await gh.issue("AtelierArith/mvmc-rs", 2, { withLinkedPrs: true });
      await gh.issue("tensor4all/tenferro-rs", 2, { withLinkedPrs: true });
      expect(seen.filter((s) => s.args.join(" ").includes("closedByPullRequestsReferences")).map((s) => s.token)).toEqual(["github_pat_test", undefined]);
      // every call for the AtelierArith repository carries that owner's token; the tensor4all calls carry none
      expect(seen.filter((s) => s.args.join(" ").includes("AtelierArith/mvmc-rs")).every((s) => s.token === "github_pat_test")).toBe(true);
      expect(seen.filter((s) => s.args.join(" ").includes("tensor4all/tenferro-rs")).every((s) => s.token === undefined)).toBe(true);
    } finally { delete process.env.GH_TOKEN_ATELIERARITH; }
  });
});

describe("contributorClass and the project's own account (#77)", () => {
  it("is the owner without asking, and a membership 404 is unknown rather than 'outside' by itself", async () => {
    const seen: string[] = [];
    const gh = new GhCli(1000, async (a) => {
      seen.push(a.join(" "));
      if (a[0] === "api" && a[1].startsWith("orgs/")) throw Object.assign(new Error("Not Found"), { stderr: "HTTP 404" });
      if (a[0] === "api" && a[1].startsWith("search/issues")) return JSON.stringify({ total_count: 3 });
      return "";
    });
    expect(await gh.contributorClass("tensor4all/tenferro-rs", "shinaoka", [], "shinaoka")).toMatchObject({ class: "owner" });
    // not the owner, membership unreadable, but merged PRs exist → prior-contributor, never outside
    expect(await gh.contributorClass("tensor4all/tenferro-rs", "someone", [], "shinaoka")).toMatchObject({ class: "prior-contributor" });
    expect(seen.some((s) => /is%3Apr(%20|\+)is%3Amerged|is:pr is:merged/.test(s))).toBe(true); // the query qualifier that works
  });
});

describe("contributorClass on a user-owned account (#92)", () => {
  it("finds the merged PRs in the repository itself, which `org:` never does for a user", async () => {
    const seen: string[] = [];
    const gh = new GhCli(1000, async (a) => {
      seen.push(decodeURIComponent(a.join(" ")));
      if (a[0] === "api" && a[1].startsWith("orgs/")) throw Object.assign(new Error("Not Found"), { stderr: "HTTP 404" });
      if (a[0] === "api" && a[1].startsWith("search/issues")) {
        // `org:shinaoka` and `user:shinaoka` match nothing here; only the repository scope does
        return JSON.stringify({ total_count: /repo:shinaoka\/koushi-matrix/.test(decodeURIComponent(a[1])) ? 50 : 0 });
      }
      return "";
    });
    const c = await gh.contributorClass("shinaoka/koushi-matrix", "hz-xiaxz", [], "someone-else");
    expect(c).toMatchObject({ class: "prior-contributor" });
    expect(seen.some((x) => x.includes("repo:shinaoka/koushi-matrix"))).toBe(true); // the first scope asked, before org:/user:
  });
});

describe("comments are read from the end (#98)", () => {
  it("returns the newest ones, and fills from the previous page when the last page is short", async () => {
    // 56 comments, per_page = 5 -> 12 pages, the last one holds 1
    const page = (n: number) => Array.from({ length: n }, (_, i) => ({ user: { login: "bot" }, created_at: `t${i}`, body: "x" }));
    const gh = new GhCli(1000, async (a) => {
      if (a[1] === "-i") return 'HTTP/2.0 200 OK\nLink: <https://x/y?per_page=5&page=2>; rel="next", <https://x/y?per_page=5&page=12>; rel="last"\n\n[]';
      const pageNo = Number(/[?&]page=(\d+)/.exec(a[1])?.[1] ?? "1");
      return JSON.stringify(pageNo === 12 ? page(1) : page(5));
    });
    const got = await gh.issueComments("org/repo", 1, 5);
    expect(got).toHaveLength(5);
  });
});

describe("a ci_green at a ref with no push run (#112)", () => {
  it("falls back to the scheduled run whose head is that commit", async () => {
    const gh = new GhCli(1000, async (a) => {
      if (a[0] === "run" && a[1] === "list") {
        if (a.includes("--branch")) return "[]"; // no push run at that ref
        return JSON.stringify([{ conclusion: "success", updatedAt: "t", url: "u", headSha: "abc123", event: "schedule" }]);
      }
      return "{}";
    });
    expect(await gh.latestRun("org/repo", "abc123", "CI_rs")).toMatchObject({ conclusion: "success" });
    expect(await gh.latestRun("org/repo", "other", "CI_rs")).toBeUndefined();
  });
});

describe("an unreadable membership is not an outsider (#138)", () => {
  it("answers unreadable when the membership call fails for a reason other than 404", async () => {
    const gh = new GhCli(1000, async (args) => {
      if (args[1]?.includes("/members/")) throw new Error("Command failed: gh api orgs/org/members/x — HTTP 403: rate limit exceeded");
      if (args[1]?.startsWith("search/issues")) return JSON.stringify({ total_count: 0 });
      return "{}";
    });
    const r = await gh.contributorClass("org/repo", "someone");
    expect(r.class).toBe("unreadable");
    expect(r.evidence).toMatch(/could not be read/);
  });

  it("still answers outside for a 404 with no merged PR", async () => {
    const gh = new GhCli(1000, async (args) => {
      if (args[1]?.includes("/members/")) throw new Error("Command failed: gh api … HTTP 404: Not Found");
      if (args[1]?.startsWith("search/issues")) return JSON.stringify({ total_count: 0 });
      return "{}";
    });
    expect((await gh.contributorClass("org/repo", "someone")).class).toBe("outside");
  });
});

describe("issue reads are REST (#166)", () => {
  it("looks up linked PRs only for explicit issue views and distinguishes unreadable links from none", async () => {
    let queries = 0;
    const gh = new GhCli(1000, async (args) => {
      if (args[1] === "graphql") {
        if (++queries === 1) throw new Error("unavailable");
        const links = { nodes: [], pageInfo: { hasNextPage: false } };
        return JSON.stringify({ data: { repository: { issue: { closedByPullRequestsReferences: links } } } });
      }
      return JSON.stringify({ number: 9, body: "See #10" });
    });
    await gh.issue("org/repo", 9);
    expect(queries).toBe(0);
    const read = () => gh.issue("org/repo", 9, { withLinkedPrs: true });
    expect(await read()).toMatchObject({ body: "See #10", linkedPrs: "unknown" });
    expect(await read()).toMatchObject({ linkedPrs: [] });
    expect(queries).toBe(2);
  });

  it("keeps cross-repository closing links in gh pr list's owner/name format", () => {
    const pr = toPr("org/repo", { closingIssuesReferences: [{ number: 9, repository: { owner: { login: "other" }, name: "lib" } }] });
    expect(pr.closes).toEqual(["other/lib#9"]);
  });

  it("maps REST issue fields, and listOpen drops the PRs the issue endpoint returns", async () => {
    const calls: string[][] = [];
    const gh = new GhCli(1000, async (a) => {
      calls.push(a);
      if (a[1]?.endsWith("/issues/2")) return JSON.stringify({ number: 2, title: "i", html_url: "u", state: "closed", state_reason: "completed", user: { login: "b" }, labels: [{ name: "bug" }, { name: "ai-ready" }], comments: 3, updated_at: "2026-12-15T00:00:00Z", body: "text", assignees: [{ login: "c" }] });
      if (a[1]?.includes("/issues?state=open")) return JSON.stringify([{ number: 3, title: "o", html_url: "u", state: "open", user: { login: "d" }, labels: [], comments: 0, updated_at: "2026-12-15T00:00:00Z" }, { number: 4, title: "pr hide", state: "open", pull_request: {} }]);
      if (a[0] === "pr") return JSON.stringify([{ number: 5, title: "p", url: "u", state: "OPEN", isDraft: false, headRefOid: "abc", author: { login: "a" }, labels: [], reviewDecision: "", statusCheckRollup: [], comments: 0, updatedAt: "2026-12-15T00:00:00Z" }]);
      return "{}";
    });
    const i = await gh.issue("org/repo", 2);
    expect(calls[0]).toEqual(["api", "repos/org/repo/issues/2"]);
    expect(i).toMatchObject({ state: "closed", completed: true, author: "b", labels: ["ai-ready", "bug"], comments: 3, body: "text", assignees: ["c"] });
    expect(i.isPullRequest).toBeUndefined();
    const open = await gh.listOpen("org/repo");
    expect(open.issues.map((x) => x.number)).toEqual([3]);
    expect(open.prs.map((x: { number: number }) => x.number)).toEqual([5]);
  });
});

describe("a rate-limit failure names the reset (#166)", () => {
  it("asks the free endpoint once per minute and says when the quota comes back", async () => {
    let probes = 0;
    const gh = new GhCli(1000, async (a) => {
      if (a[1] === "rate_limit") { probes++; return JSON.stringify({ resources: { graphql: { used: 5000, remaining: 0, reset: 1797300000 }, core: { used: 10, remaining: 4990, reset: 1797300000 } } }); }
      throw new Error("gh: GraphQL: API rate limit already exceeded for user ID 1");
    });
    await expect(gh.pr("org/repo", 1)).rejects.toThrow(/GitHub rate limit: graphql remaining 0 \(resets 2026-12-15.*core remaining 4990.*do not retry/s);
    await expect(gh.issue("org/repo", 2)).rejects.toThrow(/do not retry/);
    expect(probes).toBe(1);
  });
});

describe("a pull request is read with REST (#166)", () => {
  it("maps the pull, its reviews, the head's checks and the closing references", async () => {
    const calls: string[][] = [];
    const gh = new GhCli(1000, async (a) => {
      calls.push(a);
      const u = String(a[1] ?? "");
      if (u === "repos/org/repo/pulls/5") return JSON.stringify({ number: 5, title: "t", html_url: "u", state: "closed", merged: true, merged_at: "2026-12-15T00:00:00Z", merge_commit_sha: "m", merged_by: { login: "z" }, draft: false, head: { sha: "abc" }, user: { login: "a" }, labels: [{ name: "x" }], body: "b", base: { ref: "main" }, updated_at: "2026-12-15T01:00:00Z", comments: 2, mergeable: true, mergeable_state: "clean" });
      if (u.startsWith("repos/org/repo/pulls/5/reviews")) return JSON.stringify([{ user: { login: "r1" }, state: "APPROVED", commit_id: "abc", submitted_at: "2026-12-15T00:10:00Z" }, { user: { login: "r2" }, state: "CHANGES_REQUESTED", commit_id: "abc", submitted_at: "2026-12-15T00:20:00Z" }]);
      if (u.startsWith("repos/org/repo/commits/abc/check-runs")) return JSON.stringify({ check_runs: [{ name: "ci", conclusion: "success" }] });
      if (u === "repos/org/repo/commits/abc/status") return JSON.stringify({ statuses: [] });
      if (a[0] === "api" && a[1] === "graphql") return JSON.stringify({ data: { repository: { pullRequest: { closingIssuesReferences: { nodes: [{ number: 9, repository: { nameWithOwner: "org/repo" } }] } } } } });
      return "{}";
    });
    const p = await gh.pr("org/repo", 5);
    expect(p).toMatchObject({ number: 5, state: "merged", checks: "success", reviewDecision: "CHANGES_REQUESTED", closes: ["org/repo#9"], mergeable: "MERGEABLE", mergeCommit: "m", mergedBy: "z", comments: 2, reviewHeads: ["abc", "abc"] });
    expect(p.reviews).toHaveLength(2);
    expect(calls[0]).toEqual(["api", "repos/org/repo/pulls/5"]);
    expect(calls.some((c) => c[1]?.includes("/reviews"))).toBe(true);
    expect(calls.filter((c) => c[0] === "api" && c[1] === "graphql")).toHaveLength(1);
  });
});

describe("the deployment's own GitHub App is never an outside contributor (#171)", () => {
  it("classifies the App slug and slug[bot] as member without asking the API, and uses the configured list by default", async () => {
    const calls: string[][] = [];
    const gh = new GhCli(1000, async (a) => { calls.push(a); throw new Error("must not be called"); }, { github: { members: ["MartinMikkelsen"], owner: "shinaoka", bot: "agent-swarm-shinaoka" } });
    expect(await gh.contributorClass("SpM-lab/sparse-ir-tutorial-v2", "agent-swarm-shinaoka[bot]")).toMatchObject({ class: "member", evidence: expect.stringContaining("GitHub App") });
    expect(await gh.contributorClass("SpM-lab/sparse-ir-tutorial-v2", "agent-swarm-shinaoka")).toMatchObject({ class: "member" });
    expect(calls).toHaveLength(0);
    // the configured members and owner count when the caller passes no list of its own
    expect((await gh.contributorClass("org/repo", "martinmikkelsen")).class).toBe("member");
    expect((await gh.contributorClass("org/repo", "shinaoka")).class).toBe("owner");
    expect(calls).toHaveLength(0);
  });
  it("keeps unreadable its own class, not outside", async () => {
    const gh = new GhCli(1000, async (a) => {
      if (String(a[1] ?? "").startsWith("orgs/")) throw new Error("HTTP 403");
      if (String(a[1] ?? "").startsWith("search/")) return JSON.stringify({ total_count: 0 });
      return "{}";
    }, { github: { members: [], bot: "agent-swarm-shinaoka" } });
    const c = await gh.contributorClass("org/repo", "someone");
    expect(c.class).toBe("unreadable");
    expect(await gh.isOutsideContributor("org/repo", "someone")).toBe(false);
  });
});


describe("protection read failures (#212)", () => {
  const mk = (protection: string | Error) => new GhCli(1000, async (a) => {
    if (a.includes("--jq")) return "main";
    if (a.some((x) => x.endsWith("/protection"))) { if (protection instanceof Error) throw protection; return protection; }
    if (a.some((x) => x.includes("/rules/branches/"))) return "[]";
    if (a.includes("repos/org/repo")) return JSON.stringify({ default_branch: "main" });
    return "{}";
  });
  it("reports a 403 as an unreadable protection, not as an unprotected branch", async () => {
    const p = await mk(new Error("gh: Resource not accessible by integration (HTTP 403)")).protection("org/repo");
    expect(p.protected).toBeUndefined(); // #226: unknown, not "unprotected"
    expect(p.requiredChecks).toEqual([]);
    expect(p.error).toMatch(/protection read failed: .*403/);
  });
  it("treats a 404 as a branch without protection", async () => {
    const p = await mk(new Error("gh: Branch not protected (HTTP 404)")).protection("org/repo");
    expect(p.protected).toBe(false);
    expect(p.error).toBeUndefined();
  });
});


describe("contributor_class names which failure it hit (#233)", () => {
  const withError = (msg: string, search: any = { total_count: 0 }) => new GhCli(1000, async (args) => {
    const a = String(args[1] ?? "");
    if (a.startsWith("orgs/")) throw new Error(msg);
    if (a.startsWith("search/")) {
      if (search instanceof Error) throw search;
      return JSON.stringify(search);
    }
    return "{}";
  });

  it("a 403 rate limit is named as such and is unreadable, never outside", async () => {
    const r = await withError("Command failed: gh api orgs/org/members/x — HTTP 403: API rate limit exceeded for 1.2.3.4").contributorClass("org/repo", "bschindler37");
    expect(r.class).toBe("unreadable");
    expect(r.evidence).toMatch(/rate-limited/);
    expect(r.evidence).toMatch(/not "not a member"/);
  });

  it("a 401, a 5xx and a plain 403 read differently", async () => {
    const token = await withError("Command failed: gh api orgs/org/members/x — HTTP 401: Bad credentials").contributorClass("org/repo", "u");
    expect(token.class).toBe("unreadable");
    expect(token.evidence).toMatch(/the token was rejected \(401\)/);
    const server = await withError("Command failed: gh api orgs/org/members/x — HTTP 502: Bad Gateway").contributorClass("org/repo", "u");
    expect(server.evidence).toMatch(/could not be reached \(5xx\/network\)/);
    const forbidden = await withError("Command failed: gh api orgs/org/members/x — HTTP 403: Resource not accessible by integration").contributorClass("org/repo", "u");
    expect(forbidden.evidence).toMatch(/forbidden \(403/);
  });

  it("a not-a-member 404 whose merged-PR search failed is unreadable, not outside", async () => {
    const r = await withError("Command failed: gh api orgs/org/members/x — HTTP 404: Not Found", new Error("HTTP 403: API rate limit exceeded")).contributorClass("org/repo", "hz-xiaxz");
    expect(r.class).toBe("unreadable");
    expect(r.evidence).toMatch(/not a member of org, but the merged-PR search failed/);
    expect(r.evidence).toMatch(/retry after the quota resets/);
  });

  it("a 404 with a readable search that found nothing is still outside", async () => {
    expect((await withError("Command failed: gh api orgs/org/members/x — HTTP 404: Not Found").contributorClass("org/repo", "u")).class).toBe("outside");
  });
});
