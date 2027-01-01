import { appendFileSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { World, checkCondition, observeSteps, settleSteps } from "../src/ledger/checks.js";
import { Derived, Observation } from "../src/ledger/derive.js";
import { Kinds, loadKinds } from "../src/ledger/kinds.js";
import { Ledger, LedgerError, LedgerView, openLedgerView } from "../src/ledger/ledger.js";
import { leadLedgers } from "../src/ledger/peers.js";
import { closesIssue, stallCheck } from "../src/ledger/stall.js";
import { StepInput } from "../src/ledger/ledger.js";
import { STEP_STATES } from "../src/ledger/types.js";
import { Memory } from "../src/memory.js";
import { buildLeadTools } from "../src/tools/index.js";
import { LeadContext } from "../src/tools/context.js";
import { ThreadLog } from "../src/matrix/threadlog.js";
import { systemClock } from "../src/util.js";
import { loadConfig } from "../src/config.js";
import { FakeGh, FakeMatrix, makeConfigDir, pr, tmp } from "./helpers.js";

const T0 = new Date("2026-03-01T00:00:00Z");
const TH = { activeSilentHours: 6, prReadyHours: 6, ciRedHours: 1, instructionMinutes: 10, questionHours: 3 };
const prStep = (o: Partial<StepInput> = {}): StepInput => ({ title: "a PR", kind: "pr", handle: { repo: "org/repo", pr: 1 }, ...o });

function world(gh = new FakeGh(), extra: Partial<World> = {}): World {
  return { gh, packages: { published: async () => false }, gate: async () => 1, ...extra };
}
function stall(l: Ledger, w: World, now = T0) {
  const memory = new Memory(tmp(), () => now);
  memory.init();
  return stallCheck(l, w, memory, TH, now);
}
/** The tools of a lead on a given ledger: the task tools are the same for the superagent. */
function tools(ledger: Ledger, gh = new FakeGh(), actor = "lead:demo") {
  const memRoot = tmp();
  const memory = new Memory(memRoot);
  memory.init();
  const ctx = {
    cfg: loadConfig(makeConfigDir()), memory, ledger, matrix: new FakeMatrix(), threadLog: new ThreadLog(tmp()), clock: () => T0, runId: "r", thread: "$t", replyRoom: "!owner:x",
    actor, gh, reader: gh, repos: ["org/repo"], upstream: ["org/up"], scratchDir: tmp(), subagents: { start: async () => "s" }, onOwnerReply: () => {},
  } as unknown as LeadContext;
  return (name: string, args: any) => buildLeadTools(ctx).find((t) => t.name === name)!.execute("id", args) as Promise<any>;
}

describe("what the program enforces (each test fails when its enforcement is removed)", () => {
  it("only the program sets done: a model's call is refused, in the ledger and through the tool", async () => {
    const l = new Ledger(tmp(), () => T0);
    l.createPlan({ title: "x", steps: [prStep()] }, "lead:demo");
    l.setState("p1.1", "active", { actor: "lead:demo" });
    expect(() => l.setState("p1.1", "done", { actor: "lead:demo", evidence: "I merged it" })).toThrow("only the program");
    const call = tools(l);
    await expect(call("task_update", { step: "p1.1", to: "done", evidence: "trust me" })).rejects.toThrow("only the program");
    expect(l.step("p1.1")!.state).toBe("active");
    expect(l.setState("p1.1", "done", { actor: "program", evidence: "merged abc" }).state).toBe("done");
  });

  it("a wait needs until (and it must lie ahead)", async () => {
    const l = new Ledger(tmp(), () => T0);
    l.createPlan({ title: "x", steps: [prStep()] }, "lead:demo");
    const call = tools(l);
    await expect(call("task_update", { step: "p1.1", to: "waiting", waiting_on: "CI" })).rejects.toThrow("until");
    await expect(call("task_update", { step: "p1.1", to: "waiting", waiting_on: "CI", until: "2026-02-01T00:00:00Z" })).rejects.toThrow("future");
    await call("task_update", { step: "p1.1", to: "waiting", waiting_on: "CI", until: "2026-03-02T00:00:00Z" });
    expect(l.step("p1.1")!.waiting).toMatchObject({ on: "CI", until: "2026-03-02T00:00:00Z" });
    expect(l.step("p1.1")!.waiting!.since).toMatch(/^\d{4}-\d{2}-\d{2}T/); // #332: when the wait began
  });

  it("a park is refused (it is a wait with a date now), and the stall check brings a wait back when its date passes", async () => {
    const l = new Ledger(tmp(), () => T0);
    l.createPlan({ title: "x", steps: [prStep()] }, "lead:demo");
    const call = tools(l);
    // `parked` is refused outright (#116); waiting is the state that says what and until when
    await expect(call("task_update", { step: "p1.1", to: "parked", reason: "later", review_at: "2026-03-09T00:00:00Z" })).rejects.toThrow(/not a state any more/);
    await expect(call("task_update", { step: "p1.1", to: "waiting", waiting_on: "the owner" })).rejects.toThrow(/until/);
    await call("task_update", { step: "p1.1", to: "waiting", waiting_on: "the owner", until: "2026-03-09T00:00:00Z" });
    expect(l.step("p1.1")!.waiting).toMatchObject({ on: "the owner", until: "2026-03-09T00:00:00Z" });
    // a wait is silent until its date, then the stall check reports it (the park's own kind is gone with the state)
    expect((await stall(l, world(), new Date("2026-03-08T00:00:00Z"))).stalled.filter((s) => s.id === "p1.1")).toEqual([]);
    expect((await stall(l, world(), new Date("2026-03-10T00:00:00Z"))).stalled.map((s) => s.kind)).toContain("until_passed");
  });

  it("a drop needs a reason", async () => {
    const l = new Ledger(tmp(), () => T0);
    l.createPlan({ title: "x", steps: [prStep()] }, "lead:demo");
    const call = tools(l);
    await expect(call("task_update", { step: "p1.1", to: "dropped" })).rejects.toThrow("reason");
    await call("task_update", { step: "p1.1", to: "dropped", reason: "obsolete" });
    expect(l.step("p1.1")!.dropped).toEqual({ reason: "obsolete" });
  });

  it("an issue_closed step whose PR has no closing reference is reported, and told at once when the PR is attached", async () => {
    const l = new Ledger(tmp(), () => T0);
    const gh = new FakeGh();
    gh.prs.set(5, pr({ number: 5, closes: [] }));
    l.createPlan({ title: "x", steps: [{ title: "fix #7", kind: "issue", handle: { repo: "org/repo", issue: 7 } }] }, "lead:demo");
    const out = (await tools(l, gh)("task_update", { step: "p1.1", handle: { pr: 5 } })).content[0].text;
    expect(out).toMatch(/WARNING: .*no closing reference to org\/repo#7/);
    const rep = await stall(l, world(gh));
    expect(rep.stalled.find((s) => s.kind === "no_closing_reference")?.detail).toContain("Closes org/repo#7");
    gh.prs.set(5, pr({ number: 5, closes: ["org/repo#7"] }));
    expect((await stall(l, world(gh))).stalled.map((s) => s.kind)).not.toContain("no_closing_reference");
    expect(closesIssue("Closes org/repo#7", "org/repo", 7)).toBe(true);
    expect(closesIssue("fixes #7", "org/repo", 7)).toBe(true);
    expect(closesIssue("see #7", "org/repo", 7)).toBe(false);
    expect(closesIssue("Closes other/repo#7", "org/repo", 7)).toBe(false);
  });

  it("when a step is done its parent is checked again at once, in the same pass", async () => {
    const l = new Ledger(tmp(), () => T0, { scope: "lead:demo" });
    const gh = new FakeGh();
    gh.prs.set(1, pr({ number: 1, state: "merged", mergeCommit: "abc" }));
    // p1.1 is a PR step nobody started (todo): its turn would not come by itself, only its child's completion re-checks it
    l.createPlan({ title: "x", steps: [prStep({ owner: "lead:demo" }), { title: "child", kind: "gate", handle: { script: "ok" }, parent: "p1.1" }] }, "lead:demo");
    l.setState("p1.2", "active", { actor: "lead:demo" });
    const finished = await settleSteps(l, world(gh, { gate: async () => 0 }));
    expect(finished.map((s) => s.id)).toEqual(["p1.2", "p1.1"]);
    expect(l.step("p1.1")).toMatchObject({ state: "done" });
  });

  it("a lead with ready steps and neither a request nor a worker for them is reported", async () => {
    const l = new Ledger(tmp(), () => T0, { scope: "lead:demo" });
    // ready, worker-servable steps (#203: an owner_confirms step is not takeable)
    const job = { type: "ci_green" as const, repo: "org/repo", ref: "main", workflow: "ci" };
    l.createPlan({ title: "x", steps: [
      { title: "alone", kind: "job", done_when: job },
      { title: "asked", kind: "job", handle: { request: "req-1" }, done_when: job },
      { title: "worked", kind: "job", handle: { worker: "w1" }, done_when: job },
    ] }, "lead:demo");
    const w = world();
    await stall(l, w); // announces them ready
    const later = new Date(T0.getTime() + 20 * 60_000);
    const items = (await stall(l, w, later)).stalled.filter((s) => s.kind === "ready_unattended");
    expect(items.map((s) => s.id)).toEqual(["p1.1"]);
    // the superagent's own ledger has no such rule: its ready steps are its own to do
    const sa = new Ledger(tmp(), () => T0);
    sa.createPlan({ title: "x", steps: [{ title: "alone", done_when: { type: "ci_green", repo: "org/repo", ref: "main", workflow: "ci" } }] }, "superagent");
    await stall(sa, w);
    expect((await stall(sa, w, later)).stalled.map((s) => s.kind)).toEqual(["ready_not_started"]);
  });

  it("two steps on one lane do not run at once", () => {
    const l = new Ledger(tmp(), () => T0);
    l.createPlan({ title: "x", steps: [{ title: "a", lane: "gpu-box", done_when: { type: "owner_confirms" } }, { title: "b", lane: "gpu-box", done_when: { type: "owner_confirms" } }] }, "superagent");
    l.setState("p1.1", "active", { actor: "superagent" });
    expect(() => l.setState("p1.2", "active", { actor: "superagent" })).toThrow("lane gpu-box is in use by p1.1");
  });
});

describe("the derivation table: state and ball come from the handles, never from a stored flag", () => {
  const obs = (o: Partial<Observation>): Observation => ({ at: "t", ...o });
  const open = (o: Partial<NonNullable<Observation["pr"]>> = {}): Observation["pr"] => ({ state: "open", draft: false, checks: "success", reviewDecision: "", ...o });
  const cases: Array<{ name: string; steps?: StepInput[]; setup?: (l: Ledger) => void; seen?: Record<string, Observation>; id?: string; state: Derived; ball: string | null }> = [
    { name: "nothing before it: ready, the owner holds the ball", steps: [{ title: "s", done_when: { type: "owner_confirms" } }], state: "ready", ball: "lead:demo" },
    { name: "after a step of another lead: todo, that lead holds the ball", steps: [{ title: "up", owner: "lead:other", done_when: { type: "owner_confirms" } }, { title: "me", after: ["1"], done_when: { type: "owner_confirms" } }], id: "p1.2", state: "todo", ball: "lead:other" },
    { name: "started, no worker: active, the owner", setup: (l) => l.setState("p1.1", "active", { actor: "lead:demo" }), steps: [{ title: "s", done_when: { type: "owner_confirms" } }], state: "active", ball: "lead:demo" },
    { name: "a worker holds it and runs (or nobody can tell): active, the worker", steps: [prStep({ kind: "job", handle: { worker: "w1" }, done_when: { type: "owner_confirms" } })], state: "active", ball: "worker:w1" },
    { name: "the worker no longer runs: the ball passes to the owner of the step", steps: [prStep({ kind: "job", handle: { worker: "w1" }, done_when: { type: "owner_confirms" } })], seen: { "p1.1": obs({ workerAlive: false }) }, state: "ready", ball: "lead:demo" },
    { name: "PR is a draft: the author, the worker", steps: [prStep({ handle: { repo: "org/repo", pr: 1, worker: "w1" } })], seen: { "p1.1": obs({ pr: open({ draft: true }) }) }, state: "review", ball: "worker:w1" },
    { name: "CI red: the author", steps: [prStep({ handle: { repo: "org/repo", pr: 1, worker: "w1" } })], seen: { "p1.1": obs({ pr: open({ checks: "failure" }) }) }, state: "review", ball: "worker:w1" },
    { name: "changes requested and the worker is gone: the owner", steps: [prStep({ handle: { repo: "org/repo", pr: 1, worker: "w1" } })], seen: { "p1.1": obs({ workerAlive: false, pr: open({ reviewDecision: "CHANGES_REQUESTED" }) }) }, state: "review", ball: "lead:demo" },
    { name: "waiting for review: the reviewer", steps: [prStep()], seen: { "p1.1": obs({ pr: open({ checks: "pending" }) }) }, state: "review", ball: "reviewer" },
    { name: "approved and green: whoever merges, the owner", steps: [prStep()], seen: { "p1.1": obs({ pr: open({ reviewDecision: "APPROVED" }) }) }, state: "review", ball: "lead:demo" },
    { name: "stacked on a PR whose CI is red: that PR's ball holder first", steps: [prStep({ handle: { repo: "org/repo", pr: 1, worker: "w1" } }), prStep({ handle: { repo: "org/repo", pr: 2, stacked_on: "p1.1" } })], id: "p1.2", seen: { "p1.1": obs({ pr: open({ checks: "failure" }) }), "p1.2": obs({ pr: open({ reviewDecision: "APPROVED" }) }) }, state: "review", ball: "worker:w1" },
    { name: "merged but not yet settled: the program", steps: [prStep()], seen: { "p1.1": obs({ pr: open({ state: "merged" }) }) }, state: "active", ball: "program" },
    { name: "needs the owner: the owner", setup: (l) => l.setState("p1.1", "needs_owner", { actor: "lead:demo", question: "which?" }), steps: [{ title: "s", done_when: { type: "owner_confirms" } }], state: "needs_owner", ball: "owner" },
    { name: "waiting: whoever it waits on", setup: (l) => l.setState("p1.1", "waiting", { actor: "lead:demo", waiting_on: "upstream", until: "2026-03-02T00:00:00Z" }), steps: [{ title: "s", done_when: { type: "owner_confirms" } }], state: "waiting", ball: "upstream" },
    { name: "done by the program: nobody", setup: (l) => l.setState("p1.1", "done", { actor: "program", evidence: "e" }), steps: [{ title: "s", done_when: { type: "owner_confirms" } }], state: "done", ball: null },
    { name: "dropped: nobody", setup: (l) => l.setState("p1.1", "dropped", { actor: "lead:demo", reason: "r" }), steps: [{ title: "s", done_when: { type: "owner_confirms" } }], state: "dropped", ball: null },
  ];
  for (const c of cases) {
    it(c.name, () => {
      const l = new Ledger(tmp(), () => T0, { scope: "lead:demo" });
      l.createPlan({ title: "x", steps: (c.steps ?? []).map((s) => ({ owner: "lead:demo", ...s })) }, "lead:demo");
      c.setup?.(l);
      for (const [id, o] of Object.entries(c.seen ?? {})) l.observed.set(id, o);
      const d = l.derive(l.step(c.id ?? "p1.1")!);
      expect([d.state, d.ball]).toEqual([c.state, c.ball]);
    });
  }

  it("ready and review are never stored: no event writes them, and a stored state of `todo` derives to `ready`", () => {
    const l = new Ledger(tmp(), () => T0);
    l.createPlan({ title: "x", steps: [{ title: "s", done_when: { type: "owner_confirms" } }] }, "superagent");
    expect(l.step("p1.1")!.state).toBe("todo");
    expect(l.derive(l.step("p1.1")!).state).toBe("ready");
    expect(STEP_STATES).not.toContain("ready");
    expect(STEP_STATES).not.toContain("review");
  });

  it("observeSteps looks at GitHub and at the worker, keeps the look in memory only, and a failed look keeps the last one", async () => {
    const root = tmp();
    const l = new Ledger(root, () => T0);
    l.createPlan({ title: "x", steps: [prStep({ handle: { repo: "org/repo", pr: 1, worker: "w1" } })] }, "superagent");
    const gh = new FakeGh();
    gh.prs.set(1, pr({ checks: "failure" }));
    let alive = true;
    const w = world(gh, { workerAlive: (n) => n === "w1" && alive });
    const before = readFileSync(l.eventsPath, "utf8");
    await observeSteps(l, w, l.kinds, T0);
    expect(l.derive(l.step("p1.1")!)).toMatchObject({ state: "review", ball: "worker:w1" });
    alive = false;
    gh.prs.delete(1); // the look fails
    await observeSteps(l, w, l.kinds, T0);
    expect(l.derive(l.step("p1.1")!)).toMatchObject({ state: "review", ball: "superagent" });
    expect(readFileSync(l.eventsPath, "utf8")).toBe(before);
  });
});

describe("kinds are files", () => {
  const withKinds = (files: Record<string, string>) => {
    const dir = tmp();
    mkdirSync(join(dir, "kinds"));
    for (const [n, c] of Object.entries(files)) writeFileSync(join(dir, "kinds", n), c);
    return new Ledger(tmp(), () => T0, { kinds: loadKinds(dir) });
  };

  it("the framework ships pr, issue, release, job, gate, decision and review", () => {
    expect(loadKinds().names()).toEqual(["decision", "gate", "issue", "job", "pr", "release", "review"]);
  });

  it("a step of a kind with no file is refused with the reason, and nothing is written", () => {
    const l = new Ledger(tmp(), () => T0);
    expect(() => l.createPlan({ title: "x", steps: [{ title: "s", kind: "paper", done_when: { type: "owner_confirms" } }] }, "superagent")).toThrow(/unknown kind "paper": there is no kinds\/paper\.toml/);
    expect(l.plans()).toEqual([]);
    expect(readdirSync(join(l.eventsPath, ".."))).not.toContain("events.jsonl");
  });

  it("a malformed kind file refuses its steps with the reason, and the others still work", () => {
    const l = withKinds({ "bad.toml": "description = [", "short.toml": 'description = "x"\n' });
    expect(() => l.createPlan({ title: "x", steps: [{ title: "s", kind: "bad", done_when: { type: "owner_confirms" } }] }, "superagent")).toThrow(/kinds\/bad\.toml is malformed/);
    expect(() => l.createPlan({ title: "x", steps: [{ title: "s", kind: "short", done_when: { type: "owner_confirms" } }] }, "superagent")).toThrow(/kinds\/short\.toml is malformed: `done_when`/);
    expect(l.createPlan({ title: "ok", steps: [{ title: "s", kind: "decision" }] }, "superagent").steps[0].done_when).toEqual({ type: "owner_confirms" });
  });

  it("a project's own kind is loaded from its kinds directory, and overrides the framework's of the same name", () => {
    const l = withKinds({ "paper.toml": 'description = "A paper."\ndone_when = ["owner_confirms"]\n[handle]\ndoi = "string?"\n' });
    const { steps } = l.createPlan({ title: "x", steps: [{ title: "s", kind: "paper", handle: { doi: "10.0/x" }, done_when: { type: "owner_confirms" } }] }, "superagent");
    expect(steps[0].handle).toEqual({ doi: "10.0/x" });
  });

  it("done_when and the handle are checked against the kind", () => {
    const l = new Ledger(tmp(), () => T0);
    expect(() => l.createPlan({ title: "x", steps: [{ title: "s", kind: "pr", done_when: { type: "tag_exists", repo: "o/r", tag: "v1" } }] }, "superagent")).toThrow(/kind pr cannot be completed by tag_exists/);
    expect(() => l.createPlan({ title: "x", steps: [{ title: "s", kind: "pr", handle: { repo: "o/r", pr: "five" as any } }] }, "superagent")).toThrow(/handle\.pr must be an integer/);
    l.createPlan({ title: "x", steps: [{ title: "s", kind: "pr", handle: { repo: "o/r" } }] }, "superagent");
    expect(() => l.setHandle("p1.1", { repo: "o/r" }, "superagent")).toThrow(/the handle needs pr/);
    const s = l.setHandle("p1.1", { repo: "o/r", pr: 4 }, "superagent");
    expect(s.done_when).toEqual({ type: "pr_merged", repo: "o/r", pr: 4 });
    expect(() => l.createPlan({ title: "y", steps: [{ title: "n" }] }, "superagent")).toThrow("needs done_when");
  });
});

describe("children_done: an umbrella is done when its children are", () => {
  it("re-derives when a child completes, and not before every child is done", async () => {
    const l = new Ledger(tmp(), () => T0);
    l.createPlan({ title: "rel", steps: [{ title: "umbrella", kind: "release", done_when: { type: "children_done" } }] }, "superagent");
    l.addStep("p1", { title: "c1", kind: "gate", handle: { script: "ok" }, parent: "p1.1", done_when: { type: "gate", script: "ok" } }, "superagent");
    l.addStep("p1", { title: "c2", kind: "gate", handle: { script: "ok" }, parent: "p1.1", done_when: { type: "gate", script: "bad" } }, "superagent");
    const w = world(new FakeGh(), { gate: async (s) => (s === "ok" ? 0 : 1) });
    expect((await checkCondition({ type: "children_done" }, w, l)).met).toBe(false); // without the step it cannot say
    l.setState("p1.2", "active", { actor: "superagent" });
    l.setState("p1.3", "active", { actor: "superagent" });
    expect((await settleSteps(l, w)).map((s) => s.id)).toEqual(["p1.2"]);
    expect(l.step("p1.1")!.state).toBe("todo");
    const r = await checkCondition({ type: "children_done" }, w, l, l.step("p1.1")!);
    expect(r).toMatchObject({ met: false, note: expect.stringContaining("1 of 2 children not done: p1.3") });
    w.gate = async () => 0;
    expect((await settleSteps(l, w)).map((s) => s.id)).toEqual(["p1.3", "p1.1"]);
    expect(l.events().filter((e: any) => e.to === "done" && e.step === "p1.1")).toMatchObject([{ actor: "program", evidence: expect.stringContaining("all 2 children done") }]);
  });

  it("a step without children is not done, and a model cannot set an umbrella done", async () => {
    const l = new Ledger(tmp(), () => T0);
    l.createPlan({ title: "rel", steps: [{ title: "umbrella", kind: "release", done_when: { type: "children_done" } }] }, "superagent");
    expect(await settleSteps(l, world())).toEqual([]);
    expect(() => l.setState("p1.1", "done", { actor: "superagent", evidence: "all done" })).toThrow("only the program");
  });

  it("children in a lead's ledger count: the superagent reads them read-only, and finishes the umbrella at its next check", async () => {
    const cfgDir = makeConfigDir();
    mkdirSync(join(cfgDir, "leads"));
    writeFileSync(join(cfgDir, "leads", "demo.toml"), 'name = "lead-demo"\nrepos = ["org/repo"]\nmodel = "faux/m"\n');
    const leadRoot = tmp();
    const lead = new Ledger(leadRoot, () => T0, { scope: "lead:demo" });
    lead.createPlan({ title: "mine", steps: [{ title: "child", kind: "gate", handle: { script: "ok" }, parent: "sa:p1.1", done_when: { type: "gate", script: "ok" } }] }, "lead:demo");
    lead.setState("p1.1", "active", { actor: "lead:demo" });
    const sa = new Ledger(tmp(), () => T0, { scope: "sa", peers: leadLedgers(cfgDir, "demo", { demo: leadRoot }) });
    sa.createPlan({ title: "rel", steps: [{ title: "umbrella", kind: "release", done_when: { type: "children_done" } }] }, "superagent");
    const w = world(new FakeGh(), { gate: async () => 0 });
    expect(await settleSteps(sa, w)).toEqual([]);
    expect(sa.children("p1.1").map((c) => [c.ledger, c.step.id])).toEqual([["lead:demo", "p1.1"]]);
    await settleSteps(lead, w); // the lead's own check finishes its child
    expect((await settleSteps(sa, w)).map((s) => s.id)).toEqual(["p1.1"]);
    expect(sa.step("p1.1")!.state).toBe("done");
    expect(lead.steps().map((s) => s.state)).toEqual(["done"]); // the lead's ledger is as the lead left it
  });
});

describe("storage: one ledger per agent, read-only for everyone else", () => {
  const dirBytes = (root: string): Record<string, string> => {
    const out: Record<string, string> = {};
    const walk = (rel: string) => {
      for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) walk(r); else out[r] = `${statSync(join(root, r)).size}:${readFileSync(join(root, r), "utf8")}`;
      }
    };
    walk("");
    return out;
  };

  it("a LedgerView has no write method at all", () => {
    const l = new Ledger(tmp(), () => T0);
    const v: any = openLedgerView(tmp(), "lead:x");
    const writers = Object.getOwnPropertyNames(Ledger.prototype).filter((n) => !["constructor", "close"].includes(n) && !Object.getOwnPropertyNames(LedgerView.prototype).includes(n));
    expect(writers.length).toBeGreaterThan(8);
    for (const w of writers.filter((n) => !["children", "rawEvents", "refreshPeers", "peerViews", "rebuild"].includes(n))) expect(v[w], w).toBeUndefined();
    expect(l).toBeInstanceOf(LedgerView);
  });

  it("opening and reading a lead's ledger creates and changes nothing, not even a cut last line", () => {
    const root = tmp();
    const lead = new Ledger(root, () => T0, { scope: "lead:demo" });
    lead.createPlan({ title: "p", steps: [{ title: "s", done_when: { type: "owner_confirms" } }] }, "lead:demo");
    appendFileSync(lead.eventsPath, '{"type":"step_s'); // the lead is in the middle of an append
    const before = dirBytes(root);
    const v = openLedgerView(root, "lead:demo");
    v.refresh();
    expect(v.steps().map((s) => s.id)).toEqual(["p1.1"]);
    expect(v.derive(v.step("p1.1")!).state).toBe("ready");
    expect(dirBytes(root)).toEqual(before);
    expect(readdirSync(join(root, "tasks"))).toEqual(["events.jsonl"]); // no sqlite, no copy of the cut line
  });

  it("the superagent's code path cannot open a lead's memory for writing, nor a lead another's", () => {
    const root = tmp();
    writeFileSync(join(root, ".lead"), "demo\n");
    expect(() => new Ledger(root, () => T0)).toThrow(/ledger of lead demo for writing as sa/);
    expect(() => new Ledger(root, () => T0, { scope: "lead:other" })).toThrow(/for writing as lead:other/);
    expect(new Ledger(root, () => T0, { scope: "lead:demo" }).plans()).toEqual([]);
  });

  it("task_query graph is the dependency graph as Mermaid, with each step's state", async () => {
    const l = new Ledger(tmp(), () => T0, { scope: "superagent" });
    l.createPlan({ title: "p", steps: [
      { key: "a", title: "first", done_when: { type: "owner_confirms" } },
      { key: "b", title: "second", after: ["a"], done_when: { type: "owner_confirms" } },
      { key: "c", title: "third", after: ["a"], done_when: { type: "owner_confirms" } },
      { key: "d", title: "join", after: ["b", "c"], done_when: { type: "owner_confirms" } },
    ] }, "superagent");
    const out = (await tools(l, new FakeGh(), "superagent")("task_query", { view: "graph" })).content[0].text;
    expect(out).toContain("graph TD");
    expect(out).toContain("p1.1[\"p1.1 first (ready)\"]");
    expect(out).toContain("p1.1 --> p1.2");
    expect(out).toContain("p1.1 --> p1.3");
    expect(out).toContain("p1.2 --> p1.4");
    expect(out).toContain("p1.3 --> p1.4");
    expect(out).toContain('p1.4["p1.4 join (todo)"]');
  });

  it("task_query leads shows the leads' open steps with their ball, and the tools cannot change them", async () => {
    const cfgDir = makeConfigDir();
    mkdirSync(join(cfgDir, "leads"));
    writeFileSync(join(cfgDir, "leads", "demo.toml"), 'name = "lead-demo"\nrepos = ["org/repo"]\nmodel = "faux/m"\n');
    const leadRoot = tmp();
    const lead = new Ledger(leadRoot, () => T0, { scope: "lead:demo" });
    lead.createPlan({ title: "p", steps: [{ title: "theirs", owner: "lead:demo", done_when: { type: "owner_confirms" } }] }, "lead:demo");
    const before = dirBytes(leadRoot);
    const sa = new Ledger(tmp(), () => T0, { peers: leadLedgers(cfgDir, "demo", { demo: leadRoot }) });
    const out = JSON.parse((await tools(sa, new FakeGh(), "superagent")("task_query", { view: "leads" })).content[0].text);
    expect(out).toMatchObject([{ lead: "lead:demo", open: [{ step: "p1.1", state: "ready", ball: "lead:demo" }] }]);
    await expect(tools(sa, new FakeGh(), "superagent")("task_update", { step: "p1.1", to: "dropped", reason: "x" })).rejects.toThrow("no such step"); // its own ledger has no such step
    expect(dirBytes(leadRoot)).toEqual(before);
  });
});

