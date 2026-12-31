import { describe, expect, it } from "vitest";
import { findStalls, stallPatrol, stallReport } from "../src/gates/stall-patrol.js";
import { leadPrompt } from "../src/prompt.js";

const NOW = new Date("2026-12-15T12:00:00Z");
const ago = (h: number) => new Date(NOW.getTime() - h * 3600_000).toISOString();
const pr = (over: Record<string, unknown> = {}) => ({ repo: "org/repo", number: 1, title: "t", url: "u", state: "open", draft: false, headSha: "abc", author: "a", labels: ["xreview:done"], reviewDecision: "APPROVED", checks: "success", comments: 0, updatedAt: ago(5), ...over }) as any;
const issue = (over: Record<string, unknown> = {}) => ({ repo: "org/repo", number: 7, title: "i", url: "u", state: "open", completed: false, author: "a", labels: ["ai-ready"], comments: 0, updatedAt: ago(30), ...over }) as any;

describe("the stall patrol reports green work and untouched ai-ready issues (#159)", () => {
  it("reports a green, verdicted PR once, and not again while it is unchanged", async () => {
    const gh = { listOpen: async () => ({ prs: [pr({ number: 1 })], issues: [] }) } as any;
    let seen: Record<string, string> = {};
    const first = await stallPatrol(["--repos", "org/repo"], gh, { now: NOW, readSeen: () => seen, writeSeen: (s) => { seen = s; } });
    expect(first).toContain("green-unmerged org/repo#1");
    expect(first).toContain("merge it");
    // the same patrol four hours later: the item is not repeated while its state is unchanged
    const second = await stallPatrol(["--repos", "org/repo"], gh, { now: NOW, readSeen: () => seen, writeSeen: (s) => { seen = s; } });
    expect(second).toContain("nothing new");
    expect(second).not.toContain("green-unmerged");
  });

  it("does not report an ai-ready issue that an open bundle PR names in Closes", async () => {
    const gh = { listOpen: async () => ({ prs: [pr({ number: 5, checks: "pending", reviewDecision: "", labels: [], updatedAt: ago(1), closes: ["org/repo#7", "org/repo#9"] })], issues: [issue({ number: 7 }), issue({ number: 8 })] }) } as any;
    const items = await findStalls(gh, ["org/repo"], { now: NOW });
    expect(items.some((i) => i.kind === "untouched-ai-ready" && i.number === 7)).toBe(false);
    expect(items.some((i) => i.kind === "untouched-ai-ready" && i.number === 8)).toBe(true);
  });

  it("marks a PR older than the day bucket as grown, and groups by lead", async () => {
    const gh = { listOpen: async () => ({ prs: [pr({ number: 1, updatedAt: ago(30) })], issues: [] }) } as any;
    const items = await findStalls(gh, ["org/repo"], { now: NOW });
    const { text, seen } = stallReport(items, { now: NOW, leadOf: () => "lead-core", seen: {} });
    expect(text).toContain("lead-core:");
    // a day later the same item is "grown" (its bucket moved) and is reported again
    const next = stallReport([{ ...items[0], ageHours: items[0].ageHours + 24 }], { now: NOW, leadOf: () => "lead-core", seen });
    expect(next.text).toContain("green-unmerged");
    expect(next.seen[items[0].key]).toBe("green-unmerged:2");
  });

  it("the lead prompt states the bundling rule and its size limit", () => {
    const p = leadPrompt({ name: "p", purpose: "x", timezone: "UTC" }, { name: "lead-core", repos: ["org/repo"], upstream: [] }, "", "");
    expect(p).toContain("Bundle small ai-ready issues");
    expect(p).toContain("at most **5 issues**");
    expect(p).toContain("Closes #n");
  });
});

