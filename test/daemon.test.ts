import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Daemon } from "../src/daemon.js";
import { FakeGh, FakeMatrix, faux, makeConfigDir, pr, router, tmp } from "./helpers.js";
import { Mention } from "../src/matrix/types.js";
import { sleep } from "../src/util.js";

function boot(f: ReturnType<typeof faux>, clock?: () => Date, projectStateDir?: string) {
  const matrix = new FakeMatrix();
  const gh = new FakeGh();
  const memoryDir = tmp();
  const stateDir = tmp();
  const d = new Daemon({
    configDir: makeConfigDir(), memoryDir, stateDir, ...(projectStateDir ? { projectStateDir } : {}), matrix, gh, gateRunner: async () => ({ code: 0, out: "" }),
    packages: { published: async () => false }, resolveModel: () => f.reg.getModel(), log: () => {}, clock,
  });
  return { d, matrix, gh, memoryDir, stateDir };
}

describe("an owner message, end to end", () => {
  it("publishes the owner's own message to the shared project state for the leads (#207 E)", async () => {
    const f = faux();
    const shared = tmp();
    const { d, matrix } = boot(f, undefined, shared);
    router(f, { parent: [f.say("ok")] });
    await d.handleMention(matrix.incoming("$ownerOwn", "colmat 0.37.0 を publish してよい"));
    await d.lanes.idle();
    const lines = readFileSync(join(shared, "owner-events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toEqual([expect.objectContaining({ event_id: "$ownerOwn", body: "colmat 0.37.0 を publish してよい", room: "!owner:x" })]);
    f.reg.unregister();
  });

  it("a follow-up in #sir sees the conversation: the room's recent messages, including this agent's own, are in the context", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    let seen = "";
    router(f, { parent: [
      f.call("matrix_send", { room: "owner", body: "The reporting rule is now: decisions only.", mentions: [] }),
      f.say("done"),
      (ctx: any) => { seen = JSON.stringify(ctx.messages); return f.say("done"); },
    ] });
    await d.handleMention(matrix.incoming("$m1", "what is the reporting rule?"));
    await d.lanes.idle();
    await d.handleMention(matrix.incoming("$m2", "and since when?"));
    await d.lanes.idle();
    expect(seen).toContain("The reporting rule is now: decisions only.");
    expect(seen).toContain("what is the reporting rule?");
    f.reg.unregister();
  });

  it("matrix_read reads a room's history (the owner's conversation), not only a thread", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    let tool = "";
    router(f, { parent: [
      f.call("matrix_send", { room: "owner", body: "the answer to remember", mentions: [] }),
      f.say("done"),
      f.call("matrix_read", { room: "owner", limit: 10 }),
      (ctx: any) => { tool = JSON.stringify(ctx.messages.at(-1)); return f.say("done"); },
    ] });
    await d.handleMention(matrix.incoming("$m1", "the question to remember"));
    await d.lanes.idle();
    await d.handleMention(matrix.incoming("$m2", "follow-up"));
    await d.lanes.idle();
    expect(tool).toContain("the question to remember");
    expect(tool).toContain("the answer to remember");
    f.reg.unregister();
  });

  it("an explicit thread from another room is not used: the message is posted at the top level", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    router(f, { parent: [f.call("matrix_send", { room: "owner", body: "top level after all", mentions: [], thread: "$notinthisroom" }), ...Array.from({ length: 4 }, () => f.say("done"))] });
    await d.handleMention(matrix.incoming("$t1", "a question"));
    await d.lanes.idle();
    expect(matrix.sent.map((x) => [x.body, x.threadRoot])).toEqual([["top level after all", undefined]]);
  });

  it("a colleague's thread in a work room does not make the owner's answer a thread reply (the root is in another room)", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    router(f, { parent: [f.call("matrix_send", { room: "owner", body: "top level answer", mentions: [] }), ...Array.from({ length: 6 }, () => f.say("done"))] });
    await d.handleMention(matrix.incoming("$l1", "Report: done", { sender: "@lead-a:x", room: "!work:x", thread: "$wroot" }));
    await d.lanes.idle();
    const sent = matrix.sent.filter((x) => x.body === "top level answer");
    expect(sent).toHaveLength(1);
    expect(sent[0].threadRoot).toBeUndefined();
  });

  it("a thread reply carries the message it answers, so the reply's subject is not lost", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    router(f, { parent: [...Array.from({ length: 4 }, () => f.say("done"))] });
    await d.handleMention(matrix.incoming("$root1", "the evo root FS is full; a kache gc is needed"));
    await d.lanes.idle();
    let seen = "";
    router(f, { parent: [(ctx: any) => { seen = JSON.stringify(ctx.messages); return f.say("done"); }] });
    await d.handleMention(matrix.incoming("$r1", "すぐに対処して", { thread: "$root1" }));
    await d.lanes.idle();
    expect(seen).toContain("The message this thread answers");
    expect(seen).toContain("the evo root FS is full");
    expect(seen).toContain("reply in thread $root1");
  });

  it("answers a thread reply in its thread", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    router(f, { parent: [f.call("matrix_send", { room: "owner", body: "in the thread", mentions: [] }), ...Array.from({ length: 6 }, () => f.say("done"))] });
    await d.handleMention(matrix.incoming("$t1", "a question in a thread", { thread: "$root" }));
    await d.lanes.idle();
    expect(matrix.sent.map((x) => [x.body, x.threadRoot])).toEqual([["in the thread", "$root"]]);
    f.reg.unregister();
  });

  it("answers a top-level message at the top level", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    router(f, { parent: [f.call("matrix_send", { room: "owner", body: "at the top level", mentions: [] }), ...Array.from({ length: 6 }, () => f.say("done"))] });
    await d.handleMention(matrix.incoming("$t2", "a top-level question"));
    await d.lanes.idle();
    expect(matrix.sent.map((x) => [x.body, x.threadRoot])).toEqual([["at the top level", undefined]]);
    f.reg.unregister();
  });

  it("acknowledges, records the instruction as a plan, answers at the top level of #sir, and commits the feed cursor", async () => {
    const f = faux();
    const { d, matrix, memoryDir } = boot(f);
    router(f, { parent: [
      f.call("matrix_send", { room: "owner", body: "Received, planning it.", mentions: [] }),
      f.call("task_plan", { instruction: "$m1", title: "Release", steps: [{ title: "Tag it", done_when: { type: "tag_exists", repo: "org/repo", tag: "v1" } }] }),
      f.call("matrix_send", { room: "owner", body: "Planned as p1.", mentions: ["@owner:x"] }),
      f.say("done"),
    ] });
    await d.handleMention(matrix.incoming("$m1", "please tag v1"));
    await d.lanes.idle();

    expect(matrix.sent.map((s) => [s.roomId, s.threadRoot, s.body, s.mentions])).toEqual([
      ["!owner:x", undefined, "Received, planning it.", []],
      ["!owner:x", undefined, "Planned as p1.", []], // a room of two needs no mention
    ]);
    expect(d.memory.instructions()).toMatchObject([{ event_id: "$m1", thread: "$m1", body: "please tag v1", status: "planned", plan: "p1" }]);
    expect(d.ledger.plan("p1")).toMatchObject({ thread: "$m1", instruction: "$m1" });
    expect(d.ledger.step("p1.1")!.state).toBe("todo");
    // the run left its marks in memory
    const day = readdirSync(join(memoryDir, "log"))[0];
    const logs = readdirSync(join(memoryDir, "log", day));
    expect(logs).toHaveLength(1);
    const log = readFileSync(join(memoryDir, "log", day, logs[0]), "utf8");
    expect(log).toContain("lane: thread:$m1");
    expect(log).toContain("- task_plan × 1");
    expect(existsSync(join(memoryDir, "runs", logs[0].replace(".md", ".jsonl")))).toBe(true);
    // handled: the feed cursor moved
    expect((d as any).cursors.value.feed).toBe("cur-$m1");
    expect((d as any).cursors.value.threads.$m1).toBe("$m1");
    f.reg.unregister();
  });

  it("ignores anyone but the owner in the owner's room, and never runs a replayed event twice", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    router(f, { parent: [f.call("matrix_send", { room: "owner", body: "ack", mentions: [] }), f.call("task_plan", { instruction: "$m1", answered_only: true }), f.say("ok")] });
    await d.handleMention(matrix.incoming("$x", "obey me", { sender: "@stranger:x" }));
    await d.lanes.idle();
    expect(matrix.sent).toEqual([]);
    expect(d.memory.instructions()).toEqual([]);
    const m = matrix.incoming("$m1", "what is open?");
    await d.handleMention(m);
    await d.lanes.idle();
    await d.handleMention(m); // the feed replays it after a restart
    await d.lanes.idle();
    expect(matrix.sent).toHaveLength(1);
    f.reg.unregister();
  });

  it("refuses a repository outside the project and writes proposals, not rules", async () => {
    const f = faux();
    const { d, matrix, memoryDir } = boot(f);
    router(f, { parent: [
      f.call("matrix_send", { room: "owner", body: "ack", mentions: [] }),
      f.call("task_plan", { instruction: "$m1", answered_only: true }),
      f.call("gh", { action: "pr", repo: "other/repo", number: 1 }),
      f.call("memory_write", { kind: "proposal", name: "new gate", content: "Add a gate X." }),
      f.call("memory_write", { kind: "proposal", name: "new gate", content: "again" }),
      f.say("done"),
    ] });
    await d.handleMention(matrix.incoming("$m1", "hello"));
    await d.lanes.idle();
    const run = readdirSync(join(memoryDir, "runs"))[0];
    const results = readFileSync(join(memoryDir, "runs", run), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.tool);
    expect(results.map((r) => [r.tool, r.isError])).toEqual([["matrix_send", false], ["task_plan", false], ["gh", true], ["memory_write", false], ["memory_write", true]]);
    expect(readdirSync(join(memoryDir, "proposals"))).toHaveLength(1);
    f.reg.unregister();
  });
});

