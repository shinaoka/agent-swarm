import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { AgentTool } from "@mariozechner/pi-agent-core";
import { Static, TSchema, Type } from "@mariozechner/pi-ai";
import { dateOf, ensureDir } from "../util.js";
import { DoneWhen } from "../ledger/types.js";
import { LedgerError } from "../ledger/ledger.js";
import { ToolContext, WorkerPort } from "./context.js";

function mk<T extends TSchema>(name: string, description: string, parameters: T, run: (a: Static<T>) => Promise<string> | string): AgentTool<T> {
  return {
    name, label: name, description, parameters,
    async execute(_id, args) {
      return { content: [{ type: "text", text: await run(args) }], details: {} };
    },
  };
}

const opt = Type.Optional;
const DoneWhenSchema = Type.Object({
  type: Type.String({ description: "pr_merged | issue_closed | tag_exists | release_published | package_published | ci_green | review_passed | gate | owner_confirms" }),
  repo: opt(Type.String()), pr: opt(Type.Integer()), issue: opt(Type.Integer()), tag: opt(Type.String()),
  registry: opt(Type.String()), name: opt(Type.String()), version: opt(Type.String()),
  ref: opt(Type.String()), workflow: opt(Type.String()), script: opt(Type.String()),
}, { description: "A typed completion condition the program can check. A step it cannot check says owner_confirms." });

const StepSchema = Type.Object({
  key: opt(Type.String({ description: "Name for `after` of other steps in this plan; defaults to the position, from 1" })),
  title: Type.String(), detail: opt(Type.String()),
  after: opt(Type.Array(Type.String())),
  done_when: DoneWhenSchema,
  owner_of_step: opt(Type.String({ description: "superagent, a worker job, or owner" })),
  planned_start: opt(Type.String()), planned_end: opt(Type.String()),
});

const text = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v, null, 1));

export function roomId(ctx: ToolContext, room: string): string {
  const m = ctx.cfg.project.matrix;
  if (room === "owner") return m.ownerRoom;
  if (room === "work") {
    if (!m.workRoom) throw new Error("this project has no work room");
    return m.workRoom;
  }
  throw new Error(`room must be "owner" or "work"`);
}

function within(root: string, rel: string): string {
  const full = resolve(root, rel);
  if (full !== resolve(root) && !full.startsWith(resolve(root) + sep)) throw new Error(`path escapes ${root}: ${rel}`);
  return full;
}

function repoAllowed(ctx: ToolContext, repo: string): string {
  if (!ctx.cfg.project.repositories.includes(repo)) throw new Error(`repository not in this project: ${repo}`);
  return repo;
}

