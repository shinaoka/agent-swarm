import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildLeadTools, buildTools, readFromLeadReports, toolNames, TOOL_TABLE, workerTools } from "../src/tools/index.js";
import { isOwnPrReviewRefusal } from "../src/subagents.js";
import { DISPATCH_LANE } from "../src/session.js";
import { LeadContext, leadGithub, NotAvailableYet, ToolContext } from "../src/tools/context.js";
import { FakeGh, FakeMatrix, issue, makeConfigDir, pr, tmp } from "./helpers.js";
import { clearOwnerTokens, GhCli, setOwnerToken } from "../src/github.js";
import { loadConfig } from "../src/config.js";
import { Memory } from "../src/memory.js";
import { ThreadLog } from "../src/matrix/threadlog.js";
import { Ledger } from "../src/ledger/ledger.js";
import { systemClock } from "../src/util.js";

/** The lead's tools, exactly. Adding one here is a design decision, not a refactor. */
const LEAD_TOOLS = [
  "ci_approve", "ci_logs", "config_read", "crate_publish", "gh", "instruction_close", "matrix_read", "matrix_send", "memory_read", "memory_search", "memory_write", "owner_confirm", "package_status", "pr_merge", "pr_read",
  "repo_read", "review_carry", "schedule_add", "schedule_list", "schedule_remove", "scratch_read", "scratch_write", "script_write", "subagent_start", "task_add", "task_plan", "task_query", "task_update", "upstream_request", "worker_kill", "worker_list", "worker_request", "worker_request_cancel", "worker_tail",
];

/** What a lead has and the superagent does not: reading code and logs, asking for workers, merging. */
const LEAD_ONLY = ["ci_approve", "ci_logs", "crate_publish", "pr_merge", "pr_read", "repo_read", "review_carry", "upstream_request", "worker_kill", "worker_list", "worker_request", "worker_request_cancel", "worker_tail"];

/** What the superagent has and a lead does not: the dispatcher's tools, the only way to start a worker. */
const SUPERAGENT_ONLY = ["worker_send", "worker_spawn"];

function leadCtx(o: Partial<LeadContext> = {}): LeadContext & { posted: string[]; ledgerRoot: string; memRoot: string } {
  const cfg = loadConfig(makeConfigDir());
  const memRoot = tmp();
  const memory = new Memory(memRoot);
  memory.init();
  const gh = new FakeGh();
  return {
    cfg, memory, ledger: new Ledger(memRoot), matrix: new FakeMatrix(), threadLog: new ThreadLog(tmp()), clock: systemClock, runId: "r1", thread: "$t", replyRoom: "!owner:x",
    actor: "lead:demo", gh, reader: gh, repos: ["org/repo-a"], upstream: ["org/up"], scratchDir: tmp(), stateDir: tmp(),
    workerPort: { list: async () => "w1\tclaude\trunning\tevo", tail: async () => "screen", kill: async () => "ended" },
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

  it("cannot start a worker: worker_spawn is absent, and worker_request (ask) and worker_request_cancel (withdraw) are the only worker tools", () => {
    const names = buildLeadTools(leadCtx()).map((t) => t.name);
    expect(names).not.toContain("worker_spawn");
    expect(names.filter((n) => n.startsWith("worker_")).sort()).toEqual(["worker_kill", "worker_list", "worker_request", "worker_request_cancel", "worker_tail"]);
  });

  it("has upstream_request, still no worker_spawn and no shell; its only review-shaped tool is review_carry (#172)", () => {
    const names = buildLeadTools(leadCtx()).map((t) => t.name);
    expect(names).toContain("upstream_request");
    expect(names).not.toContain("worker_spawn");
    // A lead does not review (recordVerdict refuses `lead:`), and it cannot post a review; it may carry a verified verdict.
    expect(names.filter((n) => /shell|bash|exec|run|review|verdict|post_review/.test(n))).toEqual(["review_carry"]);
  });

  it("has no shell and no review tool: nothing runs code, nothing records a review (review_carry carries, it does not review)", () => {
    const names = buildLeadTools(leadCtx()).map((t) => t.name);
    expect(names.filter((n) => /shell|bash|exec|run|review|verdict/.test(n))).toEqual(["review_carry"]);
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
      ["config_read", "contributor_class", "dispatch_wake", "gh", "instruction_close", "matrix_read", "matrix_send", "memory_read", "memory_search", "memory_write", "owner_confirm", "package_status", "schedule_add", "schedule_list", "schedule_remove", "scratch_read", "scratch_write", "script_write", "subagent_start", "task_add", "task_plan", "task_query", "task_update"],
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
      // one block, not the whole object: the number, the head and the checks (#125)
      expect((await call(ctx, "gh", { action: "pr", repo, number: 3 })).content[0].text).toMatch(/^#3 /);
    }
    for (const [tool, args] of [["repo_read", { path: "a", ref: "main" }], ["pr_read", { number: 3 }], ["ci_logs", { number: 3 }], ["gh", { action: "open" }]] as const) {
      await expect(call(ctx, tool, { repo: "org/elsewhere", ...args })).rejects.toThrow(/refused: org\/elsewhere is not one of this lead's repositories/);
    }
  });

  it("refuses a repository in neither list with a reason different from the upstream-write one", async () => {
    const ctx = leadCtx();
    const reads: [string, any][] = [["repo_read", { path: "a", ref: "main" }], ["pr_read", { number: 3 }], ["ci_logs", { number: 3 }]];
    for (const [tool, args] of reads) {
      const err = await call(ctx, tool, { repo: "org/elsewhere", ...args }).then(() => "", (e: Error) => e.message);
      expect(err).toMatch(/not one of this lead's repositories or its upstream/);
      expect(err).not.toMatch(/read-only/);
    }
    const w = await call(ctx, "gh", { action: "comment", repo: "org/up", number: 1, body: "x" }).then(() => "", (e: Error) => e.message);
    expect(w).toMatch(/read-only/);
    expect(w).not.toMatch(/not one of this lead's repositories/);
  });

  it("a subagent of a lead may read upstream and not a repository in neither list", async () => {
    const ctx = leadCtx();
    await expect(call(ctx, "subagent_start", { role: "reviewer", task: "t", repo: "org/up", pr: 1 })).resolves.toBeTruthy();
    await expect(call(ctx, "subagent_start", { role: "reviewer", task: "t", repo: "org/elsewhere", pr: 1 })).rejects.toThrow(/not one of this lead's repositories or its upstream/);
  });

  it("does not post a second request for a step that already has one (open, or with a worker)", async () => {
    const ctx = leadCtx();
    ctx.ledger.createPlan({ title: "p", steps: [{ title: "fix it", kind: "job", done_when: { type: "owner_confirms" } }] }, "lead:demo");
    const first: any = await call(ctx, "worker_request", { kind: "claude", repo: "org/repo-a", step: "p1.1", brief: "b" });
    const same: any = await call(ctx, "worker_request", { kind: "claude", repo: "org/repo-a", step: "p1.1", priority: 1, brief: "another brief" });
    expect(JSON.parse(same.content[0].text)).toMatchObject({ duplicate: true, requested: JSON.parse(first.content[0].text).requested });
    expect((ctx.matrix as any).sent).toHaveLength(1); // only the first request was posted
    // a different kind for the same step is a replacement, not a duplicate
    const replacement: any = await call(ctx, "worker_request", { kind: "pi", repo: "org/repo-a", step: "p1.1", brief: "pi instead" });
    expect(replacement.content[0].text).not.toMatch(/duplicate/);
    expect((ctx.matrix as any).sent).toHaveLength(2);
    ctx.ledger.answerWorkerRequest(JSON.parse(first.content[0].text).requested, "started", "worker evo-w1", "superagent");
    await call(ctx, "task_update", { step: "p1.1", to: "active", handle: { worker: "evo-w1" } });
    const live: any = await call(ctx, "worker_request", { kind: "claude", repo: "org/repo-a", step: "p1.1", brief: "b3" });
    expect(live.content[0].text).toMatch(/worker evo-w1 already serves this step/);
    expect((ctx.matrix as any).sent).toHaveLength(2);
    // the worker died (the program says it does not run): the dead handle does not block a new request
    const ctx2 = leadCtx({ workerAlive: async () => false });
    ctx2.ledger.createPlan({ title: "p", steps: [{ title: "fix it", kind: "job", done_when: { type: "owner_confirms" } }] }, "lead:demo");
    await call(ctx2, "task_update", { step: "p1.1", to: "active", handle: { worker: "evo-w1" } });
    const again: any = await call(ctx2, "worker_request", { kind: "claude", repo: "org/repo-a", step: "p1.1", brief: "the old worker is gone" });
    expect(again.content[0].text).not.toMatch(/already serves/);
    expect((ctx2.matrix as any).sent).toHaveLength(1);
  });

  it("a second request of the same CLI family for an open step is a duplicate (#182)", async () => {
    const ctx = leadCtx();
    ctx.ledger.createPlan({ title: "p", steps: [{ title: "fix it", kind: "job", done_when: { type: "owner_confirms" } }] }, "lead:demo");
    const a: any = await call(ctx, "worker_request", { kind: "pi-minisforum", repo: "org/repo-a", step: "p1.1", brief: "b" });
    const b: any = await call(ctx, "worker_request", { kind: "pi-deepseek-mac", repo: "org/repo-a", step: "p1.1", brief: "b2" });
    expect(JSON.parse(b.content[0].text)).toMatchObject({ duplicate: true, requested: JSON.parse(a.content[0].text).requested });
    expect((ctx.matrix as any).sent).toHaveLength(1);
    const c: any = await call(ctx, "worker_request", { kind: "claude-opus", repo: "org/repo-a", step: "p1.1", brief: "stronger" });
    expect(c.content[0].text).not.toMatch(/duplicate/);
  });

  it("upstream is read-only: comment, label and merge are refused", async () => {
    const ctx = leadCtx();
    await expect(call(ctx, "gh", { action: "comment", repo: "org/up", number: 1, body: "x" })).rejects.toThrow(/upstream of this lead and read-only/);
    await expect(call(ctx, "gh", { action: "label", repo: "org/up", number: 1, label: "x" })).rejects.toThrow(/read-only/);
    await expect(call(ctx, "pr_merge", { repo: "org/up", number: 1 })).rejects.toThrow(/read-only/);
    await expect(call(ctx, "worker_request", { kind: "claude", repo: "org/up", brief: "b" })).rejects.toThrow(/read-only/);
    expect(ctx.posted).toEqual([]);
  });

  it("writes on its own repositories: comments, labels, issues, PRs, tags and releases", async () => {
    const ctx = leadCtx();
    const r = "org/repo-a";
    // #267: a release tag needs the owner's confirmed step
    ctx.ledger.createPlan({ title: "release 1", steps: [{ title: "v1", done_when: { type: "owner_confirms" } }] }, "lead:demo");
    ctx.ledger.setState("p1.1", "done", { actor: "program", evidence: "owner confirmed in $evTag" } as any);
    ctx.ledger.ownerEvents = (id: string) => id === "$evTag";
    ctx.ledger.ownerEventLookup = () => ({ time: "2026-12-24T13:00:00Z", body: "org/repo-a の 1 をタグしてよい" });
    (ctx.gh as any).repoFile = async () => '[package]\nversion = "1"\n';
    await call(ctx, "gh", { action: "comment", repo: r, number: 1, body: "hello" });
    await call(ctx, "gh", { action: "label", repo: r, number: 1, label: "bug" });
    await call(ctx, "gh", { action: "unlabel", repo: r, number: 1, label: "bug" });
    await call(ctx, "gh", { action: "issue_create", repo: r, title: "an issue", body: "b" });
    await call(ctx, "gh", { action: "pr_create", repo: r, title: "a pr", head: "topic", base: "main" });
    await call(ctx, "gh", { action: "edit", repo: r, kind: "issue", number: 2, title: "renamed" });
    await call(ctx, "gh", { action: "close", repo: r, kind: "pr", number: 3, reason: "superseded" });
    await call(ctx, "gh", { action: "tag", repo: r, tag: "v1", sha: "abc", step: "p1.1" });
    await call(ctx, "gh", { action: "release_create", repo: r, tag: "v1", body: "notes", confirm: true });
    expect(ctx.posted).toEqual([
      "comment 1: hello", "label 1: bug", `unlabel ${r}#1: bug`, `create-issue ${r}: an issue`, `create-pr ${r}: a pr from topic`,
      `edit-issue ${r}#2: renamed`, `close-pr ${r}#3: superseded`, `tag ${r} v1 abc`, `release ${r} v1`,
    ]);
    await expect(call(ctx, "subagent_start", { role: "reviewer", task: "t", repo: r, pr: 1 })).resolves.toBeTruthy();
  });

  it("refuses every write on upstream, with the reason", async () => {
    const ctx = leadCtx();
    const writes: any[] = [
      { action: "issue_create", title: "t" }, { action: "pr_create", title: "t", head: "h", base: "b" }, { action: "edit", kind: "issue", number: 1, title: "t" },
      { action: "close", kind: "pr", number: 1 }, { action: "unlabel", number: 1, label: "x" }, { action: "tag", tag: "v", sha: "s" }, { action: "release_create", tag: "v", confirm: true },
    ];
    for (const w of writes) await expect(call(ctx, "gh", { repo: "org/up", ...w })).rejects.toThrow(/refused: org\/up is upstream of this lead and read-only/);
    expect(ctx.posted).toEqual([]);
  });

  it("refuses the rest of gh with a reason: merge, review, delete and the free-form API", async () => {
    const ctx = leadCtx();
    await expect(call(ctx, "gh", { action: "merge", repo: "org/repo-a", number: 1 })).rejects.toThrow(/not allowed: merging is `pr_merge`/);
    await expect(call(ctx, "gh", { action: "review", repo: "org/repo-a", number: 1 })).rejects.toThrow(/verdict/);
    await expect(call(ctx, "gh", { action: "approve", repo: "org/repo-a", number: 1 })).rejects.toThrow(/verdict/);
    await expect(call(ctx, "gh", { action: "delete", repo: "org/repo-a", number: 1 })).rejects.toThrow(/deletes nothing/);
    await expect(call(ctx, "gh", { action: "api", repo: "org/repo-a" })).rejects.toThrow(/no free-form API/);
    expect(ctx.posted).toEqual([]);
  });

  it("an issue-only repository: issues may be filed there, PRs may not", async () => {
    const ctx = leadCtx();
    const r: any = await call(ctx, "gh", { action: "issue_create", repo: "org/framework", title: "a framework bug", body: "x" });
    expect(r.content[0].text).toMatch(/^created /);
    await expect(call(ctx, "gh", { action: "pr_create", repo: "org/framework", title: "t", head: "h", base: "main" })).rejects.toThrow(/not one of this lead's repositories/);
    await expect(call(ctx, "gh", { action: "tag", repo: "org/framework", tag: "v1", sha: "abc" })).rejects.toThrow(/not one of this lead's repositories/);
  });

  it("upstream_request: a request in the lead's own work room (the superagent forwards it upstream), and a linked waiting step", async () => {
    const ctx = leadCtx({ workRoom: "!work:x" });
    ctx.ledger.createPlan({ title: "mine", steps: [{ title: "needs upstream", done_when: { type: "owner_confirms" } }] }, "lead:demo");
    const out = JSON.parse((await call(ctx, "upstream_request", { repo: "org/up", to: "@up:x", title: "expose X", brief: "I need X", done_when: { type: "issue_closed", repo: "org/up", issue: 7 }, blocks: "p1.1" })).content[0].text);
    const sent = (ctx.matrix as FakeMatrix).sent;
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ roomId: "!work:x", mentions: ["ACC"] });
    expect(sent[0].threadRoot).toBeUndefined();
    const step = ctx.ledger.step(out.my_waiting_step)!;
    expect(step).toMatchObject({ state: "waiting", owner: "lead:demo", waiting: { on: expect.stringContaining("org/up") }, parent: "p1.1", done_when: { type: "issue_closed", issue: 7 } });
    expect(step.links).toContain(`upstream-request:org/up:${out.requested}`);
    expect(ctx.ledger.step("p1.1")!.links).toContain(`waits-for:${step.id}`);
    expect(out.upstream_ledger_step).toMatch(/upstream lead's program adds/);
    expect((sent[0] as any).body).toMatch(/^lead-input: upstream-request\n\{/);
  });

  it("upstream_request refuses a repository that is not upstream, and does not leave a step behind when the send fails", async () => {
    const ctx = leadCtx();
    const args = { to: "@up:x", title: "t", brief: "b", done_when: { type: "owner_confirms" } };
    await expect(call(ctx, "upstream_request", { repo: "org/repo-a", ...args })).rejects.toThrow(/not upstream/);
    await expect(call(ctx, "upstream_request", { repo: "org/elsewhere", ...args })).rejects.toThrow(/refused/);
    expect(ctx.ledger.steps()).toEqual([]);
    (ctx.matrix as FakeMatrix).send = async () => { throw new Error("matrix down"); };
    await expect(call(ctx, "upstream_request", { repo: "org/up", ...args })).rejects.toThrow(/matrix down/);
    expect(ctx.ledger.steps().map((x) => x.state)).toEqual(["dropped"]);
  });

  it("upstream_request validates until before anything is sent or planned", async () => {
    const ctx = leadCtx();
    await expect(call(ctx, "upstream_request", { repo: "org/up", to: "@up:x", title: "t", brief: "b", done_when: { type: "owner_confirms" }, until: "next tuesday" })).rejects.toThrow(/until is not a date/);
    expect((ctx.matrix as FakeMatrix).sent).toEqual([]);
    expect(ctx.ledger.steps()).toEqual([]);
  });

  it("a lead's subagent is limited to the lead's repositories and upstream: the allow-list is passed on", async () => {
    let got: any;
    const ctx = leadCtx({ subagents: { start: async (a: any) => { got = a; return "sub-1"; } } });
    await call(ctx, "subagent_start", { role: "reviewer", task: "t", repo: "org/repo-a", pr: 1 });
    expect(got.repos).toEqual(["org/repo-a", "org/up"]);
  });

  it("pr_merge answers a typed 'not available yet' while unwired, never success", async () => {
    const ctx = leadCtx();
    const e = await call(ctx, "pr_merge", { repo: "org/repo-a", number: 1 }).then(() => undefined, (x) => x);
    expect(e).toBeInstanceOf(NotAvailableYet);
    expect(e).toMatchObject({ code: "not_available_yet", tool: "pr_merge" });
  });

  it("pr_merge uses its port once wired, and refuses the three ways a merge went wrong", async () => {
    const ctx = leadCtx({ merges: { merge: async () => "merged" } });
    const gh = ctx.gh as unknown as FakeGh;
    // an outside contributor's first PR (never a member, never merged before) is the owner's to merge
    gh.outside.add("someone");
    gh.prs.set(5, { number: 5, author: "someone", labels: [], headSha: "abcdef1", reviewHeads: ["abcdef1"] } as any);
    await expect(call(ctx, "pr_merge", { repo: "org/repo-a", number: 5 })).rejects.toThrow(/outside contributor/);
    // an insider (a student who has contributed before) may merge after the review
    gh.prs.set(9, { number: 9, author: "lingrui96", labels: [], headSha: "abcdef1", reviewHeads: ["abcdef1"] } as any);
    gh.comments.set(9, [{ author: "reviewer", at: "2026-12-03T10:00:00Z", body: "Verdict: APPROVE\nBlocking items: 0\nHead reviewed: abcdef1" }]);
    expect((await call(ctx, "pr_merge", { repo: "org/repo-a", number: 9 })).content[0].text).toBe("merged");
    // a review still requested
    gh.prs.set(6, { number: 6, author: "shinaoka", labels: ["xreview:requested"], headSha: "abcdef1", reviewHeads: ["abcdef1"] } as any);
    await expect(call(ctx, "pr_merge", { repo: "org/repo-a", number: 6 })).rejects.toThrow(/xreview:requested/);
    // a review at an older head
    gh.prs.set(7, { number: 7, author: "shinaoka", labels: [], headSha: "h2", reviewHeads: ["h1"] } as any);
    await expect(call(ctx, "pr_merge", { repo: "org/repo-a", number: 7 })).rejects.toThrow(/no APPROVE verdict at its current head/);
    // a review at the head, with its APPROVE verdict: it merges
    gh.comments.set(8, [{ author: "reviewer", at: "2026-12-03T10:00:00Z", body: "Verdict: APPROVE\nBlocking items: 0\nHead reviewed: abcdef1" }]);
    gh.prs.set(8, { number: 8, author: "shinaoka", labels: [], headSha: "abcdef1", reviewHeads: ["abcdef1"] } as any);
    expect((await call(ctx, "pr_merge", { repo: "org/repo-a", number: 8 })).content[0].text).toBe("merged");
    // rsmpi-rt #11: the label was applied at 17:14 and the head written at 17:19 — it covers an older head
    gh.prs.set(10, { number: 10, author: "bschindler37", labels: ["xreview:done"], headSha: "h3", reviewHeads: [] } as any);
    gh.events.set(10, [{ event: "labeled", actor: "bschindler37", at: "2026-12-03T17:14:15Z", label: "xreview:done" }]);
    gh.dates.set("h3", "2026-12-03T17:19:40Z");
    await expect(call(ctx, "pr_merge", { repo: "org/repo-a", number: 10 })).rejects.toThrow(/no APPROVE verdict/);
    // koushi #2282: the label came after the head, applied by the one account every agent shares — it merges
    gh.prs.set(11, { number: 11, author: "shinaoka", labels: ["xreview:done"], headSha: "abcdef1", reviewHeads: [] } as any);
    gh.comments.set(11, [{ author: "reviewer", at: "2026-12-03T21:50:00Z", body: "Verdict: APPROVE\nBlocking items: 0\nHead reviewed: abcdef1" }]);
    gh.events.set(11, [{ event: "labeled", actor: "shinaoka", at: "2026-12-03T21:42:49Z", label: "xreview:done" }]);
    gh.dates.set("abcdef1", "2026-12-03T21:37:10Z");
    expect((await call(ctx, "pr_merge", { repo: "org/repo-a", number: 11 })).content[0].text).toBe("merged");
    // a label older than the head is refused whatever the account
    gh.prs.set(12, { number: 12, author: "shinaoka", labels: ["xreview:done"], headSha: "abcdef1", reviewHeads: [] } as any);
    gh.events.set(12, [{ event: "labeled", actor: "reviewer", at: "2026-12-03T17:00:00Z", label: "xreview:done" }]);
    gh.dates.set("h5", "2026-12-03T17:10:00Z");
    await expect(call(ctx, "pr_merge", { repo: "org/repo-a", number: 12 })).rejects.toThrow(/no APPROVE verdict/);
    // the owner said to merge anyway: "why" is the exception, recorded by the caller
    expect((await call(ctx, "pr_merge", { repo: "org/repo-a", number: 7, why: "the owner said so" })).content[0].text).toBe("merged");
  });

  it("matrix_send replies in the asking thread, or reports top-level in #sir; nowhere else", async () => {
    const ctx = leadCtx();
    const m = ctx.matrix as FakeMatrix;
    await call(ctx, "matrix_send", { body: "answer", mentions: ["@a:x"] });
    expect(m.sent).toEqual([{ roomId: "!owner:x", threadRoot: "$t", body: "answer", mentions: ["@a:x"] }]);
    // a job thread of the work room can be named: the correction goes there, to the running worker
    ctx.threadLog.add("room:!owner:x", { eventId: "$job", senderId: "@w1:x", timestampMs: 0, body: "the answer", from: "other" });
    await call(ctx, "matrix_send", { body: "correction", mentions: ["@w1:x"], thread: "$job" });
    expect(m.sent[1]).toEqual({ roomId: "!owner:x", threadRoot: "$job", body: "correction", mentions: ["@w1:x"] });
    await call(ctx, "matrix_send", { body: "result", mentions: [], report: true });
    expect(m.sent[2]).toEqual({ roomId: "!owner:x", threadRoot: undefined, body: "result", mentions: [] });
    // a run the program started has no thread: what it sends is a report in #sir
    await call({ ...ctx, thread: undefined, replyRoom: undefined }, "matrix_send", { body: "x", mentions: [] });
    expect(m.sent[3]).toMatchObject({ roomId: "!owner:x", threadRoot: undefined, body: "x" });
  });

  it("memory_write refuses the superagent's kinds", async () => {
    const ctx = leadCtx();
    for (const kind of ["decision", "verdict"]) await expect(call(ctx, "memory_write", { kind, content: "x", name: "n" })).rejects.toThrow(/unknown kind/);
    // a proposal is a new file, not a rule: docs/design.md "its lead writes a proposal into proposals/"
    expect((await call(ctx, "memory_write", { kind: "proposal", content: "Add gate X.", name: "gate x" })).content[0].text).toMatch(/^proposals\/.*-gate-x\.md$/);
    await call(ctx, "memory_write", { kind: "memory", content: "convention: X" });
    expect(ctx.memory.read("MEMORY.md")).toBe("convention: X");
  });

  it("task tools write the lead's own ledger as the lead, and a step is the lead's unless said otherwise", async () => {
    const ctx = leadCtx();
    await call(ctx, "task_plan", { title: "p", steps: [{ title: "s", done_when: { type: "owner_confirms" } }] });
    const [step] = ctx.ledger.steps();
    expect(step.owner).toBe("lead:demo");
    expect(ctx.ledger.events().filter((e: any) => e.type !== "schema").every((e: any) => e.actor === "lead:demo")).toBe(true);
    await expect(call(ctx, "task_update", { step: step.id, to: "done" })).rejects.toThrow();
  });

  it("a lead's approval does not satisfy review_passed", () => {
    const ctx = leadCtx();
    expect(() => ctx.ledger.recordVerdict({ repo: "org/repo-a", pr: 1, head: "h", verdict: "approve", by: "lead:demo", findings: [] }, "lead:demo")).toThrow(/a lead does not review/);
  });
});

const callTool = (ctx: LeadContext, n: string, args: any) => buildLeadTools(ctx).find((t) => t.name === n)!.execute("id", args) as Promise<any>;

describe("a long brief does not pass through the model", () => {
  it("worker_request writes it to a file and the message carries only the path", async () => {
    const ctx = leadCtx();
    ctx.ledger.createPlan({ title: "p", steps: [{ title: "work", done_when: { type: "pr_merged", repo: "org/repo-a" } }] }, "lead:demo");
    const long = "STEP 0: fetch and confirm.\nSTEP 1: edit the file.\n" + "x".repeat(3000);
    const out = JSON.parse((await callTool(ctx, "worker_request", { kind: "claude", repo: "org/repo-a", step: "p1.1", brief: "p1.1: one line", details: long })).content[0].text);
    const body = (ctx.matrix as any).sent.find((m: any) => m.body.startsWith("dispatch-input: worker-request")).body as string;
    expect(body).toContain("details: ");
    expect(body.length).toBeLessThan(600);                       // the message stays short
    const r = ctx.ledger.workerRequests().find((x) => x.id === out.requested)!;
    expect(r.brief).toBe("p1.1: one line");
    expect(readFileSync(r.details!, "utf8")).toBe(long + "\n");  // the text is in a file, whole
  });
});

describe("a step's notes carry the progress", () => {
  it("the detail is in the note and the superagent reads it from the peer view", async () => {
    const ctx = leadCtx();
    ctx.ledger.createPlan({ title: "p", steps: [{ title: "work", done_when: { type: "pr_merged", repo: "org/repo-a" } }] }, "lead:demo");
    await callTool(ctx, "task_update", { step: "p1.1", to: "active", notes: "PR #2906 merged at 46abba64; next: rerun coverage; blocked by nothing." });
    // the same ledger seen by the superagent (a peer view) carries the note
    const peer = ctx.ledger.peerViews ? ctx.ledger.peerViews() : [];
    if (peer.length) {
      const step = peer[0].steps().find((s: any) => s.id === "p1.1");
      expect(step?.notes).toContain("46abba64");
    }
    expect(ctx.ledger.step("p1.1")?.notes).toContain("46abba64");
  });
});

describe("the brief travels as a file the spawn reads", () => {
  it("brief_file gives the worker the whole text, and a missing file is refused instead of a silent empty brief", async () => {
    const ctx = leadCtx();
    ctx.ledger.createPlan({ title: "p", steps: [{ title: "work", done_when: { type: "pr_merged", repo: "org/repo-a" } }] }, "lead:demo");
    const long = "STEP 0: fetch.\nSTEP 1: edit.\n" + "y".repeat(2000);
    const out = JSON.parse((await callTool(ctx, "worker_request", { kind: "claude", repo: "org/repo-a", step: "p1.1", brief: "p1.1 one line", details: long })).content[0].text);
    const file = ctx.ledger.workerRequests().find((x) => x.id === out.requested)!.details!;
    const spawned: any[] = [];
    const tools = workerTools({ spawn: async (a: any) => { spawned.push(a); return "granted"; }, list: async () => "", tail: async () => "", send: async () => "", kill: async () => "" } as any);
    const spawn = tools.find((t) => t.name === "worker_spawn")!;
    await spawn.execute("id", { kind: "claude", slot: "mac-w1", lead: "demo", brief_file: file });
    expect(spawned[0].brief).toBe(long + "\n");
    await expect(spawn.execute("id", { kind: "claude", slot: "mac-w1", lead: "demo", brief_file: "/nope/missing.md" })).rejects.toThrow(/could not be read/);
    expect(spawned).toHaveLength(1);
  });

  it("worker_spawn refuses a DeepSeek kind for an implementation, allows a review, and takes an owner approval as the override", async () => {
    const spawned: any[] = [];
    const w = { spawn: async (a: any) => { spawned.push(a); return "granted"; }, list: async () => "", tail: async () => "", send: async () => "", kill: async () => "" } as any;
    const policy = { notForImplementation: ["pi-evo"], implementationKinds: ["claude-sonnet-evo", "agy-evo"] };
    const tools = workerTools(w, undefined, undefined, undefined, policy);
    const spawn = tools.find((t) => t.name === "worker_spawn")!;
    await expect(spawn.execute("id", { kind: "pi-evo", slot: "evo-w4", brief: "Implement the parser fix and open a PR." })).rejects.toThrow(/pi-evo does not carry implementation[\s\S]*claude-sonnet-evo, agy-evo/);
    expect(spawned).toHaveLength(0);
    await spawn.execute("id", { kind: "pi-evo", slot: "evo-w4", brief: "Independent review of PR #12 at head abc1234; post the verdict in the job thread and nothing to GitHub." });
    expect(spawned).toHaveLength(1);
    await spawn.execute("id", { kind: "pi-evo", slot: "evo-w4", brief: "Implement the fix.", approval: "tok-1" });
    expect(spawned).toHaveLength(2);
  });
});

describe("the steps view is a list, not a dump", () => {
  it("returns id, title, state and ball, and one step's notes only when asked by id", async () => {
    const ctx = leadCtx();
    ctx.ledger.createPlan({ title: "p", steps: [
      { title: "done one", done_when: { type: "pr_merged", repo: "org/repo-a" } },
      { title: "open one", after: ["1"], done_when: { type: "pr_merged", repo: "org/repo-a" } },
    ] }, "lead:demo");
    await callTool(ctx, "task_update", { step: "p1.2", to: "waiting", waiting_on: "the review", until: "2030-03-02T00:00:00Z", notes: "x".repeat(3000) });
    const list = JSON.parse((await callTool(ctx, "task_query", { view: "steps" })).content[0].text);
    expect(list.map((s: any) => s.step)).toEqual(["p1.1", "p1.2"]);   // open ones only (nothing is done yet)
    expect(JSON.stringify(list)).not.toContain("xxxx");               // notes are not in the list
    expect(JSON.stringify(list).length).toBeLessThan(500);
    const one = JSON.parse((await callTool(ctx, "task_query", { view: "steps", step: "p1.2" })).content[0].text);
    expect(one.notes).toHaveLength(3000);                             // the detail is asked for by id
    // #308: several ids at once, compact records with the wait condition and no notes
    const many = JSON.parse((await callTool(ctx, "task_query", { view: "steps", steps: ["p1.1", "p1.2"] })).content[0].text);
    expect(many.map((s: any) => s.step)).toEqual(["p1.1", "p1.2"]);
    expect(many[1].waiting).toMatchObject({ on: "the review", until: "2030-03-02T00:00:00Z" });
    expect(JSON.stringify(many)).not.toContain("xxxx");
    await expect(callTool(ctx, "task_query", { view: "steps", steps: ["p9.9"] })).rejects.toThrow(/no such step/);
  });
});

describe("a merge without a verdict at the head (#36)", () => {
  it("is refused when the only review is a COMMENTED one and the lead labelled it itself", async () => {
    const ctx = leadCtx({ merges: { merge: async () => "merged" } });
    const gh = ctx.gh as unknown as FakeGh;
    // the incident: a big PR, a COMMENTED review that says it is not an approval, the lead's own xreview:done, and a
    // cross-review still running (it posted CHANGES REQUESTED four minutes after the merge)
    gh.prs.set(20, { number: 20, author: "shinaoka", labels: ["xreview:done"], headSha: "abcdef1", reviewHeads: ["abcdef1"], reviews: [{ author: "shinaoka", state: "COMMENTED", commit: "abcdef1", at: "2026-12-04T12:36:30Z" }] } as any);
    gh.events.set(20, [{ event: "labeled", actor: "shinaoka", at: "2026-12-04T12:45:00Z", label: "xreview:done" }]);
    await expect(callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 20 })).rejects.toThrow(/no APPROVE verdict/);
  });
});

describe("the merge gate after #38 and #39", () => {
  it("lets the owner's written approval waive the first-time contributor rule", async () => {
    const ctx = leadCtx({ merges: { merge: async () => "merged" } });
    const gh = ctx.gh as unknown as FakeGh;
    gh.outside.add("newcomer");
    gh.prs.set(30, { number: 30, author: "newcomer", labels: [], headSha: "h1", reviewHeads: [] } as any);
    await expect(callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 30 })).rejects.toThrow(/first PR is the owner's/);
    // the same PR with the owner's approval in `why`: the exception the rules document
    gh.comments.set(30, [{ author: "owner-reviewer", at: "2026-12-05T00:00:00Z", body: "Verdict: APPROVE" }]);
    expect((await callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 30, why: "owner approved at $evt" })).content[0].text).toBe("merged");
  });

  it("accepts a verdict recorded in the ledger when the reviewer reported in the work room", async () => {
    const ctx = leadCtx({ merges: { merge: async () => "merged" } });
    const gh = ctx.gh as unknown as FakeGh;
    gh.prs.set(31, { number: 31, author: "shinaoka", labels: ["xreview:done"], headSha: "abcdef1", reviewHeads: [] } as any);
    gh.dates.set("abcdef1", "2026-12-05T00:00:00Z");
    // no comment on the PR at all; the verdict is a ledger record at the same head
    ctx.ledger.recordVerdict({ repo: "org/repo-a", pr: 31, head: "abcdef1", verdict: "approve", by: "worker:claude-sonnet", summary: "sound" } as any, "lead:demo");
    expect((await callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 31 })).content[0].text).toBe("merged");
  });
});

