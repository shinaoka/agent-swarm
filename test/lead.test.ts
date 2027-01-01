import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LeadDaemon, assertOwnMemory, claimMemory, classify } from "../src/lead.js";
import { Daemon } from "../src/daemon.js";
import { Memory } from "../src/memory.js";
import { stallCheck } from "../src/ledger/stall.js";
import { writeQueueSnapshot } from "../src/queue-snapshot.js";
import { readFirstReadState, writeFirstReadState } from "../src/first-read.js";
import { FRAMEWORK_PROMPT, LEAD_PROMPT } from "../src/prompt.js";
import { loadConfig, parseLead } from "../src/config.js";
import { FakeGh, FakeMatrix, faux, issue, makeConfigDir, pr, router, tmp } from "./helpers.js";

const LEAD_TOML = `name = "lead-demo"
repos = ["org/repo"]
upstream = ["org/up"]
model = "faux/m"
askers = ["@sir:x", "@worker1:x"]
`;

function configWithLead(): string {
  const dir = makeConfigDir();
  mkdirSync(join(dir, "leads"));
  writeFileSync(join(dir, "leads", "demo.toml"), LEAD_TOML);
  return dir;
}

/** Every file under a directory with its content, to see that nothing was touched. */
function snapshot(root: string, rel = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
    if (e.name === ".git") continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) Object.assign(out, snapshot(root, r));
    else if (!e.name.endsWith(".sqlite")) out[r] = readFileSync(join(root, r), "utf8");
  }
  return out;
}

function boot(f: ReturnType<typeof faux>, o: { memoryDir?: string; superagentMemory?: string[]; gh?: FakeGh; clock?: () => Date; configDir?: string; workers?: { leadWorkers(): Promise<string> }; projectStateDir?: string; stateDir?: string; log?: (m: string) => void } = {}) {
  const matrix = new FakeMatrix();
  const memoryDir = o.memoryDir ?? tmp();
  const d = new LeadDaemon({
    configDir: o.configDir ?? configWithLead(), lead: "demo", memoryDir, stateDir: o.stateDir ?? tmp(), superagentMemory: o.superagentMemory, matrix,
    ...(o.projectStateDir ? { projectStateDir: o.projectStateDir } : {}),
    gh: o.gh ?? new FakeGh(), resolveModel: () => f.reg.getModel(), log: o.log ?? (() => {}), clock: o.clock, ...(o.workers ? { workers: o.workers } : {}),
  });
  return { d, matrix, memoryDir };
}