export function buildTools(ctx: ToolContext): AgentTool<any>[] {
  const { ledger, memory } = ctx;
  const tools: AgentTool<any>[] = [];

  // ---- Matrix ---------------------------------------------------------------
  tools.push(
    mk("matrix_read", "Read the messages of a thread (default: this run's thread) as the program has seen them.",
      Type.Object({ room: opt(Type.String({ description: '"owner" or "work"' })), thread: opt(Type.String({ description: "thread root event id" })), limit: opt(Type.Integer()) }),
      (a) => {
        const root = a.thread ?? ctx.thread;
        if (!root) throw new Error("no thread given and this run has none");
        return ctx.threadLog.read(root, undefined, a.limit ?? 50).map((e) => `[${e.from} ${e.senderId} ${e.eventId}] ${e.body}`).join("\n") || "(no messages)";
      }),
    mk("matrix_send", "Send a message. `mentions` is required: the Matrix ids to wake, [] for nobody. Without `thread` in the owner room it replies in this run's thread; in the work room it starts a new thread.",
      Type.Object({ room: Type.String({ description: '"owner" or "work"' }), thread: opt(Type.String()), body: Type.String(), mentions: Type.Array(Type.String(), { description: "Matrix user ids this message wakes; [] for nobody" }) }),
      async (a) => {
        const room = roomId(ctx, a.room);
        const thread = a.thread ?? (a.room === "owner" ? ctx.thread : undefined);
        const { eventId } = await ctx.matrix.send({ roomId: room, threadRoot: thread, body: a.body, mentions: a.mentions });
        ctx.threadLog.add(thread ?? eventId, { eventId, senderId: ctx.cfg.project.matrix.accountId, timestampMs: ctx.clock().getTime(), body: a.body, from: "agent" });
        if (a.room === "owner") ctx.onOwnerReply();
        return `sent ${eventId}${thread ? "" : " (new thread)"}`;
      }),
  );

  // ---- GitHub (metadata only) -------------------------------------------------
  tools.push(
    mk("gh", "GitHub metadata only: state, checks, reviews, labels, titles. No diffs, no file contents. Actions: pr, issue, open (open PRs and issues of a repository), comment, label.",
      Type.Object({ action: Type.String(), repo: Type.String(), number: opt(Type.Integer()), body: opt(Type.String()), label: opt(Type.String()) }),
      async (a) => {
        const repo = repoAllowed(ctx, a.repo);
        const need = () => { if (a.number === undefined) throw new Error("number is required"); return a.number; };
        switch (a.action) {
          case "pr": return text(await ctx.gh.pr(repo, need()));
          case "issue": return text(await ctx.gh.issue(repo, need()));
          case "open": return text(await ctx.gh.listOpen(repo));
          case "comment": if (!a.body) throw new Error("body is required"); await ctx.gh.comment(repo, need(), a.body); return "commented";
          case "label": if (!a.label) throw new Error("label is required"); await ctx.gh.addLabel(repo, need(), a.label); return "labelled";
          default: throw new Error(`unknown action: ${a.action}`);
        }
      }),
  );

  // ---- subagents ----------------------------------------------------------------
  tools.push(
    mk("subagent_start", `Hand a review or other judgment to a subagent role (${Object.keys(ctx.cfg.subagents).join(", ") || "none defined"}). Returns at once; the result arrives later as a message in the thread.`,
      Type.Object({ role: Type.String(), task: Type.String({ description: "What to judge and what to look for" }), repo: opt(Type.String()), pr: opt(Type.Integer()) }),
      async (a) => {
        if (a.repo) repoAllowed(ctx, a.repo);
        const id = await ctx.subagents.start({ ...a, thread: ctx.thread, parentRun: ctx.runId });
        return `started subagent ${id}; its result will arrive in this thread`;
      }),
  );

  // ---- task ledger --------------------------------------------------------------
  const setInstruction = (event: string, status: string, extra: object = {}) =>
    memory.appendJsonl("instructions.jsonl", { event_id: event, status, time: ctx.clock().toISOString(), ...extra });
  const knownInstruction = (id?: string) => {
    if (id && !memory.instructions().some((i) => i.event_id === id)) throw new LedgerError(`not an owner instruction: ${id}`);
  };

  tools.push(
    mk("task_plan", "Record what the owner asked for as a plan with steps (a single request is a plan with one step), or record that it was declined or only a question.",
      Type.Object({
        instruction: opt(Type.String({ description: "event id of the owner's message" })),
        title: opt(Type.String()), steps: opt(Type.Array(StepSchema)),
        declined: opt(Type.String({ description: "reason, when the instruction is declined" })),
        answered_only: opt(Type.Boolean({ description: "the message was a question, not an instruction" })),
      }),
      (a) => {
        knownInstruction(a.instruction);
        if (a.declined || a.answered_only) {
          if (!a.instruction) throw new LedgerError("say which instruction");
          setInstruction(a.instruction, a.declined ? "declined" : "answered", { note: a.declined });
          return a.declined ? "recorded as declined" : "recorded as answered";
        }
        if (!a.title || !a.steps?.length) throw new LedgerError("title and steps are required");
        const { plan, steps } = ledger.createPlan({ title: a.title, thread: ctx.thread, instruction: a.instruction, steps: a.steps.map((s: any) => ({ ...s, done_when: s.done_when as DoneWhen })) }, "superagent");
        if (a.instruction) setInstruction(a.instruction, "planned", { plan: plan.id });
        return text({ plan, steps: steps.map((s) => ({ id: s.id, title: s.title, after: s.after, state: s.state })), note: plan.approved ? "single step: no approval needed" : "show this plan to the owner; approve it with task_update when they agree" });
      }),
    mk("task_add", "Add a step to an existing plan.",
      Type.Object({ plan: Type.String(), ...StepSchema.properties }),
      (a) => text(ledger.addStep(a.plan, a as any, "superagent"))),
    mk("task_update", "Change the ledger. Step: set `step` and `to` (todo steps start with active). Plan: `plan` with approve:true and owner_event. Other fields: link, pr (fills the PR number of the condition), clear_flag.",
      Type.Object({
        step: opt(Type.String()), to: opt(Type.String({ description: "active | waiting | needs_owner | done | dropped" })),
        reason: opt(Type.String()), waiting_on: opt(Type.String()), until: opt(Type.String({ description: "ISO 8601 time to check again" })),
        question: opt(Type.String()), evidence: opt(Type.String({ description: "for owner_confirms: the owner's Matrix event id" })),
        link: opt(Type.String()), pr: opt(Type.Integer()),
        plan: opt(Type.String()), approve: opt(Type.Boolean()), clear_flag: opt(Type.Boolean()), owner_event: opt(Type.String()),
      }),
      (a) => {
        const out: string[] = [];
        if (a.plan) {
          if (a.approve) { ledger.approvePlan(a.plan, a.owner_event ?? "", "superagent"); out.push(`plan ${a.plan} approved`); }
          if (a.clear_flag) { ledger.clearFlag(a.plan, a.owner_event ?? ""); out.push(`plan ${a.plan} flag cleared`); }
        }
        if (a.step) {
          if (a.link) { ledger.addLink(a.step, a.link, "superagent"); out.push("link added"); }
          if (a.pr !== undefined) { ledger.fillCondition(a.step, { pr: a.pr }, "superagent"); out.push("pr filled in"); }
          if (a.to) {
            const s = ledger.setState(a.step, a.to as any, { actor: "superagent", reason: a.reason, waiting_on: a.waiting_on, until: a.until, question: a.question, evidence: a.evidence });
            out.push(`${s.id} is now ${s.state}`);
          }
        }
        if (!out.length) throw new LedgerError("nothing to do: give step+to, or plan+approve");
        return out.join("; ");
      }),
    mk("task_query", "Read the ledger. view: plans | steps | needs_owner | history | instructions.",
      Type.Object({ view: Type.String(), plan: opt(Type.String()), state: opt(Type.String()), step: opt(Type.String()) }),
      (a) => {
        switch (a.view) {
          case "plans": return text(ledger.plans().map((p) => ({ ...p, steps: ledger.steps({ plan: p.id }).map((s) => `${s.id} [${s.state}] ${s.title}`) })));
          case "steps": return text(ledger.steps({ plan: a.plan, state: a.state as any }));
          case "needs_owner": return text([...ledger.steps({ state: "needs_owner" }).map((s) => ({ step: s.id, title: s.title, question: s.question })), ...ledger.plans().filter((p) => p.needs_owner).map((p) => ({ plan: p.id, reason: p.needs_owner }))]);
          case "history": return text(ledger.events().filter((e: any) => !a.step || e.step === a.step || e.step_id === a.step || (e as any).step?.id === a.step).slice(-100));
          case "instructions": return text(memory.instructions().filter((i) => !a.state || i.status === a.state));
          default: throw new Error(`unknown view: ${a.view}`);
        }
      }),
  );

  // ---- memory -------------------------------------------------------------------
  tools.push(
    mk("memory_read", "Read a file or list a directory of the memory.", Type.Object({ path: Type.String() }), (a) => memory.read(a.path)),
    mk("memory_search", "Full-text search over older memory (Japanese works).", Type.Object({ query: Type.String(), limit: opt(Type.Integer()) }),
      (a) => memory.search(a.query, a.limit ?? 8).map((r) => `${r.path}: ${r.snippet}`).join("\n") || "no matches"),
    mk("memory_write",
      "Write memory. kind: memory (rewrite MEMORY.md), handoff (rewrite handoff.md), log (append to this run's log), proposal (new file; name required), decision, verdict (append one JSON line), thread_summary (new summary of this thread).",
      Type.Object({ kind: Type.String(), content: Type.String(), name: opt(Type.String()) }),
      async (a) => {
        const day = dateOf(ctx.clock());
        const slug = (a.name ?? "").replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "");
        switch (a.kind) {
          case "memory": await memory.rewrite("MEMORY.md", a.content); return "MEMORY.md rewritten";
          case "handoff": await memory.rewrite("handoff.md", a.content); return "handoff.md rewritten";
          case "log": memory.append(memory.runLogPath(ctx.runId), a.content + "\n"); return "logged";
          case "proposal": if (!slug) throw new Error("name is required"); memory.create(`proposals/${day}-${slug}.md`, a.content); return `proposals/${day}-${slug}.md`;
          case "decision": memory.appendJsonl(`ledger/decisions/${day}.jsonl`, { time: ctx.clock().toISOString(), run: ctx.runId, rules: ctx.cfg.rulesHash, text: a.content }); return "decision recorded";
          case "verdict": memory.appendJsonl(`ledger/verdicts/${day}.jsonl`, { time: ctx.clock().toISOString(), run: ctx.runId, text: a.content }); return "verdict recorded";
          case "thread_summary": {
            if (!ctx.thread) throw new Error("this run has no thread");
            const rel = `threads/${ctx.thread.replace(/[^\w.!:$-]/g, "_")}.md`;
            // A thread summary is the one memory file that is replaced: each handover supersedes the last.
            writeFileSync(memory.path(rel), a.content);
            memory.index(rel);
            return rel;
          }
          default: throw new Error(`unknown kind: ${a.kind}`);
        }
      }),
  );

  // ---- scratch, config ------------------------------------------------------------
  tools.push(
    mk("scratch_write", "Write a draft in this run's scratch directory. Nothing there can be run.", Type.Object({ path: Type.String(), content: Type.String() }), (a) => {
      const p = within(ctx.scratchDir, a.path);
      ensureDir(dirname(p));
      writeFileSync(p, a.content);
      return `wrote ${a.path}`;
    }),
    mk("scratch_read", "Read a draft from this run's scratch directory (empty path lists it).", Type.Object({ path: opt(Type.String()) }), (a) => {
      ensureDir(ctx.scratchDir);
      const p = within(ctx.scratchDir, a.path ?? "");
      return a.path ? readFileSync(p, "utf8") : readdirSync(p).sort().join("\n");
    }),
    mk("config_read", "Read the project configuration (rules, schedules, roles). Read-only.", Type.Object({ path: opt(Type.String()) }), (a) => {
      const p = within(ctx.cfg.dir, a.path ?? "");
      if (p.includes(`${sep}.git${sep}`) || p.endsWith(`${sep}.git`)) throw new Error("not readable");
      try { return readFileSync(p, "utf8"); } catch { return readdirSync(p).sort().join("\n"); }
    }),
  );

  if (ctx.workers) tools.push(...workerTools(ctx.workers));
  return tools;
}

