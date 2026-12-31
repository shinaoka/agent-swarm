import { describe, expect, it } from "vitest";
import { Job, JobRunRequest, Scheduler } from "../src/scheduler.js";
import { Memory } from "../src/memory.js";
import { JsonState, JobData } from "../src/state.js";
import { githubPatrol, isMember } from "../src/gates/patrol.js";
import { FakeGh, issue, pr, tmp } from "./helpers.js";
import { lineDiff } from "../src/util.js";

function setup(outputs: Array<{ code: number; out: string }>) {
  let now = new Date("2026-03-01T10:00:00Z");
  const memory = new Memory(tmp(), () => now);
  memory.init();
  const state = new JsonState<JobData>(tmp() + "/jobs.json", { jobs: {} });
  const started: JobRunRequest[] = [];
  let busy = false;
  const gateCalls: string[] = [];
  const s = new Scheduler({
    memory, state, clock: () => now,
    runGate: async (g) => { gateCalls.push(g); return outputs.shift()!; },
    busy: () => busy, start: (r) => started.push(r),
  });
  const job: Job = { id: "patrol", schedule: "*/10 * * * *", gate: "g", prompt: "Report.", report: "on-change" };
  s.setJobs([job]);
  return { s, memory, started, gateCalls, state, setBusy: (b: boolean) => (busy = b), at: (iso: string) => { now = new Date(iso); } };
}

describe("scheduler and gates", () => {
  it("first output starts a run; the same output later does not; a change starts one with the difference", async () => {
    const t = setup([{ code: 0, out: "a\nb\n" }, { code: 0, out: "a\nb\n" }, { code: 0, out: "a\nc\n" }]);
    t.at("2026-03-01T10:10:00Z"); await t.s.tick();
    expect(t.started).toHaveLength(1);
    expect(t.started[0].text).toBe("Report.\n\nFirst observation of this gate. Output:\na\nb\n");
    expect(t.memory.lastGateOutput("patrol")).toBe("a\nb\n");
    t.at("2026-03-01T10:20:00Z"); await t.s.tick();
    expect(t.started).toHaveLength(1); // unchanged: no model, no new file
    t.at("2026-03-01T10:30:00Z"); await t.s.tick();
    expect(t.started[1].text).toBe("Report.\n\nChanged since the last observation:\n- b\n+ c");
    expect(t.memory.lastGateOutput("patrol")).toBe("a\nc\n");
  });

  it("does not fire before its time", async () => {
    const t = setup([]);
    t.at("2026-03-01T10:09:59Z"); await t.s.tick();
    expect(t.gateCalls).toEqual([]);
  });

  it("a failing gate is not a change; the third failure in a row is reported", async () => {
    const t = setup([{ code: 0, out: "ok\n" }, { code: 1, out: "boom" }, { code: 1, out: "boom" }, { code: 1, out: "boom" }, { code: 0, out: "ok\n" }]);
    for (const m of ["10", "20", "30", "40"]) { t.at(`2026-03-01T10:${m}:00Z`); await t.s.tick(); }
    expect(t.started).toHaveLength(2); // first observation, then the report of three failures
    expect(t.started[1].text).toContain("failed 3 times in a row");
    expect(t.memory.lastGateOutput("patrol")).toBe("ok\n"); // failures never replace it
    t.at("2026-03-01T10:50:00Z"); await t.s.tick();
    expect(t.started).toHaveLength(2); // recovered with the same output: nothing to say
    expect(t.state.value.jobs.patrol.failures).toBe(0);
  });

  it("skips a fire while the job's last run is still going, without consuming the output", async () => {
    const t = setup([{ code: 0, out: "x\n" }]);
    t.setBusy(true);
    t.at("2026-03-01T10:10:00Z"); await t.s.tick();
    expect(t.gateCalls).toEqual([]);
    expect(t.started).toEqual([]);
  });

  it("jobs missed while down run once at start, flagged as catch-up", async () => {
    const t = setup([{ code: 0, out: "x\n" }]);
    t.at("2026-03-01T14:00:00Z"); // four hours of ten-minute slots missed
    expect(await t.s.catchUp()).toEqual(["patrol"]);
    expect(t.gateCalls).toHaveLength(1);
    expect(t.started[0].backfill).toBe(true);
    expect(t.started[0].text).toContain("catch-up run");
  });
});

describe("github-patrol", () => {
  it("reports closing links from the open list even when only the link changed", async () => {
    const gh = new FakeGh();
    gh.prs.set(10, pr({ number: 10, author: "reporter" }));
    gh.issues.set(9, issue({ number: 9, author: "reporter" }));
    const patrol = () => githubPatrol(["--repos", "org/repo"], gh);
    const before = await patrol();
    gh.prs.get(10)!.closes = ["org/repo#9"];
    const after = await patrol();
    expect(after).not.toBe(before);
    expect(after).toMatch(/PR org\/repo#10 .*closes=org\/repo#9/);
    // A new label or comment wakes the lead with just the changed issue line.
    gh.issues.get(9)!.comments++;
    const delta = lineDiff(after, await patrol());
    expect(delta).toMatch(/\+ ISSUE org\/repo#9 .*linked_prs=org\/repo#10/);
  });

  it("prints a stable, time-free list and marks outsiders", async () => {
    const gh = new FakeGh();
    gh.prs.set(5, pr({ number: 5, title: "Fix", author: "ext", labels: ["b", "a"], comments: 2 }));
    gh.prs.set(3, pr({ number: 3, draft: true, author: "m", checks: "pending" }));
    gh.issues.set(9, issue({ number: 9, title: "Bug" }));
    expect(await githubPatrol(["--repos", "org/repo"], gh, ["M", "b"])).toBe(
      [
        'PR org/repo#3 "T" by m (member) draft checks=pending review=none labels=- comments=0',
        'PR org/repo#5 "Fix" by ext (external) checks=success review=none labels=b,a comments=2',
        'ISSUE org/repo#9 "Bug" by b (member) labels=- comments=0',
      ].join("\n") + "\n",
    );
    expect(gh.ownerCalls).toBe(0); // a configured list needs no lookup
    await expect(githubPatrol([], gh)).rejects.toThrow("--repos");
  });

  it("without a configured list, the repository owner is the only member (looked up once per repository)", async () => {
    const gh = new FakeGh();
    gh.owner = "shinaoka";
    gh.prs.set(1, pr({ number: 1, author: "Shinaoka" }));
    gh.prs.set(2, pr({ number: 2, author: "someone" }));
    const out = await githubPatrol(["--repos", "shinaoka/x"], gh);
    expect(out).toContain("#1 \"T\" by Shinaoka (member)");
    expect(out).toContain("#2 \"T\" by someone (external)");
    expect(gh.ownerCalls).toBe(1);
  });

  it("isMember: the list wins over the owner; logins compare case-insensitively", () => {
    expect(isMember("Alice", ["alice"], "bob")).toBe(true);
    expect(isMember("bob", ["alice"], "bob")).toBe(false);
    expect(isMember("BOB", [], "bob")).toBe(true);
    expect(isMember("eve", [], "bob")).toBe(false);
  });
});