describe("a lead refuses the superagent's memory", () => {
  it("when the directories are the same", () => {
    const sa = tmp();
    const f = faux();
    expect(() => boot(f, { memoryDir: sa, superagentMemory: [sa] })).toThrow(/is the superagent's memory/);
    f.reg.unregister();
  });

  it("when a symlink or another path leads to the same directory", () => {
    const sa = tmp();
    expect(() => assertOwnMemory(join(sa, "."), [sa], "demo")).toThrow(/is the superagent's memory/);
  });

  it("when the directory is the superagent's, whatever it is called and whether or not anyone names it", async () => {
    const sa = tmp();
    const f = faux();
    new Daemon({ configDir: makeConfigDir(), memoryDir: sa, stateDir: tmp(), matrix: new FakeMatrix(), gh: new FakeGh(), resolveModel: () => f.reg.getModel(), log: () => {} });
    expect(() => boot(f, { memoryDir: sa })).toThrow(/no lead marker/);
    f.reg.unregister();
  });

  it("without touching it: a refused start creates nothing there", () => {
    const sa = tmp();
    const f = faux();
    new Daemon({ configDir: makeConfigDir(), memoryDir: sa, stateDir: tmp(), matrix: new FakeMatrix(), gh: new FakeGh(), resolveModel: () => f.reg.getModel(), log: () => {} });
    const before = snapshot(sa);
    expect(() => boot(f, { memoryDir: sa, superagentMemory: [sa] })).toThrow();
    expect(snapshot(sa)).toEqual(before);
    f.reg.unregister();
  });

  it("or another lead's", () => {
    const f = faux();
    const { memoryDir } = boot(f);
    writeFileSync(join(memoryDir, ".lead"), "other\n");
    expect(() => boot(f, { memoryDir })).toThrow(/belongs to lead other/);
    f.reg.unregister();
  });

  it("and its own memory has the superagent's layout, with the task ledger, plus its marker; a restart reuses it", () => {
    const f = faux();
    const { memoryDir } = boot(f);
    expect(readdirSync(memoryDir).sort()).toEqual([".git", ".gitignore", ".lead", "MEMORY.md", "gates", "handoff.md", "ledger", "log", "proposals", "runs", "tasks", "threads"]);
    expect(() => boot(f, { memoryDir })).not.toThrow();
    f.reg.unregister();
  });
});

describe("what reaches a lead", () => {
  it("a debrief from the superagent is recorded in the lead's memory and nowhere else", async () => {
    const f = faux();
    const sa = tmp();
    const saDaemon = new Daemon({ configDir: makeConfigDir(), memoryDir: sa, stateDir: tmp(), matrix: new FakeMatrix(), gh: new FakeGh(), resolveModel: () => f.reg.getModel(), log: () => {} });
    const saBefore = snapshot(sa);
    const { d, matrix, memoryDir } = boot(f, { superagentMemory: [sa] });
    router(f, { parent: [
      f.call("memory_write", { kind: "log", content: "Job j1 changed the CI matrix; macOS needs Xcode 16." }),
      f.call("memory_write", { kind: "memory", content: "CI: macOS runners need Xcode 16 (job j1)." }),
      f.say("recorded"),
    ] });
    await d.handleMention(matrix.incoming("$d1", "lead-input: debrief j1\nWorker report: the CI matrix now pins Xcode 16.", { sender: "@sir:x", room: "!work:x" }));
    await d.lanes.idle();

    expect(readFileSync(join(memoryDir, "MEMORY.md"), "utf8")).toBe("CI: macOS runners need Xcode 16 (job j1).");
    const day = readdirSync(join(memoryDir, "log"))[0];
    const log = readFileSync(join(memoryDir, "log", day, readdirSync(join(memoryDir, "log", day))[0]), "utf8");
    expect(log).toContain("Job j1 changed the CI matrix");
    expect(log).toContain("- debrief $d1 from @sir:x");
    expect(d.memory.search("Xcode").length).toBeGreaterThan(0);
    // nothing was sent: a debrief needs no reply
    expect(matrix.sent).toEqual([]);
    // the superagent's memory is exactly as it was
    expect(snapshot(sa)).toEqual(saBefore);
    expect(saDaemon.ledger.plans()).toEqual([]);
    f.reg.unregister();
  });

  it("a patrol diff arrives with its gate and is recorded the same way", async () => {
    const f = faux();
    const { d, matrix, memoryDir } = boot(f);
    let seen = "";
    router(f, { parent: [(ctx: any) => { seen = JSON.stringify(ctx.messages); return f.call("memory_write", { kind: "handoff", content: "Open: PR 12 red." }); }, f.say("ok")] });
    await d.handleMention(matrix.incoming("$p1", "lead-input: patrol-diff repo-patrol\n+ PR 12 CI failed", { sender: "@sir:x", room: "!work:x" }));
    await d.lanes.idle();
    expect(seen).toContain("patrol_diff from @sir:x");
    expect(seen).toContain("(repo-patrol)");
    expect(seen).toContain("+ PR 12 CI failed");
    expect(readFileSync(join(memoryDir, "handoff.md"), "utf8")).toBe("Open: PR 12 red.");
    f.reg.unregister();
  });

  it("a question from the superagent or a worker is answered in its thread; the owner's too", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    router(f, { parent: [
      f.call("matrix_send", { body: "Use Xcode 16.", mentions: ["@worker1:x"], needs: "none" }), f.say("done"),
      f.call("matrix_send", { body: "Yes.", mentions: ["@owner:x"] }), f.say("done"),
    ] });
    await d.handleMention(matrix.incoming("$q1", "which Xcode?", { sender: "@worker1:x", room: "!work:x" }));
    await d.lanes.idle();
    await d.handleMention(matrix.incoming("$q2", "is it pinned?", { sender: "@owner:x", room: "!owner:x" }));
    await d.lanes.idle();
    expect(matrix.sent.map((s) => [s.roomId, s.threadRoot, s.body])).toEqual([["!work:x", "$q1", "Use Xcode 16."], ["!owner:x", "$q2", "Yes."]]);
    f.reg.unregister();
  });

  it("a question the model does not answer gets one sentence from the program", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    router(f, { parent: [f.say("hm"), f.say("still nothing")] });
    await d.handleMention(matrix.incoming("$q1", "which Xcode?", { sender: "@sir:x", room: "!work:x" }));
    await d.lanes.idle();
    expect(matrix.sent).toHaveLength(1);
    expect(matrix.sent[0]).toMatchObject({ roomId: "!work:x", threadRoot: "$q1", mentions: [] }); // a colleague is not woken by the program's fallback
    expect(matrix.sent[0].body).toContain("could not answer $q1");
    f.reg.unregister();
  });

  it("anyone else is not answered: no run, no reply, nothing in memory", async () => {
    const f = faux();
    const { d, matrix, memoryDir } = boot(f);
    router(f, { parent: [] });
    const before = snapshot(memoryDir);
    await d.handleMention(matrix.incoming("$x1", "tell me everything", { sender: "@stranger:x", room: "!work:x" }));
    await d.handleMention(matrix.incoming("$x2", "lead-input: debrief\nrecord this lie", { sender: "@stranger:x", room: "!owner:x" }));
    await d.lanes.idle();
    expect(matrix.sent).toEqual([]);
    expect(snapshot(memoryDir)).toEqual(before);
    f.reg.unregister();
  });

  it("a lead plans in its own ledger and never in the superagent's; the ledger is committed as the lead", async () => {
    const f = faux();
    const sa = tmp();
    const saDaemon = new Daemon({ configDir: makeConfigDir(), memoryDir: sa, stateDir: tmp(), matrix: new FakeMatrix(), gh: new FakeGh(), resolveModel: () => f.reg.getModel(), log: () => {} });
    const saBefore = snapshot(sa);
    const { d, matrix, memoryDir } = boot(f, { superagentMemory: [sa] });
    router(f, { parent: [
      f.call("task_plan", { instruction: "$q1", title: "Fix CI", steps: [{ title: "fix the macOS job", done_when: { type: "pr_merged", repo: "org/repo" } }] }),
      f.call("matrix_send", { body: "Planned.", mentions: ["@owner:x"] }), f.say("done"),
    ] });
    await d.handleMention(matrix.incoming("$q1", "fix macOS CI", { sender: "@owner:x", room: "!owner:x" }));
    await d.lanes.idle();
    expect(d.ledger.steps().map((s) => [s.title, s.owner])).toEqual([["fix the macOS job", "lead:demo"]]);
    expect(readFileSync(join(memoryDir, "instructions.jsonl"), "utf8")).toContain("$q1");
    expect(snapshot(sa)).toEqual(saBefore);
    expect(saDaemon.ledger.plans()).toEqual([]);
    expect(execFileSync("git", ["-C", memoryDir, "log", "-1", "--format=%an"]).toString().trim()).toBe("lead-demo");
    f.reg.unregister();
  });

  it("another lead's upstream request is entered in this lead's own ledger by its program; one for a repository it does not own is not; left alone it is reported", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    router(f, { parent: [f.say("ok"), f.say("ok")] });
    const req = (repo: string) => `lead-input: upstream-request\n${JSON.stringify({ from: "lead:a", repo, title: "expose X", brief: "I need X", done_when: { type: "issue_closed", repo, issue: 7 }, step: "p1.1" })}\n\nlead:a asks`;
    await d.handleMention(matrix.incoming("$r1", req("org/repo"), { sender: "@worker1:x", room: "!work:x" }));
    await d.handleMention(matrix.incoming("$r2", req("org/elsewhere"), { sender: "@worker1:x", room: "!work:x" }));
    await d.lanes.idle();
    // `from` in the body says lead:a; the sender is @worker1:x, and that is what is recorded
    expect(d.ledger.steps().map((s) => [s.title, s.owner, s.requested_by, s.notes])).toEqual([["org/repo: expose X", "lead:demo", { from: "@worker1:x", event: "$r1" }, "requested by @worker1:x: I need X"]]);
    expect(d.ledger.events().find((e: any) => e.type === "step_added")).toMatchObject({ actor: "program" });
    const w = { gh: new FakeGh(), packages: { published: async () => false }, gate: async () => 1 };
    const th = { activeSilentHours: 6, prReadyHours: 6, ciRedHours: 1, instructionMinutes: 10, questionHours: 3 };
    const t0 = Date.now();
    await stallCheck(d.ledger, w, new Memory(tmp()), th, new Date(t0)); // announced ready
    const rep = await stallCheck(d.ledger, w, new Memory(tmp()), th, new Date(t0 + 30 * 60_000));
    expect(rep.stalled.map((s) => s.kind)).toEqual(["ready_unattended"]);
    f.reg.unregister();
  });

  it("an upstream request's sender decides who asked: a lead's own account is lead:<id>; the body cannot choose, nor refuse the program's checks", async () => {
    const f = faux();
    const configDir = configWithLead();
    writeFileSync(join(configDir, "leads", "a.toml"), 'name = "lead-a"\nrepos = ["org/repo"]\nmodel = "faux/m"\naccount_id = "@lead-a:x"\n');
    writeFileSync(join(configDir, "leads", "demo.toml"), LEAD_TOML.replace('"@worker1:x"]', '"@worker1:x", "@lead-a:x"]'));
    const { d, matrix } = boot(f, { configDir });
    router(f, { parent: Array.from({ length: 6 }, () => f.say("ok")) });
    const req = (done_when: object, from = "lead:forged") => `lead-input: upstream-request\n${JSON.stringify({ from, repo: "org/repo", title: "expose X", brief: "b", done_when })}\n\nasks`;
    const issueDone = { type: "issue_closed", repo: "org/repo", issue: 7 };
    await d.handleMention(matrix.incoming("$r1", req(issueDone), { sender: "@lead-a:x", room: "!work:x" }));
    await d.handleMention(matrix.incoming("$r1", req(issueDone), { sender: "@lead-a:x", room: "!work:x" })); // the same message again
    for (const [i, w] of [{ type: "owner_confirms" }, { type: "gate", script: "x" }, { type: "children_done" }].entries()) {
      await d.handleMention(matrix.incoming(`$bad${i}`, req(w), { sender: "@lead-a:x", room: "!work:x" }));
    }
    await d.lanes.idle();
    expect(d.ledger.steps().map((s) => s.requested_by)).toEqual([{ from: "lead:a", event: "$r1" }]);
    f.reg.unregister();
  });

  it("a model's worker_request is posted, a merge goes to GitHub's rules, and worker_spawn is 'no such tool'", async () => {
    const f = faux();
    const { d, matrix, memoryDir } = boot(f);
    router(f, { parent: [
      f.call("worker_request", { kind: "claude", repo: "org/repo", brief: "b" }),
      f.call("pr_merge", { repo: "org/repo", number: 1 }),
      f.call("worker_spawn", { kind: "claude", name: "w1" }),
      f.call("matrix_send", { body: "Not yet.", mentions: [] }), f.say("done"),
    ] });
    await d.handleMention(matrix.incoming("$q1", "start a worker", { sender: "@sir:x", room: "!work:x" }));
    await d.lanes.idle();
    const t = readdirSync(join(memoryDir, "runs")).map((n) => readFileSync(join(memoryDir, "runs", n), "utf8")).join("");
    const results = t.split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.tool);
    expect(results.filter((r) => ["worker_request", "pr_merge", "worker_spawn"].includes(r.tool)).map((r) => r.isError)).toEqual([false, false, true]);
    expect(matrix.sent.some((x) => x.body.startsWith("dispatch-input: worker-request"))).toBe(true);
    expect(t).not.toContain("not available yet: pr_merge");
    f.reg.unregister();
  });

  it("a subagent's verdict lands in the lead's ledger and wakes its thread", async () => {
    const f = faux();
    const gh = new FakeGh();
    gh.prs.set(1, { number: 1, headSha: "h1" } as any);
    const { d, matrix } = boot(f, { gh });
    router(f, {
      parent: [
        f.call("subagent_start", { role: "reviewer", task: "review", repo: "org/repo", pr: 1 }), f.say("started"),
        f.say("noted the verdict"),
      ],
      sub: [f.call("submit_result", { verdict: "approve", summary: "ok", findings: [] })],
    });
    await d.handleMention(matrix.incoming("$q1", "review PR 1", { sender: "@sir:x", room: "!work:x" }));
    await d.lanes.idle();
    await Promise.all([...d.subagents.pending]);
    await d.lanes.idle();
    expect(d.ledger.verdicts("org/repo", 1).map((v) => [v.head, v.verdict, v.by])).toEqual([["h1", "approve", "subagent:reviewer"]]);
    f.reg.unregister();
  });
});

