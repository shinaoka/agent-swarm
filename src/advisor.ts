import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { StreamFn } from "@mariozechner/pi-agent-core";
import { Model } from "@mariozechner/pi-ai";
import { AdvisorConfig, LoadedConfig, loadAdvisor, loadConfig } from "./config.js";
import { GhCli, GithubApi, GithubReader } from "./github.js";
import { Lanes } from "./lanes.js";
import { MatrixPort, Mention } from "./matrix/types.js";
import { ThreadLog } from "./matrix/threadlog.js";
import { Memory } from "./memory.js";
import { defaultResolveModel } from "./daemon.js";
import { advisorPrompt } from "./prompt.js";
import { InboundItem, executeRun } from "./run.js";
import { Spend } from "./spend.js";
import { cursorState, spendState } from "./state.js";
import { AdvisorContext } from "./tools/context.js";
import { buildAdvisorTools } from "./tools/index.js";
import { Clock, Inbox, ensureDir, sleep, stamp, systemClock } from "./util.js";

/** Where an advisor's memory lives unless `--memory` says otherwise: `<project>-advisor-<name>`, next to the configuration. */
export const advisorMemoryDir = (configDir: string, project: string, id: string): string => join(dirname(resolve(configDir)), `${project}-advisor-${id}`);

/** Where its cursors and scratch live: never the superagent's state directory. */
export const advisorStateDir = (home: string, project: string, id: string): string => join(home, ".local", "state", "agent-swarm", `${project}-advisor-${id}`);

const real = (p: string): string => { try { return realpathSync(p); } catch { return resolve(p); } };

/**
 * An advisor must never be started on the superagent's memory. Refused when its directory is one of the
 * superagent's (`superagentDirs`: the convention `<project>-memory` next to the configuration, and whatever
 * `--superagent-memory` names), and also when the directory already holds a task ledger, which only a
 * superagent's memory has. The second check does not depend on anyone naming the right path.
 */
export function assertOwnMemory(memoryDir: string, superagentDirs: string[]): void {
  const dir = real(memoryDir);
  for (const s of superagentDirs) {
    if (real(s) === dir) throw new Error(`refusing to start: the advisor's memory ${memoryDir} is the superagent's memory (${s}). An advisor has its own memory directory.`);
  }
  if (existsSync(join(dir, "tasks", "events.jsonl")) || existsSync(join(dir, "tasks", "state.sqlite"))) {
    throw new Error(`refusing to start: ${memoryDir} holds a task ledger, so it is a superagent's memory. An advisor has its own memory directory.`);
  }
}

export interface AdvisorOptions {
  configDir: string;
  /** The advisor's id: the file name of `advisors/<id>.toml`. */
  advisor: string;
  memoryDir: string;
  stateDir: string;
  /** Directories known to be the superagent's memory; the advisor refuses to start on any of them. */
  superagentMemory?: string[];
  matrix: MatrixPort;
  gh?: GithubApi & GithubReader;
  ghTimeoutMs?: number;
  resolveModel?: (spec: string) => Model<any>;
  streamFn?: StreamFn;
  clock?: Clock;
  log?: (m: string) => void;
}

/** A message may open with a line naming what it is: `advisor-input: debrief` or `advisor-input: patrol-diff <gate>`. */
const HEADER = /^\s*advisor-input:\s*(debrief|patrol-diff)\b[ \t]*([^\n]*)\n?/i;

/**
 * The two ways an advisor learns arrive as ordinary messages on the same lane, with a kind, rather than as a
 * separate `--debrief` request: the superagent and the patrol already write to Matrix and Koushi wakes the
 * advisor for them, so there is one intake, one wake filter, one cursor and one place to look when something
 * goes wrong. The persona says how to record each kind. Anything without the header is a question.
 */
export function classify(body: string, fromOwner: boolean): { kind: InboundItem["kind"]; text: string } {
  const m = HEADER.exec(body);
  if (!m) return { kind: fromOwner ? "owner" : "ask", text: body };
  const kind = m[1].toLowerCase() === "debrief" ? "debrief" : "patrol_diff";
  return { kind, text: `${m[2] ? `(${m[2].trim()})\n` : ""}${body.slice(m[0].length)}` };
}

const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 300_000;

type Entry = { cursor: string; eventId: string | null; done: boolean };

