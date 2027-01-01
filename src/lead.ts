import { appendFileSync, existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { StreamFn } from "@mariozechner/pi-agent-core";
import { Model } from "@mariozechner/pi-ai";
import { LeadConfig, LoadedConfig, ProjectConfig, ScheduleJob, leadBudget, leadUserId, loadConfig, loadLead, scheduleProblems } from "./config.js";
import { ScheduleBook } from "./agent-schedules.js";
import { primeAppTokens } from "./gh-app-prime.js";
import { GateRunner, gateExitCode, makeGateRunner } from "./gates/run.js";
import { OwnRepoMerger } from "./merge.js";
import { GhCli, GithubApi, GithubMerger, GithubReader, GithubWriter, HttpRegistry, PackageRegistry, hasOwnerToken, openPrLinks, type PrMeta } from "./github.js";
import { Dispatch, Lanes } from "./lanes.js";
import { World, workerAliveFrom } from "./ledger/checks.js";
import { goneRequestWaits, StallDeduper, stallCheck } from "./ledger/stall.js";
import { benchIdleWaits, jobEndedWaits, publishedWaits, readBenchSnapshot, waitOverWaits } from "./ledger/waits.js";
import { readQueueSnapshot } from "./queue-snapshot.js";
import { stepsByIssue } from "./ledger/waiting.js";
import { compactIfNeeded, bodyCacheKeyEnabled, continuingEnabled, deltaContext, handoffAtStop, readStoredSession, sessionMemo, snapshotOf, stripThinking, writeStoredSession } from "./continuing.js";
import { compactionLimits } from "./session-limits.js";
import { Scheduler } from "./scheduler.js";
import { loadKinds } from "./ledger/kinds.js";
import { Ledger, ownerMessageAboutStep } from "./ledger/ledger.js";
import { parseUpstreamRequest } from "./ledger/request.js";
import { Step } from "./ledger/types.js";
import { waitsForCI } from "./ledger/derive.js";
import { FIRST_READ_FILE, firstReadAppliesTo, firstReadTask, modelIdFamily, onlySkippedPaths, readFirstReadState, writeFirstReadState } from "./first-read.js";
import { changedPaths } from "./owner-merge.js";
import { modelFamily } from "./worker-kinds.js";
import { MatrixPort, Mention } from "./matrix/types.js";
import { agentKind } from "./matrix/wake.js";
import { ThreadLog, type ThreadEntry } from "./matrix/threadlog.js";
import { readSharedOwnerEvents, type SharedOwnerEvent } from "./owner-events.js";
import { applySupersedingInstruction } from "./instruction-supersede.js";
import { Memory } from "./memory.js";
import { writeCutOffHandoff } from "./handoff.js";
import { defaultResolveModel } from "./daemon.js";
import { leadPrompt } from "./prompt.js";
import { agentSessionKey, providerLabel, resolveWithPlan, sessionIdFor } from "./model.js";
import { readHealth, usableAgainFor } from "./provider-health.js";
import { roomProblems } from "./room-check.js";
import { relayedFrom } from "./matrix/relay.js";
import { RunGate, mayWake, stage, trickleAllowed, type WakeKind } from "./run-gate.js";
import { levelForKinds } from "./reasoning-by-wake.js";
import { InboundItem, executeRun, liveItems, mentionToRun } from "./run.js";
import { costFnFor } from "./cost.js";
import { cacheLogger } from "./cache-log.js";
import { buildContext, memoryText } from "./session.js";
import { Spend } from "./spend.js";
import { cursorState, jobState, spendState } from "./state.js";
import { SubagentRunner } from "./subagents.js";
import { LeadContext, MergePort, leadGithub } from "./tools/context.js";
import { buildLeadTools } from "./tools/index.js";
import { SendGuard, isAcknowledgement } from "./chatter.js";
import { parseAnswer, withoutMentionPrefix } from "./worker-requests.js";
import { Clock, Inbox, dateOf, ensureDir, sleep, stamp, systemClock } from "./util.js";
import { trustedVerdictAuthors } from "./verdicts.js";
import { mergeAuditReader } from "./merge-audit.js";

export { leadMemoryDir } from "./ledger/peers.js";
import { leadLedgers } from "./ledger/peers.js";

/** Where its cursors and scratch live: never the superagent's state directory. */
export const leadStateDir = (home: string, project: string, id: string): string => join(home, ".local", "state", "agent-swarm", `${project}-lead-${id}`);

const real = (p: string): string => { try { return realpathSync(p); } catch { return resolve(p); } };

/** The file that says whose memory a directory is. The superagent's memory has none. */
const MARKER = ".lead";

/**
 * A lead must never be started on the superagent's memory, nor on another lead's. Refused when the directory is
 * one of `superagentDirs` (the convention `<project>-memory` next to the configuration, and whatever
 * `--superagent-memory` names); and, because a lead's memory holds a task ledger just as the superagent's does,
 * also when the directory has content but no marker naming this lead. A new or empty directory is fine and is
 * marked on first start. The second check does not depend on anyone naming the right path.
 */
export function assertOwnMemory(memoryDir: string, superagentDirs: string[], lead: string): void {
  const dir = real(memoryDir);
  for (const s of superagentDirs) {
    if (real(s) === dir) throw new Error(`refusing to start: the lead's memory ${memoryDir} is the superagent's memory (${s}). A lead has its own memory directory.`);
  }
  if (!existsSync(dir) || readdirSync(dir).filter((n) => n !== ".git").length === 0) return;
  const marked = existsSync(join(dir, MARKER)) ? readFileSync(join(dir, MARKER), "utf8").trim() : undefined;
  if (marked !== lead) {
    throw new Error(`refusing to start: ${memoryDir} is not the memory of lead ${lead} (${marked ? `it belongs to lead ${marked}` : "it has no lead marker, so it is the superagent's or someone else's"}). A lead has its own memory directory.`);
  }
}

/**
 * #321: the project with the lead's own overlay — its Matrix account, its work room, its budget — over the project's. The
 * constructor and the configuration reload use this one function, so a reload cannot drop the lead's work room (the lead
 * then went deaf in its own room while `identity()` reported a change at every reload).
 */
export function leadProject(base: LoadedConfig, lead: LeadConfig): LoadedConfig["project"] {
  const project = { ...base.project, budget: leadBudget(base.project, lead.id) };
  const acct = lead.accountId ?? leadUserId(base.project, lead);
  const matrix = { ...project.matrix, ...(acct ? { accountId: acct } : {}), ...(lead.workRoom ? { workRoom: lead.workRoom } : {}) };
  return { ...project, matrix };
}

/** Mark a (checked) directory as this lead's, creating it if it is new. */
export function claimMemory(memoryDir: string, lead: string): void {
  ensureDir(memoryDir);
  const marker = join(memoryDir, MARKER);
  if (!existsSync(marker)) writeFileSync(marker, `${lead}\n`);
}

export interface LeadOptions {
  configDir: string;
  /** The lead's id: the file name of `leads/<id>.toml`. */
  lead: string;
  memoryDir: string;
  stateDir: string;
  /** The project's state directory, shared with the superagent and the other leads: where each publishes its spend for `project_daily_cost`. Absent: the project ceiling counts this lead alone. */
  projectStateDir?: string;
  /** Directories known to be the superagent's memory; the lead refuses to start on any of them. */
  superagentMemory?: string[];
  matrix: MatrixPort;
  gh?: GithubApi & GithubReader & GithubWriter & GithubMerger;
  packages?: PackageRegistry;
  gateRunner?: GateRunner;
  /** Call `fn` every `ms`; returns the stop function. Tests inject one that fires by hand. */
  interval?: (fn: () => void, ms: number) => () => void;
  ghTimeoutMs?: number;
  resolveModel?: (spec: string) => Model<any>;
  streamFn?: StreamFn;
  clock?: Clock;
  /** Absent: `pr_merge` uses the lead's own-repository merger. */
  merges?: MergePort;
  /** Whether one of the lead's workers still runs. Absent (and no `workers`): the dead-worker rows of the ledger are not live for a lead. */
  workerAlive?: World["workerAlive"];
  /**
   * The workers that work for this lead: the table (`lead_workers`), and the last resort of looking at one (`tail`) or
   * stopping it (`kill`). A lead starts none of them — that is the superagent's job — but it owns their steps, so it must
   * be able to see a stuck one and end it instead of waiting for a round trip.
   */
  workers?: {
    leadWorkers(): Promise<string>;
    /** Free slots per kind and this lead's occupancy, when the port can say (#132). */
    capacity?(): Promise<{ capacity: Record<string, number>; occupancy: { running: number; target?: number } }>;
    leadWorkerRecords?(): Promise<Array<{ name: string; kind: string; state: string; machine: string; step?: string }>>;
    tail?(a: { name: string; lines?: number }): Promise<string>;
    kill?(a: { name: string }): Promise<string>;
  };
  log?: (m: string) => void;
}


/** An open issue as the queue sees it: the fields `gh issue list` gives, plus the repository it came from. */
export interface QueueIssue {
  repo?: string;
  number: number;
  title: string;
  labels?: string[];
  createdAt?: string;
  url?: string;
  assignee?: string;
}

/**
 * The standing queue (#119): the open `ai-ready` issues that no step names, at most `want - todo` of them, bug reports before
 * features and older first. Eligible are the unassigned and the ones assigned to the owner; another human's work is never
 * taken. A `dropped` step is the lead's recorded decision to skip, so it is not offered again.
 */
export function queueCandidatesFor(a: { issues: QueueIssue[]; prs?: PrMeta[]; planned: string[]; owner: string; want: number; todo: number }): string[] {
  const below = a.want - a.todo;
  if (below <= 0) return [];
  const planned = new Set(a.planned);
  const out: Array<{ key: string; title: string; age: string; n: number; bug: boolean; url: string }> = [];
  for (const i of a.issues) {
    const labels = (i.labels ?? []).map((l) => String(l).toLowerCase());
    if (!labels.includes("ai-ready")) continue;
    if (i.assignee && i.assignee !== a.owner) continue;
    const repo = i.repo ?? "";
    const key = `${repo}#${i.number}`;
    if (planned.has(key)) continue;
    out.push({ key, title: i.title, age: i.createdAt ?? "", n: i.number, bug: labels.some((l) => l.startsWith("bug")), url: i.url ?? "" });
  }
  out.sort((x, y) => (Number(y.bug) - Number(x.bug)) || (x.age < y.age ? -1 : x.age > y.age ? 1 : x.n - y.n));
  const links = openPrLinks(a.prs ?? []);
  return out.slice(0, below).map((x) => `- ${x.key} "${x.title}"${x.bug ? " [bug]" : ""} ${x.url}`.trim() + links(x.key));
}

/** A message may open with a line naming what it is: `lead-input: debrief`, `lead-input: patrol-diff <gate>` or `lead-input: worker-event <finished|died> <worker>`. */
const HEADER = /^\s*lead-input:\s*(debrief|patrol-diff|worker-event|upstream-request)\b[ \t]*([^\n]*)\n?/i;

/**
 * Two ways a lead learns arrive as ordinary messages on the same lane, with a kind, rather than as a separate
 * request: the superagent and the patrol already write to Matrix and Koushi wakes the lead for them, so there is
 * one intake, one wake filter, one cursor and one place to look when something goes wrong. The persona says how
 * to record each kind. Anything without the header is a question or a report.
 */
export function classify(body: string, fromOwner: boolean): { kind: InboundItem["kind"]; text: string } {
  const whole = body;
  body = withoutMentionPrefix(body);
  const m = HEADER.exec(body);
  if (!m) return { kind: fromOwner ? "owner" : "ask", text: whole };
  const k = m[1].toLowerCase();
  const kind = k === "debrief" ? "debrief" : k === "worker-event" ? "worker_event" : k === "upstream-request" ? "upstream_request" : "patrol_diff";
  return { kind, text: `${m[2] ? `(${m[2].trim()})\n` : ""}${body.slice(m[0].length)}` };
}

/** The own-work listing (open issues, red CI) runs at most this often, and an announced item repeats no sooner than the second. */
const OWN_WORK_SCAN_MS = 30 * 60_000;
const OWN_WORK_REANNOUNCE_MS = 24 * 3_600_000;
/** #272: `owner/repo#N` or a bare `repo#N` in a step's text (the owner prefix is optional in titles). */
export function namesIssue(text: string, repo: string, n: number): boolean {
  const name = repo.split("/")[1] ?? repo;
  const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const full = new RegExp(`${esc(repo)}#${n}(?!\\d)`).test(text);
  const bare = new RegExp(`(^|[^\\w/.@-])${esc(name)}#${n}(?!\\d)`).test(text);
  return full || bare;
}

interface OwnWork { key: string; text: string }

const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 300_000;

type Entry = { cursor: string; eventId: string | null; done: boolean };

/**
 * Why the program wakes a lead for one step. `ready` and `stalled` come from the lead's ten-minute check of its own
 * ledger and are live. The others are the events of ledger v2 (item 4) and of the worker and GitHub plumbing
 * (items 2 and 3): `wakeForStep` accepts them, and nothing calls it with them yet.
 */
export type StepWakeReason = "ready" | "ball_returned" | "request_answered" | "github_event";

/**
 * What a lead reads when several wakes were held (#149): every message **whole**. A relay of an owner instruction is the shape
 * that grows past any per-item cap, and cutting it here lost the last items of a 1,500-character relay before the lead could
 * plan them; the 800-character cut this replaces was mine, and the report caught it.
 */
export function batchText(batch: Array<{ lane: string; item: unknown }>): string {
  return [
    "Several things arrived while the run interval was in effect; read them together, and answer each in its own thread (matrix_send thread=…).",
    ...batch.map((h) => {
      const i = h.item as { senderId?: string; text?: string };
      return `- ${h.lane}${i.senderId ? ` from ${i.senderId}` : ""}:\n${String(i.text ?? "")}`;
    }),
  ].join("\n");
}

/** How often a lead is told that a slot stands idle (#132). */
const FILL_WAKE_MS = 15 * 60_000;

const STEP_WAKE_TEXT: Record<StepWakeReason, string> = {
  ready: "A step became ready: take it, in priority order, and ask for a worker or do what it needs.",
  ball_returned: "The ball came back to you on this step: decide the next move.",
  request_answered: "Your worker request for this step was answered: brief the worker and follow it.",
  github_event: "A GitHub event (review, CI, merge) arrived on this step: read it and move the step.",
};

/**
 * The lead's program: the superagent's harness in another role, with its own memory and its own task ledger. It
 * wakes when mentioned in `#sir`, and the program wakes it when its work can move (`wakeForStep`, `wakeForWorker`,
 * `wakeForPatrol`; ready work in one lane, one scheduler, the same as the superagent's). It has no worker port: it
 * cannot start an agent, and nothing here starts a superagent run.
 */
export class LeadDaemon {
  readonly cfg: LoadedConfig;
  readonly lead: LeadConfig;
  readonly memory: Memory;
  readonly ledger: Ledger;
  readonly subagents: SubagentRunner;
  readonly lanes: Lanes;
  readonly clock: Clock;
  readonly spend: Spend;
  private cursors;
  private threadLog: ThreadLog;
  private guard: SendGuard;
  private gh: GithubApi & GithubReader & GithubWriter & GithubMerger;
  private world: World;
  readonly scheduler: Scheduler;
  /** The schedules this lead made itself (`schedules/events.jsonl` of its memory). */
  readonly book: ScheduleBook;
  private fingerprint: string;
  private stopTicks?: () => void;
  private stopAppTokens?: () => void;
  private ticking = false;
  /** #308: findings already sent in the same state; one is not sent again before its recheck time. */
  private stallDeduper = new StallDeduper();
  /** #323: first reads in flight, by `repo#pr`, so a tick does not start a second one. */
  private firstReadRunning = new Set<string>();
  private lastOwnScan = -Infinity;
  private announced = new Map<string, number>();
  private pending: Entry[] = [];
  private dispatched = new Set<string>();
  private retries = new Map<string, { m: Mention; entry: Entry; attempts: number; due: number }>();
  private polled: string | undefined;
  private epoch = 0;
  private abort = new AbortController();
  private log: (m: string) => void;
  private resolve: (spec: string) => Model<any>;
  private counter = 0;
  private ownerEventIds = new Set<string>();
  /** Owner decisions the superagent relayed into this room: the owner's event id, and the relay message that carried it. */
  private relayedOwner = new Map<string, { relay: string; at: string }>();
  /** #163: the superagent's relay event id → the owner's event id it carries. */
  private relayToOwner = new Map<string, string>();
  /** #207 E: owner messages the superagent published to the project state (the owner may write in #sir, not this lead's room). */
  private sharedOwner = new Map<string, SharedOwnerEvent>();
  private sharedOwnerUnseen = new Set<string>();
  /** The time up to which shared owner messages have been seen: a message arrives while the lead is down too. */
  private sharedOwnerCursor: number | undefined;
  /** The minimum interval between this lead's runs (#126): a lead that runs every two minutes pays for its whole context twice. */
  private readonly gate: RunGate;
  /** When this lead was last told that a slot stands idle (#132): at most one of those every fifteen minutes. */
  private lastFillWake = 0;
  /** The superagent's Matrix id (the project's account), before this lead's own account replaces it in `cfg`. */
  private superagentId: string;

  constructor(private o: LeadOptions) {
    this.clock = o.clock ?? systemClock;
    this.log = o.log ?? ((m) => console.error(`[lead ${o.lead}] ${m}`));
    const base = loadConfig(o.configDir);
    this.superagentId = base.project.matrix.accountId;
    this.lead = loadLead(o.configDir, o.lead, base.project);
    // A lead may run as its own Matrix account; everything that signs its messages reads it from the project's block.
    // Its budget is its own: the global values with `[budget.lead.<id>]` on top.
    // #321: its budget, its Matrix account and its own work room (`work_room` of its file) — one overlay, also used on reload.
    this.cfg = { ...base, project: leadProject(base, this.lead) };
    // Before anything is created or opened: a refused start leaves the superagent's memory untouched.
    assertOwnMemory(o.memoryDir, [...(o.superagentMemory ?? []), join(dirname(resolve(o.configDir)), `${this.cfg.project.name}-memory`)], o.lead);
    claimMemory(o.memoryDir, o.lead);
    this.memory = new Memory(o.memoryDir, this.clock, `lead-${o.lead}`);
    this.memory.init();
    // A git failure goes to the log and to the lead's own record (a file in its memory; appending does not commit).
    this.memory.onGitError = (m) => {
      this.log(m);
      try { this.memory.append(`log/${dateOf(this.clock())}/memory-git-errors.md`, `- ${this.clock().toISOString()} ${m.replace(/\n/g, " ")}\n`); } catch { /* the log line above stands */ }
    };
    // #264: a lead reads the other leads' ledgers (read-only), so a wait can name another lead's step from a lead's own run
    // — `on_step=lead-tensor4all-core/p846.7` was refused with "its ledger is not loaded here".
    // The peers are resolved from the leads' own memory directories next to this ledger's (`~/swarm/state/lead-<id>` in this
    // deployment, `~/swarm/memory/lead-<id>` in others), which the loader tries in order.
    this.ledger = new Ledger(o.memoryDir, this.clock, {
      scope: `lead:${o.lead}`, kinds: loadKinds(o.configDir),
      // #286: the anchor is this lead's own memory directory: the other leads live next to it (`~/swarm/memory/lead-<id>`).
      // `superagentMemory` is empty for a lead (it is the daemon's guard list), so passing it left every peer unreadable.
      peers: leadLedgers(o.configDir, this.cfg.project.name, {}, o.memoryDir, `lead:${o.lead}`),
    });
    for (const i of this.memory.instructions()) this.ownerEventIds.add(i.event_id);
    // The relays this lead has been told about, across restarts: the room's history is not in its memory, so the record of
    // "the superagent carried this owner line" is written when it arrives and read back here (#118).
    try {
      for (const line of readFileSync(join(this.memory.root, "owner-relays.jsonl"), "utf8").split("\n")) {
        if (!line.trim()) continue;
        const r = JSON.parse(line) as { id: string; relay: string; at: string };
        if (!r.id) continue;
        this.relayedOwner.set(r.id, { relay: r.relay, at: r.at ?? "" });
        this.relayToOwner.set(r.relay, r.id);
        this.ownerEventIds.add(r.id);
      }
    } catch { /* none yet */ }
    this.ledger.ownerEvents = (id) => this.ownerEventIds.has(id);
    this.ledger.relayOf = (id) => this.relayedOwner.get(id)?.relay;
    // #163: a lead may pass the superagent's relay event id to owner_confirm; the ledger resolves it to the owner's event.
    this.ledger.resolveOwnerEvent = (id) => this.relayToOwner.get(id);
    // A relayed event has no instruction of its own in this memory: its record is the superagent's message that carried it.
    this.ledger.ownerEventLookup = (id) => {
      const i = this.memory.instructions().find((x) => x.event_id === id);
      if (i) return { thread: i.thread, time: i.time, body: i.body };
      // #207 E: an owner message in #sir (published by the superagent) is usable directly, with its own event id. Its own
      // text is preferred over the superagent's relay paraphrase (#211: the paraphrase was checked as the approval).
      const e = this.sharedOwner.get(id);
      if (e) return { thread: e.thread, time: e.time, body: e.body };
      const r = this.relayedOwner.get(id);
      if (r) return { time: this.clock().toISOString(), body: r.at };
      return undefined;
    };
    this.cursors = cursorState(o.stateDir);
    this.gate = new RunGate({
      intervalMs: () => ((leadBudget(this.cfg.project, this.lead.id) as { intervalSeconds?: number }).intervalSeconds ?? this.cfg.project.budget.minIntervalSeconds) * 1000,
      now: () => this.clock().getTime(), log: (m) => this.log(m),
    });
    this.spend = new Spend(spendState(o.stateDir), this.clock, o.projectStateDir ? { dir: o.projectStateDir, agent: `lead-${o.lead}` } : undefined, (m) => this.log(m), `lead-${o.lead}`);
    this.threadLog = new ThreadLog(o.stateDir);
    try {
      const at = JSON.parse(readFileSync(join(o.stateDir, "owner-events-seen.json"), "utf8")).at;
      if (typeof at === "string" && !Number.isNaN(Date.parse(at))) this.sharedOwnerCursor = Date.parse(at);
    } catch { /* none yet: the first look treats what is already there as history */ }
    this.refreshOwnerEvents(true);
    this.guard = new SendGuard({ clock: this.clock });
    // The call log of #130: one line per GitHub call, under the project's state dir, named after this lead.
    this.gh = o.gh ?? new GhCli(o.ghTimeoutMs, undefined, { logPath: join(o.projectStateDir ?? o.stateDir, "gh-calls.jsonl"), agent: `lead-${o.lead}`, now: () => this.clock(), github: this.cfg.project.github });
    // The same per-run provider choice as the superagent's: a provider whose quota is gone must be skipped here too, or
    // every lead run stops on a 429 and records nothing but the prompt (measured 2026-12-11: the superagent was healthy and
    // the leads produced empty runs for hours because only the superagent's resolver had learned `unavailable`).
    // #304: the leads read the same provider-health file as the superagent, so a recovered (or retired) provider is seen
    // identically by both: one file, one choice.
    this.resolve = o.resolveModel ?? ((spec) => resolveWithPlan(spec, this.planConfig(), this.clock()));
    this.fingerprint = base.fingerprint;
    this.book = new ScheduleBook({ memory: this.memory, clock: this.clock, agent: `lead:${o.lead}`, cfg: () => this.cfg, repos: () => this.lead.repos, onChange: () => this.applyJobs(), log: this.log });
    const gateRunner = o.gateRunner ?? makeGateRunner(o.configDir, this.gh, {
      members: this.cfg.project.github.members, verdictAuthors: (repo: string) => trustedVerdictAuthors(this.cfg.project.github, hasOwnerToken(repo.split("/")[0])), mergeAudit: mergeAuditReader(join(o.projectStateDir ?? o.stateDir, "merge-audit.jsonl")), memory: this.memory, clock: this.clock, scratchRoot: join(o.stateDir, "gate-scratch"),
      // #320: the stall patrol reads this ledger (and its peers): an issue held by a waiting / needs_owner / parked step
      // is not "untouched", and the report names the step's current state and notes.
      issueSteps: () => stepsByIssue([this.ledger as any, ...this.ledger.peers()] as any, this.clock()),
      heldPrs: () => new Map(this.ledger.steps().filter((x) => x.hold).map((x) => {
        const key = x.handle?.repo && typeof x.handle.pr === "number" ? `${x.handle.repo}#${x.handle.pr}` : x.done_when.type === "pr_merged" ? `${x.done_when.repo}#${x.done_when.pr}` : "";
        return [key, x.hold!.text] as [string, string];
      }).filter(([k]) => !!k)),
      limits: () => ({ timeoutMs: this.cfg.project.schedules.scriptTimeoutSeconds * 1000, maxBytes: this.cfg.project.schedules.scriptOutputBytes }),
      log: (line) => this.memory.append(`log/${dateOf(this.clock())}/scripts.md`, line + "\n"),
    });
    this.world = { gh: this.gh, packages: o.packages ?? new HttpRegistry(), gate: gateExitCode(gateRunner), ...(o.workerAlive ? { workerAlive: o.workerAlive } : o.workers ? { workerAlive: workerAliveFrom({ list: () => o.workers!.leadWorkers() }, this.clock) } : {}) };
    // The same Scheduler class as the superagent's, with the one internal job a lead needs: the check of its own ledger.
    this.scheduler = new Scheduler({
      memory: this.memory, state: jobState(o.stateDir), clock: this.clock, runGate: gateRunner, log: this.log,
      busy: (id) => this.lanes.isBusy(`job:${id}`) || this.subagents.runningFor(`job:${id}`),
      // A job's result wakes the lead in the job's own lane.
      start: ({ job, text }) => { this.wakeForPatrol(job.id, text); },
      // Its subagent only reads (this lead's repositories and its upstream); its result comes back to the job's lane.
      startSubagent: ({ job, text }) => this.subagents.start({ role: job.subagent!, task: text, parentRun: `job:${job.id}`, lane: `job:${job.id}`, repos: [...this.lead.repos, ...this.lead.upstream] }),
    });
    // One run per lead at a time (#184): a message from another thread waits for the next run instead of running beside
    // this one. Two runs of one lead made two plans and two sets of workers for the same issue on 2026-12-17. The lane is
    // still the thread, so a reply goes to the thread its message came from.
    this.lanes = new Lanes((lane, first, inbox) => this.run(lane, first, inbox), this.log, true);
    this.subagents = new SubagentRunner({
      cfg: this.cfg, memory: this.memory, ledger: this.ledger, gh: this.gh, reader: this.gh, clock: this.clock, spend: this.spend,
      agent: `lead:${this.lead.id}`, cacheLog: cacheLogger(join(this.o.stateDir, "cache-calls.jsonl"), `lead:${this.lead.id}`),
      resolveModel: this.resolve, streamFn: o.streamFn, log: this.log,
      deliver: (thread, item, lane) => this.lanes.dispatch(lane ?? (thread ? `thread:${thread}` : "job:system"), item),
    });
    for (const p of scheduleProblems(this.cfg)) this.log(`ERROR ${p}`);
    this.applyJobs();
  }

  /**
   * Who may wake it: the owner, the superagent, other leads and its own workers (`askers` of the lead's file lists
   * everyone but the owner). This is the soft boundary. The hard one is Koushi's wake filter, which decides who can
   * wake this lead at all; this check only keeps a message that got through from being answered when it is from
   * nobody on the list. A message from anyone else is not answered, not recorded and not remembered.
   */
  private mayWake(senderId: string, roomId: string): boolean {
    const m = this.cfg.project.matrix;
    // A worker of the slot pool is heard in the work room only (the wake filter checks the same on the push).
    return senderId === m.ownerId || this.lead.askers.includes(senderId) || (agentKind(senderId) === "worker" && !!m.workRoom && roomId === m.workRoom);
  }

  // ---- the program wakes the lead ------------------------------------------------

  /**
   * The entry point for one step that can move (the events of ledger v2 call it). All ready work shares ONE lane,
   * `job:work`, so a woken lead is one run that decides what to do; a lane per step would start N unordered runs,
   * each able to ask for a worker. A step that does not exist or is finished is not woken for.
   */
  /**
   * Every wake that is not the owner's goes through here (issue #126): the day's spend against this lead's budget decides
   * which kinds may wake it, and the minimum interval holds the rest until a run is allowed. The owner's own messages and a
   * direct reply do not come through here at all — they are the ones the budget must never silence.
   */
  private gated(kind: WakeKind, run: () => Dispatch | "ignored"): Dispatch | "ignored" | "held" {
    const own = leadBudget(this.cfg.project, this.lead.id);
    const budget = own.dailyCost;
    const s = stage(this.spend.cost, budget ?? 0);
    const trickle = (this.cfg.project.budget.trickleSeconds ?? 3600) * 1000;
    if (!trickleAllowed(kind, s, this.gate.sinceProgram(), trickle)) {
      this.log(`wake ${kind}: suppressed at stage ${s} ($${this.spend.cost.toFixed(2)} of $${(budget ?? 0).toFixed(2)} today)`);
      return "ignored";
    }
    if (s >= 100) this.log(`wake ${kind}: the day's budget is spent; the hourly trickle lets this one through`);
    const wait = this.gate.delay(false);
    const fire = () => {
      const result = run();
      if (result === "started" || result === "queued") {
        this.gate.noteStart();
        this.gate.noteProgram();
      }
      return result;
    };
    if (wait > 0) { this.gate.holdWake(kind, fire); return "held"; }
    return fire();
  }

  wakeForStep(stepId: string, reason: StepWakeReason | "stalled", detail?: string): Dispatch | "ignored" | "held" {
    return this.gated("step", () => this.wakeForStepNow(stepId, reason, detail)) as Dispatch | "ignored" | "held";
  }

  private wakeForStepNow(stepId: string, reason: StepWakeReason | "stalled", detail?: string): Dispatch | "ignored" {
    const s = this.ledger.step(stepId);
    if (!s || s.state === "done" || s.state === "dropped") return "ignored";
    const why = reason === "stalled" ? "" : STEP_WAKE_TEXT[reason];
    return this.lanes.dispatch("job:work", { kind: reason === "stalled" ? "stall" : "step_ready", text: `Step ${s.id} "${s.title}" [${s.state}] (plan ${s.plan}): ${why}${detail ? `\n${detail}` : ""}` });
  }

  /**
   * One item for everything that can move after a check: the steps the program just settled, the steps newly
   * ready, and the own work nobody has planned. Ready steps are listed oldest first. Where priority goes: when the
   * ledger v2 gives a step a priority, sort by (priority, updated) here and nowhere else.
   */
  /**
   * The standing queue (#119): the open `ai-ready` issues of this lead's repositories that no step names, when the lead holds
   * fewer `todo` steps than its queue. The list is computed, not remembered — an `ai-ready` issue that was already open and
   * untouched when the patrol started never appeared in a diff, which is why 22 of 59 never reached a ledger at all.
   * Bug reports come before features, then oldest first.
   */
  private async queueCandidates(todo: number): Promise<string[]> {
    const want = this.lead.queue ?? 4;
    const below = want - todo;
    if (below <= 0) return [];
    const planned = new Set<string>();
    for (const s of this.ledger.steps()) {
      if (s.state === "dropped") continue; // a step the lead dropped with a reason is its recorded decision to skip
      if (s.handle?.repo && typeof s.handle.issue === "number") planned.add(`${s.handle.repo}#${s.handle.issue}`);
      if (s.done_when.type === "issue_closed") planned.add(`${s.done_when.repo}#${s.done_when.issue}`);
    }
    const issues: QueueIssue[] = [];
    const prs: PrMeta[] = [];
    for (const repo of this.lead.repos) {
      try {
        const r = await this.gh.listOpen(repo);
        prs.push(...r.prs);
        for (const i of r.issues as unknown as QueueIssue[]) issues.push({ ...i, repo });
      } catch (e) { this.log(`queue: issues of ${repo}: ${(e as Error).message}`); }
    }
    return queueCandidatesFor({ issues, prs, planned: [...planned], owner: this.cfg.project.github.owner ?? "", want, todo });
  }

  private wakeForWork(w: { finished: Step[]; ready: Step[]; own: OwnWork[]; queue?: string[] }): Dispatch | "ignored" | "held" {
    if (!w.finished.length && !w.ready.length && !w.own.length && !w.queue?.length) return "ignored";
    const kind: WakeKind = w.finished.length ? "worker" : w.ready.length ? "step" : "stall";
    return this.gated(kind, () => this.wakeForWorkNow(w)) as Dispatch | "ignored" | "held";
  }

  private wakeForWorkNow(w: { finished: Step[]; ready: Step[]; own: OwnWork[]; queue?: string[] }): Dispatch | "ignored" {
    const ready = w.ready.map((s, i) => ({ s, i })).sort((x, y) => Date.parse(x.s.updated) - Date.parse(y.s.updated) || x.i - y.i).map((x) => x.s);
    const parts: string[] = [];
    if (w.finished.length) parts.push(`The program settled these steps as done (the world met their condition): report what matters in #sir.\n${w.finished.map((s) => `- ${s.id} "${s.title}" (plan ${s.plan})`).join("\n")}`);
    if (ready.length) parts.push(`${STEP_WAKE_TEXT.ready} Oldest first:\n${ready.map((s) => `- ${s.id} "${s.title}" [${s.state}] (plan ${s.plan})${s.notes ? `: ${s.notes}` : ""}`).join("\n")}`);
    if (w.own.length) parts.push(`Your own work with no step yet (no ledger step names it): plan each or close it with a reason.\n${w.own.map((o) => `- ${o.text}`).join("\n")}`);
    if (w.queue?.length) parts.push(`A standing queue of dispatch-ready work: these open issues carry \`ai-ready\` and no step names them. Plan each as a \`todo\` step (bug reports before features, oldest first) and request a worker as capacity allows. An issue you decide not to take is a \`dropped\` step with a one-line reason: a skip is never silent.\n${w.queue.join("\n")}`);
    if (!parts.length) return "ignored";
    return this.lanes.dispatch("job:work", { kind: "step_ready", text: parts.join("\n\n") });
  }

  /**
   * Open issues and red default-branch CI of its repositories that no ledger step has. Cost: two `gh` calls per
   * repository, so the listing runs at most every OWN_WORK_SCAN_MS (not every ten-minute tick), and an item already
   * announced is not announced again for OWN_WORK_REANNOUNCE_MS, even if the lead declined to plan it.
   */
  /** #272: does this text name `owner/repo#N` or the bare `repo#N` (and not a longer repository name)? */
  private namesIssueOf(s: Step, repo: string, n: number): boolean {
    const text = `${s.title}\n${s.notes}\n${s.links.join("\n")}\n${JSON.stringify(s.extra ?? {})}`;
    return namesIssue(text, repo, n);
  }

  private async ownWork(): Promise<OwnWork[]> {
    const now = this.clock().getTime();
    if (now - this.lastOwnScan < OWN_WORK_SCAN_MS) return [];
    this.lastOwnScan = now;
    const steps = this.ledger.steps();
    const text = (s: Step) => `${s.title}\n${s.notes}\n${s.links.join("\n")}`;
    const found: OwnWork[] = [];
    for (const repo of this.lead.repos) {
      try {
        const { issues, prs } = await this.gh.listOpen(repo);
        const links = openPrLinks(prs);
        for (const i of issues) {
          // #272: the title may carry `#2710` with the bare repository name (no owner), and the step may record the issue in
          // `extra`. Matching only `owner/repo#N` reported an issue as untracked while a step for it was open and queued.
          const mention = { test: (t: string) => namesIssue(t, repo, i.number) };
          // #174: a decision step (owner_confirms) tracks its issue by `handle {repo, issue}`, whichever kind it is;
          // looking only at `issue_closed` done_when left such issues "untracked" and repeated them every scan.
          // #272: any open step that names the issue — by handle, by condition, or anywhere in its text/extra — is enough.
          const has = steps.some((s) => (s.handle?.repo === repo && s.handle?.issue === i.number)
            || (s.done_when.type === "issue_closed" && s.done_when.repo === repo && s.done_when.issue === i.number)
            || (s.state !== "done" && s.state !== "dropped" && this.namesIssueOf(s, repo, i.number))
            || mention.test(text(s)));
          const ref = `${repo}#${i.number}`;
          if (!has) found.push({ key: `issue:${ref}`, text: `issue ${ref} "${i.title}" ${i.url}${links(ref)}` });
        }
      } catch (e) { this.log(`own work: issues of ${repo}: ${(e as Error).message}`); }
      try {
        for (const r of await this.gh.redDefaultBranch(repo)) {
          // Only an active step counts for CI: a finished one met an earlier red.
          const has = steps.some((s) => s.state !== "done" && s.state !== "dropped" && s.done_when.type === "ci_green" && s.done_when.repo === repo && (!s.done_when.workflow || s.done_when.workflow === r.workflow));
          if (!has) found.push({ key: `ci:${repo}:${r.workflow}`, text: `red CI on the default branch of ${repo}: workflow "${r.workflow}" ${r.url}` });
        }
      } catch (e) { this.log(`own work: CI of ${repo}: ${(e as Error).message}`); }
    }
    const fresh = found.filter((f) => now - (this.announced.get(f.key) ?? -Infinity) >= OWN_WORK_REANNOUNCE_MS);
    for (const f of fresh) this.announced.set(f.key, now);
    return fresh;
  }

  /** One of its workers finished or died. The program knows it; the lead decides what follows. */
  wakeForWorker(worker: string, event: "finished" | "died", detail = ""): Dispatch | "held" {
    return this.gated("worker", () => this.lanes.dispatch("job:worker-events", { kind: "worker_event", text: `Worker ${worker} ${event}.${detail ? `\n${detail}` : ""}`, senderId: "program" })) as Dispatch | "held";
  }

  private wakeForWorkerUngated(worker: string, event: "finished" | "died", detail = ""): Dispatch {
    return this.lanes.dispatch("job:worker-events", { kind: "worker_event", text: `Worker ${worker} ${event}.${detail ? `\n${detail}` : ""}`, senderId: "program" });
  }

  /** A job of this lead has something to say: the job's id and the text (the prompt and the difference, or a subagent's result). It wakes the lead in the job's own lane. */
  wakeForPatrol(gate: string, diff: string): Dispatch | "held" {
    return this.gated("patrol", () => this.lanes.dispatch(`job:${gate}`, { kind: "patrol_diff", text: `(${gate})\n${diff}`, senderId: "program" })) as Dispatch | "held";
  }

  /**
   * Idle capacity is a reason to run (#132): while a kind has a free slot and this lead has fewer workers than its target, it is
   * told so — at most once every fifteen minutes, through the gate, and never over the owner. Without this a slot that emptied
   * for any reason (a provider 429, a worker that died before it started) is simply never refilled.
   */
  /** The steps a worker could serve right now: open (todo/active) with every dependency done (#174). */
  private takeableSteps(): Step[] {
    return this.ledger.steps().filter((s) => (s.state === "todo" || s.state === "active") && this.ledger.isStartable(s) && !waitsForCI(s, this.ledger.observed.get(s.id)));
  }

  private async wakeForFill(): Promise<void> {
    const target = this.lead.targetWorkers ?? 0;
    if (!target || !this.o.workers?.capacity) return;
    const { capacity, occupancy } = await this.o.workers.capacity();
    const free = Object.entries(capacity).filter(([, n]) => (n as number) > 0);
    const running = occupancy.running ?? 0;
    if (!free.length || running >= target) return;
    // #174: idle capacity alone is not a reason to wake — with nothing a worker could take the lead can only repeat that it
    // has nothing to do (tensor4all-rs woke with "0 of target 2" while every open step waited on the owner or a date).
    const takeable = this.takeableSteps();
    if (!takeable.length) return;
    const now = this.clock().getTime();
    if (now - this.lastFillWake < FILL_WAKE_MS) return;
    this.lastFillWake = now;
    // #332: one wake offers as many steps as there are free places (a target of 8 with 2 running offers up to 6), and asks
    // for a worker for each in the same run, instead of one step at a time (at most one new worker per fifteen minutes).
    const freePlaces = free.reduce((a, [, n]) => a + (n as number), 0);
    const places = Math.max(1, Math.min(target - running, freePlaces));
    const offered = new Set(takeable.slice(0, places).map(s => s.id));
    const refresh = () => {
      const live = this.takeableSteps().filter(s => offered.has(s.id));
      if (!live.length) return;
      const names = live.map((s) => `${s.id} "${s.title}"`).join(", ");
      return `Idle capacity: ${free.map(([k, n]) => `${k} ${n as number} free`).join(", ")}; you run ${running} of a target ${target} worker(s); ${places} free place(s). Takeable step(s) (${live.length}): ${names}. Request a worker for each of them in this run (one worker_request per step), or as many as the free places allow.`;
    };
    this.gated("step", () => {
      const text = refresh();
      if (!text) return "ignored";
      this.log(`fill: ${text}`);
      return this.lanes.dispatch("job:fill", { kind: "step_ready", text, refresh }, { skipIfBusy: true });
    });
  }

  /** The ten-minute check of its own ledger: settles what the world settled, wakes for what is ready or stalled. */
  async stallTick(): Promise<void> {
    this.refreshOwnerEvents();
    this.wakeForOwnerEvents();
    const rep = await stallCheck(this.ledger, this.world, this.memory, this.cfg.project.stall, this.clock());
    // #309 (part 4): a waiting step whose worker request is no longer in the queue is reported here, not waited on.
    const queue = readQueueSnapshot(this.o.projectStateDir);
    if (queue) rep.stalled.push(...goneRequestWaits(this.ledger, queue.pending));
    // #279: the three waits the program checks itself (a measurement job ended, a version published, an idle bench with a
    // waiting step) — the same deduper, one wake per change; an unreadable reading is unknown and wakes nobody.
    const bench = readBenchSnapshot(this.o.projectStateDir);
    rep.stalled.push(...jobEndedWaits(this.ledger, bench, this.clock()));
    const pub = await publishedWaits(this.ledger, this.world.packages, this.clock());
    rep.stalled.push(...pub.findings);
    rep.finished.push(...pub.settled);
    rep.stalled.push(...benchIdleWaits(`lead:${this.lead.id}`, [this.ledger, ...this.ledger.peers()], bench, this.cfg.project.bench, this.clock()));
    // #332: a wait that is over although its date has not come (every step in after done, or every PR/issue it names
    // merged or closed after the wait began). It does not change the state: the lead decides.
    rep.stalled.push(...(await waitOverWaits(this.ledger, this.world.gh as any, [...new Set([...this.lead.repos, ...this.lead.upstream, ...((this.cfg.project.repositories as string[] | undefined) ?? [])])], this.clock())));
    // #308: the same finding in the same state (the same key) is not sent again before it is rechecked; the elapsed
    // hours in its detail are not a new state.
    const fresh = this.stallDeduper.fresh(rep.stalled, this.clock().getTime());
    const current = this.stallDeduper.current(this.ledger, fresh);
    // One item, one lane: what was settled (a merged PR is reported in #sir), what is ready, and own work with no step.
    const todo = this.ledger.steps().filter((x) => x.state === "todo").length;
    this.wakeForWork({ finished: rep.finished, ready: rep.ready, own: await this.ownWork(), queue: await this.queueCandidates(todo) });
    await this.wakeForFill().catch((e) => this.log(`fill check: ${(e as Error).message}`));
    await this.firstReadTick().catch((e) => this.log(`first read: ${(e as Error).message}`));
    if (!fresh.length) return;
    const refresh = () => {
      const lines = current().map(s => `STALLED: ${s.detail}`);
      if (!lines.length) return;
      return `The stall check reports. For each stalled step: act, set waiting with a reason and until, or move it to needs_owner with one question. For an instruction without a task, plan it or decline it.\n${lines.join("\n")}`;
    };
    this.gated("stall", () => {
      const text = refresh();
      return text ? this.lanes.dispatch("job:stall", { kind: "stall", text, refresh }) : "ignored";
    });
  }

  /**
   * #207 E: read the owner messages the superagent published to the shared project state. A message that arrived while this
   * lead was down is news too; on the very first look the existing ones are history (the cursor starts at the newest).
   */
  private refreshOwnerEvents(initial = false): void {
    const events = readSharedOwnerEvents(this.o.projectStateDir);
    if (!events.length) return;
    let changed = false;
    if (initial && this.sharedOwnerCursor === undefined) {
      this.sharedOwnerCursor = events.reduce((max, e) => Math.max(max, Date.parse(e.time) || 0), 0);
      changed = true;
    }
    for (const e of events) {
      if (this.sharedOwner.has(e.event_id)) continue;
      this.sharedOwner.set(e.event_id, e);
      this.ownerEventIds.add(e.event_id);
      changed = true;
      const t = Date.parse(e.time) || this.clock().getTime();
      if (this.sharedOwnerCursor === undefined || t > this.sharedOwnerCursor) this.sharedOwnerUnseen.add(e.event_id);
      // The lead can read it with matrix_read (event=<id> or room "sir"), like any owner line it saw itself.
      const entry: ThreadEntry = { eventId: e.event_id, senderId: this.cfg.project.matrix.ownerId, timestampMs: t, body: e.body, from: "owner", ...(e.thread ? { thread: e.thread } : {}) };
      this.threadLog.add(e.thread ?? e.event_id, entry);
      if (e.room) this.threadLog.add(`room:${e.room}`, entry);
    }
    if (this.sharedOwnerCursor === undefined) this.sharedOwnerCursor = this.clock().getTime();
    if (changed) this.persistOwnerCursor();
  }

  private persistOwnerCursor(): void {
    try { writeFileSync(join(this.o.stateDir, "owner-events-seen.json"), JSON.stringify({ at: new Date(this.sharedOwnerCursor ?? this.clock().getTime()).toISOString() }) + "\n"); } catch { /* best effort */ }
  }

  /** Wake for an owner message in #sir that names an open owner_confirms step: the relay is no longer the only way. */
  private wakeForOwnerEvents(): void {
    if (!this.sharedOwnerUnseen.size) return;
    const open = this.ledger.steps().filter((s) => s.state !== "done" && s.state !== "dropped" && s.done_when.type === "owner_confirms");
    const lines: string[] = [];
    let maxT = this.sharedOwnerCursor ?? 0;
    for (const id of [...this.sharedOwnerUnseen]) {
      const e = this.sharedOwner.get(id);
      this.sharedOwnerUnseen.delete(id);
      if (!e) continue;
      maxT = Math.max(maxT, Date.parse(e.time) || 0);
      const hit = open.find((s) => ownerMessageAboutStep(e.body, s, this.ledger.steps({ plan: s.plan }), this.lead.id));
      if (hit) lines.push(`- owner event ${id} (${e.time}): ${e.body.replace(/\s+/g, " ").slice(0, 300)} — names your step ${hit.id} "${hit.title}"`);
    }
    this.sharedOwnerCursor = Math.max(this.sharedOwnerCursor ?? 0, maxT);
    this.persistOwnerCursor();
    if (!lines.length) return;
    const text = `The owner wrote in the swarm room (#sir); no relay was needed. Read one with matrix_read event=<id>. For each that is the decision you wait for, call owner_confirm(<step>, <event id>):\n${lines.join("\n")}`;
    this.log(`owner events: ${lines.length} matching open step(s)`);
    this.gated("owner", () => this.lanes.dispatch("job:work", { kind: "step_ready", text }));
  }

  /** The jobs this lead runs: its own from the configuration (`owner = "lead:<id>"`), the ones it made, and the check of its ledger. */
  private applyJobs(): void {
    const mine: ScheduleJob[] = [...this.cfg.schedules.filter((s) => s.owner === `lead:${this.lead.id}`), ...this.book.active().filter((j) => !this.cfg.schedules.some((s) => s.id === j.id))];
    this.scheduler.setJobs([
      ...mine.map((s) => ({ id: s.id, schedule: s.schedule, gate: s.gate, prepare: s.prepare, subagent: s.subagent, owner: s.owner, prompt: s.prompt, report: s.report })),
      { id: "stall-check", schedule: "*/10 * * * *", prompt: "", report: "on-change" as const, internal: () => this.stallTick() },
    ]);
  }

  /**
   * Re-read the configuration: the schedules and subagent roles, and the **budget** ([budget] and [budget.lead.<id>]) with
   * the rest of the lead's configuration. The superagent has re-read the whole configuration on every tick for long; a lead
   * kept the budget it started with, so a raised ceiling or per-lead cap did not reach it until it was restarted (#170).
   */
  private reloadSchedules(): void {
    try {
      const next = loadConfig(this.o.configDir);
      if (next.fingerprint === this.fingerprint) return;
      this.fingerprint = next.fingerprint;
      // #284: the whole project comes over, not only schedules and budget: `[merge.review]`, `implementation_kinds`,
      // `not_for_implementation` and the rest are read by the tools at call time, and a lead that keeps the copy it started with
      // applies a rule the configuration no longer has (it asked the owner for an exception the file already gave).
      // #321: the lead's own overlay (budget, account, work room) is applied here too — without it the lead lost its work
      // room at every reload and silently skipped its workers' messages — and identity() compares like with like.
      const project = leadProject(next, this.lead);
      const identity = (p: typeof next.project) => JSON.stringify({
        rooms: [p.matrix.ownerRoom, p.matrix.accountId, p.matrix.workRoom, p.matrix.appservice?.userId, p.matrix.appservice?.listen],
        name: p.name, timezone: p.timezone,
      });
      const moves = identity(project) !== identity(this.cfg.project);
      Object.assign(this.cfg, { schedules: next.schedules, subagents: next.subagents, leads: next.leads });
      this.cfg.project = project;
      for (const p of scheduleProblems(next)) this.log(`ERROR ${p}`);
      this.applyJobs();
      const budget = project.budget;
      this.log(`configuration changed (rules ${next.rulesHash.slice(0, 12)}): project, schedules and budget reloaded; daily cap $${budget.dailyCost.toFixed(2)}${moves ? " — restart needed: the rooms, the account or the timezone changed" : ""}`);
    } catch (e) { this.log(`configuration not reloaded: ${(e as Error).message}`); }
  }

  /** #323: the model family of the worker that wrote a PR (via the step that names it), if the ledger knows one. */
  private async firstReadAuthorFamily(repo: string, pr: number): Promise<string | undefined> {
    const step = this.ledger.steps().find((s) => (s.handle?.repo === repo && s.handle?.pr === pr) || (s.done_when.type === "pr_merged" && s.done_when.repo === repo && s.done_when.pr === pr));
    const worker = step?.handle?.worker;
    if (!worker) return undefined;
    const rec = (await this.o.workers?.leadWorkerRecords?.().catch(() => []))?.find((r) => r.name === worker);
    return rec ? modelFamily(rec.kind) : undefined;
  }

  /**
   * #323: one cheap read-only first read per new PR head (a `first_read` subagent run; the findings arrive as one message
   * in the lead's lane). Skipped when the reader's provider equals the author's, when only `skip` paths change, when the
   * diff is over `max_diff_kib`, or when today's `daily_cost` is spent; a head that was read (or skipped) is not read
   * again; after a push the new head is read.
   */
  async firstReadTick(): Promise<void> {
    const fr = this.cfg.project.firstRead;
    if (!fr) return;
    const dir = this.o.stateDir;
    const day = this.clock().toISOString().slice(0, 10);
    let state = readFirstReadState(dir);
    // First run with the feature on (no state yet, or none with `since`): the PRs already open are recorded (not read) —
    // the first read is for a PR that opens or gets a new head from now on, not a retroactive read of everything under
    // review.
    if (!state.since) {
      state.since = this.clock().toISOString();
      for (const repo of this.lead.repos) {
        if (!firstReadAppliesTo(fr, repo)) continue;
        try {
          for (const pr of (await this.gh.listOpen(repo)).prs) {
            if (pr.state && pr.state !== "open") continue;
            const key = `${repo}#${pr.number}`;
            if (!state.reads[key]) state.reads[key] = { head: String(pr.headSha ?? ""), at: this.clock().toISOString(), skipped: "pre-existing" };
          }
        } catch { /* the next tick seeds this repository too */ }
      }
      writeFirstReadState(dir, state);
      this.log(`first read: starts from ${state.since}; ${Object.keys(state.reads).length} open PR(s) already there recorded (not read)`);
      return;
    }
    if (fr.dailyCost > 0 && (state.spent[day] ?? 0) >= fr.dailyCost) return;
    const readerFamily = modelIdFamily(fr.model);
    let started = 0;
    for (const repo of this.lead.repos) {
      if (!firstReadAppliesTo(fr, repo)) continue;
      let prs: Array<{ number: number; title?: string; author?: string; headSha?: string; state?: string }> = [];
      try { prs = (await this.gh.listOpen(repo)).prs; } catch (e) { this.log(`first read: listOpen ${repo}: ${(e as Error).message.slice(0, 120)}`); continue; }
      for (const pr of prs) {
        if (pr.state && pr.state !== "open") continue;
        const key = `${repo}#${pr.number}`;
        const prev = state.reads[key];
        if (prev && prev.head === pr.headSha) continue;
        if (this.firstReadRunning.has(key)) continue;
        if (started >= 3) break;
        // A PR that opened before the first read started (its head commit predates `since`): recorded, not read.
        if (!prev) {
          const cd = await this.gh.commitDate?.(repo, String(pr.headSha ?? "")).catch(() => "") ?? "";
          if (cd && Date.parse(cd) <= Date.parse(state.since)) {
            state.reads[key] = { head: String(pr.headSha ?? ""), at: this.clock().toISOString(), skipped: "head predates the first-read start" };
            writeFirstReadState(dir, state);
            continue;
          }
        }
        const authorFam = await this.firstReadAuthorFamily(repo, pr.number);
        if (authorFam && authorFam === readerFamily) {
          state.reads[key] = { head: String(pr.headSha ?? ""), at: this.clock().toISOString(), skipped: `author provider ${authorFam} equals the reader's` };
          writeFirstReadState(dir, state);
          this.log(`first read skipped for ${key}: author provider ${authorFam} equals the reader's`);
          continue;
        }
        let diff = "";
        try { diff = await this.gh.prDiff(repo, pr.number); } catch (e) { this.log(`first read: diff ${key}: ${(e as Error).message.slice(0, 120)}`); continue; }
        if (Buffer.byteLength(diff, "utf8") > fr.maxDiffKiB * 1024) {
          state.reads[key] = { head: String(pr.headSha ?? ""), at: this.clock().toISOString(), skipped: `diff over ${fr.maxDiffKiB} KiB` };
          writeFirstReadState(dir, state);
          continue;
        }
        if (onlySkippedPaths(changedPaths(diff), fr.skip)) {
          state.reads[key] = { head: String(pr.headSha ?? ""), at: this.clock().toISOString(), skipped: "skip paths only" };
          writeFirstReadState(dir, state);
          continue;
        }
        this.firstReadRunning.add(key);
        started++;
        const task = firstReadTask({ repo, pr: pr.number, ...(pr.title ? { title: pr.title } : {}), ...(pr.author ? { author: pr.author } : {}), head: String(pr.headSha ?? "") });
        try {
          await this.subagents.start({
            role: "first_read", task, repo, pr: pr.number, lane: `job:first-read-${pr.number}`, parentRun: "first-read", model: fr.model,
            onDone: ({ ok, cost }) => {
              this.firstReadRunning.delete(key);
              const s2 = readFirstReadState(dir);
              const d2 = this.clock().toISOString().slice(0, 10);
              s2.spent[d2] = (s2.spent[d2] ?? 0) + cost;
              // A failed read is recorded for this head too (no retry loop every tick); a new head tries again.
              s2.reads[key] = { head: String(pr.headSha ?? ""), at: this.clock().toISOString(), ...(ok ? {} : { skipped: "read failed" }) };
              if (!ok) this.log(`first read ${key} failed at ${String(pr.headSha ?? "").slice(0, 8)}`);
              writeFirstReadState(dir, s2);
            },
          });
        } catch (e) {
          this.firstReadRunning.delete(key);
          this.log(`first read ${key}: ${(e as Error).message.slice(0, 160)}`);
        }
      }
      if (started >= 3) break;
    }
  }

  async tickSafe(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    this.reloadSchedules();
    try { await this.scheduler.tick(); } catch (e) { this.log(`tick: ${(e as Error).message}`); } finally { this.ticking = false; }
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
      this.refreshOwnerEvents();
      const { matrix } = this.cfg.project;
      // A room of two (a DM with the owner, or a room with the superagent): the other member's message wakes it, mention
      // or not; anyone not on the list does not.
      const dm = m.kind === "dm";
      if (!m.eventId || m.kind === "invite" || (!dm && ![matrix.ownerRoom, matrix.workRoom].includes(m.roomId)) || this.cursors.value.handled.includes(m.eventId)) {
        // #321: a message of a room this lead does not serve is logged, not skipped in silence (a reload that lost the
        // work room dropped 46 worker messages without a line).
        if (m.eventId && !dm && ![matrix.ownerRoom, matrix.workRoom].includes(m.roomId)) this.log(`skipped ${m.eventId} from ${m.senderId}: room ${m.roomId} is neither the owner's room (${matrix.ownerRoom}) nor the lead's work room (${matrix.workRoom})`);
        return this.finish(entry);
      }
      if (!this.mayWake(m.senderId, m.roomId)) { this.log(`dropped ${m.eventId} from ${m.senderId}: not on the list`); return this.finish(entry); }
      const msg = await this.o.matrix.getMessage(m.roomId, m.eventId);
      if (msg.body === null) return this.finish(entry);
      const root = m.threadRoot ?? m.eventId;
      const fromOwner = m.senderId === matrix.ownerId;
      // The superagent's answer to a worker request: the program records it on the ledger before the lead reads it.
      // A relayed owner line (the superagent's copy of a decision the owner wrote in #sir): remember the owner's event id, so
      // the lead's owner_confirm can attach it and record that it rests on the relay (#110).
      const relayed = m.senderId === this.superagentId ? relayedFrom(msg.body) : undefined;
      if (relayed) {
        this.relayedOwner.set(relayed, { relay: m.eventId, at: msg.body ?? "" });
        this.relayToOwner.set(m.eventId, relayed);
        this.ownerEventIds.add(relayed);
        // Written down: a lead restarts often, and a relay it saw before the restart must still confirm afterwards (#118).
        try { appendFileSync(join(this.memory.root, "owner-relays.jsonl"), JSON.stringify({ id: relayed, relay: m.eventId, at: msg.body ?? "" }) + "\n"); } catch { /* best effort */ }
        this.log(`relayed owner decision ${relayed} from ${m.eventId}`);
      }
      const answer = m.senderId === this.superagentId ? parseAnswer(msg.body) : undefined;
      if (answer && answer.outcome !== "waiting") this.ledger.answerWorkerRequest(answer.id, answer.outcome, answer.text.slice(0, 500), "superagent");
      const { kind, text } = classify(answer ? answer.text : msg.body, fromOwner);
      const logEntry = { eventId: m.eventId, senderId: m.senderId, timestampMs: m.timestampMs, body: msg.body, from: fromOwner ? ("owner" as const) : ("other" as const), ...(m.threadRoot && m.threadRoot !== m.eventId ? { thread: m.threadRoot } : {}) };
      this.threadLog.add(root, logEntry);
      this.threadLog.add(`room:${m.roomId}`, logEntry);
      // Nothing here asks the lead to do anything, so no model run is made for it (the message is kept in the thread's log):
      // the superagent's "started" for a worker request (the program has recorded it on the ledger above), and a colleague's
      // acknowledgement or thanks.
      const peer = m.senderId === this.superagentId || ["superagent", "lead"].includes(agentKind(m.senderId));
      const quiet = answer?.outcome === "started" ? "the answer to a worker request: started" : !fromOwner && peer && !answer && kind === "ask" && isAcknowledgement(msg.body) ? "an acknowledgement" : "";
      if (quiet) {
        this.log(`no run for ${m.eventId} from ${m.senderId}: ${quiet}`);
        this.cursors.value.handled.push(m.eventId);
        return this.finish(entry);
      }
      // What the owner says is an instruction, recorded verbatim like the superagent's; what others say is data.
      if (fromOwner && !this.ownerEventIds.has(m.eventId)) {
        this.ownerEventIds.add(m.eventId);
        this.memory.appendJsonl("instructions.jsonl", { event_id: m.eventId, time: new Date(m.timestampMs).toISOString(), thread: root, room: m.roomId, body: msg.body, status: "open" });
        // #216: an owner message that replaces an earlier instruction records the link and withdraws the open steps
        // planned from the replaced one.
        try {
          const sup = applySupersedingInstruction({ memory: this.memory, ledger: this.ledger, actor: `lead:${this.lead.id}`, instruction: { event_id: m.eventId, time: new Date(m.timestampMs).toISOString(), thread: root, body: msg.body ?? "" } });
          if (sup.superseded) this.log(`instruction ${m.eventId} supersedes ${sup.superseded}: dropped ${sup.dropped.join(", ") || "no step"}`);
        } catch (e) { this.log(`supersede check: ${(e as Error).message}`); }
      }
      // The superagent's hand-off of work is not the owner's instruction and is not refused as one: the program records it as a
      // delegation, which task_plan accepts as `instruction` and the steps carry as `delegated_by` (the superagent).
      let handOff = "";
      if (!answer && !dm && kind === "ask" && m.senderId === this.superagentId) {
        if (!this.memory.delegations().some((d) => d.event_id === m.eventId)) this.memory.appendJsonl("delegations.jsonl", { event_id: m.eventId, from: "superagent", time: new Date(m.timestampMs).toISOString(), thread: root, body: msg.body, status: "open" });
        handOff = `(A hand-off from the superagent, recorded as a delegation. If it is work to do, plan it with task_plan, instruction ${m.eventId}: the steps are then recorded as delegated by the superagent. It is not an instruction of the owner.)`;
      }
      // Another lead's request is entered in THIS ledger by this program: the step "requested by ..." that the stall check watches.
      const note = kind === "upstream_request" ? this.recordRequest(m.eventId, m.senderId, text, root) : handOff;
      this.dispatched.add(m.eventId);
      this.retries.delete(m.eventId);
      // A hand-off, and a worker's report that asks nothing, are not owed a reply: the work is the answer (the superagent reads the ledger).
      const noReply = kind === "ask" && !fromOwner && (!!handOff || (agentKind(m.senderId) === "worker" && !text.includes("?")));
      const item = { kind, text: note ? `${note}\n\n${text}` : text, eventId: m.eventId, senderId: m.senderId, roomId: m.roomId, ...(dm ? { dm: true } : {}), ...(noReply ? { noReply: true } : {}), thread: root, receivedMs: m.receivedMs };
      // An agent's message — a worker's report, a lead's or the superagent's — is program-to-program traffic: it waits out the
      // interval with everything else, and the next run reads it. The owner's own message, and a question somebody is waiting
      // on, go straight through (#127).
      if (!fromOwner && !(kind === "ask" && String(msg.body).includes("?"))) {
        if (this.gate.delay() > 0) {
          const thread = `thread:${root}`;
          this.gate.hold(thread, item, (batch) => {
            const text = batchText(batch.filter((h) => (h.item as { text?: string } | undefined)?.text));
            if (this.lanes.dispatch("job:batch", { kind: "batch", text, senderId: "program" } as never, { urgent: false }) === "started") this.gate.noteStart();
          });
          this.cursors.value.handled.push(m.eventId);
          return this.finish(entry);
        }
      }
      const sent = this.lanes.dispatch(`thread:${root}`, item);
      if (sent === "started") this.gate.noteStart();
    } catch (e) {
      if (!m.eventId) return this.finish(entry);
      this.dispatched.delete(m.eventId);
      const attempts = (this.retries.get(m.eventId)?.attempts ?? 0) + 1;
      const delay = Math.min(RETRY_BASE_MS * 2 ** (attempts - 1), RETRY_MAX_MS);
      this.retries.set(m.eventId, { m, entry, attempts, due: this.clock().getTime() + delay });
      this.log(`mention ${m.eventId}: ${(e as Error).message} (attempt ${attempts}, retry in ${Math.round(delay / 1000)}s)`);
    }
  }

  /** `lead:<id>` for the sender that is a lead's own Matrix account, else the sender's Matrix id as it is. */
  private askerName(sender: string): string {
    const dir = join(this.o.configDir, "leads");
    for (const f of existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith(".toml")).sort() : []) {
      const id = f.slice(0, -5);
      try { if (loadLead(this.o.configDir, id, this.cfg.project).accountId === sender) return `lead:${id}`; } catch { /* a lead file that does not load names nobody */ }
    }
    return sender;
  }

  /**
   * Add the step a request asks for to this lead's own ledger, once per request message. Only a repository of this
   * lead can be asked for. Returns a line for the run that says what was recorded, or why not.
   */
  private recordRequest(eventId: string, sender: string, text: string, thread: string): string {
    const r = parseUpstreamRequest(text);
    if (typeof r === "string") return `(Not recorded in your ledger: ${r}.)`;
    // The sender says who asks, not the body; and the asker does not choose a completion the program cannot check on its own.
    if (["owner_confirms", "gate", "children_done"].includes(r.done_when.type)) return `(Not recorded in your ledger: a request cannot be completed by ${r.done_when.type}; name something the program can look at, such as an issue or a PR.)`;
    r.from = this.askerName(sender);
    if (!this.lead.repos.includes(r.repo)) return `(Not recorded in your ledger: ${r.repo} is not one of your repositories.)`;
    const have = this.ledger.steps().find((s) => s.requested_by?.event === eventId);
    if (have) return `(Already recorded as step ${have.id}.)`;
    try {
      const { steps } = this.ledger.createPlan({
        title: `Requested by ${r.from}: ${r.title}`, thread,
        steps: [{ title: `${r.repo}: ${r.title}`, notes: `requested by ${r.from}: ${r.brief}`, owner: `lead:${this.lead.id}`, done_when: r.done_when, requested_by: { from: r.from, event: eventId }, extra: { sender } }],
      }, "program");
      return `(Recorded in your ledger as step ${steps[0].id}, "requested by ${r.from}". Plan it and answer; left alone, the stall check reports it.)`;
    } catch (e) {
      return `(Not recorded in your ledger: ${(e as Error).message}.)`;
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

  /** What a run starts from: this lead's own small files, its open work and its thread. Never the superagent's. */
  private context(thread: string | undefined, first: InboundItem[], extra?: string): string {
    return buildContext({ memory: this.memory, ledger: this.ledger, threadLog: this.threadLog, cursors: this.cursors }, thread, first, first.find((i) => i.roomId)?.roomId, this.clock(), this.cfg.project.timezone, extra, this.cfg.project.stall.instructionStaleHours);
  }

  /**
   * What happened across all the lead's threads since its previous run started (#184):, every inbound message and every
   * reply the lead itself sent, in time order, with the thread each belongs to. A run is started for one thread, but after
   * one-run-at-a-time a lead woken for thread B must know what it answered in thread A a moment ago — otherwise it repeats
   * or contradicts itself. The time is kept in the state directory (not the memory: it is a run bookmark, not knowledge).
   */
  private sincePreviousRun(thread: string | undefined, first: InboundItem[], started: Date): string {
    let since = 0;
    try {
      const t = Date.parse((JSON.parse(readFileSync(join(this.o.stateDir, "last-run-start.json"), "utf8")) as { at?: string }).at ?? "");
      if (Number.isFinite(t)) since = t;
    } catch { /* the first run with this state directory */ }
    if (!(since > 0)) since = started.getTime() - 15 * 60_000;
    const room = first.find((i) => i.roomId)?.roomId;
    const inFirst = new Set(first.map((i) => i.eventId).filter(Boolean));
    const recentRoom = new Set(room ? this.threadLog.read(`room:${room}`, undefined, 12).map((e) => e.eventId) : []);
    const entries = this.threadLog.all(since, 400).filter((e) => {
      if (e.timestampMs > started.getTime()) return false;
      if (inFirst.has(e.eventId) || recentRoom.has(e.eventId)) return false; // already in this run's own message or the room window
      const root = e.root.startsWith("room:") ? (e.thread ?? e.eventId) : e.root;
      return !(thread && root === thread);
    });
    if (!entries.length) return "";
    const cap = 50;
    const shown = entries.slice(-cap);
    const lines = shown.map((e) => {
      const root = e.root.startsWith("room:") ? (e.thread ?? e.eventId) : e.root;
      const who = e.from === "agent" ? "you" : `${e.from} ${e.senderId ?? ""}`.trim();
      const at = new Date(e.timestampMs).toISOString().slice(11, 16);
      return `- [thread ${root}] ${at} ${who}: ${String(e.body ?? "").replace(/\s+/g, " ").slice(0, 240)}`;
    });
    return `# Since the previous run (all threads)\n${entries.length > cap ? `(${entries.length - cap} earlier line(s) omitted; matrix_read reads a thread whole)\n` : ""}${lines.join("\n")}`;
  }

  /** Remember when this run started, for the next run's window (#184). */
  private markRunStart(at: Date): void {
    try { writeFileSync(join(this.o.stateDir, "last-run-start.json"), JSON.stringify({ at: at.toISOString() })); } catch (e) { this.log(`could not record the run start: ${(e as Error).message}`); }
  }

  private async reply(item: InboundItem, text: string): Promise<void> {
    const roomId = item.roomId ?? this.cfg.project.matrix.ownerRoom;
    const { eventId } = await this.o.matrix.send({ roomId, threadRoot: item.thread, body: text, mentions: item.senderId && item.senderId === this.cfg.project.matrix.ownerId ? [item.senderId] : [] });
    this.threadLog.add(item.thread ?? eventId, { eventId, senderId: this.cfg.project.matrix.accountId, timestampMs: this.clock().getTime(), body: text, from: "agent" });
  }

  /** The owner hears once a day, from whichever agent meets the project ceiling first. */
  private async noticeProjectCeiling(message: string): Promise<void> {
    let taken = false;
    try {
      if (!this.spend.firstProjectNotice()) return;
      taken = true;
      const m = this.cfg.project.matrix;
      // A lead is not a member of the owner's room: speaking there fails with M_FORBIDDEN and the owner hears nothing
      // (measured on lead-tensor4all-core, 2026-12-09). Its own work room is where it may speak; the owner is mentioned.
      await this.o.matrix.send({ roomId: m.workRoom ?? m.ownerRoom, body: `${message[0].toUpperCase()}${message.slice(1)} (spent ${this.spend.projectCost.toFixed(2)}). This is a warning: the runs continue; nothing stops.`, mentions: [m.ownerId] });
    } catch (e) {
      this.log(`could not tell the owner about the project ceiling: ${e}`);
      // Not told: give the notice back so the next refusal tries again.
      if (taken) { try { this.spend.releaseProjectNotice(); } catch (e2) { this.log(`could not release the project notice: ${e2}`); } }
    }
  }

  /** The owner hears once a day that this lead has reached its own ceiling (the superagent's notice is in session.ts). */
  private async noticeAgentCeiling(message: string): Promise<void> {
    let taken = false;
    try {
      if (!this.spend.firstNotice()) return;
      taken = true;
      const m = this.cfg.project.matrix;
      await this.o.matrix.send({ roomId: m.workRoom ?? m.ownerRoom, body: `${message[0].toUpperCase()}${message.slice(1)} (spent ${this.spend.cost.toFixed(2)}). This is a warning: the runs continue; nothing stops.`, mentions: [m.ownerId] });
    } catch (e) {
      this.log(`could not tell the owner about the cost ceiling: ${e}`);
      if (taken) { try { this.spend.releaseNotice(); } catch (e2) { this.log(`could not release the notice: ${e2}`); } }
    }
  }

  private async run(lane: string, first: InboundItem[], inbox: Inbox<InboundItem>): Promise<void> {
    first = liveItems(first);
    if (!first.length) return;
    const cfg = this.cfg;
    const { dailyCost, projectDailyCost } = cfg.project.budget;
    const thread = lane.startsWith("thread:") ? lane.slice("thread:".length) : undefined;
    // The cost ceiling is a warning, not a stop (the per-message tool budget and the turns per run still bound a run).
    const costOver = this.spend.refusal(dailyCost, projectDailyCost);
    if (costOver) {
      this.log(`lane ${lane}: warning, ${costOver.message}`);
      await (costOver.scope === "project" ? this.noticeProjectCeiling(costOver.message) : this.noticeAgentCeiling(costOver.message));
    }
    const id = `run-${stamp(this.clock()).replace(/[-:TZ]/g, "")}-${++this.counter}`;
    let replies = 0;
    let toolCalls = 0;
    let leadTypingTimer: ReturnType<typeof setInterval> | undefined;
    const roomOf = first.find((i) => i.roomId)?.roomId;
    const scratchDir = join(this.o.stateDir, "scratch", id);
    ensureDir(scratchDir);
    const ctx: LeadContext = {
      cfg, memory: this.memory, ledger: this.ledger, matrix: this.o.matrix, packages: this.world.packages, threadLog: this.threadLog, clock: this.clock, stateDir: this.o.stateDir, runId: id, thread, replyRoom: roomOf, dmRoom: first.find((i) => i.dm)?.roomId, schedules: this.book, guard: this.guard, toolCalls: () => toolCalls,
      actor: `lead:${this.lead.id}`, workRoom: this.lead.workRoom ?? cfg.project.matrix.workRoom, workerAlive: this.world.workerAlive ? async (n: string) => !!(await this.world.workerAlive!(n)) : undefined,
      // Bound: a method reference would lose the client's `this` (`this.call is not a function`, issue #33).
      ...(this.o.workers?.leadWorkerRecords ? { workerRecords: () => this.o.workers!.leadWorkerRecords!() } : {}),
      workerPort: this.o.workers && {
        list: () => this.o.workers!.leadWorkers(),
        ...(this.o.workers.tail ? { tail: (a: { name: string; lines?: number }) => this.o.workers!.tail!(a) } : {}),
        ...(this.o.workers.kill ? { kill: (a: { name: string }) => this.o.workers!.kill!(a) } : {}),
      },
      // Narrowed on purpose: reads, comments, labels, issues, PRs, tags and releases; not the whole client (no review, no merge).
      // Built by leadGithub() so its surface is testable (#208, #215).
      gh: leadGithub(this.gh),
      reader: { prDiff: (r, n) => this.gh.prDiff(r, n), prDiscussion: (r, n) => this.gh.prDiscussion(r, n), ciLogs: (r, n) => this.gh.ciLogs(r, n), repoFile: (r, p, ref) => this.gh.repoFile(r, p, ref) },
      repos: this.lead.repos, upstream: this.lead.upstream,
      subagents: this.subagents, scratchDir, superagentId: this.superagentId, merges: this.o.merges ?? new OwnRepoMerger({ repos: this.lead.repos, gh: this.gh, onMerged: (m) => this.ledger.recordMerge(m, `lead:${this.lead.id}`) }),
      onOwnerReply: () => { replies++; },
      // #188: every merge attempt leaves one line in the project state dir (shared by the leads and the superagent).
      auditMerge: (line) => {
        try { const dir = this.o.projectStateDir ?? this.o.stateDir; ensureDir(dir); appendFileSync(join(dir, "merge-audit.jsonl"), `${JSON.stringify(line)}\n`); }
        catch (e) { this.log(`could not write the merge audit: ${(e as Error).message}`); }
      },
    };
    const started = this.clock();
    // The typing indicator in the room the lead was woken in (ephemeral: no message, no context cost).
    if (roomOf) {
      const keep = () => { void this.o.matrix.typing?.(roomOf, true, 40_000).catch(() => {}); };
      keep();
      leadTypingTimer = setInterval(keep, 20_000) as unknown as ReturnType<typeof setInterval>;
    }
    const cross = this.sincePreviousRun(thread, first, started);
    this.markRunStart(started);
    const runModel = this.resolve(this.lead.model);
    // #309: the lead's continuing session (a switch per agent): the stored history, only what changed in the context,
    // compaction when it is past the limit.
    const agentId = `lead:${this.lead.id}`;
    const cont = continuingEnabled(cfg.project, agentId);
    let prior = cont ? readStoredSession(this.o.stateDir) : undefined;
    let freshMemo = false; // #308: a compaction replaces the history, so the current MEMORY.md may take its place in the prefix
    if (prior) {
      const compacted = await compactIfNeeded({ messages: prior.messages, limits: compactionLimits(cfg.project, agentId), dir: this.o.stateDir, model: runModel, ...(this.o.streamFn ? { streamFn: this.o.streamFn } : {}), transcriptPath: this.memory.path(this.memory.transcriptPath(id)), now: () => this.clock().getTime(), onCost: (c) => this.spend.add(c), ...(costFnFor(cfg.project) ? { costOf: costFnFor(cfg.project) } : {}), writeHandoff: (t) => { void this.memory.rewrite("handoff.md", t); }, log: (m) => this.log(`lead ${this.lead.id}: ${m}`) });
      prior = { ...prior, messages: compacted.messages };
      freshMemo = compacted.compacted;
    }
    const fullContext = this.context(thread, first, cross);
    const delta = prior ? deltaContext(prior.snapshot, fullContext) : { text: fullContext, snapshot: snapshotOf(fullContext) };
    const memo = sessionMemo(prior?.memo, memoryText({ memory: this.memory }).memo, !prior || freshMemo);
    const outcome = await executeRun({
      id, model: runModel, streamFn: this.o.streamFn, tools: buildLeadTools(ctx),
      systemPrompt: leadPrompt(cfg.project, this.lead, cfg.rules, cfg.rulesHash, { memo: memo.memo.base }),
      context: [delta.text, memo.text].filter(Boolean).join("\n\n"), first, inbox, ...(prior ? { history: prior.messages } : {}), ...(cont ? { continueAfterLimit: 1 } : {}), ...(bodyCacheKeyEnabled(cfg.project, agentId) ? { bodyCacheKey: true } : {}),
      idleMs: 0, // answer and end; a follow-up is a new mention and a new run
      budget: { toolCalls: cfg.project.budget.toolCallsPerMessage, toolMs: cfg.project.budget.toolSecondsPerMessage * 1000 },
      budgetExempt: ["matrix_send", "memory_write", "task_update", "task_add"],
      requireAck: false, // the reply is the answer; the owner reads #sir, not an acknowledgement protocol
      acked: () => true,
      handoverFraction: cfg.project.handoverFraction,
      ...(cfg.project.reasoningByWake || cfg.project.custom?.reasoningEffort ? { reasoningFor: (kinds: string[]) => levelForKinds(cfg.project, kinds) } : {}),
      ...(() => {
        const sid = sessionIdFor(runModel, agentSessionKey(cfg.project.name, `lead:${this.lead.id}`));
        return sid ? { sessionId: sid.sessionId, ...(sid.sessionHeader ? { sessionHeader: sid.sessionHeader } : {}) } : {};
      })(),
      // #309 (part 3): an agent with a continuing session writes its handoff only at a session compaction (the summary),
      // not by every run: the session already carries what the handoff would say.
      ...(cfg.project.handoffNudge && !cont ? { handoffStale: () => { const m = this.memory.mtime("handoff.md"); return m > 0 && m < started.getTime(); } } : {}),
      maxTurns: cfg.project.budget.turnsPerRun,
      onTool: () => { toolCalls++; },
      onCost: (c) => this.spend.add(c), costOf: costFnFor(cfg.project), cacheLog: cacheLogger(join(this.o.stateDir, "cache-calls.jsonl"), `lead:${this.lead.id}`),
      halt: () => undefined, // the cost ceiling does not halt a run
      transcriptPath: this.memory.path(this.memory.transcriptPath(id)),
      answers: { sends: () => replies, fallback: (item, text) => this.reply(item, text) },
      onHandled: (items) => this.markHandled(items), signal: this.abort.signal,
    });
    if (leadTypingTimer) clearInterval(leadTypingTimer);
    if (roomOf) void this.o.matrix.typing?.(roomOf, false).catch(() => {});
    // #309: store the session after the run (thinking stripped); the next run continues from it.
    if (cont && outcome.messages) writeStoredSession(this.o.stateDir, { v: 1, updatedAt: this.clock().toISOString(), messages: stripThinking(outcome.messages), snapshot: delta.snapshot, memo: memo.memo });
    const over = this.spend.refusal(dailyCost, projectDailyCost);
    if (outcome.status === "limit" && outcome.limit && over) await (over.scope === "project" ? this.noticeProjectCeiling(over.message) : this.noticeAgentCeiling(over.message));
    // Same as the superagent's run: a cap cuts the run mid-thought, and the next one must not re-ask what this one was
    // about to say (#81).
    if (outcome.status === "limit") writeCutOffHandoff(this.memory, outcome.limit ?? "a cap", outcome.finalText ?? "", this.clock().toISOString(), (m) => this.log(m));
    if ((outcome.status === "error" || outcome.status === "limit") && outcome.unhandled.length) this.markFailed(outcome.unhandled, outcome.error ?? outcome.limit ?? "run failed");
    const counts = new Map<string, number>();
    for (const t of outcome.tools) counts.set(t.name, (counts.get(t.name) ?? 0) + 1);
    const body = [
      `# ${id}`, "", `lead: ${this.lead.name}`, `lane: ${lane}`, `started: ${started.toISOString()}`, ...mentionToRun(first, started), `ended: ${this.clock().toISOString()}`,
      `model: ${this.lead.model}`, `status: ${outcome.status}${outcome.error ?? outcome.limit ? ` (${outcome.error ?? outcome.limit})` : ""}`, `cost: ${outcome.cost.toFixed(4)}`, "",
      "## Woken by", ...first.map((i) => `- ${i.kind}${i.eventId ? ` ${i.eventId}` : ""} from ${i.senderId ?? "?"}: ${i.text.slice(0, 300).replace(/\n/g, " ")}`), "",
      "## Tool calls", ...[...counts].map(([n, c]) => `- ${n} × ${c}`), "", "## Last words", outcome.finalText || "(none)", "",
    ].join("\n");
    try { this.memory.append(this.memory.runLogPath(id), body); } catch (e) { this.log(`could not write the run log: ${e}`); }
    await this.memory.commit(`run ${id} (${lane})`);
  }

  // ---- life cycle ---------------------------------------------------------------

  /** #304: the project's provider choice with the shared probe results taken into account (and retired providers excluded). */
  private planConfig(): ProjectConfig {
    const dir = this.o.projectStateDir ?? this.o.stateDir;
    const usableAgain = usableAgainFor(this.cfg.project, readHealth(dir), this.clock());
    return { ...this.cfg.project, ...(usableAgain.length ? { usableAgain } : {}) } as ProjectConfig;
  }

  async start(): Promise<void> {
    ensureDir(this.o.stateDir);
    this.log(`lead "${this.lead.name}" of "${this.cfg.project.name}", memory ${this.memory.root}, daily cap $${(leadBudget(this.cfg.project, this.lead.id).dailyCost ?? 0).toFixed(2)}`);
    this.log(`model: ${providerLabel(this.planConfig())}`);
    // #301: name a missing membership at startup, not at the first failed send.
    await this.checkRooms();
    // #166: the App's installation tokens for the owners this lead reads (the key is on this Mac); refreshed while it runs.
    const owners = [...new Set([...this.lead.repos, ...this.lead.upstream].map((r) => r.split("/")[0]))];
    this.stopAppTokens = await primeAppTokens(owners, { log: (m) => this.log(m) }).catch((e) => { this.log(`GitHub App: ${(e as Error).message}`); return () => {}; });
    await this.scheduler.catchUp();
    this.stopTicks = (this.o.interval ?? ((fn, ms) => { const t = setInterval(fn, ms); return () => clearInterval(t); }))(() => { void this.tickSafe(); }, 30_000);
    void this.feedLoop();
  }

  /** #301: the work room and the room a needs_owner question goes to must be rooms this account has joined. */
  private async checkRooms(): Promise<void> {
    const m = this.o.matrix;
    if (!m?.rooms) return;
    try {
      const rooms = await m.rooms();
      const ownerDm = await m.ownerDm?.(this.cfg.project.matrix.ownerId).catch(() => undefined);
      const who = `lead-${this.lead.id}`;
      const problems = roomProblems({
        who, rooms, ownerRoom: this.cfg.project.matrix.ownerRoom, ...(ownerDm ? { ownerDm } : {}),
        workRooms: this.lead.workRoom ? [this.lead.workRoom] : [],
        ownerDelivery: ownerDm ? "dm" : "owner",
      });
      for (const p of problems) this.log(`ERROR room: ${p}`);
    } catch (e) { this.log(`room check skipped: ${(e as Error).message.slice(0, 120)}`); }
  }

  async stop(): Promise<void> {
    this.abort.abort();
    this.stopAppTokens?.();
    this.stopTicks?.();
    await this.lanes.idle();
    // #309 (part 3): at a stop the handoff is written from the session (the last assistant messages, no model call: the
    // quit path gives only a short grace).
    if (continuingEnabled(this.cfg.project, `lead:${this.lead.id}`)) {
      try {
        const summary = handoffAtStop({ dir: this.o.stateDir });
        if (summary) await this.memory.rewrite("handoff.md", `# handoff — written at program stop ${this.clock().toISOString()}\n\n${summary}\n`);
      } catch (e) { this.log(`handoff at stop: ${(e as Error).message.slice(0, 120)}`); }
    }
    await this.memory.commit("stop");
  }
}
