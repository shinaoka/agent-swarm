import { describe, expect, it } from "vitest";
import { World, checkCondition } from "../src/ledger/checks.js";
import { Ledger } from "../src/ledger/ledger.js";
import { stallCheck } from "../src/ledger/stall.js";
import { buildDigest } from "../src/ledger/digest.js";
import { Memory } from "../src/memory.js";
import { FakeGh, issue, pr, tmp } from "./helpers.js";

const TH = { activeSilentHours: 6, prReadyHours: 6, ciRedHours: 1, instructionMinutes: 10, questionHours: 3 };
const at = (s: string) => new Date(s);

function setup() {
  const root = tmp();
  let now = at("2026-03-01T00:00:00Z");
  const clock = () => now;
  const memory = new Memory(root, clock);
  memory.init();
  const ledger = new Ledger(root, clock);
  const gh = new FakeGh();
  const world: World = { gh, packages: { published: async (_r, n, v) => n === "pkg" && v === "1.0" }, gate: async (s) => (s === "ok" ? 0 : 1) };
  return { memory, ledger, gh, world, tick: (iso: string) => { now = at(iso); return stallCheck(ledger, world, memory, TH, now); } };
}

describe("conditions", () => {
  it("a merged PR counts, an open one does not", async () => {
    const { ledger, gh, world } = setup();
    gh.prs.set(1, pr({ state: "open" }));
    expect((await checkCondition({ type: "pr_merged", repo: "org/repo", pr: 1 }, world, ledger)).met).toBe(false);
    gh.prs.set(1, pr({ state: "merged", mergeCommit: "abc" }));
    expect(await checkCondition({ type: "pr_merged", repo: "org/repo", pr: 1 }, world, ledger)).toEqual({ met: true, evidence: "org/repo#1 merged, commit abc" });
  });
  it("a closed issue settles the step, whether completed or not planned (#104); tags; packages; gates", async () => {
    const { ledger, gh, world } = setup();
    // "closed as not planned" is a reasoned close, and it is the only close a closed-without-merge PR can have
    gh.issues.set(2, issue({ state: "closed", completed: false }));
    expect((await checkCondition({ type: "issue_closed", repo: "org/repo", issue: 2 }, world, ledger))).toMatchObject({ met: true, evidence: expect.stringContaining("not planned") });
    gh.issues.set(3, issue({ state: "open", completed: false }));
    expect((await checkCondition({ type: "issue_closed", repo: "org/repo", issue: 3 }, world, ledger)).met).toBe(false);
    gh.tags.add("v1");
    expect((await checkCondition({ type: "tag_exists", repo: "org/repo", tag: "v1" }, world, ledger)).met).toBe(true);
    expect((await checkCondition({ type: "package_published", registry: "npm", name: "pkg", version: "1.0" }, world, ledger)).met).toBe(true);
    expect((await checkCondition({ type: "gate", script: "bad" }, world, ledger)).met).toBe(false);
  });
  it("review_passed: only a reviewer's approval of the current head counts", async () => {
    const { ledger, gh, world } = setup();
    gh.prs.set(1, pr({ headSha: "h2" }));
    const c = { type: "review_passed" as const, repo: "org/repo", pr: 1 };
    ledger.recordVerdict({ repo: "org/repo", pr: 1, head: "h1", verdict: "approve", by: "subagent:reviewer" }, "subagent:reviewer");
    expect((await checkCondition(c, world, ledger)).met).toBe(false); // an older commit
    ledger.recordVerdict({ repo: "org/repo", pr: 1, head: "h2", verdict: "request_changes", by: "subagent:reviewer" }, "subagent:reviewer");
    expect((await checkCondition(c, world, ledger)).met).toBe(false);
    ledger.recordVerdict({ repo: "org/repo", pr: 1, head: "h2", verdict: "approve", by: "subagent:reviewer" }, "subagent:reviewer");
    expect((await checkCondition(c, world, ledger)).evidence).toBe("approved by subagent:reviewer at h2");
  });
});