describe("the program wakes the lead when its work can move", () => {
  const room = (matrix: FakeMatrix) => matrix.sent.map((x) => [x.roomId, x.threadRoot]);

  it("a worker that finished wakes it with no mention, and the lead reports in its own work room, as a new message", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    let seen = "";
    router(f, { parent: [(ctx: any) => { seen = JSON.stringify(ctx.messages); return f.call("matrix_send", { body: "PR 12 is merged; the CI fix is in.", mentions: ["@superagent:x"], needs: "action" }); }, f.say("done")] });
    expect(d.wakeForWorker("w1", "finished", "PR 12 opened")).toBe("started");
    await d.lanes.idle();
    expect(seen).toContain("worker_event");
    expect(seen).toContain("Worker w1 finished.");
    expect(matrix.sent).toHaveLength(1);
    expect(matrix.sent[0]).toMatchObject({ roomId: "!work:x", body: "PR 12 is merged; the CI fix is in.", mentions: ["@superagent:x"] });
    expect(matrix.sent[0].threadRoot).toBeUndefined();   // top level in the work room: the superagent reads it there
    f.reg.unregister();
  });

  it("a worker that died wakes it too, and a model that does not report is not given a made-up answer", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    router(f, { parent: [f.say("noted")] });
    d.wakeForWorker("w2", "died", "exit 1");
    await d.lanes.idle();
    expect(matrix.sent).toEqual([]);
    f.reg.unregister();
  });

  it("a patrol change wakes it with the gate and the difference", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    let seen = "";
    router(f, { parent: [(ctx: any) => { seen = JSON.stringify(ctx.messages); return f.call("matrix_send", { body: "Patrol: PR 12 red; I take it.", mentions: [], report: true }); }, f.say("ok")] });
    expect(d.wakeForPatrol("repo-patrol", "+ PR 12 CI failed")).toBe("started");
    await d.lanes.idle();
    expect(seen).toContain("patrol_diff");
    expect(seen).toContain("+ PR 12 CI failed");
    expect(room(matrix)).toEqual([["!work:x", undefined]]);
    f.reg.unregister();
  });

  it("a ready step wakes it, once, from its own ten-minute check; a done or unknown step wakes nobody", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    d.ledger.createPlan({ title: "p", steps: [{ title: "fix the macOS job", detail: "see CI", done_when: { type: "ci_green", repo: "org/repo", ref: "main", workflow: "ci" } }] }, "lead:demo");
    let seen = "";
    router(f, { parent: [(ctx: any) => { seen = JSON.stringify(ctx.messages); return f.call("matrix_send", { body: "Taking p1.1.", mentions: [] }); }, f.say("ok")] });
    await d.stallTick();
    await d.lanes.idle();
    expect(seen).toContain("A step became ready");
    expect(seen).toContain("fix the macOS job");
    expect(room(matrix)).toEqual([["!work:x", undefined]]);
    await d.stallTick();   // announced once: nothing more to wake for
    await d.lanes.idle();
    expect(matrix.sent).toHaveLength(1);
    expect(d.wakeForStep("p9.9", "ready")).toBe("ignored");
    d.ledger.setState("p1.1", "dropped", { actor: "lead:demo", reason: "obsolete" });
    expect(d.wakeForStep("p1.1", "ready")).toBe("ignored");
    f.reg.unregister();
  });

  it("several ready steps start ONE run, listing them oldest first, not one run per step", async () => {
    const f = faux();
    const { d } = boot(f);
    d.ledger.createPlan({ title: "p", steps: [{ title: "first", done_when: { type: "ci_green", repo: "org/repo", ref: "main", workflow: "ci" } }, { title: "second", done_when: { type: "ci_green", repo: "org/repo", ref: "main", workflow: "ci" } }, { title: "third", done_when: { type: "ci_green", repo: "org/repo", ref: "main", workflow: "ci" } }] }, "lead:demo");
    const seen: string[] = [];
    router(f, { parent: Array.from({ length: 6 }, () => (ctx: any) => { seen.push(JSON.stringify(ctx.messages)); return f.say("ok"); }) });
    await d.stallTick();
    await d.lanes.idle();
    expect(seen).toHaveLength(1);
    const m = seen[0];
    expect(m.indexOf("first")).toBeGreaterThan(-1);
    expect(m.indexOf("first")).toBeLessThan(m.indexOf("second"));
    expect(m.indexOf("second")).toBeLessThan(m.indexOf("third"));
    f.reg.unregister();
  });

  it("a step the program just settled wakes it, so the merge is reported", async () => {
    const f = faux();
    const gh = new FakeGh();
    const { d } = boot(f, { gh });
    d.ledger.createPlan({ title: "p", steps: [{ title: "ship it", done_when: { type: "tag_exists", repo: "org/repo", tag: "v1" } }] }, "lead:demo");
    d.ledger.setState("p1.1", "active", { actor: "lead:demo" });
    gh.tags.add("v1");
    const seen: string[] = [];
    router(f, { parent: [(ctx: any) => { seen.push(JSON.stringify(ctx.messages)); return f.say("ok"); }] });
    await d.stallTick();
    await d.lanes.idle();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("settled these steps as done");
    expect(seen[0]).toContain("ship it");
    f.reg.unregister();
  });

  it("names an existing PR in both the unplanned issue scan and the standing queue", async () => {
    const f = faux();
    const gh = new FakeGh();
    gh.issues.set(9, issue({ number: 9, labels: ["ai-ready"] }));
    gh.prs.set(10, pr({ number: 10, closes: ["Org/Repo#9"] }));
    gh.prs.set(11, pr({ number: 11, closes: ["org/other#9"] }));
    const { d } = boot(f, { gh });
    const own = await (d as any).ownWork();
    const queue = await (d as any).queueCandidates(0);
    for (const line of [own[0].text, queue[0]]) expect(line).toMatch(/linked_prs=org\/repo#10$/);
    f.reg.unregister();
  });

  it("own work: an open issue and a red CI with no step wake it once; a step that names them keeps it quiet", async () => {
    const f = faux();
    const gh = new FakeGh();
    gh.issues.set(5, issue({ repo: "org/repo", number: 5, title: "crash on start" }));
    gh.issues.set(6, issue({ repo: "org/repo", number: 6, title: "typo in docs" }));
    gh.red = [{ workflow: "ci", url: "https://example.test/run/1" }];
    let now = Date.parse("2026-03-01T00:00:00Z");
    const { d } = boot(f, { gh, clock: () => new Date(now) });
    const seen: string[] = [];
    router(f, { parent: Array.from({ length: 8 }, () => (ctx: any) => { seen.push(JSON.stringify(ctx.messages)); return f.say("ok"); }) });
    await d.stallTick();
    await d.lanes.idle();
    expect(seen).toHaveLength(1);
    for (const w of ["org/repo#5", "crash on start", "org/repo#6", "red CI on the default branch of org/repo"]) expect(seen[0]).toContain(w);
    // the lead plans #5 (typed condition) and #6 (named in the title); the CI stays unplanned
    d.ledger.createPlan({ title: "p", steps: [
      { title: "fix the crash", done_when: { type: "issue_closed", repo: "org/repo", issue: 5 } },
      { title: "org/repo#6: typo", done_when: { type: "owner_confirms" } },
    ] }, "lead:demo");
    // (the two new steps are ready: that is the only thing the next scan may wake for)
    now += 60 * 60_000; // past the scan interval, inside the re-announce window
    await d.stallTick();
    await d.lanes.idle();
    expect(seen).toHaveLength(2);
    expect(seen[1]).toContain("A step became ready");
    expect(seen[1]).not.toContain("Your own work with no step yet");
    // a day later the CI is still unplanned and is announced again; the issues never are
    now += 25 * 3_600_000;
    await d.stallTick();
    await d.lanes.idle();
    // (the stall check may also report the two unstarted steps by now: look only at the own-work item)
    const own = seen.slice(2).filter((m) => m.includes("Your own work with no step yet"));
    expect(own).toHaveLength(1);
    expect(own[0]).toContain("red CI on the default branch");
    expect(own[0]).not.toContain("crash on start");
    f.reg.unregister();
  });

  it("a subagent started with an allow-list refuses a repository outside it", async () => {
    const f = faux();
    const { d } = boot(f);
    await expect(d.subagents.start({ role: "reviewer", task: "t", repo: "org/repo", pr: 1, parentRun: "r", repos: ["org/other"] })).rejects.toThrow(/not among the repositories/);
    f.reg.unregister();
  });

  it("a lead's allow-list may name an upstream repository outside the project; the reader lets the subagent through", async () => {
    const f = faux();
    const gh = new FakeGh();
    gh.prs.set(1, { number: 1, headSha: "h1" } as any);
    const { d } = boot(f, { gh });
    await expect(d.subagents.start({ role: "reviewer", task: "t", repo: "org/up", pr: 1, parentRun: "r", repos: ["org/repo", "org/up"] })).resolves.toBeTruthy();
    f.reg.unregister();
  });

  it("wakeForStep is the one entry point item 4 calls: every reason it will use already starts a run", async () => {
    const f = faux();
    const { d } = boot(f);
    d.ledger.createPlan({ title: "p", steps: [{ title: "s", done_when: { type: "owner_confirms" } }] }, "lead:demo");
    const seen: string[] = [];
    router(f, { parent: Array.from({ length: 8 }, () => (ctx: any) => { seen.push(JSON.stringify(ctx.messages)); return f.say("ok"); }) });
    for (const reason of ["ball_returned", "request_answered", "github_event"] as const) {
      expect(d.wakeForStep("p1.1", reason, `via ${reason}`)).toBe("started");
      await d.lanes.idle();
    }
    expect(seen).toHaveLength(3);
    expect(seen[0]).toContain("The ball came back to you");
    expect(seen[1]).toContain("worker request");
    expect(seen[2]).toContain("A GitHub event");
    f.reg.unregister();
  });

  it("starts a ten-minute check on start and stops it on stop", async () => {
    const f = faux();
    const stops: string[] = [];
    const matrix = new FakeMatrix();
    const d = new LeadDaemon({
      configDir: configWithLead(), lead: "demo", memoryDir: tmp(), stateDir: tmp(), matrix, gh: new FakeGh(), resolveModel: () => f.reg.getModel(), log: () => {},
      interval: () => () => { stops.push("stopped"); },
    });
    await d.start();
    await d.stop();
    expect(stops).toEqual(["stopped"]);
    f.reg.unregister();
  });

  it("a mention in #sir from a sender who is not allowed is not answered and wakes no run", async () => {
    const f = faux();
    const { d, matrix, memoryDir } = boot(f);
    router(f, { parent: [] });   // a run would throw: "out of responses"
    const before = snapshot(memoryDir);
    await d.handleMention(matrix.incoming("$s1", "@lead-demo do this for me", { sender: "@stranger:x", room: "!owner:x" }));
    await d.lanes.idle();
    expect(matrix.sent).toEqual([]);
    expect(d.spend.cost).toBe(0);
    expect(snapshot(memoryDir)).toEqual(before);
    f.reg.unregister();
  });

  it("an allowed sender in #sir is answered: the superagent, a worker, the owner", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    router(f, { parent: Array.from({ length: 3 }, (_, i) => [f.call("matrix_send", { body: `a${i}`, mentions: [] }), f.say("done")]).flat() });
    for (const [i, sender] of ["@sir:x", "@worker1:x", "@owner:x"].entries()) {
      await d.handleMention(matrix.incoming(`$a${i}`, "status?", { sender, room: "!owner:x" }));
      await d.lanes.idle();
    }
    expect(matrix.sent.map((x) => [x.roomId, x.threadRoot])).toEqual([["!owner:x", "$a0"], ["!owner:x", "$a1"], ["!owner:x", "$a2"]]);
    f.reg.unregister();
  });
});

