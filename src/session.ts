import { StreamFn } from "@mariozechner/pi-agent-core";
import { Model } from "@mariozechner/pi-ai";
import { join } from "node:path";
import { LoadedConfig } from "./config.js";
import { GithubApi } from "./github.js";
import { Lanes } from "./lanes.js";
import { Ledger } from "./ledger/ledger.js";
import { MatrixPort } from "./matrix/types.js";
import { ThreadLog } from "./matrix/threadlog.js";
import { Memory } from "./memory.js";
import { systemPrompt } from "./prompt.js";
import { InboundItem, RunOutcome, executeRun } from "./run.js";
import { CursorData, JsonState } from "./state.js";
import { SubagentStarter, WorkerPort } from "./tools/context.js";
import { buildTools } from "./tools/index.js";
import { Clock, Inbox, ensureDir, stamp } from "./util.js";

export interface SessionDeps {
  getConfig: () => LoadedConfig;
  memory: Memory;
  ledger: Ledger;
  gh: GithubApi;
  matrix: MatrixPort;
  threadLog: ThreadLog;
  cursors: JsonState<CursorData>;
  subagents: SubagentStarter;
  workers?: WorkerPort;
  stateDir: string;
  clock: Clock;
  resolveModel: (spec: string) => Model<any>;
  streamFn?: StreamFn;
  /** Called with the items a model response has answered. */
  onHandled: (items: InboundItem[]) => void;
  /** Called with the items a run that ended in an error owned and did not answer. */
  onFailed: (items: InboundItem[], error: string) => void;
  log: (m: string) => void;
  signal?: AbortSignal;
}

let counter = 0;

/** What a run is given to read first: small files, open work, the thread. */
export function buildContext(d: SessionDeps, thread: string | undefined, first: InboundItem[]): string {
  const { memory, ledger } = d;
  const parts: string[] = [];
  const read = (f: string) => { try { return memory.read(f).trim(); } catch { return ""; } };
  parts.push(`# MEMORY.md\n${read("MEMORY.md") || "(empty)"}`);
  parts.push(`# handoff.md\n${read("handoff.md") || "(empty)"}`);
  const open = memory.instructions().filter((i) => i.status === "open" || i.status === "planned");
  parts.push(`# Open instructions\n${open.map((i) => `- ${i.event_id} [${i.status}] ${i.body?.slice(0, 160) ?? ""}`).join("\n") || "(none)"}`);
  const steps = ledger.steps().filter((s) => s.state !== "done" && s.state !== "dropped");
  parts.push(`# Open steps\n${steps.map((s) => `- ${s.id} [${s.state}] ${s.title}${s.after.length ? ` (after ${s.after.join(",")})` : ""}`).join("\n") || "(none)"}`);
  if (thread) {
    const summary = read(`threads/${thread.replace(/[^\w.!:$-]/g, "_")}.md`);
    if (summary) parts.push(`# Summary of this thread so far\n${summary}`);
    const seen = new Set(first.map((i) => i.eventId));
    const msgs = d.threadLog.read(thread, d.cursors.value.threads[thread]).filter((e) => !seen.has(e.eventId));
    if (msgs.length) parts.push(`# Thread messages since the last run\n${msgs.map((e) => `[${e.from} ${e.eventId}] ${e.body}`).join("\n")}`);
  }
  parts.push("# Now");
  return parts.join("\n\n");
}

/** Make the function the lanes call: one run, from context assembly to its log. */
export function makeRunFn(d: SessionDeps): (lane: string, first: InboundItem[], inbox: Inbox<InboundItem>) => Promise<void> {
  return async (lane, first, inbox) => {
    const cfg = d.getConfig();
    const thread = lane.startsWith("thread:") ? lane.slice(7) : undefined;
    const id = `run-${stamp(d.clock()).replace(/[-:TZ]/g, "")}-${++counter}`;
    const scratchDir = join(d.stateDir, "scratch", id);
    ensureDir(scratchDir);
    let acked = false;
    const tools = buildTools({
      cfg, memory: d.memory, ledger: d.ledger, gh: d.gh, matrix: d.matrix, threadLog: d.threadLog, subagents: d.subagents,
      workers: d.workers, clock: d.clock, runId: id, thread, scratchDir, onOwnerReply: () => { acked = true; },
    });
    const started = d.clock();
    const outcome: RunOutcome = await executeRun({
      id, model: d.resolveModel(cfg.project.model), streamFn: d.streamFn, tools,
      systemPrompt: systemPrompt(cfg.project, cfg.rules, cfg.rulesHash),
      context: buildContext(d, thread, first), first, inbox,
      idleMs: thread ? cfg.project.idleMinutes * 60_000 : 0,
      budget: { toolCalls: cfg.project.budget.toolCallsPerMessage, toolMs: cfg.project.budget.toolSecondsPerMessage * 1000 },
      requireAck: first.some((i) => i.kind === "owner"),
      acked: () => acked,
      handoverFraction: cfg.project.handoverFraction,
      transcriptPath: d.memory.path(d.memory.transcriptPath(id)),
      untasked: () => d.memory.instructions().filter((i) => i.status === "open" && (!thread || i.thread === thread)).map((i) => i.event_id),
      onHandled: d.onHandled, signal: d.signal,
      onOwnerArrived: () => { acked = false; },
    });
    if (outcome.status === "error" && outcome.unhandled.length) d.onFailed(outcome.unhandled, outcome.error ?? "run failed");
    const counts = new Map<string, number>();
    for (const t of outcome.tools) counts.set(t.name, (counts.get(t.name) ?? 0) + 1);
    const logPath = d.memory.runLogPath(id);
    const body = [
      `# ${id}`, "",
      `lane: ${lane}`, `started: ${started.toISOString()}`, `ended: ${d.clock().toISOString()}`,
      `model: ${cfg.project.model}`, `rules: ${cfg.rulesHash}`, `status: ${outcome.status}${outcome.error ? ` (${outcome.error})` : ""}`,
      `cost: ${outcome.cost.toFixed(4)}`, "",
      "## Woken by", ...first.map((i) => `- ${i.kind}${i.eventId ? ` ${i.eventId}` : ""}: ${i.text.slice(0, 300).replace(/\n/g, " ")}`), "",
      "## Tool calls", ...[...counts].map(([n, c]) => `- ${n} × ${c}`), "",
      "## Last words", outcome.finalText || "(none)", "",
    ].join("\n");
    try { d.memory.append(logPath, body); } catch (e) { d.log(`could not write the run log: ${e}`); }
    d.memory.commit(`run ${id} (${lane})`);
  };
}

export function makeLanes(d: SessionDeps): Lanes {
  return new Lanes(makeRunFn(d), d.log);
}