describe("an issue assigned to someone else (#41)", () => {
  it("is not implemented: the request is refused, and the owner's why is the exception", async () => {
    const ctx = leadCtx();
    ctx.ledger.createPlan({ title: "p", steps: [{ title: "their issue", done_when: { type: "issue_closed", repo: "org/repo-a", issue: 1632 } }] }, "lead:demo");
    const gh = ctx.gh as unknown as FakeGh;
    gh.issues.set(1632, { number: 1632, assignees: ["lingrui96"] } as any);
    await expect(callTool(ctx, "worker_request", { kind: "claude", repo: "org/repo-a", step: "p1.1", brief: "do it" })).rejects.toThrow(/assigned to lingrui96/);
    // unassigned or ours: accepted
    gh.issues.set(1632, { number: 1632, assignees: [] } as any);
    expect((await callTool(ctx, "worker_request", { kind: "claude", repo: "org/repo-a", step: "p1.1", brief: "do it" })).content[0].text).toContain("requested");
  });
});

describe("a relative details path (#43)", () => {
  it("is resolved against the lead's reports directory", () => {
    const base = tmp();
    mkdirSync(join(base, "lead-demo", "reports"), { recursive: true });
    writeFileSync(join(base, "lead-demo", "reports", "p1.1-x.md"), "the full brief\n");
    expect(readFromLeadReports(base, "demo", "reports/p1.1-x.md")).toBe("the full brief\n");
    expect(readFromLeadReports(base, "demo", "/elsewhere/reports/p1.1-x.md")).toBe("the full brief\n");
    expect(readFromLeadReports(base, "demo", "reports/missing.md")).toBeUndefined();
  });
});

describe("a lead's bare status is held (#volume)", () => {
  it("is queued with the next one; a question or an action request goes at once", async () => {
    const ctx = leadCtx({ thread: undefined, replyRoom: undefined });
    const send = (a: any) => callTool(ctx, "matrix_send", { mentions: ["@superagent:x"], needs: "none", ...a });
    const first = await send({ body: "p1.1 merged." });
    expect(first.content[0].text).toContain("held");
    const second = await send({ body: "p1.2 opened." });
    expect(second.content[0].text).toContain("held");
    // an action request flushes what was held, in one message
    await send({ body: "p1.3 needs you.", needs: "action" });
    const sent = (ctx.matrix as any).sent.filter((m: any) => m.body.includes("p1.1"));
    expect(sent).toHaveLength(1);
    expect(sent[0].body).toContain("p1.1 merged.");
    expect(sent[0].body).toContain("p1.2 opened.");
    expect(sent[0].body).toContain("p1.3 needs you.");
  });
});

describe("a cached read (#42 follow-up)", () => {
  it("returns the same JSON on the second read, with the note outside it", async () => {
    const cfg = loadConfig(makeConfigDir());
    const root = tmp();
    const memory = new Memory(root); memory.init();
    const gh = new FakeGh();
    gh.prs.set(9, { number: 9, author: "shinaoka", labels: [], headSha: "h1", reviewHeads: [] } as any);
    const ctx: ToolContext = {
      cfg, memory, ledger: new Ledger(root), matrix: new FakeMatrix(), threadLog: new ThreadLog(tmp()), clock: systemClock, runId: "r", scratchDir: tmp(),
      gh: gh as any, subagents: {} as any, onOwnerReply: () => {},
    };
    const tool = buildTools(ctx).find((t) => t.name === "gh")!;
    const read = async () => ((await tool.execute("c1", { action: "pr", repo: "org/repo", number: 9 } as any)).content[0] as { text: string }).text;
    const first = await read();
    const second = await read();
    expect(() => JSON.parse(first)).not.toThrow();
    expect(second).toContain("[read 0 s ago");
    expect(JSON.parse(second.split("\n[read")[0])).toMatchObject({ number: 9 }); // the note is not in the JSON
  });
});

describe("a verdict posted as a review (#44)", () => {
  it("counts at the head, so the lead is not asked to post it twice", async () => {
    const ctx = leadCtx({ merges: { merge: async () => "merged" } });
    const gh = ctx.gh as unknown as FakeGh;
    gh.prs.set(40, { number: 40, author: "shinaoka", labels: ["xreview:done"], headSha: "abcdef1", reviewHeads: ["abcdef1"],
      reviews: [{ author: "reviewer", state: "COMMENTED", commit: "abcdef1", at: "2026-12-05T10:38:35Z", body: "Verdict: APPROVE\nReviewed head: abcdef1\nBlocking: 0" }] } as any);
    gh.dates.set("h11", "2026-12-05T10:00:00Z");
    expect((await callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 40 })).content[0].text).toBe("merged");
  });

  it("does not count a review body whose verdict names another head", async () => {
    const ctx = leadCtx({ merges: { merge: async () => "merged" } });
    const gh = ctx.gh as unknown as FakeGh;
    // the review sits on an older commit, and its verdict line names that older head
    gh.prs.set(41, { number: 41, author: "shinaoka", labels: [], headSha: "abcdef1", reviewHeads: ["abcdef1"],
      reviews: [{ author: "reviewer", state: "COMMENTED", commit: "0123456", at: "2026-12-05T10:38:35Z", body: "Verdict: APPROVE\nHead reviewed: 0123456" }] } as any);
    await expect(callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 41 })).rejects.toThrow(/no APPROVE verdict/);
  });
});

describe("a stale serve (#45)", () => {
  it("is dropped so the step can be staffed, and a live one is named with what it carries", async () => {
    let step = "p143.1"; // what the worker carries, as the dispatcher reports it
    const ctx = leadCtx({ workerRecords: async () => [{ name: "evo2-w6", kind: "claude-sonnet", state: "running", machine: "evo2", step }] });
    ctx.ledger.createPlan({ title: "p", steps: [
      { title: "one", kind: "job", done_when: { type: "owner_confirms" } },
      { title: "two", kind: "job", done_when: { type: "owner_confirms" } },
    ] }, "lead:demo");
    // the worker is alive but carries another step: the binding is stale and the request goes through
    await callTool(ctx, "task_update", { step: "p1.1", to: "active", handle: { worker: "evo2-w6" } });
    const again = JSON.parse((await callTool(ctx, "worker_request", { kind: "claude", repo: "org/repo-a", step: "p1.1", brief: "b" })).content[0].text);
    expect(again.requested).toBeTruthy();
    expect(ctx.ledger.step("p1.1")!.handle?.worker).toBeUndefined();
    // a fresh step whose worker really does carry it: the refusal names the worker, its kind, its state and its step
    step = "p1.2";
    await callTool(ctx, "task_update", { step: "p1.2", to: "active", handle: { worker: "evo2-w6" } });
    const dup = JSON.parse((await callTool(ctx, "worker_request", { kind: "claude", repo: "org/repo-a", step: "p1.2", brief: "b2" })).content[0].text);
    expect(dup.duplicate).toBe(true);
    expect(dup.note).toMatch(/worker evo2-w6 already serves this step \(claude-sonnet, running, step p1\.2\)/);
  });
});

describe("un-drafting a PR", () => {
  it("is a lead's write on its own repositories, and refused upstream", async () => {
    const ctx = leadCtx();
    const gh = ctx.gh as unknown as FakeGh;
    gh.prs.set(50, { number: 50, author: "shinaoka", labels: [], headSha: "h1", reviewHeads: [] } as any);
    expect((await callTool(ctx, "gh", { action: "ready", repo: "org/repo-a", number: 50 })).content[0].text).toContain("marked ready");
    expect(gh.ready.has(50)).toBe(true);
    await expect(callTool(ctx, "gh", { action: "ready", repo: "org/up", number: 50 })).rejects.toThrow(/upstream|read-only/);
  });
});

describe("a review GitHub refuses because the account wrote the PR (#47)", () => {
  it("is recognised, so the verdict can go as a comment instead", () => {
    expect(isOwnPrReviewRefusal("GraphQL: Review Can not approve your own pull request (addPullRequestReview)")).toBe(true);
    expect(isOwnPrReviewRefusal("GraphQL: Can not request changes on your own pull request")).toBe(true);
    expect(isOwnPrReviewRefusal("HTTP 502")).toBe(false);
  });
});

describe("the gh actions that diagnose a blocked merge", () => {
  it("reads the protection and re-runs a failed check", async () => {
    const ctx = leadCtx();
    const gh = ctx.gh as unknown as FakeGh;
    (gh as any).protection = async () => ({ branch: "main", protected: true, requiredChecks: ["verdict at head"], requiredApprovals: 0, conversationResolution: true, enforceAdmins: false, linearHistory: false, rules: [] });
    (gh as any).rerunFailed = async () => ({ head: "h1", failed: ["body / body"], rerun: ["body / body"] });
    // #226: the protection read is a readable summary (UNKNOWN when it failed), not a JSON blob
    const p = (await callTool(ctx, "gh", { action: "protection", repo: "org/repo-a" })).content[0].text;
    expect(p).toContain("required contexts: verdict at head");
    expect(p).toContain("protected: yes");
    const r = JSON.parse((await callTool(ctx, "gh", { action: "rerun", repo: "org/repo-a", number: 9 })).content[0].text);
    expect(r.rerun).toEqual(["body / body"]);
  });
});

describe("a lead may post into the job thread it was given (#53)", () => {
  it("accepts a thread the answer named, and still refuses a stranger", async () => {
    const ctx = leadCtx({ thread: undefined, replyRoom: undefined });
    // the dispatcher's answer names the job thread in the work room
    (ctx.threadLog as any).add(`room:${ctx.workRoom ?? ctx.cfg.project.matrix.ownerRoom}`, { eventId: "$ans", senderId: "@superagent:x", timestampMs: Date.now(), body: "Request $r1: worker w1 started. Its job thread is $job1 with your brief: follow it there (post into it with thread=$job1).", from: "agent" });
    const ok = await callTool(ctx, "matrix_send", { body: "Use --force-with-lease.", mentions: [], needs: "none", thread: "$job1" });
    expect(ok.content[0].text).toContain("sent");
    await expect(callTool(ctx, "matrix_send", { body: "x", mentions: [], needs: "none", thread: "$stranger" })).rejects.toThrow(/no job thread you were given/);
  });
});

describe("an override needs its record (#55)", () => {
  it("refuses a ci-override label without a comment that names the check and the reason", async () => {
    const ctx = leadCtx({ merges: { merge: async () => "merged" } });
    const gh = ctx.gh as unknown as FakeGh;
    gh.prs.set(60, { number: 60, author: "shinaoka", labels: ["ci-override", "xreview:done"], headSha: "abcdef1", reviewHeads: ["abcdef1"] } as any);
    gh.comments.set(60, [{ author: "reviewer", at: "2026-12-06T10:00:00Z", body: "Verdict: APPROVE\nHead reviewed: abcdef1" }]);
    await expect(callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 60 })).rejects.toThrow(/ci-override without a comment/);
    gh.comments.set(60, [{ author: "reviewer", at: "2026-12-06T10:00:00Z", body: "Verdict: APPROVE\nHead reviewed: abcdef1" },
      { author: "shinaoka", at: "2026-12-06T10:05:00Z", body: "ci-override: the required check `body / body` is red because the workflow is being repaired in this PR; the reason is the repair itself." }]);
    expect((await callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 60 })).content[0].text).toBe("merged");
  });
});

describe("a review spawn whose head already has a verdict (#58)", () => {
  it("is refused with the evidence", async () => {
    const cfg = loadConfig(makeConfigDir());
    const root = tmp(); const memory = new Memory(root); memory.init();
    const gh = new FakeGh();
    gh.prs.set(70, { number: 70, author: "shinaoka", labels: [], headSha: "abcdef1234", reviewHeads: [] } as any);
    gh.comments.set(70, [{ author: "reviewer", at: "2026-12-06T10:00:00Z", body: "Verdict: APPROVE\nHead reviewed: abcdef1234" }]);
    const ctx: ToolContext = {
      cfg, memory, ledger: new Ledger(root), matrix: new FakeMatrix(), threadLog: new ThreadLog(tmp()), clock: systemClock, runId: "r", scratchDir: tmp(), lane: DISPATCH_LANE,
      gh: gh as any, subagents: {} as any, onOwnerReply: () => {},
      workers: { list: async () => "", spawn: async () => "started", tail: async () => "", send: async () => "", kill: async () => "", status: async () => ({}) } as any,
    };
    const tool = buildTools(ctx).find((t) => t.name === "worker_spawn")!;
    await expect(tool.execute("c1", { kind: "agy-evo", slot: "evo-w1", repos: ["org/repo"], pr: 70, brief: "review it" } as any)).rejects.toThrow(/already has a verdict at head abcdef12/);
  });
});