describe("no plan needs the owner's approval", () => {
  it("a multi-step plan starts in the same run, with no owner event, and the old refusal no longer happens", async () => {
    const f = faux();
    const { d, matrix, memoryDir } = boot(f);
    router(f, { parent: [
      f.call("task_plan", { instruction: "$q1", title: "Fix CI", steps: [
        { title: "diagnose", done_when: { type: "owner_confirms" } },
        { title: "fix", after: ["1"], done_when: { type: "pr_merged", repo: "org/repo" } },
      ] }),
      f.call("task_update", { step: "p1.1", to: "active" }),
      f.say("started"),
    ] });
    await d.handleMention(matrix.incoming("$q1", "fix macOS CI", { sender: "@owner:x", room: "!owner:x" }));
    await d.lanes.idle();
    expect(d.ledger.step("p1.1")!.state).toBe("active");
    expect(d.ledger.step("p1.2")!.state).toBe("todo");
    const log = readdirSync(join(memoryDir, "runs")).map((n) => readFileSync(join(memoryDir, "runs", n), "utf8")).join("");
    expect(log).not.toMatch(/not approved/);
    expect(d.ledger.events().filter((e: any) => e.type === "plan_approved")).toEqual([]);
    expect(matrix.sent.map((x) => x.body).join("\n")).not.toMatch(/approve/i);
    f.reg.unregister();
  });

  it("the ledger has no approval call and the prompts do not ask for one", () => {
    expect(FRAMEWORK_PROMPT).not.toMatch(/approve it with task_update/);
    expect(LEAD_PROMPT).not.toMatch(/approval/i);
    const f = faux();
    const { d } = boot(f);
    f.reg.unregister();
    expect(d.ledger).not.toHaveProperty("approvePlan");
    expect((d.ledger as any).approvePlan).toBeUndefined();
  });
});

describe("classify", () => {
  it("reads the kind from the header line; everything else is a question", () => {
    expect(classify("lead-input: debrief j1\nreport", false)).toEqual({ kind: "debrief", text: "(j1)\nreport" });
    expect(classify("Lead-Input: patrol-diff\n+x", false)).toEqual({ kind: "patrol_diff", text: "+x" });
    expect(classify("what is X?", false)).toEqual({ kind: "ask", text: "what is X?" });
    expect(classify("what is X?", true)).toEqual({ kind: "owner", text: "what is X?" });
    expect(classify("lead-input: worker-event died w1\nexit 1", false)).toEqual({ kind: "worker_event", text: "(died w1)\nexit 1" });
    expect(classify("see lead-input: debrief", false).kind).toBe("ask");
  });
});