/** The `worker_*` tools: the interface is fixed now; phase 2 supplies `agentd` behind it. */
export function workerTools(w: WorkerPort): AgentTool<any>[] {
  return [
    mk("worker_spawn", "Start a worker of a kind from workers.toml.", Type.Object({ kind: Type.String(), name: Type.String(), cwd: opt(Type.String()) }), (a) => w.spawn(a)),
    mk("worker_list", "List workers: name, kind, state.", Type.Object({}), () => w.list()),
    mk("worker_tail", "The current screen and recent scrollback of a worker.", Type.Object({ name: Type.String(), lines: opt(Type.Integer()) }), (a) => w.tail(a)),
    mk("worker_send", "Type into a worker, for a stuck prompt. Conversation goes through Matrix.", Type.Object({ name: Type.String(), text: Type.String() }), (a) => w.send(a)),
    mk("worker_kill", "Stop a worker.", Type.Object({ name: Type.String() }), (a) => w.kill(a)),
  ];
}

/** Phase 1: there is no `agentd` yet. */
export const stubWorkers: WorkerPort = {
  spawn: async () => { throw new Error("workers are not available yet (phase 2): ask the owner via needs_owner"); },
  list: async () => "no workers (phase 2)",
  tail: async () => { throw new Error("workers are not available yet (phase 2)"); },
  send: async () => { throw new Error("workers are not available yet (phase 2)"); },
  kill: async () => { throw new Error("workers are not available yet (phase 2)"); },
};