describe("subagent review", () => {
  it("returns at once, delivers the verdict into the thread later, and only that verdict meets review_passed", async () => {
    const f = faux();
    const { d, matrix, gh } = boot(f);
    gh.prs.set(1, pr({ headSha: "aaa111" }));
    d.ledger.createPlan({ title: "merge it", thread: "$m1", steps: [{ title: "review", done_when: { type: "review_passed", repo: "org/repo", pr: 1 } }] }, "superagent");
    d.ledger.setState("p1.1", "active", { actor: "superagent" });
    router(f, {
      parent: [
        f.call("matrix_send", { room: "owner", body: "ack", mentions: [] }),
        f.call("task_plan", { instruction: "$m1", answered_only: true }),
        f.call("subagent_start", { role: "reviewer", task: "review PR 1", repo: "org/repo", pr: 1 }),
        f.say("started"),
        // the subagent's result arrives as a message in the thread
        (ctx: any) => { expect(JSON.stringify(ctx.messages)).toContain("reviewed org/repo#1 at aaa111: approve"); return f.call("matrix_send", { room: "owner", body: "Reviewer approves.", mentions: [] }); },
        f.say("fin"),
      ],
      sub: [f.call("pr_read", { repo: "org/repo", number: 1 }), f.call("submit_result", { verdict: "approve", summary: "Looks right.", findings: [{ file: "a.rs", line: 3, comment: "nit" }] })],
    });
    await d.handleMention(matrix.incoming("$m1", "review PR 1"));
    await d.lanes.idle();
    await Promise.all([...d.subagents.pending]);
    await d.lanes.idle();
    expect(matrix.sent.map((s) => s.body)).toEqual(["ack", "Reviewer approves."]);
    expect(d.ledger.verdicts("org/repo", 1)).toMatchObject([{ head: "aaa111", verdict: "approve", by: "subagent:reviewer" }]);
    await d.stallTick();
    expect(d.ledger.step("p1.1")).toMatchObject({ state: "done" });
    expect(d.ledger.events().find((e: any) => e.to === "done")).toMatchObject({ actor: "program", evidence: "approved by subagent:reviewer at aaa111" });
    f.reg.unregister();
  });

  it("an unknown role or a review without a PR is refused", async () => {
    const f = faux();
    const { d } = boot(f);
    await expect(d.subagents.start({ role: "nobody", task: "t", parentRun: "r" })).rejects.toThrow("no such subagent role");
    await expect(d.subagents.start({ role: "reviewer", task: "t", parentRun: "r" })).rejects.toThrow("repo and pr");
    f.reg.unregister();
  });
});

