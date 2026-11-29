import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Memory } from "../src/memory.js";
import { tmp } from "./helpers.js";

const clock = () => new Date("2026-03-01T09:08:07Z");
const mem = () => { const m = new Memory(tmp(), clock); m.init(); return m; };

describe("memory layout", () => {
  it("creates the layout of the design, with a git repository", () => {
    const m = mem();
    for (const p of ["MEMORY.md", "handoff.md", "ledger/decisions", "ledger/verdicts", "proposals", "log", "gates", "runs", "threads", "tasks", ".git"]) {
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