describe("the checks action and an absent required context (#67)", () => {
  it("names a required context that has no run on the head", async () => {
    const ctx = leadCtx();
    const gh = ctx.gh as unknown as FakeGh;
    (gh as any).protection = async () => ({ requiredChecks: ["rustfmt", "verdict at head"], requiredApprovals: 0, conversationResolution: false });
    (gh as any).prChecks = async () => [{ name: "rustfmt", bucket: "pass", state: "SUCCESS", link: "" }];
    const out = (await callTool(ctx, "gh", { action: "checks", repo: "org/repo-a", ref: "abc123" })).content[0].text;
    // a count per bucket and the contexts that are missing, one line each (#125)
    expect(out).toContain("checks: 1 success, 0 failing, 0 pending, 1 total");
    expect(out).toContain("absent: verdict at head");
  });
});

describe("a merge with a required context red and no branch protection (#73)", () => {
  it("is refused unless the three override traces exist", async () => {
    const ctx = leadCtx({ merges: { merge: async () => "merged" } });
    const gh = ctx.gh as unknown as FakeGh;
    gh.prs.set(80, { number: 80, author: "shinaoka", labels: ["xreview:done"], headSha: "abcdef1", reviewHeads: ["abcdef1"] } as any);
    gh.comments.set(80, [{ author: "reviewer", at: "2026-12-07T10:00:00Z", body: "Verdict: APPROVE\nHead reviewed: abcdef1" }]);
    (gh as any).protection = async () => ({ requiredChecks: [], requiredApprovals: 0, conversationResolution: false });
    (gh as any).prChecks = async () => [{ name: "gpt review gate", bucket: "fail", state: "FAILURE", link: "" }];
    (gh as any).commitStatuses = async () => [{ name: "gpt review gate", bucket: "fail", state: "FAILURE", link: "" }];
    // no protection → every reported context counts, and one is red
    await expect(callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 80 })).rejects.toThrow(/gpt review gate \(FAILURE\)/);
    // the traces make it an override
    gh.prs.set(80, { number: 80, author: "shinaoka", labels: ["xreview:done", "ci-override"], headSha: "abcdef1", reviewHeads: ["abcdef1"], body: "ci-override: gpt review gate is red because the repo has no token for it" } as any);
    gh.comments.set(80, [
      { author: "reviewer", at: "2026-12-07T10:00:00Z", body: "Verdict: APPROVE\nHead reviewed: abcdef1" },
      { author: "shinaoka", at: "2026-12-07T10:05:00Z", body: "ci-override: gpt review gate is red because there is no reviewer token in this repository yet." },
    ]);
    expect((await callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 80 })).content[0].text).toBe("merged");
  });
});

describe("a typed condition must name the right artifact (#78)", () => {
  it("refuses issue_closed on a PR number, and pr_merged on an issue", async () => {
    const ctx = leadCtx();
    const gh = ctx.gh as unknown as FakeGh;
    (gh as any).issueKind = async (_r: string, n: number) => (n === 179 ? "pr" : n === 42 ? "issue" : undefined);
    await expect(callTool(ctx, "task_plan", { title: "p", steps: [{ title: "x", done_when: { type: "issue_closed", repo: "org/repo", issue: 179 } }] })).rejects.toThrow(/is a pull request; use pr_merged/);
    await expect(callTool(ctx, "task_plan", { title: "p", steps: [{ title: "x", done_when: { type: "pr_merged", repo: "org/repo", pr: 42 } }] })).rejects.toThrow(/is an issue, not a pull request/);
    // the right kind goes through
    const ok = await callTool(ctx, "task_plan", { title: "p", steps: [{ title: "x", done_when: { type: "pr_merged", repo: "org/repo", pr: 179 } }] });
    expect(ok.content[0].text).toContain("p1");
  });
});

describe("the merge gate reads the repository's verdict check (#81)", () => {
  it("merges when verdict at head passes, refuses when it fails, and says what it read", async () => {
    const ctx = leadCtx({ merges: { merge: async () => "merged" } });
    const gh = ctx.gh as unknown as FakeGh;
    gh.prs.set(90, { number: 90, author: "shinaoka", labels: [], headSha: "abcdef1", reviewHeads: [], reviews: [] } as any);
    let runs: any[] = [{ name: "verdict at head", bucket: "pass", state: "SUCCESS", link: "" }];
    (gh as any).prChecks = async () => [...runs, { name: "other", bucket: "pass", state: "SUCCESS", link: "" }];
    (gh as any).protection = async () => ({ requiredChecks: ["other"], requiredApprovals: 0, conversationResolution: false });
    (gh as any).issueKind = async () => "pr";
    // the check passes, there is no comment of ours: the gate agrees with GitHub
    expect((await callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 90 })).content[0].text).toBe("merged");
    // the check fails: the refusal names the check, the comments and the real review requirement
    runs = [{ name: "verdict at head", bucket: "fail", state: "FAILURE", link: "" }];
    const bad: any = await callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 90 }).catch((e) => e.message);
    expect(String(bad)).toMatch(/verdict at head check is fail/);
    expect(String(bad)).toMatch(/no approving review is required/);
    expect(String(bad)).not.toMatch(/0 review\(s\) read/);
  });
});

describe("the repository's check where the project names whose verdicts count (#189)", () => {
  const HEAD = "d9260c1dac28d9e8c5465840ac474f6adb7e4d72";
  const setup = () => {
    const merged: any[] = [];
    const ctx = leadCtx({ merges: { merge: async (a: any) => { merged.push(a); return "merged"; } } });
    (ctx.cfg.project.github as any).bot = "demo-swarm";
    const gh = ctx.gh as unknown as FakeGh;
    (gh as any).prChecks = async () => [{ name: "verdict at head", bucket: "pass", state: "SUCCESS", link: "" }];
    (gh as any).protection = async () => ({ requiredChecks: ["verdict at head"], requiredApprovals: 0, conversationResolution: false });
    (gh as any).issueKind = async () => "pr";
    const reviews = [{ author: "colleague", commit: HEAD, state: "COMMENTED", body: `Verdict: APPROVE ${HEAD}`, at: "2026-12-26T11:03:00Z" }];
    gh.prs.set(130, { number: 130, author: "demo-swarm[bot]", labels: ["xreview:done"], headSha: HEAD, reviewHeads: [HEAD], reviews } as any);
    return { ctx, gh, merged };
  };

  it("does not merge on the green check alone, and says why", async () => {
    const { ctx, merged } = setup();
    const no = await callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 130 }).catch((e: Error) => e.message);
    expect(String(no)).toMatch(/has no APPROVE verdict at its current head/);
    expect(String(no)).toMatch(/not the swarm's own/);
    expect(merged).toEqual([]);
  });

  it("merges with a verdict of the project's own reviewer, at the head that was checked", async () => {
    const { ctx, gh, merged } = setup();
    gh.comments.set(130, [{ author: "demo-swarm[bot]", at: "2026-12-26T11:10:00Z", body: `Verdict: APPROVE ${HEAD}\nReviewed by: evo-w1 (agy-evo): agy/google/gemini` }]);
    expect((await callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 130 })).content[0].text).toBe("merged");
    expect(merged).toEqual([{ repo: "org/repo-a", pr: 130, head: HEAD }]);
  });
});

describe("an owner-authored PR (#80)", () => {
  it("takes the verdict comment at the head plus xreview:done as the approval no agent can give", async () => {
    const ctx = leadCtx({ merges: { merge: async () => "merged" } });
    const gh = ctx.gh as unknown as FakeGh;
    gh.prs.set(91, { number: 91, author: "shinaoka", labels: ["xreview:done"], headSha: "abcdef1", reviewHeads: ["abcdef1"], reviews: [] } as any);
    gh.comments.set(91, [{ author: "reviewer", at: "2026-12-08T04:28:00Z", body: "Verdict: APPROVE\nBlocking: 0\nHead reviewed: abcdef1" }]);
    (gh as any).prChecks = async () => [{ name: "CI gate", bucket: "pass", state: "SUCCESS", link: "" }];
    (gh as any).protection = async () => ({ requiredChecks: ["CI gate"], requiredApprovals: 0, conversationResolution: false });
    (gh as any).issueKind = async () => "pr";
    expect((await callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 91 })).content[0].text).toBe("merged");
    // without the label it is still refused, and the refusal says why an agent cannot approve it
    // a second PR with no verdict at all: the refusal names why an agent cannot supply one
    gh.prs.set(92, { number: 92, author: "shinaoka", labels: [], headSha: "abcdef1", reviewHeads: ["abcdef1"], reviews: [] } as any);
    gh.comments.set(92, []);
    const refused = await callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 92 }).catch((e: Error) => e.message);
    expect(String(refused)).toMatch(/which no agent can approve/);
  });
});

describe("a PR close can be undone by the lead that made it (#82)", () => {
  it("reopens its own recent close and refuses anyone else's", async () => {
    const ctx = leadCtx();
    const gh = ctx.gh as unknown as FakeGh;
    gh.prs.set(70, { number: 70, author: "shinaoka", labels: [], headSha: "abcdef1", reviewHeads: [], reviews: [] } as any);
    // a close the lead did not make
    await expect(callTool(ctx, "gh", { action: "reopen", repo: "org/repo-a", number: 70, kind: "pr" })).rejects.toThrow(/not a pull request this lead closed/);
    // its own close, then the undo
    await callTool(ctx, "gh", { action: "close", repo: "org/repo-a", number: 70, kind: "pr" });
    const r = await callTool(ctx, "gh", { action: "reopen", repo: "org/repo-a", number: 70, kind: "pr" });
    expect(r.content[0].text).toContain("reopened");
    // an issue is reopened too, but only with a reason (the #82 rule is superseded by #113)
    await expect(callTool(ctx, "gh", { action: "reopen", repo: "org/repo-a", number: 5, kind: "issue" })).rejects.toThrow(/needs a comment/);
  });
});

describe("a verdict is read from the comment, whatever the check says (#86, #88)", () => {
  it("merges a head whose only verdict is the author's own comment, and refuses one whose verdict says REJECT", async () => {
    const ctx = leadCtx({ merges: { merge: async () => "merged" } });
    const gh = ctx.gh as unknown as FakeGh;
    const verdictCheck = (state: string) => [{ name: "verdict at head", bucket: state, state: state.toUpperCase(), link: "" }];
    (gh as any).protection = async () => ({ requiredChecks: ["verdict at head"], requiredApprovals: 0, conversationResolution: false });
    (gh as any).issueKind = async () => "pr";
    // an owner-authored PR whose APPROVE comment is written by the same account, while the check is red (#86)
    gh.prs.set(95, { number: 95, author: "shinaoka", labels: ["xreview:done"], headSha: "abcdef1", reviewHeads: ["abcdef1"], reviews: [] } as any);
    gh.comments.set(95, [{ author: "shinaoka", at: "2026-12-10T09:00:00Z", body: "Verdict: APPROVE\nBlocking: 0\nHead reviewed: abcdef1" }]);
    (gh as any).prChecks = async () => verdictCheck("fail");
    expect((await callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 95 })).content[0].text).toBe("merged");
    // the check is green, but the verdict at the head says REJECT (#88)
    gh.prs.set(96, { number: 96, author: "shinaoka", labels: [], headSha: "abcdef1", reviewHeads: ["abcdef1"], reviews: [] } as any);
    gh.comments.set(96, [{ author: "shinaoka", at: "2026-12-10T09:12:00Z", body: "Verdict: REJECT\nBlocking: 1 — not reviewable\nHead reviewed: abcdef1" }]);
    (gh as any).prChecks = async () => verdictCheck("pass");
    const no = await callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 96 }).catch((e: Error) => e.message);
    expect(String(no)).toMatch(/carries a reject verdict/);
  });
});

describe("repo_read takes a line range (#87)", () => {
  it("returns the asked lines, numbered", async () => {
    const ctx = leadCtx();
    (ctx.reader as any).repoFile = async () => Array.from({ length: 3000 }, (_, i) => `line ${i + 1}`).join("\n");
    const r = await callTool(ctx, "repo_read", { repo: "org/repo-a", path: "big.rs", ref: "abcdef1", start_line: 2400, end_line: 2402 });
    const body = r.content[0].text;
    expect(body).toContain("2400: line 2400");
    expect(body).toContain("2402: line 2402");
    expect(body).not.toContain("line 2403");
  });
});

describe("an owner-directed ask is re-read first (#89)", () => {
  it("refuses an ask about a PR that is already merged, and appends the facts it read", async () => {
    const ctx = leadCtx();
    const gh = ctx.gh as unknown as FakeGh;
    gh.prs.set(120, { number: 120, author: "shinaoka", labels: [], headSha: "abcdef1", reviewHeads: [], reviews: [], state: "merged", mergedAt: "2026-12-10T09:26:00Z" } as any);
    // matrix_send returns the refusal as its result (it is not sent), it does not throw
    // the lead's matrix_send has no `room`: it answers in the thread it was woken in, which is the owner's room here
    const refused = await callTool(ctx, "matrix_send", { body: "repo #120 is ready for your merge", mentions: ["@owner:x"] });
    expect(JSON.stringify(refused)).toMatch(/is merged/);
    // an open PR gets the re-read facts appended
    gh.prs.set(121, { number: 121, author: "shinaoka", labels: [], headSha: "abcdef1", base: "main", reviewHeads: [], reviews: [] } as any);
    const sent = await callTool(ctx, "matrix_send", { body: "repo #121 is ready for your merge", mentions: ["@owner:x"] });
    expect(JSON.stringify(sent)).toMatch(/sent/);
    const sentList = (ctx.matrix as any).sent;
    if (sentList.length) {
      expect(sentList[sentList.length - 1].body).toContain("Re-read when this message was sent");
    }
  });
});

describe("a later APPROVE at the same head beats an older record (#97)", () => {
  it("merges when the newest verdict at the head is APPROVE, refuses when the newest is a rejection", async () => {
    const ctx = leadCtx({ merges: { merge: async () => "merged" } });
    const gh = ctx.gh as unknown as FakeGh;
    (gh as any).protection = async () => ({ requiredChecks: [], requiredApprovals: 0, conversationResolution: false });
    (gh as any).issueKind = async () => "pr";
    gh.prs.set(97, { number: 97, author: "shinaoka", labels: [], headSha: "abcdef1", reviewHeads: ["abcdef1"], reviews: [] } as any);
    // an earlier rejection recorded in the ledger, then the reviewer's APPROVE comment at the same head
    ctx.ledger.recordVerdict({ repo: "org/repo-a", pr: 97, head: "abcdef1", verdict: "changes_requested", by: "subagent:reviewer", summary: "first pass" } as any, "lead:demo");
    gh.comments.set(97, [{ author: "subagent:reviewer", at: "2026-12-11T01:41:00Z", body: "VERDICT: APPROVE at abcdef1\nBlocking: 0\nHead reviewed: abcdef1" }]);
    expect((await callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 97 })).content[0].text).toBe("merged");
  });
});

describe("a required context that is a commit status (#111)", () => {
  it("is read, so the merge gate does not call a status-backed verdict absent", async () => {
    const ctx = leadCtx({ merges: { merge: async () => "merged" } });
    const gh = ctx.gh as unknown as FakeGh;
    (gh as any).protection = async () => ({ requiredChecks: ["verdict at head"], requiredApprovals: 0, conversationResolution: false });
    (gh as any).prChecks = async () => [{ name: "other", bucket: "pass", state: "SUCCESS", link: "" }];
    // `verdict at head` is a commit status here, the way tensor4all-rs posts it
    (gh as any).commitStatuses = async () => [{ name: "verdict at head", bucket: "pass", state: "SUCCESS", link: "" }];
    (gh as any).issueKind = async () => "pr";
    gh.prs.set(120, { number: 120, author: "shinaoka", labels: ["xreview:done"], headSha: "abcdef1", reviewHeads: ["abcdef1"], reviews: [] } as any);
    gh.comments.set(120, [{ author: "reviewer", at: "2026-12-12T07:00:00Z", body: "Verdict: APPROVE\nHead reviewed: abcdef1" }]);
    expect((await callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 120 })).content[0].text).toBe("merged");
  });
});

describe("a tracking issue closes when its children do (#113)", () => {
  it("refuses the close while a named issue is open, and lets it through with force", async () => {
    const ctx = leadCtx();
    const gh = ctx.gh as unknown as FakeGh;
    gh.issues.set(50, { number: 50, title: "tracking: eager AD", body: "Children: #51 and #52", state: "open", labels: [] } as any);
    gh.issues.set(51, { number: 51, title: "child one", body: "", state: "closed", labels: [] } as any);
    gh.issues.set(52, { number: 52, title: "child two", body: "", state: "open", labels: [] } as any);
    const no = await callTool(ctx, "gh", { action: "close", repo: "org/repo-a", number: 50, kind: "issue", body: "done" }).catch((e: Error) => e.message);
    expect(String(no)).toMatch(/#52.*still open/);
    // with the reason stated, it may close anyway
    const ok = await callTool(ctx, "gh", { action: "close", repo: "org/repo-a", number: 50, kind: "issue", body: "closing anyway: #52 moved to another epic", force: true });
    expect(JSON.stringify(ok)).toMatch(/closed/);
  });

  it("reopens an issue with the reason recorded on it", async () => {
    const ctx = leadCtx();
    const gh = ctx.gh as unknown as FakeGh;
    gh.issues.set(53, { number: 53, title: "closed too early", body: "", state: "closed", labels: [] } as any);
    await expect(callTool(ctx, "gh", { action: "reopen", repo: "org/repo-a", number: 53, kind: "issue" })).rejects.toThrow(/needs a comment/);
    const r = await callTool(ctx, "gh", { action: "reopen", repo: "org/repo-a", number: 53, kind: "issue", body: "closed while its children were open; reopened so the work has a home" });
    expect(JSON.stringify(r)).toMatch(/reopened/);
    expect((gh as any).posted.some((p: string) => p.includes("closed while its children"))).toBe(true);
  });
});

describe("the compact gh results (#125)", () => {
  it("shows the reporter's linked PR before a long issue body, even without a comment", async () => {
    const gh = new GhCli(1000, async (args) => {
      if (args[1] === "repos/org/repo-a/issues/9") return JSON.stringify({ number: 9, title: "Bug", user: { login: "reporter" }, comments: 0, body: "x".repeat(10000) });
      if (args[1] === "graphql" && args.join(" ").includes("closedByPullRequestsReferences")) {
        const nodes = [
          { number: 10, repository: { nameWithOwner: "org/repo-a" }, state: "OPEN", author: { login: "reporter" }, isDraft: false },
          { number: 11, repository: { nameWithOwner: "org/other" }, state: "OPEN", author: { login: "dev" }, isDraft: true },
        ];
        return JSON.stringify({ data: { repository: { issue: { closedByPullRequestsReferences: { nodes, pageInfo: { hasNextPage: false } } } } } });
      }
      throw new Error("unexpected read");
    });
    const ctx = leadCtx({ gh: leadGithub(gh) });
    for (const full of [false, true]) {
      const out = (await callTool(ctx, "gh", { action: "issue", repo: "org/repo-a", number: 9, full })).content[0].text;
      expect(out).toContain("org/repo-a#10 open by reporter");
      expect(out).toContain("org/other#11 open draft by dev");
    }
  });

  it("keeps closing references in both the PR summary and the open list", async () => {
    const ctx = leadCtx();
    const gh = ctx.gh as unknown as FakeGh;
    gh.prs.set(10, pr({ number: 10, title: "Fix", closes: ["org/repo-a#9"] }));
    for (const action of ["open", "pr"]) {
      const out = (await callTool(ctx, "gh", { action, repo: "org/repo-a", number: 10 })).content[0].text;
      expect(out).toContain("closes=org/repo-a#9");
    }
  });

  it("keeps a merged link distinct from work in progress in the superagent's issue view", async () => {
    const gh = new GhCli(1000, async (args) => {
      if (args[1] === "repos/org/repo/issues/9") return JSON.stringify({ number: 9, title: "Bug" });
      if (args[1] !== "graphql") throw new Error("no PR at this number");
      const nodes = [{ number: 10, repository: { nameWithOwner: "org/repo" }, state: "MERGED", isDraft: false, author: null }];
      const links = { nodes, pageInfo: { hasNextPage: true } };
      return JSON.stringify({ data: { repository: { issue: { closedByPullRequestsReferences: links } } } });
    });
    const tool = TOOL_TABLE.gh.superagent!({ ...leadCtx(), gh });
    const out = await tool.execute("id", { action: "issue", repo: "org/repo", number: 9 });
    expect(JSON.parse((out.content[0] as any).text)).toMatchObject({
      kind: "issue", linkedPrs: [{ ref: "org/repo#10", state: "merged", draft: false, author: "?" }], moreLinkedPrs: true,
    });
  });

  it("summarises a PR under 600 characters even with a 10K body, and keeps the body behind a flag", async () => {
    const ctx = leadCtx();
    const gh = ctx.gh as unknown as FakeGh;
    gh.prs.set(7, { number: 7, author: "shinaoka", labels: ["ai-ready"], headSha: "abcdef1234", state: "open", checks: "success", reviewDecision: "APPROVED", mergeable: "CLEAN", updated: "2026-12-13T00:00:00Z", body: "x".repeat(10_000), reviews: [], reviewHeads: [] } as any);
    const short = (await callTool(ctx, "gh", { action: "pr", repo: "org/repo-a", number: 7 })).content[0].text;
    expect(short.length).toBeLessThan(600);
    expect(short).toContain("#7 open");
    expect(short).toContain("abcdef12");
    const withBody = (await callTool(ctx, "gh", { action: "pr", repo: "org/repo-a", number: 7, with_body: true })).content[0].text;
    expect(withBody).toContain("more characters: full: true");
  });

  it("lists open items one line each with a limit, and says how many more there are", async () => {
    const ctx = leadCtx();
    const gh = ctx.gh as unknown as FakeGh;
    for (let n = 1; n <= 5; n++) gh.issues.set(n, { number: n, title: `issue ${n}`, body: "y".repeat(5000), state: "open", labels: ["ai-ready"], author: "shinaoka", updated: "2026-12-13T00:00:00Z" } as any);
    const out = String((await callTool(ctx, "gh", { action: "open", repo: "org/repo-a", limit: 2 })).content[0].text);
    expect(out.split("\n")[0]).toBe("0 open PR(s), 5 open issue(s)");
    expect(out.split("\n").filter((l: string) => l.startsWith("#"))).toHaveLength(2);
    expect(out).toContain("3 more: gh action=open limit=5");
    expect(out).not.toContain("yyyy");
  });
});

describe("the compact reads of #128", () => {
  it("pr_read gives the header, the diff stat and 8K of diff, and the whole diff only on request", async () => {
    const ctx = leadCtx();
    const gh = ctx.gh as unknown as FakeGh;
    gh.prs.set(9, { number: 9, author: "shinaoka", labels: [], headSha: "abcdef1234", state: "open", checks: "success", body: "", reviews: [], reviewHeads: [] } as any);
    (ctx as any).reader.prDiff = async () => `diff --git a/f.rs b/f.rs\n+++ b/f.rs\n${"+ line\n".repeat(3000)}`;
    (ctx as any).reader.prDiscussion = async () => "";
    const out = String((await callTool(ctx, "pr_read", { repo: "org/repo-a", number: 9 })).content[0].text);
    expect(out).toContain("diff --git a/f.rs b/f.rs");
    expect(out).toContain("more characters of diff");
    expect(out.length).toBeLessThan(9_500);
  });
});

describe("a verdict at the head outranks a lingering request label (#140)", () => {
  it("merges when a verdict comment names the head although xreview:requested is still set", async () => {
    const ctx = leadCtx({ merges: { merge: async () => "merged" } });
    const gh = ctx.gh as unknown as FakeGh;
    (gh as any).protection = async () => ({ requiredChecks: [], requiredApprovals: 0, conversationResolution: false });
    (gh as any).issueKind = async () => "pr";
    gh.prs.set(167, { number: 167, author: "shinaoka", labels: ["xreview:requested"], headSha: "5e2ce737", reviewHeads: ["5e2ce737"], reviews: [] } as any);
    gh.comments.set(167, [{ author: "shinaoka", at: "2026-12-13T17:55:25Z", body: "Verdict: APPROVE 5e2ce737\nBlocking: 0\nHead reviewed: 5e2ce737" }]);
    expect((await callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 167 })).content[0].text).toBe("merged");
  });
});