describe("migration of the phase-1 ledger", () => {
  // A phase-1 log: owner_of_step, detail, done_when only, waiting_on/until in state_changed, plan_approved, no schema event.
  const phase1 = [
    { seq: 1, time: "2026-01-01T00:00:00.000Z", actor: "superagent", type: "plan_created", plan: { id: "p1", title: "Old plan", thread: "$t", created: "2026-01-01T00:00:00.000Z" } },
    { seq: 2, time: "2026-01-01T00:00:00.000Z", actor: "superagent", type: "plan_approved", plan: "p1" },
    { seq: 3, time: "2026-01-01T00:00:01.000Z", actor: "superagent", type: "step_added", step: { id: "p1.1", plan: "p1", title: "A", detail: "see CI", after: [], done_when: { type: "pr_merged", repo: "org/repo", pr: 5 }, owner_of_step: "lead:demo" } },
    { seq: 4, time: "2026-01-01T00:00:02.000Z", actor: "superagent", type: "step_added", step: { id: "p1.2", plan: "p1", title: "B", detail: "", after: ["p1.1"], done_when: { type: "owner_confirms" }, owner_of_step: "superagent" } },
    { seq: 5, time: "2026-01-01T00:00:03.000Z", actor: "lead:demo", type: "state_changed", step: "p1.1", to: "active" },
    { seq: 6, time: "2026-01-01T00:00:04.000Z", actor: "lead:demo", type: "state_changed", step: "p1.1", to: "waiting", waiting_on: "review", until: "2026-12-01T00:00:00.000Z" },
    { seq: 7, time: "2026-01-01T00:00:05.000Z", actor: "lead:demo", type: "link_added", step: "p1.1", link: "https://example.org/pr/5" },
  ];
  const write = (events: unknown[]) => {
    const root = tmp();
    mkdirSync(join(root, "tasks"));
    writeFileSync(join(root, "tasks", "events.jsonl"), events.map((e) => JSON.stringify(e) + "\n").join(""));
    return root;
  };

  it("the same reader accepts the old events: owner_of_step becomes owner, detail becomes notes, waiting_on/until becomes waiting", () => {
    const l = new Ledger(write(phase1), () => T0);
    expect(l.step("p1.1")).toMatchObject({ owner: "lead:demo", notes: "see CI", state: "waiting", waiting: { on: "review", until: "2026-12-01T00:00:00.000Z" }, artifacts: [], links: ["https://example.org/pr/5"] });
    expect(l.step("p1.1")!.kind).toBeUndefined(); // a phase-1 step has no kind: it is checked by its done_when alone
    expect(l.step("p1.2")).toMatchObject({ owner: "superagent", state: "todo" });
    expect(l.derive(l.step("p1.1")!)).toMatchObject({ state: "waiting", ball: "review" });
    expect(l.derive(l.step("p1.2")!)).toMatchObject({ state: "todo", ball: "lead:demo" });
  });

  it("the old log is not rewritten: the first write appends one schema event after it, byte for byte", () => {
    const root = write(phase1);
    const file = join(root, "tasks", "events.jsonl");
    const old = readFileSync(file, "utf8");
    const l = new Ledger(root, () => T0);
    expect(readFileSync(file, "utf8")).toBe(old); // opening it changes nothing
    l.setState("p1.1", "needs_owner", { actor: "superagent", question: "which?" });
    const now = readFileSync(file, "utf8");
    expect(now.startsWith(old)).toBe(true);
    const added = now.slice(old.length).trim().split("\n").map((x) => JSON.parse(x));
    expect(added.map((e) => [e.seq, e.type])).toEqual([[8, "schema"], [9, "state_changed"]]);
    l.setState("p1.2", "dropped", { actor: "superagent", reason: "r" });
    expect(readFileSync(file, "utf8").split("\n").filter((x) => x.includes('"schema"'))).toHaveLength(1);
    expect(new Ledger(root, () => T0).step("p1.1")!.state).toBe("needs_owner"); // and the mixed log replays
  });

  it("a rollback is a truncation at the schema event: the log before it is a whole phase-1 log", () => {
    const root = write(phase1);
    const file = join(root, "tasks", "events.jsonl");
    const l = new Ledger(root, () => T0);
    l.setState("p1.1", "needs_owner", { actor: "superagent", question: "q" });
    l.addStep("p1", { title: "C", kind: "pr", done_when: { type: "pr_merged", repo: "org/repo" } }, "superagent");
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
    const at = lines.findIndex((x) => JSON.parse(x).type === "schema");
    expect(at).toBe(phase1.length);
    writeFileSync(file, lines.slice(0, at).join("\n") + "\n");
    const back = new Ledger(root, () => T0);
    expect(back.step("p1.1")!.state).toBe("waiting");
    expect(back.steps().map((s) => s.id)).toEqual(["p1.1", "p1.2"]);
    // phase-1 code reads the part before the marker with its own shapes: every event there is in the phase-1 form
    for (const x of lines.slice(0, at)) expect(JSON.parse(x).step?.kind).toBeUndefined();
  });

  it("a new log begins with its schema event, and kindless steps keep working beside steps of a kind", () => {
    const l = new Ledger(tmp(), () => T0);
    l.createPlan({ title: "x", steps: [{ title: "old style", done_when: { type: "owner_confirms" } }, { title: "new", kind: "pr", handle: { repo: "org/repo" } }] }, "superagent");
    expect(l.events()[0]).toMatchObject({ seq: 1, type: "schema", version: 2 });
    expect(l.steps().map((s) => s.kind)).toEqual([undefined, "pr"]);
  });
});