describe("stall check", () => {
  it("closes a waiting step whose package is already published, without a stall repost (#187)", async () => {
    const s = setup();
    s.ledger.createPlan({ title: "release", steps: [{ title: "publish pkg 1.0", done_when: { type: "package_published", registry: "crates", name: "pkg", version: "1.0" } }] }, "lead:core");
    s.ledger.setState("p1.1", "waiting", { actor: "lead:core", waiting_on: "owner publish", until: "2026-03-01T01:00:00Z" });
    const r = await s.tick("2026-03-01T02:00:00Z");
    expect(r.finished.map((x) => x.id)).toContain("p1.1");
    expect(s.ledger.step("p1.1")!.state).toBe("done");
    expect(r.stalled.some((x) => x.kind === "until_passed" && x.id === "p1.1")).toBe(false);
  });

  it("marks a merged step done and announces its dependent", async () => {
    const s = setup();
    // B is a worker-servable step (#203: an owner_confirms step is the owner's turn and is not "ready work")
    s.ledger.createPlan({ title: "x", thread: "$t", steps: [{ title: "A", done_when: { type: "pr_merged", repo: "org/repo", pr: 1 } }, { title: "B", after: ["1"], done_when: { type: "tag_exists", repo: "org/repo", tag: "v2" } }] }, "superagent");
    s.ledger.setState("p1.1", "active", { actor: "superagent" });
    s.gh.prs.set(1, pr({ state: "merged", mergeCommit: "c1" }));
    const r = await s.tick("2026-03-01T00:10:00Z");
    expect(r.finished.map((x) => x.id)).toEqual(["p1.1"]);
    expect(r.ready.map((x) => x.id)).toEqual(["p1.2"]);
    expect((await s.tick("2026-03-01T00:20:00Z")).ready).toEqual([]); // announced once
  });

  it("reports a waiting step whose time passed, a silent active step, and a PR ready but unmerged", async () => {
    const s = setup();
    s.ledger.createPlan({ title: "x", thread: "$t", steps: [{ title: "W", done_when: { type: "owner_confirms" } }, ]}, "superagent");
    s.ledger.setState("p1.1", "active", { actor: "superagent" });
    s.ledger.setState("p1.1", "waiting", { actor: "superagent", waiting_on: "reply", until: "2026-03-01T01:00:00Z" });
    s.ledger.createPlan({ title: "y", thread: "$t", steps: [{ title: "P", done_when: { type: "pr_merged", repo: "org/repo", pr: 7 } }] }, "superagent");
    s.ledger.setState("p2.1", "active", { actor: "superagent" });
    s.gh.prs.set(7, pr({ number: 7, checks: "success", updatedAt: "2026-02-28T20:00:00Z" }));
    const r = await s.tick("2026-03-01T02:00:00Z");
    expect(r.stalled.map((x) => [x.kind, x.id, x.thread])).toEqual([["until_passed", "p1.1", "$t"], ["pr_ready_not_merged", "p2.1", "$t"]]);
  });

  it("a red CI is reported after an hour; before that nothing", async () => {
    const s = setup();
    s.ledger.createPlan({ title: "y", steps: [{ title: "P", done_when: { type: "pr_merged", repo: "org/repo", pr: 7 } }] }, "superagent");
    s.ledger.setState("p1.1", "active", { actor: "superagent" });
    s.gh.prs.set(7, pr({ number: 7, checks: "failure", updatedAt: "2026-03-01T00:30:00Z" }));
    expect((await s.tick("2026-03-01T01:00:00Z")).stalled).toEqual([]);
    expect((await s.tick("2026-03-01T01:40:00Z")).stalled.map((x) => x.kind)).toEqual(["ci_red"]);
  });

  it("an owner instruction without a task is reported after ten minutes, until it has one", async () => {
    const s = setup();
    s.memory.appendJsonl("instructions.jsonl", { event_id: "$i1", time: "2026-03-01T00:00:00Z", thread: "$i1", body: "do the thing", status: "open" });
    expect((await s.tick("2026-03-01T00:05:00Z")).stalled).toEqual([]);
    expect((await s.tick("2026-03-01T00:11:00Z")).stalled.map((x) => [x.kind, x.id])).toEqual([["instruction_without_task", "$i1"]]);
    s.memory.appendJsonl("instructions.jsonl", { event_id: "$i1", status: "planned" });
    expect((await s.tick("2026-03-01T00:21:00Z")).stalled).toEqual([]);
  });
});