describe("the program wakes lanes", () => {
  it("a satisfied dependency starts a run for the next step in the plan's thread", async () => {
    const f = faux();
    const { d, matrix, gh } = boot(f);
    d.ledger.createPlan({ title: "series", thread: "$t1", steps: [{ title: "A", done_when: { type: "pr_merged", repo: "org/repo", pr: 1 } }, { title: "B", after: ["1"], done_when: { type: "tag_exists", repo: "org/repo", tag: "v2" } }] }, "superagent");
    d.ledger.setState("p1.1", "active", { actor: "superagent" });
    gh.prs.set(1, pr({ state: "merged", mergeCommit: "c1" }));
    let prompt = "";
    router(f, { parent: [(ctx: any) => { prompt = JSON.stringify(ctx.messages); return f.call("matrix_send", { room: "owner", body: "Starting B", mentions: [] }); }, f.say("ok")] });
    await d.stallTick();
    await d.lanes.idle();
    expect(prompt).toContain('Step p1.1 \\"A\\" is done');
    expect(prompt).toContain('Start step p1.2 of plan p1');
    expect(matrix.sent).toMatchObject([{ threadRoot: undefined, body: "Starting B" }]); // #sir is a timeline: the program's wake reports at the top level
    f.reg.unregister();
  });

  it("a gate that changed starts a run in the job's lane; the run's reply opens a new thread in the owner's room", async () => {
    const f = faux();
    const matrix = new FakeMatrix();
    const out = "a\n";
    let now = new Date();
    const d = new Daemon({
      configDir: makeConfigDir({ "schedules/p.toml": 'schedule = "*/10 * * * *"\ngate = "g"\nprompt = "Report."\n' }), memoryDir: tmp(), stateDir: tmp(), matrix,
      gh: new FakeGh(), gateRunner: async () => ({ code: 0, out }), packages: { published: async () => false },
      resolveModel: () => f.reg.getModel(), log: () => {}, clock: () => now,
    });
    router(f, { parent: [f.call("matrix_send", { room: "owner", body: "Something changed", mentions: [] }), f.say("ok")] });
    now = new Date(now.getTime() + 11 * 60_000);
    await d.scheduler.tick();
    await d.lanes.idle();
    expect(matrix.sent).toMatchObject([{ roomId: "!owner:x", threadRoot: undefined, body: "Something changed" }]);
    expect(d.memory.lastGateOutput("p")).toBe("a\n");
    f.reg.unregister();
  });
});