describe("upstream_request: a step in the upstream lead's own ledger, and a linked waiting step in the requester's", () => {
  it("the requester's tool sends a message the upstream program can read, and waits on its own step", async () => {
    const l = new Ledger(tmp(), () => T0, { scope: "lead:a" });
    const ctxMatrix = new FakeMatrix();
    const memory = new Memory(tmp());
    memory.init();
    const ctx = {
      cfg: loadConfig(makeConfigDir()), memory, ledger: l, matrix: ctxMatrix, threadLog: new ThreadLog(tmp()), clock: () => T0, runId: "r", thread: "$t", replyRoom: "!owner:x",
      actor: "lead:a", gh: new FakeGh(), reader: new FakeGh(), repos: ["org/repo"], upstream: ["org/up"], scratchDir: tmp(), subagents: { start: async () => "s" }, onOwnerReply: () => {},
    } as unknown as LeadContext;
    const out = JSON.parse((await buildLeadTools(ctx).find((t) => t.name === "upstream_request")!.execute("i", { repo: "org/up", to: "@up:x", title: "expose X", brief: "I need X", done_when: { type: "issue_closed", repo: "org/up", issue: 7 } }) as any).content[0].text);
    const body = ctxMatrix.sent[0].body;
    expect(body.split("\n")[0]).toBe("lead-input: upstream-request");
    expect(JSON.parse(body.split("\n")[1])).toMatchObject({ from: "lead:a", repo: "org/up", title: "expose X", step: out.my_waiting_step });
    expect(l.step(out.my_waiting_step)).toMatchObject({ state: "waiting", owner: "lead:a" });
  });
});