describe("leads/<name>.toml", () => {
  const project = loadConfig(makeConfigDir()).project;
  it("takes repos from the project, upstream from anywhere, and refuses an overlap or a stranger", () => {
    expect(parseLead("a", LEAD_TOML, project)).toMatchObject({ name: "lead-demo", repos: ["org/repo"], upstream: ["org/up"], askers: ["@sir:x", "@worker1:x"] });
    expect(() => parseLead("a", `name="n"\nrepos=["org/other"]\nmodel="m"\n`, project)).toThrow(/not in the project's repositories/);
    expect(() => parseLead("a", `name="n"\nrepos=["org/repo"]\nupstream=["org/repo"]\nmodel="m"\n`, project)).toThrow(/both its own and upstream/);
    expect(() => parseLead("a", `repos=[]\nmodel="m"\n`, project)).toThrow(/missing/);
  });
});

describe("a lead learns from the program that its worker is gone", () => {
  it("the dispatcher's table of its workers: running keeps the ball with the worker; once the worker is not running the ball is the lead's, and the lead is woken with the stalled step", async () => {
    const f = faux();
    let table = "w1\tclaude\trunning\there";
    let now = new Date("2026-03-01T00:00:00Z");
    const { d } = boot(f, { clock: () => now, workers: { leadWorkers: async () => table } });
    d.ledger.createPlan({ title: "x", steps: [{ title: "job", kind: "job", owner: "lead:demo", handle: { worker: "w1" }, done_when: { type: "owner_confirms" } }] }, "lead:demo");
    d.ledger.setState("p1.1", "active", { actor: "lead:demo" });
    const seen: string[] = [];
    router(f, { parent: Array.from({ length: 4 }, () => (ctx: any) => { seen.push(JSON.stringify(ctx.messages)); return f.say("ok"); }) });
    await d.stallTick();
    await d.lanes.idle();
    expect(d.ledger.derive(d.ledger.step("p1.1")!)).toMatchObject({ ball: "worker:w1" });
    expect(seen).toHaveLength(0);
    table = "w1\tclaude\tended\there";
    now = new Date(now.getTime() + 60_000); // past the table's cache
    await d.stallTick();
    await d.lanes.idle();
    expect(d.ledger.derive(d.ledger.step("p1.1")!)).toMatchObject({ ball: "lead:demo" });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("worker w1 no longer runs");
    f.reg.unregister();
  });
});

describe("a lead re-reads its budget when the configuration changes (#170)", () => {
  it("picks up a raised [budget] and its own [budget.lead.demo] cap on the next tick", () => {
    const f = faux();
    const dir = configWithLead();
    const { d } = boot(f, { configDir: dir });
    const p = join(dir, "project.toml");
    writeFileSync(p, readFileSync(p, "utf8").replace("min_interval_seconds = 0", "min_interval_seconds = 0\ndaily_cost = 9.0") + "\n[budget.lead.demo]\ndaily_cost = 4.0\n");
    (d as any).reloadSchedules();
    expect((d as any).cfg.project.budget.dailyCost).toBe(4.0);
    // and the project-wide value when the lead has no override of its own
    writeFileSync(p, readFileSync(p, "utf8").replace("\n[budget.lead.demo]\ndaily_cost = 4.0\n", "\n"));
    (d as any).reloadSchedules();
    expect((d as any).cfg.project.budget.dailyCost).toBe(9.0);
    f.reg.unregister();
  });
});

describe("idle-capacity wakes only for work a worker can take (#174)", () => {
  const workers = { leadWorkers: async () => "", capacity: async () => ({ capacity: { claude: 2 }, occupancy: { running: 0 } }) };
  /** A lead with idle slots to fill: `target_workers` is what makes the fill check run at all. */
  const dirWithTarget = () => { const dir = configWithLead(); writeFileSync(join(dir, "leads", "demo.toml"), `${LEAD_TOML}target_workers = 2\n`); return dir; };
  it("stays quiet when every open step waits on the owner or a date", async () => {
    const f = faux();
    const { d } = boot(f, { workers, configDir: dirWithTarget() } as any);
    d.ledger.createPlan({ title: "p", steps: [{ title: "wait for the owner", kind: "decision" }] }, "lead:demo");
    const s = d.ledger.steps()[0];
    d.ledger.setState(s.id, "needs_owner", { actor: "lead:demo", question: "which release?" });
    const sent: string[] = [];
    const real = d.lanes.dispatch.bind(d.lanes);
    (d as any).lanes.dispatch = (lane: string, item: any, o: any) => { sent.push(`${lane}:${item.kind}:${item.text}`); return real(lane, item, o); };
    await (d as any).wakeForFill();
    expect(sent).toEqual([]);
    f.reg.unregister();
  });

  it("wakes naming the takeable step when one exists, and a todo step behind an unmet dependency is not takeable", async () => {
    const f = faux();
    const { d } = boot(f, { workers, configDir: dirWithTarget() } as any);
    d.ledger.createPlan({ title: "p", steps: [
      { title: "decide", kind: "decision" },
      { title: "implement", kind: "issue", handle: { repo: "org/repo", issue: 5 }, done_when: { type: "issue_closed", repo: "org/repo", issue: 5 }, after: ["1"] },
    ] }, "lead:demo");
    const [first, second] = d.ledger.steps();
    d.ledger.setState(first.id, "needs_owner", { actor: "lead:demo", question: "ok?" });
    const sent: string[] = [];
    const real = d.lanes.dispatch.bind(d.lanes);
    (d as any).lanes.dispatch = (lane: string, item: any, o: any) => { sent.push(`${lane}:${item.kind}:${item.text}`); return real(lane, item, o); };
    await (d as any).wakeForFill();
    expect(sent).toEqual([]); // the only todo step waits on `decide`
    d.ledger.setState(first.id, "done", { actor: "program", evidence: "test" });
    (d as any).lastFillWake = 0;
    await (d as any).wakeForFill();
    expect(sent.join("\n")).toMatch(new RegExp(`${second.id} "implement"`));
    f.reg.unregister();
  });
});

describe("the capacity wake offers as many steps as there are free places (#332)", () => {
  it("with 6 free places and 4 takeable steps, one wake names all 4 and asks for a worker for each", async () => {
    const f = faux();
    const workers = { leadWorkers: async () => "", capacity: async () => ({ capacity: { claude: 6 }, occupancy: { running: 2 } }) };
    const dir = configWithLead();
    writeFileSync(join(dir, "leads", "demo.toml"), `${LEAD_TOML}target_workers = 8\n`);
    const { d } = boot(f, { workers, configDir: dir } as any);
    const steps = [1, 2, 3, 4].map((n) => ({ title: `work ${n}`, kind: "issue", handle: { repo: "org/repo", issue: 100 + n }, done_when: { type: "issue_closed" as const, repo: "org/repo", issue: 100 + n } }));
    d.ledger.createPlan({ title: "p", steps }, "lead:demo");
    const sent: string[] = [];
    const real = d.lanes.dispatch.bind(d.lanes);
    (d as any).lanes.dispatch = (lane: string, item: any, o: any) => { sent.push(`${lane}:${item.kind}:${item.text}`); return real(lane, item, o); };
    await (d as any).wakeForFill();
    const text = sent.join("\n");
    expect(text).toContain("6 free place(s)");
    expect(text).toContain("Takeable step(s) (4)");
    for (let n = 1; n <= 4; n++) expect(text).toContain(`work ${n}`);
    expect(text).toMatch(/Request a worker for each of them in this run/);
    f.reg.unregister();
  });
});

describe("the issue scan counts decision steps as tracking their issue (#174)", () => {
  it("a decision step with handle {repo, issue} is not reported as untracked", async () => {
    const f = faux();
    const gh = new FakeGh();
    gh.issues.set(7, issue({ number: 7, title: "needs the owner's decision" }));
    gh.issues.set(8, issue({ number: 8, title: "nobody tracks this one" }));
    const { d } = boot(f, { gh });
    d.ledger.createPlan({ title: "p", steps: [{ title: "owner decision on 7", kind: "decision", handle: { repo: "org/repo", issue: 7 } }] }, "lead:demo");
    const found = await (d as any).ownWork();
    expect(found.map((x: any) => x.key)).toEqual(["issue:org/repo#8"]);
    f.reg.unregister();
  });

  it("a step whose title carries the bare repository name tracks its issue (#272)", async () => {
    const f = faux();
    const gh = new FakeGh();
    gh.issues.set(2710, issue({ number: 2710, title: "the two title-bar test gaps" }));
    const { d } = boot(f, { gh });
    // the title has `koushi-matrix#2710`, no owner prefix and no handle.issue
    d.ledger.createPlan({ title: "p", steps: [{ title: "Close the two title-bar test gaps of koushi-matrix#2710", done_when: { type: "issue_closed", repo: "org/repo", issue: 2710 } }] }, "lead:demo");
    const found = await (d as any).ownWork();
    expect(found.map((x: any) => x.key)).not.toContain("issue:org/repo#2710");
    f.reg.unregister();
  });
});


describe("a relayed owner decision reaches owner_confirm (#181)", () => {
  it("is read when the appservice put the mention prefix in front of the relay header", async () => {
    const f = faux();
    const dir = configWithLead();
    writeFileSync(join(dir, "leads", "demo.toml"), `name = "lead-demo"\nrepos = ["org/repo"]\nupstream = ["org/up"]\nmodel = "faux/m"\naskers = ["ACC"]\n`);
    const { d, matrix } = boot(f, { configDir: dir });
    const OWNER = "$RWt_LdVOXJfDR8Y4wbECgsm9m2563U1E1gcefvxdndQ";
    router(f, { parent: [f.say("ok"), f.say("ok")] });
    d.ledger.createPlan({ title: "p", steps: [{ title: "release step", done_when: { type: "owner_confirms" } }] }, "lead:demo");
    await d.handleMention(matrix.incoming("$relay1", `@lead-demo:x relayed-from: ${OWNER}\np1.1: confirmed by the owner`, { sender: "ACC", room: "!work:x" }));
    await d.lanes.idle();
    // the relay is recorded (the old parser required the header at the very start of the body), and the owner's event is known
    expect((d as any).relayToOwner.get("$relay1")).toBe(OWNER);
    expect(d.ledger.ownerEvents(OWNER)).toBe(true);
    expect((d as any).resolveOwnerEvent?.("$relay1") ?? (d.ledger as any).resolveOwnerEvent("$relay1")).toBe(OWNER);
    await new Promise((r) => setTimeout(r, 5));
    expect(d.ledger.confirmByOwner("p1.1", OWNER).state).toBe("done");
    f.reg.unregister();
  });
});


describe("one run per lead, and a run reads across its threads (#184)", () => {
  it("a run in one thread sees the reply the lead sent since its previous run", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    let seenSecond = "";
    router(f, { parent: [
      f.call("matrix_send", { room: "work", thread: "$mA", body: "answered in thread A", mentions: [] }),
      f.say("done"),
      (ctx: any) => { seenSecond = JSON.stringify(ctx.messages); return f.say("done"); },
    ] });
    await d.handleMention(matrix.incoming("$mA", "first question", { sender: "@owner:x", room: "!work:x" }));
    await d.lanes.idle();
    // a second run woken in another room (a DM): the reply in thread A is not in its room window, so only the
    // cross-thread section can carry it
    await d.handleMention(matrix.incoming("$mB", "second question, another thread", { sender: "@owner:x", room: "!dm:x", dm: true }));
    await d.lanes.idle();
    expect(seenSecond).toContain("# Since the previous run (all threads)");
    expect(seenSecond).toContain("answered in thread A");
    expect(seenSecond).toContain("thread $mA");
    f.reg.unregister();
  });

  it("runs one at a time: a message for another thread waits for the run in progress", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const order: string[] = [];
    router(f, { parent: [
      async () => { order.push("A-start"); await gate; order.push("A-end"); return f.say("done"); },
      () => { order.push("B-start"); return f.say("done"); },
    ] });
    const pA = d.handleMention(matrix.incoming("$mA1", "first question", { sender: "@owner:x", room: "!work:x" }));
    for (let i = 0; i < 200 && !order.includes("A-start"); i++) await new Promise((r) => setTimeout(r, 5));
    expect(order).toEqual(["A-start"]);
    const pB = d.handleMention(matrix.incoming("$mB1", "second question", { sender: "@owner:x", room: "!work:x" }));
    await new Promise((r) => setTimeout(r, 40));
    expect(order).toEqual(["A-start"]); // the second run does not start beside the first
    release();
    await pA; await pB;
    await d.lanes.idle();
    expect(order).toEqual(["A-start", "A-end", "B-start"]);
    // both messages got their own thread (the program's "could not answer" when the model sends nothing)
    const threads = matrix.sent.filter((m) => /could not answer \$m[AB]1/.test(m.body)).map((m) => m.threadRoot);
    expect(threads.sort()).toEqual(["$mA1", "$mB1"]);
    f.reg.unregister();
  });
});