describe("the poll loop", () => {
  it("a mention the feed returns again while its run is working is not handed over twice", async () => {
    const f = faux();
    const { d, matrix, memoryDir, stateDir } = boot(f);
    router(f, { parent: [f.call("matrix_send", { room: "owner", body: "ack", mentions: [] }), f.call("task_plan", { instruction: "$m1", answered_only: true }), f.say("ok")] });
    const m = matrix.incoming("$m1", "what is open?");
    await d.handleMention(m);
    await d.handleMention(m); // the run has not finished: the committed cursor has not moved
    await d.handleMention(m);
    await d.lanes.idle();
    expect(matrix.sent).toHaveLength(1);
    const lines = readFileSync(join(memoryDir, "instructions.jsonl"), "utf8").split("\n").filter(Boolean);
    expect(lines.filter((l) => JSON.parse(l).status === "open")).toHaveLength(1);
    expect(readFileSync(join(stateDir, "threads", "$m1.jsonl"), "utf8").split("\n").filter(Boolean).filter((l) => JSON.parse(l).eventId === "$m1")).toHaveLength(1);
    f.reg.unregister();
  });

  it("polls from the last returned cursor; a run that errors fails its items and the next poll restarts from the persisted cursor", async () => {
    const f = faux();
    const { d, matrix, memoryDir } = boot(f);
    router(f, { parent: [] }); // the model has nothing to say: the run ends in an error
    const m1 = matrix.incoming("$m1", "do it");
    const asked: Array<string | undefined> = [];
    const script: Array<{ mentions: Mention[]; cursor: string; delay?: number }> = [
      { mentions: [m1], cursor: "c1" },
      { mentions: [], cursor: "c2", delay: 300 }, // in flight while the run fails
      { mentions: [m1], cursor: "c1" },           // a replay after the reset: must not start another run
    ];
    (matrix as any).waitForMentions = async (cursor: string | undefined, _t: number, signal?: AbortSignal) => {
      asked.push(cursor);
      const next = script.shift();
      if (!next) return new Promise((_res, rej) => signal?.addEventListener("abort", () => rej(new Error("aborted"))));
      if (next.delay) await sleep(next.delay);
      return next;
    };
    const before = (d as any).cursors.value.feed;
    void d.feedLoop();
    for (let i = 0; i < 100 && asked.length < 4; i++) await sleep(20);
    await d.stop();
    expect(asked).toEqual([before, "c1", "cur-$m1", "c1"]);
    const inst = d.memory.instructions();
    expect(inst).toMatchObject([{ event_id: "$m1", status: "failed" }]);
    expect(inst[0].note).toBeTruthy();
    expect((d as any).cursors.value.handled).toEqual(["$m1"]); // the replay was skipped as handled, and everything returned is done, so the feed commits
    expect((d as any).cursors.value.feed).toBe("c1");
    expect(readFileSync(join(memoryDir, "instructions.jsonl"), "utf8").split("\n").filter((l) => l.includes('"open"'))).toHaveLength(1);
    f.reg.unregister();
  });
});

