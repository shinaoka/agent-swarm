import { readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { StreamFn } from "@mariozechner/pi-agent-core";
import { Model } from "@mariozechner/pi-ai";
import { providerLabel, resolveModel, resolveWithPlan } from "./model.js";
import { cacheLogger } from "./cache-log.js";
import { continuingEnabled, handoffAtStop } from "./continuing.js";
import { costFnFor } from "./cost.js";
import { writeQueueSnapshot } from "./queue-snapshot.js";
import { stepsByIssue } from "./ledger/waiting.js";
import { roomProblems } from "./room-check.js";
import { SendGuard, isAcknowledgement, leadingMentions } from "./chatter.js";
import { CustomModel, LoadedConfig, ScheduleJob, leadUserId, loadConfig, scheduleProblems, workRoomsOf } from "./config.js";
import { ScheduleBook } from "./agent-schedules.js";
import { GateRunner, gateExitCode, makeGateRunner } from "./gates/run.js";
import { primeAppTokens } from "./gh-app-prime.js";
import { GhCli, GithubApi, GithubReader, HttpRegistry, PackageRegistry, hasOwnerToken } from "./github.js";
import { Dispatch, Lanes } from "./lanes.js";
import { World, workerAliveFrom } from "./ledger/checks.js";
import { buildDigest } from "./ledger/digest.js";
import { loadKinds } from "./ledger/kinds.js";
import { Ledger } from "./ledger/ledger.js";
import { leadLedgers } from "./ledger/peers.js";
import { modelFamily, modelFamilyOfHint } from "./worker-kinds.js";
import { LedgerView } from "./ledger/ledger.js";
import { RunGate, mayWake, stage, trickleAllowed, type WakeKind } from "./run-gate.js";
import { PROBE_EVERY_MS, probeProvider, readHealth, recovered, usableAgainFor, writeHealth } from "./provider-health.js";
import { StallDeduper, stallCheck } from "./ledger/stall.js";
import { mergeBenchProbe, readBenchSnapshot, writeBenchSnapshot } from "./ledger/waits.js";
import { probeBenchHost } from "./bench.js";
import { MatrixPort, Mention } from "./matrix/types.js";
import { agentKind } from "./matrix/wake.js";
import { ThreadLog } from "./matrix/threadlog.js";
import { appendSharedOwnerEvent } from "./owner-events.js";
import { applySupersedingInstruction } from "./instruction-supersede.js";
import { Memory } from "./memory.js";
import { InboundItem } from "./run.js";
import { Job, Scheduler } from "./scheduler.js";
import { DISPATCH_LANE, makeLanes, SessionDeps } from "./session.js";
import { Spend } from "./spend.js";
import { cursorState, jobState, spendState } from "./state.js";
import { SubagentRunner } from "./subagents.js";
import { WorkerPort } from "./tools/context.js";
import { aiReadyRefusal, missingAiReady, reviewOnly } from "./ai-ready.js";
import { REQUEST_HEADER, RequestBook, parseRequest, parseCancel, describeRequest, formatAnswer } from "./worker-requests.js";
import { Clock, dateOf, sleep, systemClock } from "./util.js";
import { trustedVerdictAuthors } from "./verdicts.js";
import { mergeAuditReader } from "./merge-audit.js";

/**
 * #237: when Matrix writes fail (the 2026-12-22 full disk left Tuwunel refusing every write for eight hours), the program
 * must stop spending runs on answers that cannot be sent. This wrapper counts consecutive send failures; the daemon
 * suppresses new dispatch wakes while the writes are broken, and says so once.
 */
export class SendBreaker {
  failures = 0;
  lastFailure = 0;
  private announced = false;
  constructor(private readonly port: MatrixPort, private readonly o: { now: () => Date; log?: (m: string) => void; threshold?: number; cooldownMs?: number }) {}
  /** Wrapped port: every send goes through here, so one success clears the count. */
  get matrix(): MatrixPort {
    const send = async (r: Parameters<MatrixPort["send"]>[0]) => {
      try { const out = await this.port.send(r); this.failures = 0; this.announced = false; return out; }
      catch (e) {
        this.failures++;
        this.lastFailure = this.o.now().getTime();
        if (this.broken() && !this.announced) {
          this.announced = true;
          this.o.log?.(`Matrix writes are failing (${this.failures} in a row, last: ${String((e as Error).message).slice(0, 160)}): dispatch runs are suppressed for ${Math.round(this.cooldownMs / 60_000)} minutes. The homeserver may need a restart (a full disk leaves RocksDB refusing writes); see the watchdog.`);
        }
        throw e;
      }
    };
    return new Proxy(this.port, { get: (t, k) => (k === "send" ? send : (t as any)[k]) }) as MatrixPort;
  }
  private get cooldownMs(): number { return this.o.cooldownMs ?? 30 * 60_000; }
  /** True while the last failures are recent enough to stop spending runs on sends that cannot work. */
  broken(): boolean {
    return this.failures >= (this.o.threshold ?? 3) && this.o.now().getTime() - this.lastFailure < this.cooldownMs;
  }
}

export interface DaemonOptions {
  configDir: string;
  memoryDir: string;
  /** Where a lead's memory is when it is not the convention `<project>-lead-<name>` next to the configuration. */
  leadMemory?: Record<string, string>;
  stateDir: string;
  /** The project's state directory, shared with the leads: where each agent publishes its spend for `project_daily_cost`. Absent: the project ceiling counts the superagent alone. */
  projectStateDir?: string;
  matrix: MatrixPort;
  gh?: GithubApi & GithubReader;
  packages?: PackageRegistry;
  /** #279: the measurement host probe (a test injects it); absent: one ssh per tick to `[bench] host`. */
  benchProbe?: (host: string, now: Date) => Promise<import("./ledger/waits.js").BenchProbe>;
  gateRunner?: GateRunner;
  workers?: WorkerPort;
  resolveModel?: (spec: string) => Model<any>;
  streamFn?: StreamFn;
  clock?: Clock;
  /** Kill a `gh` call after this long; default 60 s. */
  ghTimeoutMs?: number;
  /** Call `fn` every `ms`; returns the stop function. Tests inject one that fires by hand. */
  interval?: (fn: () => void, ms: number) => () => void;
  log?: (m: string) => void;
}

/**
 * The worker port with a hook on `spawn`. Every method is named: a port is usually a class instance (`DispatcherClient`), whose methods
 * live on the prototype and are not copied by a spread (the first real run found `worker_list`, `worker_tail`, `worker_send` and
 * `worker_kill` failing with "w.list is not a function").
 */
export function withGrants(w: WorkerPort, onSpawn: (slot: string, kind: string) => void): WorkerPort {
  return {
    // The dispatcher may choose the slot (#134): the answer names it, and that is what the grant records. The kind comes
    // from the caller (#242: the answer names the model that actually ran).
    spawn: async (a) => { const r = await w.spawn(a); const m = /\b([a-z0-9-]+-w\d+)\b/i.exec(String(r)); onSpawn(a.slot ?? m?.[1] ?? "", a.kind); return r; },
    list: () => w.list(), tail: (a) => w.tail(a), send: (a) => w.send(a), kill: (a) => w.kill(a),
  };
}

export function defaultResolveModel(spec: string, custom?: CustomModel): Model<any> {
  return resolveModel(spec, custom);
}

/** A lane with no result for this long is given back (a hung gate, model or tool). */
const LANE_STUCK_MS = 20 * 60_000;

/** A tick that runs this long is a hung call, not work: the next tick goes on without it (see `tickSafe`). */
const TICK_DEADLINE_MS = 5 * 60_000;

/**
 * A colleague's message is read with the next one: no run starts within this window of the lane's previous run. Two
 * minutes was not enough — measured 2026-12-04, 588 of ~830 runs in eight hours were woken by a colleague's `ask`, most
 * of them one worker report each. Five minutes groups them; the owner's messages are never held.
 */
const COALESCE_MS = 5 * 60_000;

/** An identical owner question inside this window, already answered, is not asked again. */
const DUPLICATE_QUESTION_MS = 30 * 60_000;

const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 300_000;
/** After this many failed reads the owner is told once. */
const RETRY_REPORT_AFTER = 5;

/** Delete scratch directories whose run ended more than `days` ago. */
export function cleanupScratch(stateDir: string, now: Date, days = 30): string[] {
  const dir = join(stateDir, "scratch");
  const gone: string[] = [];
  try {
    for (const n of readdirSync(dir)) {
      if (now.getTime() - statSync(join(dir, n)).mtimeMs > days * 86_400_000) { rmSync(join(dir, n), { recursive: true, force: true }); gone.push(n); }
    }
  } catch { /* no scratch yet */ }
  return gone;
}

/** The resident program: Matrix in, scheduler, ledger checks, lanes. Not a model. */
export class Daemon {
  cfg!: LoadedConfig;
  readonly memory: Memory;
  readonly ledger: Ledger;
  readonly lanes: Lanes;
  readonly scheduler: Scheduler;
  readonly subagents: SubagentRunner;
  readonly clock: Clock;
  readonly spend: Spend;
  /** The schedules the superagent made itself (`schedules/events.jsonl` of its memory). */
  readonly book: ScheduleBook;
  private cursors;
  private threadLog: ThreadLog;
  /** The last time the dispatch lane was given a run: `dispatch_pending` reports it, so a lane that never runs is visible. */
  private lastDispatchRunAt?: string;
  /** The minimum interval between the superagent's runs and what the day's spend narrows (#126). */
  private readonly gate: RunGate;
  /** Providers that are listed as unavailable but answered the six-hourly probe: the automatic half of the switch. */
  private usableAgain: string[] = [];
  /** When the current tick started, so a lock that outlives the deadline is taken over rather than obeyed. */
  private tickingSince?: number;
  private gh: GithubApi & GithubReader;
  private world: World;
  private ownerEventIds = new Set<string>();
  /** Feed entries in arrival order; the committed cursor advances over the handled prefix. */
  private pending: Array<{ cursor: string; eventId: string | null; done: boolean }> = [];
  /** Event ids handed to a run and not yet handled or failed: a feed that returns one again must not start it again. */
  private dispatched = new Set<string>();
  /** Mentions whose read failed: kept pending, tried again at `due`. */
  private retries = new Map<string, { m: Mention; entry: { cursor: string; eventId: string | null; done: boolean }; attempts: number; due: number; reported: boolean }>();
  /** Where the next poll starts: the last cursor the feed returned. Only `cursors.value.feed` is persisted. */
  private polled: string | undefined;
  /** Bumped when `polled` is reset, so a poll already in flight does not move it forward again. */
  private epoch = 0;
  private abort = new AbortController();
  private stopTicks?: () => void;
  private ticking = false;
  private log: (m: string) => void;
  /** #237: counts consecutive Matrix write failures; dispatch wakes stop while writes are broken. */
  readonly breaker: SendBreaker;
  private lastStallText = new Map<string, string>();
  /** #308: findings already sent in the same state, one deduper for steps and one for worker requests. */
  private stallDeduper = new StallDeduper();
  private requestDeduper = new StallDeduper();
  readonly requests: RequestBook;
  /** A dispatch wake was handed to the lane and its run has not answered it yet: another wake adds nothing. */
  private dispatchWake = false;
  /** The ids the dispatch lane was last told about. */
  private dispatchSeen = new Set<string>();

  constructor(private o: DaemonOptions) {
    this.clock = o.clock ?? systemClock;
    this.log = o.log ?? ((m) => console.error(`[superagent] ${m}`));
    // #237: one wrapper around the Matrix port, so every send (and every tool that posts) feeds the breaker.
    this.breaker = new SendBreaker(o.matrix, { now: () => this.clock(), log: (m) => this.log(m) });
    this.o.matrix = this.breaker.matrix;
    this.cfg = loadConfig(o.configDir);
    this.memory = new Memory(o.memoryDir, this.clock);
    this.memory.init();
    this.memory.onGitError = (m) => this.log(m);
    this.ledger = new Ledger(o.memoryDir, this.clock, { scope: "sa", kinds: loadKinds(o.configDir), peers: leadLedgers(o.configDir, this.cfg.project.name, o.leadMemory, o.memoryDir) });
    this.cursors = cursorState(o.stateDir);
    this.gate = new RunGate({
      intervalMs: () => (this.cfg.project.budget.minIntervalSeconds ?? 600) * 1000,
      now: () => this.clock().getTime(), log: (m) => this.log(m),
    });
    this.spend = new Spend(spendState(o.stateDir), this.clock, o.projectStateDir ? { dir: o.projectStateDir, agent: "superagent" } : undefined, (m) => this.log(m), "superagent");
    this.threadLog = new ThreadLog(o.stateDir);
    this.requests = new RequestBook(o.stateDir);
    // The call log of #130: one line per GitHub call, under the project's state dir, named after this agent.
    this.gh = o.gh ?? new GhCli(o.ghTimeoutMs, undefined, { logPath: join(o.projectStateDir ?? o.stateDir, "gh-calls.jsonl"), agent: "superagent", ...(o.clock ? { now: () => o.clock!() } : {}), github: this.cfg.project.github });
    for (const i of this.memory.instructions()) this.ownerEventIds.add(i.event_id);
    this.ledger.ownerEvents = (id) => this.ownerEventIds.has(id);
    this.ledger.ownerEventLookup = (id) => { const i = this.memory.instructions().find((x) => x.event_id === id); return i ? { thread: i.thread, time: i.time, body: i.body } : undefined; };

    this.book = new ScheduleBook({ memory: this.memory, clock: this.clock, agent: "superagent", cfg: () => this.cfg, repos: () => this.cfg.project.repositories, onChange: () => this.applyJobs(), log: this.log });
    const gateRunner = o.gateRunner ?? makeGateRunner(o.configDir, this.gh, {
      members: this.cfg.project.github.members, verdictAuthors: (repo: string) => trustedVerdictAuthors(this.cfg.project.github, hasOwnerToken(repo.split("/")[0])), mergeAudit: mergeAuditReader(join(o.projectStateDir ?? o.stateDir, "merge-audit.jsonl")), memory: this.memory, clock: this.clock, scratchRoot: join(o.stateDir, "gate-scratch"),
      // #297: a PR whose step carries an owner hold is not "mergeable now", whatever the checks and the verdict say. The
      // superagent's ledger holds every lead's steps as peers, so the holds are read here.
      // #320: the patrol skips an issue held by a waiting / needs_owner / parked step of a lead's ledger.
      issueSteps: () => stepsByIssue([this.ledger as any, ...this.ledger.peers()] as any, this.clock()),
      heldPrs: () => new Map(this.ledger.peers().flatMap((v) => v.steps()).filter((x) => x.hold).map((x) => {
        const key = x.handle?.repo && typeof x.handle.pr === "number" ? `${x.handle.repo}#${x.handle.pr}` : x.done_when.type === "pr_merged" ? `${x.done_when.repo}#${x.done_when.pr}` : "";
        return [key, x.hold!.text] as [string, string];
      }).filter(([k]) => !!k)),
      limits: () => ({ timeoutMs: this.cfg.project.schedules.scriptTimeoutSeconds * 1000, maxBytes: this.cfg.project.schedules.scriptOutputBytes }),
      log: (line) => this.memory.append(`log/${dateOf(this.clock())}/scripts.md`, line + "\n"),
    });
    this.world = { gh: this.gh, packages: o.packages ?? new HttpRegistry(), gate: gateExitCode(gateRunner), ...(o.workers ? { workerAlive: workerAliveFrom(o.workers, this.clock) } : {}) };
    // The provider is chosen per run: the peak-price clock decides between the configured providers (2026-12-07), and a
    // spec naming only the model is answered by whichever one is off-peak now.
    // One resolver for the agent and for every subagent: a role that names an exhausted provider is routed to the chosen
    // one instead of failing (see `resolveWithPlan`).
    const resolve = o.resolveModel ?? ((spec: string) => resolveWithPlan(spec, { ...this.cfg.project, ...(this.usableAgain.length ? { usableAgain: this.usableAgain } : {}) } as any, this.clock()));

    const self = this;
    this.subagents = new SubagentRunner({
      // Read at each start: a role added to the configuration is found without a restart.
      get cfg() { return self.cfg; }, memory: this.memory, ledger: this.ledger, gh: this.gh, reader: this.gh, clock: this.clock, spend: this.spend,
      agent: "superagent", cacheLog: cacheLogger(join(this.o.stateDir, "cache-calls.jsonl"), "superagent"),
      resolveModel: resolve, streamFn: o.streamFn, log: this.log,
      // A subagent that says nothing for this long is abandoned and its budget slot released (#109). The worker's turn
      // watchdog uses the same ten minutes; a subagent's one job is smaller, so it gets a little longer.
      subagentStallMs: 15 * 60_000,
      deliver: (thread, item, lane) => this.lanes.dispatch(lane ?? (thread ? `thread:${thread}` : "job:system"), item),
      // An errand subagent asks a lead and reads the answer: the same Matrix the daemon uses, and the room log it keeps.
      matrix: { send: (m) => o.matrix.send(m), getMessage: (r, e) => o.matrix.getMessage(r, e) },
      roomLog: (roomId, limit) => this.threadLog.read(`room:${roomId}`, undefined, limit),
    });
    const deps: SessionDeps = {
      getConfig: () => this.cfg, memory: this.memory, ledger: this.ledger, gh: this.gh, packages: this.world.packages, matrix: o.matrix, threadLog: this.threadLog,
      cursors: this.cursors, subagents: this.subagents, schedules: this.book, guard: new SendGuard({ clock: this.clock }), workers: o.workers && this.recordGrants(o.workers), requests: this.requests, wakeDispatch: (reason) => this.wakeDispatch(reason), dispatchState: () => this.dispatchState(), stateDir: o.stateDir, clock: this.clock, spend: this.spend,
      resolveModel: resolve, streamFn: o.streamFn, log: this.log,
      // The portfolio is the leads' ledgers: a superagent that sees only its own queue can only relay.
      portfolio: () => this.ledger.peers(), onHandled: (items) => { this.settleWake(items); this.markHandled(items); }, onFailed: (items, error) => { this.settleWake(items); this.markFailed(items, error); }, signal: this.abort.signal,
    };
    this.lanes = makeLanes(deps, true); // one superagent run at a time: one mind, no parallel conversations
    this.scheduler = new Scheduler({
      memory: this.memory, state: jobState(o.stateDir), clock: this.clock, timezone: () => this.cfg.project.timezone, runGate: gateRunner, log: this.log,
      busy: (id) => this.lanes.isBusy(`job:${id}`) || this.subagents.runningFor(`job:${id}`),
      start: ({ job, text }) => {
        const r = this.gatedWake("schedule", () => this.lanes.dispatch(`job:${job.id}`, { kind: "gate", text }));
        if (r !== "started") this.log(`schedule ${job.id}: ${r} by the run gate`);
      },
      // The raw output goes to the subagent; its result comes back to the job's lane as an event.
      startSubagent: ({ job, text }) => this.subagents.start({ role: job.subagent!, task: text, parentRun: `job:${job.id}`, lane: `job:${job.id}` }),
    });
    for (const p of scheduleProblems(this.cfg)) this.log(`ERROR ${p}`);
    this.applyJobs();
  }

  private jobs(): Job[] {
    const c = this.cfg;
    // Only the jobs this program owns; a lead's jobs are that lead's program's. The agent's own come after the configuration's, which win on a clash.
    const mine: ScheduleJob[] = [...c.schedules.filter((s) => s.owner === "superagent"), ...this.book.active().filter((j) => !c.schedules.some((s) => s.id === j.id))];
    const gates: Job[] = mine.map((s) => ({ id: s.id, schedule: s.schedule, gate: s.gate, prepare: s.prepare, subagent: s.subagent, owner: s.owner, prompt: s.prompt, report: s.report }));
    return [
      ...gates,
      { id: "stall-check", schedule: "*/10 * * * *", prompt: "", report: "on-change", internal: () => this.stallTick() },
      { id: "digest", schedule: c.project.digestCron, prompt: "", report: "on-change", internal: () => this.digest() },
      { id: "scratch-cleanup", schedule: "17 3 * * *", prompt: "", report: "on-change", internal: async () => { cleanupScratch(this.o.stateDir, this.clock()); } },
    ];
  }

  private applyJobs(): void {
    this.scheduler.setJobs(this.jobs());
  }

  /** Re-read the configuration; when it changed, new schedules apply. Runs keep the config they started with. */
  reloadConfig(): boolean {
    const next = loadConfig(this.o.configDir);
    if (next.fingerprint === this.cfg.fingerprint) return false;
    this.cfg = next;
    this.ledger.kinds = loadKinds(this.o.configDir);
    for (const p of scheduleProblems(next)) this.log(`ERROR ${p}`);
    this.applyJobs();
    this.log(`configuration changed (rules ${next.rulesHash.slice(0, 12)}): schedules reloaded`);
    return true;
  }

  // ---- Matrix in -------------------------------------------------------------

  async handleMention(m: Mention): Promise<void> {
    if (m.eventId && (this.dispatched.has(m.eventId) || this.retries.has(m.eventId))) return; // already with a run, or waiting for a retry
    const entry = { cursor: m.cursor, eventId: m.eventId, done: false };
    this.pending.push(entry);
    await this.process(m, entry);
  }

  /** Read and dispatch one mention. A failure leaves the entry pending (so the cursor cannot pass it) and schedules a retry. */
  private async process(m: Mention, entry: { cursor: string; eventId: string | null; done: boolean }): Promise<void> {
    try {
      const { matrix } = this.cfg.project;
      const rooms = [matrix.ownerRoom, ...workRoomsOf(this.cfg)];
      // A room of two (a DM, or #sir once only the owner and the superagent are in it): every message from the other
      // member wakes it, mention or not. An owner's message there is an instruction; a lead's is data.
      const dm = m.kind === "dm";
      if (!m.eventId || m.kind === "invite" || (!dm && !rooms.includes(m.roomId)) || this.cursors.value.handled.includes(m.eventId)) return this.finish(entry);
      const fromOwner = m.senderId === matrix.ownerId;
      if (dm && !fromOwner && !this.isLead(m.senderId)) { this.log(`dropped ${m.eventId} from ${m.senderId} in a room of two: not a lead`); return this.finish(entry); }
      const msg = await this.o.matrix.getMessage(m.roomId, m.eventId);
      if (msg.body === null) return this.finish(entry);
      const root = m.threadRoot ?? m.eventId;
      // A lead's worker request is not an instruction and starts no conversation: it joins the dispatch queue.
      const request = fromOwner ? undefined : parseRequest(msg.body);
      if (request) return await this.acceptRequest(m, request, entry);
      const cancel = fromOwner ? undefined : parseCancel(msg.body);
      if (cancel) return await this.cancelRequest(m, cancel, entry);
      // Only the owner instructs. In the owner's room the leads are heard too (a result, a question, an upstream matter that
      // mentions the superagent): their messages are data on a thread lane, never an instruction. Nobody else is.
      if (m.roomId === matrix.ownerRoom && !fromOwner && !this.isLead(m.senderId)) { this.log(`dropped ${m.eventId} from ${m.senderId}: not the owner or a lead`); return this.finish(entry); }
      const logEntry = { eventId: m.eventId, senderId: m.senderId, timestampMs: m.timestampMs, body: msg.body, from: fromOwner ? ("owner" as const) : ("other" as const), ...(m.threadRoot && m.threadRoot !== m.eventId ? { thread: m.threadRoot } : {}) };
      this.threadLog.add(root, logEntry);
      this.threadLog.add(`room:${m.roomId}`, logEntry);
      // No model run for what asks nothing of the superagent: a lead's acknowledgement, and a lead's message to the owner (a
      // result or a question the owner reads in #sir: the superagent does not say it again). Both stay in the thread's log.
      // The exception is a lead's report posted at the top level of the owner's room: the superagent is woken to check it
      // before it stands (the prompt says what to compare), and says nothing when it is right.
      // Past the daily ceiling the program answers the owner and stops starting runs for colleagues: the work they report
      // is already on record, and the ceiling exists to stop the spend, not to decorate the log (issue #60).
      const overCeiling = this.spend.refusal(this.cfg.project.budget.dailyCost, this.cfg.project.budget.projectDailyCost);
      if (overCeiling && !fromOwner && !parseRequest(msg.body)?.lead) {
        this.log(`no run for ${m.eventId}: ${overCeiling.message}; the message stays in the log`);
        this.cursors.value.handled.push(m.eventId);
        return this.finish(entry);
      }
      if (!fromOwner && this.isLead(m.senderId)) {
        // A lead that writes a request in prose ("p447.2 worker request: agy, priority 4") is waiting for an answer that
        // no queue ever holds: the tool's header is what makes a request, and a message without it is chat (issue #85:
        // one of the two "lost" requests was exactly this, and it was dropped with a log line nobody reads).
        if (/worker request|worker_request/i.test(msg.body) && !m.threadRoot) {
          const hint = `This is not a worker request: a request is the message the worker_request tool posts (its first line is "${REQUEST_HEADER}", then lead/kind/repo/step/priority). Call worker_request and this lane will answer it. Nothing was queued from this message.`;
          this.log(`prose request ${m.eventId} from ${m.senderId}: answered with the tool's format`);
          try { await this.o.matrix.send({ roomId: m.roomId, threadRoot: m.eventId, body: hint, mentions: [m.senderId] }); } catch (e) { this.log(`prose request ${m.eventId}: the answer could not be sent (${(e as Error).message})`); }
          this.cursors.value.handled.push(m.eventId);
          return this.finish(entry);
        }
        const report = m.roomId === matrix.ownerRoom && !m.threadRoot && leadingMentions(msg.body).includes(matrix.ownerId);
        const quiet = isAcknowledgement(msg.body) ? "an acknowledgement" : report ? "" : leadingMentions(msg.body).includes(matrix.ownerId) ? "a message to the owner" : "";
        if (quiet) {
          this.log(`no run for ${m.eventId} from ${m.senderId}: ${quiet}`);
          this.cursors.value.handled.push(m.eventId);
          return this.finish(entry);
        }
      }
      if (fromOwner && (m.roomId === matrix.ownerRoom || dm)) {
        // The owner asks the same thing again when an answer has not arrived yet (or was missed): if the identical
        // question was already answered in this room, no run is started and the program says so in the log, instead of
        // producing a second, third and fourth reply.
        const norm = (t: string | null) => (t ?? "").replace(/\s+/g, " ").trim();
        const recent = this.threadLog.read(`room:${m.roomId}`, undefined, 200);
        const earlier = recent.find((e) => e.from === "owner" && e.eventId !== m.eventId && norm(e.body) === norm(msg.body)
          && e.timestampMs >= m.timestampMs - DUPLICATE_QUESTION_MS && e.timestampMs <= m.timestampMs);
        if (earlier && recent.some((e) => e.from === "agent" && e.timestampMs > earlier.timestampMs)) {
          this.log(`no run for ${m.eventId}: the same question as ${earlier.eventId} was already answered`);
          this.cursors.value.handled.push(m.eventId);
          return this.finish(entry);
        }
        this.ownerEventIds.add(m.eventId);
        // The feed replays what a crash interrupted: the same event must not be recorded twice (two lines read as two
        // instructions in the file, even though `instructions()` keeps the latest).
        if (!this.memory.instructions().some((i) => i.event_id === m.eventId)) {
          this.memory.appendJsonl("instructions.jsonl", { event_id: m.eventId, time: new Date(m.timestampMs).toISOString(), thread: root, body: msg.body, status: "open" });
          // #207 E: publish the owner's own event so a lead can read it and confirm with it without the relay being the
          // only record (the owner may write in #sir, where the lead is not present).
          try { appendSharedOwnerEvent(this.o.projectStateDir ?? this.o.stateDir, { event_id: m.eventId, time: new Date(m.timestampMs).toISOString(), thread: root, room: m.roomId, body: msg.body }); } catch { /* best effort */ }
          // #216: a replacing instruction records the link and withdraws the open steps planned from the replaced one.
          try {
            const sup = applySupersedingInstruction({ memory: this.memory, ledger: this.ledger, actor: "superagent", instruction: { event_id: m.eventId, time: new Date(m.timestampMs).toISOString(), thread: root, body: msg.body ?? "" } });
            if (sup.superseded) this.log(`instruction ${m.eventId} supersedes ${sup.superseded}: dropped ${sup.dropped.join(", ") || "no step"}`);
          } catch (e) { this.log(`supersede check: ${(e as Error).message}`); }
        }
      }
      this.dispatched.add(m.eventId);
      this.retries.delete(m.eventId);
      // The owner's message goes to the front: a stream of colleague reports must never queue it behind them.
      const lane = `thread:${root}`;
      const item = { kind: fromOwner ? "owner" as const : "other" as const, text: msg.body, eventId: m.eventId, senderId: m.senderId, roomId: m.roomId, ...(dm ? { dm: true } : {}), thread: root, receivedMs: m.receivedMs };
      // A colleague's report is read together with the next one: one run per report turned into a constant stream of
      // checks (a lead reports a merge, a worker answers, a slot is recycled …). The wait is short, and the owner's
      // messages are never held.
      // A question is never held: the colleague is waiting for it.
      // The gate first: an agent's message is program-to-program traffic and waits out the interval with everything else — a
      // question from a colleague included, because a colleague is not a person waiting at a keyboard and ten minutes is a
      // fine answer time (#126, #127). Only the owner's own message skips the gate.
      const asking = /\?/.test(msg.body);
      if (!fromOwner) {
        const held = this.gate.delay() > 0;
        if (held) {
          this.gate.hold(lane, item, (batch) => {
            const text = ["Several things arrived while the run interval was in effect; read them together.", ...batch.filter((h) => (h.item as { text?: string } | undefined)?.text).map((h) => `- ${h.lane} ${(h.item as { senderId?: string }).senderId ?? ""}:\n${String((h.item as { text?: string }).text ?? "")}`)].join("\n");
            const lane2 = "job:batch";
            if (this.lanes.dispatch(lane2, { kind: "batch", text, senderId: "program" } as never, { urgent: false }) === "started") { this.lastRunAt.set(lane2, this.clock().getTime()); this.gate.noteStart(); }
          });
          this.cursors.value.handled.push(m.eventId);
          return this.finish(entry);
        }
      }
      const wait = fromOwner || asking ? 0 : this.coalesceFor(lane);
      if (wait > 0) {
        this.log(`mention ${m.eventId}: held ${Math.round(wait / 1000)}s to read it with the next report`);
        setTimeout(() => { if (this.lanes.dispatch(lane, item, { urgent: false }) === "started") this.lastRunAt.set(lane, this.clock().getTime()); }, wait);
        this.cursors.value.handled.push(m.eventId);
        return this.finish(entry);
      }
      if (this.lanes.dispatch(lane, item, { urgent: fromOwner }) === "started") { this.lastRunAt.set(lane, this.clock().getTime()); this.gate.noteStart(); }
    } catch (e) {
      // Still pending: the cursor does not move past it, and it is tried again with a growing delay.
      // (After a restart the persisted cursor is before it, so the feed returns it again.)
      if (!m.eventId) return this.finish(entry);
      this.dispatched.delete(m.eventId);
      const prev = this.retries.get(m.eventId);
      const attempts = (prev?.attempts ?? 0) + 1;
      const delay = Math.min(RETRY_BASE_MS * 2 ** (attempts - 1), RETRY_MAX_MS);
      this.retries.set(m.eventId, { m, entry, attempts, due: this.clock().getTime() + delay, reported: prev?.reported ?? false });
      this.log(`mention ${m.eventId}: ${(e as Error).message} (attempt ${attempts}, retry in ${Math.round(delay / 1000)}s)`);
      if (attempts >= RETRY_REPORT_AFTER && !prev?.reported) {
        this.retries.get(m.eventId)!.reported = true;
        await this.reportStuck(m, attempts, (e as Error).message);
      }
    }
  }

  /** Whether a Matrix id is a lead of this project: by the namespace, or by a configured account. */
  private isLead(senderId: string): boolean {
    return agentKind(senderId) === "lead" || Object.values(this.cfg.leads).some((l) => (l.accountId ?? leadUserId(this.cfg.project, l)) === senderId);
  }

  /**
   * A lead withdraws a request it posted (its step was dropped, or another carrier took the work). The program closes it
   * in the queue and answers in the request's thread, without a model run: a closed request can never be started, so the
   * dropped step can no longer start a worker at the lane's next look. A request a worker already serves is not withdrawn.
   */
  /**
   * A run that never returns holds its lane for ever: every later message to that thread is queued behind a run that will
   * not look again, and a scheduled job is skipped with "previous run still going" (kache-watch did, twice, on
   * 2026-12-03). A lane older than `LANE_STUCK_MS` is given back and the owner is told once; the hung run is left to
   * finish or die, and nothing waits for it.
   */
  private async freeStuckLanes(): Promise<void> {
    const now = this.clock().getTime();
    for (const { lane, since } of this.lanes.stuck(now, LANE_STUCK_MS)) {
      if (!this.lanes.abandon(lane, `no result for ${Math.round((now - since) / 60_000)} minutes`)) continue;
      const mins = Math.round((now - since) / 60_000);
      this.log(`lane ${lane}: freed after ${mins} minutes without a result`);
      try {
        await this.o.matrix.send({ roomId: this.cfg.project.matrix.ownerRoom, body: `${lane.startsWith("thread:") ? "A thread" : `The job ${lane.slice(4)}`} was stuck for ${mins} minutes (a run never returned); I gave the lane back so a new message is answered. Whatever was in it may still finish in the background.`, mentions: [this.cfg.project.matrix.ownerId] });
      } catch (e) { this.log(`lane ${lane}: could not tell the owner (${(e as Error).message})`); }
    }
  }

  /** Runs started per lane: a colleague's message waits until the lane has been quiet for a moment. */
  private lastRunAt = new Map<string, number>();

  /** How long to hold a colleague's message: until `COALESCE_MS` after this lane's last run started. */
  private coalesceFor(lane: string): number {
    const last = this.lastRunAt.get(lane) ?? 0;
    const wait = last + COALESCE_MS - this.clock().getTime();
    return wait > 0 ? wait : 0;
  }

  private async cancelRequest(m: Mention, c: NonNullable<ReturnType<typeof parseCancel>>, entry: { done: boolean }): Promise<void> {
    const lead = this.cfg.leads[c.lead];
    const account = lead && (lead.accountId ?? leadUserId(this.cfg.project, lead));
    if (!lead || (account && account !== m.senderId)) {
      this.log(`worker cancel ${m.eventId}: ignored, not from lead ${c.lead}`);
      return this.finish(entry);
    }
    const r = this.requests.get(c.request);
    let running = new Set<string>();
    try {
      const list = (await this.o.workers?.list()) ?? "";
      for (const line of list.split("\n")) { const [name, , state] = line.split("\t"); if (name && state === "running") running.add(name); }
    } catch { /* the dispatcher is not reachable: assume nothing runs */ }
    const served = r?.closed?.worker && running.has(r.closed.worker);
    const text = !r ? `nothing to withdraw: request ${c.request} is not in the queue (never recorded, or already gone)`
      : served ? `request ${c.request} is already served by worker ${r.closed!.worker}: end that worker instead (ask the superagent with needs "action"), then the work can be re-planned`
      : r.closed ? `request ${c.request} was already answered (${r.closed.outcome}): nothing to withdraw`
      : `request ${c.request} withdrawn${c.reason ? ` (${c.reason})` : ""}: no worker will start for it.`;
    if (r && !r.closed && !served) this.requests.close(r.id, "cancelled", `withdrawn by the lead${c.reason ? `: ${c.reason}` : ""}`, this.clock());
    try {
      await this.o.matrix.send({ roomId: r?.room ?? m.roomId, threadRoot: r?.id ?? m.eventId!, body: formatAnswer(c.request, "refused", text), mentions: [m.senderId] });
    } catch (e) { this.log(`worker cancel ${m.eventId}: the answer could not be sent (${(e as Error).message})`); }
    this.cursors.value.handled.push(m.eventId!);
    return this.finish(entry);
  }

  /**
   * A worker request from a lead, posted in `#sir`. Soft checks (Koushi's wake filter is the hard boundary): the lead
   * exists, and when it runs as its own account, the message is from that account. The request is queued by its event
   * id, so a replayed feed adds nothing, and the dispatch lane wakes.
   */
  private async acceptRequest(m: Mention, r: NonNullable<ReturnType<typeof parseRequest>>, entry: { done: boolean }): Promise<void> {
    const lead = this.cfg.leads[r.lead];
    const account = lead && (lead.accountId ?? leadUserId(this.cfg.project, lead));
    if (!lead || (account && account !== m.senderId)) {
      this.log(`worker request ${m.eventId}: ignored, not from lead ${r.lead}`);
      return this.finish(entry);
    }
    // A request for a step that already has one (unanswered, waiting, or started) is a duplicate: the program answers it
    // itself and it never reaches the model. One step, one request.
    let running = new Set<string>();
    try {
      const list = (await this.o.workers?.list()) ?? "";
      for (const line of list.split("\n")) { const [name, , state] = line.split("\t"); if (name && state === "running") running.add(name); }
    } catch { /* the dispatcher is not reachable: assume nothing runs, so a retry is not refused */ }
    const prior = this.requests.duplicateOf(r.lead, r.step, m.eventId!, r.kind, this.clock().getTime());
    if (prior) {
      const why = prior.closed?.outcome === "started" ? "a worker is already started for it" : prior.until ? `it is queued until ${prior.until}` : "it is still open";
      const text = `duplicate of request ${prior.id} (lead ${r.lead}, step ${r.step}): ${why}. Do not resend: follow the existing worker or wait for the answer.`;
      this.requests.add({ ...r, id: m.eventId!, sender: m.senderId, room: m.roomId, at: new Date(m.timestampMs).toISOString() });
      this.requests.close(m.eventId!, "refused", text, this.clock());
      try {
        await this.o.matrix.send({ roomId: m.roomId, threadRoot: m.eventId!, body: formatAnswer(m.eventId!, "refused", text), mentions: [m.senderId] });
      } catch (e) { this.log(`duplicate request ${m.eventId}: the answer could not be sent (${(e as Error).message})`); }
      this.cursors.value.handled.push(m.eventId!);
      return this.finish(entry);
    }
    this.requests.add({ ...r, id: m.eventId!, sender: m.senderId, room: m.roomId, at: new Date(m.timestampMs).toISOString() });
    this.cursors.value.handled.push(m.eventId!);
    this.finish(entry);
    // The plain cases are the program's (#121): a free slot for a matching kind, and the request's own brief, need no model
    // judgement. Only a request the program cannot place cleanly wakes the dispatch lane, which is where the tokens went.
    if (await this.grantPlain(m.eventId!, { ...r, sender: m.senderId, room: m.roomId })) return;
    this.wakeDispatch("a worker request arrived");
  }

  /**
   * Wake the dispatch lane. One wake at a time: while a wake is with the lane and has not been answered, another adds
   * nothing (the run takes every pending request at once and reads the queue again with `dispatch_pending`).
   */
  /**
   * Grant a request that needs no choice (#121): its kind exists, a slot is free, and the dispatcher accepts the spawn. The
   * answer is the same one the lane would write (`started`), so the lead cannot tell the difference — and no model ran.
   * A refusal is left to the lane: a refused spawn usually needs a decision (another machine, a different kind), and the
   * refusal text is what the model reads.
   */
  /**
   * #269: the slots a request can use, each with the kind that owns it. A request that names a kind of `dispatch.toml` gets
   * that kind's slots. A family (`pi` + `model: gpt`, `claude-opus`) gets the slots of every kind of the family, except the
   * kinds whose `family_use` keeps them out: `none` always, `reviews` unless the request is a review, and then they come first.
   * The kind goes with the slot, because the dispatcher refuses a slot under another kind's name (`slot_kind_mismatch`).
   */
  /**
   * #290: the machines a request's brief names ("evo slot only"). A slot on another host cannot do the work the request
   * describes (no route to the cluster, no key), so those slots are not candidates.
   */
  hostsNamed(brief: string): string[] {
    const b = String(brief ?? "").toLowerCase();
    // #296: only a host that **has slots** can restrict placement, and only when the brief asks for that host explicitly
    // ("evo slot only", "on evo", "minisforum only"). A mention of a destination the workers reach over ssh (evo2, which has no
    // agent slot by design) is not a placement constraint.
    const withSlots = new Set<string>();
    for (const k of Object.values(this.cfg.dispatchKinds)) for (const slot of k.slots) withSlots.add(this.machineOfSlot(slot));
    const out: string[] = [];
    for (const h of withSlots) {
      const named = new RegExp(`(^|[^a-z0-9])${h}([^a-z0-9]|$)`).test(b);
      // #310: only "slot only" or "slot on <host>" — a generic rule ("On any mac-wN slot do not run ps", "(4 on a mac
      // slot)") is not a placement request; matching "<host> … slot" there took a family request off every other host.
      const explicit = new RegExp(`(^|[^a-z0-9])${h}(\\s+slot)?\\s+only\\b|slot\\s+on\\s+${h}\\b`).test(b);
      if (named && explicit) out.push(h);
    }
    return out;
  }

  /** The machine a slot runs on, from its name (`evo-w4`, `minisforum-w13`, `mac-w9`). */
  machineOfSlot(slot: string): string {
    return slot.replace(/-w\d+$/, "");
  }

  slotsFor(r: { kind: string; model?: string; brief?: string }, review = false): { slot: string; kind: string }[] {
    const direct = this.cfg.dispatchKinds[r.kind]?.slots;
    if (direct?.length) return direct.map((slot) => ({ slot, kind: r.kind }));
    const wanted = modelFamilyOfHint(r.model) ?? modelFamily(r.kind);
    const first: { slot: string; kind: string }[] = [];
    const rest: { slot: string; kind: string }[] = [];
    for (const [kind, k] of Object.entries(this.cfg.dispatchKinds)) {
      if (modelFamily(kind) !== wanted || k.familyUse === "none" || (k.familyUse === "reviews" && !review)) continue;
      const to = k.familyUse === "reviews" ? first : rest;
      for (const slot of k.slots) to.push({ slot, kind });
    }
    return [...first, ...rest];
  }

  /** Whether a request is a review: its brief, the details file when it can be read, and the step it serves. */
  private isReview(r: { lead: string; step?: string; brief: string; details?: string }): boolean {
    let text = r.brief;
    if (r.details) { try { text = readFileSync(r.details, "utf8") || r.brief; } catch { /* on another host: the brief decides */ } }
    let step: { kind?: string; done_when?: { type?: string } } | undefined;
    try { step = this.ledger.peerViews().find((v) => v.scope === `lead:${r.lead}`)?.step(r.step ?? "") as typeof step; } catch { /* no ledger view: the text decides */ }
    return reviewOnly(`${r.brief}\n${text}`, { kind: step?.kind, doneWhen: step?.done_when?.type, brief: r.brief });
  }

  private async grantPlain(id: string, r: { lead: string; kind: string; repo: string; model?: string; step?: string; priority: number; brief: string; details?: string; sender: string; room?: string }): Promise<boolean> {
    if (!this.o.workers || !r.step) return false;
    // The slot is the program's choice too: the first idle one of this kind. When the table cannot say (or no slot is free),
    // the lane decides — that is the case where a model is worth a run.
    let table: string;
    try { table = await this.o.workers.list(); } catch (e) { this.log(`plain grant for ${id}: the worker table is unreadable (${(e as Error).message.slice(0, 80)})`); return false; }
    // #151: an implementation request bound to an issue the owner has not marked `ai-ready` is refused here, before a slot
    // is spent on a worker whose own AGENTS.md forbids the work (it ended with zero lines on 2026-12-13 and 2026-12-15).
    const briefText = (() => {
      if (r.details) { try { return readFileSync(r.details, "utf8") || r.brief; } catch { /* the path is on another host: check the brief */ } }
      return r.brief;
    })();
    let target: { repo?: string; n: number } | undefined;
    let step: { kind?: string; done_when?: { type?: string }; handle?: Record<string, string | number | string[]> } | undefined;
    let stepState: string | undefined;
    try {
      const view = this.ledger.peerViews().find((v) => v.scope === `lead:${r.lead}`);
      const raw = view?.step(r.step ?? "");
      step = raw;
      stepState = raw?.state;
      const h = step?.handle;
      if (h && typeof h.issue === "number") target = { ...(typeof h.repo === "string" ? { repo: h.repo } : {}), n: h.issue };
    } catch { /* the Closes lines still carry the target */ }
    // #224: a step that is done or dropped takes no worker. The request was posted before the drop (p833.4 was dropped at
    // 15:52 and started at 15:53) and opened a PR for work the lead had already called off.
    if (stepState === "done" || stepState === "dropped") {
      const why = `refused: step ${r.step} of lead ${r.lead} is ${stepState}: no worker starts for a step that is closed. The request was not started; ask the lead to plan the work again if it is still wanted (a new step, and a new request).`;
      this.requests.close(id, "cancelled", why, this.clock());
      this.log(`plain grant ${id} cancelled: ${r.lead} ${r.step} is ${stepState}`);
      try {
        await this.o.matrix.send({ roomId: r.room ?? this.cfg.project.matrix.ownerRoom, threadRoot: id, body: formatAnswer(id, "refused", why), mentions: [r.sender] });
        this.cursors.value.handled.push(id);
      } catch (e) { this.log(`plain grant ${id}: the cancel could not be sent (${(e as Error).message})`); }
      return true;
    }
    const missing = reviewOnly(`${r.brief}\n${briefText}`, { kind: step?.kind, doneWhen: step?.done_when?.type, brief: r.brief }) ? [] : await missingAiReady(this.gh, r.repo, briefText, target);
    if (missing.length) {
      const why = aiReadyRefusal(missing);
      this.requests.close(id, "refused", why, this.clock());
      this.log(`plain grant ${id} refused: ${missing.map((m) => `${m.repo}#${m.n}`).join(", ")} not ai-ready`);
      try {
        await this.o.matrix.send({ roomId: r.room ?? this.cfg.project.matrix.ownerRoom, threadRoot: id, body: formatAnswer(id, "refused", why), mentions: [r.sender] });
        this.cursors.value.handled.push(id);
      } catch (e) { this.log(`plain grant ${id}: the refusal could not be sent (${(e as Error).message})`); }
      return true;
    }
    // #177: the slots come from the kind in `dispatch.toml` (the same list the dispatcher starts), and the worker table only
    // says which of them is busy. Picking the first non-running line of the kind in the table used to name a slot that no
    // kind owns — an old worker's slot, or one only `machines.toml` listed — and the dispatcher refused it `[unknown_slot]`.
    const familyAll = this.slotsFor(r, this.isReview(r));
    // #290: a brief that names a host restricts the candidates to that host; when none is free the request waits for the lane.
    const hosts = this.hostsNamed(`${r.brief}\n${briefText}`);
    const family = hosts.length ? familyAll.filter((x) => hosts.includes(this.machineOfSlot(x.slot))) : familyAll;
    if (!family.length) {
      if (hosts.length) this.log(`plain grant ${id} left to the lane: the request names ${hosts.join(", ")}, and no slot of that host serves ${r.kind}`);
      return false;
    }
    const running = new Set(table.split("\n").map((l) => l.split("\t")).filter((c) => c.length > 2 && c[2] === "running").map((c) => c[0]));
    const pick = family.find((s) => !running.has(s.slot));
    if (!pick) return false;
    let text: string;
    try { text = await this.o.workers.spawn({ kind: pick.kind, slot: pick.slot, repos: r.repo ? [r.repo] : undefined, lead: r.lead, step: r.step, brief: r.details ?? r.brief }); }
    catch (e) { this.log(`plain grant for ${id} left to the lane: ${(e as Error).message.slice(0, 160)}`); return false; }
    if (!/^started\b|^granted\b/i.test(text)) { this.log(`plain grant for ${id} left to the lane: ${text.slice(0, 160)}`); return false; }
    const worker = /(?:started|granted)[^\n]*?\b([a-z]+-w\d+)\b/i.exec(text)?.[1] ?? "";
    this.requests.close(id, "started", text.slice(0, 500), this.clock(), worker || undefined);
    try {
      await this.o.matrix.send({ roomId: r.room ?? this.cfg.project.matrix.ownerRoom, threadRoot: id, body: formatAnswer(id, "started", text.slice(0, 500)), mentions: [r.sender] });
      this.cursors.value.handled.push(id);
    } catch (e) { this.log(`plain grant ${id}: the answer could not be sent (${(e as Error).message})`); }
    this.log(`plain grant ${id}: ${pick.kind} for ${r.lead} ${r.step} started without a model run`);
    return true;
  }

  /**
   * #269: the queue stands still while slots are free because a "look again at 07:05" from a previous run is treated as a
   * fact. It is not: a free slot of the request's family makes the request startable now. The sweep clears those times and
   * starts what it can, without a model run.
   */
  async sweepRequests(): Promise<number> {
    if (!this.o.workers) return 0;
    let table: string;
    try { table = await this.o.workers.list(); } catch { return 0; }
    const running = new Set(table.split("\n").map((l) => l.split("\t")).filter((c) => c.length > 2 && c[2] === "running").map((c) => c[0]));
    const pending = this.requests.pending();
    if (!pending.length) return 0;
    let cleared = 0;
    // #310: `pending` is in priority-then-age order, and every request that may use a free slot competes in that one
    // order: a family request (a free kind of the family within `family_use`) against the exact-kind ones. Every free slot
    // is filled in this order (the running set is refreshed after a start, so one slot is not given twice).
    for (const r of pending) {
      const free = this.slotsFor(r, this.isReview(r)).map((s) => s.slot).filter((s) => !running.has(s));
      if (!free.length) continue;
      if (r.until && Date.parse(r.until) > this.clock().getTime()) {
        // A slot of this family is free: the earlier wait was about the table as it was, and the table changed.
        this.requests.clearWait(r.id);
        cleared++;
        this.log(`dispatch sweep: ${r.id} (${r.kind}${r.model ? `/${r.model}` : ""}) is startable now: ${free.slice(0, 3).join(", ")} free`);
      }
      if (await this.grantPlain(r.id, { lead: r.lead, kind: r.kind, ...(r.model ? { model: r.model } : {}), repo: r.repo, ...(r.step ? { step: r.step } : {}), priority: r.priority, brief: r.brief, ...(r.details ? { details: r.details } : {}), sender: r.sender, ...(r.room ? { room: r.room } : {}) })) {
        cleared++;
        try {
          table = await this.o.workers.list();
          for (const c of table.split("\n").map((l) => l.split("\t")).filter((c) => c.length > 2 && c[2] === "running")) running.add(c[0]);
        } catch { /* the table cannot be read now: the next sweep sees the start */ }
      }
    }
    return cleared;
  }

  /** When the dispatch lane last started a run, and how many requests it left behind: what "stuck" looks like from outside. */
  dispatchState(): { lastRunAt?: string; pending: number } {
    return { ...(this.lastDispatchRunAt ? { lastRunAt: this.lastDispatchRunAt } : {}), pending: this.requests.pending().length };
  }

  /**
   * A program wake (not the owner's): the stage narrows it and the interval spaces it (#126). A held wake is sent when the
   * interval allows it, batched with anything else held by then.
   */
  private gatedWake(kind: WakeKind, run: () => unknown): "started" | "held" | "suppressed" {
    const st = stage(this.spend.cost, this.cfg.project.budget.dailyCost);
    const trickle = (this.cfg.project.budget.trickleSeconds ?? 3600) * 1000;
    if (!trickleAllowed(kind, st, this.gate.sinceProgram(), trickle)) {
      this.log(`wake ${kind}: suppressed at stage ${st} ($${this.spend.cost.toFixed(2)} of $${this.cfg.project.budget.dailyCost.toFixed(2)} today)`);
      return "suppressed";
    }
    if (st >= 100) this.log(`wake ${kind}: the day's budget is spent; the hourly trickle lets this one through`);
    if (this.gate.delay() > 0) { this.gate.holdWake(kind, () => { this.gate.noteStart(); this.gate.noteProgram(); run(); }); return "held"; }
    this.gate.noteStart();
    this.gate.noteProgram();
    run();
    return "started";
  }

  wakeDispatch(reason: string): Dispatch | "coalesced" | "idle" {
    if (!this.requests.pending().length) return "idle";
    // #237: Matrix writes are failing (a full disk leaves Tuwunel refusing every write until it is restarted). A run now
    // would spend a model run to fail at the same send: wait for the writes to work again.
    if (this.breaker.broken()) { this.log(`dispatch wake skipped (${reason}): Matrix writes are failing; ${this.requests.pending().length} request(s) stay queued`); return "idle"; }
    // A run that has been holding the lane while a request waits is not a reason to stay silent: the oldest unanswered
    // request forces a wake, which lands in the lane's inbox and is read between its steps. Otherwise a lane that is
    // busy for a long time makes every wake "coalesced" and the queue looks stuck (issue #26).
    const oldest = Math.min(...this.requests.pending().map((r) => Date.parse(r.at || "")));
    const stale = Number.isFinite(oldest) && this.clock().getTime() - oldest > 10 * 60_000;
    if (this.dispatchWake && this.lanes.isBusy(DISPATCH_LANE) && !stale) return "coalesced";
    // #269: before spending a run, place what a free slot can take now. This is where a stale "look again at 07:05" used to
    // hold the queue while five slots sat empty.
    void this.sweepRequests().catch((e) => this.log(`dispatch sweep failed: ${(e as Error).message.slice(0, 120)}`));
    if (!this.requests.pending().length) return "idle";
    this.dispatchWake = true;
    this.dispatchSeen = new Set(this.requests.pending().map((r) => r.id));
    const text = `Worker requests are waiting (${reason}). Take them all at once, most urgent first, and answer every one.\n${this.requests.pending().map((r) => describeRequest(r, this.cfg.project.timezone)).join("\n")}`;
    // #180: "lane last started" is a run actually starting, not a wake being attempted while the gate holds it (four
    // timestamps three minutes apart while no lane run had started made the queue look alive).
    const r = this.gatedWake("dispatch", () => {
      const d = this.lanes.dispatch(DISPATCH_LANE, { kind: "dispatch", text });
      if (d === "started") this.lastDispatchRunAt = this.clock().toISOString();
      return d;
    });
    return r === "started" ? "started" : r === "held" ? "queued" : "idle";
  }

  /** A worker ended: waiting requests may now be satisfiable. The entry point of the program's worker events. */
  workerEnded(worker: string, event: "finished" | "died" = "finished"): Dispatch | "coalesced" | "idle" {
    // #269: a free slot is news for the requests that slot can serve; the sweep places them before any model run.
    void this.sweepRequests().catch((e) => this.log(`dispatch sweep after ${worker} ended failed: ${(e as Error).message.slice(0, 120)}`));
    return this.wakeDispatch(`worker ${worker} ${event}`);
  }

  /** A spawn the dispatcher granted is remembered: only such a worker may be reported to a lead as started. */
  private recordGrants(w: WorkerPort): WorkerPort {
    return withGrants(w, (slot, kind) => this.requests.grant(slot, kind));
  }

  /** #269: a worker that ended frees a slot; the requests that slot can serve hear it at once. */
  private onWorkerEnded(): void {
    void this.sweepRequests().catch(() => {});
    this.wakeDispatch("a worker ended and its slot is free");
  }

  private settleWake(items: InboundItem[]): void {
    // The flag is cleared whenever a run ends, whatever kind it was: a wake that was coalesced into another lane's run
    // used to leave it set, and then no later wake could ever reach the lane (issue #54).
    this.dispatchWake = false;
    // A request that came in while a run was going was not in its inbox: wake again for it. Only a request the last
    // wake did not list counts, so a run that fails to answer cannot start itself again and again.
    if (this.requests.pending().some((r) => !r.answeredAt && !this.dispatchSeen.has(r.id))) this.wakeDispatch("a worker request arrived during the last run");
  }

  /** Tell the owner once that a message could not be read. Best effort: the retries go on either way. */
  private async reportStuck(m: Mention, attempts: number, error: string): Promise<void> {
    this.log(`mention ${m.eventId}: still unreadable after ${attempts} attempts, kept pending`);
    try {
      await this.o.matrix.send({ roomId: this.cfg.project.matrix.ownerRoom, body: `I cannot read message ${m.eventId} (${attempts} attempts: ${error.slice(0, 200)}). I keep trying; nothing was dropped.`, mentions: [] });
    } catch { /* the log has it */ }
  }

  /** Retry the mentions whose backoff has passed. Called before every poll; also callable directly. */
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

  private finish(e: { done: boolean }): void {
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

  /**
   * A run ended in an error with these items unanswered. They are failed, not left open: recorded with the error,
   * counted as handled (so a replay does not start them again), and the feed is polled again from the persisted cursor.
   */
  private markFailed(items: InboundItem[], error: string): void {
    const open = new Map(this.memory.instructions().map((i) => [i.event_id, i.status]));
    for (const i of items) {
      if (i.eventId && open.get(i.eventId) === "open") {
        this.memory.appendJsonl("instructions.jsonl", { event_id: i.eventId, status: "failed", note: error.slice(0, 500), time: this.clock().toISOString() });
      }
    }
    this.markHandled(items);
    this.polled = this.cursors.value.feed;
    this.epoch++;
    this.log(`run failed, ${items.length} item(s) marked failed: ${error}`);
  }

  /** The feed cursor moves only over entries every one of which has been handled. */
  private commitFeed(): void {
    while (this.pending[0]?.done) this.cursors.value.feed = this.pending.shift()!.cursor;
    this.cursors.save();
  }

  /** Poll the mention feed until stopped. */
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

  // ---- ledger checks ------------------------------------------------------------

  /** The ten-minute check. Wakes lanes only when there is something to act on. */
  /**
   * #279: one short ssh to the measurement host per tick, for all leads: the queue snapshot is shared in the project
   * state (`bench-queue.json`). No connection while a running job uses all cores (a login session disturbs a full-core
   * measurement): the last reading stands. A failed probe keeps the last good reading and marks it unknown.
   */
  async probeBench(): Promise<void> {
    const b = this.cfg.project.bench;
    if (!b?.host) return;
    const prev = readBenchSnapshot(this.o.projectStateDir);
    if (prev?.ok && prev.cores && Object.values(prev.jobs ?? {}).some((j) => j.state === "running" && (j.cpus ?? 0) >= prev.cores!)) return;
    const now = this.clock();
    const probe = this.o.benchProbe ? await this.o.benchProbe(b.host, now) : await probeBenchHost(b.host, now);
    writeBenchSnapshot(this.o.projectStateDir, mergeBenchProbe(prev, probe, b.host, now));
  }

  async stallTick(): Promise<void> {
    await this.freeStuckLanes();
    await this.probeBench().catch((e) => this.log(`bench probe: ${(e as Error).message.slice(0, 120)}`));
    const rep = await stallCheck(this.ledger, this.world, this.memory, this.cfg.project.stall, this.clock());
    const byLane = new Map<string, string[]>();
    const add = (thread: string | undefined, line: string, lane?: string) => {
      const k = lane ?? (thread ? `thread:${thread}` : "job:system");
      byLane.set(k, [...(byLane.get(k) ?? []), line]);
    };
    const threadOf = (plan: string) => this.ledger.plan(plan)?.thread;
    for (const s of rep.finished) add(threadOf(s.plan), `Step ${s.id} "${s.title}" is done (the program checked it).`);
    for (const s of rep.ready) add(threadOf(s.plan), `Start step ${s.id} of plan ${s.plan}: "${s.title}". ${s.notes}`);
    // #308: a finding already sent in the same state is not sent again before its recheck time ("unanswered for 30
    // minutes" is the same finding at 40 minutes).
    const nowMs = this.clock().getTime();
    for (const s of this.stallDeduper.fresh(rep.stalled, nowMs)) add(s.thread, `STALLED: ${s.detail}`);
    // Requests nobody answered for ten minutes, or left waiting past their time, go to the dispatch lane: that is where they are answered.
    const reqItems = this.requests.stalled(this.clock()).map(({ request: r, why }) => ({ key: `request:${r.id}:${r.until ?? ""}`, detail: `STALLED: worker request ${r.id} of ${r.lead} (${r.kind} for ${r.repo}${r.step ? `, step ${r.step}` : ""}): ${why}` }));
    for (const it of this.requestDeduper.fresh(reqItems, nowMs)) add(undefined, it.detail, DISPATCH_LANE);
    for (const [lane, lines] of byLane) {
      const text = lines.join("\n");
      // The same STALLED text is not re-sent until the observation changes: an idle lane used to get the identical report
      // every ten minutes, each one starting a run that answered the same question again (#56, #59).
      if (this.lastStallText.get(lane) === text) continue;
      this.lastStallText.set(lane, text);
      const stalled = lines.some((l) => l.startsWith("STALLED"));
      if (lane === DISPATCH_LANE) { this.dispatchWake = true; this.dispatchSeen = new Set(this.requests.pending().map((r) => r.id)); }
      this.gatedWake(lane === DISPATCH_LANE ? "dispatch" : stalled ? "stall" : "step", () => this.lanes.dispatch(lane, { kind: lane === DISPATCH_LANE ? "dispatch" : stalled ? "stall" : "step_ready", text: (lane === DISPATCH_LANE ? "The stall check reports worker requests without a proper answer. Answer each now (dispatch_answer), after taking every pending request:\n" : stalled ? "The stall check reports. For each stalled step: act, set waiting with a reason and until, or move it to needs_owner with one question.\n" : "") + text }));
    }
    // A lane with nothing to send this tick (every finding suppressed) forgets its last text, so a finding sent again
    // after its recheck time with the same wording still wakes.
    for (const k of [...this.lastStallText.keys()]) if (!byLane.has(k)) this.lastStallText.delete(k);
  }

  async digest(): Promise<void> {
    const stalled = (await stallCheck(this.ledger, this.world, this.memory, this.cfg.project.stall, this.clock(), { readOnly: true })).stalled;
    const text = buildDigest(this.ledger, this.memory, stalled);
    if (!text) return;
    this.ledger.digestPosted();
    this.gatedWake("digest", () => this.lanes.dispatch("job:digest", { kind: "digest", text: `Post the morning digest to the owner, new top-level message. Say only what changed overnight, what is stalled, what needs the owner.\n\n${text}` }, { skipIfBusy: true }));
  }

  // ---- life cycle ---------------------------------------------------------------

  async start(): Promise<void> {
    this.log(`serving "${this.cfg.project.name}", rules ${this.cfg.rulesHash.slice(0, 12)}`);
    // #304: the startup line names the provider with the stored recoveries honoured (the leads read the same file).
    this.usableAgain = usableAgainFor(this.cfg.project, readHealth(this.o.projectStateDir ?? this.o.stateDir), this.clock());
    this.log(`model: ${providerLabel({ ...this.cfg.project, usableAgain: this.usableAgain })}`);
    // #301: name a missing membership at startup (the owner's room, each lead's work room).
    await this.checkRooms();
    // A GitHub App's installation token, for the organisations that allow no personal token (2026-12-08): primed at
    // startup and refreshed while the program runs.
    const owners = [...new Set(this.cfg.project.repositories.map((r) => r.split("/")[0]))];
    const stop = await primeAppTokens(owners, { log: (m) => this.log(m) }).catch((e) => { this.log(`GitHub App: ${(e as Error).message}`); return () => {}; });
    this.stopAppTokens = stop;
    const missed = await this.scheduler.catchUp();
    if (missed.length) this.log(`caught up jobs: ${missed.join(", ")}`);
    this.stopTicks = (this.o.interval ?? ((fn, ms) => { const t = setInterval(fn, ms); return () => clearInterval(t); }))(() => { void this.tickSafe(); }, 30_000);
    void this.feedLoop();
  }

  /** #301: the superagent must be a member of the owner's room (its questions and reports) and of each lead's work room. */
  private async checkRooms(): Promise<void> {
    const m = this.o.matrix;
    if (!m?.rooms) return;
    try {
      const rooms = await m.rooms();
      const problems = roomProblems({
        who: "superagent", rooms, ownerRoom: this.cfg.project.matrix.ownerRoom, ownerDelivery: "owner",
        workRooms: Object.values(this.cfg.leads).map((l) => l.workRoom).filter((r): r is string => !!r),
      });
      for (const p of problems) this.log(`ERROR room: ${p}`);
    } catch (e) { this.log(`room check skipped: ${(e as Error).message.slice(0, 120)}`); }
  }

  /**
   * Tell the owner when a machine lease starts or ends (issue #90). The leases come from the leads' ledgers, so this is a
   * comparison of what is open now with what was open at the last tick — one message per transition, never a repeat.
   */
  private async noticeLeases(): Promise<void> {
    const path = join(this.o.stateDir, "leases.json");
    let seen: Record<string, string> = {};
    try { seen = JSON.parse(readFileSync(path, "utf8")) as Record<string, string>; } catch { /* first tick */ }
    const now: Record<string, string> = {};
    // The leads' ledgers are already mounted read-only as this ledger's peers: no path is guessed here.
    for (const p of this.ledger.peerViews()) {
      try { for (const l of p.leases()) now[`${l.machine}|${p.scope.replace(/^lead:/, "")}|${l.step}`] = l.title; } catch { /* a lead whose ledger cannot be read holds no lease we know of */ }
    }
    const started = Object.keys(now).filter((k) => !(k in seen));
    const ended = Object.keys(seen).filter((k) => !(k in now));
    for (const k of started) {
      const [machine, lead, step] = k.split("|");
      await this.tellOwner(`machine lease: ${machine} is held by ${lead} ${step} (${now[k]}) — no other worker is placed there until it ends.`).catch((e) => this.log(`could not tell the owner about the lease: ${e}`));
    }
    for (const k of ended) {
      const [machine, lead, step] = k.split("|");
      await this.tellOwner(`machine lease: ${machine} is free again (${lead} ${step} ended).`).catch((e) => this.log(`could not tell the owner the lease ended: ${e}`));
    }
    try { writeFileSync(path, JSON.stringify(now)); } catch (e) { this.log(`could not record the leases: ${e}`); }
  }

  /**
   * Every six hours, knock on the providers that are out of the choice: a quota that reset comes back by itself, and nobody
   * has to remember to delete a line (owner, 2026-12-11). The result is read by `resolveWithPlan` through
   * `project.usableAgain`, so the switch is automatic in both directions.
   */
  private async probeProviders(): Promise<void> {
    // #304: a provider the owner moved away from is not probed: the probe exists to notice a quota reset, not to undo a switch.
    const retired = this.cfg.project.retired ?? [];
    const listed = (this.cfg.project.unavailable ?? []).filter((x) => !retired.some((r) => r.toLowerCase() === x.toLowerCase()));
    if (!listed.length) return;
    // One file for the whole project: a probe by any agent is seen by all of them, and by `providers-apply.sh` on the
    // worker side, so "recovered" means the same thing everywhere.
    const dir = this.o.projectStateDir ?? this.o.stateDir;
    const health = readHealth(dir);
    // Read before probing: a recovery another agent found is honoured at this tick, not at the next one.
    this.usableAgain = usableAgainFor(this.cfg.project, health, this.clock());
    const now = this.clock();
    // Never probed counts as due: `Date.parse("")` is NaN, and `NaN >= x` is false, which made the list never probed.
    const due = listed.filter((p) => {
      const last = Date.parse(health[p.toLowerCase()]?.at ?? "");
      return Number.isNaN(last) || now.getTime() - last >= PROBE_EVERY_MS;
    });
    if (!due.length) return;
    const all = [this.cfg.project.custom, ...(this.cfg.project.alternates ?? [])].filter(Boolean) as CustomModel[];
    for (const name of due) {
      const c = all.find((x) => x.provider.toLowerCase() === name.toLowerCase());
      if (!c) continue;
      const r = await probeProvider(c, process.env, now);
      health[name.toLowerCase()] = r;
      this.log(`provider ${name}: ${r.ok ? "answers again" : `still out (${r.why?.slice(0, 80)})`}`);
      if (r.ok) await this.tellOwner(`provider ${name} answers again (six-hourly probe): it is back in the choice — no configuration change needed.`).catch(() => {});
    }
    writeHealth(dir, health);
    this.usableAgain = usableAgainFor(this.cfg.project, health, now);
  }

  /** One line to the owner's room: the program's own note, not a run's message. */
  private async tellOwner(body: string): Promise<void> {
    const m = this.cfg.project.matrix;
    await this.o.matrix.send({ roomId: m.ownerRoom, body, mentions: [m.ownerId] });
  }

  /** One tick at a time: a tick that outlasts the interval is not joined by another (two settles would race). */
  async tickSafe(): Promise<void> {
    // The lock is taken over when it is older than the deadline: a tick whose await never returned must not turn every later
    // tick into a no-op (2026-12-10: 1240 skipped lines and the scheduler, the sweep and the lease notices silently off).
    const nowMs = this.clock().getTime();
    if (this.ticking) {
      if (nowMs - (this.tickingSince ?? nowMs) < TICK_DEADLINE_MS) {
        this.log("tick: the previous one is still running, skipped");
        return;
      }
      this.log(`tick: the previous one has not finished in ${Math.round(TICK_DEADLINE_MS / 60_000)} minutes; running this one anyway`);
    }
    this.ticking = true;
    this.tickingSince = nowMs;
    // A tick that waits for ever on one call (a socket that never answers) stopped every tick after it: 1122 "skipped" lines
    // in one night on 2026-12-10, and the scheduler, the request sweep and the lease notices with it. The tick is bounded;
    // the call that hangs keeps its socket and the next tick goes on.
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const bounded = new Promise<"timeout">((r) => { deadline = setTimeout(() => r("timeout"), TICK_DEADLINE_MS); deadline.unref?.(); });
    const run = (async () => {
      this.reloadConfig();
      await this.scheduler.tick();
      // A request nobody picked up is woken here, whatever path missed it: the lane is idle and a request has waited more
      // than two minutes (issue #54 — a coalesced wake could leave the queue looking stuck until someone called dispatch_wake).
      // A machine lease starts and ends without a model run: the owner hears it in one line each (issue #90).
      await this.noticeLeases();
      // #309 (part 4): the leads read what the queue still waits for (a request gone under a waiting step is reported).
      writeQueueSnapshot(this.o.projectStateDir, this.requests.pending().map((r) => r.id), this.clock());
      await this.probeProviders();
      const waiting = this.requests.pending().filter((r) => !r.answeredAt && this.clock().getTime() - Date.parse(r.at || "") > 2 * 60_000);
      if (waiting.length && !this.lanes.isBusy(DISPATCH_LANE)) {
        this.dispatchWake = false; // the sweep is authoritative: an old flag must not swallow the wake
        this.wakeDispatch(`${waiting.length} worker request(s) waited more than two minutes`);
      }
    })();
    const raced = await Promise.race([run.then(() => "done" as const), bounded]).catch((e) => { this.log(`tick: ${(e as Error).message}`); return "done" as const; });
    if (deadline) clearTimeout(deadline);
    if (raced === "timeout") this.log(`tick: it has run for ${Math.round(TICK_DEADLINE_MS / 60_000)} minutes without finishing; the next tick goes on without it`);
    this.ticking = false;
  }

  /** Stop the App-token refresher (the daemon's stop path). */
  private stopAppTokens?: () => void;

  async stop(): Promise<void> {
    this.stopAppTokens?.();
    this.abort.abort();
    this.stopTicks?.();
    // A run blocked on a dead provider never returns, and waiting for it left a process with no timers and no exit: it
    // looked alive to launchd, so nothing ever restarted it (measured 2026-12-11, the morning after opencode-go ran out).
    // A stop waits a little and then goes; the run's partial state is on disk either way.
    await Promise.race([this.lanes.idle(), new Promise((r) => setTimeout(r, 10_000).unref?.())]);
    // #309 (part 3): at a stop the handoff is written from the session (the last assistant messages, no model call).
    if (continuingEnabled(this.cfg.project, "superagent")) {
      try {
        const summary = handoffAtStop({ dir: this.o.stateDir });
        if (summary) await this.memory.rewrite("handoff.md", `# handoff — written at program stop ${this.clock().toISOString()}\n\n${summary}\n`);
      } catch (e) { this.log(`handoff at stop: ${(e as Error).message.slice(0, 120)}`); }
    }
    await Promise.race([this.memory.commit("stop"), new Promise((r) => setTimeout(r, 10_000).unref?.())]);
  }
}