describe("a read-only check", () => {
  it("settles nothing and marks nothing ready; the ten-minute check still does both afterwards", async () => {
    const s = setup();
    s.gh.tags.add("v1");
    s.ledger.createPlan({ title: "x", steps: [{ title: "A", done_when: { type: "tag_exists", repo: "org/repo", tag: "v1" } }, { title: "B", after: ["1"], done_when: { type: "tag_exists", repo: "org/repo", tag: "v2" } }] }, "superagent");
    s.ledger.setState("p1.1", "active", { actor: "superagent" });
    const ro = await stallCheck(s.ledger, s.world, s.memory, TH, at("2026-03-01T00:00:00Z"), { readOnly: true });
    expect(ro.finished).toEqual([]);
    expect(s.ledger.step("p1.1")!.state).toBe("active");
    expect(s.ledger.step("p1.2")!.ready_notified).toBeFalsy();
    const full = await s.tick("2026-03-01T00:10:00Z");
    expect(full.finished.map((x) => x.id)).toEqual(["p1.1"]);
    expect(full.ready.map((x) => x.id)).toEqual(["p1.2"]);
  });
});

describe("morning digest", () => {
  it("says only what changed, what is stalled and what needs the owner; nothing when quiet", () => {
    const s = setup();
    expect(buildDigest(s.ledger, s.memory, [])).toBeNull();
    s.ledger.createPlan({ title: "x", steps: [{ title: "A", done_when: { type: "owner_confirms" } }] }, "superagent");
    s.ledger.setState("p1.1", "active", { actor: "superagent" });
    s.ledger.setState("p1.1", "needs_owner", { actor: "superagent", question: "Which branch?" });
    const d = buildDigest(s.ledger, s.memory, [])!;
    expect(d).toContain("- p1.1 A: now needs_owner [by superagent]");
    expect(d).toContain("Needs the owner:\n- p1.1 A: Which branch?");
    s.ledger.digestPosted();
    expect(buildDigest(s.ledger, s.memory, [])).toContain("Needs the owner"); // asks stay until answered
    expect(buildDigest(s.ledger, s.memory, [])).not.toContain("Changed since");
  });
});


describe("a publish that already happened makes its owner_confirms moot (#195)", () => {
  it("settles the waiting approval step and the publish step on the tick, with no stall repost", async () => {
    const s = setup();
    s.ledger.createPlan({ title: "publish pkg", steps: [
      { title: "approve pkg 1.0", done_when: { type: "owner_confirms" } },
      { title: "publish pkg 1.0", after: ["1"], done_when: { type: "package_published", registry: "crates", name: "pkg", version: "1.0" } },
    ] }, "lead:core");
    s.ledger.setState("p1.1", "waiting", { actor: "lead:core", waiting_on: "owner yes", until: "2026-03-01T01:00:00Z" });
    const r = await s.tick("2026-03-01T02:00:00Z");
    expect(s.ledger.step("p1.1")!.state).toBe("done");
    expect(s.ledger.step("p1.2")!.state).toBe("done");
    expect(s.ledger.doneEvidence("p1.1")).toContain("moot");
    expect(r.stalled.some((x) => x.kind === "until_passed" && x.id === "p1.1")).toBe(false);
  });
});