describe("the patrol reads one search per owner and reports conflicts (#159)", () => {
  it("uses the GraphQL search when the client has it, and reports a conflicting PR", async () => {
    const queries: string[] = [];
    const gh = {
      listOpen: async () => { throw new Error("listOpen must not be used when GraphQL is available"); },
      graphqlJson: async (q: string, vars: Record<string, string> = {}) => {
        queries.push(`${q} ${JSON.stringify(vars)}`);
        if (q.includes("PullRequest")) return { data: { search: { nodes: [{ __typename: "PullRequest", repository: { nameWithOwner: "org/repo" }, number: 3, title: "c", isDraft: false, updatedAt: ago(20), mergeable: "CONFLICTING", reviewDecision: "", author: { login: "shinaoka" }, labels: { nodes: [] }, commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] }, closingIssuesReferences: { nodes: [] } }] } } };
        return { data: { search: { nodes: [] } } };
      },
    } as any;
    const items = await findStalls(gh, ["org/repo"], { now: NOW });
    expect(queries.some((q) => q.includes("is:pr is:open user:org"))).toBe(true);
    expect(queries.some((q) => q.includes("is:issue is:open label:ai-ready user:org"))).toBe(true);
    expect(items.some((i) => i.kind === "conflict" && i.number === 3)).toBe(true);
    expect(items.find((i) => i.kind === "conflict")!.action).toContain("rebase");
  });
});

describe("one unreadable repository is skipped, not a whole-patrol failure (#173)", () => {
  it("listOpen fallback: the readable repositories are still scanned and the other is named", async () => {
    const gh = {
      listOpen: async (repo: string) => {
        if (repo === "AtelierArith/mvmc-rs") throw new Error("gh: `AtelierArith` forbids access via a personal access token (classic). Please use a GitHub App");
        return { prs: [pr({ repo, number: 1 })], issues: [] };
      },
    } as any;
    const skips: any[] = [];
    const items = await findStalls(gh, ["AtelierArith/mvmc-rs", "org/repo"], { now: NOW, onSkip: (s) => skips.push(s) });
    expect(items.some((i) => i.repo === "org/repo" && i.kind === "green-unmerged")).toBe(true);
    expect(skips).toEqual([expect.objectContaining({ repo: "AtelierArith/mvmc-rs", auth: true })]);
    let seen: Record<string, string> = {};
    const out = await stallPatrol(["--repos", "AtelierArith/mvmc-rs,org/repo"], gh, { now: NOW, readSeen: () => seen, writeSeen: (s) => { seen = s; } });
    expect(out).toContain("green-unmerged org/repo#1");
    expect(out).toContain("AtelierArith/mvmc-rs skip auth=pat");
    expect(out).toContain("1 repo skipped");
  });

  it("GraphQL: an owner whose search is refused is named and the other owner's rows still arrive", async () => {
    const gh = {
      listOpen: async () => { throw new Error("listOpen must not be used when GraphQL is available"); },
      graphqlJson: async (q: string, vars: Record<string, string> = {}) => {
        if (String(vars.q ?? "").includes("AtelierArith")) throw new Error("gh: `AtelierArith` forbids access via a personal access token (classic). Please use a GitHub App");
        if (q.includes("PullRequest")) return { data: { search: { nodes: [{ __typename: "PullRequest", repository: { nameWithOwner: "org/repo" }, number: 3, title: "c", isDraft: false, updatedAt: ago(20), mergeable: "CONFLICTING", reviewDecision: "", author: { login: "shinaoka" }, labels: { nodes: [] }, commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] }, closingIssuesReferences: { nodes: [] } }] } } };
        return { data: { search: { nodes: [] } } };
      },
    } as any;
    let seen: Record<string, string> = {};
    const out = await stallPatrol(["--repos", "AtelierArith/mvmc-rs,org/repo"], gh, { now: NOW, readSeen: () => seen, writeSeen: (s) => { seen = s; } });
    expect(out).toContain("conflict org/repo#3");
    expect(out).toContain("AtelierArith/mvmc-rs skip auth=pat — open PRs:");
  });

  it("names the skipped repository even when no new stall was found", async () => {
    const gh = { listOpen: async (repo: string) => { if (repo.startsWith("AtelierArith/")) throw new Error("HTTP 403 forbidden"); return { prs: [], issues: [] }; } } as any;
    let seen: Record<string, string> = {};
    const out = await stallPatrol(["--repos", "AtelierArith/mvmc-rs,org/repo"], gh, { now: NOW, readSeen: () => seen, writeSeen: (s) => { seen = s; } });
    expect(out).toContain("nothing new");
    expect(out).toContain("AtelierArith/mvmc-rs skip auth=pat");
  });
});