describe("done by the owner: the program writes it, from a message that is this step's", () => {
  const MIN = 60_000;
  const owners: Record<string, { thread?: string; time: string; body?: string }> = {
    $mine: { thread: "$t1", time: new Date(T0.getTime() + MIN).toISOString(), body: "yes, ship it" },
    $other: { thread: "$t9", time: new Date(T0.getTime() + MIN).toISOString(), body: "unrelated: lunch?" },
    $old: { thread: "$t1", time: new Date(T0.getTime() - MIN).toISOString(), body: "before the step existed" },
    $named: { thread: "$t9", time: new Date(T0.getTime() + MIN).toISOString(), body: "p1.1 is fine." },
    $prefix: { thread: "$t9", time: new Date(T0.getTime() + MIN).toISOString(), body: "p1.10 is fine." },
  };
  const mk = () => {
    const l = new Ledger(tmp(), () => T0, { scope: "lead:demo" });
    l.ownerEvents = (id) => id in owners;
    l.ownerEventLookup = (id) => owners[id];
    l.createPlan({ title: "x", thread: "$t1", steps: [{ title: "a", done_when: { type: "owner_confirms" } }, { title: "b", done_when: { type: "owner_confirms" } }] }, "lead:demo");
    return l;
  };

  it("a model that cites any owner message as evidence still cannot write done", async () => {
    const l = mk();
    expect(() => l.setState("p1.1", "done", { actor: "lead:demo", evidence: "$mine" })).toThrow("only the program writes done");
    await expect(tools(l)("task_update", { step: "p1.1", to: "done", evidence: "$mine" })).rejects.toThrow("only the program writes done");
    expect(l.step("p1.1")!.state).toBe("todo");
  });

  it("an owner message in the step's thread, newer than the step, confirms it; the done event is the program's", async () => {
    const l = mk();
    const out = (await tools(l)("owner_confirm", { step: "p1.1", event_id: "$mine" })).content[0].text;
    expect(out).toContain("p1.1 is done");
    expect(l.step("p1.1")!.state).toBe("done");
    expect(l.events().find((e: any) => e.to === "done")).toMatchObject({ actor: "program", evidence: "owner confirmed in $mine" });
  });

  it("an unrelated owner message does not: another thread, older than the step, not an owner's, or the wrong step id", async () => {
    const l = mk();
    const call = tools(l);
    await expect(call("owner_confirm", { step: "p1.1", event_id: "$other" })).rejects.toThrow("is not about p1.1");
    await expect(call("owner_confirm", { step: "p1.1", event_id: "$prefix" })).rejects.toThrow("is not about p1.1"); // p1.10 is not p1.1
    await expect(call("owner_confirm", { step: "p1.1", event_id: "$old" })).rejects.toThrow("older than p1.1");
    await expect(call("owner_confirm", { step: "p1.1", event_id: "$forged" })).rejects.toThrow("not a message of the owner");
    expect(l.step("p1.1")!.state).toBe("todo");
    expect(l.events().some((e: any) => e.to === "done")).toBe(false);
  });

  it("a message that names the step confirms it from another thread; one message confirms one step", async () => {
    const l = mk();
    const call = tools(l);
    await call("owner_confirm", { step: "p1.1", event_id: "$named" });
    expect(l.step("p1.1")!.state).toBe("done");
    await call("owner_confirm", { step: "p1.2", event_id: "$mine" });
    // $mine now spent on p1.2: a third step in the same thread could not use it again
    l.addStep("p1", { title: "c", done_when: { type: "owner_confirms" } }, "lead:demo");
    await expect(call("owner_confirm", { step: "p1.3", event_id: "$mine" })).rejects.toThrow("already confirmed p1.2");
  });

  it("a step the program can check is not confirmed by the owner", async () => {
    const l = mk();
    l.addStep("p1", prStep(), "lead:demo");
    await expect(tools(l)("owner_confirm", { step: "p1.3", event_id: "$mine" })).rejects.toThrow("the program checks that");
  });
});

