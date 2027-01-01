import { readFileSync, writeFileSync } from "node:fs";
import { StreamFn } from "@mariozechner/pi-agent-core";
import { Model } from "@mariozechner/pi-ai";
import { join } from "node:path";
import { LoadedConfig } from "./config.js";
import { GithubApi, PackageRegistry } from "./github.js";
import { Lanes } from "./lanes.js";
import { Ledger } from "./ledger/ledger.js";
import type { LedgerView } from "./ledger/ledger.js";
import type { Step } from "./ledger/types.js";
import { MatrixPort } from "./matrix/types.js";
import { levelForKinds } from "./reasoning-by-wake.js";
import { agentSessionKey, sessionIdFor } from "./model.js";
import { ThreadLog } from "./matrix/threadlog.js";
import { Memory } from "./memory.js";
import { writeCutOffHandoff } from "./handoff.js";
import { isQuotaError } from "./model.js";
import { ScheduleBook } from "./agent-schedules.js";
import { SendGuard } from "./chatter.js";
import { Refusal, Spend } from "./spend.js";
import { RequestBook, describeRequest, formatAnswer } from "./worker-requests.js";
import { systemPrompt } from "./prompt.js";
import { cacheLogger } from "./cache-log.js";
import { compactIfNeeded, bodyCacheKeyEnabled, continuingEnabled, deltaContext, readStoredSession, sessionMemo, snapshotOf, stripThinking, writeStoredSession } from "./continuing.js";
import { compactionLimits } from "./session-limits.js";
import { costFnFor } from "./cost.js";
import { formatIn } from "./time.js";
import { DEFAULT_INSTRUCTION_STALE_HOURS, instructionAge, resolveInstructions } from "./instructions.js";
import { InboundItem, RunOutcome, executeRun, mentionToRun } from "./run.js";
import { CursorData, JsonState } from "./state.js";
import { SubagentStarter, WorkerPort } from "./tools/context.js";
import { buildTools } from "./tools/index.js";
import { Clock, Inbox, ensureDir, stamp } from "./util.js";

