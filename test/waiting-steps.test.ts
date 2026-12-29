import { describe, expect, it } from "vitest";
import { stepsByIssue } from "../src/ledger/waiting.js";

const NOW = new Date("2026-12-30T00:00:00Z");
const st = (id: string, issue: number, over: Record<string, unknown> = {}) => ({
  id, plan: "p1", title: "t", notes: "", owner: "lead:demo", after: [], artifacts: [], state: "waiting",
  handle: { repo: "org/repo", issue }, done_when: { type: "owner_confirms" }, ...over,
}) as any;
const view = (scope: string, steps: any[]) => ({ scope, steps: () => steps, step: (id: string) => steps.find((s) => s.id === id) });

describe("the steps that carry an issue and still hold it (#320)", () => {
  it("a future wait, needs_owner and a park in force hold the issue; an expired wait and an ended on_step do not", () => {
    const peer = st("p2.1", 99, { state: "active", handle: undefined });
    const l = view("lead:demo", [
      st("p1.2", 7, { notes: "waiting on CI run 5 until tomorrow", waiting: { on: "CI", until: "2026-12-31T00:00:00Z" } }),
      st("p1.3", 8, { state: "needs_owner", waiting: undefined, question: "which version?" }),
      st("p1.4", 9, { state: "parked", waiting: undefined, parked: { reason: "later", review_at: "2026-12-31T00:00:00Z" } }),
      st("p1.5", 10, { waiting: { on: "CI", until: "2026-12-29T00:00:00Z" } }),
      st("p1.6", 11, { waiting: { on: "peer", until: "2026-12-29T00:00:00Z", on_step: { agent: "lead:bench", step: "p2.1" } } }),
    ]);
    const bench = view("lead:bench", [peer]);
    const map = stepsByIssue([l, bench], NOW);
    expect(map.get("org/repo#7")?.map((x) => x.held)).toEqual([true]);
    expect(map.get("org/repo#8")?.map((x) => x.held)).toEqual([true]);
    expect(map.get("org/repo#9")?.map((x) => x.held)).toEqual([true]);
    expect(map.get("org/repo#10")?.map((x) => x.held)).toEqual([false]);
    expect(map.get("org/repo#11")?.map((x) => x.held)).toEqual([true]);
    // the line carries the step's current state and notes
    expect(map.get("org/repo#7")![0].line).toContain("p1.2 [waiting]");
    expect(map.get("org/repo#7")![0].line).toContain("waiting on CI run 5 until tomorrow");
    // the peer step is done: the on_step wait no longer holds the issue
    peer.state = "done";
    expect(stepsByIssue([l, bench], NOW).get("org/repo#11")?.map((x) => x.held)).toEqual([false]);
    // a park after its review date no longer holds it either
    l.steps()[2].parked.review_at = "2026-12-29T00:00:00Z";
    expect(stepsByIssue([l, bench], NOW).get("org/repo#9")?.map((x) => x.held)).toEqual([false]);
  });
});