describe("a migrated step is adopted: its kind is set once", () => {
  const phase1 = [
    { seq: 1, time: "2026-01-01T00:00:00.000Z", actor: "superagent", type: "plan_created", plan: { id: "p1", title: "Old plan", thread: "$t", created: "2026-01-01T00:00:00.000Z" } },
    { seq: 2, time: "2026-01-01T00:00:01.000Z", actor: "superagent", type: "step_added", step: { id: "p1.1", plan: "p1", title: "A", detail: "", after: [], done_when: { type: "pr_merged", repo: "org/repo", pr: 5 }, owner_of_step: "lead:demo" } },
  ];
  const open = () => {
    const root = tmp();
    mkdirSync(join(root, "tasks"));
    writeFileSync(join(root, "tasks", "events.jsonl"), phase1.map((e) => JSON.stringify(e) + "\n").join(""));
    return new Ledger(root, () => T0, { scope: "lead:demo" });
  };

  it("kind, then handle: the step is observed, derives review, and the ball is the reviewer's", async () => {
    const l = open();
    l.setState("p1.1", "active", { actor: "lead:demo" });
    expect(() => l.setHandle("p1.1", { repo: "org/repo", pr: 5 }, "lead:demo")).toThrow("has no kind");
    await tools(l)("task_update", { step: "p1.1", kind: "pr", handle: { repo: "org/repo", pr: 5 } });
    expect(l.step("p1.1")).toMatchObject({ kind: "pr", handle: { repo: "org/repo", pr: 5 } });
    const gh = new FakeGh();
    gh.prs.set(5, pr({ number: 5, checks: "pending" }));
    await observeSteps(l, world(gh), l.kinds, T0);
    expect(l.derive(l.step("p1.1")!)).toMatchObject({ state: "review", ball: "reviewer" });
    expect(new Ledger(l.eventsPath.replace(/tasks.events\.jsonl$/, ""), () => T0, { scope: "lead:demo" }).step("p1.1")!.kind).toBe("pr"); // it replays
  });

  it("a worker handle can be added too, so a migrated step is attended and ready_unattended stops", async () => {
    const l = open();
    l.setKind("p1.1", "pr", "lead:demo");
    l.setHandle("p1.1", { repo: "org/repo", pr: 5, worker: "w1" }, "lead:demo");
    const items = (await stall(l, world(), T0)).stalled.concat((await stall(l, world(), new Date(T0.getTime() + 30 * MIN_))).stalled);
    expect(items.map((i) => i.kind)).not.toContain("ready_unattended");
  });

  it("the kind is set once, must exist and must allow the step's completion", () => {
    const l = open();
    expect(() => l.setKind("p1.1", "nosuch", "lead:demo")).toThrow(/kind refused/);
    expect(() => l.setKind("p1.1", "gate", "lead:demo")).toThrow(/cannot be completed by pr_merged/);
    l.setKind("p1.1", "pr", "lead:demo");
    // a kind may be re-declared while no worker serves the step (#155); with a worker on it, the brief's kind stays
    l.setKind("p1.1", "job", "lead:demo");
    expect(l.step("p1.1")!.kind).toBe("job");
    l.setHandle("p1.1", { repo: "org/repo", pr: 5, worker: "w1" }, "lead:demo");
    expect(() => l.setKind("p1.1", "pr", "lead:demo")).toThrow(/a worker \(w1\) serves it/);
  });
});
const MIN_ = 60_000;

describe("a stored wait, park or question hides neither red CI, requested changes, nor a PR without CI", () => {
  const stalledKinds = async (l: Ledger, gh: FakeGh) => (await stall(l, world(gh))).stalled.map((s) => s.kind);
  const waiting = (extra: Partial<StepInput> = {}) => {
    const l = new Ledger(tmp(), () => T0, { scope: "lead:demo" });
    l.createPlan({ title: "x", steps: [prStep({ owner: "lead:demo", ...extra })] }, "lead:demo");
    l.setState("p1.1", "waiting", { actor: "lead:demo", waiting_on: "review", until: "2026-03-02T00:00:00Z" });
    return l;
  };

  it("waiting with until in the future is quiet even on red CI (#204); the wait is a contract", async () => {
    const l = waiting({ handle: { repo: "org/repo", pr: 1, worker: "w1" } });
    const gh = new FakeGh();
    gh.prs.set(1, pr({ checks: "failure" }));
    expect(await stalledKinds(l, gh)).toEqual([]);
    expect(l.derive(l.step("p1.1")!)).toMatchObject({ state: "review", ball: "worker:w1" });
    expect(l.step("p1.1")!.state).toBe("waiting"); // what is stored does not change
  });

  it("a step that waits is silent until its until; needs_owner with red CI is not", async () => {
    const l = waiting();
    const gh = new FakeGh();
    gh.prs.set(1, pr({ reviewDecision: "CHANGES_REQUESTED" }));
    l.setState("p1.1", "waiting", { actor: "lead:demo", waiting_on: "the owner", until: "2026-03-09T00:00:00Z" });
    // A wait is a contract too (#204): until `until` passes it reports nothing; after it, until_passed says the wait expired.
    expect(await stalledKinds(l, gh)).toEqual([]);
    expect(l.derive(l.step("p1.1")!)).toMatchObject({ state: "review", ball: "lead:demo" });
    const m = new Ledger(tmp(), () => T0, { scope: "lead:demo" });
    m.createPlan({ title: "x", steps: [prStep({ owner: "lead:demo" })] }, "lead:demo");
    m.setState("p1.1", "needs_owner", { actor: "lead:demo", question: "which?" });
    gh.prs.set(1, pr({ checks: "failure" }));
    // #244: the question here was recorded by the ledger directly (no send was attempted), so it is undelivered and
    // reported at once, next to the red CI.
    expect(await stalledKinds(m, gh)).toEqual(["ci_red", "owner_question"]);
    expect(m.derive(m.step("p1.1")!)).toMatchObject({ state: "needs_owner", ball: "owner", why: expect.stringContaining("CI red") });
  });

  it("a green PR leaves the wait alone", async () => {
    const l = waiting();
    const gh = new FakeGh();
    gh.prs.set(1, pr({ checks: "success" }));
    expect(await stalledKinds(l, gh)).toEqual([]);
    expect(l.derive(l.step("p1.1")!)).toMatchObject({ state: "waiting" });
  });

  it("approved with no CI is ready to merge (the lead holds the ball); pending CI keeps waiting for the check", () => {
    const l = new Ledger(tmp(), () => T0, { scope: "lead:demo" });
    l.createPlan({ title: "x", steps: [prStep({ owner: "lead:demo" })] }, "lead:demo");
    const seen = (checks: "none" | "pending") => { l.observed.set("p1.1", { at: "t", pr: { state: "open", draft: false, checks, reviewDecision: "APPROVED" } }); return l.derive(l.step("p1.1")!); };
    expect(seen("none")).toMatchObject({ state: "review", ball: "lead:demo", why: expect.stringContaining("no CI") });
    expect(seen("pending")).toMatchObject({ state: "review", ball: "reviewer" });
  });
});

describe("a dropped child does not block its umbrella for ever, and a parent must exist", () => {
  it("the umbrella goes to the owner once, naming the child; it is not asked again after it is resolved", async () => {
    const l = new Ledger(tmp(), () => T0, { scope: "lead:demo" });
    l.createPlan({ title: "rel", steps: [{ title: "umbrella", kind: "release", done_when: { type: "children_done" } }] }, "lead:demo");
    l.addStep("p1", { title: "c1", kind: "gate", handle: { script: "ok" }, parent: "p1.1", done_when: { type: "gate", script: "ok" } }, "lead:demo");
    l.setState("p1.2", "dropped", { actor: "lead:demo", reason: "not needed" });
    await settleSteps(l, world());
    expect(l.step("p1.1")).toMatchObject({ state: "needs_owner", question: expect.stringContaining("lead:demo:p1.2 was dropped (not needed)") });
    expect(l.events().find((e: any) => e.to === "needs_owner")).toMatchObject({ actor: "program" });
    l.setState("p1.1", "active", { actor: "lead:demo" }); // the owner answered
    await settleSteps(l, world());
    expect(l.step("p1.1")!.state).toBe("active"); // the same question is not asked again
  });

  it("a parent that does not exist is refused when a step is edited, added or planned", () => {
    const l = new Ledger(tmp(), () => T0, { scope: "lead:demo" });
    l.createPlan({ title: "x", steps: [{ title: "a", done_when: { type: "owner_confirms" } }, { title: "b", parent: "p1.1", done_when: { type: "owner_confirms" } }] }, "lead:demo");
    expect(() => l.setFields("p1.2", { parent: "p9.9" }, "lead:demo")).toThrow("no such step in this ledger");
    expect(() => l.setFields("p1.1", { parent: "p1.1" }, "lead:demo")).toThrow("its own parent");
    expect(() => l.addStep("p1", { title: "c", parent: "nope", done_when: { type: "owner_confirms" } }, "lead:demo")).toThrow("no such step");
    expect(() => l.setFields("p1.2", { parent: "sa:p1.1" }, "lead:demo")).not.toThrow(); // another ledger this one cannot read
    expect(() => l.setFields("p1.2", { parent: "p1.1" }, "lead:demo")).not.toThrow();
  });
});

describe("a step created after its condition happened (#34)", () => {
  it("settles instead of sitting in todo for ever", async () => {
    const gh = new FakeGh();
    gh.prs.set(7, { number: 7, state: "merged", repo: "org/repo" } as any);
    const l = new Ledger(tmp(), () => T0, { scope: "superagent" });
    const world = { gh, packages: { published: async () => false }, gate: async () => 0 } as any;
    l.createPlan({ title: "p", steps: [{ title: "the PR that already merged", done_when: { type: "pr_merged", repo: "org/repo", pr: 7 } }] }, "superagent");
    expect(l.step("p1.1")!.state).toBe("todo");
    await settleSteps(l, world);
    expect(l.step("p1.1")!.state).toBe("done"); // settled although it never started
    expect(l.step("p1.1")!.done_when).toMatchObject({ type: "pr_merged", pr: 7 });
  });
});

describe("a condition that names no PR (#46)", () => {
  it("settles from the handle's PR, and a wrong condition can be replaced while open", async () => {
    const gh = new FakeGh();
    gh.prs.set(130, { number: 130, state: "merged", repo: "org/repo" } as any);
    const l = new Ledger(tmp(), () => T0, { scope: "superagent" });
    const world = { gh, packages: { published: async () => false }, gate: async () => 0 } as any;
    l.createPlan({ title: "p", steps: [{ title: "the PR", kind: "job", done_when: { type: "pr_merged", repo: "org/repo", pr: 0 } }] }, "superagent");
    l.setHandle("p1.1", { pr: 130 } as any, "superagent");
    await settleSteps(l, world);
    expect(l.step("p1.1")!.state).toBe("done"); // the handle's PR was used
    // a condition that is simply wrong is repairable
    l.createPlan({ title: "q", steps: [{ title: "wrong", kind: "job", done_when: { type: "pr_merged", repo: "org/repo", pr: 999 } }] }, "superagent");
    const q = l.plans().find((p) => p.title === "q")!.id + ".1"; // a plan has its own id
    l.replaceCondition(q, { type: "pr_merged", repo: "org/repo", pr: 130 } as any, "superagent");
    await settleSteps(l, world);
    expect(l.step(q)!.state).toBe("done");
  });
});