describe("a merge with no verdict at the merged head is named, with merged_by (#183)", () => {
  it("reports the verdict-less merges, keeps the verdicted one out, and says when the verdict came too late", async () => {
    const HEAD = "b01a91b4870bd86d40c8b2b91b1e4dfa3e7496a7";
    const gh = {
      listOpen: async () => { throw new Error("listOpen must not be used when GraphQL is available"); },
      graphqlJson: async (q: string, vars: Record<string, string> = {}) => {
        const query = String(vars.q ?? "");
        if (query.includes("is:merged")) return { data: { search: { nodes: [
          { __typename: "PullRequest", repository: { nameWithOwner: "org/repo" }, number: 49, title: "no verdict", mergedAt: ago(2), mergedBy: { login: "agent-swarm-shinaoka[bot]" }, headRefOid: HEAD, comments: { nodes: [] }, reviews: { nodes: [] } },
          { __typename: "PullRequest", repository: { nameWithOwner: "org/repo" }, number: 50, title: "verdicted before the merge", mergedAt: ago(2), mergedBy: { login: "shinaoka" }, headRefOid: HEAD, comments: { nodes: [{ author: { login: "reviewer" }, body: `Verdict: APPROVE\nHead reviewed: ${HEAD}`, createdAt: ago(3) }] }, reviews: { nodes: [] } },
          { __typename: "PullRequest", repository: { nameWithOwner: "org/repo" }, number: 51, title: "verdict after the merge", mergedAt: ago(2), mergedBy: { login: "agent-swarm-shinaoka[bot]" }, headRefOid: HEAD, comments: { nodes: [{ author: { login: "reviewer" }, body: `Verdict: APPROVE\nHead reviewed: ${HEAD}`, createdAt: ago(1) }] }, reviews: { nodes: [] } },
        ] } } };
        return { data: { search: { nodes: [] } } };
      },
    } as any;
    const items = await findStalls(gh, ["org/repo"], { now: NOW });
    const merged = items.filter((i) => i.kind === "merged-no-verdict");
    expect(merged.map((i) => i.number).sort()).toEqual([49, 51]);
    const m49 = merged.find((i) => i.number === 49)!;
    expect(m49.action).toContain("agent-swarm-shinaoka[bot]");
    expect(m49.action).toContain(HEAD.slice(0, 8));
    expect(m49.action).toMatch(/no verdict at that head/);
    expect(merged.find((i) => i.number === 51)!.action).toMatch(/arrived after the merge/);
    expect(items.some((i) => i.number === 50 && i.kind === "merged-no-verdict")).toBe(false);
  });
});


