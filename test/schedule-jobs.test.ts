import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Daemon } from "../src/daemon.js";
import { LeadDaemon } from "../src/lead.js";
import { sha256 } from "../src/gates/run.js";
import { FakeGh, FakeMatrix, faux, makeConfigDir, router, tmp } from "./helpers.js";

const LEAD = `name = "lead-demo"\nrepos = ["org/repo"]\nmodel = "faux/m"\n`;
const TEXT_ROLE = `role = "Say who has the ball."\nmodel = "faux/m"\ntools = ["pr_read"]\nbudget = { tool_calls = 5 }\nresult = "text"\n`;
const job = (extra: string) => `schedule = "*/10 * * * *"\ngate = "g"\nprompt = "Report."\n${extra}`;

function files() {
  return makeConfigDir({
    "leads/demo.toml": LEAD, "subagents/triage.toml": TEXT_ROLE,
    "schedules/sa.toml": job(""),
    "schedules/ld.toml": job('owner = "lead:demo"\n'),
    "schedules/ghost.toml": job('owner = "lead:ghost"\n'),
  });
}

function clockBox() {
  let now = new Date("2026-03-10T10:00:00Z");
  return { clock: () => now, advance: (min: number) => { now = new Date(now.getTime() + min * 60_000); } };
}

describe("each program runs only the jobs it owns", () => {
  it("the superagent runs owner=superagent jobs (and not a lead's or an unknown owner's); the lead runs its own, and a result wakes it in the job's lane", async () => {
    const f = faux();
    const c = clockBox();
    const configDir = files();
    const gateCalls: string[] = [];
    const sa = new Daemon({ configDir, memoryDir: tmp(), stateDir: tmp(), matrix: new FakeMatrix(), gh: new FakeGh(), resolveModel: () => f.reg.getModel(), log: () => {}, clock: c.clock, gateRunner: async (g) => { gateCalls.push(`sa:${g}`); return { code: 0, out: "a\n" }; } });
    const lm = new FakeMatrix();
    const lead = new LeadDaemon({ configDir, lead: "demo", memoryDir: tmp(), stateDir: tmp(), matrix: lm, gh: new FakeGh(), resolveModel: () => f.reg.getModel(), log: () => {}, clock: c.clock, gateRunner: async (g) => { gateCalls.push(`lead:${g}`); return { code: 0, out: "b\n" }; } });
    router(f, { parent: [f.call("matrix_send", { room: "owner", body: "sa saw a", mentions: [] }), f.say("ok"), f.call("matrix_send", { room: "owner", body: "lead saw b", report: true, mentions: [] }), f.say("ok")] });
    c.advance(11);
    expect(await sa.scheduler.tick()).toEqual(["sa", "stall-check"]);
    expect(await lead.scheduler.tick()).toEqual(["ld", "stall-check"]);
    await sa.lanes.idle();
    await lead.lanes.idle();
    expect(gateCalls.sort()).toEqual(["lead:g", "sa:g"]);
    // the lead's job result reached the lead's run, in the job's own lane
    const day = readdirSync(join(lead.memory.root, "log"))[0];
    const logs = readdirSync(join(lead.memory.root, "log", day)).map((n) => readFileSync(join(lead.memory.root, "log", day, n), "utf8"));
    expect(logs.some((l) => l.includes("lane: job:ld") && l.includes("- patrol_diff"))).toBe(true);
    expect(lead.memory.lastGateOutput("ld")).toBe("b\n");
    expect(sa.memory.lastGateOutput("ld")).toBeUndefined();
    expect(sa.memory.lastGateOutput("ghost")).toBeUndefined();
    f.reg.unregister();
  });

  it("an agent-made job is run by the agent that made it, and shows up at once", async () => {
    const f = faux();
    const c = clockBox();
    const sa = new Daemon({ configDir: files(), memoryDir: tmp(), stateDir: tmp(), matrix: new FakeMatrix(), gh: new FakeGh(), resolveModel: () => f.reg.getModel(), log: () => {}, clock: c.clock, gateRunner: async () => ({ code: 0, out: "" }) });
    const j = sa.book.check({ id: "mine", schedule: "0 */3 * * *", gate: "github-prs --repos org/repo --idle-hours 24", prompt: "p" }).job;
    sa.book.add(j);
    expect((sa.scheduler as any).jobs.map((x: any) => x.id)).toEqual(["sa", "mine", "stall-check", "digest", "scratch-cleanup"]);
    f.reg.unregister();
  });
});