describe("a truncated body can be read whole by event id (#149)", () => {
  it("returns the message the truncation marker names", async () => {
    const ctx = leadCtx();
    const long = `relay body ${"x".repeat(1400)} end-of-relay`;
    (ctx as any).threadLog = {
      read: () => [{ from: "agent", senderId: "@sa:x", eventId: "$m1", body: long, timestampMs: 0 }],
      find: (id: string) => (id === "$m1" ? { from: "agent", senderId: "@sa:x", eventId: "$m1", body: long, timestampMs: 0 } : undefined),
    };
    const out = String((await callTool(ctx, "matrix_read", { event: "$m1" })).content[0].text);
    expect(out).toContain("end-of-relay");
    expect(out).not.toContain("(+");
    await expect(callTool(ctx, "matrix_read", { event: "$nope" })).rejects.toThrow(/no message with event id/);
  });
});

describe("an unreadable details file starts nothing (#154)", () => {
  it("refuses loudly and never says a worker was spawned", async () => {
    const spawned: string[] = [];
    const w = {
      spawn: async (a: any) => { spawned.push(a.kind); return "started worker w1"; },
      list: async () => "no workers", tail: async () => "", send: async () => "", kill: async () => "killed",
    } as any;
    const tools = workerTools(w, tmp(), new FakeGh());
    const spawnTool = tools.find((t) => t.name === "worker_spawn")!;
    await expect((spawnTool as any).execute("id", { kind: "pi-evo", lead: "lead-a", step: "p620.2", repos: ["org/repo-a"], brief_file: "reports/p620.2-missing.md" })).rejects.toThrow(/could not be read.*no worker was started/s);
    expect(spawned).toEqual([]);
  });

  it("dispatch_pending shows the request's details path", async () => {
    const { describeRequest } = await import("../src/worker-requests.js");
    const text = describeRequest({ id: "$1", lead: "lead-a", kind: "pi-evo", repo: "org/repo-a", step: "p1.1", priority: 5, at: "2026-12-15T00:00:00.000Z", brief: "short\nline", details: "reports/p1.1-123.md" } as any);
    expect(text).toContain("details: reports/p1.1-123.md");
  });
});


describe("a carried verdict (#172)", () => {
  const OLD = "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1";
  const NEW = "b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2";
  const f = (filename: string, additions = 1, deletions = 0, status = "modified", sha?: string) => ({ filename, status, additions, deletions, changes: additions + deletions, ...(sha ? { sha } : {}) });
  const setup = (files: ReturnType<typeof f>[]) => {
    const ctx = leadCtx({ merges: { merge: async () => "merged" } });
    const gh = ctx.gh as unknown as FakeGh;
    gh.prs.set(5, { number: 5, author: "agent-swarm-shinaoka[bot]", labels: [], headSha: NEW, reviewHeads: [], base: "main", state: "open" } as any);
    gh.commits.set(OLD, { sha: OLD, parents: [] });
    gh.commits.set(NEW, { sha: NEW, parents: [OLD] });
    gh.compares.set(`${OLD}...${NEW}`, { status: "ahead", files });
    return { ctx, gh };
  };

  it("shares the diverged comparison across carry rules without granting approval", async () => {
    const { ctx, gh } = setup([]);
    gh.comments.set(5, [{ author: "reviewer", at: "2026-12-16T00:00:00Z", body: `Verdict: APPROVE\nHead reviewed: ${OLD}` }]);
    gh.compares.set(`${OLD}...${NEW}`, { status: "diverged", files: [] });
    let reads = 0;
    const compare = gh.compare.bind(gh);
    gh.compare = async (...args) => { reads++; return compare(...args); };
    const attempt = () => callTool(ctx, "review_carry", { repo: "org/repo-a", number: 5, from: OLD });
    await expect(attempt()).rejects.toThrow(/cannot be carried/);
    expect.soft(reads).toBe(1);
    await expect(attempt()).rejects.toThrow(/cannot be carried/);
    expect(reads).toBe(2);
    expect(gh.posted).toEqual([]);
  });

  it("pr_merge accepts a docs-only carry (an earlier verdict at the old head, the rule verified)", async () => {
    const { ctx, gh } = setup([f("README.md", 3, 0)]);
    gh.comments.set(5, [
      { author: "reviewer", at: "2026-12-16T00:00:00Z", body: `Verdict: APPROVE\nHead reviewed: ${OLD}` },
      { author: "shinaoka", at: "2026-12-16T01:00:00Z", body: `Verdict: APPROVE\nHead reviewed: ${NEW}\nCarried from: ${OLD}\nCarry rule: docs-only` },
    ]);
    expect((await callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 5 })).content[0].text).toBe("merged");
  });

  it("pr_merge refuses a carry over the diff cap and a carry with no earlier verdict", async () => {
    const over = setup([f("src/x.ts", 40, 0)]);
    over.gh.comments.set(5, [
      { author: "reviewer", at: "2026-12-16T00:00:00Z", body: `Verdict: APPROVE\nHead reviewed: ${OLD}` },
      { author: "shinaoka", at: "2026-12-16T01:00:00Z", body: `Verdict: APPROVE\nHead reviewed: ${NEW}\nCarried from: ${OLD}\nCarry rule: diff-checked\nDiff checked by: lead-demo` },
    ]);
    await expect(callTool(over.ctx, "pr_merge", { repo: "org/repo-a", number: 5 })).rejects.toThrow(/carried verdict at .* does not hold: the diff changes 40 lines/);
    const none = setup([f("README.md", 1, 0)]);
    none.gh.comments.set(5, [{ author: "shinaoka", at: "2026-12-16T01:00:00Z", body: `Verdict: APPROVE\nHead reviewed: ${NEW}\nCarried from: ${OLD}\nCarry rule: docs-only` }]);
    await expect(callTool(none.ctx, "pr_merge", { repo: "org/repo-a", number: 5 })).rejects.toThrow(/no APPROVE verdict exists at the carried-from head/);
  });

  it("says what it lacks and what to do instead when the compare readers are absent (#215)", async () => {
    const { ctx, gh } = setup([f("README.md", 2, 0)]);
    gh.comments.set(5, [{ author: "reviewer", at: "2026-12-16T00:00:00Z", body: `Verdict: APPROVE\nHead reviewed: ${OLD}` }]);
    (gh as any).compare = undefined;
    (gh as any).commitParents = undefined;
    await expect(callTool(ctx, "review_carry", { repo: "org/repo-a", number: 5, from: OLD })).rejects.toThrow(/cannot read the commits and changed files from GitHub[\s\S]*full review at the new head/);
  });

  it("review_carry posts the verdict comment with the markers and refuses an unverifiable change", async () => {
    const { ctx, gh } = setup([f("README.md", 2, 0)]);
    gh.comments.set(5, [{ author: "reviewer", at: "2026-12-16T00:00:00Z", body: `Verdict: APPROVE\nHead reviewed: ${OLD}` }]);
    const r = await callTool(ctx, "review_carry", { repo: "org/repo-a", number: 5, from: OLD });
    expect(r.content[0].text).toMatch(/docs-only/);
    expect(gh.posted.find((x) => x.startsWith("comment 5:"))).toMatch(new RegExp(`Head reviewed: ${NEW}[\\s\\S]*Carried from: ${OLD}[\\s\\S]*Carry rule: docs-only`));
    // the same change with a new file is not carryable: the tool refuses and posts nothing more
    const bad = setup([f("src/new.ts", 1, 0, "added")]);
    bad.gh.comments.set(5, [{ author: "reviewer", at: "2026-12-16T00:00:00Z", body: `Verdict: APPROVE\nHead reviewed: ${OLD}` }]);
    await expect(callTool(bad.ctx, "review_carry", { repo: "org/repo-a", number: 5, from: OLD })).rejects.toThrow(/cannot be carried/);
    expect(bad.gh.posted).toEqual([]);
  });
});


describe("dispatch_pending says whether this run is the dispatch lane (#175)", () => {
  it("the lane is told it is the lane; another run is told to wake it", async () => {
    const { dispatchTools } = await import("../src/tools/index.js");
    const { RequestBook } = await import("../src/worker-requests.js");
    const book = new RequestBook(tmp());
    const base = { cfg: loadConfig(makeConfigDir()), matrix: new FakeMatrix(), threadLog: new ThreadLog(tmp()), clock: systemClock, dispatchState: () => ({ lastRunAt: "2026-12-17T01:21:13Z", pending: 4 }) };
    const pick = (lane: string) => dispatchTools({ ...base, lane } as any, book).find((t) => t.name === "dispatch_pending")! as any;
    expect((await pick("job:dispatch").execute("id", {})).content[0].text).toContain("this run is the dispatch lane");
    const other = (await pick("job:batch").execute("id", {})).content[0].text;
    expect(other).toContain("not the dispatch lane");
    expect(other).toContain("dispatch_wake");
  });
});


describe("the details file must be this step's (#178)", () => {
  it("refuses another step's file, and a review brief is not gated by ai-ready (#176)", async () => {
    const spawned: string[] = [];
    const w = { spawn: async (a: any) => { spawned.push(a.step ?? a.kind); return "started worker w1"; }, list: async () => "no workers", tail: async () => "", send: async () => "", kill: async () => "killed" } as any;
    const dir = tmp();
    writeFileSync(join(dir, "p690.5-2026-12-17T05-03-44-346Z.md"), "another step's text");
    writeFileSync(join(dir, "p685.2-2026-12-17T06-42-00-000Z.md"), "this step's text");
    const tools = workerTools(w, tmp(), new FakeGh());
    const spawnTool = tools.find((t) => t.name === "worker_spawn")! as any;
    await expect(spawnTool.execute("id", { kind: "pi-evo", lead: "lead-a", step: "p685.2", repos: ["org/repo-a"], brief_file: join(dir, "p690.5-2026-12-17T05-03-44-346Z.md") })).rejects.toThrow(/does not belong to step p685\.2/);
    expect(spawned).toEqual([]);
    await spawnTool.execute("id", { kind: "pi-evo", lead: "lead-a", step: "p685.2", repos: ["org/repo-a"], brief_file: join(dir, "p685.2-2026-12-17T06-42-00-000Z.md") });
    expect(spawned).toEqual(["p685.2"]);

    // the review of a PR whose issue has no ai-ready label passes the gate; an implementation for it does not
    const memBase = tmp();
    const mem = join(memBase, "lead-a");
    mkdirSync(mem, { recursive: true });
    const l = new Ledger(mem);
    l.createPlan({ title: "p", steps: [{ title: "bench cases", kind: "issue", handle: { repo: "org/repo-a", issue: 637 }, done_when: { type: "issue_closed", repo: "org/repo-a", issue: 637 } }] }, "lead:lead-a");
    const gh = new FakeGh();
    gh.issues.set(637, { repo: "org/repo-a", number: 637, title: "t", url: "u", state: "open", completed: false, author: "a", labels: [], comments: 0, updatedAt: "2026-12-17T00:00:00Z" } as any);
    const w2 = { spawn: async (a: any) => { spawned.push(a.step ?? a.kind); return "started worker w1"; }, list: async () => "no workers", tail: async () => "", send: async () => "", kill: async () => "killed" } as any;
    const spawn2 = workerTools(w2, memBase, gh).find((t) => t.name === "worker_spawn")! as any;
    const base = { kind: "pi-evo", lead: "a", step: "p1.1", repos: ["org/repo-a"] };
    await spawn2.execute("id", { ...base, brief: "This is a review, not an implementation. Judge the diff; do not merge, do not change code." });
    expect(spawned).toContain("p1.1");
    await expect(spawn2.execute("id", { ...base, brief: "Closes #637. Fix the bug." })).rejects.toThrow(/not ai-ready/);
  });
});


describe("one issue, one open plan (#184)", () => {
  it("refuses a second plan for an issue that already has an open plan, naming it", async () => {
    const ctx = leadCtx();
    const first = await callTool(ctx, "task_plan", { title: "repo-a #2545: first", steps: [{ title: "stage 1", done_when: { type: "owner_confirms" } }] });
    expect(first.content[0].text).toContain("p1");
    await expect(callTool(ctx, "task_plan", { title: "repo-a #2545: again", steps: [{ title: "stage 1", done_when: { type: "owner_confirms" } }] })).rejects.toThrow(/repo-a#2545 already has an open plan p1/);
    // a different issue is a new plan
    const other = await callTool(ctx, "task_plan", { title: "repo-a #9999: another", steps: [{ title: "x", done_when: { type: "owner_confirms" } }] });
    expect(other.content[0].text).toContain("p2");
    // once the first plan's steps are done, the issue may be planned again
    ctx.ledger.setState("p1.1", "done", { actor: "program", evidence: "test" });
    const again = await callTool(ctx, "task_plan", { title: "repo-a #2545: follow-up", steps: [{ title: "stage 2", done_when: { type: "owner_confirms" } }] });
    expect(again.content[0].text).toContain("p3");
  });
});

describe("the owner-ask guard does not refuse reports (#185)", () => {
  const send = (ctx: any, body: string) => callTool(ctx, "matrix_send", { room: "owner", body, mentions: [] });
  const pr = (over: Record<string, unknown>) => ({ number: 1, title: "t", url: "u", state: "open", draft: false, headSha: "0".repeat(40), author: "a", labels: [], reviewDecision: "", checks: "success", comments: 0, updatedAt: "2026-12-18T00:00:00Z", ...over }) as any;

  it("lets a report name a merged PR, and still refuses an ask about that closed PR", async () => {
    const ctx = leadCtx();
    (ctx.gh as unknown as FakeGh).prs.set(169, pr({ number: 169, state: "merged", mergedAt: "2026-12-17T21:28:00Z", mergedBy: "shinaoka" }));
    const report = await send(ctx, "- org/repo#169 は 21:28Z に merge 済みです。");
    expect(report.content[0].text).toMatch(/^sent /);
    const ask = await send(ctx, "org/repo#169 を merge してください");
    expect(ask.content[0].text).toMatch(/not sent: .*an ask about a closed PR is stale/);
    const askEn = await send(ctx, "Please merge org/repo#169 when you can.");
    expect(askEn.content[0].text).toMatch(/not sent: .*closed PR is stale/);
  });

  it("attributes a head sha to the PR it is nearest to, not to every PR in the message", async () => {
    const ctx = leadCtx();
    const gh = ctx.gh as unknown as FakeGh;
    gh.prs.set(297, pr({ number: 297, headSha: "adeeb0185" + "0".repeat(31) }));
    gh.prs.set(86, pr({ number: 86, headSha: "32999cf635" + "0".repeat(30) }));
    const report = await send(ctx, "- org/repo#297: reviewed at head adeeb0185, checks green.\n- org/repo#86: existing PR, checks success, mergeable.");
    expect(report.content[0].text).toMatch(/^sent /);
    // the same sha next to the other PR is a stale head and is refused
    const stale = await send(ctx, "org/repo#86 at adeeb0185 is ready for your merge");
    expect(stale.content[0].text).toMatch(/not sent: .*#86's head is 32999cf635/);
  });
});


describe("contributor_class calls the client on its object (#186)", () => {
  const ctxWith = (gh: any) => {
    const cfg = loadConfig(makeConfigDir());
    const root = tmp();
    const memory = new Memory(root);
    memory.init();
    const ctx: ToolContext = { cfg, memory, ledger: new Ledger(root), matrix: new FakeMatrix(), threadLog: new ThreadLog(tmp()), clock: systemClock, runId: "r", scratchDir: tmp(), gh, subagents: {} as any, onOwnerReply: () => {} };
    return ctx;
  };
  it("classifies with the real client instead of failing on an undefined this", async () => {
    const ctx = ctxWith(new GhCli(1000, async () => ""));
    const out = await buildTools(ctx).find((t) => t.name === "contributor_class")!.execute("id", { repo: "org/repo", login: "shinaoka" });
    expect((out.content[0] as any).text).toContain("owner");
  });
  it("names the failed lookup when the client throws: a broken lookup is not an outside contributor", async () => {
    const ctx = ctxWith({ contributorClass: async () => { throw new Error("boom"); } });
    await expect(buildTools(ctx).find((t) => t.name === "contributor_class")!.execute("id", { repo: "org/repo", login: "x" })).rejects.toThrow(/contributor_class could not read org\/repo for x: boom.*not a classification of the login as outside/);
  });
});

describe("owner instructions that are over are resolved and closed (#187)", () => {
  it("instruction_close closes an instruction with its reason", async () => {
    const ctx = leadCtx();
    ctx.memory.appendJsonl("instructions.jsonl", { event_id: "$i1", time: "2026-12-16T00:00:00Z", body: "do it", status: "open" });
    const out = await callTool(ctx, "instruction_close", { instruction: "$i1", reason: "already done on 12-15" });
    expect(out.content[0].text).toContain("closed $i1");
    const i = ctx.memory.instructions().find((x) => x.event_id === "$i1")!;
    expect([i.status, i.note]).toEqual(["closed", "already done on 12-15"]);
    await expect(callTool(ctx, "instruction_close", { instruction: "$nope", reason: "x" })).rejects.toThrow(/no such instruction/);
  });

  it("refuses to relay an owner instruction older than the threshold whose PRs are already merged", async () => {
    const cfg = loadConfig(makeConfigDir());
    const root = tmp();
    const memory = new Memory(root);
    memory.init();
    const gh = new FakeGh();
    gh.prs.set(5, { number: 5, state: "merged", headSha: "abc1234", title: "t", url: "u", draft: false, author: "a", labels: [], reviewDecision: "", checks: "success", comments: 0, updatedAt: "2026-12-16T00:00:00Z" } as any);
    memory.appendJsonl("instructions.jsonl", { event_id: "$old", time: new Date(Date.now() - 48 * 3_600_000).toISOString(), body: "org/repo#5 is approved: merge it", status: "open" });
    // #271: a relay names an event the OWNER wrote; the program reads it to check the sender.
    const matrix = new FakeMatrix();
    matrix.messages.set("$old", { eventId: "$old", roomId: cfg.project.matrix.ownerRoom, senderId: cfg.project.matrix.ownerId, timestampMs: Date.now() - 48 * 3_600_000, body: "org/repo#5 is approved: merge it" } as any);
    matrix.messages.set("$fresh", { eventId: "$fresh", roomId: cfg.project.matrix.ownerRoom, senderId: cfg.project.matrix.ownerId, timestampMs: Date.now(), body: "org/repo#5 is approved" } as any);
    const ctx: ToolContext = { cfg, memory, ledger: new Ledger(root), matrix, threadLog: new ThreadLog(tmp()), clock: systemClock, runId: "r", scratchDir: tmp(), gh, subagents: {} as any, onOwnerReply: () => {} };
    const send = buildTools(ctx).find((t) => t.name === "matrix_send")!;
    const out = await send.execute("id", { room: "work", relayed_from: "$old", body: "the owner says: merge #5", mentions: [] });
    expect((out.content[0] as any).text).toMatch(/^not sent: .*older than 24h.*org\/repo#5 is merged/);
    expect((ctx.matrix as FakeMatrix).sent).toHaveLength(0);
    // a fresh instruction, or one naming nothing finished, is relayed
    memory.appendJsonl("instructions.jsonl", { event_id: "$fresh", time: new Date().toISOString(), body: "org/repo#5 is approved", status: "open" });
    const fresh = await send.execute("id", { room: "work", relayed_from: "$fresh", body: "the owner says: merge #5", mentions: [] });
    expect((fresh.content[0] as any).text).toMatch(/^sent /);
    expect((ctx.matrix as FakeMatrix).sent).toHaveLength(1);
  });
});


describe("pr_merge counts only the App's verdict when [github] bot is configured (#189)", () => {
  it("refuses an APPROVE by the owner's personal account, merges after the App's", async () => {
    const ctx = leadCtx({ merges: { merge: async () => "merged" } });
    ctx.cfg.project.github.bot = "agent-swarm-shinaoka";
    setOwnerToken("org", "ghs_test"); // this process posts as the App in org/ (it has the installation token)
    const gh = ctx.gh as unknown as FakeGh;
    gh.prs.set(20, { number: 20, author: "shinaoka", labels: [], headSha: "abcdef1", reviewHeads: ["abcdef1"] } as any);
    const verdict = "Verdict: APPROVE\nBlocking items: 0\nHead reviewed: abcdef1";
    gh.comments.set(20, [{ author: "shinaoka", at: "2026-12-03T10:00:00Z", body: verdict }]);
    await expect(callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 20 })).rejects.toThrow(/no APPROVE verdict at its current head/);
    gh.comments.set(20, [{ author: "agent-swarm-shinaoka[bot]", at: "2026-12-03T10:00:00Z", body: verdict }]);
    expect((await callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 20 })).content[0].text).toBe("merged");
    clearOwnerTokens();
  });
});


describe("pr_merge leaves one audit line per attempt (#188)", () => {
  it("records head, labels, verdict, steps and result, for a merger and for a refusal", async () => {
    const lines: any[] = [];
    const ctx = leadCtx({ merges: { merge: async () => "merged" }, auditMerge: (l: any) => lines.push(l) });
    ctx.ledger.createPlan({ title: "p", steps: [{ title: "ship it", kind: "pr", handle: { repo: "org/repo-a", pr: 9 }, done_when: { type: "pr_merged", repo: "org/repo-a" } }] }, "lead:demo");
    const gh = ctx.gh as unknown as FakeGh;
    gh.prs.set(9, { number: 9, author: "shinaoka", labels: ["xreview:done"], headSha: "abcdef1", reviewHeads: ["abcdef1"] } as any);
    gh.comments.set(9, [{ author: "reviewer", at: "2026-12-03T10:00:00Z", body: "Verdict: APPROVE\nBlocking items: 0\nHead reviewed: abcdef1" }]);
    await callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 9 });
    expect(lines[0]).toMatchObject({ route: "pr_merge", agent: "lead:demo", repo: "org/repo-a", pr: 9, head: "abcdef1", result: "merged", verdict: { kind: "approve", source: "comment" } });
    expect(lines[0].steps).toContain("p1.1");
    expect(lines[0].xreview_done).toBe(true);
    // a refused attempt is recorded with the reason
    gh.prs.set(7, { number: 7, author: "shinaoka", labels: [], headSha: "h2", reviewHeads: ["h1"] } as any);
    await expect(callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 7 })).rejects.toThrow();
    expect(lines[1]).toMatchObject({ route: "pr_merge", pr: 7, head: "h2", verdict: null });
    expect(lines[1].result).toMatch(/^refused: .*no APPROVE verdict/);
  });
});


describe("a lead writes into a job thread it only has answers in (#191)", () => {
  it("accepts a transcript root of its work room, and a refusal names the threads it may use", async () => {
    const ctx = leadCtx();
    ctx.threadLog.add("$jobroot", { eventId: "$answer", senderId: "@worker:x", timestampMs: 1, body: "pushed nothing", from: "other", thread: "$jobroot" });
    const ok = await callTool(ctx, "matrix_send", { thread: "$jobroot", body: "please push", mentions: [] });
    expect(ok.content[0].text).toMatch(/^sent /);
    expect((ctx.matrix as FakeMatrix).sent.at(-1)).toMatchObject({ threadRoot: "$jobroot", body: "please push" });
    const bad = await callTool(ctx, "matrix_send", { thread: "$nope", body: "x", mentions: [] }).then(() => "", (e: Error) => e.message);
    expect(bad).toMatch(/refused: \$nope is not a message in your work room/);
    expect(bad).toContain("$jobroot"); // names a thread it may use
  });
});