export interface SessionDeps {
  getConfig: () => LoadedConfig;
  memory: Memory;
  ledger: Ledger;
  /** The leads' ledgers, for the superagent's portfolio view (absent for a lead's own runs). */
  portfolio?: () => LedgerView[];
  gh: GithubApi;
  /** #195: the package registries (crates.io, npm, PyPI), read by package_status and the publish checks. */
  packages?: PackageRegistry;
  matrix: MatrixPort;
  threadLog: ThreadLog;
  cursors: JsonState<CursorData>;
  subagents: SubagentStarter;
  /** The superagent's own schedules and scripts. */
  schedules?: ScheduleBook;
  /** The program's rules against chatter, kept across runs (a repeated message is recognised from an earlier run too). */
  guard?: SendGuard;
  workers?: WorkerPort;
  /** The queue of leads' worker requests; the dispatch lane (`job:dispatch`) reads and answers it. */
  requests?: RequestBook;
  wakeDispatch?: (reason: string) => string;
  /** When the dispatch lane last ran, and how many requests wait (see `Daemon.dispatchState`). */
  dispatchState?: () => { lastRunAt?: string; pending: number };
  stateDir: string;
  clock: Clock;
  spend: Spend;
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

/** The superagent's lane for worker requests: apart from the owner's threads, so a request never queues behind a conversation. */
export const DISPATCH_LANE = "job:dispatch";

/** What a run is given to read first: small files, open work, the thread. */
/** History is read for the gist, not for the full report: a long message is clipped (the current items are not). */
const clipHistory = (s: string, n = 400): string => (s.length > n ? `${s.slice(0, n)}… (${s.length} chars)` : s);

export function buildContext(d: Pick<SessionDeps, "memory" | "ledger" | "threadLog" | "cursors">, thread: string | undefined, first: InboundItem[], room?: string, now: Date = new Date(), tz = "UTC", extra?: string, staleHours: number = DEFAULT_INSTRUCTION_STALE_HOURS): string {
  const { memory, ledger } = d;
  const parts: string[] = [];
  const read = (f: string) => { try { return memory.read(f).trim(); } catch { return ""; } };
  // #308: the order is stable to changing, so the prompt cache holds as far as it can: open steps and instructions in a
  // fixed order (by id, not by age), then the handoff, then the thread, the messages and "Now". No clock time and no
  // relative age ("3 h ago") in the stable part: they change every run and would throw the prefix away.
  const all = ledger.steps().filter((s) => s.state !== "done" && s.state !== "dropped");
  const shown = all.filter((s) => ["active", "waiting", "needs_owner", "parked"].includes(s.state) || ledger.derive(s).state === "ready");
  const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id, undefined, { numeric: true });
  shown.sort(byId);
  const more = all.length - shown.length;
  const lines = shown.slice(0, 40).map((s) => `- ${s.id} [${s.state}] ${s.title.length > 90 ? `${s.title.slice(0, 90)}…` : s.title}${s.after.length ? ` (after ${s.after.join(",")})` : ""}`);
  parts.push(`# Open steps (${shown.length} of ${all.length}${more > 0 ? `; ${more} wait on their dependencies, task_query view=steps has them` : ""})\n${lines.join("\n") || "(none)"}${shown.length > 40 ? `\n… ${shown.length - 40} more (task_query view=steps)` : ""}`);
  // One line per instruction, a title and a short summary: 408 `planned` entries with 160 characters each were ~72K of every
  // run's first message, and nothing closed them (issue #121). The full text is one tool call away.
  // #187: an instruction whose plans all finished is resolved here; each line shows when the owner asked, and one older
  // than the threshold is flagged STALE (the relay of an old message is re-read against GitHub before it is sent).
  resolveInstructions(memory, ledger, now);
  const open = memory.instructions().filter((i) => i.status === "open" || i.status === "planned");
  open.sort((a, b) => String(a.event_id).localeCompare(String(b.event_id)));
  const OPEN_CAP = 20;
  const ages = open.map((i) => instructionAge(i, now, staleHours));
  const staleCount = ages.filter((a) => a.stale).length;
  const line = (i: { event_id: string; status: string; body?: string; asked?: string; time: string }, a: { askedMs: number; hours: number; stale: boolean }) => {
    const one = String(i.body ?? "").replace(/\s+/g, " ").trim();
    const asked = Number.isFinite(a.askedMs) ? formatIn(a.askedMs, tz).slice(0, 10) : "?";
    return `- ${i.event_id} [${i.status}] asked ${asked}${a.stale ? " STALE" : ""} ${one.length > 100 ? `${one.slice(0, 100)}…` : one}`;
  };
  parts.push(`# Open instructions (${open.length}${staleCount ? `, ${staleCount} stale > ${staleHours}h` : ""})\n${open.slice(0, OPEN_CAP).map((i, k) => line(i, ages[k])).join("\n") || "(none)"}${open.length > OPEN_CAP ? `\n… ${open.length - OPEN_CAP} more: instruction_list` : ""}`);
  // The handoff changes as the work moves, so it belongs here (in the run's own message), not to the fixed system
  // prompt: a changed system prompt would throw away the whole cached prefix on every run.
  const handoff = (() => { try { const h = memory.read("handoff.md").trim(); return h.length > 6000 ? `${h.slice(0, 6000)}\n[truncated: ${h.length - 6000} more characters in handoff.md]` : h; } catch { return ""; } })();
  if (handoff) parts.push(`# handoff.md\n\n${handoff}`);
  if (thread) {
    const summary = read(`threads/${thread.replace(/[^\w.!:$-]/g, "_")}.md`);
    if (summary) parts.push(`# Summary of this thread so far\n${summary.length > 4000 ? `${summary.slice(0, 4000)}\n[truncated]` : summary}`);
    const all = d.threadLog.read(thread);
    const rootEntry = all.find((e) => e.eventId === thread);
    // The message the thread answers is the subject of the reply, even when it was seen in an earlier run.
    if (rootEntry) parts.push(`# The message this thread answers\n[${rootEntry.from} ${rootEntry.senderId} ${rootEntry.eventId}] ${clipHistory(rootEntry.body, 2000)}`);
    const seen = new Set(first.map((i) => i.eventId));
    const msgs = all.filter((e) => e.eventId !== thread && !seen.has(e.eventId));
    if (msgs.length) parts.push(`# Thread messages since the last run\n${msgs.map((e) => `[${e.from} ${e.eventId}${e.thread ? ` in thread ${e.thread}` : ""}] ${clipHistory(e.body)}`).join("\n")}`);
  }
  // #sir is a flat timeline (each top-level message is its own thread), so a follow-up must still see what was just said:
  // the room's recent messages, including this agent's own.
  if (room) {
    const seen = new Set(first.map((i) => i.eventId));
    const recent = d.threadLog.read(`room:${room}`, undefined, RECENT_ROOM_MESSAGES).filter((e) => !seen.has(e.eventId));
    if (recent.length) parts.push(`# Recent messages in this room (history; not a task list)\n${recent.map((e) => `[${e.from} ${e.eventId}${e.thread ? ` in thread ${e.thread}` : ""}] ${clipHistory(e.body)}`).join("\n")}\n\nThe messages to answer in this run are the ones under # Now. A message here that another run already answered is not yours to answer again.`);
  }
  if (extra) parts.push(extra);
  const utc = now.toISOString().slice(0, 16).replace("T", " ");
  parts.push(`# Now\n${formatIn(now.getTime(), tz)} (UTC ${utc}; the peak/off-peak prices follow UTC)`);
  return parts.join("\n\n");
}