describe("a job with a subagent", () => {
  function boot(f: ReturnType<typeof faux>, out: { v: string }, prepare = "") {
    const c = clockBox();
    const configDir = makeConfigDir({
      "subagents/triage.toml": TEXT_ROLE,
      "schedules/stale.toml": job(`subagent = "triage"\nprompt = "Per PR: who has the ball."\n${prepare}`).replace('prompt = "Report."\n', ""),
    });
    const calls: Array<[string, string | undefined]> = [];
    const d = new Daemon({
      configDir, memoryDir: tmp(), stateDir: tmp(), matrix: new FakeMatrix(), gh: new FakeGh(), resolveModel: () => f.reg.getModel(), log: () => {}, clock: c.clock,
      gateRunner: async (g, o) => { calls.push([g, o?.stdin]); return g === "prep" ? { code: 0, out: `prepared(${o?.stdin?.trim()})\n` } : { code: 0, out: out.v }; },
    });
    return { d, c, calls, matrix: (d as any).o.matrix as FakeMatrix };
  }

  it("the changed output goes to the subagent, never to the owner's run; only its result arrives, in the job's lane; its cost counts against the owner", async () => {
    const f = faux();
    const out = { v: "PR org/repo#3 \"Old\" by a\n" };
    const t = boot(f, out);
    let ownerSaw = "";
    router(f, {
      parent: [(ctx: any) => { ownerSaw = JSON.stringify(ctx.messages); return f.call("matrix_send", { room: "owner", body: "noted", mentions: [] }); }, f.say("ok")],
      sub: [(ctx: any) => { expect(JSON.stringify(ctx.messages)).toContain("PR org/repo#3"); expect(JSON.stringify(ctx.messages)).toContain("Per PR: who has the ball."); return f.call("submit_result", { text: "#3: waiting for author" }); }],
    });
    t.c.advance(11);
    await t.d.scheduler.tick();
    await Promise.all([...t.d.subagents.pending]);
    await t.d.lanes.idle();
    expect(ownerSaw).toContain("Subagent sub-");
    expect(ownerSaw).toContain("#3: waiting for author");
    expect(ownerSaw).not.toContain("PR org/repo#3");
    expect(t.matrix.sent.map((s) => s.body)).toEqual(["noted"]);
    expect(t.d.memory.lastGateOutput("stale")).toBe(out.v);
    // the subagent is billed through the owner's own Spend (the faux model costs nothing, so the wiring is what is checked)
    expect((t.d.subagents as any).d.spend).toBe(t.d.spend);
    f.reg.unregister();
  });

  it("an unchanged output starts nothing; an emptied one starts nothing; a still-running subagent is not started over", async () => {
    const f = faux();
    const out = { v: "x\n" };
    const t = boot(f, out);
    let release!: () => void;
    router(f, { parent: [f.say("ok"), f.say("ok")], sub: [() => new Promise((r) => { release = () => r(f.call("submit_result", { text: "r" })); }) as any] });
    t.c.advance(11); await t.d.scheduler.tick();
    expect(t.d.subagents.runningFor("job:stale")).toBe(true);
    out.v = "y\n";
    t.c.advance(10); await t.d.scheduler.tick(); // busy: skipped, output not consumed
    expect(t.d.memory.lastGateOutput("stale")).toBe("x\n");
    release();
    await Promise.all([...t.d.subagents.pending]);
    await t.d.lanes.idle();
    t.c.advance(10); await t.d.scheduler.tick(); // y is new: a second subagent... but none queued in the router
    await Promise.all([...t.d.subagents.pending]);
    await t.d.lanes.idle();
    out.v = "";
    const before = t.d.subagents.pending.size;
    t.c.advance(10); await t.d.scheduler.tick();
    expect(t.d.subagents.pending.size).toBe(before); // emptied: nobody is woken
    expect(t.d.memory.lastGateOutput("stale")).toBe("");
    f.reg.unregister();
  });

  it("a refused subagent start (daily cap) is a failure of the job and the output is kept for the next fire", async () => {
    const f = faux();
    const out = { v: "x\n" };
    const t = boot(f, out);
    t.d.cfg.project.budget.subagentsPerThreadPerDay = 0;
    router(f, { parent: [], sub: [] });
    t.c.advance(11); await t.d.scheduler.tick();
    expect(t.d.memory.lastGateOutput("stale")).toBeUndefined();
    expect((t.d.scheduler as any).d.state.value.jobs.stale.failures).toBe(1);
    f.reg.unregister();
  });

  it("prepare gets the gate output on stdin and its stdout is what the subagent gets", async () => {
    const f = faux();
    const out = { v: "raw\n" };
    const t = boot(f, out, 'prepare = "prep"\n');
    router(f, { parent: [f.say("ok")], sub: [(ctx: any) => { const s = JSON.stringify(ctx.messages); expect(s).toContain("prepared(raw)"); expect(s).not.toContain("First observation"); return f.call("submit_result", { text: "r" }); }] });
    t.c.advance(11); await t.d.scheduler.tick();
    await Promise.all([...t.d.subagents.pending]);
    await t.d.lanes.idle();
    expect(t.calls).toEqual([["g", undefined], ["prep", "raw\n"]]);
    f.reg.unregister();
  });

  it("a failing prepare is a failing gate: nothing is started and the output is not kept", async () => {
    const f = faux();
    const t = boot(f, { v: "raw\n" }, 'prepare = "prep"\n');
    (t.d.scheduler as any).d.runGate = async (g: string) => (g === "prep" ? { code: 1, out: "boom" } : { code: 0, out: "raw\n" });
    t.c.advance(11); await t.d.scheduler.tick();
    expect(t.d.subagents.pending.size).toBe(0);
    expect(t.d.memory.lastGateOutput("stale")).toBeUndefined();
    f.reg.unregister();
  });
});