describe("the merged-without-verdict patrol checks the verdict's author (#189)", () => {
  it("ignores an APPROVE posted by the owner's personal account; the App's counts", async () => {
    const HEAD = "27cf06df00000000000000000000000000000000";
    const nodes = (author: string) => ({ data: { search: { nodes: [
      { __typename: "PullRequest", repository: { nameWithOwner: "org/repo" }, number: 303, title: "forged verdict", mergedAt: ago(1), mergedBy: { login: "agent-swarm-shinaoka" }, headRefOid: HEAD, comments: { nodes: [{ author: { login: author }, body: `Verdict: APPROVE\nHead reviewed: ${HEAD}`, createdAt: ago(2) }] }, reviews: { nodes: [] } },
    ] } } });
    const ghFor = (author: string) => ({ listOpen: async () => ({ prs: [], issues: [] }), graphqlJson: async (_q: string, vars: Record<string, string> = {}) => (String(vars.q ?? "").includes("is:merged") ? nodes(author) : { data: { search: { nodes: [] } } }) }) as any;
    const trusted = ["agent-swarm-shinaoka", "agent-swarm-shinaoka[bot]"];
    const forged = await findStalls(ghFor("shinaoka"), ["org/repo"], { now: NOW, verdictAuthors: () => trusted });
    expect(forged.some((i) => i.kind === "merged-no-verdict" && i.number === 303)).toBe(true);
    const real = await findStalls(ghFor("agent-swarm-shinaoka[bot]"), ["org/repo"], { now: NOW, verdictAuthors: () => trusted });
    expect(real.some((i) => i.kind === "merged-no-verdict" && i.number === 303)).toBe(false);
  });
});


describe("the merged PR audit: a merge with no pr_merge record (#188/#189)", () => {
  it("names the merge when merge-audit.jsonl has no merged line, and stays quiet when pr_merge recorded it", async () => {
    const HEAD = "b01a91b4870bd86d40c8b2b91b1e4dfa3e7496a7";
    const node = { __typename: "PullRequest", repository: { nameWithOwner: "org/repo" }, number: 303, title: "merged outside", mergedAt: ago(1), mergedBy: { login: "agent-swarm-shinaoka" }, headRefOid: HEAD, comments: { nodes: [{ author: { login: "agent-swarm-shinaoka[bot]" }, body: `Verdict: APPROVE\nHead reviewed: ${HEAD}`, createdAt: ago(2) }] }, reviews: { nodes: [] } };
    const gh = {
      listOpen: async () => ({ prs: [], issues: [] }),
      graphqlJson: async (_q: string, vars: Record<string, string> = {}) => {
        if (String(vars.q ?? "").includes("is:merged")) return { data: { search: { nodes: [node] } } };
        return { data: { search: { nodes: [] } } };
      },
    } as any;
    const none = await findStalls(gh, ["org/repo"], { now: NOW, mergeAudit: () => false });
    const finding = none.find((i) => i.kind === "merged-no-pr-merge");
    expect(finding).toMatchObject({ number: 303, key: "merged-audit:org/repo#303" });
    expect(finding!.action).toContain("agent-swarm-shinaoka");
    expect(finding!.action).toContain(HEAD.slice(0, 8));
    // a verdicted merge with no audit record is still reported (the audit is about pr_merge, not the verdict)
    expect(none.some((i) => i.kind === "merged-no-verdict")).toBe(false);
    const recorded = await findStalls(gh, ["org/repo"], { now: NOW, mergeAudit: () => true });
    expect(recorded.some((i) => i.kind === "merged-no-pr-merge")).toBe(false);
    // without the audit reader (an older caller) the finding is not made
    expect((await findStalls(gh, ["org/repo"], { now: NOW })).some((i) => i.kind === "merged-no-pr-merge")).toBe(false);
  });
});


describe("a provisional verdict is not the merged head's verdict (#198)", () => {
  it("reports a merge whose only APPROVE at the head was provisional", async () => {
    const HEAD = "c8ba642100000000000000000000000000000000";
    const node = { __typename: "PullRequest", repository: { nameWithOwner: "org/repo" }, number: 1831, title: "provisional", mergedAt: ago(1), mergedBy: { login: "agent-swarm-shinaoka" }, headRefOid: HEAD, comments: { nodes: [{ author: { login: "agent-swarm-shinaoka[bot]" }, body: `**Verdict: APPROVE (provisional — review truncated)**\nHead reviewed: ${HEAD}`, createdAt: ago(2) }] }, reviews: { nodes: [] } };
    const gh = {
      listOpen: async () => ({ prs: [], issues: [] }),
      graphqlJson: async (_q: string, vars: Record<string, string> = {}) => {
        if (String(vars.q ?? "").includes("is:merged")) return { data: { search: { nodes: [node] } } };
        return { data: { search: { nodes: [] } } };
      },
    } as any;
    const out = await findStalls(gh, ["org/repo"], { now: NOW });
    expect(out.some((i) => i.kind === "merged-no-verdict" && i.number === 1831)).toBe(true);
  });
});