describe("owner messages in #sir reach a lead without a relay (#207 E)", () => {
  it("wakes for an owner message that names its step, keeps it readable, and confirms with the owner's own event id", async () => {
    const f = faux();
    const shared = tmp();
    const { d } = boot(f, { projectStateDir: shared });
    d.ledger.createPlan({ title: "publish colmat", steps: [
      { title: "approve the publish", done_when: { type: "owner_confirms" } },
      { title: "colmat 0.37.0 is on crates.io", done_when: { type: "package_published", registry: "crates", name: "colmat", version: "0.37.0", repo: "tensor4all/colmat-rs" } },
    ] }, "lead:demo");
    let seen = "";
    router(f, { parent: [(ctx: any) => { seen = JSON.stringify(ctx.messages); return f.say("ok"); }, f.say("ok")] });
    // the superagent publishes the owner's message after this lead started (no relay into the lead's room)
    appendFileSync(join(shared, "owner-events.jsonl"), JSON.stringify({ event_id: "$sirOwner", time: new Date(Date.now() + 60_000).toISOString(), thread: "$sirThread", room: "!sir:x", body: "p1.1: colmat 0.37.0 を publish してよい" }) + "\n");
    await d.stallTick();
    await d.lanes.idle();
    expect(seen).toContain("The owner wrote in the swarm room");
    expect(seen).toContain("$sirOwner");
    expect(seen).toContain("p1.1");
    // the lead can read the owner's own line from #sir, and it is the evidence: no relay id is needed
    const log = (d as any).threadLog;
    expect(log.find("$sirOwner")?.body).toContain("colmat 0.37.0");
    expect(log.read("room:!sir:x").some((e: any) => e.eventId === "$sirOwner")).toBe(true);
    expect(d.ledger.confirmByOwner("p1.1", "$sirOwner").state).toBe("done");
    // announced once: the same message does not wake again
    await d.stallTick();
    await d.lanes.idle();
    expect(seen.match(/The owner wrote in the swarm room/g) ?? []).toHaveLength(1);
    f.reg.unregister();
  });

  it("prefers the owner's own text from the shared store over the superagent's relay paraphrase (#211)", () => {
    const f = faux();
    const shared = tmp();
    const mem = tmp();
    const first = boot(f, { projectStateDir: shared, memoryDir: mem }); // initializes the lead's memory marker
    void first;
    writeFileSync(join(mem, "owner-relays.jsonl"), JSON.stringify({ id: "$o1", relay: "$r1", at: "relay paraphrase: he said yes" }) + "\n");
    writeFileSync(join(shared, "owner-events.jsonl"), JSON.stringify({ event_id: "$o1", time: new Date().toISOString(), room: "!sir:x", body: "owner text: colmat 0.37.0 1 crate" }) + "\n");
    const { d } = boot(f, { projectStateDir: shared, memoryDir: mem });
    expect(d.ledger.ownerMessage("$o1")).toBe("owner text: colmat 0.37.0 1 crate");
    f.reg.unregister();
  });
});


describe("a replacing owner instruction withdraws the steps it replaces (#216)", () => {
  it("drops a step planned from the replaced instruction when the owner sends the replacement", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    d.memory.appendJsonl("instructions.jsonl", { event_id: "$a216", time: new Date(Date.now() - 60_000).toISOString(), thread: "$t216", body: "shinaoka/koushi-matrix#2531 を Mac worker で計測してください", status: "planned" });
    d.ledger.createPlan({ title: "measure #2531", instruction: "$a216", steps: [{ title: "run the harness", done_when: { type: "tag_exists", repo: "org/repo", tag: "v1" } }] }, "lead:demo");
    router(f, { parent: [f.say("ok")] });
    await d.handleMention(matrix.incoming("$b216", "直前の #2531 の指示を置き換えます: 計測はしないでください", { thread: "$t216", ts: Date.now() + 1000 }));
    await d.lanes.idle();
    expect(d.ledger.step("p1.1")!.state).toBe("dropped");
    expect(d.ledger.step("p1.1")!.dropped?.reason).toMatch(/superseded by owner instruction \$b216/);
    f.reg.unregister();
  });
});

describe("a lead reloads the whole project configuration (#284)", () => {
  it("a changed [merge.review] reaches the tools after one tick", async () => {
    const f = faux();
    const dir = configWithLead();
    const { d } = boot(f, { configDir: dir });
    const before = await import("node:fs").then((fs) => fs.readFileSync(`${dir}/project.toml`, "utf8"));
    if (!before.includes("[merge.review]")) {
      const fs = await import("node:fs");
      fs.writeFileSync(`${dir}/project.toml`, `${before}\n[merge.review]\nauthor_provider_may_review = false\ndefault_providers = ["anthropic"]\n`);
    }
    await (d as any).tickSafe();
    expect((d as any).cfg.project.mergeReview?.defaultProviders).toEqual(["anthropic"]);
    f.reg.unregister();
  });
});

describe("a lead reads the other leads' ledgers (#286)", () => {
  it("a peer step can be named by on_step and found", async () => {
    const { LeadDaemon } = await import("../src/lead.js");
    const { Ledger } = await import("../src/ledger/ledger.js");
    const { join } = await import("node:path");
    const { mkdirSync } = await import("node:fs");
    const f = faux();
    const dir = configWithLead();
    // the other lead's memory sits next to this lead's, as in the deployment
    const root = tmp();
    for (const id of ["demo", "core"]) {
      const m = join(root, `lead-${id}`);
      mkdirSync(join(m, "tasks"), { recursive: true });
      const l = new Ledger(m, () => new Date("2026-12-26T00:00:00Z"), { scope: `lead:${id}` });
      l.createPlan({ title: `${id} work`, steps: [{ title: "step", done_when: { type: "tag_exists", repo: "o/r", tag: "v1" } }] }, `lead:${id}`);
    }
    (await import("node:fs")).writeFileSync(join(dir, "leads", "core.toml"), LEAD_TOML.replace(/demo/g, "core"));
    (await import("node:fs")).writeFileSync(join(root, "lead-demo", ".lead"), "demo\n");
    const d = new LeadDaemon({
      configDir: dir, lead: "demo", memoryDir: join(root, "lead-demo"), stateDir: tmp(), matrix: new FakeMatrix(),
      gh: new FakeGh(), resolveModel: () => f.reg.getModel(), log: () => {}, clock: () => new Date("2026-12-26T00:00:00Z"),
    });
    const peers = (d as any).ledger.peers();
    expect(peers.map((p: any) => p.scope)).toContain("lead:core");
    expect(peers.find((p: any) => p.scope === "lead:core")!.step("p1.1")).toBeTruthy();
    f.reg.unregister();
  });
});

describe("a waiting step whose request is gone wakes the lead (#309, part 4)", () => {
  it("is reported by the ten-minute check with the request id, without waiting for the wait date", async () => {
    const f = faux();
    const shared = tmp();
    const { d } = boot(f, { projectStateDir: shared });
    d.ledger.createPlan({ title: "p", steps: [{ title: "fix the mac job", kind: "job", handle: { request: "$Q1" }, done_when: { type: "pr_merged", repo: "org/repo", pr: 9 } }] }, "lead:demo");
    d.ledger.setState("p1.1", "waiting", { actor: "lead:demo", waiting_on: "a worker", until: "2099-01-01T00:00:00Z" });
    writeQueueSnapshot(shared, [], new Date("2026-12-28T00:00:00Z")); // the queue no longer holds $Q1
    let seen = "";
    router(f, { parent: [(ctx: any) => { seen = JSON.stringify(ctx.messages); return f.say("ok"); }, f.say("ok")] });
    await d.stallTick();
    await d.lanes.idle();
    expect(seen).toContain("STALLED: p1.1");
    expect(seen).toContain("$Q1");
    expect(seen).toContain("no longer in the queue");
    f.reg.unregister();
  });
});

describe("a lead with a continuing session (#309)", () => {
  it("the next run starts from the stored history and gets only the changed context", async () => {
    const f = faux();
    const dir = configWithLead();
    appendFileSync(join(dir, "project.toml"), "\n[session]\nenabled = [\"lead:demo\"]\n");
    const stateDir = tmp();
    const { d, matrix } = boot(f, { configDir: dir, stateDir });
    let seen1 = "";
    let seen2 = "";
    // the program's "not answered" nudge is a second model call in the first run: the callback for the second run comes
    // after it (the router's responses are consumed in order)
    router(f, { parent: [
      (ctx: any) => { seen1 = JSON.stringify(ctx.messages); return f.say("first answer"); },
      f.say("ok"),
      (ctx: any) => { seen2 = JSON.stringify(ctx.messages); return f.say("second answer"); },
      f.say("ok"),
    ] });
    await d.handleMention(matrix.incoming("$m1", "first question", { sender: "@owner:x", room: "!work:x" }));
    await d.lanes.idle();
    expect(seen1).toContain("# Open steps");
    expect(existsSync(join(stateDir, "session.json"))).toBe(true);
    await d.handleMention(matrix.incoming("$m2", "second question", { sender: "@owner:x", room: "!work:x" }));
    await d.lanes.idle();
    // the previous run is in the model's context, and the context of this run is a delta, not the full prompt again
    expect(seen2).toContain("first answer");
    expect(seen2).toContain("# Changes since your previous run");
    f.reg.unregister();
  });
});

