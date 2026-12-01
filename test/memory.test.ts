import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { GitRunner, Memory } from "../src/memory.js";
import { tmp } from "./helpers.js";

const syncCalls = vi.hoisted(() => ({ n: 0 }));
vi.mock("node:child_process", async (orig) => {
  const cp = await orig<typeof import("node:child_process")>();
  const trap = (f: (...a: any[]) => any) => (...a: any[]) => (syncCalls.n++, f(...a));
  return { ...cp, execFileSync: trap(cp.execFileSync), execSync: trap(cp.execSync), spawnSync: trap(cp.spawnSync) };
});

const clock = () => new Date("2026-03-01T09:08:07Z");
const mem = () => { const m = new Memory(tmp(), clock); m.init(); return m; };

describe("memory layout", () => {
  it("creates the layout of the design, with a git repository", () => {
    const m = mem();
    for (const p of ["MEMORY.md", "handoff.md", "ledger/decisions", "ledger/verdicts", "proposals", "log", "gates", "runs", "threads", "tasks"]) {
      expect(existsSync(join(m.root, p)), p).toBe(true);
    }
    expect(readFileSync(join(m.root, ".gitignore"), "utf8")).toContain("index.sqlite");
  });

  it("never overwrites what was written, and cannot leave the directory", () => {
    const m = mem();
    m.create("proposals/2026-03-01-x.md", "one");
    expect(() => m.create("proposals/2026-03-01-x.md", "two")).toThrow("not overwritten");
    expect(() => m.read("../outside")).toThrow("escapes");
  });

  it("rewrites MEMORY.md under a lock and leaves no lock behind", async () => {
    const m = mem();
    await Promise.all([m.rewrite("MEMORY.md", "a"), m.rewrite("MEMORY.md", "b")]);
    expect(["a", "b"]).toContain(m.read("MEMORY.md"));
    expect(existsSync(join(m.root, "MEMORY.md.lock"))).toBe(false);
  });

  it("run files are named by date and run id", () => {
    const m = mem();
    expect(m.runLogPath("run-1")).toBe("log/2026-03-01/run-1.md");
    expect(m.transcriptPath("run-1")).toBe("runs/run-1.jsonl");
  });

  it("instructions: a later line for the same event updates its status", () => {
    const m = mem();
    m.appendJsonl("instructions.jsonl", { event_id: "$a", body: "do x", status: "open" });
    m.appendJsonl("instructions.jsonl", { event_id: "$a", status: "planned" });
    expect(m.instructions()).toEqual([{ event_id: "$a", body: "do x", status: "planned" }]);
  });

  it("saves a gate output as a new file and finds the newest", () => {
    let t = new Date("2026-03-01T00:00:00Z");
    const m = new Memory(tmp(), () => t);
    m.init();
    expect(m.lastGateOutput("j")).toBeUndefined();
    expect(m.saveGateOutput("j", "one\n")).toBe("gates/j/2026-03-01T00-00-00Z.out");
    t = new Date("2026-03-01T00:10:00Z");
    m.saveGateOutput("j", "two\n");
    m.saveGateOutput("j", "failed\n", "failed");
    expect(m.lastGateOutput("j")).toBe("two\n");
  });
});

describe("memory search", () => {
  it("finds Japanese text, including one- and two-character terms", () => {
    const m = mem();
    m.create("log/2026-03-01/r1.md", "スパースモデリングの実装メモ。虚時間グリーン関数の基底を決めた。");
    m.create("log/2026-03-01/r2.md", "English only: release checklist");
    expect(m.search("虚時間グリーン関数").map((r) => r.path)).toEqual(["log/2026-03-01/r1.md"]);
    expect(m.search("基底").map((r) => r.path)).toEqual(["log/2026-03-01/r1.md"]); // two characters
    expect(m.search("実 メモ").map((r) => r.path)).toEqual(["log/2026-03-01/r1.md"]);
    expect(m.search("checklist release")[0].path).toBe("log/2026-03-01/r2.md");
    expect(m.search("nothing here")).toEqual([]);
  });

  it("the index is rebuilt from the files; runs/ is not indexed", () => {
    const m = mem();
    m.create("log/2026-03-01/r1.md", "alpha beta gamma");
    m.create("runs/r1.jsonl", "secret transcript");
    const again = new Memory(m.root, clock);
    expect(again.reindex()).toBe(3); // MEMORY.md, handoff.md, the log
    expect(again.search("alpha").map((r) => r.path)).toEqual(["log/2026-03-01/r1.md"]);
    expect(again.search("transcript")).toEqual([]);
  });
});

describe("memory git", () => {
  const log = (m: Memory, fmt: string) => execFileSync("git", ["-C", m.root, "log", `--format=${fmt}`], { encoding: "utf8" }).trim();

  it("the author and the committer of a commit are the role", async () => {
    const root = tmp();
    const sa = new Memory(root, clock, "superagent"); sa.init();
    const lead = new Memory(root, clock, "lead-docs");
    sa.create("proposals/a.md", "a"); await sa.commit("one");
    lead.create("proposals/b.md", "b"); await lead.commit("two");
    expect(log(sa, "%an|%cn|%ae")).toBe("lead-docs|lead-docs|lead-docs@localhost\nsuperagent|superagent|superagent@localhost");
  });

  it("'nothing to commit' is quiet: no error, no report", async () => {
    const m = mem(); const reports: string[] = []; m.onGitError = (x) => reports.push(x);
    m.create("proposals/a.md", "a");
    await m.commit("one"); await m.commit("again, no change");
    expect(reports).toEqual([]);
    expect(log(m, "%s")).toBe("one");
  });

  it("a real failure is reported once, with stderr, and does not throw", async () => {
    const calls: string[][] = [];
    const runner: GitRunner = async (args) => {
      calls.push(args);
      if (args.includes("commit")) throw Object.assign(new Error("exit 128"), { code: 128, stderr: "fatal: unable to create index.lock\n" });
      if (args.includes("diff")) throw Object.assign(new Error("exit 1"), { code: 1, stderr: "" });
      return { stdout: "", stderr: "" };
    };
    const m = new Memory(tmp(), clock, "lead-x", runner); m.init();
    const reports: string[] = []; m.onGitError = (x) => reports.push(x);
    await expect(m.commit("run 1")).resolves.toBeUndefined();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain("git commit failed");
    expect(reports[0]).toContain("unable to create index.lock");
  });

  it("a failure of another command (add) is also reported, once", async () => {
    const m = new Memory(tmp(), clock, "superagent", async () => { throw Object.assign(new Error("boom"), { code: 128, stderr: "corrupt" }); });
    m.init();
    const reports: string[] = []; m.onGitError = (x) => reports.push(x);
    await m.commit("x");
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain("corrupt");
  });

  it("is asynchronous: it goes through the injected async runner and never a sync API", async () => {
    syncCalls.n = 0;
    const seen: string[] = [];
    const m = new Memory(tmp(), clock, "superagent", async (args, env) => { seen.push(`${env.GIT_AUTHOR_NAME}:${args[2]}`); return { stdout: "", stderr: "" }; });
    m.init();
    const p = m.commit("x");
    expect(p).toBeInstanceOf(Promise);
    await p;
    expect(seen).toContain("superagent:init");
    expect(seen).toContain("superagent:add");
    const real = mem(); real.create("proposals/a.md", "a");
    await real.commit("real"); // the default runner too
    expect(syncCalls.n).toBe(0);
  });
});