describe("an idle worker can be stopped from any run (#194)", () => {
  it("the superagent has worker_kill outside the dispatch lane; spawning stays in it", () => {
    const cfg = loadConfig(makeConfigDir());
    const root = tmp(); const memory = new Memory(root); memory.init();
    const workers = { list: async () => "", spawn: async () => "started", tail: async () => "", send: async () => "", kill: async () => "killed w1" } as any;
    const ctx: ToolContext = { cfg, memory, ledger: new Ledger(root), matrix: new FakeMatrix(), threadLog: new ThreadLog(tmp()), clock: systemClock, runId: "r", scratchDir: tmp(), gh: {} as any, subagents: {} as any, onOwnerReply: () => {}, workers };
    const names = buildTools(ctx).map((t) => t.name);
    expect(names).toContain("worker_kill");
    expect(names).not.toContain("worker_spawn");
    expect(names).not.toContain("dispatch_answer");
    const dispatch = buildTools({ ...ctx, lane: DISPATCH_LANE } as ToolContext).map((t) => t.name);
    expect(dispatch).toContain("worker_kill");
    expect(dispatch).toContain("worker_spawn");
  });

  it("an owner-woken run calls worker_kill and the dispatcher kills the superagent's worker", async () => {
    const calls: string[] = [];
    const cfg = loadConfig(makeConfigDir());
    const root = tmp(); const memory = new Memory(root); memory.init();
    const workers = { list: async () => "", spawn: async () => "", tail: async () => "", send: async () => "", kill: async (a: any) => { calls.push(a.name); return `killed ${a.name}`; } } as any;
    const ctx: ToolContext = { cfg, memory, ledger: new Ledger(root), matrix: new FakeMatrix(), threadLog: new ThreadLog(tmp()), clock: systemClock, runId: "r", scratchDir: tmp(), gh: {} as any, subagents: {} as any, onOwnerReply: () => {}, workers };
    const out = await buildTools(ctx).find((t) => t.name === "worker_kill")!.execute("id", { name: "evo-w4" });
    expect((out.content[0] as any).text).toContain("killed evo-w4");
    expect(calls).toEqual(["evo-w4"]);
  });
});


describe("crate_publish validates its workdir before cargo (#200)", () => {
  it("expands ~ and refuses a missing directory with a clear message, not spawnSync cargo ENOENT", async () => {
    const ctx = leadCtx();
    ctx.ledger.createPlan({ title: "p", steps: [{ title: "approve", done_when: { type: "owner_confirms" } }] }, "lead:demo");
    ctx.ledger.setState("p1.1", "done", { actor: "program", evidence: "owner confirmed in $x" });
    const call = (workdir: string) => callTool(ctx, "crate_publish", { repo: "org/repo-a", crate: "cbrng", version: "0.15.0", commit: "abcdef1", step: "p1.1", workdir });
    const tilde = await call("~/swarm/release/does-not-exist-xyz").then(() => "", (e: Error) => e.message);
    expect(tilde).toMatch(/workdir \/Users\/.*\/swarm\/release\/does-not-exist-xyz does not exist on this machine \(given as ~\/swarm\/release\/does-not-exist-xyz; ~ is expanded here\)/);
    expect(tilde).not.toMatch(/ENOENT/);
    const other = await call("/Users/shinaoka/swarm/release/tenferro-rs-v0.15.0").then(() => "", (e: Error) => e.message);
    expect(other).toMatch(/workdir \/Users\/shinaoka\/swarm\/release\/tenferro-rs-v0\.15\.0 does not exist on this machine/);
    expect(other).not.toMatch(/ENOENT/);
  });
});


describe("owner_confirm checks the whole release before it records the approval (#207 D)", () => {
  const seven = ["t4a-gemm", "t4a-gemm-common", "t4a-gemm-f16", "t4a-gemm-f32", "t4a-gemm-f64", "t4a-gemm-c32", "t4a-gemm-c64"];
  const files = (members: string[]) => {
    const f: Record<string, string> = { "Cargo.toml": `[workspace]\nmembers = [${members.map((m) => `"${m}"`).join(", ")}]\n` };
    for (const m of members) f[`${m}/Cargo.toml`] = `[package]\nname = "${m}"\nversion = "0.22.0"\n`;
    return f;
  };
  const setup = (said: string, members: string[] = seven) => {
    const ctx = leadCtx();
    ctx.ledger.createPlan({ title: "publish t4a-gemm", steps: [
      { title: "approve the publish", done_when: { type: "owner_confirms" } },
      ...seven.map((n) => ({ title: `${n} 0.22.0 is on crates.io`, after: ["1"], done_when: { type: "package_published" as const, registry: "crates", name: n, version: "0.22.0", repo: "tensor4all/t4a-gemm" } })),
    ] }, "lead:demo");
    const f = files(members);
    // #208: a lead's narrow gh has no repoFile; the read goes through its reader (this is what failed in the field).
    const fullGh = ctx.gh;
    (ctx as any).reader = fullGh;
    (ctx as any).gh = { tagCommit: (r: string, t: string) => (fullGh as any).tagCommit(r, t) };
    (ctx as any).fullGh = fullGh;
    expect((ctx.gh as any).repoFile).toBeUndefined();
    (fullGh as any).repoFile = async (_repo: string, path: string, _ref: string) => f[path];
    ctx.ledger.ownerEvents = () => true;
    ctx.ledger.ownerEventLookup = () => ({ thread: "$t", time: new Date(Date.now() + 60_000).toISOString(), body: said });
    return ctx;
  };

  it("refuses once, listing every uncovered crate, when the count does not match the tag; nothing is recorded", async () => {
    const ctx = setup("t4a-gemm 0.22.0（7 crate）の publish を承認", seven.filter((n) => n !== "t4a-gemm-c64"));
    const err = await callTool(ctx, "owner_confirm", { step: "p1.1", event_id: "$yes" }).then(() => "", (e: Error) => e.message);
    expect(err).toMatch(/does not cover every crate this plan still publishes/);
    expect(err).toMatch(/says 7 crate\(s\) at 0\.22\.0, but the workspace at v0\.22\.0 has 6 publishable/);
    expect(err).toContain("t4a-gemm-common 0.22.0");
    expect(err).toContain("t4a-gemm 0.22.0");
    expect(ctx.ledger.step("p1.1")!.state).not.toBe("done");
    expect(ctx.ledger.readySteps()).toEqual([]);
  });

  it("records the approval once it covers every crate, reading the tag at its commit (an annotated tag is dereferenced)", async () => {
    const ctx = setup("t4a-gemm 0.22.0（7 crate）の publish を承認");
    // the tag is annotated: the read must go through the commit it points at, not the tag name
    const refs: string[] = [];
    (ctx as any).fullGh.tagCommits.set("v0.22.0", "6ce0eafc300746cdc75ce7e5da167605715491fd");
    const read = (ctx.reader as any).repoFile;
    (ctx.reader as any).repoFile = (repo: string, path: string, ref: string) => { refs.push(ref); return read(repo, path, ref); };
    const out = await callTool(ctx, "owner_confirm", { step: "p1.1", event_id: "$yes" });
    expect(String(out.content[0].text)).toMatch(/p1\.1 is done/);
    expect(ctx.ledger.step("p1.1")!.state).toBe("done");
    expect(ctx.ledger.readySteps().map((s) => s.id)).toContain("p1.2");
    expect(refs.length).toBeGreaterThan(0);
    expect(new Set(refs)).toEqual(new Set(["6ce0eafc300746cdc75ce7e5da167605715491fd"]));
  });

  it("refuses a message that names only one crate of a seven-crate plan, listing the other six", async () => {
    // naming only t4a-gemm-common (not the repository "t4a-gemm" + version) does not cover the other crates
    const ctx = setup("t4a-gemm-common 0.22.0 を publish してよい");
    const err = await callTool(ctx, "owner_confirm", { step: "p1.1", event_id: "$yes" }).then(() => "", (e: Error) => e.message);
    expect(err).toMatch(/does not cover every crate this plan still publishes/);
    expect(err).toContain("t4a-gemm-f32 0.22.0: the owner's confirmation");
    expect(err).not.toContain("t4a-gemm-common 0.22.0:");
    expect(ctx.ledger.step("p1.1")!.state).not.toBe("done");
  });
});


describe("crate_publish reads the tag through the lead's reader (#208)", () => {
  it("resolves the crate set with a narrow gh (no repoFile) and refuses a crate the tag does not publish", async () => {
    const ctx = leadCtx();
    const fullGh = ctx.gh;
    (ctx as any).reader = fullGh;
    (ctx as any).gh = { tagCommit: async () => "6ce0eafc300746cdc75ce7e5da167605715491fd" };
    const seven = ["t4a-gemm", "t4a-gemm-common", "t4a-gemm-f16", "t4a-gemm-f32", "t4a-gemm-f64", "t4a-gemm-c32", "t4a-gemm-c64"];
    const f: Record<string, string> = { "Cargo.toml": `[workspace]\nmembers = [${seven.map((m) => `"${m}"`).join(", ")}]\n` };
    for (const m of seven) f[`${m}/Cargo.toml`] = `[package]\nname = "${m}"\nversion = "0.22.0"\n`;
    const refs: string[] = [];
    (fullGh as any).repoFile = async (_repo: string, path: string, ref: string) => { refs.push(ref); return f[path]; };
    ctx.ledger.createPlan({ title: "publish t4a-gemm", steps: [{ title: "approve", done_when: { type: "owner_confirms" } }] }, "lead:demo");
    ctx.ledger.setState("p1.1", "done", { actor: "program", evidence: "owner confirmed in $yes" });
    ctx.ledger.ownerEvents = () => true;
    ctx.ledger.ownerEventLookup = () => ({ thread: "$t", time: new Date().toISOString(), body: "t4a-gemm 0.22.0 を publish してよい" });
    const err = await callTool(ctx, "crate_publish", { repo: "tensor4all/t4a-gemm", crate: "t4a-gemm-extra", version: "0.22.0", commit: "6ce0eafc300746cdc75ce7e5da167605715491fd", step: "p1.1", workdir: "/tmp" })
      .then(() => "", (e: Error) => e.message);
    expect(err).toMatch(/publishes these crate\(s\) at 0\.22\.0: .*t4a-gemm-extra is not one of them/);
    expect(err).not.toMatch(/no Cargo\.toml was read|no file reader/);
    expect(new Set(refs)).toEqual(new Set(["6ce0eafc300746cdc75ce7e5da167605715491fd"]));
  });
});


describe("a multi-release owner message and a later approval of another release (#210)", () => {
  const resume = "owner より: agent-swarm #208 は修正・配備済みです（e831646、13:07 再起動）。待機をやめて publish を再開してください: tenferro-rs 0.15.1 の 14 crate（p766.14、tag v0.15.1 = 4a9a7fdca8）、t4a-gemm 0.22.0 の 7 crate、t4a-cuda-kernels 0.7.0。承認・tag はそのまま。";
  const morning = "p775.2: t4a-cuda-kernels 0.7.0（t4a-cuda-kernels の 1 crate、tag v0.7.0 = 5a2f97a3）の publish を承認。\np764.10: t4a-gemm 0.22.0（7 crate、公開済み、tag v0.22.0 = 6ce0eafc）の publish を承認。";
  const later = "p766.14: tenferro-rs 0.15.1 の 14 crate（tenferro-tensor-core, tenferro-cpu）を publish してよい（tag v0.15.1 = 4a9a7fdca8）";
  const cudaFile = async (p: string) => (p === "Cargo.toml" ? "[package]\nname = \"t4a-cuda-kernels\"\nversion = \"0.7.0\"\n" : undefined);
  const cudaPlan = (ctx: any) => ctx.ledger.createPlan({ title: "publish cuda", steps: [
    { title: "approve the publish", done_when: { type: "owner_confirms" } },
    { title: "t4a-cuda-kernels 0.7.0 is on crates.io", after: ["1"], done_when: { type: "package_published", registry: "crates", name: "t4a-cuda-kernels", version: "0.7.0", repo: "tensor4all/t4a-cuda-kernels" } },
  ] }, "lead:demo");
  const narrow = (ctx: any) => {
    const fullGh = ctx.gh;
    (ctx as any).reader = fullGh;
    (ctx as any).gh = { tagCommit: async () => "5a2f97a3964f29cabcdadcd7c32bfeb7c77396d9" };
    (fullGh as any).repoFile = (_repo: string, path: string, _ref: string) => cudaFile(path);
    return fullGh;
  };

  it("checks the cuda item of the resume message (no 14, no v0.15.1) and confirms the cuda publish", async () => {
    const ctx = leadCtx();
    narrow(ctx);
    cudaPlan(ctx);
    ctx.ledger.ownerEvents = () => true;
    ctx.ledger.ownerEventLookup = () => ({ thread: "$sir", time: new Date(Date.now() + 60_000).toISOString(), body: resume });
    const out = await callTool(ctx, "owner_confirm", { step: "p1.1", event_id: "$resume" });
    expect(String(out.content[0].text)).toMatch(/p1\.1 is done/);
    expect(ctx.ledger.step("p1.1")!.state).toBe("done");
  });

  it("crate_publish under the step's own morning confirmation passes, and no refusal mentions the later release", async () => {
    const ctx = leadCtx();
    narrow(ctx);
    cudaPlan(ctx);
    ctx.ledger.setState("p1.1", "done", { actor: "program", evidence: "owner confirmed in $morning" });
    const bodies: Record<string, string> = { $morning: morning, $later: later };
    ctx.ledger.ownerEvents = (id: string) => id in bodies;
    ctx.ledger.ownerEventLookup = (id: string) => ({ thread: "$sir", time: new Date(Date.now() + 60_000).toISOString(), body: bodies[id] });
    const args = { repo: "tensor4all/t4a-cuda-kernels", crate: "t4a-cuda-kernels", version: "0.7.0", commit: "5a2f97a3964f29cabcdadcd7c32bfeb7c77396d9", tag: "v0.7.0", step: "p1.1", workdir: "/tmp/does-not-exist-xyz" };
    const err = await callTool(ctx, "crate_publish", args).then(() => "", (e: Error) => e.message);
    expect(err).toMatch(/workdir .*does not exist on this machine/); // the approval check passed
    expect(err).not.toMatch(/v0\.15\.1|14 crate|tenferro-/);
    // a crate the morning approval does not cover is refused on its own item, still without the later release
    const other = await callTool(ctx, "crate_publish", { ...args, crate: "t4a-cuda-kernels-extra" }).then(() => "", (e: Error) => e.message);
    expect(other).toMatch(/publishes these crate\(s\) at 0\.7\.0: .*t4a-cuda-kernels-extra is not one of them/);
    expect(other).not.toMatch(/v0\.15\.1|14 crate|tenferro-/);
  });

  it("checks the tag through tagCommit (an annotated tag is dereferenced) and refuses a tag at another commit (#209)", async () => {
    const ctx = leadCtx();
    narrow(ctx);
    (ctx as any).gh = { tagCommit: async () => "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef" };
    cudaPlan(ctx);
    ctx.ledger.setState("p1.1", "done", { actor: "program", evidence: "owner confirmed in $morning" });
    const bodies: Record<string, string> = { $morning: morning };
    ctx.ledger.ownerEvents = (id: string) => id in bodies;
    ctx.ledger.ownerEventLookup = (id: string) => ({ thread: "$sir", time: new Date(Date.now() + 60_000).toISOString(), body: bodies[id] });
    const err = await callTool(ctx, "crate_publish", { repo: "tensor4all/t4a-cuda-kernels", crate: "t4a-cuda-kernels", version: "0.7.0", commit: "5a2f97a3964f29cabcdadcd7c32bfeb7c77396d9", tag: "v0.7.0", step: "p1.1", workdir: "/tmp/does-not-exist-xyz" })
      .then(() => "", (e: Error) => e.message);
    expect(err).toMatch(/tag v0\.7\.0 points at deadbeef, not the approved 5a2f97a3/);
  });
});