describe("a dropped step is never a stall finding (#255)", () => {
  it("skips a dropped step whose PR is red and whose condition would otherwise be reported", async () => {
    const root = tmp();
    const ledger = new Ledger(root, () => new Date("2026-12-24T07:00:00Z"), { scope: "lead:a" });
    const memory = new Memory(root); memory.init();
    const { steps } = ledger.createPlan({ title: "w", steps: [{ title: "colmat-rs#455", kind: "issue", handle: { repo: "o/r", issue: 455 }, done_when: { type: "issue_closed", repo: "o/r", issue: 455 } }] }, "lead:a");
    ledger.setState(steps[0].id, "dropped", { actor: "lead:a", reason: "not wanted" });
    // the world still says the PR is red: the observation is there, but the step is closed
    ledger.observed.set(steps[0].id, { pr: { state: "open", checks: "failure", requiredRed: ["Rust (workspace)"] } } as any);
    const rep = await stallCheck(ledger, { gh: new FakeGh() as any, packages: { published: async () => false } as any, gate: async () => 0 }, memory, { activeSilentHours: 6, prReadyHours: 6, ciRedHours: 1, instructionMinutes: 10, questionHours: 3 }, new Date("2026-12-24T21:00:00Z"));
    expect(rep.stalled.filter((x) => x.id === steps[0].id)).toEqual([]);
  });
});

describe("a closed unmerged PR does not settle a step (#288)", () => {
  it("keeps the waiting step open, and says why", async () => {
    const root = tmp();
    const ledger = new Ledger(root, () => new Date("2026-12-26T01:40:00Z"), { scope: "lead:core" });
    const memory = new Memory(root); memory.init();
    const { steps } = ledger.createPlan({ title: "w", steps: [{ key: "a", title: "tenferro-rs#3378", kind: "pr", handle: { repo: "org/repo", pr: 3378 }, done_when: { type: "pr_merged", repo: "org/repo", pr: 3378 } }] }, "lead:core");
    ledger.setState(steps[0].id, "waiting", { actor: "lead:core", waiting_on: "the PR", until: "2026-12-27T00:00:00Z" });
    const gh = new FakeGh();
    gh.prs.set(3378, pr({ number: 3378, state: "closed", checks: "none" }));
    const rep = await stallCheck(ledger, { gh: gh as any, packages: { published: async () => false } as any, gate: async () => 0 }, memory, { activeSilentHours: 6, prReadyHours: 6, ciRedHours: 1, instructionMinutes: 10, questionHours: 3 }, new Date("2026-12-26T01:41:00Z"));
    expect(rep.finished.some((s) => s.id === steps[0].id)).toBe(false);
    expect(ledger.step(steps[0].id)!.state).toBe("waiting");
  });

  it("settles on a merged PR", async () => {
    const root = tmp();
    const ledger = new Ledger(root, () => new Date("2026-12-26T01:40:00Z"), { scope: "lead:core" });
    const memory = new Memory(root); memory.init();
    const { steps } = ledger.createPlan({ title: "w", steps: [{ key: "a", title: "org/repo#5", kind: "pr", handle: { repo: "org/repo", pr: 5 }, done_when: { type: "pr_merged", repo: "org/repo", pr: 5 } }] }, "lead:core");
    ledger.setState(steps[0].id, "waiting", { actor: "lead:core", waiting_on: "the PR", until: "2026-12-27T00:00:00Z" });
    const gh = new FakeGh();
    gh.prs.set(5, pr({ number: 5, state: "merged" as any }));
    const rep = await stallCheck(ledger, { gh: gh as any, packages: { published: async () => false } as any, gate: async () => 0 }, memory, { activeSilentHours: 6, prReadyHours: 6, ciRedHours: 1, instructionMinutes: 10, questionHours: 3 }, new Date("2026-12-26T01:41:00Z"));
    expect(rep.finished.some((s) => s.id === steps[0].id)).toBe(true);
  });
});