/**
 * The advisor's program: the superagent's harness with fewer tools and its own memory. It wakes when mentioned,
 * runs, answers and ends. It has no scheduler, no ledger, no subagents and no workers: nothing to start a
 * superagent run with, and no task tool for a model to call.
 */
export class AdvisorDaemon {
  readonly cfg: LoadedConfig;
  readonly advisor: AdvisorConfig;
  readonly memory: Memory;
  readonly lanes: Lanes;
  readonly clock: Clock;
  readonly spend: Spend;
  private cursors;
  private threadLog: ThreadLog;
  private gh: GithubApi & GithubReader;
  private pending: Entry[] = [];
  private dispatched = new Set<string>();
  private retries = new Map<string, { m: Mention; entry: Entry; attempts: number; due: number }>();
  private polled: string | undefined;
  private epoch = 0;
  private abort = new AbortController();
  private log: (m: string) => void;
  private resolve: (spec: string) => Model<any>;
  private counter = 0;

  constructor(private o: AdvisorOptions) {
    this.clock = o.clock ?? systemClock;
    this.log = o.log ?? ((m) => console.error(`[advisor ${o.advisor}] ${m}`));
    this.cfg = loadConfig(o.configDir);
    this.advisor = loadAdvisor(o.configDir, o.advisor, this.cfg.project);
    // Before anything is created or opened: a refused start leaves the superagent's memory untouched.
    assertOwnMemory(o.memoryDir, [...(o.superagentMemory ?? []), join(dirname(resolve(o.configDir)), `${this.cfg.project.name}-memory`)]);
    this.memory = new Memory(o.memoryDir, this.clock);
    this.memory.init({ ledger: false });
    this.cursors = cursorState(o.stateDir);
    this.spend = new Spend(spendState(o.stateDir), this.clock);
    this.threadLog = new ThreadLog(o.stateDir);
    this.gh = o.gh ?? new GhCli(o.ghTimeoutMs);
    this.resolve = o.resolveModel ?? ((spec) => defaultResolveModel(spec, this.cfg.project.custom));
    this.lanes = new Lanes((lane, first, inbox) => this.run(lane, first, inbox), this.log);
  }

  /**
   * Who may ask: the owner, the superagent and the workers it started (`askers` of the advisor's file).
   * This is the soft boundary. The hard one is Koushi's wake filter, which decides who can wake this advisor at
   * all; this check only keeps a message that got through from being answered when it is from nobody on the
   * list. A message from anyone else is not answered, not recorded and not remembered.
   */
  private mayAsk(senderId: string): boolean {
    return senderId === this.cfg.project.matrix.ownerId || this.advisor.askers.includes(senderId);
  }

  // ---- Matrix in -------------------------------------------------------------

  async handleMention(m: Mention): Promise<void> {
    if (m.eventId && (this.dispatched.has(m.eventId) || this.retries.has(m.eventId))) return;
    const entry: Entry = { cursor: m.cursor, eventId: m.eventId, done: false };
    this.pending.push(entry);
    await this.process(m, entry);
  }

  private async process(m: Mention, entry: Entry): Promise<void> {
    try {
      const { matrix } = this.cfg.project;
      if (!m.eventId || m.kind === "invite" || ![matrix.ownerRoom, matrix.workRoom].includes(m.roomId) || this.cursors.value.handled.includes(m.eventId)) return this.finish(entry);
      if (!this.mayAsk(m.senderId)) return this.finish(entry);
      const msg = await this.o.matrix.getMessage(m.roomId, m.eventId);
      if (msg.body === null) return this.finish(entry);
      const root = m.threadRoot ?? m.eventId;
      const fromOwner = m.senderId === matrix.ownerId;
      const { kind, text } = classify(msg.body, fromOwner);
      this.threadLog.add(root, { eventId: m.eventId, senderId: m.senderId, timestampMs: m.timestampMs, body: msg.body, from: fromOwner ? "owner" : "other" });
      this.dispatched.add(m.eventId);
      this.retries.delete(m.eventId);
      this.lanes.dispatch(`thread:${root}`, { kind, text, eventId: m.eventId, senderId: m.senderId, roomId: m.roomId, thread: root });
    } catch (e) {
      if (!m.eventId) return this.finish(entry);
      this.dispatched.delete(m.eventId);
      const attempts = (this.retries.get(m.eventId)?.attempts ?? 0) + 1;
      const delay = Math.min(RETRY_BASE_MS * 2 ** (attempts - 1), RETRY_MAX_MS);
      this.retries.set(m.eventId, { m, entry, attempts, due: this.clock().getTime() + delay });
      this.log(`mention ${m.eventId}: ${(e as Error).message} (attempt ${attempts}, retry in ${Math.round(delay / 1000)}s)`);
    }
  }