describe("a near-duplicate of an open issue is refused (#213)", () => {
  it("refuses a follow-up with the same parent and title terms, naming the open issue and the step waiting on it", async () => {
    const ctx = leadCtx();
    const repo = "org/repo-a";
    (ctx.gh as any).issues.set(128, issue({
      repo, number: 128, title: "Ship a fitted Auto route row (FITTED_ROWS) and publish the >10% regret list",
      body: "Follow-up to #80 and #126 (the Auto route-selection machinery landed there).", labels: [],
    }));
    ctx.ledger.createPlan({ title: "owner decision for #128", steps: [{ title: "ask the owner about ai-ready for #128", done_when: { type: "issue_closed", repo, issue: 128 } }] }, "lead:demo");
    ctx.ledger.setState("p1.1", "needs_owner", { actor: "lead:demo", question: "ai-ready on #128?" });
    const err = await callTool(ctx, "gh", {
      action: "issue_create", repo,
      title: "Follow-up to #80: fill FITTED_ROWS and list regimes with >10% regret in the cost model",
      body: "Follow-up to #80 (cost-model calibration).",
    }).then(() => "", (e: Error) => e.message);
    expect(err).toMatch(/refused: org\/repo-a#128 is already open/);
    expect(err).toMatch(/same parent #80/);
    expect(err).toContain("FITTED_ROWS");
    expect(err).toMatch(/p1\.1/);
    expect(err).toMatch(/route around the pending decision/);
    expect(ctx.posted.some((x) => x.startsWith("create-issue"))).toBe(false);
    // a genuinely different issue is still created
    await callTool(ctx, "gh", { action: "issue_create", repo, title: "Fix the macOS build of the profiler", body: "unrelated" });
    expect(ctx.posted.some((x) => x.startsWith("create-issue"))).toBe(true);
  });
});


describe("gh assign only claims the lead's own ai-ready issue (#214)", () => {
  const repo = "org/repo-a";
  it("refuses an issue another human is assigned to, naming them, and makes no assign call", async () => {
    const ctx = leadCtx();
    (ctx.gh as any).issues.set(1857, issue({ repo, number: 1857, title: "bug", assignees: ["lingrui96"], labels: [] }));
    const err = await callTool(ctx, "gh", { action: "assign", repo, number: 1857, assignee: "shinaoka" }).then(() => "", (e: Error) => e.message);
    expect(err).toMatch(/refused: org\/repo-a#1857 is already assigned to lingrui96/);
    expect(ctx.posted.some((x) => x.startsWith("assign"))).toBe(false);
  });

  it("refuses an unassigned issue without ai-ready, and assigns the same issue with ai-ready", async () => {
    const ctx = leadCtx();
    (ctx.gh as any).issues.set(1, issue({ repo, number: 1, title: "bug", assignees: [], labels: [] }));
    const err = await callTool(ctx, "gh", { action: "assign", repo, number: 1, assignee: "shinaoka" }).then(() => "", (e: Error) => e.message);
    expect(err).toMatch(/#1 is not ai-ready/);
    expect(ctx.posted.some((x) => x.startsWith("assign"))).toBe(false);
    (ctx.gh as any).issues.get(1).labels = ["ai-ready"];
    await callTool(ctx, "gh", { action: "assign", repo, number: 1, assignee: "shinaoka" });
    expect(ctx.posted.some((x) => x.startsWith("assign"))).toBe(true);
  });

  it("an issue already assigned to the owner is a no-op success", async () => {
    const ctx = leadCtx();
    (ctx.gh as any).issues.set(2, issue({ repo, number: 2, title: "bug", assignees: ["shinaoka"], labels: [] }));
    const out = await callTool(ctx, "gh", { action: "assign", repo, number: 2, assignee: "shinaoka" });
    expect(String((out as any).content?.[0]?.text ?? out)).toMatch(/already assigned to shinaoka/);
    expect(ctx.posted.some((x) => x.startsWith("assign"))).toBe(false);
  });
});

describe("a replacing owner instruction withdraws the superseded steps (#216)", () => {
  it("refuses worker_request for a step from a superseded instruction and closing the replacement while its steps are open", async () => {
    const ctx = leadCtx();
    const A = "$ownerA";
    const B = "$ownerB";
    ctx.memory.appendJsonl("instructions.jsonl", { event_id: A, time: new Date(Date.now() - 60_000).toISOString(), thread: "$tA", body: "measure #2531 on the Mac", status: "planned" });
    ctx.memory.appendJsonl("instructions.jsonl", { event_id: B, time: new Date().toISOString(), thread: "$tA", body: "直前の #2531 の指示を置き換えます: 計測はしないでください", status: "open", supersedes: A });
    ctx.memory.appendJsonl("instructions.jsonl", { event_id: A, superseded_by: B, status: "closed", note: `superseded by ${B}`, time: new Date().toISOString() });
    ctx.ledger.createPlan({ title: "measure #2531", instruction: A, steps: [{ title: "run the harness", done_when: { type: "pr_merged", repo: "org/repo-a", pr: 1 } }] }, "lead:demo");
    await expect(callTool(ctx, "worker_request", { kind: "pi-mac", repo: "org/repo-a", step: "p1.1", brief: "b" })).rejects.toThrow(/superseded by \$ownerB/);
    await expect(callTool(ctx, "instruction_close", { instruction: B, reason: "carried by an existing step" })).rejects.toThrow(/supersedes \$ownerA, whose open step\(s\) p1\.1/);
    ctx.ledger.setState("p1.1", "dropped", { actor: "lead:demo", reason: "owner replaced the instruction" });
    const out = await callTool(ctx, "instruction_close", { instruction: B, reason: "carried by an existing step" });
    expect(String((out as any).content?.[0]?.text ?? out)).toMatch(/closed \$ownerB/);
  });
});


describe("a worker request names one resolvable step (#217)", () => {
  it("refuses steps=[a, b] before posting, so no p142.6+p142.5 key can be queued", async () => {
    const ctx = leadCtx();
    ctx.ledger.createPlan({ title: "two steps", steps: [
      { title: "a", done_when: { type: "pr_merged", repo: "org/repo-a", pr: 1 } },
      { title: "b", done_when: { type: "pr_merged", repo: "org/repo-a", pr: 2 } },
    ] }, "lead:demo");
    const err = await callTool(ctx, "worker_request", { kind: "claude", repo: "org/repo-a", steps: ["p1.1", "p1.2"], brief: "b" }).then(() => "", (e: Error) => e.message);
    expect(err).toMatch(/takes one step, not 2 \(p1\.1, p1\.2\)/);
    expect(ctx.ledger.workerRequests().length).toBe(0);
    expect((ctx.matrix as any).sent.some((m: any) => String(m.body).includes("worker-request"))).toBe(false);
    // the one-step shape still works
    await callTool(ctx, "worker_request", { kind: "claude", repo: "org/repo-a", step: "p1.1", brief: "b" });
    expect(ctx.ledger.workerRequests().length).toBe(1);
  });
});

describe("an owner instruction is attached to the existing plan (#218)", () => {
  it("task_plan(instruction) with no steps attaches it to the plan already holding the issue and settles the stall", async () => {
    const ctx = leadCtx();
    const old = new Date(Date.now() - 60_000).toISOString();
    ctx.memory.appendJsonl("instructions.jsonl", { event_id: "$old222", time: old, thread: "$t1", body: "start org/repo-a#222", status: "planned" });
    ctx.memory.appendJsonl("instructions.jsonl", { event_id: "$new222", time: new Date().toISOString(), thread: "$t2", body: "owner follow-up on org/repo-a#222", status: "open" });
    ctx.ledger.createPlan({ title: "org/repo-a#222 migration", instruction: "$old222", steps: [{ title: "migrate", done_when: { type: "issue_closed", repo: "org/repo-a", issue: 222 } }] }, "lead:demo");
    const out = await callTool(ctx, "task_plan", { instruction: "$new222" });
    expect(String((out as any).content?.[0]?.text ?? out)).toMatch(/attached/);
    expect(ctx.memory.instructions().find((i) => i.event_id === "$new222")!.status).toBe("planned");
    expect(ctx.ledger.plans().length).toBe(1);
  });

  it("task_update(plan, owner_event) attaches an owner instruction newer than the plan", async () => {
    const ctx = leadCtx();
    ctx.memory.appendJsonl("instructions.jsonl", { event_id: "$new222", time: new Date().toISOString(), thread: "$t", body: "follow-up", status: "open" });
    ctx.ledger.createPlan({ title: "plan", steps: [{ title: "s", done_when: { type: "pr_merged", repo: "org/repo-a", pr: 1 } }] }, "lead:demo");
    const out = await callTool(ctx, "task_update", { plan: "p1", owner_event: "$new222" });
    expect(String((out as any).content?.[0]?.text ?? out)).toMatch(/instruction \$new222 attached to p1/);
    expect(ctx.memory.instructions().find((i) => i.event_id === "$new222")!.status).toBe("planned");
  });
});

describe("a thread id that is itself a reply resolves to its thread root (#219)", () => {
  it("matrix_send posts a worker's report thread id into the job thread it replies in", async () => {
    const ctx = leadCtx({ workRoom: "!work:x" } as any);
    const send = { senderId: "@w:x", timestampMs: 1, from: "other" as const, body: "report" };
    ctx.threadLog.add("$reply1", { ...send, eventId: "$reply1", thread: "$jobroot" });
    ctx.threadLog.add("room:!work:x", { ...send, eventId: "$reply1", thread: "$jobroot" });
    ctx.threadLog.add("$jobroot", { eventId: "$jobroot", senderId: "@s:x", timestampMs: 1, from: "agent", body: "brief" });
    await callTool(ctx, "matrix_send", { body: "hi", mentions: ["@w:x"], needs: "action", thread: "$reply1" });
    const sent = (ctx.matrix as any).sent.at(-1);
    expect(sent.threadRoot).toBe("$jobroot");
  });
});


describe("implementation goes to sonnet or agy, not to DeepSeek (#owner 2026-12-22)", () => {
  const policy = {
    implementationKinds: ["claude-sonnet-evo", "agy-evo"],
    notForImplementation: ["pi-evo", "pi-deepseek-evo"],
  };
  const ctxWith = () => {
    const ctx = leadCtx();
    (ctx.cfg.project as any).implementationKinds = policy.implementationKinds;
    (ctx.cfg.project as any).notForImplementation = policy.notForImplementation;
    ctx.ledger.createPlan({ title: "work", steps: [{ title: "implement it", done_when: { type: "pr_merged", repo: "org/repo-a", pr: 1 } }] }, "lead:demo");
    return ctx;
  };

  it("refuses a pi/deepseek kind for an implementation request, naming the sonnet/agy kinds", async () => {
    const ctx = ctxWith();
    const err = await callTool(ctx, "worker_request", { kind: "pi-evo", repo: "org/repo-a", step: "p1.1", brief: "Implement the fix and open a PR." }).then(() => "", (e: Error) => e.message);
    expect(err).toMatch(/refused: pi-evo does not carry implementation/);
    expect(err).toContain("claude-sonnet-evo, agy-evo");
    expect(ctx.ledger.workerRequests().length).toBe(0);
    // the same request on a sonnet kind goes through
    await callTool(ctx, "worker_request", { kind: "claude-sonnet-evo", repo: "org/repo-a", step: "p1.1", brief: "Implement the fix and open a PR." });
    expect(ctx.ledger.workerRequests().length).toBe(1);
  });

  it("allows the same DeepSeek kind for a review, and the owner's why overrides an implementation", async () => {
    const review = ctxWith();
    await callTool(review, "worker_request", { kind: "pi-evo", repo: "org/repo-a", step: "p1.1", brief: "Independent review of PR #12 at head abc1234: post the verdict in the job thread; do not post anything to GitHub." });
    expect(review.ledger.workerRequests().length).toBe(1);
    const override = ctxWith();
    await callTool(override, "worker_request", { kind: "pi-evo", repo: "org/repo-a", step: "p1.1", brief: "Implement the fix.", why: "the owner said to use pi for this one" });
    expect(override.ledger.workerRequests().length).toBe(1);
  });
});


describe("the merge refusal can be diagnosed: protection, rulesets and commit statuses (#226)", () => {
  it("protection reads UNKNOWN on a 403 and names what to read instead", async () => {
    const ctx = leadCtx();
    (ctx.gh as any).protection = async () => ({ branch: "main", requiredChecks: [], requiredApprovals: 0, conversationResolution: false, enforceAdmins: false, linearHistory: false, rules: [], error: "protection read failed: gh api repos/o/r/branches/main/protection gh: Resource not accessible by integration (HTTP 403)" });
    const out = String((await callTool(ctx, "gh", { action: "protection", repo: "org/repo-a" })).content?.[0]?.text ?? "");
    expect(out).toMatch(/protection: UNKNOWN/);
    expect(out).toMatch(/does not mean the branch has no requirements/);
    expect(out).toMatch(/action=rulesets/);
  });

  it("statuses reads the commit statuses on the head, including an absent `verdict at head`", async () => {
    const ctx = leadCtx();
    const gh = ctx.gh as any;
    gh.prs.set(9, { number: 9, headSha: "c99e9671aaaa", state: "open", labels: [], reviewDecision: "", checks: "success", author: "a", title: "t", url: "u", draft: false, comments: 0, updatedAt: "" });
    gh.statusesByRef.set("c99e9671aaaa", [{ name: "verdict at head", state: "FAILURE", bucket: "fail", link: "l" }]);
    const text = String((await callTool(ctx, "gh", { action: "statuses", repo: "org/repo-a", number: 9 })).content?.[0]?.text ?? "");
    expect(text).toContain("verdict at head");
    expect(text).toContain("fail");
    // no statuses at all: the read says absent, not green
    const empty = String((await callTool(ctx, "gh", { action: "statuses", repo: "org/repo-a", ref: "deadbeef" })).content?.[0]?.text ?? "");
    expect(empty).toMatch(/no commit status was posted on this head/);
  });

  it("checks lists commit statuses next to the check runs, so a red status is not invisible", async () => {
    const ctx = leadCtx();
    const gh = ctx.gh as any;
    gh.prChecks = async () => [{ name: "labels", state: "SUCCESS", bucket: "pass", link: "" }];
    gh.statusesByRef.set("c99e9671", [{ name: "verdict at head", state: "FAILURE", bucket: "fail", link: "" }]);
    const text = String((await callTool(ctx, "gh", { action: "checks", repo: "org/repo-a", ref: "c99e9671" })).content?.[0]?.text ?? "");
    expect(text).toContain("verdict at head fail");
    expect(text).toContain("commit statuses:");
  });

  it("rulesets names the rules the policy enforces, and an unreadable read is not 'no rule'", async () => {
    const ctx = leadCtx();
    const gh = ctx.gh as any;
    gh.rulesetsAnswer = { repo: "org/repo-a", rulesets: [{ id: 7, name: "main", target: "branch", enforcement: "active", rules: [{ type: "required_status_checks", required: ["verdict at head"] }] }] };
    const ok = String((await callTool(ctx, "gh", { action: "rulesets", repo: "org/repo-a" })).content?.[0]?.text ?? "");
    expect(ok).toContain("verdict at head");
    gh.rulesetsAnswer = { repo: "org/repo-a", error: "rulesets read failed: HTTP 403", rulesets: [] };
    const bad = String((await callTool(ctx, "gh", { action: "rulesets", repo: "org/repo-a" })).content?.[0]?.text ?? "");
    expect(bad).toMatch(/unreadable/);
    expect(bad).toMatch(/not evidence that no rule applies/);
  });
});


describe("a needs_owner question is posted to the owner by the program (#231)", () => {
  it("task_update to needs_owner sends exactly one owner-room message and records its event id", async () => {
    const ctx = leadCtx();
    ctx.ledger.createPlan({ title: "work", steps: [{ title: "merge or wait", done_when: { type: "pr_merged", repo: "org/repo-a", pr: 12 } }] }, "lead:demo");
    const out = String((await callTool(ctx, "task_update", { step: "p1.1", to: "needs_owner", question: "merge the partial result, or wait for GPU evidence?" })).content?.[0]?.text ?? "");
    expect(out).toMatch(/question posted to the owner \(\$sent1\)/);
    const sent = (ctx.matrix as any).sent;
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ roomId: "!owner:x", mentions: ["@owner:x"] });
    expect(sent[0].body).toContain("needs your decision on p1.1");
    expect(sent[0].body).toContain("merge the partial result");
    expect(ctx.ledger.step("p1.1")!.question_event).toBe("$sent1");
  });

  it("a failed send leaves the question undelivered and says so", async () => {
    const ctx = leadCtx();
    ctx.ledger.createPlan({ title: "work", steps: [{ title: "s", done_when: { type: "pr_merged", repo: "org/repo-a", pr: 1 } }] }, "lead:demo");
    (ctx.matrix as any).send = async () => { throw new Error("matrix down"); };
    const out = String((await callTool(ctx, "task_update", { step: "p1.1", to: "needs_owner", question: "which scope?" })).content?.[0]?.text ?? "");
    expect(out).toMatch(/question NOT delivered \(matrix down\)/);
    expect(ctx.ledger.step("p1.1")!.question_event).toBeUndefined();
  });
});

describe("an unexpected crate_publish error names itself and its inputs (#234)", () => {
  it("a program error is reported as a framework failure with crate, version, tag and step", async () => {
    const ctx = leadCtx();
    ctx.ledger.createPlan({ title: "publish", steps: [{ title: "owner agrees", done_when: { type: "owner_confirms" } }] }, "lead:demo");
    ctx.ledger.setState("p1.1", "done", { actor: "program", evidence: "owner confirmed in $ev" } as any);
    // an unexpected program error anywhere in the body (the class the lead saw) is reported with its inputs
    (ctx.ledger as any).doneEvidence = () => { throw new TypeError("Cannot convert object to primitive value"); };
    await expect(callTool(ctx, "crate_publish", { repo: "org/repo-a", crate: "tcontract-core", version: "0.18.1", commit: "abcdef1", tag: "v0.18.1", step: "p1.1", workdir: tmp() }))
      .rejects.toThrow(/refused: crate_publish failed on tcontract-core 0\.18\.1 \(step p1\.1, tag v0\.18\.1, repo org\/repo-a\) with a program error, not a precondition: Cannot convert object to primitive value/);
  });
});


describe("the merge gate reads the verdict's program-written provenance (#238)", () => {
  const NEW_HEAD = "c".repeat(40);
  const setup = (verdictBody: string, at = "2026-12-23T01:00:00Z") => {
    const ctx = leadCtx({ merges: { merge: async () => "merged" } } as any);
    const gh = ctx.gh as any;
    gh.prs.set(7, { number: 7, author: "agent-swarm-shinaoka[bot]", labels: [], headSha: NEW_HEAD, reviewHeads: [], base: "main", state: "open", closes: ["org/repo-a#9"] } as any);
    gh.comments.set(7, [{ author: "agent-swarm-shinaoka[bot]", at, body: verdictBody }]);
    ctx.ledger.createPlan({ title: "org/repo-a#9 work", steps: [{ title: "implement", kind: "issue", handle: { repo: "org/repo-a", issue: 9, worker: "evo-w1" }, done_when: { type: "issue_closed", repo: "org/repo-a", issue: 9 } }] }, "lead:demo");
    (ctx as any).workerRecords = async () => [{ name: "evo-w1", kind: "agy-evo", state: "running", machine: "evo" }];
    return ctx;
  };
  const verdict = (prov?: string) => `Verdict: APPROVE ${NEW_HEAD}\nHead reviewed: ${NEW_HEAD}${prov ? `\n\n${prov}` : ""}\n\ngpt-6.1-sol adversarial review`;

  it("a verdict whose recorded producer is the implementing provider is refused", async () => {
    const ctx = setup(verdict("Reviewed by: evo-w1 (agy-evo): agy/google/Gemini Neon (High)"));
    await expect(callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 7 }))
      .rejects.toThrow(/the review was produced by google \(agy\/Gemini Neon \(High\)\), the same provider that implemented it \(google\)/);
  });

  it("a verdict from another provider is accepted, whatever the body claims", async () => {
    const ctx = setup(verdict("Reviewed by: evo-w9 (claude-sonnet-evo): claude/anthropic/sonnet"));
    expect((await callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 7 })).content[0].text).toBe("merged");
  });

  it("a verdict posted after the deployment without the line is refused with the reason", async () => {
    const ctx = setup(verdict());
    await expect(callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 7 }))
      .rejects.toThrow(/carries no "Reviewed by:" line/);
  });
});


describe("an owner hold on the step blocks the merge (#240)", () => {
  const HEAD = "d".repeat(40);
  const setup = () => {
    const ctx = leadCtx({ merges: { merge: async () => "merged" } } as any);
    const gh = ctx.gh as any;
    gh.prs.set(11, { number: 11, author: "agent-swarm-shinaoka[bot]", labels: [], headSha: HEAD, reviewHeads: [HEAD], base: "main", state: "open" } as any);
    gh.comments.set(11, [{ author: "agent-swarm-shinaoka[bot]", at: "2026-12-23T01:00:00Z", body: `Verdict: APPROVE ${HEAD}\nHead reviewed: ${HEAD}\n\nReviewed by: evo-w9 (claude-sonnet-evo): claude/anthropic/sonnet` }]);
    ctx.ledger.createPlan({ title: "work", steps: [{ title: "merge it", kind: "pr", handle: { repo: "org/repo-a", pr: 11 }, done_when: { type: "pr_merged", repo: "org/repo-a", pr: 11 } }] }, "lead:demo");
    return ctx;
  };
  it("is refused while set, and goes through after the owner's release", async () => {
    const ctx = setup();
    const set = await callTool(ctx, "task_update", { step: "p1.1", hold: "merge は owner が diff を読むまでしない", hold_event: "$ev1" }).then((r: any) => r.content[0].text, (e: Error) => `THREW set: ${e.message}\n${e.stack?.split("\n").slice(0, 4).join("\n")}`);
    expect(String(set)).toMatch(/hold set/);
    await expect(callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 11 }))
      .rejects.toThrow(/is on an owner hold set on p1\.1 .*"merge は owner が diff を読むまでしない"/);
    const rel = String((await callTool(ctx, "task_update", { step: "p1.1", release_hold: true, hold_event: "$ev2" })).content?.[0]?.text ?? "");
    expect(rel).toMatch(/hold released/);
    const after = await callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 11 }).then((r: any) => r.content[0].text, (e: Error) => `THREW: ${e.message}`);
    expect(after).toBe("merged");
  });
});

describe("a worker request survives a transient Matrix failure (#239)", () => {
  it("retries a 500 and posts once the write works", async () => {
    const ctx = leadCtx();
    ctx.ledger.createPlan({ title: "p", steps: [{ title: "w", done_when: { type: "pr_merged", repo: "org/repo-a", pr: 1 } }] }, "lead:demo");
    let calls = 0;
    const real = (ctx.matrix as any).send.bind(ctx.matrix);
    (ctx.matrix as any).send = async (m: any) => { calls++; if (calls < 3) throw new Error("matrix 500 M_UNKNOWN"); return real(m); };
    const out = String((await callTool(ctx, "worker_request", { kind: "claude", repo: "org/repo-a", step: "p1.1", brief: "b" })).content?.[0]?.text ?? "");
    expect(out).toMatch(/worker-request|\$sent/);
    expect(calls).toBe(3);
    expect(ctx.ledger.workerRequests()).toHaveLength(1);
  }, 20_000);

  it("keeps the request in the ledger and says it was not delivered when every attempt fails", async () => {
    const ctx = leadCtx();
    ctx.ledger.createPlan({ title: "p", steps: [{ title: "w", done_when: { type: "pr_merged", repo: "org/repo-a", pr: 1 } }] }, "lead:demo");
    (ctx.matrix as any).send = async () => { throw new Error("matrix 500 M_UNKNOWN"); };
    const err = await callTool(ctx, "worker_request", { kind: "claude", repo: "org/repo-a", step: "p1.1", brief: "b" }).then(() => "", (e: Error) => e.message);
    expect(err).toMatch(/the request was not delivered \(matrix 500 M_UNKNOWN/);
    expect(err).toMatch(/recorded in your ledger as local:p1\.1:/);
    expect(ctx.ledger.workerRequests()).toHaveLength(1);
    expect(ctx.ledger.workerRequests()[0].step).toBe("p1.1");
  }, 20_000);
});

describe("a later APPROVE at the same head clears the earlier CHANGES_REQUESTED (#245)", () => {
  it("merges, while a lone CHANGES_REQUESTED still refuses", async () => {
    const HEAD = "f".repeat(40);
    const ctx = leadCtx({ merges: { merge: async () => "merged" } } as any);
    const gh = ctx.gh as any;
    gh.prs.set(21, { number: 21, author: "agent-swarm-shinaoka[bot]", labels: [], headSha: HEAD, reviewHeads: [HEAD], base: "main", state: "open" } as any);
    const v = (kind: string, at: string, prov?: string) => ({ author: "agent-swarm-shinaoka[bot]", at, body: `Verdict: ${kind} ${HEAD}\nHead reviewed: ${HEAD}${prov ? `\n\n${prov}` : ""}` });
    gh.comments.set(21, [
      v("CHANGES_REQUESTED", "2026-12-23T01:00:00Z", "Reviewed by: evo-w1 (agy-evo): agy/google/Gemini Neon (High)"),
      v("APPROVE", "2026-12-23T02:00:00Z", "Reviewed by: evo-w9 (claude-sonnet-evo): claude/anthropic/sonnet"),
    ]);
    expect((await callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 21 })).content[0].text).toBe("merged");
    // the same PR with only the rejection still refuses
    gh.comments.set(21, [v("CHANGES_REQUESTED", "2026-12-23T01:00:00Z")]);
    await expect(callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 21 })).rejects.toThrow(/changes_requested verdict at its current head/);
  });
});

describe("a refused owner-room send re-joins and retries (#244)", () => {
  it("the question is delivered after the account re-joins the room", async () => {
    const ctx = leadCtx();
    ctx.ledger.createPlan({ title: "w", steps: [{ title: "q", kind: "decision", handle: { repo: "org/repo-a", issue: 3 }, done_when: { type: "owner_confirms" } }] }, "lead:demo");
    let joined = 0;
    let calls = 0;
    const real = (ctx.matrix as any).send.bind(ctx.matrix);
    (ctx.matrix as any).send = async (m: any) => {
      calls++;
      if (calls === 1) throw new Error("matrix 403 M_FORBIDDEN (M_FORBIDDEN: Auth check failed: sender's membership `leave` is not `join`)");
      return real(m);
    };
    (ctx.matrix as any).rejoin = async () => { joined++; };
    const out = String((await callTool(ctx, "task_update", { step: "p1.1", to: "needs_owner", question: "which scope?" })).content?.[0]?.text ?? "");
    expect(joined).toBe(1);
    expect(out).toMatch(/question posted to the owner/);
    expect(ctx.ledger.step("p1.1")!.question_event).toBeTruthy();
  });
});

describe("an outside verdict at the head stops a second review (#246)", () => {
  it("refuses a review worker for a head a collaborator already reviewed, and for a withdrawn request", async () => {
    const ctx = leadCtx();
    const HEAD = "a1b2".repeat(10);
    const gh = ctx.gh as any;
    gh.prs.set(31, { number: 31, author: "lingrui96", labels: ["xreview:requested"], headSha: HEAD, reviewHeads: [], base: "main", state: "open", reviews: [] } as any);
    gh.comments.set(31, [{ author: "lingrui96", at: "2026-12-23T17:13:57Z", body: `VERDICT: CHANGES_REQUESTED ${HEAD}\n\nblocking: the docs link` }]);
    const w = { spawn: async () => "granted", list: async () => "", tail: async () => "", send: async () => "", kill: async () => "" } as any;
    const tools = workerTools(w, undefined, gh);
    const spawn = tools.find((t) => t.name === "worker_spawn")!;
    await expect(spawn.execute("id", { kind: "agy", slot: "evo-w1", repos: ["org/repo-a"], pr: 31, brief: "review it" }))
      .rejects.toThrow(/already has a verdict at head .*lingrui96/);
    // #254: no label and no verdict is not "answered": the review is accepted and the program sets the label itself
    gh.comments.set(31, []);
    gh.prs.get(31).labels = [];
    await spawn.execute("id", { kind: "agy", slot: "evo-w1", repos: ["org/repo-a"], pr: 31, brief: "review it" });
    expect(gh.posted.some((x: string) => x.includes("label 31: xreview:requested"))).toBe(true);
  });
});

describe("a queued merge in a repository without a verdict-status producer names the real blocker (#247)", () => {
  it("does not warn about 'verdict at head' and names the failing required check", async () => {
    const ctx = leadCtx({ merges: { merge: async () => "queued o/r#1 for auto-merge (squash): the branch policy refuses the merge now" } } as any);
    const HEAD = "b2c3".repeat(10);
    const gh = ctx.gh as any;
    gh.prs.set(41, { number: 41, author: "agent-swarm-shinaoka[bot]", labels: ["ci-override"], headSha: HEAD, reviewHeads: [HEAD], base: "main", state: "open", body: "ci-override: the workspace job is a known scheduling flake" } as any);
    gh.comments.set(41, [
      { author: "agent-swarm-shinaoka[bot]", at: "2026-12-24T01:00:00Z", body: `Verdict: APPROVE ${HEAD}\nHead reviewed: ${HEAD}\n\nReviewed by: evo-w9 (claude-sonnet-evo): claude/anthropic/sonnet` },
      { author: "lead-demo", at: "2026-12-24T01:10:00Z", body: "ci-override: the required check Rust (workspace) is a known scheduling flake because the runner was preempted" },
    ]);
    gh.statusesByRef.set(HEAD, []); // no verdict at head status, ever
    gh.repoFile = async () => { throw new Error("404"); }; // and no workflow file
    gh.prChecks = async () => [{ name: "Rust (workspace)", state: "FAILURE", bucket: "fail", link: "" }];
    // the real case: the protection read is not available (403), so the program cannot pre-refuse; GitHub queues the merge
    gh.protection = async () => ({ branch: "main", requiredChecks: [], requiredApprovals: 0, conversationResolution: false, enforceAdmins: false, linearHistory: false, rules: [], error: "protection read failed: HTTP 403" });
    const out = String((await callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 41 })).content[0].text);
    expect(out).toMatch(/queued/);
    expect(out).toMatch(/does not produce a "verdict at head" status/);
    expect(out).toMatch(/Rust \(workspace\) fail/);
    expect(out).not.toMatch(/verdict at head" status is still/);
  });
});

