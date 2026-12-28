import { it, expect, vi, onTestFinished } from "vitest";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LeadDaemon } from "../src/lead.js";
import { FakeGh, FakeMatrix, faux, makeConfigDir, pr, router, tmp } from "./helpers.js";

const start = Date.parse("2026-12-27T03:50:00Z");
const actor = "lead:demo",
  repo = "org/repo";
function setup(state: "active" | "waiting" | "needs_owner", capacity = false) {
  const f = faux();
  onTestFinished(() => f.reg.unregister());
  let minute = 0;
  const clock = () => new Date(start + minute * 60_000);
  const configDir = makeConfigDir({
    "leads/demo.toml": `name = "lead-demo"
repos = ["org/repo"]
upstream = []
model = "faux/m"
askers = ["@sir:x"]
target_workers = ${capacity ? 1 : 0}
`,
  });
  const gh = new FakeGh();
  gh.prs.set(
    1,
    pr({
      headSha: "a".repeat(40),
      checks: "pending",
      reviewDecision: "APPROVED",
      updatedAt: clock().toISOString(),
    }),
  );
  const d = new LeadDaemon({
    configDir,
    lead: "demo",
    memoryDir: tmp(),
    stateDir: tmp(),
    matrix: new FakeMatrix(),
    gh,
    clock,
    workers: capacity
      ? {
          leadWorkers: async () => "",
          capacity: async () => ({ capacity: { demo: 1 }, occupancy: { running: 0 } }),
        }
      : undefined,
    resolveModel: () => f.reg.getModel(),
    log: () => {},
  });
  const id = "p1.1";
  d.ledger.createPlan(
    {
      title: "Track PR",
      steps: [
        {
          title: "Merge it",
          kind: "pr",
          handle: { repo, pr: 1 },
          done_when: { type: "pr_merged", repo, pr: 1 },
        },
      ],
    },
    actor,
  );
  if (state === "active") d.ledger.setState(id, state, { actor });
  else if (state === "needs_owner") {
    d.ledger.setState(id, state, { actor, question: "Approve?" });
    d.ledger.recordQuestion(id, { event: "$asked", at: clock().toISOString() }, actor);
  } else
    d.ledger.setState(id, state, {
      actor,
      waiting_on: "CI",
      until: new Date(start + 86400000).toISOString(),
    });
  const calls: number[] = [];
  router(f, {
    parent: Array.from({ length: 40 }, () => () => {
      calls.push(minute);
      return f.say("ok");
    }),
  });
  async function tick(m: number) {
    minute = m;
    await d.stallTick();
    await d.lanes.idle();
  }
  return { d, gh, id, calls, tick, clock, now: () => minute };
}

it("shares PR reads within a tick and gets fresh data on the next tick", async () => {
  const { d, gh, id, calls, tick } = setup("waiting");
  let reads = 0;
  const read = gh.pr.bind(gh);
  gh.pr = async (r, n) => {
    reads++;
    return { ...(await read(r, n)) };
  };
  for (let m = 10; m <= 120; m += 10) await tick(m);
  expect(calls).toEqual([]);
  expect.soft(reads).toBe(12);
  gh.prs.get(1)!.state = "merged";
  await tick(130);
  expect(d.ledger.step(id)?.state).toBe("done");
  expect(calls).toEqual([130]);
});

// #312. Rounded completion times from the nine jobs on Koushi PR 2762 at 8f4caccb.
it.each([
  { scenario: "all pass", passAt: [15, 15, 18, 19, 20, 22, 25, 36, 47], failAt: Infinity, expected: [] },
  { scenario: "one fails", passAt: [Infinity], failAt: 30, expected: [30] },
])("only actionable CI transitions wake the lead ($scenario)", async ({ passAt, failAt, expected }) => {
  const { gh, tick, now, calls } = setup("needs_owner");
  const names = passAt.map((_, i) => "job-" + i);
  Object.assign(gh, {
    protection: async () => ({ requiredChecks: names }),
    prChecks: async () =>
      names.map((name, i) => ({
        name,
        bucket: now() >= failAt ? "fail" : now() >= passAt[i] ? "pass" : "pending",
      })),
  });
  for (let m = 10; m <= 60; m += 10) {
    gh.prs.get(1)!.checks = m >= failAt ? "failure" : passAt.every((t) => t <= m) ? "success" : "pending";
    await tick(m);
  }
  expect(calls).toEqual(expected);
});