  async retryDue(): Promise<number> {
    const now = this.clock().getTime();
    let n = 0;
    for (const r of [...this.retries.values()]) {
      if (r.due > now) continue;
      n++;
      await this.process(r.m, r.entry);
    }
    return n;
  }

  private finish(e: Entry): void {
    e.done = true;
    this.commitFeed();
  }

  private markHandled(items: InboundItem[]): void {
    const c = this.cursors.value;
    for (const i of items) {
      if (!i.eventId) continue;
      this.dispatched.delete(i.eventId);
      c.handled.push(i.eventId);
      if (i.thread) c.threads[i.thread] = i.eventId;
      const p = this.pending.find((x) => x.eventId === i.eventId);
      if (p) p.done = true;
    }
    if (c.handled.length > 2000) c.handled.splice(0, c.handled.length - 2000);
    this.commitFeed();
  }

  /** A run that ended in an error: its items are counted as handled (a replay must not start them again). */
  private markFailed(items: InboundItem[], error: string): void {
    this.markHandled(items);
    this.polled = this.cursors.value.feed;
    this.epoch++;
    this.log(`run failed, ${items.length} item(s) marked failed: ${error}`);
  }

  private commitFeed(): void {
    while (this.pending[0]?.done) this.cursors.value.feed = this.pending.shift()!.cursor;
    this.cursors.save();
  }

  async feedLoop(): Promise<void> {
    while (!this.abort.signal.aborted) {
      try {
        await this.retryDue();
        const epoch = this.epoch;
        const r = await this.o.matrix.waitForMentions(this.polled ?? this.cursors.value.feed, 25_000, this.abort.signal);
        const current = epoch === this.epoch;
        if (r.cursor && current) this.polled = r.cursor;
        for (const m of r.mentions) await this.handleMention(m);
        if (current && !this.pending.length && r.cursor) { this.cursors.value.feed = r.cursor; this.cursors.save(); }
      } catch (e) {
        if (this.abort.signal.aborted) return;
        this.log(`matrix feed: ${(e as Error).message}`);
        await sleep(5_000);
      }
    }
  }

  // ---- one run -------------------------------------------------------------------

  /** What a run starts from: this advisor's own small files and its thread. Never the superagent's. */
  private context(thread: string, first: InboundItem[]): string {
    const read = (f: string) => { try { return this.memory.read(f).trim(); } catch { return ""; } };
    const parts = [`# MEMORY.md\n${read("MEMORY.md") || "(empty)"}`, `# handoff.md\n${read("handoff.md") || "(empty)"}`];
    const summary = read(`threads/${thread.replace(/[^\w.!:$-]/g, "_")}.md`);
    if (summary) parts.push(`# Summary of this thread so far\n${summary}`);
    const seen = new Set(first.map((i) => i.eventId));
    const msgs = this.threadLog.read(thread, this.cursors.value.threads[thread]).filter((e) => !seen.has(e.eventId));
    if (msgs.length) parts.push(`# Thread messages since the last run\n${msgs.map((e) => `[${e.from} ${e.eventId}] ${e.body}`).join("\n")}`);
    parts.push("# Now");
    return parts.join("\n\n");
  }

  private async reply(item: InboundItem, text: string): Promise<void> {
    const roomId = item.roomId ?? this.cfg.project.matrix.ownerRoom;
    const { eventId } = await this.o.matrix.send({ roomId, threadRoot: item.thread, body: text, mentions: item.senderId ? [item.senderId] : [] });
    this.threadLog.add(item.thread ?? eventId, { eventId, senderId: this.cfg.project.matrix.accountId, timestampMs: this.clock().getTime(), body: text, from: "agent" });
  }