/**
 * How many of the room's messages a run sees without asking: enough for a conversation, small enough to stay cheap.
 * 20 → 12 (2026-12-05): the window is the one part of the prompt that changes every run, so every message in it is
 * uncached input — and the agents' own reports are long. Older messages are a `matrix_read` away.
 */
export const RECENT_ROOM_MESSAGES = 12;

/** The memory that goes into the system prompt (the fixed prefix), not into the run's own message. */
export function memoryText(d: { memory: Pick<Memory, "read"> }): { memo: string } {
  const read = (f: string) => { try { return d.memory.read(f); } catch { return ""; } };
  return { memo: read("MEMORY.md") };
}

/**
 * The portfolio, for the superagent's own runs: where each lead's work stands, so a run can judge and steer instead of
 * relaying. Cheap by construction — titles and counts, not notes — and it replaces the `task_query leads` a run used to
 * make before it could say anything about the whole.
 */
export function portfolioText(views: LedgerView[]): string {
  const lines: string[] = [];
  for (const v of views) {
    const plans = v.plans().filter((p) => !p.thread || true); // a plan is open until its steps are: the counts below say
    if (!plans.length) continue;
    lines.push(`## ${v.scope.replace(/^lead:/, "lead-")}`);
    for (const p of plans.slice(0, 6)) {
      const steps = v.steps({ plan: p.id });
      const open = steps.filter((s: Step) => { const st = v.derive(s).state; return st !== "done" && st !== "dropped"; });
      const active = open.filter((s: Step) => v.derive(s).state === "active").map((s: Step) => s.title.slice(0, 60));
      const waiting = open.filter((s: Step) => v.derive(s).state === "waiting").length;
      const owner = open.filter((s: Step) => v.derive(s).state === "needs_owner").length;
      const ready = open.filter((s: Step) => v.derive(s).state === "ready").length;
      lines.push(`- ${p.id} ${p.title.slice(0, 80)}: ${open.length} open (${active.length ? `active: ${active.join("; ")}` : "nothing active"}${waiting ? `, ${waiting} waiting` : ""}${ready ? `, ${ready} ready` : ""}${owner ? `, ${owner} needs the owner` : ""})`);
    }
  }
  return lines.length ? `# Portfolio (your leads' work)\n${lines.join("\n")}` : "";
}

/**
 * What the dispatch lane reads besides the usual files: every open request, most urgent first, the kind/slot inventory of
 * dispatch.toml (the one list the dispatcher starts from, #177) and the machines' notes.
 */
export function dispatchContext(machines: string, book: RequestBook, tz = "UTC", kinds: Record<string, { machine: string; slots: string[] }> = {}): string {
  const pending = book.pending();
  const inventory = Object.keys(kinds).length
    ? `# kinds and slots (dispatch.toml)\n${Object.entries(kinds).sort(([a], [b]) => a.localeCompare(b)).map(([name, k]) => `- ${name}: ${k.machine}; slots ${k.slots.join(", ")}`).join("\n")}`
    : "";
  return [`# Pending worker requests (${pending.length}; priority, then age)`, pending.map((r) => describeRequest(r, tz)).join("\n") || "(none)", inventory, `# machines.toml (notes only)`, machines.trim() || "(no machines.toml: use worker_list and the dispatcher's limits)"].filter(Boolean).join("\n\n");
}

