import { describe, expect, it } from "vitest";
import { buildAdvisorTools, buildTools, toolNames, TOOL_TABLE } from "../src/tools/index.js";
import { AdvisorContext, ToolContext } from "../src/tools/context.js";
import { FakeMatrix, makeConfigDir, tmp } from "./helpers.js";
import { loadConfig } from "../src/config.js";
import { Memory } from "../src/memory.js";
import { ThreadLog } from "../src/matrix/threadlog.js";
import { Ledger } from "../src/ledger/ledger.js";
import { systemClock } from "../src/util.js";

/** The advisor's tools, exactly. Adding one here is a design decision, not a refactor. */
const ADVISOR_SEVEN = ["gh", "matrix_read", "matrix_send", "memory_read", "memory_search", "memory_write", "repo_read"];

/** The tools only the superagent has. A new superagent tool must be added here on purpose: the advisor does not get it. */
const SUPERAGENT_ONLY = ["config_read", "scratch_read", "scratch_write", "subagent_start", "task_add", "task_plan", "task_query", "task_update"];

function advisorCtx(): AdvisorContext {
  const cfg = loadConfig(makeConfigDir());
  const memory = new Memory(tmp());
  memory.init({ ledger: false });
  return {
    cfg, memory, matrix: new FakeMatrix(), threadLog: new ThreadLog(tmp()), clock: systemClock, runId: "r1", thread: "$t", replyRoom: "!owner:x",
    gh: { pr: async () => { throw new Error("x"); }, issue: async () => { throw new Error("x"); }, listOpen: async () => ({ prs: [], issues: [] }) },
    repoFile: async () => "file", repos: ["org/repo"], onOwnerReply: () => {},
  };
}

describe("the advisor's tool list", () => {
  it("is exactly the seven", () => {
    expect(buildAdvisorTools(advisorCtx()).map((t) => t.name).sort()).toEqual(ADVISOR_SEVEN);
    expect(toolNames("advisor").sort()).toEqual(ADVISOR_SEVEN);
  });

  it("holds no superagent-only tool, and names the difference when one appears", () => {
    const names = new Set(buildAdvisorTools(advisorCtx()).map((t) => t.name));
    const superOnly = Object.entries(TOOL_TABLE).filter(([, e]) => e.superagent && !e.advisor).map(([n]) => n).sort();
    // If this fails, a tool was added to the superagent: confirm it must stay out of the advisor, then list it here.
    expect(superOnly).toEqual(SUPERAGENT_ONLY);
    for (const n of superOnly) expect(names.has(n), `${n} leaked into the advisor`).toBe(false);
    for (const n of ["worker_spawn", "worker_list", "worker_tail", "worker_send", "worker_kill"]) expect(names.has(n)).toBe(false);
  });

  it("cannot start a subagent or satisfy a task condition: neither tool exists", () => {
    const names = buildAdvisorTools(advisorCtx()).map((t) => t.name);
    expect(names).not.toContain("subagent_start");
    expect(names.filter((n) => n.startsWith("task_"))).toEqual([]);
    expect(names.filter((n) => n.startsWith("scratch_") || n === "config_read")).toEqual([]);
  });

  it("is the superagent's list plus nothing: the superagent keeps what it had", () => {
    const cfg = loadConfig(makeConfigDir());
    const root = tmp();
    const memory = new Memory(root);
    memory.init();
    const ctx: ToolContext = {
      cfg, memory, ledger: new Ledger(root), matrix: new FakeMatrix(), threadLog: new ThreadLog(tmp()), clock: systemClock, runId: "r", scratchDir: tmp(),
      gh: {} as any, subagents: {} as any, onOwnerReply: () => {},
    };
    expect(buildTools(ctx).map((t) => t.name).sort()).toEqual([...ADVISOR_SEVEN.filter((n) => n !== "repo_read"), ...SUPERAGENT_ONLY].sort());
  });
});

describe("what the advisor's seven can do", () => {
  const tool = (ctx: AdvisorContext, n: string) => buildAdvisorTools(ctx).find((t) => t.name === n)!;
  const call = (ctx: AdvisorContext, n: string, args: any) => tool(ctx, n).execute("id", args) as Promise<any>;

  it("gh only reads", async () => {
    const ctx = advisorCtx();
    await expect(call(ctx, "gh", { action: "comment", repo: "org/repo", number: 1, body: "x" })).rejects.toThrow(/only reads/);
    await expect(call(ctx, "gh", { action: "label", repo: "org/repo", number: 1, label: "x" })).rejects.toThrow(/only reads/);
    await expect(call(ctx, "gh", { action: "open", repo: "org/other" })).rejects.toThrow(/not in this advisor's area/);
  });

  it("matrix_send replies in the asking thread only", async () => {
    const ctx = advisorCtx();
    await call(ctx, "matrix_send", { body: "answer", mentions: ["@a:x"], room: "work", thread: "$elsewhere" });
    expect((ctx.matrix as FakeMatrix).sent).toEqual([{ roomId: "!owner:x", threadRoot: "$t", body: "answer", mentions: ["@a:x"] }]);
    const none = { ...ctx, thread: undefined };
    await expect(call(none, "matrix_send", { body: "x", mentions: [] })).rejects.toThrow(/nothing to reply to/);
  });

  it("memory_write refuses the superagent's kinds", async () => {
    const ctx = advisorCtx();
    for (const kind of ["decision", "verdict", "proposal"]) await expect(call(ctx, "memory_write", { kind, content: "x", name: "n" })).rejects.toThrow(/unknown kind/);
    await call(ctx, "memory_write", { kind: "memory", content: "convention: X" });
    expect(ctx.memory.read("MEMORY.md")).toBe("convention: X");
  });
});