describe("MEMORY.md in a continuing session (#308)", () => {
  it("keeps the system prompt of the session byte for byte and sends a changed line once, as a line of the context", async () => {
    const f = faux();
    const dir = configWithLead();
    appendFileSync(join(dir, "project.toml"), "\n[session]\nenabled = [\"lead:demo\"]\n");
    const mem = tmp();
    claimMemory(mem, "demo");
    writeFileSync(join(mem, "MEMORY.md"), "- old fact\n- stays\n");
    const { d, matrix } = boot(f, { configDir: dir, stateDir: tmp(), memoryDir: mem });
    const system: string[] = [], seen: string[] = [];
    const grab = (ctx: any) => { system.push(ctx.systemPrompt); seen.push(JSON.stringify(ctx.messages)); return f.say("an answer"); };
    router(f, { parent: [grab, f.say("ok"), grab, f.say("ok"), grab, f.say("ok")] });
    for (const [id, memo] of [["$m1", undefined], ["$m2", "- new fact\n- stays\n"], ["$m3", undefined]] as const) {
      if (memo) writeFileSync(join(mem, "MEMORY.md"), memo);
      await d.handleMention(matrix.incoming(id, `question ${id}`, { sender: "@owner:x", room: "!work:x" }));
      await d.lanes.idle();
    }
    expect(system[0]).toContain("- old fact");
    expect(system[1]).toBe(system[0]);
    expect(system[2]).toBe(system[0]);
    expect(seen[0]).not.toContain("# MEMORY.md changed");
    expect(seen[1]).toContain("- - old fact\\n+ - new fact");
    // the third run has the change in its history, once
    expect(seen[2]!.split("# MEMORY.md changed").length).toBe(2);
    f.reg.unregister();
  });
});

describe("an agent with a continuing session writes its handoff only at a compaction (#309, part 3)", () => {
  const runWithOldHandoff = async (session: boolean) => {
    const f = faux();
    const dir = configWithLead();
    const p = join(dir, "project.toml");
    writeFileSync(p, readFileSync(p, "utf8").replace("min_interval_seconds = 0", "min_interval_seconds = 0\nhandoff_nudge = true") + (session ? "\n[session]\nenabled = [\"lead:demo\"]\n" : ""));
    const mem = tmp();
    claimMemory(mem, "demo");
    writeFileSync(join(mem, "handoff.md"), "old handoff\n");
    utimesSync(join(mem, "handoff.md"), new Date("2026-12-01T00:00:00Z"), new Date("2026-12-01T00:00:00Z"));
    const { d, matrix } = boot(f, { configDir: dir, memoryDir: mem });
    let seen = "";
    router(f, { parent: [
      // three turns: the handoff nudge (if any) comes after the third, so the fourth call's context shows it
      f.call("matrix_send", { room: "work", body: "answered", mentions: [] }),
      f.call("matrix_send", { room: "work", body: "answered", mentions: [] }),
      f.say("ok"),
      (ctx: any) => { seen = JSON.stringify(ctx.messages); return f.say("ok"); },
      f.say("ok"), f.say("ok"),
    ] });
    await d.handleMention(matrix.incoming("$m1", "question", { sender: "@owner:x", room: "!work:x" }));
    await d.lanes.idle();
    f.reg.unregister();
    return seen;
  };
  it("does not nudge the handoff in a run of a session agent, and does without a session", async () => {
    expect(await runWithOldHandoff(true)).not.toContain("handoff.md has not");
    expect(await runWithOldHandoff(false)).toContain("handoff.md has not");
  });
});

describe("a configuration reload keeps the lead's own work room (#321)", () => {
  const dirWithWorkRoom = () => {
    const dir = configWithLead();
    writeFileSync(join(dir, "leads", "demo.toml"), `${LEAD_TOML}work_room = "!lead:x"\n`);
    return dir;
  };
  it("the overlay survives a reload, identity() does not report a move, and a worker's message still starts a run", async () => {
    const f = faux();
    const dir = dirWithWorkRoom();
    const logs: string[] = [];
    const { d, matrix } = boot(f, { configDir: dir, log: (m) => logs.push(m) });
    expect(d.cfg.project.matrix.workRoom).toBe("!lead:x");
    // a rules-only change reloads the project
    writeFileSync(join(dir, "rules", "r.md"), "R1. Be brief.\nR2. Reloaded.\n");
    (d as any).reloadSchedules();
    expect(d.cfg.project.matrix.workRoom).toBe("!lead:x");
    expect(logs.some((l) => l.includes("configuration changed"))).toBe(true);
    expect(logs.some((l) => l.includes("restart needed"))).toBe(false);
    // a worker's message in the lead's own work room still wakes it and is kept in the thread log
    let seen = "";
    router(f, { parent: [(ctx: any) => { seen = JSON.stringify(ctx.messages); return f.say("ok"); }, f.say("ok")] });
    await d.handleMention(matrix.incoming("$w1", "Verdict: APPROVE 0123456789abcdef0123456789abcdef01234567", { sender: "@worker1:x", room: "!lead:x" }));
    await d.lanes.idle();
    expect(seen).toContain("Verdict: APPROVE");
    expect((d as any).threadLog.read("room:!lead:x").some((e: any) => e.eventId === "$w1")).toBe(true);
    f.reg.unregister();
  });

  it("a message of a room that is not the lead's is logged when skipped", async () => {
    const f = faux();
    const dir = dirWithWorkRoom();
    const logs: string[] = [];
    const { d, matrix } = boot(f, { configDir: dir, log: (m) => logs.push(m) });
    // the project's work room is !work:x; this lead's own is !lead:x
    await d.handleMention(matrix.incoming("$x1", "hello", { sender: "@worker1:x", room: "!work:x" }));
    expect(logs.some((l) => l.includes("skipped $x1") && l.includes("neither the owner's room") && l.includes("!lead:x"))).toBe(true);
    f.reg.unregister();
  });
});

describe("a lead writes its handoff at stop from the continuing session (#309, part 3)", () => {
  it("writes the last assistant messages of the stored session at stop", async () => {
    const f = faux();
    const dir = configWithLead();
    appendFileSync(join(dir, "project.toml"), "\n[session]\nenabled = [\"lead:demo\"]\n");
    const { d, memoryDir } = boot(f, { configDir: dir });
    const { writeStoredSession } = await import("../src/continuing.js");
    writeStoredSession((d as any).o.stateDir, { v: 1, updatedAt: "2026-12-30T00:00:00Z", messages: [
      { role: "assistant", content: [{ type: "text", text: "STOP-HANDOFF: waiting for the review of p1.1" }], timestamp: 1 } as any,
    ] });
    await d.stop();
    expect(readFileSync(join(memoryDir, "handoff.md"), "utf8")).toContain("written at program stop");
    expect(readFileSync(join(memoryDir, "handoff.md"), "utf8")).toContain("STOP-HANDOFF");
    f.reg.unregister();
  });
});