/** Tell the owner, once a day, that the cost ceiling was reached (a warning; the runs continue). */
/** One line to the owner the first time a day a run dies of a quota: the config switch is theirs to flip. */
async function noticeQuota(d: SessionDeps, why: string): Promise<void> {
  try {
    const day = d.clock().toISOString().slice(0, 10);
    const path = join(d.stateDir, "quota-notice.json");
    let said: string[] = [];
    try { said = JSON.parse(readFileSync(path, "utf8")) as string[]; } catch { /* first time */ }
    if (said.includes(day)) return;
    const m = d.getConfig().project.matrix;
    const provider = d.getConfig().project.custom?.provider ?? "the provider";
    await d.matrix.send({ roomId: m.ownerRoom, body: `${provider} is out of quota — runs fail with "${why.slice(0, 200)}". Set models.unavailable = ["${provider}"] in project.toml (or add credit); the other provider is healthy and takes over once it is listed.`, mentions: [m.ownerId] });
    writeFileSync(path, JSON.stringify([...said, day]));
  } catch (e) { d.log(`could not tell the owner about the quota: ${e}`); }
}

async function noticeCeiling(d: SessionDeps, r: Refusal): Promise<void> {
  const project = r.scope === "project";
  let taken = false;
  try {
    if (!(project ? d.spend.firstProjectNotice() : d.spend.firstNotice())) return;
    taken = true;
    const m = d.getConfig().project.matrix;
    const spent = r.scope === "project" ? d.spend.projectCost : d.spend.cost;
    await d.matrix.send({ roomId: m.ownerRoom, body: `${r.message[0].toUpperCase()}${r.message.slice(1)} (spent ${spent.toFixed(2)}). This is a warning: the runs continue; nothing stops.`, mentions: [m.ownerId] });
  } catch (e) {
    d.log(`could not tell the owner about the cost ceiling: ${e}`);
    // Not told: give the notice back so a later refusal tries again.
    if (taken) { try { project ? d.spend.releaseProjectNotice() : d.spend.releaseNotice(); } catch (e2) { d.log(`could not release the cost notice: ${e2}`); } }
  }
}