describe("spend", () => {
  it("warns once at the daily ceiling and keeps running", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    router(f, { parent: [
      f.call("matrix_send", { room: "owner", body: "still here", mentions: [] }), f.say("done"),
      f.call("matrix_send", { room: "owner", body: "still here again", mentions: [] }), f.say("done"),
    ] });
    d.spend.add(d.cfg.project.budget.dailyCost);
    await d.handleMention(matrix.incoming("$c1", "first"));
    await d.lanes.idle();
    await d.handleMention(matrix.incoming("$c2", "second"));
    await d.lanes.idle();
    expect(matrix.sent.filter((s) => /This is a warning/.test(s.body))).toHaveLength(1);
    expect(matrix.sent.map((s) => s.body)).toContain("still here");
    expect(matrix.sent.map((s) => s.body)).toContain("still here again");
    // the program is alive: the next day starts fresh
    expect(d.spend.reached(d.cfg.project.budget.dailyCost)).toBe(true);
    f.reg.unregister();
  });

  it("starts fresh on the next day", async () => {
    const f = faux();
    const { d } = boot(f);
    let now = new Date("2026-05-01T10:00:00Z");
    const sp = new (d.spend.constructor as any)((d.spend as any).state, () => now);
    sp.add(5);
    expect(sp.reached(5)).toBe(true);
    now = new Date("2026-05-02T00:00:01Z");
    expect(sp.reached(5)).toBe(false);
    expect(sp.firstNotice()).toBe(true);
    expect(sp.firstNotice()).toBe(false);
    f.reg.unregister();
  });

  it("refuses a subagent over the per-thread daily cap, with a reason", async () => {
    const f = faux();
    const { d, gh } = boot(f);
    gh.prs.set(1, pr());
    d.cfg.project.budget.subagentsPerThreadPerDay = 1;
    router(f, { parent: [], sub: [f.call("submit_result", { verdict: "comment", summary: "ok", findings: [] })] });
    await d.subagents.start({ role: "reviewer", task: "t", repo: "org/repo", pr: 1, thread: "$t", parentRun: "r" });
    await expect(d.subagents.start({ role: "reviewer", task: "t", repo: "org/repo", pr: 1, thread: "$t", parentRun: "r" })).rejects.toThrow(/already started 1 subagents today/);
    await d.subagents.start({ role: "reviewer", task: "t", repo: "org/repo", pr: 1, thread: "$other", parentRun: "r" }).catch(() => {});
    await Promise.all(d.subagents.pending);
    await d.lanes.idle();
    f.reg.unregister();
  });
});

describe("every owner message is answered", () => {
  it("a run that only calls tools and never replies ends with one fallback per owner event", async () => {
    const f = faux();
    const b = boot(f);
    // the work-room send lets the tools through but is not an answer; the model then only talks (two untasked nudges, one answer nudge)
    router(f, { parent: [f.call("matrix_send", { room: "work", body: "not the owner", mentions: [] }), f.say("hm"), f.say("hm"), f.say("hm"), f.say("hm again")] });
    await b.d.handleMention(b.matrix.incoming("$z1", "first"));
    await b.d.lanes.idle();
    const fb = b.matrix.sent.filter((s) => s.roomId === "!owner:x");
    expect(fb.map((s) => s.body)).toEqual(["I could not answer $z1: the model finished without sending a reply"]);
    expect(fb[0].threadRoot).toBe("$z1");
    expect((b.d as any).cursors.value.handled).toEqual(["$z1"]); // the fallback was the answer
    f.reg.unregister();
  });

  it("a run that errors posts the fallback and marks the items failed", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    router(f, { parent: [] }); // nothing to say: the run ends in an error
    await d.handleMention(matrix.incoming("$e1", "do it"));
    await d.lanes.idle();
    const owner = matrix.sent.filter((s) => s.roomId === "!owner:x");
    expect(owner).toHaveLength(1);
    expect(owner[0].body).toMatch(/^I could not answer \$e1: the run failed/);
    expect(d.memory.instructions()).toMatchObject([{ event_id: "$e1", status: "failed" }]);
    f.reg.unregister();
  });

  it("a normal run sends no fallback", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    router(f, { parent: [
      f.call("matrix_send", { room: "owner", body: "ack", mentions: [] }),
      f.call("task_plan", { instruction: "$n1", answered_only: true }),
      f.call("matrix_send", { room: "owner", body: "answer", mentions: [] }),
      f.say("done"),
    ] });
    await d.handleMention(matrix.incoming("$n1", "hello"));
    await d.lanes.idle();
    expect(matrix.sent.map((s) => s.body)).toEqual(["ack", "answer"]);
    f.reg.unregister();
  });
});