it.each(["active", "waiting"] as const)("no fill work on an approved PR awaiting CI (%s)", async (state) => {
  const { d, tick, calls } = setup(state, true);
  const dispatch = vi.spyOn(d.lanes, "dispatch");
  for (let m = 10; m <= 120; m += 10) await tick(m);
  expect.soft(dispatch.mock.calls.filter(([lane]) => lane === "job:fill")).toHaveLength(0);
  expect(calls).toEqual([]);
});

it("still offers a genuinely unstarted implementation step", async () => {
  const { d, tick, calls } = setup("waiting", true);
  const dispatch = vi.spyOn(d.lanes, "dispatch");
  d.ledger.createPlan(
    {
      title: "New work",
      steps: [
        {
          title: "Implement",
          kind: "issue",
          handle: { repo, issue: 2 },
          done_when: { type: "issue_closed", repo, issue: 2 },
        },
      ],
    },
    actor,
  );
  await tick(10);
  expect(dispatch.mock.calls.some(([lane, item]) => lane === "job:fill" && item.text?.includes("Implement"))).toBe(true);
  expect(calls.length).toBeGreaterThan(0);
});

it("keeps explicit reminders when a caller renews the deadline", async () => {
  const { d, id, calls, tick, clock } = setup("waiting", true);
  const renew = () =>
    d.ledger.setState(id, "waiting", {
      actor,
      waiting_on: "CI",
      until: new Date(clock().getTime() + 20 * 60_000).toISOString(),
    });
  renew();
  for (let m = 10; m <= 120; m += 10) {
    await tick(m);
    if (m % 20 === 0) renew();
  }
  expect(calls).toEqual([20, 40, 60, 80, 100, 120]);
});

it.each([
  { minute: 120, gated: true },
  { minute: 180, gated: true },
  { minute: 180, gated: false },
])("drops obsolete reminders after confirmation at $minute (gate $gated)", async ({ minute, gated }) => {
  const f = faux();
  onTestFinished(() => f.reg.unregister());
  const configDir = makeConfigDir({
    "leads/demo.toml": `name = "lead-demo"
repos = ["org/repo"]
upstream = []
model = "faux/m"
askers = ["@sir:x"]
`,
  });
  const path = join(configDir, "project.toml");
  // Restore the default interval that makeConfigDir disables.
  if (gated) writeFileSync(path, readFileSync(path, "utf8").replace("min_interval_seconds = 0", ""));
  appendFileSync(path, '\n[session]\nenabled = ["lead:demo"]\n');
  const shared = tmp(),
    actor = "lead:demo",
    id = "p1.1";
  const at = (m: number) => new Date(Date.UTC(2026, 11, 27, 0, m));
  let m = 0;
  const d = new LeadDaemon({
    configDir,
    lead: "demo",
    memoryDir: tmp(),
    stateDir: tmp(),
    projectStateDir: shared,
    matrix: new FakeMatrix(),
    gh: new FakeGh(),
    clock: () => at(m),
    resolveModel: () => f.reg.getModel(),
    log: () => {},
  });
  d.ledger.createPlan(
    { title: "Decide", steps: [{ title: "Scope", kind: "decision", done_when: { type: "owner_confirms" } }] },
    actor,
  );
  d.ledger.setState(id, "needs_owner", { actor, question: "Allow?" });
  d.ledger.recordQuestion(id, { event: "$q", at: at(0).toISOString() }, actor);
  appendFileSync(
    join(shared, "owner-events.jsonl"),
    JSON.stringify({
      event_id: "$yes",
      time: at(minute - 1).toISOString(),
      thread: "$thread",
      room: "!sir:x",
      body: "lead-demo p1.1 yes",
    }) + "\n",
  );
  // Drive only the ten-minute timer. Leave faux provider timers alone.
  const real = globalThis.setTimeout,
    held: Array<() => void> = [];
  const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: any, ms: number, ...args: any[]) => {
    if (ms !== 600_000) return real(fn, ms, ...args);
    held.push(() => fn(...args));
    return { unref() {} };
  }) as any);
  onTestFinished(() => spy.mockRestore());
  const calls: number[] = [];
  router(f, {
    parent: Array.from({ length: 8 }, () => () => {
      calls.push(m);
      return calls.length === 1 ? f.call("owner_confirm", { step: id, event_id: "$yes" }) : f.say("ok");
    }),
  });
  m = minute;
  await d.stallTick();
  await d.lanes.idle();
  expect(d.ledger.step(id)?.state).toBe("done");
  m += 10;
  for (const run of held.splice(0)) run();
  await d.lanes.idle();
  // One tool call and the final answer, both in the confirmation run.
  expect(calls).toEqual([minute, minute]);
});