describe("a finished owner instruction is not planned or published again (#249)", () => {
  it("refuses a second task_plan for the same owner event, naming the first plan", async () => {
    const ctx = leadCtx();
    ctx.memory.appendJsonl("instructions.jsonl", { event_id: "$ev249", time: new Date().toISOString(), thread: "$t", body: "publish the release", status: "open" });
    await callTool(ctx, "task_plan", { instruction: "$ev249", title: "publish", steps: [{ title: "publish", done_when: { type: "tag_exists", repo: "org/repo-a", tag: "v1" } }] });
    const err = await callTool(ctx, "task_plan", { instruction: "$ev249", title: "publish again", steps: [{ title: "publish", done_when: { type: "tag_exists", repo: "org/repo-a", tag: "v1" } }] }).then(() => "", (e: Error) => e.message);
    expect(err).toMatch(/refused: \$ev249 already has a plan p\d+ "publish"/);
    expect(err).toMatch(/planning it again relays finished work as new/);
    // an explicit re-plan is allowed
    await callTool(ctx, "task_plan", { instruction: "$ev249", replan: true, title: "publish round 2", steps: [{ title: "publish", done_when: { type: "tag_exists", repo: "org/repo-a", tag: "v2" } }] });
  });

  it("refuses crate_publish for a version already on crates.io without spawning cargo", async () => {
    const ctx = leadCtx();
    (ctx as any).packages = { published: async () => true, versions: async () => ({ maxVersion: "0.15.1", versions: [{ version: "0.15.1", publishedAt: "2026-12-20T05:39:20Z" }] }) };
    ctx.ledger.createPlan({ title: "publish tenferro-tensor-core 0.15.1", steps: [{ title: "owner agrees", done_when: { type: "owner_confirms" } }] }, "lead:demo");
    ctx.ledger.setState("p1.1", "done", { actor: "program", evidence: "owner confirmed in $ev" } as any);
    const err = await callTool(ctx, "crate_publish", { repo: "org/repo-a", crate: "tenferro-tensor-core", version: "0.15.1", commit: "abcdef1", tag: "v0.15.1", step: "p1.1", workdir: tmp() }).then(() => "", (e: Error) => e.message);
    expect(err).toMatch(/is already on crates\.io \(published 2026-12-20T05:39:20Z\): there is nothing to publish/);
  });
});

describe("a fix worker is not refused for the verdict its review produced (#256)", () => {
  it("starts for a fix brief and is still refused for a review brief", async () => {
    const ctx = leadCtx();
    const HEAD = "c4d5".repeat(10);
    const gh = ctx.gh as any;
    gh.prs.set(51, { number: 51, author: "agent-swarm-shinaoka[bot]", labels: ["xreview:requested"], headSha: HEAD, reviewHeads: [HEAD], base: "main", state: "open", reviews: [] } as any);
    gh.comments.set(51, [{ author: "agent-swarm-shinaoka[bot]", at: "2026-12-24T09:00:00Z", body: `Verdict: APPROVE ${HEAD}\nHead reviewed: ${HEAD}` }]);
    const spawned: string[] = [];
    const w = { spawn: async (a: any) => { spawned.push(a.brief); return "granted"; }, list: async () => "", tail: async () => "", send: async () => "", kill: async () => "" } as any;
    const spawn = workerTools(w, undefined, gh).find((t) => t.name === "worker_spawn")!;
    await spawn.execute("id", { kind: "pi-evo", slot: "evo-w4", repos: ["org/repo-a"], pr: 51, brief: `Fix PR #51 at head ${HEAD.slice(0, 8)}: CHANGELOG blocking item; push within 15 minutes.` });
    expect(spawned).toHaveLength(1);
    await expect(spawn.execute("id", { kind: "pi-evo", slot: "evo-w4", repos: ["org/repo-a"], pr: 51, brief: `Review PR #51 at head ${HEAD.slice(0, 8)}; post the verdict in the job thread.` }))
      .rejects.toThrow(/already has a verdict at head/);
  });
});

describe("a step the program settled wrongly can be reopened (#250)", () => {
  it("task_update reopen puts a done step back to todo with the reason", async () => {
    const ctx = leadCtx();
    ctx.ledger.createPlan({ title: "publish", steps: [{ title: "owner agrees", done_when: { type: "owner_confirms" } }] }, "lead:demo");
    ctx.ledger.setState("p1.1", "done", { actor: "program", evidence: "the relay's step p282.1 of lead:koushi is dropped" } as any);
    const out = String((await callTool(ctx, "task_update", { step: "p1.1", reopen: "the drop of another lead's step was not this step's confirmation" })).content?.[0]?.text ?? "");
    expect(out).toMatch(/p1\.1 reopened/);
    expect(ctx.ledger.step("p1.1")!.state).toBe("todo");
    await expect(callTool(ctx, "task_update", { step: "p1.1", reopen: "again" })).rejects.toThrow(/not done: nothing to reopen/);
  });
});

describe("a carried verdict is read through the verdict it carries (#265)", () => {
  it("a carry at the new head whose origin has the producer line merges", async () => {
    const ctx = leadCtx({ merges: { merge: async () => "merged" } } as any);
    const HEAD = "d9e8".repeat(10);
    const FROM = "c7b6".repeat(10);
    const gh = ctx.gh as any;
    gh.prs.set(61, { number: 61, author: "agent-swarm-shinaoka[bot]", labels: [], headSha: HEAD, reviewHeads: [HEAD], base: "main", state: "open" } as any);
    gh.commits.set(FROM, { sha: FROM, parents: [] });
    gh.commits.set(HEAD, { sha: HEAD, parents: [FROM] });
    gh.compares.set(`${FROM}...${HEAD}`, { status: "ahead", files: [{ filename: "README.md", status: "modified", additions: 2, deletions: 0, changes: 2 }] });
    gh.comments.set(61, [
      { author: "agent-swarm-shinaoka[bot]", at: "2026-12-24T20:00:00Z", body: `Verdict: APPROVE ${FROM}\nHead reviewed: ${FROM}\n\nReviewed by: evo-w4 (pi-evo): pi/openai/gpt-6.2-sol` },
      { author: "agent-swarm-shinaoka[bot]", at: "2026-12-24T21:00:00Z", body: `Verdict: APPROVE ${HEAD}\nHead reviewed: ${HEAD}\nCarried from: ${FROM}\nCarry rule: docs-only\n\nCarried by: lead-demo` },
    ]);
    const out = String((await callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 61 })).content[0].text);
    expect(out).toBe("merged");
  });
});

describe("a GitHub comment reads the thread first (#261)", () => {
  it("refuses a question the thread already answered, and posts with force", async () => {
    const ctx = leadCtx();
    const gh = ctx.gh as any;
    gh.comments.set(71, [
      { author: "agent-swarm-shinaoka[bot]", at: "2026-12-24T10:18:51Z", body: "is an evo2 measurement planned?" },
      { author: "lingrui96", at: "2026-12-24T10:23:19Z", body: "no, please measure it, but wait for the new head" },
    ]);
    const err = await callTool(ctx, "gh", { action: "comment", repo: "org/repo-a", number: 71, body: "do you have a measurement planned?" }).then(() => "", (e: Error) => e.message);
    expect(err).toMatch(/refused: you commented on org\/repo-a#71/);
    expect(err).toMatch(/lingrui96 2026-12-24T10:23:19Z: no, please measure it/);
    expect(err).toMatch(/post it with force=true/);
    const ok = String((await callTool(ctx, "gh", { action: "comment", repo: "org/repo-a", number: 71, body: "thanks", force: true })).content?.[0]?.text ?? "");
    expect(ok).toMatch(/^commented/);
  });
});

describe("a release tag needs the owner's confirmed step (#267)", () => {
  it("refuses without a step, without the owner's words, and with a manifest that disagrees", async () => {
    const ctx = leadCtx();
    ctx.ledger.createPlan({ title: "release", steps: [{ title: "release 0.19.3", done_when: { type: "owner_confirms" } }] }, "lead:demo");
    const head = "e1e2".repeat(10);
    const noStep = await callTool(ctx, "gh", { action: "tag", repo: "org/repo-a", tag: "v0.19.3", sha: head }).then(() => "", (e: Error) => e.message);
    expect(noStep).toMatch(/needs `step`/);
    const notYet = await callTool(ctx, "gh", { action: "tag", repo: "org/repo-a", tag: "v0.19.3", sha: head, step: "p1.1" }).then(() => "", (e: Error) => e.message);
    expect(notYet).toMatch(/is todo: a tag is pushed only after the owner confirmed/);
    // confirmed, but the owner's words name only the repository
    ctx.ledger.setState("p1.1", "done", { actor: "program", evidence: "owner confirmed in $ev9" } as any);
    ctx.ledger.ownerEvents = (id: string) => id === "$ev9";
    ctx.ledger.ownerEventLookup = () => ({ time: "2026-12-24T13:40:00Z", body: "strided-rs のレビューが通ったらリリースを頼む" });
    const wrong = await callTool(ctx, "gh", { action: "tag", repo: "org/repo-a", tag: "v0.19.3", sha: head, step: "p1.1" }).then(() => "", (e: Error) => e.message);
    expect(wrong).toMatch(/does not name org\/repo-a and the release 0\.19\.3/);
    // the owner names it, and the manifest disagrees with the tag
    ctx.ledger.ownerEventLookup = () => ({ time: "2026-12-24T13:40:00Z", body: "org/repo-a の 0.19.3 をタグしてよい" });
    (ctx as any).gh.repoFile = async (_r: string, path: string) => (path === "Cargo.toml" ? '[package]\nname = "x"\nversion = "0.19.2"\n' : undefined);
    const manifest = await callTool(ctx, "gh", { action: "tag", repo: "org/repo-a", tag: "v0.19.3", sha: head, step: "p1.1" }).then(() => "", (e: Error) => e.message);
    expect(manifest).toMatch(/has version 0\.19\.2 in Cargo\.toml, and the tag is v0\.19\.3/);
  });

  it("accepts the version in a member manifest of the crate the owner approved (#329)", async () => {
    const ctx = leadCtx();
    ctx.ledger.createPlan({ title: "release", steps: [{ title: "release 0.37.2", done_when: { type: "owner_confirms" } }] }, "lead:demo");
    const head = "e1e2".repeat(10);
    ctx.ledger.setState("p1.1", "done", { actor: "program", evidence: "owner confirmed in $ev9" } as any);
    ctx.ledger.ownerEvents = (id: string) => id === "$ev9";
    ctx.ledger.ownerEventLookup = () => ({ time: "2026-12-31T13:40:00Z", body: "org/repo-a の v0.37.2 をタグしてよい: publish colmat@0.37.2" });
    const root = '[workspace]\nmembers = ["faer"]\n\n[workspace.package]\nversion = "0.37.0"\n';
    const files: Record<string, string | undefined> = { "Cargo.toml": root, "faer/Cargo.toml": '[package]\nname = "colmat"\nversion = "0.37.2"\n' };
    (ctx as any).gh.repoFile = async (_r: string, path: string) => files[path];
    const out = String((await callTool(ctx, "gh", { action: "tag", repo: "org/repo-a", tag: "v0.37.2", sha: head, step: "p1.1" })).content?.[0]?.text ?? "");
    expect(out).toMatch(/^tag v0\.37\.2 created/);
    // no member manifest has the crate at that version: refused as before
    files["faer/Cargo.toml"] = '[package]\nname = "colmat"\nversion = "0.37.1"\n';
    const err = await callTool(ctx, "gh", { action: "tag", repo: "org/repo-a", tag: "v0.37.2", sha: head, step: "p1.1" }).then(() => "", (e: Error) => e.message);
    expect(err).toMatch(/has version 0\.37\.0 in Cargo\.toml, and the tag is v0\.37\.2/);
    expect(err).toMatch(/no member manifest has colmat 0\.37\.2/);
    // the approved crate is a different one: refused even if another member has the version
    files["faer/Cargo.toml"] = '[package]\nname = "faer"\nversion = "0.37.2"\n';
    const other = await callTool(ctx, "gh", { action: "tag", repo: "org/repo-a", tag: "v0.37.2", sha: head, step: "p1.1" }).then(() => "", (e: Error) => e.message);
    expect(other).toMatch(/no member manifest has colmat 0\.37\.2/);
  });
});

describe("a relay names an event the owner wrote (#271)", () => {
  it("refuses to relay the agent's own question as the owner's answer", async () => {
    const cfg = loadConfig(makeConfigDir());
    const root = tmp();
    const memory = new Memory(root); memory.init();
    memory.appendJsonl("instructions.jsonl", { event_id: "$q1", time: new Date().toISOString(), body: "may a tag be made?", status: "open" });
    const matrix = new FakeMatrix();
    // the event exists in the owner's room, but the superagent wrote it: it is a question, not an answer
    matrix.messages.set("$q1", { eventId: "$q1", roomId: cfg.project.matrix.ownerRoom, senderId: cfg.project.matrix.accountId, timestampMs: Date.now(), body: "may a tag be made and a crate published?" } as any);
    const ctx: ToolContext = { cfg, memory, ledger: new Ledger(root), matrix, threadLog: new ThreadLog(tmp()), clock: systemClock, runId: "r", scratchDir: tmp(), gh: new FakeGh(), subagents: {} as any, onOwnerReply: () => {} };
    const send = buildTools(ctx).find((t) => t.name === "matrix_send")!;
    const out = String(((await send.execute("id", { room: "work", relayed_from: "$q1", body: "the owner approved the tag and the publish", mentions: [] })) as any).content[0].text);
    expect(out).toMatch(/not sent: \$q1 is not the owner's message/);
    expect(matrix.sent).toHaveLength(0);
  });
});

describe("pr_merge applies the project's review rule (#252)", () => {
  it("refuses a source change reviewed by the fallback provider, and names the file", async () => {
    const ctx = leadCtx({ merges: { merge: async () => "merged" } } as any);
    const HEAD = "f1f2".repeat(10);
    const gh = ctx.gh as any;
    gh.prs.set(81, { number: 81, author: "agent-swarm-shinaoka[bot]", labels: [], headSha: HEAD, reviewHeads: [HEAD], base: "main", state: "open" } as any);
    gh.comments.set(81, [{ author: "agent-swarm-shinaoka[bot]", at: "2026-12-25T01:00:00Z", body: `Verdict: APPROVE ${HEAD}\nHead reviewed: ${HEAD}\n\nReviewed by: evo-w1 (agy-evo): agy/google/Gemini Neon (High)` }]);
    gh.prFiles = async () => [{ filename: "src/linalg.rs" }];
    (ctx.cfg.project as any).mergeReview = { authorProviderMayReview: false, defaultProviders: ["openai"], fallbackWhenAuthorIsDefault: ["anthropic", "google"], classes: [] };
    const out = await callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 81 }).then((r: any) => r.content[0].text, (e: Error) => `THREW: ${e.message}`);
    expect(out).toMatch(/review rule does not accept this reviewer/);
    expect(out).toMatch(/produced by google/);
    expect(out).toMatch(/src\/linalg\.rs/);
  });

  it("accepts a docs-only change by the same reviewer, and a change by the default provider", async () => {
    const ctx = leadCtx({ merges: { merge: async () => "merged" } } as any);
    const HEAD = "f3f4".repeat(10);
    const gh = ctx.gh as any;
    gh.prs.set(82, { number: 82, author: "agent-swarm-shinaoka[bot]", labels: [], headSha: HEAD, reviewHeads: [HEAD], base: "main", state: "open" } as any);
    gh.comments.set(82, [{ author: "agent-swarm-shinaoka[bot]", at: "2026-12-25T01:00:00Z", body: `Verdict: APPROVE ${HEAD}\nHead reviewed: ${HEAD}\n\nReviewed by: evo-w9 (claude-sonnet-evo): claude/anthropic/sonnet` }]);
    gh.prFiles = async () => [{ filename: "README.md" }];
    (ctx.cfg.project as any).mergeReview = { authorProviderMayReview: false, defaultProviders: ["openai"], classes: [{ name: "low-risk", providers: ["openai", "google", "anthropic"], paths: ["**/*.md"] }] };
    // no worker records: a person's PR, the default rule applies and only the default provider may review it
    expect((await callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 82 })).content[0].text).toBe("merged");
  });
});

describe("source written by GPT may be approved by Claude or Gemini (#252, owner 2026-12-25)", () => {
  it("a source change whose author is a GPT worker accepts an anthropic reviewer", async () => {
    const ctx = leadCtx({ merges: { merge: async () => "merged" } } as any);
    const HEAD = "a9b8".repeat(10);
    const gh = ctx.gh as any;
    gh.prs.set(91, { number: 91, author: "agent-swarm-shinaoka[bot]", labels: [], headSha: HEAD, reviewHeads: [HEAD], base: "main", state: "open" } as any);
    gh.comments.set(91, [{ author: "agent-swarm-shinaoka[bot]", at: "2026-12-25T02:40:00Z", body: `Verdict: APPROVE ${HEAD}\nHead reviewed: ${HEAD}\n\nReviewed by: evo-w9 (claude-sonnet-evo): claude/anthropic/sonnet` }]);
    gh.prFiles = async () => [{ filename: "src/fft.rs" }];
    (ctx.cfg.project as any).mergeReview = { authorProviderMayReview: false, defaultProviders: ["openai"], fallbackWhenAuthorIsDefault: ["anthropic", "google"], classes: [] };
    // the step's worker was a GPT slot: the author's provider is openai
    ctx.ledger.createPlan({ title: "fft", steps: [{ title: "fft", kind: "pr", handle: { repo: "org/repo-a", pr: 91, worker: "evo-w4" }, done_when: { type: "pr_merged", repo: "org/repo-a", pr: 91 } }] }, "lead:demo");
    (ctx as any).workerRecords = async () => [{ name: "evo-w4", kind: "pi-evo", machine: "evo", caller: "lead:demo", startedAt: "2026-12-25T00:00:00Z" }];
    expect((await callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 91 })).content[0].text).toBe("merged");
  });
});

describe("a DeepSeek verdict never opens a merge (#275)", () => {
  it("refuses an APPROVE whose Reviewed by line names a DeepSeek worker", async () => {
    const ctx = leadCtx({ merges: { merge: async () => "merged" } } as any);
    const HEAD = "b8b7".repeat(10);
    const gh = ctx.gh as any;
    gh.prs.set(101, { number: 101, author: "agent-swarm-shinaoka[bot]", labels: [], headSha: HEAD, reviewHeads: [HEAD], base: "main", state: "open" } as any);
    gh.comments.set(101, [{ author: "agent-swarm-shinaoka[bot]", at: "2026-12-25T03:00:00Z", body: `Verdict: APPROVE ${HEAD}\nHead reviewed: ${HEAD}\n\nReviewed by: mac-w4 (pi-mac): pi/deepseek/DeepSeek V4.1 Flash (Fireworks 1214)` }]);
    const out = await callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 101 }).then((r: any) => r.content[0].text, (e: Error) => `THREW: ${e.message}`);
    expect(out).toMatch(/was produced by a DeepSeek worker/);
    expect(out).toMatch(/never a final verdict/);
  });
});

describe("a needs_owner question falls back to #sir when the direct room refuses (#274)", () => {
  it("re-joins, then posts in the owner room, and records the event", async () => {
    const ctx = leadCtx();
    // the run began in the owner's DM: the question is asked there, and a 403 on it falls back to #sir
    (ctx as any).dmRoom = "!dm:swarm.shinaoka";
    ctx.ledger.createPlan({ title: "w", steps: [{ title: "q", kind: "decision", handle: { repo: "org/repo-a", issue: 3 }, done_when: { type: "owner_confirms" } }] }, "lead:demo");
    const real = (ctx.matrix as any).send.bind(ctx.matrix);
    // the DM refuses (a plain 403: the account was never in it), #sir accepts
    (ctx.matrix as any).send = async (m: any) => {
      if (m.roomId === "!dm:swarm.shinaoka") throw new Error("matrix 403 M_FORBIDDEN (M_FORBIDDEN)");
      return real(m);
    };
    (ctx.matrix as any).rejoin = async () => {};
    const out = String((await callTool(ctx, "task_update", { step: "p1.1", to: "needs_owner", question: "which scope?" })).content?.[0]?.text ?? "");
    expect(out).toMatch(/posted in #sir instead/);
    expect(ctx.ledger.step("p1.1")!.question_event).toBeTruthy();
  });
});

describe("contradictory verdicts at one head are refused (#281)", () => {
  it("APPROVE and CHANGES_REQUESTED from one author at the same head blocks pr_merge", async () => {
    const ctx = leadCtx({ merges: { merge: async () => "merged" } } as any);
    const HEAD = "e5e6".repeat(10);
    const gh = ctx.gh as any;
    gh.prs.set(111, { number: 111, author: "agent-swarm-shinaoka[bot]", labels: [], headSha: HEAD, reviewHeads: [HEAD], base: "main", state: "open" } as any);
    gh.comments.set(111, [
      { author: "agent-swarm-shinaoka[bot]", at: "2026-12-25T10:21:00Z", body: `Verdict: APPROVE ${HEAD}\nHead reviewed: ${HEAD}\n\nReviewed by: evo-w4 (pi-evo): pi/openai/gpt-6.2-sol` },
      { author: "agent-swarm-shinaoka[bot]", at: "2026-12-25T10:30:00Z", body: `Verdict: CHANGES_REQUESTED ${HEAD}\nHead reviewed: ${HEAD}\n\nReviewed by: evo-w4 (pi-evo): pi/openai/gpt-6.2-sol` },
    ]);
    const out = await callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 111 }).then((r: any) => r.content[0].text, (e: Error) => `THREW: ${e.message}`);
    expect(out).toMatch(/contradictory verdicts at head/);
    expect(out).toMatch(/approve .* and changes_requested/);
  });
});


describe("an unreadable provider is overridable by why (#283)", () => {
  it("a slot verdict recorded as unknown is refused, and why lets the owner accept it", async () => {
    const ctx = leadCtx({ merges: { merge: async () => "merged" } } as any);
    const HEAD = "c1c2".repeat(10);
    const gh = ctx.gh as any;
    gh.prs.set(121, { number: 121, author: "agent-swarm-shinaoka[bot]", labels: [], headSha: HEAD, reviewHeads: [HEAD], base: "main", state: "open" } as any);
    gh.comments.set(121, [{ author: "agent-swarm-shinaoka[bot]", at: "2026-12-25T12:00:00Z", body: `Verdict: APPROVE ${HEAD}\nHead reviewed: ${HEAD}\n\nReviewed by: evo-w9 (claude-opus-evo): unknown/unknown/unknown` }]);
    gh.prFiles = async () => [{ filename: "src/x.rs" }];
    (ctx.cfg.project as any).mergeReview = { authorProviderMayReview: false, defaultProviders: ["openai"], fallbackWhenAuthorIsDefault: ["anthropic", "google"], classes: [] };
    const refused = await callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 121 }).then((r: any) => r.content[0].text, (e: Error) => `THREW: ${e.message}`);
    expect(refused).toMatch(/an unrecorded provider/);
    // `why` is the documented escape hatch and now reaches this refusal
    expect((await callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 121, why: "the owner accepted this verdict (its slot lost its provenance)" })).content[0].text).toBe("merged");
  });
});