describe("a published crate with no tag at its commit (#76)", () => {
  // `commit` is what the artifact says it was built from; `taggedAt` is the commit the repository's tag points at.
  const world = (o: { commit?: string; taggedAt?: string } = {}) => ({
    gh: { ...new FakeGh(), tagAt: async (_repo: string, sha: string) => (o.taggedAt && o.taggedAt === sha ? { tag: "v0.18.0" } : undefined) },
    packages: { published: async () => true, vcsCommit: async () => o.commit ?? "abc1234def" },
    gate: async () => 0,
  } as any);

  it("is not done, and is done once a tag points at the built commit", async () => {
    const l = new Ledger(tmp(), () => T0, { scope: "superagent" });
    l.createPlan({ title: "p", steps: [{ title: "publish", kind: "release", done_when: { type: "package_published", registry: "crates", name: "tcontract", version: "0.18.0", repo: "tensor4all/tcontract-rs" } }] }, "superagent");
    await settleSteps(l, world()); // registry says yes, no tag → not done
    expect(l.step("p1.1")!.state).not.toBe("done");
    l.replaceCondition("p1.1", { type: "package_published", registry: "crates", name: "tcontract", version: "0.18.0", repo: "tensor4all/tcontract-rs" } as any, "superagent");
    await settleSteps(l, world({ taggedAt: "abc1234def" })); // a tag at the built commit
    expect(l.step("p1.1")!.state).toBe("done");
  });

  it("is not done when the tag points at another commit", async () => {
    const l = new Ledger(tmp(), () => T0, { scope: "superagent" });
    l.createPlan({ title: "q", steps: [{ title: "publish", kind: "release", done_when: { type: "package_published", registry: "crates", name: "tlinalg", version: "0.14.0", repo: "tensor4all/tlinalg-rs" } }] }, "superagent");
    await settleSteps(l, world({ commit: "abc1234def", taggedAt: "ffeeee" })); // the tag exists, at a different commit
    const q = l.plans().find((p) => p.title === "q")!.id + ".1";
    expect(l.step(q)!.state).not.toBe("done");
  });
});

describe("a machine lease (#90)", () => {
  it("is open while the step is, and released by done, parked or dropped", () => {
    const l = new Ledger(tmp(), () => T0, { scope: "lead:demo" });
    l.createPlan({ title: "m", steps: [{ title: "measure", exclusive_machine: "evo2", done_when: { type: "tag_exists", repo: "org/repo", tag: "v1" } }] }, "lead:demo");
    expect(l.leases()).toMatchObject([{ machine: "evo2", step: "p1.1", title: "measure" }]);
    l.setState("p1.1", "waiting", { actor: "lead:demo", waiting_on: "the author", until: new Date(T0.getTime() + 86_400_000).toISOString() });
    expect(l.leases()).toEqual([]);
    // a bad machine name is refused at plan time
    expect(() => l.createPlan({ title: "n", steps: [{ title: "x", exclusive_machine: "two words", done_when: { type: "tag_exists", repo: "org/repo", tag: "v2" } }] }, "lead:demo")).toThrow(/exclusive_machine/);
  });
});

describe("a condition about a merged PR (#91)", () => {
  it("settles review_passed by the merge, and says the truth when it cannot", async () => {
    const l = new Ledger(tmp(), () => T0, { scope: "superagent" });
    l.createPlan({ title: "p", steps: [prStep({ handle: { repo: "org/repo", pr: 1 } as any, done_when: { type: "review_passed", repo: "org/repo", pr: 1 } })] }, "superagent");
    const gh = new FakeGh();
    gh.prs.set(1, pr({ state: "merged", mergedAt: "2026-12-10T05:24:52Z" }));
    const w = world(gh);
    // the step settles without a verdict in the ledger: the merge was the repository's gate
    await settleSteps(l, w);
    expect(l.step("p1.1")!.state).toBe("done");
    // the why text no longer promises a settle that cannot happen
    const m = new Ledger(tmp(), () => T0, { scope: "superagent" });
    m.createPlan({ title: "q", steps: [{ title: "y", kind: "pr", handle: { repo: "org/repo", pr: 3 }, done_when: { type: "review_passed", repo: "org/repo", pr: 3 } }] }, "superagent");
    m.setState(m.plans()[0].id + ".1", "active", { actor: "superagent" });
    const gh2 = new FakeGh();
    gh2.prs.set(3, pr({ state: "merged" }));
    await settleSteps(m, world(gh2));
    // it settled (done) because the merge carries the verdict: no stall cycle, no human
    expect(m.step(m.plans()[0].id + ".1")!.state).toBe("done");
  });
});

describe("a merge made outside pr_merge (#101)", () => {
  it("is reported, and a merge the program made is not", async () => {
    const l = new Ledger(tmp(), () => T0, { scope: "lead:demo" });
    // a step that stays open under a merged PR: its condition is CI, which no run answers here
    l.createPlan({ title: "m", steps: [prStep({ owner: "lead:demo", done_when: { type: "ci_green", repo: "org/repo", ref: "main", workflow: "ci" } })] }, "lead:demo");
    l.setState("p1.1", "active", { actor: "lead:demo" });
    const gh = new FakeGh();
    gh.prs.set(1, pr({ state: "merged" }));
    const first = await stall(l, world(gh));
    expect(first.stalled.some((s) => s.kind === "merged_outside")).toBe(true);
    // recorded: the same head merged by this ledger is its own merge, and nothing is reported
    const m = new Ledger(tmp(), () => T0, { scope: "lead:demo" });
    m.createPlan({ title: "m", steps: [prStep({ owner: "lead:demo", done_when: { type: "ci_green", repo: "org/repo", ref: "main", workflow: "ci" } })] }, "lead:demo");
    m.setState("p1.1", "active", { actor: "lead:demo" });
    m.recordMerge({ repo: "org/repo", pr: 1, head: "abcdef1" }, "lead:demo");
    const gh2 = new FakeGh();
    gh2.prs.set(1, pr({ state: "merged" }));
    const second = await stall(m, world(gh2));
    expect(second.stalled.some((s) => s.kind === "merged_outside")).toBe(false);
  });
});

describe("one owner message may settle every step it names (#118)", () => {
  it("confirms two named steps, and still spends a message that only sits in the thread", () => {
    const l = new Ledger(tmp(), () => T0, { scope: "lead:demo" });
    l.createPlan({ title: "p", thread: "$t", steps: [
      { title: "a", done_when: { type: "owner_confirms" } },
      { title: "b", done_when: { type: "owner_confirms" } },
    ] }, "lead:demo");
    const id = "$fpazNglBA_Uf6IzZ3uhVbama5u1V4hdH7_8iQw0WJvE";
    l.ownerEvents = () => true;
    l.ownerEventLookup = () => ({ thread: "$t", time: new Date(T0.getTime() + 1000).toISOString(), body: "p1.1 OK / p1.2 OK" });
    expect(l.confirmByOwner("p1.1", id).state).toBe("done");
    expect(l.confirmByOwner("p1.2", id).state).toBe("done");
    // a message that names no step in its body confirms one, then is spent
    const m = new Ledger(tmp(), () => T0, { scope: "lead:demo" });
    m.createPlan({ title: "p", thread: "$t", steps: [
      { title: "a", done_when: { type: "owner_confirms" } },
      { title: "b", done_when: { type: "owner_confirms" } },
    ] }, "lead:demo");
    m.ownerEvents = () => true;
    m.ownerEventLookup = () => ({ thread: "$t", time: new Date(T0.getTime() + 1000).toISOString(), body: "all good" });
    expect(m.confirmByOwner("p1.1", id).state).toBe("done");
    expect(() => m.confirmByOwner("p1.2", id)).toThrow(/one message confirms one step/);
  });
});

