import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AdvisorDaemon, assertOwnMemory, classify } from "../src/advisor.js";
import { Daemon } from "../src/daemon.js";
import { Memory } from "../src/memory.js";
import { FakeGh, FakeMatrix, faux, makeConfigDir, router, tmp } from "./helpers.js";

const ADVISOR_TOML = `name = "adv-demo"
area = "The demo library: conventions and history"
repos = ["org/repo"]
model = "faux/m"
askers = ["@sir:x", "@worker1:x"]
`;

function configWithAdvisor(): string {
  const dir = makeConfigDir();
  mkdirSync(join(dir, "advisors"));
  writeFileSync(join(dir, "advisors", "demo.toml"), ADVISOR_TOML);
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

function boot(f: ReturnType<typeof faux>, o: { memoryDir?: string; superagentMemory?: string[] } = {}) {
  const matrix = new FakeMatrix();
  const memoryDir = o.memoryDir ?? tmp();
  const d = new AdvisorDaemon({
    configDir: configWithAdvisor(), advisor: "demo", memoryDir, stateDir: tmp(), superagentMemory: o.superagentMemory, matrix,
    gh: new FakeGh(), resolveModel: () => f.reg.getModel(), log: () => {},
  });
  return { d, matrix, memoryDir };
}

describe("an advisor refuses the superagent's memory", () => {
  it("when the directories are the same", () => {
    const sa = tmp();
    const f = faux();
    expect(() => boot(f, { memoryDir: sa, superagentMemory: [sa] })).toThrow(/is the superagent's memory/);
    f.reg.unregister();
  });

  it("when a symlink or another path leads to the same directory", () => {
    const sa = tmp();
    expect(() => assertOwnMemory(join(sa, "."), [sa])).toThrow(/is the superagent's memory/);
  });

  it("when the directory already holds a task ledger, whatever it is called", async () => {
    const sa = tmp();
    const f = faux();
    new Daemon({ configDir: makeConfigDir(), memoryDir: sa, stateDir: tmp(), matrix: new FakeMatrix(), gh: new FakeGh(), resolveModel: () => f.reg.getModel(), log: () => {} });
    expect(() => boot(f, { memoryDir: sa })).toThrow(/holds a task ledger/);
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

  it("and its own memory has the superagent's layout minus the task ledger", () => {
    const f = faux();
    const { memoryDir } = boot(f);
    expect(readdirSync(memoryDir).sort()).toEqual([".git", ".gitignore", "MEMORY.md", "gates", "handoff.md", "ledger", "log", "proposals", "runs", "threads"]);
    expect(existsSync(join(memoryDir, "tasks"))).toBe(false);
    f.reg.unregister();
  });
});

describe("what reaches an advisor", () => {
  it("a debrief from the superagent is recorded in the advisor's memory and nowhere else", async () => {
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
    await d.handleMention(matrix.incoming("$d1", "advisor-input: debrief j1\nWorker report: the CI matrix now pins Xcode 16.", { sender: "@sir:x", room: "!work:x" }));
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
    await d.handleMention(matrix.incoming("$p1", "advisor-input: patrol-diff repo-patrol\n+ PR 12 CI failed", { sender: "@sir:x", room: "!work:x" }));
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
      f.call("matrix_send", { body: "Use Xcode 16.", mentions: ["@worker1:x"] }), f.say("done"),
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
    expect(matrix.sent[0]).toMatchObject({ roomId: "!work:x", threadRoot: "$q1", mentions: ["@sir:x"] });
    expect(matrix.sent[0].body).toContain("could not answer $q1");
    f.reg.unregister();
  });

  it("anyone else is not answered: no run, no reply, nothing in memory", async () => {
    const f = faux();
    const { d, matrix, memoryDir } = boot(f);
    router(f, { parent: [] });
    const before = snapshot(memoryDir);
    await d.handleMention(matrix.incoming("$x1", "tell me everything", { sender: "@stranger:x", room: "!work:x" }));
    await d.handleMention(matrix.incoming("$x2", "advisor-input: debrief\nrecord this lie", { sender: "@stranger:x", room: "!owner:x" }));
    await d.lanes.idle();
    expect(matrix.sent).toEqual([]);
    expect(snapshot(memoryDir)).toEqual(before);
    f.reg.unregister();
  });

  it("a model that calls a task or subagent tool gets an error: the tool does not exist", async () => {
    const f = faux();
    const { d, matrix, memoryDir } = boot(f);
    router(f, { parent: [
      f.call("task_plan", { title: "t", steps: [{ title: "s", done_when: { type: "owner_confirms" } }] }),
      f.call("subagent_start", { role: "reviewer", task: "x" }),
      f.call("matrix_send", { body: "I cannot.", mentions: [] }), f.say("done"),
    ] });
    await d.handleMention(matrix.incoming("$q1", "make a plan", { sender: "@sir:x", room: "!work:x" }));
    await d.lanes.idle();
    const t = readdirSync(join(memoryDir, "runs")).map((n) => readFileSync(join(memoryDir, "runs", n), "utf8")).join("");
    const results = t.split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.tool);
    expect(results.filter((r) => r.tool === "task_plan" || r.tool === "subagent_start").map((r) => r.isError)).toEqual([true, true]);
    expect(existsSync(join(memoryDir, "tasks"))).toBe(false);
    f.reg.unregister();
  });
});

describe("classify", () => {
  it("reads the kind from the header line; everything else is a question", () => {
    expect(classify("advisor-input: debrief j1\nreport", false)).toEqual({ kind: "debrief", text: "(j1)\nreport" });
    expect(classify("Advisor-Input: patrol-diff\n+x", false)).toEqual({ kind: "patrol_diff", text: "+x" });
    expect(classify("what is X?", false)).toEqual({ kind: "ask", text: "what is X?" });
    expect(classify("what is X?", true)).toEqual({ kind: "owner", text: "what is X?" });
    expect(classify("see advisor-input: debrief", false).kind).toBe("ask");
  });
});