describe("a verdict at the head whose repository status did not follow (#223)", () => {
  const HEAD = "ab12cd34ef56ab12cd34ef56ab12cd34ef56ab12";
  const v = { author: "agent-swarm-shinaoka[bot]", body: `Verdict: APPROVE ${HEAD}\nHead reviewed: ${HEAD}`, at: new Date(NOW.getTime() - 3600_000).toISOString() };
  const node = (statusState: string, extra: any[] = []) => ({
    __typename: "PullRequest", repository: { nameWithOwner: "org/repo" }, number: 3305, title: "f", isDraft: false,
    updatedAt: ago(1), mergeable: "MERGEABLE", reviewDecision: "", author: { login: "agent-swarm-shinaoka" },
    labels: { nodes: [{ name: "xreview:done" }] }, headRefOid: HEAD,
    comments: { nodes: [v, ...extra] }, reviews: { nodes: [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { state: statusState === "SUCCESS" ? "SUCCESS" : "FAILURE", contexts: { nodes: [{ __typename: "StatusContext", context: "verdict at head", state: statusState }] } } } }] },
    closingIssuesReferences: { nodes: [] },
  });
  const ghFor = (n: any, comments: string[] = []) => ({
    listOpen: async () => { throw new Error("listOpen must not be used when GraphQL is available"); },
    graphqlJson: async (_q: string, vars: Record<string, string> = {}) => {
      const q = vars.q ?? "";
      if (q.startsWith("is:pr is:open")) return { data: { search: { nodes: [n] } } };
      return { data: { search: { nodes: [] } } };
    },
    comment: async (_r: string, _n: number, b: string) => { comments.push(b); },
  });

  it("posts /xreview-refresh once and reports only if it still fails after that; success is silent", async () => {
    const posted: string[] = [];
    const first = await findStalls(ghFor(node("FAILURE"), posted) as any, ["org/repo"], { now: NOW });
    expect(posted).toEqual(["/xreview-refresh"]);
    expect(first.some((i) => i.kind === "verdict-status")).toBe(false);
    // the next patrol: the refresh is on the PR and the status is still failure → reported, with the action to tell the owner
    const refresh = { author: "agent-swarm-shinaoka[bot]", body: "/xreview-refresh", at: new Date(NOW.getTime() - 1800_000).toISOString() };
    const second = await findStalls(ghFor(node("FAILURE", [refresh]), []) as any, ["org/repo"], { now: NOW });
    const hit = second.find((i) => i.kind === "verdict-status");
    expect(hit?.action).toMatch(/still|even after one \/xreview-refresh/);
    expect(hit?.action).toMatch(/report it to the owner \(#sir\)/);
    // success: no comment and no finding
    const postedOk: string[] = [];
    const ok = await findStalls(ghFor(node("SUCCESS"), postedOk) as any, ["org/repo"], { now: NOW });
    expect(postedOk).toEqual([]);
    expect(ok.some((i) => i.kind === "verdict-status")).toBe(false);
  });
});