  private async run(lane: string, first: InboundItem[], inbox: Inbox<InboundItem>): Promise<void> {
    const cfg = this.cfg;
    const limit = cfg.project.budget.dailyCost;
    const thread = lane.slice("thread:".length);
    if (this.spend.reached(limit)) {
      this.log(`lane ${lane}: not run, the daily cost ceiling is reached`);
      for (const i of first) if (i.kind === "ask" || i.kind === "owner") await this.reply(i, "I cannot answer today: the daily cost ceiling is reached.").catch(() => {});
      this.markFailed(first.filter((i) => i.eventId), "the daily cost ceiling is reached");
      return;
    }
    const id = `run-${stamp(this.clock()).replace(/[-:TZ]/g, "")}-${++this.counter}`;
    let replies = 0;
    const roomOf = first.find((i) => i.roomId)?.roomId;
    const ctx: AdvisorContext = {
      cfg, memory: this.memory, matrix: this.o.matrix, threadLog: this.threadLog, clock: this.clock, runId: id, thread, replyRoom: roomOf,
      // Narrowed on purpose: the advisor's GitHub is three read calls and a file read, not the whole client.
      gh: { pr: (r, n) => this.gh.pr(r, n), issue: (r, n) => this.gh.issue(r, n), listOpen: (r) => this.gh.listOpen(r) },
      repoFile: (r, p, ref) => this.gh.repoFile(r, p, ref),
      repos: this.advisor.repos,
      onOwnerReply: () => { replies++; },
    };
    const started = this.clock();
    const outcome = await executeRun({
      id, model: this.resolve(this.advisor.model), streamFn: this.o.streamFn, tools: buildAdvisorTools(ctx),
      systemPrompt: advisorPrompt(cfg.project, this.advisor, cfg.rules, cfg.rulesHash),
      context: this.context(thread, first), first, inbox,
      idleMs: 0, // answer and end; a follow-up is a new mention and a new run
      budget: { toolCalls: cfg.project.budget.toolCallsPerMessage, toolMs: cfg.project.budget.toolSecondsPerMessage * 1000 },
      budgetExempt: ["matrix_send", "memory_write"],
      requireAck: false, // the reply is the answer; there is no ledger to acknowledge into
      acked: () => true,
      handoverFraction: cfg.project.handoverFraction,
      maxTurns: cfg.project.budget.turnsPerRun,
      onCost: (c) => this.spend.add(c),
      halt: () => (this.spend.reached(limit) ? `the daily cost ceiling (${limit}) is reached` : undefined),
      transcriptPath: this.memory.path(this.memory.transcriptPath(id)),
      answers: { sends: () => replies, fallback: (item, text) => this.reply(item, text) },
      onHandled: (items) => this.markHandled(items), signal: this.abort.signal,
    });
    if ((outcome.status === "error" || outcome.status === "limit") && outcome.unhandled.length) this.markFailed(outcome.unhandled, outcome.error ?? outcome.limit ?? "run failed");
    const counts = new Map<string, number>();
    for (const t of outcome.tools) counts.set(t.name, (counts.get(t.name) ?? 0) + 1);
    const body = [
      `# ${id}`, "", `advisor: ${this.advisor.name}`, `lane: ${lane}`, `started: ${started.toISOString()}`, `ended: ${this.clock().toISOString()}`,
      `model: ${this.advisor.model}`, `status: ${outcome.status}${outcome.error ?? outcome.limit ? ` (${outcome.error ?? outcome.limit})` : ""}`, `cost: ${outcome.cost.toFixed(4)}`, "",
      "## Woken by", ...first.map((i) => `- ${i.kind}${i.eventId ? ` ${i.eventId}` : ""} from ${i.senderId ?? "?"}: ${i.text.slice(0, 300).replace(/\n/g, " ")}`), "",
      "## Tool calls", ...[...counts].map(([n, c]) => `- ${n} × ${c}`), "", "## Last words", outcome.finalText || "(none)", "",
    ].join("\n");
    try { this.memory.append(this.memory.runLogPath(id), body); } catch (e) { this.log(`could not write the run log: ${e}`); }
    this.memory.commit(`run ${id} (${lane})`);
  }

  // ---- life cycle ---------------------------------------------------------------

  async start(): Promise<void> {
    ensureDir(this.o.stateDir);
    this.log(`advisor "${this.advisor.name}" of "${this.cfg.project.name}", memory ${this.memory.root}`);
    void this.feedLoop();
  }

  async stop(): Promise<void> {
    this.abort.abort();
    await this.lanes.idle();
    this.memory.commit("stop");
  }
}
