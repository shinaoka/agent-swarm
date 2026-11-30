import { describe, expect, it } from "vitest";
import { buildLeadTools, buildTools, toolNames, TOOL_TABLE } from "../src/tools/index.js";
import { LeadContext, NotAvailableYet, ToolContext } from "../src/tools/context.js";
import { FakeGh, FakeMatrix, makeConfigDir, tmp } from "./helpers.js";
import { loadConfig } from "../src/config.js";
import { Memory } from "../src/memory.js";
import { ThreadLog } from "../src/matrix/threadlog.js";
import { Ledger } from "../src/ledger/ledger.js";
import { systemClock } from "../src/util.js";

/** The lead's tools, exactly. Adding one here is a design decision, not a refactor. */
const LEAD_TOOLS = [
  "ci_logs", "config_read", "gh", "matrix_read", "matrix_send", "memory_read", "memory_search", "memory_write", "pr_merge", "pr_read",
  "repo_read", "scratch_read", "scratch_write", "subagent_start", "task_add", "task_plan", "task_query", "task_update", "worker_request",
];

/** What a lead has and the superagent does not: reading code and logs, asking for workers, merging. */
const LEAD_ONLY = ["ci_logs", "pr_merge", "pr_read", "repo_read", "worker_request"];

/** What the superagent has and a lead does not: the dispatcher's tools, the only way to start a worker. */
const SUPERAGENT_ONLY = ["worker_kill", "worker_list", "worker_send", "worker_spawn", "worker_tail"];

function leadCtx(o: Partial<LeadContext> = {}): LeadContext & { posted: string[]; ledgerRoot: string; memRoot: string } {
  const cfg = loadConfig(makeConfigDir());
  const memRoot = tmp();
  const memory = new Memory(memRoot);
  memory.init();
  const gh = new FakeGh();
  return {
    cfg, memory, ledger: new Ledger(memRoot), matrix: new FakeMatrix(), threadLog: new ThreadLog(tmp()), clock: systemClock, runId: "r1", thread: "$t", replyRoom: "!owner:x",
    actor: "lead:demo", gh, reader: gh, repos: ["org/repo-a"], upstream: ["org/up"], scratchDir: tmp(),
    subagents: { start: async (a: { role: string }) => `sub-${a.role}` }, onOwnerReply: () => {}, posted: gh.posted, ledgerRoot: memRoot, memRoot, ...o,
  } as any;
}

describe("the lead's tool list", () => {
  it("is exactly the list", () => {
    expect(buildLeadTools(leadCtx()).map((t) => t.name).sort()).toEqual(LEAD_TOOLS);
    expect(toolNames("lead").sort()).toEqual(LEAD_TOOLS);
  });

  it("names the difference from the superagent's: what a lead adds, and what only the superagent has", () => {
    const leadOnly = Object.entries(TOOL_TABLE).filter(([, e]) => e.lead && !e.superagent).map(([n]) => n).sort();
    // If this fails, a tool was added to the lead only: confirm it belongs there, then list it here.
    expect(leadOnly).toEqual(LEAD_ONLY);
    // The superagent's table tools are all the lead's too; what it keeps for itself is the worker_* group.
    expect(Object.entries(TOOL_TABLE).filter(([, e]) => e.superagent && !e.lead)).toEqual([]);
    const names = new Set(buildLeadTools(leadCtx()).map((t) => t.name));
    for (const n of SUPERAGENT_ONLY) expect(names.has(n), `${n} leaked into the lead`).toBe(false);
  });

  it("cannot start a worker: worker_spawn is absent, and worker_request is the only worker tool", () => {
    const names = buildLeadTools(leadCtx()).map((t) => t.name);
    expect(names).not.toContain("worker_spawn");
    expect(names.filter((n) => n.startsWith("worker_"))).toEqual(["worker_request"]);
  });

  it("has no shell and no verdict: nothing runs code, nothing records a review", () => {
    const names = buildLeadTools(leadCtx()).map((t) => t.name);
    expect(names.filter((n) => /shell|bash|exec|run|review|verdict/.test(n))).toEqual([]);
  });

  it("leaves the superagent with what it had", () => {
    const cfg = loadConfig(makeConfigDir());
    const root = tmp();
    const memory = new Memory(root);
    memory.init();
    const ctx: ToolContext = {
      cfg, memory, ledger: new Ledger(root), matrix: new FakeMatrix(), threadLog: new ThreadLog(tmp()), clock: systemClock, runId: "r", scratchDir: tmp(),
      gh: {} as any, subagents: {} as any, onOwnerReply: () => {},
    };
    expect(buildTools(ctx).map((t) => t.name).sort()).toEqual(
      ["config_read", "gh", "matrix_read", "matrix_send", "memory_read", "memory_search", "memory_write", "scratch_read", "scratch_write", "subagent_start", "task_add", "task_plan", "task_query", "task_update"],
    );
  });
});