describe("a closed issue or merged PR is never reported as a stall (#236)", () => {
  it("the GraphQL search's stale state is dropped before the report", async () => {
    const gh = {
      listOpen: async () => { throw new Error("listOpen must not be used when GraphQL is available"); },
      graphqlJson: async (q: string) => {
        if (q.includes("... on Issue")) {
          return { data: { search: { nodes: [
            { __typename: "Issue", state: "CLOSED", repository: { nameWithOwner: "org/repo" }, number: 495, title: "closed with ai-ready", updatedAt: ago(244), labels: { nodes: [{ name: "ai-ready" }] } },
          ] } } };
        }
        if (q.includes("... on PullRequest") && q.includes("is:merged")) return { data: { search: { nodes: [] } } };
        return { data: { search: { nodes: [
          { __typename: "PullRequest", state: "MERGED", repository: { nameWithOwner: "org/repo" }, number: 3, title: "merged", isDraft: false, updatedAt: ago(30), mergeable: "MERGEABLE", reviewDecision: "", author: { login: "a" }, labels: { nodes: [{ name: "xreview:done" }] }, commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] }, closingIssuesReferences: { nodes: [] } },
        ] } } };
      },
    } as any;
    const items = await findStalls(gh, ["org/repo"], { now: NOW });
    expect(items.some((i) => i.kind === "untouched-ai-ready" || i.kind === "green-unmerged")).toBe(false);
  });

  it("the listOpen fallback filters a closed item that a stale page still carries", async () => {
    const gh = { listOpen: async () => ({ prs: [pr({ number: 1, state: "merged" })], issues: [issue({ number: 495, state: "closed" })] }) } as any;
    const items = await findStalls(gh, ["org/repo"], { now: NOW });
    expect(items).toEqual([]);
  });

  it("findStalls refuses closed items handed to it directly", async () => {
    const gh = { listOpen: async () => ({ prs: [pr({ number: 2, state: "closed", checks: "failure" })], issues: [issue({ number: 7, state: "closed" })] }) } as any;
    expect(await findStalls(gh, ["org/repo"], { now: NOW })).toEqual([]);
  });
});

describe("the patrol does not refresh a repository without the xreview-labels workflow (#248)", () => {
  it("posts no /xreview-refresh and reports no verdict-status finding there", async () => {
    const HEAD = "ab12cd34ef56ab12cd34ef56ab12cd34ef56ab12";
    const posted: string[] = [];
    const gh = {
      listOpen: async () => { throw new Error("listOpen must not be used when GraphQL is available"); },
      graphqlJson: async (_q: string, vars: Record<string, string> = {}) => {
        const q = vars.q ?? "";
        if (q.startsWith("is:pr is:open")) return { data: { search: { nodes: [{ __typename: "PullRequest", state: "OPEN", repository: { nameWithOwner: "org/repo" }, number: 62, title: "t", isDraft: false, updatedAt: ago(2), mergeable: "MERGEABLE", reviewDecision: "", author: { login: "a" }, labels: { nodes: [{ name: "xreview:done" }] }, headRefOid: HEAD, comments: { nodes: [{ author: { login: "agent-swarm-shinaoka[bot]" }, body: `Verdict: APPROVE ${HEAD}\nHead reviewed: ${HEAD}`, createdAt: ago(3) }] }, reviews: { nodes: [] }, commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [] } } } }] }, closingIssuesReferences: { nodes: [] } }] } } };
        return { data: { search: { nodes: [] } } };
      },
      comment: async (_r: string, _n: number, b: string) => { posted.push(b); },
      repoFile: async () => { throw new Error("404 no such file"); },
    } as any;
    const items = await findStalls(gh, ["org/repo"], { now: NOW });
    expect(posted).toEqual([]);
    expect(items.some((i) => i.kind === "verdict-status")).toBe(false);
  });
});