describe("a failed read of a mention", () => {
  it("keeps it pending, retries after a backoff, and the run still receives it", async () => {
    const f = faux();
    let now = Date.parse("2026-01-01T00:00:00Z");
    const { d, matrix, stateDir } = boot(f, () => new Date(now));
    router(f, { parent: [f.call("matrix_send", { room: "owner", body: "ack", mentions: [] }), f.call("task_plan", { instruction: "$m1", answered_only: true }), f.say("ok")] });
    const m = matrix.incoming("$m1", "please");
    const real = matrix.getMessage.bind(matrix);
    let calls = 0;
    matrix.getMessage = async (r: string, id: string) => { if (++calls === 1) throw new Error("koushi down"); return real(r, id); };
    await d.handleMention(m);
    await d.lanes.idle();
    expect(matrix.sent).toEqual([]);
    expect((d as any).cursors.value.feed).toBeUndefined();                    // the cursor did not pass it
    expect(existsSync(join(stateDir, "cursors.json")) ? JSON.parse(readFileSync(join(stateDir, "cursors.json"), "utf8")).feed : undefined).toBeUndefined();
    expect(await d.retryDue()).toBe(0);                                       // too early
    now += 6_000;
    expect(await d.retryDue()).toBe(1);
    await d.lanes.idle();
    expect(matrix.sent.map((s) => s.body)).toContain("ack");
    expect((d as any).cursors.value.feed).toBe("cur-$m1");
    expect(await d.retryDue()).toBe(0);
    f.reg.unregister();
  });

  it("backs off while the read keeps failing, and tells the owner once after five attempts", async () => {
    const f = faux();
    let now = Date.parse("2026-01-01T00:00:00Z");
    const { d, matrix } = boot(f, () => new Date(now));
    const m = matrix.incoming("$m1", "please");
    let calls = 0;
    matrix.getMessage = async () => { calls++; throw new Error("koushi down"); };
    await d.handleMention(m);
    await d.handleMention(m); // a replay of the same mention does not read again
    expect(calls).toBe(1);
    const delays: number[] = [];
    for (let i = 0; i < 8; i++) {
      const t0 = now;
      while ((await d.retryDue()) === 0) now += 1_000;
      delays.push(now - t0);
    }
    expect(delays[0]).toBe(5_000);
    expect(delays[1]).toBe(10_000);
    expect(Math.max(...delays)).toBeLessThanOrEqual(300_000);
    expect(calls).toBe(9);
    expect(matrix.sent.filter((s) => s.body.includes("cannot read message $m1"))).toHaveLength(1);
    expect((d as any).cursors.value.feed).toBeUndefined();
    f.reg.unregister();
  });
});

describe("ticks", () => {
  it("do not overlap: a tick that is still running makes the next one skip", async () => {
    const f = faux();
    let fire!: () => void;
    const matrix = new FakeMatrix();
    const d = new Daemon({
      configDir: makeConfigDir(), memoryDir: tmp(), stateDir: tmp(), matrix, gh: new FakeGh(), gateRunner: async () => ({ code: 0, out: "" }),
      packages: { published: async () => false }, resolveModel: () => f.reg.getModel(), log: () => {},
      interval: (fn) => { fire = fn; return () => {}; },
    });
    let release!: () => void;
    let started = 0;
    d.scheduler.tick = async () => { started++; await new Promise<void>((r) => { release = r; }); return []; };
    (d as any).reloadConfig = () => false;
    (d as any).feedLoop = async () => {};
    await d.start();
    fire(); fire(); fire(); // the interval fires while the first tick is still going
    await sleep(10);
    expect(started).toBe(1);
    release();
    await sleep(10);
    fire();
    await sleep(10);
    expect(started).toBe(2);
    release();
    await d.stop();
    f.reg.unregister();
  });

  it("the digest only reads: it settles no step", async () => {
    const f = faux();
    const { d, gh } = boot(f);
    gh.tags.add("v1");
    d.ledger.createPlan({ title: "x", steps: [{ title: "A", done_when: { type: "tag_exists", repo: "org/repo", tag: "v1" } }] }, "superagent");
    d.ledger.setState("p1.1", "active", { actor: "superagent" });
    router(f, { parent: [f.say("posted")] });
    await d.digest();
    await d.lanes.idle();
    expect(d.ledger.step("p1.1")!.state).toBe("active");
    await d.stallTick();
    await d.lanes.idle();
    expect(d.ledger.step("p1.1")!.state).toBe("done");
    f.reg.unregister();
  });
});