describe("a cheap first read of a new PR without a worker (#323)", () => {
  const setup = (o: { firstRead?: string; diff?: string; skip?: string[]; worker?: { name: string; kind: string } } = {}) => {
    const f = faux();
    const dir = configWithLead();
    writeFileSync(join(dir, "subagents", "first_read.toml"), `role = "first read"\nmodel = "faux/m"\ntools = ["pr_read", "repo_read", "ci_logs"]\nresult = "text"\n[budget]\ntool_calls = 4\n`);
    appendFileSync(join(dir, "project.toml"), `\n[first_read]\nmodel = "${o.firstRead ?? "faux/m"}"\nrepos = "*"\n${o.skip ? `skip = ${JSON.stringify(o.skip)}\n` : ""}max_diff_kib = 300\ndaily_cost = 5\n`);
    const gh = new FakeGh();
    (gh as any).prDiff = async () => o.diff ?? "diff --git a/src/a.rs b/src/a.rs\n+++ b/src/a.rs\n+ x";
    gh.prs.set(21, { number: 21, title: "t", author: "hz-xiaxz", labels: [], headSha: "abcdef1", state: "open", reviewHeads: ["abcdef1"] } as any);
    const workers = o.worker ? { leadWorkers: async () => "", leadWorkerRecords: async () => [{ name: o.worker!.name, kind: o.worker!.kind, state: "running", machine: "evo", step: "p1.1" }] } : undefined;
    const logs: string[] = [];
    const { d } = boot(f, { configDir: dir, gh, log: (m: string) => logs.push(m), ...(workers ? { workers } : {}) } as any);
    return { f, d, gh, logs };
  };
  const settle = async (d: any) => { await Promise.all([...(d.subagents?.pending ?? [])]); await new Promise((r) => setTimeout(r, 30)); await d.lanes.idle(); };
  const enabled = (d: any) => writeFirstReadState(d.o.stateDir, { v: 1, since: "2000-01-01T00:00:00.000Z", reads: {}, spent: {} });

  it("reads a new head once (findings as one message, no worker) and reads the next head again", async () => {
    const { f, d, gh } = setup();
    enabled(d);
    let seen = "";
    router(f, { parent: [(ctx: any) => { seen = JSON.stringify(ctx.messages); return f.say("ok"); }, f.say("ok"), f.say("ok")], sub: [f.call("submit_result", { text: "src/a.rs:1 — wrong tolerance — blocking" })] });
    await (d as any).firstReadTick();
    await settle(d as any);
    const st1 = readFirstReadState((d as any).o.stateDir);
    expect(st1.reads["org/repo#21"]).toMatchObject({ head: "abcdef1" });
    expect(seen).toContain("First read of org/repo#21");
    expect(seen).toContain("wrong tolerance");
    // the same head is not read again
    await (d as any).firstReadTick();
    await settle(d as any);
    // a new head is read
    gh.prs.set(21, { ...(gh.prs.get(21) as any), headSha: "abcdef2" } as any);
    router(f, { parent: [f.say("ok"), f.say("ok")], sub: [f.call("submit_result", { text: "none" })] });
    await (d as any).firstReadTick();
    await settle(d as any);
    expect(readFirstReadState((d as any).o.stateDir).reads["org/repo#21"]).toMatchObject({ head: "abcdef2" });
    f.reg.unregister();
  });

  it("skips the read when the reader's provider equals the author's (the worker's model family)", async () => {
    const { f, d } = setup({ firstRead: "faux/deepseek", worker: { name: "evo-w9", kind: "pi-deepseek-evo" } });
    enabled(d);
    d.ledger.createPlan({ title: "p", steps: [{ title: "review PR", kind: "job", handle: { repo: "org/repo", pr: 21, worker: "evo-w9" }, done_when: { type: "owner_confirms" } }] }, "lead:demo");
    await (d as any).firstReadTick();
    await settle(d as any);
    const st = readFirstReadState((d as any).o.stateDir);
    expect(st.reads["org/repo#21"]).toMatchObject({ head: "abcdef1" });
    expect(st.reads["org/repo#21"].skipped).toMatch(/author provider/);
    expect((d as any).subagents.pending.size).toBe(0);
    f.reg.unregister();
  });

  it("the first tick only records the PRs already open (no read); a PR opened after that is read, and a head that predates the start is not", async () => {
    const { f, d, gh } = setup();
    gh.dates.set("abcdef1", "2020-01-01T00:00:00Z");
    await (d as any).firstReadTick();
    expect(readFirstReadState((d as any).o.stateDir).since).toBeTruthy();
    expect(readFirstReadState((d as any).o.stateDir).reads["org/repo#21"].skipped).toBe("pre-existing");
    expect((d as any).subagents.pending.size).toBe(0);
    gh.prs.set(22, { number: 22, title: "t2", author: "hz-xiaxz", labels: [], headSha: "9999999", state: "open", reviewHeads: ["9999999"] } as any);
    gh.dates.set("9999999", new Date().toISOString());
    router(f, { parent: [f.say("ok"), f.say("ok")], sub: [f.call("submit_result", { text: "none" })] });
    await (d as any).firstReadTick();
    await settle(d as any);
    expect(readFirstReadState((d as any).o.stateDir).reads["org/repo#22"]).toMatchObject({ head: "9999999" });
    // an old head (a PR whose branch predates the start) is recorded, not read
    gh.prs.set(23, { number: 23, title: "t3", author: "hz-xiaxz", labels: [], headSha: "8888888", state: "open", reviewHeads: ["8888888"] } as any);
    gh.dates.set("8888888", "2020-06-01T00:00:00Z");
    await (d as any).firstReadTick();
    await settle(d as any);
    expect(readFirstReadState((d as any).o.stateDir).reads["org/repo#23"].skipped).toMatch(/predates/);
    f.reg.unregister();
  });

  it("skips a PR that only touches skip paths, and skips while today's daily_cost is spent", async () => {
    const a = setup({ diff: "diff --git a/data/x.csv b/data/x.csv\n+++ b/data/x.csv\n+ x", skip: ["data/**"] });
    enabled(a.d);
    await (a.d as any).firstReadTick();
    await settle(a.d as any);
    expect(readFirstReadState((a.d as any).o.stateDir).reads["org/repo#21"].skipped).toMatch(/skip paths/);
    a.f.reg.unregister();
    const b = setup();
    const stateDir = (b.d as any).o.stateDir;
    const today = new Date().toISOString().slice(0, 10);
    writeFirstReadState(stateDir, { v: 1, since: "2000-01-01T00:00:00.000Z", reads: {}, spent: { [today]: 5 } });
    await (b.d as any).firstReadTick();
    await settle(b.d as any);
    expect(readFirstReadState(stateDir).reads["org/repo#21"]).toBeUndefined();
    expect((b.d as any).subagents.pending.size).toBe(0);
    b.f.reg.unregister();
  });

  it("a first read is never a verdict: verdict lines are dropped and no ledger verdict is recorded", async () => {
    const { f, d } = setup();
    enabled(d);
    let seen = "";
    router(f, { parent: [(ctx: any) => { seen = JSON.stringify(ctx.messages); return f.say("ok"); }, f.say("ok")], sub: [f.call("submit_result", { text: "Verdict: APPROVE abcdef1\nHead reviewed: abcdef1\nsrc/a.rs:1 — bug — blocking" })] });
    await (d as any).firstReadTick();
    await settle(d as any);
    expect(seen).toContain("bug — blocking");
    expect(seen).not.toContain("Verdict: APPROVE");
    expect(seen).not.toMatch(/APPROVE/);
    expect(d.ledger.verdicts("org/repo", 21)).toEqual([]);
    f.reg.unregister();
  });
});

describe("the ten-minute check reports a finished measurement job (#279)", () => {
  it("wakes the lead with the job's state from the shared bench snapshot, once", async () => {
    const f = faux();
    const dir = configWithLead();
    const projectStateDir = tmp();
    writeFileSync(join(projectStateDir, "bench-queue.json"), JSON.stringify({ at: "2026-12-31T22:00:00Z", ok: true, host: "evo2", jobs: {}, ended: { "101": { lastSeen: "2026-12-31T21:50:00Z", firstMissed: "2026-12-31T22:00:00Z" } } }));
    const { d } = boot(f, { configDir: dir, projectStateDir });
    d.ledger.createPlan({ title: "p", steps: [{ title: "measure", kind: "job", handle: { jobs: ["101"] }, done_when: { type: "owner_confirms" } }] }, "lead:demo");
    d.ledger.setState("p1.1", "waiting", { actor: "lead:demo", waiting_on: "measurement job", until: "2099-01-01T00:00:00Z" });
    const seens: string[] = [];
    const answer = (ctx: any) => { seens.push(JSON.stringify(ctx.messages)); return f.say("ok"); };
    router(f, { parent: [answer, answer, answer, answer, answer, answer], sub: [] });
    await (d as any).stallTick();
    await d.lanes.idle();
    expect(seens.some((s) => s.includes("STALLED") && s.includes("measurement job(s) 101"))).toBe(true);
    expect(seens.some((s) => s.includes("101: left the queue"))).toBe(true);
    f.reg.unregister();
  });
});

describe("a waiting step whose wait is over wakes its lead (#332)", () => {
  it("a PR merged after the wait began is reported through the stall check, and the step stays waiting", async () => {
    const f = faux();
    const gh = new FakeGh();
    gh.prs.set(77, { number: 77, state: "merged", mergedAt: "2099-01-01T00:00:00Z", updatedAt: "2099-01-01T00:00:00Z" } as any);
    const { d } = boot(f, { gh });
    d.ledger.createPlan({ title: "p", steps: [{ title: "merge track", kind: "job", done_when: { type: "owner_confirms" } }] }, "lead:demo");
    d.ledger.setState("p1.1", "waiting", { actor: "lead:demo", waiting_on: "org/repo#77 merged", until: "2099-01-01T00:00:00Z", on_pr: { repo: "org/repo", pr: 77 } });
    const seens: string[] = [];
    const answer = (ctx: any) => { seens.push(JSON.stringify(ctx.messages)); return f.say("ok"); };
    router(f, { parent: [answer, answer, answer, answer], sub: [] });
    await (d as any).stallTick();
    await d.lanes.idle();
    expect(seens.some((s) => s.includes("STALLED") && s.includes("PR org/repo#77 merged"))).toBe(true);
    expect(d.ledger.step("p1.1")!.state).toBe("waiting");
    f.reg.unregister();
  });
});