describe("a PR whose step carries an owner hold is held, not mergeable (#297)", () => {
  it("reports it as held with the owner's words", async () => {
    const HEAD = "ab12cd34ef56ab12cd34ef56ab12cd34ef56ab12";
    const gh = {
      listOpen: async () => { throw new Error("x"); },
      graphqlJson: async () => ({ data: { search: { nodes: [{ __typename: "PullRequest", state: "OPEN", repository: { nameWithOwner: "org/repo" }, number: 470, title: "t", isDraft: false, updatedAt: ago(6), mergeable: "MERGEABLE", reviewDecision: "", author: { login: "a" }, labels: { nodes: [{ name: "xreview:done" }] }, headRefOid: HEAD, comments: { nodes: [{ author: { login: "agent-swarm-shinaoka[bot]" }, body: `Verdict: APPROVE ${HEAD}\nHead reviewed: ${HEAD}`, createdAt: ago(7) }] }, reviews: { nodes: [] }, commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [] } } } }] }, closingIssuesReferences: { nodes: [] } }] } } }),
      held: () => new Map([["org/repo#470", "merge は owner が diff を読むまでしない"]]),
      repoFile: async () => { throw new Error("404"); },
    } as any;
    const items = await findStalls(gh, ["org/repo"], { now: NOW });
    const held = items.find((i) => i.kind === "green-held");
    expect(held?.action).toMatch(/held by the owner: "merge は owner が diff を読むまでしない"/);
    expect(items.some((i) => i.kind === "green-unmerged")).toBe(false);
  });
});

describe("the untouched-ai-ready check reads the lead's ledger (#320)", () => {
  it("skips an issue whose step waits (in force), and reports it again with the step's current state once the wait ends", async () => {
    const gh = { listOpen: async () => ({ prs: [], issues: [issue({ number: 7 })] }) } as any;
    const held = new Map([["org/repo#7", [{ id: "p1.1", state: "waiting", held: true, line: "p1.1 [waiting] waiting on CI until 2026-12-31T00:00:00Z — current notes" }]]]);
    expect((await findStalls(gh, ["org/repo"], { now: NOW, issueSteps: () => held })).filter((i) => i.kind === "untouched-ai-ready")).toEqual([]);
    const released = new Map([["org/repo#7", [{ id: "p1.1", state: "waiting", held: false, line: "p1.1 [waiting] waiting on CI until 2026-12-14T00:00:00Z — current notes" }]]]);
    const items = await findStalls(gh, ["org/repo"], { now: NOW, issueSteps: () => released });
    const f = items.find((i) => i.kind === "untouched-ai-ready");
    expect(f).toBeDefined();
    expect(f!.action).toContain("its step now: p1.1 [waiting]");
    expect(f!.action).toContain("current notes");
  });
});

describe("stall-patrol survives a burst of search queries (#324)", () => {
  const err = (msg: string) => Object.assign(new Error(msg), {});
  it("names the HTTP status/body of a failed search instead of only Command failed, and prints the skipped count", async () => {
    const gh = { graphqlJson: async () => { throw err("Command failed: gh api graphql -f query=query($q:String!)\nHTTP 502: Bad Gateway (stall-patrol test)"); } } as any;
    const skips: any[] = [];
    await findStalls(gh, ["org/repo"], { now: NOW, onSkip: (s) => skips.push(s) });
    expect(skips.length).toBeGreaterThan(0);
    expect(skips[0].reason).toContain("HTTP 502: Bad Gateway");
    expect(skips[0].reason).not.toMatch(/^Command failed/);
    const text = await stallPatrol(["--repos", "org/repo"], gh, { now: NOW });
    expect(text.startsWith("ERROR stall-patrol-skipped repos=")).toBe(true);
  });
  it("retries a rate-limited search once after a pause, and scans the repositories when it answers", async () => {
    let n = 0;
    const gh = { graphqlJson: async () => { n++; if (n === 1) throw err("Command failed: gh api graphql\nHTTP 403: API rate limit exceeded for user"); return { data: { search: { nodes: [] } } }; } } as any;
    const skips: any[] = [];
    const items = await findStalls(gh, ["org/repo"], { now: NOW, onSkip: (s) => skips.push(s) });
    expect(items).toEqual([]);
    expect(skips, JSON.stringify(skips)).toEqual([]); // the retry succeeded
    expect(n).toBeGreaterThanOrEqual(3); // first search twice + the other two
  });
});