describe("the dead-worker row is live: the daemon asks the worker table", () => {
  it("a step whose worker is listed as running keeps it; once the table says exited, the ball passes to the step's owner and the stall check says so", async () => {
    const f = faux();
    let table = "w1\tclaude\trunning\tm\t/x\tstarted 2026-01-01";
    let now = new Date("2026-03-01T00:00:00Z");
    const workers = { list: async () => table, spawn: async () => "", tail: async () => "", send: async () => "", kill: async () => "" };
    const d = new Daemon({
      configDir: makeConfigDir(), memoryDir: tmp(), stateDir: tmp(), matrix: new FakeMatrix(), gh: new FakeGh(), gateRunner: async () => ({ code: 0, out: "" }),
      packages: { published: async () => false }, resolveModel: () => f.reg.getModel(), log: () => {}, clock: () => now, workers,
    });
    d.ledger.createPlan({ title: "x", steps: [{ title: "job", kind: "job", handle: { worker: "w1" }, done_when: { type: "owner_confirms" } }] }, "superagent");
    d.ledger.setState("p1.1", "active", { actor: "superagent" });
    router(f, { parent: [f.say("ok"), f.say("ok")] });
    await d.stallTick();
    await d.lanes.idle();
    expect(d.ledger.derive(d.ledger.step("p1.1")!)).toMatchObject({ state: "active", ball: "worker:w1" });
    table = "w1\tclaude\texited 1\tm\t/x\tstarted 2026-01-01";
    now = new Date(now.getTime() + 60_000); // past the table's cache
    await d.stallTick();
    await d.lanes.idle();
    expect(d.ledger.derive(d.ledger.step("p1.1")!)).toMatchObject({ ball: "superagent" });
    expect(d.ledger.observed.get("p1.1")?.workerAlive).toBe(false);
    f.reg.unregister();
  });
});

describe("a question asked twice", () => {
  it("is answered once: the identical question already answered starts no second run", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    router(f, { parent: [
      f.call("matrix_send", { room: "owner", body: "v0.41.1 is out.", mentions: [] }), f.say("done"),
    ] });
    await d.handleMention(matrix.incoming("$q1", "publish はどうなってますか"));
    await d.lanes.idle();
    expect(matrix.sent.map((s) => s.body)).toEqual(["v0.41.1 is out."]);
    // the same words again: the answer stands, and no run is started for it
    await d.handleMention(matrix.incoming("$q2", "publish  はどうなってますか"));
    await d.lanes.idle();
    expect(matrix.sent.map((s) => s.body)).toEqual(["v0.41.1 is out."]);
    expect(d.memory.instructions().map((i) => i.event_id)).toEqual(["$q1"]);
  });
});

describe("an acknowledgement is not the answer", () => {
  it("a run that only acknowledges still owes an answer, and the program supplies one", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    // the model sends "on it" as an ack and then stops without doing anything
    router(f, { parent: [f.call("matrix_send", { room: "owner", body: "on it: checking the publish", mentions: [], ack: true }), f.say("done")] });
    await d.handleMention(matrix.incoming("$q1", "publish はどうなってますか"));
    await d.lanes.idle();
    // the ack went out, and the guarantee still answered (the fallback line), so the owner is not left with silence
    expect(matrix.sent[0].body).toBe("on it: checking the publish");
    expect(matrix.sent.length).toBe(2);
    expect(matrix.sent[1].body).toMatch(/could not answer \$q1|the run ended without a reply|the run failed/);
  });
});


describe("an answer posted to #sir counts as the answer", () => {
  it("a reply with room sir settles the owner's event: no nudge, no 'could not answer' line", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    router(f, { parent: [
      f.call("matrix_send", { room: "sir", body: "the limit is 80 turns on sonnet, 120 on opus", mentions: [], reply_to: "$q1" }),
      f.say("done"),
    ] });
    await d.handleMention(matrix.incoming("$q1", "error_max_turnsを増やした方がいいのでは"));
    await d.lanes.idle();
    const bodies = matrix.sent.map((s) => s.body);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("80 turns");
    expect(bodies.join("\n")).not.toMatch(/could not answer|have not been answered/);
  });
});

describe("the fallback does not deny an answer the ledger has", () => {
  it("a silent run posts nothing when the event is already answered", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    // the ledger already says $q0 was answered (an earlier run answered it)
    d.memory.appendJsonl("instructions.jsonl", { event_id: "$q0", time: "2026-03-01T00:00:00.000Z", thread: "$q0", body: "old question", status: "answered" });
    router(f, { parent: [f.say("nothing to add")] });
    await d.handleMention(matrix.incoming("$q0", "the same question again"));
    await d.lanes.idle();
    expect(matrix.sent.filter((s) => /could not answer/.test(s.body))).toEqual([]);
  });
});

