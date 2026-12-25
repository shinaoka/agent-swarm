import { describe, expect, it } from "vitest";
import { appendFileSync, readFileSync } from "node:fs";
import { Ledger, LedgerError } from "../src/ledger/ledger.js";
import { tmp } from "./helpers.js";

const T0 = new Date("2026-03-01T00:00:00Z");
const mk = (clock = () => T0) => new Ledger(tmp(), clock);
const merged = (pr?: number) => ({ type: "pr_merged" as const, repo: "org/repo", pr });

describe("ledger rules", () => {
  it("no plan needs the owner's approval: a multi-step plan starts at once, and its later steps wait only for their dependencies", () => {
    const l = mk();
    // #203: a pr_merged condition needs its PR to be startable
    const many = l.createPlan({ title: "many", steps: [{ title: "A", done_when: merged(1) }, { title: "B", after: ["1"], done_when: merged(2) }] }, "lead:x");
    expect(many.plan).not.toHaveProperty("approved");
    expect((l as any).approvePlan).toBeUndefined();
    expect(l.isStartable(l.step("p1.1")!)).toBe(true);
    expect(l.setState("p1.1", "active", { actor: "lead:x" }).state).toBe("active");
    expect(() => l.setState("p1.2", "active", { actor: "lead:x" })).toThrow("waits for p1.1");
  });
  it("a log written under the old approval rule still replays", () => {
    const l = mk();
    l.createPlan({ title: "x", steps: [{ title: "A", done_when: merged() }] }, "superagent");
    const f = (l as any).eventsPath as string;
    appendFileSync(f, JSON.stringify({ seq: 99, time: "2026-01-01T00:00:00.000Z", actor: "superagent", type: "plan_approved", plan: "p1" }) + "\n");
    l.rebuild();
    expect(l.plan("p1")).toBeDefined();
    expect(l.steps().map((x) => x.id)).toEqual(["p1.1"]);
  });

  it("worker requests live in the log: recorded once, answered once, and replayed after a reload", () => {
    const l = mk();
    const r = { id: "$req", kind: "claude", repo: "org/repo", priority: 5, brief: "b" };
    l.recordWorkerRequest(r, "lead:a");
    l.recordWorkerRequest(r, "lead:a");
    expect(l.workerRequests()).toEqual([{ ...r, requested: T0.toISOString() }]);
    expect(l.answerWorkerRequest("$req", "started", "w1", "superagent")).toBe(true);
    expect(l.answerWorkerRequest("$req", "refused", undefined, "superagent")).toBe(false);
    l.rebuild();
    expect(l.workerRequests()).toEqual([{ ...r, requested: T0.toISOString(), outcome: "started", note: "w1" }]);
  });

  it("only the program sets a checkable step done, and done needs evidence", () => {
    const l = mk();
    l.createPlan({ title: "x", steps: [{ title: "a", done_when: merged(5) }] }, "superagent");
    l.setState("p1.1", "active", { actor: "superagent" });
    expect(() => l.setState("p1.1", "done", { actor: "superagent", evidence: "I opened the PR" })).toThrow("only the program");
    expect(() => l.setState("p1.1", "done", { actor: "program" })).toThrow("needs evidence");
    expect(l.setState("p1.1", "done", { actor: "program", evidence: "merged abc" }).state).toBe("done");
    expect(() => l.setState("p1.1", "active", { actor: "superagent" })).toThrow("cannot change");
  });

  it("owner_confirms: a model cannot write done at all, whatever it cites", () => {
    const l = mk();
    l.ownerEvents = (id) => id === "$owner1";
    l.createPlan({ title: "x", steps: [{ title: "a", done_when: { type: "owner_confirms" } }] }, "superagent");
    l.setState("p1.1", "active", { actor: "superagent" });
    expect(() => l.setState("p1.1", "done", { actor: "superagent", evidence: "$forged" })).toThrow("only the program writes done");
    expect(() => l.setState("p1.1", "done", { actor: "superagent", evidence: "$owner1" })).toThrow("only the program writes done");
    expect(l.step("p1.1")!.state).toBe("active");
  });

  it("waiting needs until in the future and waiting_on; needs_owner needs a question; dropping needs a reason", () => {
    const l = mk();
    l.createPlan({ title: "x", steps: [{ title: "a", done_when: merged() }] }, "superagent");
    l.setState("p1.1", "active", { actor: "superagent" });
    expect(() => l.setState("p1.1", "waiting", { actor: "superagent", waiting_on: "CI" })).toThrow("until");
    expect(() => l.setState("p1.1", "waiting", { actor: "superagent", waiting_on: "CI", until: "2026-02-01T00:00:00Z" })).toThrow("future");
    expect(() => l.setState("p1.1", "waiting", { actor: "superagent", until: "2026-03-02T00:00:00Z" })).toThrow("waiting_on");
    expect(l.setState("p1.1", "waiting", { actor: "superagent", waiting_on: "CI", until: "2026-03-02T00:00:00Z" }).waiting?.until).toBe("2026-03-02T00:00:00Z");
    expect(() => l.setState("p1.1", "needs_owner", { actor: "superagent" })).toThrow("question");
    expect(() => l.setState("p1.1", "dropped", { actor: "superagent" })).toThrow("reason");
  });

  it("dropping a step others depend on releases them (#266)", () => {
    const l = mk();
    l.createPlan({ title: "x", steps: [{ title: "A", done_when: merged() }, { title: "B", after: ["1"], done_when: merged() }] }, "superagent");
    l.setState("p1.1", "dropped", { actor: "superagent", reason: "obsolete" });
    // #266: a dropped dependency releases its dependent instead of flagging the plan for the owner (the flag blocked every
    // dependent and left the plan unrecoverable in place).
    expect(l.plan("p1")!.needs_owner).toBeUndefined();
    // the plan is not flagged; the dependent starts once its own condition can be met
    expect(l.setState("p1.2", "active", { actor: "superagent" }).state).toBe("active");
  });

  it("dependents become ready once, only when their dependencies are done", () => {
    const l = mk();
    l.createPlan({ title: "x", steps: [{ title: "A", done_when: merged(1) }, { title: "B", after: ["1"], done_when: merged(2) }] }, "superagent");
    expect(l.readySteps().map((s) => s.id)).toEqual(["p1.1"]);
    l.markReady("p1.1");
    l.setState("p1.1", "active", { actor: "superagent" });
    l.setState("p1.1", "done", { actor: "program", evidence: "e" });
    expect(l.readySteps().map((s) => s.id)).toEqual(["p1.2"]);
    l.markReady("p1.2");
    expect(l.readySteps()).toEqual([]);
  });

  it("a dependency cycle is refused before anything is written", () => {
    const l = mk();
    const gone = () => l.createPlan({ title: "x", steps: [
      { key: "a", title: "A", after: ["b"], done_when: merged() },
      { key: "b", title: "B", after: ["a"], done_when: merged() },
    ] }, "superagent");
    expect(gone).toThrow(/dependency cycle/);
    expect(l.plans()).toEqual([]); // nothing was written: no plan, no steps
    // a self-dependency is the same cycle
    expect(() => l.createPlan({ title: "y", steps: [{ key: "s", title: "S", after: ["s"], done_when: merged() }] }, "superagent")).toThrow(/dependency cycle/);
    // a diamond is not a cycle
    const ok = l.createPlan({ title: "z", steps: [
      { key: "a", title: "A", done_when: merged() },
      { key: "b", title: "B", after: ["a"], done_when: merged() },
      { key: "c", title: "C", after: ["a"], done_when: merged() },
      { key: "d", title: "D", after: ["b", "c"], done_when: merged() },
    ] }, "superagent");
    expect(ok.steps.map((s) => [s.id, s.after])).toEqual([["p1.1", []], ["p1.2", ["p1.1"]], ["p1.3", ["p1.1"]], ["p1.4", ["p1.2", "p1.3"]]]);
    expect(l.derive(ok.steps[3]).state).toBe("todo"); // waits for both branches
  });

  it("a dependency on another plan's step is allowed, and keeps the step waiting until it is done", () => {
    const l = mk();
    l.createPlan({ title: "x", steps: [{ key: "a", title: "A", done_when: merged() }] }, "superagent");
    expect(() => l.createPlan({ title: "y", steps: [
      { key: "b", title: "B", after: ["p1.1"], done_when: merged() },
      { key: "c", title: "C", after: ["b", "p1.1"], done_when: merged() },
    ] }, "superagent")).not.toThrow();
    expect(l.derive(l.step("p2.1")!).state).toBe("todo"); // waits for p1.1, in the other plan
    expect(l.derive(l.step("p2.2")!).state).toBe("todo");
    l.markReady("p1.1");
    l.setState("p1.1", "active", { actor: "superagent" });
    l.setState("p1.1", "done", { actor: "program", evidence: "e" });
    expect(l.derive(l.step("p2.1")!).state).toBe("ready");
  });

  it("unknown dependency and malformed conditions are refused", () => {
    const l = mk();
    expect(() => l.createPlan({ title: "x", steps: [{ title: "a", after: ["9"], done_when: merged() }] }, "superagent")).toThrow(LedgerError);
    expect(() => l.createPlan({ title: "x", steps: [{ title: "a", done_when: { type: "issue_closed", repo: "o/r" } as any }] }, "superagent")).toThrow("issue");
  });

  it("the state is rebuilt from the event log", () => {
    const root = tmp();
    const a = new Ledger(root, () => T0);
    a.createPlan({ title: "x", steps: [{ title: "A", done_when: merged(1) }] }, "superagent");
    a.setState("p1.1", "active", { actor: "superagent" });
    a.addLink("p1.1", "https://example.org/pr/1", "superagent");
    const before = a.steps();
    a.close();
    const b = new Ledger(root, () => T0); // replays events.jsonl
    expect(b.steps()).toEqual(before);
    expect(readFileSync(b.eventsPath, "utf8").trim().split("\n")).toHaveLength(5); // the schema event, then four
  });

  it("the superagent cannot record a verdict as its own", () => {
    const l = mk();
    expect(() => l.recordVerdict({ repo: "o/r", pr: 1, head: "h", verdict: "approve", by: "superagent" }, "superagent")).toThrow("does not review");
  });
});