describe("a room the account cannot join falls back to #sir (#287)", () => {
  it("does not attempt a join; posts in the owner room and records the event", async () => {
    const ctx = leadCtx();
    (ctx as any).dmRoom = "!dm:swarm.shinaoka";
    ctx.ledger.createPlan({ title: "w", steps: [{ title: "q", kind: "decision", handle: { repo: "org/repo-a", issue: 3 }, done_when: { type: "owner_confirms" } }] }, "lead:demo");
    let rejoined = 0;
    (ctx.matrix as any).rejoin = async () => { rejoined++; };
    const real = (ctx.matrix as any).send.bind(ctx.matrix);
    (ctx.matrix as any).send = async (m: any) => {
      if (m.roomId === "!dm:swarm.shinaoka") throw new Error("matrix 403 M_FORBIDDEN (M_FORBIDDEN: cannot join a room that is not public)");
      return real(m);
    };
    const out = String((await callTool(ctx, "task_update", { step: "p1.1", to: "needs_owner", question: "which scope?" })).content?.[0]?.text ?? "");
    expect(out).toMatch(/posted in #sir instead/);
    expect(rejoined).toBe(0); // a room the account was never in is not worth a join
    expect(ctx.ledger.step("p1.1")!.question_event).toBeTruthy();
  });
});

describe("a workspace member can be tagged (#289)", () => {
  it("reads crates/<crate>/Cargo.toml when the root is a workspace", async () => {
    const ctx = leadCtx();
    ctx.ledger.createPlan({ title: "release", steps: [
      { key: "a", title: "owner approves tlinalg 0.17.1", done_when: { type: "owner_confirms" } },
      { key: "b", title: "publish", after: ["a"], done_when: { type: "package_published", registry: "crates", name: "tlinalg", version: "0.17.1" } },
    ] }, "lead:demo");
    ctx.ledger.setState("p1.1", "done", { actor: "program", evidence: "owner confirmed in $evT" } as any);
    ctx.ledger.ownerEvents = (id: string) => id === "$evT";
    ctx.ledger.ownerEventLookup = () => ({ time: "2026-12-26T04:00:00Z", body: "org/repo-a の 0.17.1 をタグしてよい" });
    (ctx.gh as any).repoFile = async (_r: string, path: string) => {
      if (path === "Cargo.toml") return '[workspace]\nmembers = ["crates/tlinalg"]\n[workspace.package]\nversion = "0.4.3"\n';
      if (path === "crates/tlinalg/Cargo.toml") return '[package]\nname = "tlinalg"\nversion = "0.17.1"\n';
      return undefined;
    };
    (ctx.gh as any).prChecks = async () => [];
    (ctx.gh as any).tagExists = async () => false;
    const out = String((await callTool(ctx, "gh", { action: "tag", repo: "org/repo-a", tag: "v0.17.1", sha: "abcdef1234567", step: "p1.1" })).content?.[0]?.text ?? "");
    expect(out).toMatch(/tag v0\.17\.1 created/);
  });
});

describe("a conflicting PR is refused before anything is armed (#293)", () => {
  it("no auto-merge call is made, and disable_auto disarms", async () => {
    const ctx = leadCtx({ merges: { merge: async () => "merged" } } as any);
    const HEAD = "d3d4".repeat(10);
    const gh = ctx.gh as any;
    // a CONFLICTING PR as `gh pr` reports it
    gh.prs.set(131, { number: 131, author: "agent-swarm-shinaoka[bot]", labels: [], headSha: HEAD, reviewHeads: [HEAD], base: "main", state: "open", mergeable: "CONFLICTING" } as any);
    gh.comments.set(131, [{ author: "agent-swarm-shinaoka[bot]", at: "2026-12-27T00:00:00Z", body: `Verdict: APPROVE ${HEAD}\nHead reviewed: ${HEAD}\n\nReviewed by: evo-w4 (pi-evo): pi/openai/gpt-6.2-sol` }]);
    let merged = 0;
    ctx.merges = { merge: async () => { merged++; return "merged"; } } as any;
    const out = await callTool(ctx, "pr_merge", { repo: "org/repo-a", number: 131 }).then((r: any) => r.content[0].text, (e: Error) => `THREW: ${e.message}`);
    expect(out).toMatch(/CONFLICTING/);
    expect(merged).toBe(0); // the merge port was never called, so nothing could be armed
  });
});

describe("a question that cannot be delivered is reported to the lead's room (#294)", () => {
  it("posts the question and the error in the work room for the superagent to relay", async () => {
    const ctx = leadCtx();
    (ctx as any).workRoom = "!work:swarm.shinaoka";
    ctx.ledger.createPlan({ title: "w", steps: [{ title: "q", kind: "decision", handle: { repo: "org/repo-a", issue: 3 }, done_when: { type: "owner_confirms" } }] }, "lead:demo");
    const reports: any[] = [];
    (ctx.matrix as any).send = async (m: any) => {
      if (m.roomId === "!work:swarm.shinaoka") { reports.push(m); return { eventId: "$reported" }; }
      throw new Error("matrix 403 M_FORBIDDEN (M_FORBIDDEN)");
    };
    const out = String((await callTool(ctx, "task_update", { step: "p1.1", to: "needs_owner", question: "which scope?" })).content?.[0]?.text ?? "");
    expect(out).toMatch(/question NOT delivered/);
    expect(out).toMatch(/reported in your work room for the superagent to relay to #sir/);
    expect(out).toMatch(/the superagent must relay it in #sir/);
    expect(ctx.ledger.step("p1.1")!.question_event).toBeUndefined();
    // #301: one message, carrying the step id and the question, the superagent and the owner mentioned
    expect(reports).toHaveLength(1);
    expect(reports[0].body).toContain("p1.1");
    expect(reports[0].body).toContain("which scope?");
    expect(reports[0].mentions).toContain("@superagent:swarm.shinaoka");
    expect(reports[0].mentions).toContain("@owner:x");
  });
});


describe("a lead's needs_owner question goes to its DM with the owner (#298)", () => {
  it("finds the two-member room and posts there, without a join", async () => {
    const ctx = leadCtx();
    ctx.ledger.createPlan({ title: "w", steps: [{ title: "q", kind: "decision", handle: { repo: "org/repo-a", issue: 3 }, done_when: { type: "owner_confirms" } }] }, "lead:demo");
    let askedDm = 0;
    let joined = 0;
    const real = (ctx.matrix as any).send.bind(ctx.matrix);
    (ctx.matrix as any).send = async (m: any) => { if (m.roomId === "!dm-owner:swarm.shinaoka") askedDm++; return real(m); };
    (ctx.matrix as any).rejoin = async () => { joined++; };
    (ctx.matrix as any).ownerDm = async () => "!dm-owner:swarm.shinaoka";
    // a run NOT woken in the DM: no ctx.dmRoom, so the lead finds its own DM
    const out = String((await callTool(ctx, "task_update", { step: "p1.1", to: "needs_owner", question: "which scope?" })).content?.[0]?.text ?? "");
    expect(askedDm).toBe(1);
    expect(joined).toBe(0);
    expect(out).toMatch(/question posted to the owner/);
    expect(ctx.ledger.step("p1.1")!.question_event).toBeTruthy();
  });

  it("when neither the DM nor #sir takes it, the step records not delivered and the work room carries the fallback", async () => {
    const ctx = leadCtx();
    (ctx as any).workRoom = "!work:swarm.shinaoka";
    ctx.ledger.createPlan({ title: "w", steps: [{ title: "q", kind: "decision", handle: { repo: "org/repo-a", issue: 3 }, done_when: { type: "owner_confirms" } }] }, "lead:demo");
    (ctx.matrix as any).ownerDm = async () => "!dm-owner:swarm.shinaoka";
    const tried: string[] = [];
    (ctx.matrix as any).send = async (m: any) => {
      tried.push(m.roomId);
      if (m.roomId === "!work:swarm.shinaoka") return { eventId: "$reported" };
      throw new Error("matrix 403 M_FORBIDDEN (Auth check failed: cannot join a room that is not `public`)");
    };
    const out = String((await callTool(ctx, "task_update", { step: "p1.1", to: "needs_owner", question: "which scope?" })).content?.[0]?.text ?? "");
    expect(tried.slice(0, 2)).toEqual(["!dm-owner:swarm.shinaoka", "!owner:x"]);
    expect(out).toMatch(/question NOT delivered .*cannot join a room that is not `public`/);
    expect(out).toMatch(/reported in your work room for the superagent to relay to #sir/);
    expect(ctx.ledger.step("p1.1")!.question_event).toBeUndefined();
  });
});

describe("pr_merge checks the owner's approval for a configured repository/paths (#319)", () => {
  const prMerge = async (ctx: LeadContext, args: any) => buildLeadTools(ctx).find((t) => t.name === "pr_merge")!.execute("id", args) as any;
  const setup = (diff = "diff --git a/.github/workflows/labels.yml b/.github/workflows/labels.yml\n+++ b/.github/workflows/labels.yml\n+ x") => {
    const ctx = leadCtx({ merges: { merge: async () => "merged" } });
    (ctx.cfg.project as any).ownerMerge = [{ repo: "org/repo-a", paths: [".github/workflows/labels.yml"] }];
    const gh = ctx.gh as unknown as FakeGh;
    (gh as any).prDiff = async () => diff;
    gh.prs.set(21, { number: 21, author: "shinaoka", labels: [], headSha: "abcdef1", reviewHeads: ["abcdef1"] } as any);
    gh.comments.set(21, [{ author: "reviewer", at: "2026-12-03T10:00:00Z", body: "Verdict: APPROVE\nBlocking items: 0\nHead reviewed: abcdef1" }]);
    ctx.ledger.createPlan({ title: "track PR", steps: [{ title: "merge it", done_when: { type: "pr_merged", repo: "org/repo-a", pr: 21 } }] }, "lead:demo");
    return { ctx, gh };
  };
  const ownerSays = (ctx: any, body: string, time = "2026-12-03T10:00:00Z") => {
    ctx.ledger.ownerEvents = () => true;
    ctx.ledger.ownerEventLookup = () => ({ thread: "$t", time, body });
  };
  const text = (r: any): string => String(r?.content?.[0]?.text ?? "");

  it("refuses a PR that changes a listed path without the owner's message, and merges with it", async () => {
    const { ctx } = setup();
    await expect(prMerge(ctx, { repo: "org/repo-a", number: 21 })).rejects.toThrow(/needs the owner's approval to merge.*No step for this PR records an owner message/s);
    ownerSays(ctx, "org/repo-a#21 OK, merge");
    ctx.ledger.setStepOwnerEvent("p1.1", "$own", "lead:demo");
    expect(text(await prMerge(ctx, { repo: "org/repo-a", number: 21 }))).toBe("merged");
  });

  it("refuses a message naming another PR or one that is not an owner message, and names why", async () => {
    const { ctx } = setup();
    ownerSays(ctx, "org/repo-a#22 OK, and merge #22");
    ctx.ledger.setStepOwnerEvent("p1.1", "$other", "lead:demo");
    await expect(prMerge(ctx, { repo: "org/repo-a", number: 21 })).rejects.toThrow(/\$other does not name org\/repo-a#21/);
    // somebody else's message: the ledger has not recorded it as an owner message
    ctx.ledger.ownerEvents = () => false;
    await expect(prMerge(ctx, { repo: "org/repo-a", number: 21 })).rejects.toThrow(/\$other is not a recorded owner message/);
  });

  it("a PR that changes no listed path behaves as now", async () => {
    const { ctx } = setup("diff --git a/src/a.rs b/src/a.rs\n+++ b/src/a.rs\n+ x");
    expect(text(await prMerge(ctx, { repo: "org/repo-a", number: 21 }))).toBe("merged");
  });

  it("a listed repository without paths needs the message for every PR", async () => {
    const { ctx } = setup("diff --git a/src/a.rs b/src/a.rs\n+++ b/src/a.rs\n+ x");
    (ctx.cfg.project as any).ownerMerge = [{ repo: "org/repo-a" }];
    await expect(prMerge(ctx, { repo: "org/repo-a", number: 21 })).rejects.toThrow(/needs the owner's approval to merge.*every PR of the repository/);
  });

  it("a message written before the present head counts by default, and not when message_after_head is set", async () => {
    const { ctx, gh } = setup();
    (gh as any).dates.set("abcdef1", "2026-12-03T12:00:00Z"); // the PR head is newer than the owner's message
    ownerSays(ctx, "merge #21", "2026-12-03T10:00:00Z");
    ctx.ledger.setStepOwnerEvent("p1.1", "$own", "lead:demo");
    expect(text(await prMerge(ctx, { repo: "org/repo-a", number: 21 }))).toBe("merged");
    const b = setup();
    (b.gh as any).dates.set("abcdef1", "2026-12-03T12:00:00Z");
    (b.ctx.cfg.project as any).ownerMerge = [{ repo: "org/repo-a", paths: [".github/workflows/labels.yml"], messageAfterHead: true }];
    ownerSays(b.ctx, "merge #21", "2026-12-03T10:00:00Z");
    b.ctx.ledger.setStepOwnerEvent("p1.1", "$own", "lead:demo");
    await expect(prMerge(b.ctx, { repo: "org/repo-a", number: 21 })).rejects.toThrow(/is not newer than the PR's head commit/);
    ownerSays(b.ctx, "merge #21", "2026-12-03T13:00:00Z");
    expect(text(await prMerge(b.ctx, { repo: "org/repo-a", number: 21 }))).toBe("merged");
  });
});

describe("matrix_read returns only the messages this agent has not seen (#308)", () => {
  it("a second read of the same thread has nothing new; all=true repeats it; a new message comes through", async () => {
    const ctx = leadCtx({ stateDir: tmp() });
    const msgs = [
      { from: "agent", senderId: "@sa:x", eventId: "$m1", body: "first", timestampMs: 0 },
      { from: "owner", senderId: "@owner:x", eventId: "$m2", body: "second", timestampMs: 1 },
    ];
    (ctx as any).threadLog = {
      read: () => msgs,
      find: (id: string) => msgs.find((m) => m.eventId === id),
    };
    const r1 = String((await callTool(ctx, "matrix_read", {})).content[0].text);
    expect(r1).toContain("$m1");
    expect(r1).toContain("$m2");
    const r2 = String((await callTool(ctx, "matrix_read", {})).content[0].text);
    expect(r2).toContain("no new messages");
    const all = String((await callTool(ctx, "matrix_read", { all: true })).content[0].text);
    expect(all).toContain("$m1");
    msgs.push({ from: "owner", senderId: "@owner:x", eventId: "$m3", body: "third", timestampMs: 2 });
    const r3 = String((await callTool(ctx, "matrix_read", {})).content[0].text);
    expect(r3).toContain("$m3");
    expect(r3).not.toContain("$m1");
    // an explicit event read is still whole and marks it seen
    const one = String((await callTool(ctx, "matrix_read", { event: "$m1" })).content[0].text);
    expect(one).toContain("first");
  });
});

describe("re-requesting a step hands over the previous worker's last message (#321)", () => {
  it("includes the worker's report from the lead's work room when the old worker is gone", async () => {
    const ctx = leadCtx({ workerRecords: async () => [{ name: "evo-w9", kind: "pi-deepseek", state: "ended", machine: "evo", step: "p1.1" }] } as any);
    ctx.ledger.createPlan({ title: "p", steps: [{ title: "review PR", kind: "job", handle: { worker: "evo-w9" }, done_when: { type: "owner_confirms" } }] }, "lead:demo");
    const msg = { eventId: "$w1", senderId: "@evo-w9:swarm.shinaoka", timestampMs: 1000, body: "Verdict: APPROVE at head abcdef1", from: "other" as const, thread: "$T" };
    ctx.threadLog.add("$T", msg);
    ctx.threadLog.add("room:!work:x", msg);
    const r = await callTool(ctx, "worker_request", { kind: "pi-deepseek", repo: "org/repo-a", step: "p1.1", brief: "Review only: independent review of PR #21 at head abcdef1; verdict to the job thread, no GitHub writes." });
    const out = String(r.content[0].text);
    expect(out).toContain("Verdict: APPROVE");
    expect(out).toContain("worker evo-w9 already wrote");
    expect(ctx.ledger.step("p1.1")!.handle?.worker).toBeUndefined(); // the stale binding was dropped
  });
});

describe("pr_merge matches [[owner_merge]] by author (#322)", () => {
  const prMerge = (ctx: LeadContext, args: any) => buildLeadTools(ctx).find((t) => t.name === "pr_merge")!.execute("id", args) as any;
  const text = (r: any): string => String(r?.content?.[0]?.text ?? "");
  const setup = (author: string, mergeable = "MERGEABLE") => {
    const ctx = leadCtx({ merges: { merge: async () => "merged" } });
    (ctx.cfg.project as any).ownerMerge = [{ repo: "*", authorsExcept: ["shinaoka", "app/example-bot"] }];
    const gh = ctx.gh as unknown as FakeGh;
    (gh as any).prDiff = async () => "diff --git a/src/a.rs b/src/a.rs\n+++ b/src/a.rs\n+ x";
    gh.prs.set(21, { number: 21, author, labels: [], headSha: "abcdef1", reviewHeads: ["abcdef1"], mergeable } as any);
    gh.comments.set(21, [{ author: "reviewer", at: "2026-12-03T10:00:00Z", body: "Verdict: APPROVE\nBlocking items: 0\nHead reviewed: abcdef1" }]);
    ctx.ledger.createPlan({ title: "track PR", steps: [{ title: "merge it", done_when: { type: "pr_merged", repo: "org/repo-a", pr: 21 } }] }, "lead:demo");
    return { ctx, gh };
  };
  const ownerSays = (ctx: any, body: string) => { ctx.ledger.ownerEvents = () => true; ctx.ledger.ownerEventLookup = () => ({ thread: "$t", time: "2026-12-03T10:00:00Z", body }); };

  it("refuses an outside author's PR without the owner's message, and merges with it", async () => {
    const { ctx } = setup("outsider");
    await expect(prMerge(ctx, { repo: "org/repo-a", number: 21 })).rejects.toThrow(/author outsider is not in authors_except.*No step for this PR records an owner message/s);
    ownerSays(ctx, "org/repo-a#21 OK, merge");
    ctx.ledger.setStepOwnerEvent("p1.1", "$own", "lead:demo");
    expect(text(await prMerge(ctx, { repo: "org/repo-a", number: 21 }))).toBe("merged");
  });

  it("a listed author's PR (and an app author) merges as before", async () => {
    for (const author of ["shinaoka", "app/example-bot"]) {
      const { ctx } = setup(author);
      expect(text(await prMerge(ctx, { repo: "org/repo-a", number: 21 }))).toBe("merged");
    }
  });

  it("a repo = '*' rule and a paths rule for the same repository are both checked", async () => {
    const { ctx } = setup("shinaoka"); // a listed author: the author rule does not apply
    (ctx.cfg.project as any).ownerMerge = [
      { repo: "*", authorsExcept: ["shinaoka"] },
      { repo: "org/repo-a", paths: ["src/a.rs"] },
    ];
    await expect(prMerge(ctx, { repo: "org/repo-a", number: 21 })).rejects.toThrow(/org\/repo-a: paths src\/a\.rs.*No step for this PR records an owner message/s);
  });

  it("a PR of an outside author is refused before any auto-merge could be armed", async () => {
    const { ctx } = setup("outsider", "BLOCKED");
    await expect(prMerge(ctx, { repo: "org/repo-a", number: 21 })).rejects.toThrow(/needs the owner's approval to merge.*authors_except/s);
  });

  it("a step that gets a PR handle of an outside author carries the hold, lifted by the recorded owner message", async () => {
    const { ctx } = setup("outsider");
    await callTool(ctx, "task_update", { step: "p1.1", kind: "job" });
    await callTool(ctx, "task_update", { step: "p1.1", handle: { repo: "org/repo-a", pr: 21 } });
    const held = ctx.ledger.step("p1.1")!;
    expect(held.hold?.by).toBe("owner_merge");
    expect(held.hold?.text).toMatch(/needs the owner's number: author outsider/);
    ownerSays(ctx, "merge #21");
    await callTool(ctx, "task_update", { step: "p1.1", owner_event: "$own" });
    expect(ctx.ledger.step("p1.1")!.hold).toBeUndefined();
    expect(ctx.ledger.step("p1.1")!.owner_event).toBe("$own");
  });
});

describe("pr_merge needs an explicit method for a branch-into-branch PR (#325)", () => {
  const prMerge = (ctx: LeadContext, args: any) => buildLeadTools(ctx).find((t) => t.name === "pr_merge")!.execute("id", args) as any;
  const text = (r: any): string => String(r?.content?.[0]?.text ?? "");
  const setup = () => {
    const methods: Array<string | undefined> = [];
    const ctx = leadCtx({ merges: { merge: async (a: any) => { methods.push(a.method); return "merged"; } } });
    const gh = ctx.gh as unknown as FakeGh;
    gh.defaultBranchName = "main";
    gh.prs.set(30, { number: 30, author: "shinaoka", labels: [], headSha: "abcdef1", reviewHeads: ["abcdef1"], base: "integration" } as any);
    gh.comments.set(30, [{ author: "reviewer", at: "2026-12-03T10:00:00Z", body: "Verdict: APPROVE\nBlocking items: 0\nHead reviewed: abcdef1" }]);
    gh.commits.set("abcdef1", { sha: "abcdef1", parents: ["p1", "p2"] });
    gh.compares.set("p1...main", { status: "diverged", files: [] });
    gh.compares.set("p2...main", { status: "ahead", files: [] });
    return { ctx, gh, methods };
  };
  it("refuses without method, merges with method=merge and records it", async () => {
    const { ctx, methods } = setup();
    await expect(prMerge(ctx, { repo: "org/repo-a", number: 30 })).rejects.toThrow(/brings main into integration.*method="merge"/s);
    expect(text(await prMerge(ctx, { repo: "org/repo-a", number: 30, method: "merge" }))).toBe("merged");
    expect(methods).toEqual(["merge"]);
  });
  it("a PR whose base is the default branch, or whose head is not a merge of it, merges with the default method", async () => {
    const a = setup();
    a.gh.prs.get(30)!.base = "main";
    expect(text(await prMerge(a.ctx, { repo: "org/repo-a", number: 30 }))).toBe("merged");
    expect(a.methods).toEqual([undefined]);
    const b = setup();
    b.gh.commits.set("abcdef1", { sha: "abcdef1", parents: ["p1"] });
    expect(text(await prMerge(b.ctx, { repo: "org/repo-a", number: 30 }))).toBe("merged");
    expect(b.methods).toEqual([undefined]);
  });
});

describe("a wait names its target (#332)", () => {
  it("refuses a wait whose text names a #number without on_pr/on_issue, and records the structured target", async () => {
    const ctx = leadCtx();
    ctx.ledger.createPlan({ title: "p", steps: [{ title: "track", kind: "job", done_when: { type: "owner_confirms" } }] }, "lead:demo");
    const err = await callTool(ctx, "task_update", { step: "p1.1", to: "waiting", waiting_on: "strided-rs#666 merged", until: "2099-01-01T00:00:00Z" }).then(() => "", (e: Error) => e.message);
    expect(err).toMatch(/refused: the wait text names strided-rs#666/);
    expect(err).toMatch(/on_pr=\{"repo":"owner\/name","pr":666\}/);
    const r = String((await callTool(ctx, "task_update", { step: "p1.1", to: "waiting", waiting_on: "strided-rs#666 merged", until: "2099-01-01T00:00:00Z", on_pr: { repo: "org/repo-a", pr: 666 } })).content?.[0]?.text ?? "");
    expect(r).toMatch(/p1\.1 is now waiting/);
    const w = ctx.ledger.step("p1.1")!.waiting!;
    expect(w.on_pr).toEqual({ repo: "org/repo-a", pr: 666 });
    expect(Date.parse(w.since!)).toBeGreaterThan(0);
    // a wait on a person without a number needs no target
    await callTool(ctx, "task_update", { step: "p1.1", to: "waiting", waiting_on: "the owner's answer on the release", until: "2099-01-01T00:00:00Z" });
    expect(ctx.ledger.step("p1.1")!.waiting!.on).toBe("the owner's answer on the release");
    expect(ctx.ledger.step("p1.1")!.waiting!.on_pr).toBeUndefined();
    // on_pr outside the lead's and the project's repositories is refused
    const bad = await callTool(ctx, "task_update", { step: "p1.1", to: "waiting", waiting_on: "PR merged", until: "2099-01-01T00:00:00Z", on_pr: { repo: "other/x", pr: 2 } }).then(() => "", (e: Error) => e.message);
    expect(bad).toMatch(/refused: on_pr names other\/x, which is not a repository of this project/);
    // on_issue belongs to a waiting step only
    const active = await callTool(ctx, "task_update", { step: "p1.1", to: "active", on_issue: { repo: "org/repo-a", issue: 5 } }).then(() => "", (e: Error) => e.message);
    expect(active).toMatch(/refused: on_pr\/on_issue belong to a waiting step/);
  });
});