/** Make the function the lanes call: one run, from context assembly to its log. */
export function makeRunFn(d: SessionDeps): (lane: string, first: InboundItem[], inbox: Inbox<InboundItem>) => Promise<void> {
  return async (lane, first, inbox) => {
    const cfg = d.getConfig();
    const { dailyCost, projectDailyCost } = cfg.project.budget;
    // The cost ceiling is a warning, not a stop: the owner hears once a day and the run continues (the per-message tool
    // budget and the turns per run still bound it).
    const costOver = d.spend.refusal(dailyCost, projectDailyCost);
    if (costOver) {
      d.log(`lane ${lane}: warning, ${costOver.message}`);
      await noticeCeiling(d, costOver);
    }
    const thread = lane.startsWith("thread:") ? lane.slice(7) : undefined;
    const id = `run-${stamp(d.clock()).replace(/[-:TZ]/g, "")}-${++counter}`;
    const scratchDir = join(d.stateDir, "scratch", id);
    ensureDir(scratchDir);
    let acked = false;
    let toolCalls = 0;
    let typingTimer: ReturnType<typeof setInterval> | undefined;
    let typingRoom: string | undefined;
    let ownerSends = 0;
    const tools = buildTools({
      cfg, memory: d.memory, ledger: d.ledger, gh: d.gh, packages: d.packages, matrix: d.matrix, threadLog: d.threadLog, subagents: d.subagents,
      workers: d.workers, requests: d.requests, wakeDispatch: d.wakeDispatch, dispatchState: d.dispatchState, clock: d.clock,
      // The promise guard: a message that only announces a check is refused while the run has called no tool (#2026-12-09).
      stateDir: d.stateDir, toolCalls: () => toolCalls, runId: id, thread, lane, scratchDir, replyRoom: first.find((i) => i.dm)?.roomId, dmRoom: first.find((i) => i.dm)?.roomId, colleagueThread: first.some((i) => i.kind === "other" || i.kind === "ask"), wokenRoom: first.find((i) => i.roomId)?.roomId, inThread: first.some((i) => i.thread !== undefined && i.thread !== i.eventId), schedules: d.schedules, guard: d.guard, onOwnerReply: () => { acked = true; ownerSends++; }, onOwnerAck: () => { acked = true; },
    });
    const started = d.clock();
    // #180: the dispatch-lane run must leave an answer for every request it leaves open. Remember what was open when it
    // began, and whether it had an answer then, to tell what this run itself did.
    const dispatchOpen = lane === DISPATCH_LANE && d.requests ? d.requests.pending().map((r) => ({ id: r.id, answeredAt: r.answeredAt, until: r.until })) : [];
    // Show the typing indicator in the room this run was woken in, before the first turn: an ephemeral EDU, so it costs
    // no message and no context, and it answers "is it alive?" without a post (2026-12-09).
    const typingIn = first.find((i) => i.roomId)?.roomId;
    if (typingIn) {
      typingRoom = typingIn;
      const keep = () => { void d.matrix.typing?.(typingIn, true, 40_000).catch(() => {}); };
      keep();
      typingTimer = setInterval(keep, 20_000);
    }
    const runModel = d.resolveModel(cfg.project.model);
    // #309: the superagent's continuing session (a switch per agent): continue from the stored history, send only what
    // changed (a line diff per context section), compact when the session is past the limit.
    const cont = continuingEnabled(cfg.project, "superagent");
    let prior = cont ? readStoredSession(d.stateDir) : undefined;
    let freshMemo = false; // #308: a compaction replaces the history, so the current MEMORY.md may take its place in the prefix
    if (prior) {
      const compacted = await compactIfNeeded({ messages: prior.messages, limits: compactionLimits(cfg.project, "superagent"), dir: d.stateDir, model: runModel, ...(d.streamFn ? { streamFn: d.streamFn } : {}), transcriptPath: d.memory.path(d.memory.transcriptPath(id)), now: () => d.clock().getTime(), onCost: (c) => d.spend.add(c), ...(costFnFor(cfg.project) ? { costOf: costFnFor(cfg.project) } : {}), writeHandoff: (t) => { void d.memory.rewrite("handoff.md", t); }, log: (m) => d.log(`superagent: ${m}`) });
      prior = { ...prior, messages: compacted.messages };
      freshMemo = compacted.compacted;
    }
    const fullContext = buildContext(d, thread, first, first.find((i) => i.roomId)?.roomId, d.clock(), cfg.project.timezone,
      [lane === DISPATCH_LANE && d.requests ? dispatchContext(cfg.machines, d.requests, cfg.project.timezone, cfg.dispatchKinds) : "", d.portfolio ? portfolioText(d.portfolio()) : ""].filter(Boolean).join("\n\n") || undefined, cfg.project.stall.instructionStaleHours);
    const delta = prior ? deltaContext(prior.snapshot, fullContext) : { text: fullContext, snapshot: snapshotOf(fullContext) };
    const memo = sessionMemo(prior?.memo, memoryText(d).memo, !prior || freshMemo);
    const outcome: RunOutcome = await executeRun({
      id, model: runModel, streamFn: d.streamFn, tools,
      systemPrompt: systemPrompt(cfg.project, cfg.rules, cfg.rulesHash, { memo: memo.memo.base }),
      context: [delta.text, memo.text].filter(Boolean).join("\n\n"), first, inbox, ...(prior ? { history: prior.messages } : {}), ...(cont ? { continueAfterLimit: 1 } : {}), ...(bodyCacheKeyEnabled(cfg.project, "superagent") ? { bodyCacheKey: true } : {}),
      idleMs: 0, // answer and end; with serial runs an idle conversation would hold the queue
      budget: { toolCalls: cfg.project.budget.toolCallsPerMessage, toolMs: cfg.project.budget.toolSecondsPerMessage * 1000 },
      requireAck: first.some((i) => i.kind === "owner"),
      acked: () => acked,
      handoverFraction: cfg.project.handoverFraction,
      // #260: the level follows the wake kinds of this run (routine `dispatch`/`stall` runs think off); an owner message that
      // joins the run raises the next request to its own level.
      ...(cfg.project.reasoningByWake || cfg.project.custom?.reasoningEffort
        ? { reasoningFor: (kinds: string[]) => levelForKinds(cfg.project, kinds) }
        : {}),
      // #300: the session key of this agent when **the model that answers** asks for one (Fireworks prompt-cache affinity, or
      // a provider's own session header); a provider with neither gets nothing.
      ...(() => {
        const s = sessionIdFor(runModel, agentSessionKey(cfg.project.name, "superagent"));
        return s ? { sessionId: s.sessionId, ...(s.sessionHeader ? { sessionHeader: s.sessionHeader } : {}) } : {};
      })(),
      maxTurns: cfg.project.budget.turnsPerRun,
      onCost: (c) => d.spend.add(c), costOf: costFnFor(cfg.project), cacheLog: cacheLogger(join(d.stateDir, "cache-calls.jsonl"), "superagent"),
      halt: () => undefined, // the cost ceiling does not halt a run
      transcriptPath: d.memory.path(d.memory.transcriptPath(id)),
      untasked: () => d.memory.instructions().filter((i) => i.status === "open" && (!thread || i.thread === thread)).map((i) => i.event_id),
      answers: {
        sends: () => ownerSends,
        fallback: async (item, text) => {
          const m = cfg.project.matrix;
          // The ledger may already say this event was answered (an earlier run answered it, or the same text was posted
          // twice): posting "I could not answer" then is worse than saying nothing, and it is what the owner saw on
          // 2026-12-04 11:05 for a question answered at 11:05:20.
          const known = item.eventId ? d.memory.instructions().find((i) => i.event_id === item.eventId) : undefined;
          if (known?.status === "answered") {
            d.log(`lane ${lane}: not posting "could not answer" for ${item.eventId}: the ledger says it was answered at ${known.time}`);
            return;
          }
          const { eventId } = await d.matrix.send({ roomId: item.dm && item.roomId ? item.roomId : m.ownerRoom, threadRoot: item.thread, body: text, mentions: [m.ownerId] });
          d.threadLog.add(item.thread ?? eventId, { eventId, senderId: m.accountId, timestampMs: d.clock().getTime(), body: text, from: "agent" });
        },
      },
      onHandled: d.onHandled, signal: d.signal,
      onTool: () => { toolCalls++; },
      // "Working..." without a message: the typing EDU is ephemeral, so the owner sees liveness and the room window keeps
      // the real content (2026-12-09). Refreshed every 20 s while the run lasts, cleared when it ends.
      onTypingRoom: (room) => {
        const keep = () => { void d.matrix.typing?.(room, true, 40_000).catch(() => {}); };
        keep();
        typingTimer = setInterval(keep, 20_000);
        typingRoom = room;
      },
      onOwnerArrived: () => { acked = false; },
    });
    if (typingTimer) clearInterval(typingTimer);
    if (typingRoom) void d.matrix.typing?.(typingRoom, false).catch(() => {});
    // #309: store the session after the run (thinking stripped); the next run continues from it.
    if (cont && outcome.messages) writeStoredSession(d.stateDir, { v: 1, updatedAt: d.clock().toISOString(), messages: stripThinking(outcome.messages), snapshot: delta.snapshot, memo: memo.memo });
    // #180: what the dispatch run left open and without a new answer. A normal end answers those itself (waiting, with a
    // time to look again, so the lead hears something and the stall check has a time to compare); a run that failed says
    // so in its record and leaves their waiting times as they were. Without this, 28 requests sat pending through four
    // runs that neither spawned nor answered, and nothing could tell "the lane decided to wait" from "the lane did nothing".
    let dispatchLeft = 0;
    if (lane === DISPATCH_LANE && d.requests && dispatchOpen.length) {
      const now = d.clock();
      const left = dispatchOpen.filter((prior) => { const r = d.requests!.get(prior.id); return !!r && !r.closed && r.answeredAt === prior.answeredAt && !(prior.until && Date.parse(prior.until) > now.getTime()); });
      dispatchLeft = left.length;
      if (left.length) {
        if (outcome.status === "error") {
          d.log(`dispatch run ${id} failed (${String(outcome.error ?? "error").slice(0, 160)}): ${left.length} request(s) left unanswered; their waiting times are unchanged`);
        } else {
          const until = new Date(now.getTime() + 10 * 60_000);
          for (const prior of left) {
            const r = d.requests.get(prior.id)!;
            const why = `the dispatch run (${id}) ended without answering this request${outcome.limit ? ` (it hit a cap: ${outcome.limit})` : ""}; no worker was started for it in that run`;
            d.requests.wait(r.id, until, now, why);
            const text = `Request ${r.id} (${r.kind} for ${r.repo}${r.step ? `, step ${r.step}` : ""}): ${why}. Looking again at ${until.toISOString()}.`;
            try {
              await d.matrix.send({ roomId: r.room ?? d.getConfig().project.matrix.ownerRoom, threadRoot: r.id, body: formatAnswer(r.id, "waiting", text), mentions: [r.sender] });
            } catch (e) { d.log(`dispatch run ${id}: the waiting answer for ${r.id} could not be sent (${(e as Error).message})`); }
            d.log(`dispatch run ${id}: request ${r.id} left unanswered: answered as waiting until ${until.toISOString()}`);
          }
        }
      }
    }
    const over = d.spend.refusal(dailyCost, projectDailyCost);
    // (toolCalls is declared beside the run deps; this line keeps the two close enough to read together.)
    if (outcome.status === "limit" && outcome.limit && over) await noticeCeiling(d, over);
    // A run cut by a cap ends mid-thought, and the next run starts from the ledger without the question it was about to
    // ask: write that down here, so the next run reads it instead of re-deriving it and asking again (issue #81).
    if (outcome.status === "limit") writeCutOffHandoff(d.memory, outcome.limit ?? "a cap", outcome.finalText ?? "", d.clock().toISOString(), (m) => d.log(m));
    if ((outcome.status === "error" || outcome.status === "limit") && outcome.unhandled.length) d.onFailed(outcome.unhandled, outcome.error ?? outcome.limit ?? "run failed");
    // A provider out of quota stops every run: say which one, once, and say what to change (#90 follow-up).
    if (isQuotaError(outcome.error)) await noticeQuota(d, outcome.error!);
    const counts = new Map<string, number>();
    for (const t of outcome.tools) counts.set(t.name, (counts.get(t.name) ?? 0) + 1);
    const logPath = d.memory.runLogPath(id);
    const body = [
      `# ${id}`, "",
      `lane: ${lane}`, `started: ${started.toISOString()}`, ...mentionToRun(first, started), `ended: ${d.clock().toISOString()}`,
      `model: ${cfg.project.model}`, `rules: ${cfg.rulesHash}`, `status: ${outcome.status}${outcome.error ?? outcome.limit ? ` (${outcome.error ?? outcome.limit})` : ""}`,
      ...(lane === DISPATCH_LANE ? [`dispatch: ${dispatchLeft} request(s) left unanswered when the run ended`] : []),
      `cost: ${outcome.cost.toFixed(4)}`,
      // The split a person asks about, per run and summed over its calls: fresh input, cached read, output (#125 follow-up).
      `tokens: ${outcome.usage.calls} call(s), input ${outcome.usage.input}, cached ${outcome.usage.cacheRead}, output ${outcome.usage.output}`, "",
      "## Woken by", ...first.map((i) => `- ${i.kind}${i.eventId ? ` ${i.eventId}` : ""}: ${i.text.slice(0, 300).replace(/\n/g, " ")}`), "",
      "## Tool calls", ...[...counts].map(([n, c]) => `- ${n} × ${c}`), "",
      "## Last words", outcome.finalText || "(none)", "",
    ].join("\n");
    try { d.memory.append(logPath, body); } catch (e) { d.log(`could not write the run log: ${e}`); }
    await d.memory.commit(`run ${id} (${lane})`);
  };
}

export function makeLanes(d: SessionDeps, serial = false): Lanes {
  return new Lanes(makeRunFn(d), d.log, serial);
}