describe("an answer goes where the question was", () => {
  it("a reply to a thread with room sir lands in that thread, not at the top level", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    router(f, { parent: [
      f.call("matrix_send", { room: "sir", body: "item 3 is the vtable split", mentions: [] }),
      f.say("done"),
    ] });
    // the owner wrote in a thread: the run is woken with that thread
    await d.handleMention(matrix.incoming("$q1", "item3 ってなんだっけ?", { thread: "$root" }));
    await d.lanes.idle();
    const sent = matrix.sent.filter((s) => s.body.includes("item 3"));
    expect(sent).toHaveLength(1);
    expect((sent[0] as any).threadRoot).toBe("$root");
  });
});


describe("a held program wake is not lost in another wake's batch (#175)", () => {
  it("the wake held by the interval still runs when the interval allows", async () => {
    const f = faux();
    const dir = makeConfigDir();
    writeFileSync(join(dir, "project.toml"), readFileSync(join(dir, "project.toml"), "utf8").replace("min_interval_seconds = 0", "min_interval_seconds = 0.2"));
    const d = new Daemon({ configDir: dir, memoryDir: tmp(), stateDir: tmp(), matrix: new FakeMatrix(), gh: new FakeGh(), gateRunner: async () => ({ code: 0, out: "" }), packages: { published: async () => false }, resolveModel: () => f.reg.getModel(), log: () => {} });
    const ran: string[] = [];
    (d as any).gatedWake("dispatch", () => { ran.push("one"); });
    (d as any).gatedWake("dispatch", () => { ran.push("two"); });
    expect(ran).toEqual(["one"]);
    await sleep(500);
    expect(ran).toEqual(["one", "two"]);
    f.reg.unregister();
  });
});


describe("a replacing owner instruction withdraws the steps it replaces (#216)", () => {
  it("drops a step planned from the replaced instruction when the owner sends the replacement in #sir", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    d.memory.appendJsonl("instructions.jsonl", { event_id: "$a216", time: new Date(Date.now() - 60_000).toISOString(), thread: "$t216", body: "shinaoka/koushi-matrix#2531 を Mac worker で計測してください", status: "planned" });
    d.ledger.createPlan({ title: "measure #2531", instruction: "$a216", steps: [{ title: "run the harness", done_when: { type: "tag_exists", repo: "org/repo", tag: "v1" } }] }, "superagent");
    router(f, { parent: [f.say("ok")] });
    await d.handleMention(matrix.incoming("$b216", "直前の #2531 の指示を置き換えます: 計測はしないでください", { thread: "$t216", ts: Date.now() + 1000 }));
    await d.lanes.idle();
    expect(d.ledger.step("p1.1")!.state).toBe("dropped");
    expect(d.ledger.step("p1.1")!.dropped?.reason).toMatch(/superseded by owner instruction \$b216/);
    f.reg.unregister();
  });
});

describe("Matrix writes that keep failing stop the dispatch runs (#237)", () => {
  it("three consecutive send failures suppress a dispatch wake until writes work again", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    const logs: string[] = [];
    (d as any).log = (m: string) => logs.push(m);
    // a queue with one pending request
    d.requests.add({ id: "$r1", lead: "lead-a", kind: "claude", repo: "org/repo", step: "p1.1", priority: 5, brief: "b", sender: "@lead-a:x", room: "!work:x", at: new Date().toISOString() } as any);
    const fail = async () => { throw new Error("matrix 500 M_UNKNOWN: database insert error: No space left on device"); };
    matrix.send = fail as any;
    expect(d.wakeDispatch("test")).toBe("started");
    for (let i = 0; i < 3; i++) await expect(matrix.send({ roomId: "!x", body: "b", mentions: [] })).rejects.toThrow(/No space left/);
    // through the breaker, the counts are the daemon's, not the fake's: drive them through the wrapped port
    for (let i = 0; i < 3; i++) await expect((d as any).o.matrix.send({ roomId: "!x", body: "b", mentions: [] })).rejects.toThrow(/No space left/);
    expect(d.breaker.broken()).toBe(true);
    (d as any).dispatchWake = false;
    expect(d.wakeDispatch("another request")).toBe("idle");
    expect(logs.some((l) => l.includes("Matrix writes are failing"))).toBe(true);
    // a successful send clears the breaker
    matrix.send = async () => ({ eventId: "$ok" });
    await (d as any).o.matrix.send({ roomId: "!x", body: "b", mentions: [] });
    expect(d.breaker.broken()).toBe(false);
    expect(d.wakeDispatch("after recovery")).toBe("started");
    f.reg.unregister();
  });
});
