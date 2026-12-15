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