describe("one open step per artifact (#122)", () => {
  it("refuses a second step about the same repo#N, and allows one after the first is closed", () => {
    const l = new Ledger(tmp(), () => T0, { scope: "lead:demo" });
    l.createPlan({ title: "a", steps: [{ title: "fix org/repo#7", done_when: { type: "issue_closed", repo: "org/repo", issue: 7 } }] }, "lead:demo");
    expect(() => l.createPlan({ title: "b", steps: [{ title: "the same thing (org/repo#7)", done_when: { type: "owner_confirms" } }] }, "lead:demo"))
      .toThrow(/org\/repo#7 already has an open step, p1\.1/);
    l.setState("p1.1", "dropped", { actor: "lead:demo", reason: "moved to the new plan" });
    expect(l.createPlan({ title: "c", steps: [{ title: "again (org/repo#7)", done_when: { type: "owner_confirms" } }] }, "lead:demo").steps[0].id).toBe("p2.1");
  });
});

describe("parked steps are settled by the program (#124)", () => {
  it("closes the ones whose artifact is closed, and drops a legacy park that sat for a week", async () => {
    const l = new Ledger(tmp(), () => T0, { scope: "lead:demo" });
    l.createPlan({ title: "x", steps: [
      { key: "a", title: "watch org/repo#11", kind: "issue", done_when: { type: "issue_closed", repo: "org/repo", issue: 11 } },
      { key: "b", title: "watch org/repo#12", kind: "issue", done_when: { type: "issue_closed", repo: "org/repo", issue: 12 } },
    ] }, "lead:demo");
    // a legacy park (the state is no longer writable, but the ledgers hold 442 of them)
    (l as any).emit({ type: "state_changed", step: "p1.1", to: "parked", actor: "lead:demo", reason: "waiting", review_at: new Date(T0.getTime() + 3 * 86_400_000).toISOString() });
    (l as any).emit({ type: "state_changed", step: "p1.2", to: "parked", actor: "lead:demo", reason: "waiting", review_at: new Date(T0.getTime() + 3 * 86_400_000).toISOString() });
    const gh = new FakeGh();
    gh.issues.set(11, { number: 11, title: "eleven", body: "", state: "closed", completed: true, labels: [] } as any);
    gh.issues.set(12, { number: 12, title: "twelve", body: "", state: "open", completed: false, labels: [] } as any);
    // eight days later: #11 is settled in the world, #12 is still open and its park has sat
    const rep = await stall(l, world(gh), new Date(T0.getTime() + 8 * 86_400_000));
    expect(l.step("p1.1")!.state).toBe("done");
    expect(l.step("p1.2")!.state).toBe("dropped");
    expect(rep.finished.some((s) => s.id === "p1.1")).toBe(true);
  });
});

describe("a schedule's gate is not a completion condition (#146)", () => {
  it("is refused where the step is written, naming what to use instead", async () => {
    const schedules = { active: () => [{ gate: "script:kache-watch#abc123" }] };
    const { checkDoneWhenKind } = await import("../src/tools/index.js");
    await expect(checkDoneWhenKind({}, { type: "gate", script: "kache-watch" }, () => {}, schedules)).rejects.toThrow(/prints state/);
    // a gate that is not a schedule's is left alone
    await expect(checkDoneWhenKind({}, { type: "gate", script: "release-ok" }, () => {}, schedules)).resolves.toBeUndefined();
  });
});

describe("owner_confirm resolves the superagent's relay id to the owner's event (#163)", () => {
  it("accepts the relay event id and records the owner's own id as evidence", () => {
    const l = new Ledger(tmp(), () => T0, { scope: "lead:demo" });
    l.createPlan({ title: "p", thread: "$t", steps: [{ title: "publish", done_when: { type: "owner_confirms" } }] }, "lead:demo");
    const ownerId = "$ownerEvent1";
    l.ownerEvents = () => true;
    l.ownerEventLookup = () => ({ thread: "$t", time: new Date(T0.getTime() + 1000).toISOString(), body: "publish p1.1 yes" });
    l.resolveOwnerEvent = (id) => (id === "$relayEvent1" ? ownerId : undefined);
    const s = l.confirmByOwner("p1.1", "$relayEvent1");
    expect(s.state).toBe("done");
    expect(l.events().find((e: any) => e.to === "done")!.evidence).toBe(`owner confirmed in ${ownerId}`);
    // an id that is neither the owner's nor a relay's fails with the reason and where the owner has to post
    const m = new Ledger(tmp(), () => T0, { scope: "lead:demo" });
    m.createPlan({ title: "p", thread: "$t", steps: [{ title: "publish", done_when: { type: "owner_confirms" } }] }, "lead:demo");
    expect(() => m.confirmByOwner("p1.1", "$unknown")).toThrow(/must post in the room of this step's plan.*#sir.*only through that relay/s);
  });
});


describe("a newer owner message replaces a done step's confirmation (#202)", () => {
  it("replaces the recorded text when the newer message names the step; older or unnamed messages do not", () => {
    const l = new Ledger(tmp(), () => T0, { scope: "lead:demo" });
    l.createPlan({ title: "p", thread: "$t", steps: [{ title: "approve", done_when: { type: "owner_confirms" } }] }, "lead:demo");
    const ev: any = {
      "$old": { thread: "$t", time: new Date(T0.getTime() + 1000).toISOString(), body: "p1.1: approve the range cbrng〜tenferro-linalg" },
      "$new": { thread: "$other", time: new Date(T0.getTime() + 3000).toISOString(), body: "p1.1: approve the 16 crates by name" },
      "$older": { thread: "$t", time: new Date(T0.getTime() + 500).toISOString(), body: "p1.1: older" },
    };
    l.ownerEvents = (id: string) => id in ev;
    l.ownerEventLookup = (id: string) => ev[id];
    expect(l.confirmByOwner("p1.1", "$old").state).toBe("done");
    expect(l.doneEvidence("p1.1")).toContain("$old");
    // the newer message names the step and replaces the recorded confirmation; the step stays done
    expect(l.confirmByOwner("p1.1", "$new").state).toBe("done");
    expect(l.doneEvidence("p1.1")).toContain("$new");
    expect(l.doneEvidence("p1.1")).not.toContain("$old");
    // an older message does not replace it
    expect(() => l.confirmByOwner("p1.1", "$older")).toThrow(/is not newer than the confirmation recorded/);
    // the same message again is a no-op
    expect(l.confirmByOwner("p1.1", "$new").state).toBe("done");
    // a message that only sits in the plan's thread cannot replace a done step's confirmation
    const m = new Ledger(tmp(), () => T0, { scope: "lead:demo" });
    m.createPlan({ title: "p", thread: "$t", steps: [{ title: "approve", done_when: { type: "owner_confirms" } }] }, "lead:demo");
    m.ownerEvents = () => true;
    m.ownerEventLookup = () => ({ thread: "$t", time: new Date(T0.getTime() + 1000).toISOString(), body: "approve" });
    m.confirmByOwner("p1.1", "$old");
    m.ownerEventLookup = () => ({ thread: "$t", time: new Date(T0.getTime() + 2000).toISOString(), body: "approved, go on" });
    expect(() => m.confirmByOwner("p1.1", "$new")).toThrow(/only be replaced by an owner message that names the step/);
  });
});


describe("a step that cannot settle is not takeable (#203)", () => {
  it("owner_confirms is not ready/takeable; a pr_merged step with no PR is incomplete and reported instead", async () => {
    const l = new Ledger(tmp(), () => T0, { scope: "lead:demo" });
    l.createPlan({ title: "x", steps: [
      { title: "owner", done_when: { type: "owner_confirms" } },
      { title: "no pr", done_when: { type: "pr_merged", repo: "org/repo" } },
      { title: "with handle", kind: "pr", handle: { repo: "org/repo", pr: 9 }, done_when: { type: "pr_merged", repo: "org/repo" } },
    ] }, "lead:demo");
    expect(l.isStartable(l.step("p1.1")!)).toBe(false);
    expect(l.isStartable(l.step("p1.2")!)).toBe(false);
    expect(l.isStartable(l.step("p1.3")!)).toBe(true);
    expect(l.readySteps().map((s) => s.id)).toEqual(["p1.3"]);
    const r = await stall(l, world(new FakeGh()));
    expect(r.ready.map((s) => s.id)).toEqual(["p1.3"]);
    const incomplete = r.stalled.filter((s) => s.kind === "condition_incomplete");
    expect(incomplete.map((s) => s.id)).toEqual(["p1.2"]);
    expect(incomplete[0].detail).toMatch(/names no PR \(done_when\.pr and handle\.pr are both absent\)/);
    expect(r.stalled.some((s) => s.id === "p1.2" && s.kind === "ready_unattended")).toBe(false);
  });
});

describe("a wait is a contract until its until (#204)", () => {
  it("after until, the note is the expired wait (what it waited on), not the red-CI line", async () => {
    const l = new Ledger(tmp(), () => T0, { scope: "lead:demo" });
    l.createPlan({ title: "x", steps: [prStep({ owner: "lead:demo", handle: { repo: "org/repo", pr: 1, worker: "w1" } })] }, "lead:demo");
    l.setState("p1.1", "waiting", { actor: "lead:demo", waiting_on: "the author to push", until: "2026-03-02T00:00:00Z" });
    const gh = new FakeGh();
    gh.prs.set(1, pr({ checks: "failure" }));
    const r = await stall(l, world(gh), new Date("2026-03-02T00:05:00Z"));
    expect(r.stalled.map((s) => s.kind)).toEqual(["until_passed"]);
    expect(r.stalled[0].detail).toMatch(/waiting on the author to push, check time 2026-03-02T00:00:00Z has passed/);
    expect(r.stalled.some((s) => s.kind === "ci_red")).toBe(false);
  });
});


describe("declaring a PR step early is not a stall (#206)", () => {
  it("is quiet while waiting with a future until, and after until the note is the expired wait", async () => {
    const l = new Ledger(tmp(), () => T0, { scope: "lead:demo" });
    l.createPlan({ title: "chain", steps: [{ title: "later PR", kind: "pr", handle: { repo: "org/repo" }, done_when: { type: "pr_merged", repo: "org/repo" } }] }, "lead:demo");
    l.setState("p1.1", "waiting", { actor: "lead:demo", waiting_on: "the previous version", until: "2026-03-02T00:00:00Z" });
    const w = world(new FakeGh());
    const r = await stall(l, w);
    expect(r.stalled.some((s) => s.kind === "condition_incomplete")).toBe(false);
    const due = await stall(l, w, new Date("2026-03-02T00:05:00Z"));
    expect(due.stalled.map((s) => s.kind)).toEqual(["until_passed"]);
  });

  it("is quiet while its dependencies are open or a live worker attends it; reported when its turn comes unattended", async () => {
    const l = new Ledger(tmp(), () => T0, { scope: "lead:demo" });
    l.createPlan({ title: "chain", steps: [
      { title: "first", done_when: { type: "tag_exists", repo: "org/repo", tag: "v1" } },
      { title: "later PR", after: ["1"], kind: "pr", handle: { repo: "org/repo", worker: "w1" }, done_when: { type: "pr_merged", repo: "org/repo" } },
    ] }, "lead:demo");
    const w = world(new FakeGh());
    const early = await stall(l, w);
    expect(early.stalled.some((s) => s.kind === "condition_incomplete" && s.id === "p1.2")).toBe(false); // dependency p1.1 still open
    l.setState("p1.1", "done", { actor: "program", evidence: "tag v1" });
    l.setState("p1.2", "active", { actor: "lead:demo" });
    const attended = await stall(l, w);
    expect(attended.stalled.some((s) => s.kind === "condition_incomplete" && s.id === "p1.2")).toBe(false); // the worker opens the PR
    l.detachWorker("p1.2", "the worker ended", "lead:demo");
    const alone = await stall(l, w);
    expect(alone.stalled.some((s) => s.kind === "condition_incomplete" && s.id === "p1.2")).toBe(true);
  });
});


describe("owner_confirm binds by what the plan publishes (#207)", () => {
  const owner = (body: string, at = 1000) => ({ thread: "$other", time: new Date(T0.getTime() + at).toISOString(), body });

  it("confirms a step from a message naming the crate and version, and one naming the repository and version", () => {
    const l = new Ledger(tmp(), () => T0, { scope: "lead:demo" });
    l.createPlan({ title: "publish colmat", steps: [
      { title: "approve the publish", done_when: { type: "owner_confirms" } },
      { title: "colmat 0.37.0 is on crates.io", done_when: { type: "package_published", registry: "crates", name: "colmat", version: "0.37.0" } },
    ] }, "lead:demo");
    l.ownerEvents = () => true;
    l.ownerEventLookup = () => owner("colmat 0.37.0 を publish してよい");
    expect(l.confirmByOwner("p1.1", "$colmatYes").state).toBe("done");
    // the repository basename + version binds a workspace plan whose crates are named differently
    const w = new Ledger(tmp(), () => T0, { scope: "lead:demo" });
    w.createPlan({ title: "publish t4a-gemm", steps: [
      { title: "approve the publish", kind: "job", handle: { repo: "tensor4all/t4a-gemm" }, done_when: { type: "owner_confirms" } },
      { title: "t4a-gemm-common 0.22.0 is on crates.io", done_when: { type: "package_published", registry: "crates", name: "t4a-gemm-common", version: "0.22.0" } },
    ] }, "lead:demo");
    w.ownerEvents = () => true;
    w.ownerEventLookup = () => owner("t4a-gemm 0.22.0（7 crate）の publish を承認");
    expect(w.confirmByOwner("p1.1", "$t4aYes").state).toBe("done");
    // another release does not bind
    const m = new Ledger(tmp(), () => T0, { scope: "lead:demo" });
    m.createPlan({ title: "publish colmat", steps: [
      { title: "approve", done_when: { type: "owner_confirms" } },
      { title: "colmat", done_when: { type: "package_published", registry: "crates", name: "colmat", version: "0.37.0" } },
    ] }, "lead:demo");
    m.ownerEvents = () => true;
    m.ownerEventLookup = () => owner("threadteam 0.7.4 を publish してよい");
    expect(() => m.confirmByOwner("p1.1", "$no")).toThrow(/nor the crate@version the plan publishes/);
  });

  it("refuses a release that more than one open step is about, listing the ids", () => {
    const l = new Ledger(tmp(), () => T0, { scope: "lead:demo" });
    for (const n of ["a", "b"]) l.createPlan({ title: n, steps: [
      { title: "approve", done_when: { type: "owner_confirms" } },
      { title: "colmat", done_when: { type: "package_published", registry: "crates", name: "colmat", version: "0.37.0" } },
    ] }, "lead:demo");
    l.ownerEvents = () => true;
    l.ownerEventLookup = () => owner("colmat 0.37.0 を publish してよい");
    expect(() => l.confirmByOwner("p1.1", "$yes")).toThrow(/could confirm more than one open step \(p1\.1, p2\.1\)/);
  });

  it("lets one owner message confirm two steps it names", () => {
    const l = new Ledger(tmp(), () => T0, { scope: "lead:demo" });
    l.createPlan({ title: "publish", steps: [
      { title: "approve a", done_when: { type: "owner_confirms" } },
      { title: "approve b", done_when: { type: "owner_confirms" } },
    ] }, "lead:demo");
    l.ownerEvents = () => true;
    l.ownerEventLookup = () => owner("p1.1 と p1.2、publish してよい");
    expect(l.confirmByOwner("p1.1", "$both").state).toBe("done");
    expect(l.confirmByOwner("p1.2", "$both").state).toBe("done");
  });
});


describe("a release binds only the owner confirmation that gates its publish (#210)", () => {
  it("does not bind another owner decision in the plan, and a later approval of another release does not replace the done one", () => {
    const l = new Ledger(tmp(), () => T0, { scope: "lead:demo" });
    l.createPlan({ title: "publish colmat", steps: [
      { title: "approve the publish", done_when: { type: "owner_confirms" } },
      { title: "colmat 0.37.0 is on crates.io", after: ["1"], done_when: { type: "package_published", registry: "crates", name: "colmat", version: "0.37.0" } },
      { title: "a later owner decision", after: ["2"], kind: "job", handle: { repo: "tensor4all/colmat-rs" }, done_when: { type: "owner_confirms" } },
    ] }, "lead:demo");
    l.ownerEvents = () => true;
    l.ownerEventLookup = () => ({ thread: "$other", time: new Date(T0.getTime() + 1000).toISOString(), body: "colmat 0.37.0 を publish してよい" });
    expect(l.confirmByOwner("p1.1", "$yes").state).toBe("done");
    // the release does not bind p1.3 (another owner decision in the same plan): "not about p1.3", not an ambiguity
    expect(() => l.confirmByOwner("p1.3", "$yes")).toThrow(/is not about p1\.3/);
    // a newer message naming another release does not replace the recorded confirmation, even when it names the step
    l.ownerEventLookup = () => ({ thread: "$other", time: new Date(T0.getTime() + 2000).toISOString(), body: "p1.1: tenferro-rs 0.15.1 の 14 crate を publish してよい" });
    expect(() => l.confirmByOwner("p1.1", "$otherRelease")).toThrow(/is about another release/);
    expect(l.doneEvidence("p1.1")).toContain("$yes");
  });
});

describe("a dropped dependency releases its dependents (#266)", () => {
  it("to=active is accepted once the only dependency is dropped", () => {
    const l = new Ledger(tmp(), () => T0, { scope: "lead:demo" });
    l.createPlan({ title: "p", steps: [
      { key: "a", title: "A", done_when: { type: "tag_exists", repo: "o/r", tag: "v1" } },
      { key: "b", title: "B", after: ["a"], done_when: { type: "tag_exists", repo: "o/r", tag: "v2" } },
    ] }, "lead:demo");
    l.setState("p1.1", "dropped", { actor: "lead:demo", reason: "superseded" });
    expect(l.isStartable(l.step("p1.2")!)).toBe(true);
    expect(l.setState("p1.2", "active", { actor: "lead:demo" }).state).toBe("active");
  });
});

describe("owner_confirm narrows by the step's own release and the transitive gate (#318)", () => {
  const owner = (body: string) => ({ thread: "$other", time: new Date(T0.getTime() + 1000).toISOString(), body });

  it("a multi-crate approval confirms each step whose done_when names its crate@version", () => {
    const l = new Ledger(tmp(), () => T0, { scope: "lead:demo" });
    l.createPlan({ title: "release", steps: [
      { title: "approve threadteam 0.7.6", done_when: { type: "owner_confirms", name: "threadteam", version: "0.7.6" } },
      { title: "tag v0.7.6", after: ["1"], done_when: { type: "tag_exists", repo: "tensor4all/threadteam-rs", tag: "v0.7.6" } },
      { title: "publish threadteam", after: ["2"], done_when: { type: "package_published", registry: "crates", name: "threadteam", version: "0.7.6" } },
      { title: "approve strided 0.19.4", done_when: { type: "owner_confirms", name: "strided-kernel", version: "0.19.4" } },
      { title: "publish strided-kernel", after: ["4"], done_when: { type: "package_published", registry: "crates", name: "strided-kernel", version: "0.19.4" } },
      { title: "bench decision", done_when: { type: "owner_confirms" } },
    ] }, "lead:demo");
    l.ownerEvents = () => true;
    l.ownerEventLookup = () => owner("publish threadteam@0.7.6, strided-kernel@0.19.4 and strided-multilinear@0.1.1");
    // the four-open-step incident: each step with its own name@version binds without a step id and without ambiguity
    expect(l.confirmByOwner("p1.1", "$yes1").state).toBe("done");
    expect(l.confirmByOwner("p1.4", "$yes1").state).toBe("done");
    // an owner_confirms step that declares nothing and gates no publish is not bound by the release
    expect(() => l.confirmByOwner("p1.6", "$yes1")).toThrow(/is not about p1\.6|neither in the thread/);
  });

  it("the gate is transitive: approval -> tag_exists -> package_published binds the approval only", () => {
    const l = new Ledger(tmp(), () => T0, { scope: "lead:demo" });
    l.createPlan({ title: "release", steps: [
      { title: "approve threadteam 0.7.6", done_when: { type: "owner_confirms" } },
      { title: "tag v0.7.6", after: ["1"], done_when: { type: "tag_exists", repo: "tensor4all/threadteam-rs", tag: "v0.7.6" } },
      { title: "publish threadteam", after: ["2"], done_when: { type: "package_published", registry: "crates", name: "threadteam", version: "0.7.6" } },
      { title: "bench decision", done_when: { type: "owner_confirms" } },
    ] }, "lead:demo");
    l.ownerEvents = () => true;
    l.ownerEventLookup = () => owner("threadteam 0.7.6 を publish してよい");
    expect(l.confirmByOwner("p1.1", "$yes").state).toBe("done");
    expect(() => l.confirmByOwner("p1.4", "$yes2")).toThrow(/is not about p1\.4|neither in the thread/);
  });

  it("two open steps declaring the same crate@version are still ambiguous, and the refusal names the ids and done_when", () => {
    const l = new Ledger(tmp(), () => T0, { scope: "lead:demo" });
    l.createPlan({ title: "release", steps: [
      { title: "approve a", done_when: { type: "owner_confirms", name: "threadteam", version: "0.7.6" } },
      { title: "approve b", done_when: { type: "owner_confirms", name: "threadteam", version: "0.7.6" } },
    ] }, "lead:demo");
    l.ownerEvents = () => true;
    l.ownerEventLookup = () => owner("threadteam@0.7.6 を publish してよい");
    expect(() => l.confirmByOwner("p1.1", "$yes")).toThrow(/could confirm more than one open step \(p1\.1, p1\.2\), all naming threadteam@0\.7\.6/);
    // the plan-level refusal says what to do: name a step id, or set the step's done_when name/version
    const m = new Ledger(tmp(), () => T0, { scope: "lead:demo" });
    for (const n of ["a", "b"]) m.createPlan({ title: n, steps: [
      { title: "approve", done_when: { type: "owner_confirms" } },
      { title: "colmat", done_when: { type: "package_published", registry: "crates", name: "colmat", version: "0.37.0" } },
    ] }, "lead:demo");
    m.ownerEvents = () => true;
    m.ownerEventLookup = () => owner("colmat 0.37.0 を publish してよい");
    expect(() => m.confirmByOwner("p1.1", "$yes")).toThrow(/name the step you mean \(one of these ledger step ids\), or set the step's done_when/);
  });
});