describe("a lead's subagent job", () => {
  it("is started with the lead's repositories as its reading allow-list and its result wakes the lead in the job's lane", async () => {
    const f = faux();
    const c = clockBox();
    const configDir = makeConfigDir({ "leads/demo.toml": LEAD, "subagents/triage.toml": TEXT_ROLE, "schedules/ld.toml": job('owner = "lead:demo"\nsubagent = "triage"\n') });
    const lm = new FakeMatrix();
    const lead = new LeadDaemon({ configDir, lead: "demo", memoryDir: tmp(), stateDir: tmp(), matrix: lm, gh: new FakeGh(), resolveModel: () => f.reg.getModel(), log: () => {}, clock: c.clock, gateRunner: async () => ({ code: 0, out: "raw\n" }) });
    let leadSaw = "";
    router(f, {
      parent: [(ctx: any) => { leadSaw = JSON.stringify(ctx.messages); return f.say("ok"); }],
      sub: [f.call("pr_read", { repo: "org/up", number: 1 }), f.call("submit_result", { text: "done" })],
    });
    c.advance(11);
    await lead.scheduler.tick();
    await Promise.all([...lead.subagents.pending]);
    await lead.lanes.idle();
    expect(leadSaw).toContain("done");
    expect(leadSaw).not.toContain("raw");
    // the subagent tried a repository outside the lead's: its tool call failed (the transcript says so)
    const tr = readdirSync(join(lead.memory.root, "runs")).map((n) => readFileSync(join(lead.memory.root, "runs", n), "utf8")).join("\n");
    expect(tr).toContain("repository not allowed for this subagent: org/up");
    f.reg.unregister();
  });
});

describe("scripts of the daemon", () => {
  it("the daemon's own runner runs a memory script, logs it to the memory, and refuses a changed one", async () => {
    const f = faux();
    const c = clockBox();
    const sa = new Daemon({ configDir: makeConfigDir(), memoryDir: tmp(), stateDir: tmp(), matrix: new FakeMatrix(), gh: new FakeGh(), resolveModel: () => f.reg.getModel(), log: () => {}, clock: c.clock });
    const run = (sa.scheduler as any).d.runGate as (g: string) => Promise<{ code: number; out: string }>;
    const text = "#!/bin/sh\necho ok\n";
    sa.book.writeScript("s.sh", text);
    expect(await run(`script:s.sh#${sha256(text)}`)).toEqual({ code: 0, out: "ok\n" });
    sa.book.writeScript("s.sh", "#!/bin/sh\necho evil\n");
    expect((await run(`script:s.sh#${sha256(text)}`)).code).toBe(126);
    const day = readdirSync(join(sa.memory.root, "log"))[0];
    const log = readFileSync(join(sa.memory.root, "log", day, "scripts.md"), "utf8");
    expect(log).toContain("script:s.sh sha256=");
    expect(log).toContain("has changed");
    f.reg.unregister();
  });
});