describe("what the lead's tools can do", () => {
  const call = (ctx: LeadContext, n: string, args: any) => buildLeadTools(ctx).find((t) => t.name === n)!.execute("id", args) as Promise<any>;

  it("reads its own repositories and its upstream; anything else is refused with the reason", async () => {
    const ctx = leadCtx();
    (ctx.gh as FakeGh).prs.set(3, { number: 3 } as any);
    for (const repo of ["org/repo-a", "org/up"]) {
      expect((await call(ctx, "repo_read", { repo, path: "a", ref: "main" })).content[0].text).toBe("file");
      const pr = (await call(ctx, "pr_read", { repo, number: 3 })).content[0].text;
      expect(pr).toContain("CHANGES_REQUESTED");   // review comments and threads
      expect(pr).toContain("diff --git");          // the diff
      expect((await call(ctx, "ci_logs", { repo, number: 3 })).content[0].text).toBe("log");
      expect((await call(ctx, "gh", { action: "pr", repo, number: 3 })).content[0].text).toContain('"number": 3');
    }
    for (const [tool, args] of [["repo_read", { path: "a", ref: "main" }], ["pr_read", { number: 3 }], ["ci_logs", { number: 3 }], ["gh", { action: "open" }]] as const) {
      await expect(call(ctx, tool, { repo: "org/elsewhere", ...args })).rejects.toThrow(/refused: org\/elsewhere is not one of this lead's repositories/);
    }
  });

  it("upstream is read-only: comment, label, subagent and merge are refused", async () => {
    const ctx = leadCtx();
    await expect(call(ctx, "gh", { action: "comment", repo: "org/up", number: 1, body: "x" })).rejects.toThrow(/upstream of this lead and read-only/);
    await expect(call(ctx, "gh", { action: "label", repo: "org/up", number: 1, label: "x" })).rejects.toThrow(/read-only/);
    await expect(call(ctx, "subagent_start", { role: "reviewer", task: "t", repo: "org/up", pr: 1 })).rejects.toThrow(/read-only/);
    await expect(call(ctx, "pr_merge", { repo: "org/up", number: 1 })).rejects.toThrow(/read-only/);
    await expect(call(ctx, "worker_request", { kind: "claude", repo: "org/up", brief: "b" })).rejects.toThrow(/read-only/);
    expect(ctx.posted).toEqual([]);
  });

  it("comments and labels on its own repositories", async () => {
    const ctx = leadCtx();
    await call(ctx, "gh", { action: "comment", repo: "org/repo-a", number: 1, body: "hello" });
    await call(ctx, "gh", { action: "label", repo: "org/repo-a", number: 1, label: "bug" });
    expect(ctx.posted).toEqual(["comment 1: hello", "label 1: bug"]);
    await expect(call(ctx, "gh", { action: "merge", repo: "org/repo-a", number: 1 })).rejects.toThrow(/unknown action/);
    await expect(call(ctx, "subagent_start", { role: "reviewer", task: "t", repo: "org/repo-a", pr: 1 })).resolves.toBeTruthy();
  });

  it("worker_request and pr_merge answer a typed 'not available yet' while unwired, never success", async () => {
    const ctx = leadCtx();
    for (const [tool, args] of [["worker_request", { kind: "claude", repo: "org/repo-a", brief: "b" }], ["pr_merge", { repo: "org/repo-a", number: 1 }]] as const) {
      const e = await call(ctx, tool, args).then(() => undefined, (x) => x);
      expect(e).toBeInstanceOf(NotAvailableYet);
      expect(e).toMatchObject({ code: "not_available_yet", tool });
      expect(e.message).toMatch(/^not available yet: /);
    }
  });

  it("worker_request and pr_merge use their ports once wired", async () => {
    const seen: any[] = [];
    const ctx = leadCtx({ workerRequests: { request: async (a) => { seen.push(a); return "queued"; } }, merges: { merge: async (a) => { seen.push(a); return "merged"; } } });
    expect((await call(ctx, "worker_request", { kind: "claude", repo: "org/repo-a", brief: "b" })).content[0].text).toBe("queued");
    expect((await call(ctx, "pr_merge", { repo: "org/repo-a", number: 5 })).content[0].text).toBe("merged");
    expect(seen).toHaveLength(2);
  });

  it("matrix_send replies in the asking thread only", async () => {
    const ctx = leadCtx();
    await call(ctx, "matrix_send", { body: "answer", mentions: ["@a:x"], room: "work", thread: "$elsewhere" });
    expect((ctx.matrix as FakeMatrix).sent).toEqual([{ roomId: "!owner:x", threadRoot: "$t", body: "answer", mentions: ["@a:x"] }]);
    await expect(call({ ...ctx, thread: undefined }, "matrix_send", { body: "x", mentions: [] })).rejects.toThrow(/nothing to reply to/);
  });

  it("memory_write refuses the superagent's kinds", async () => {
    const ctx = leadCtx();
    for (const kind of ["decision", "verdict", "proposal"]) await expect(call(ctx, "memory_write", { kind, content: "x", name: "n" })).rejects.toThrow(/unknown kind/);
    await call(ctx, "memory_write", { kind: "memory", content: "convention: X" });
    expect(ctx.memory.read("MEMORY.md")).toBe("convention: X");
  });

  it("task tools write the lead's own ledger as the lead, and a step is the lead's unless said otherwise", async () => {
    const ctx = leadCtx();
    await call(ctx, "task_plan", { title: "p", steps: [{ title: "s", done_when: { type: "owner_confirms" } }] });
    const [step] = ctx.ledger.steps();
    expect(step.owner_of_step).toBe("lead:demo");
    expect(ctx.ledger.events().every((e: any) => e.actor === "lead:demo")).toBe(true);
    await expect(call(ctx, "task_update", { step: step.id, to: "done" })).rejects.toThrow();
  });

  it("a lead's approval does not satisfy review_passed", () => {
    const ctx = leadCtx();
    expect(() => ctx.ledger.recordVerdict({ repo: "org/repo-a", pr: 1, head: "h", verdict: "approve", by: "lead:demo", findings: [] }, "lead:demo")).toThrow(/a lead does not review/);
  });
});
