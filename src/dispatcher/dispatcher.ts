import { DispatchConfig } from "./config.js";
import { AgentdPort, PrepareReport } from "./agentd.js";
import { OwnerPort, OwnerSurfaceError } from "./koushi-owner.js";
import { checkOwnership, checkSpawn, refuse, Refusal, WorkerRecord } from "./rules.js";
import { Verdict } from "./server.js";
import { Approvals, WorkerBook } from "./state.js";
import { Clock, systemClock } from "../util.js";

const granted = (result: unknown): Verdict => ({ outcome: "granted", result });
const asVerdict = (r: Refusal, outcome: "refused" | "failed" = "refused"): Verdict => ({ outcome, reason: r.reason, message: r.message });
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Slot-level refusals: the next slot of the pool may still work. Anything else stops the spawn. */
const TRY_NEXT_SLOT = new Set(["slot_held", "slot_in_use"]);

/** Refusals whose cause is the book of running workers, which `prepare()` may correct (an ended worker frees its name and its place). */
const BOOK_DEPENDENT = new Set(["concurrency_limit", "name_in_use"]);

export interface DispatcherDeps {
  cfg: DispatchConfig;
  owner: OwnerPort;
  agentd: AgentdPort;
  book: WorkerBook;
  approvals: Approvals;
  clock?: Clock;
  home?: string;
}

/**
 * What the dispatcher does with a request that has already been authenticated to a caller: check it against that
 * caller's rules, then carry it out. No judgment about whether to start an agent is made here.
 */
export class Dispatcher {
  private clock: Clock;
  constructor(private d: DispatcherDeps) {
    this.clock = d.clock ?? systemClock;
  }

  readonly handle = async (caller: string, request: string, a: Record<string, unknown>): Promise<Verdict> => {
    if (!this.d.cfg.callers[caller]) return asVerdict(refuse("unknown_caller", `no rules for caller "${caller}"`));
    switch (request) {
      case "worker_spawn": return this.spawn(caller, a);
      case "worker_list": return this.list(caller);
      case "worker_tail": return this.tail(caller, a);
      case "worker_send": return this.send(caller, a);
      case "worker_kill": return this.kill(caller, a);
      case "status": return this.status(caller);
      default: return asVerdict(refuse("unknown_request", `not a request of the dispatcher: ${request.slice(0, 40)}`));
    }
  };

  // ---- provisioning -------------------------------------------------------------------

  /**
   * Revoke every profile of Koushi's delegate surface that the book does not know: what a spawn that died between
   * its two halves, or a rollback that could not reach Koushi, leaves. Failures are left for the next time.
   */
  async recover(): Promise<string[]> {
    const known = new Set(this.d.book.list().map((w) => w.profileId));
    const revoked: string[] = [];
    try {
      for (const p of (await this.d.owner.profileList()).profiles) {
        if (known.has(p.profile_id)) continue;
        try { if (await this.d.owner.revoke(p.profile_id)) revoked.push(p.profile_id); } catch { /* next time */ }
      }
    } catch { /* Koushi unreachable: nothing to do now */ }
    return revoked;
  }

  /** Workers `agentd` no longer runs: free their slot (revoke the profile), keep the record to be read. */
  async reconcile(): Promise<void> {
    const byMachine = new Map<string, WorkerRecord[]>();
    for (const w of this.d.book.list()) if (!w.endedAt) byMachine.set(w.machine, [...(byMachine.get(w.machine) ?? []), w]);
    for (const [machine, ws] of byMachine) {
      let live: Set<string>;
      try {
        live = new Set((await this.d.agentd.list(machine)).filter((e) => e.state === "running").map((e) => e.name));
      } catch {
        continue; // the machine cannot be asked: keep what is known
      }
      for (const w of ws) {
        if (live.has(w.name)) continue;
        this.d.book.update(w.name, { endedAt: this.clock().toISOString() });
        try { await this.d.owner.revoke(w.profileId); } catch { /* recover() takes it later: the book no longer needs it, but Koushi still lists it */ }
      }
    }
  }

  private async prepare(): Promise<void> {
    await this.reconcile();
    await this.recover();
  }

  private async spawn(caller: string, a: Record<string, unknown>): Promise<Verdict> {
    const kind = str(a.kind), name = str(a.name);
    if (!kind || !name) return asVerdict(refuse("bad_request", "worker_spawn needs kind and name"));
    if (a.cwd !== undefined && typeof a.cwd !== "string") return asVerdict(refuse("bad_request", "cwd must be a string"));
    const reposArg = a.repos ?? [];
    if (!Array.isArray(reposArg) || reposArg.some((r) => typeof r !== "string")) return asVerdict(refuse("bad_request", "repos must be a list of owner/repo strings"));
    const repos = reposArg as string[];
    const job = str(a.job) ?? name;
    const approval = str(a.approval);
    const approved = approval !== undefined && this.d.approvals.valid(approval, kind, name);
    const check = () => checkSpawn(this.d.cfg, caller, { kind, name, cwd: a.cwd as string | undefined, approved }, this.d.book.list(), this.d.home);
    // A refusal by rule must not touch Koushi (prepare() lists, and may revoke, there). Only a verdict that depends on
    // the book being current is worth a second look after reconciling: a stale book can only overcount.
    let decision = check();
    if (!decision.ok && !BOOK_DEPENDENT.has(decision.reason)) return asVerdict(decision);
    await this.prepare();
    decision = check();
    if (!decision.ok) return asVerdict(decision);
    const k = this.d.cfg.kinds[kind];
    const used = new Set(this.d.book.list().filter((w) => !w.endedAt).map((w) => w.slot));
    const free = k.slots.filter((s) => !used.has(s));
    if (!free.length) return asVerdict(refuse("no_free_slot", `all ${k.slots.length} slot account(s) of kind ${kind} are in use`));

    // Half one: the profile. Nothing has been started, so a refusal here leaves nothing to undo.
    let profileId: string | undefined, slot: string | undefined, lastSlotRefusal: OwnerSurfaceError | undefined;
    for (const s of free) {
      try {
        ({ profileId } = await this.d.owner.create({ slotAccount: s, template: k.template, label: name, senders: k.senders, rooms: k.rooms, spaces: k.spaces }));
        slot = s;
        break;
      } catch (e) {
        if (e instanceof OwnerSurfaceError && TRY_NEXT_SLOT.has(e.reason)) { lastSlotRefusal = e; continue; }
        return this.koushiFailure(e, "no agent was started");
      }
    }
    if (!profileId || !slot) return this.koushiFailure(lastSlotRefusal!, "no agent was started");

    // Between the halves: the superagent's order to prepare the slot it chose (clean directory, clones, facts, cache).
    // A job with no repositories gets no preparation and the cwd it asked for.
    let prepared: PrepareReport | undefined;
    let leftover: unknown;
    if (repos.length) {
      const slotDirName = slot.replace(/^@/, "").split(":")[0];
      const previous = this.d.book.list().filter((w) => w.slot === slot && w.endedAt).sort((x, y) => y.startedAt.localeCompare(x.startedAt))[0];
      try {
        prepared = await this.d.agentd.prepare(k.machine, { slot: slotDirName, repos, job, ...(this.d.cfg.factsDir ? { facts: this.d.cfg.factsDir } : {}) });
      } catch (e) {
        return asVerdict(refuse("prepare_failed", `agentd on ${k.machine} could not prepare slot ${slotDirName} (${errText(e)}); ${await this.undoProfile(profileId)}`), "failed");
      }
      if (prepared.archived) leftover = { ...prepared.archived, notify: ["superagent", ...(previous ? [previous.caller] : [])], message: `slot ${slotDirName} held unpushed work from job ${prepared.archived.previousJob}; moved to ${prepared.archived.path}` };
    }
    const cwd = prepared?.dir ?? decision.cwd;

    // Half two: the agent. The record is written first, so a crash after the start leaves a book that knows it.
    const rec: WorkerRecord = { name, kind, caller, machine: k.machine, cwd, profileId, slot, startedAt: this.clock().toISOString(), ...(prepared ? { clones: prepared.clones, factsDir: prepared.factsDir, job } : {}) };
    try {
      this.d.book.add(rec);
    } catch (e) {
      return asVerdict(refuse("state_unwritable", `could not record the worker (${errText(e)}); ${await this.undoProfile(profileId)}`), "failed");
    }
    try {
      await this.d.agentd.spawn(k.machine, { kind, name, cwd });
    } catch (e) {
      this.d.book.remove(name);
      return asVerdict(refuse("agentd_failed", `agentd on ${k.machine} did not start the worker (${errText(e)}); ${await this.undoProfile(profileId)}`), "failed");
    }
    if (decision.needsOwner && approval) this.d.approvals.consume(approval);
    return granted({ name, kind, machine: k.machine, slot, cwd, profile_id: profileId, ...(prepared ? { clones: prepared.clones, facts_dir: prepared.factsDir, env: prepared.env } : {}), ...(leftover ? { leftover } : {}) });
  }

  /** Revoke a profile made by a spawn that did not complete. Says what happened, so the reason the caller reads is true. */
  private async undoProfile(profileId: string): Promise<string> {
    try {
      await this.d.owner.revoke(profileId);
      return "the profile was revoked, nothing is left running";
    } catch (e) {
      return `the profile ${profileId} could NOT be revoked (${errText(e)}); it is revoked at the next spawn or restart of the dispatcher`;
    }
  }

  private koushiFailure(e: unknown, tail: string): Verdict {
    if (e instanceof OwnerSurfaceError) {
      return { outcome: "refused", reason: `koushi_${e.reason === "unknown" ? e.rawReason ?? e.code : e.reason}`, message: `${e.message}; ${tail}` };
    }
    return { outcome: "failed", reason: "koushi_unreachable", message: `${errText(e)}; ${tail}` };
  }

  // ---- the other requests ---------------------------------------------------------------

  private mine(caller: string): WorkerRecord[] {
    return this.d.book.list().filter((w) => w.caller === caller);
  }

  private async list(caller: string): Promise<Verdict> {
    await this.reconcile();
    return granted(this.mine(caller).map((w) => ({ name: w.name, kind: w.kind, machine: w.machine, state: w.endedAt ? "ended" : "running", cwd: w.cwd, started_at: w.startedAt, ...(w.endedAt ? { ended_at: w.endedAt } : {}) })));
  }

  private owned(caller: string, a: Record<string, unknown>): WorkerRecord | Verdict {
    const name = str(a.name);
    if (!name) return asVerdict(refuse("bad_request", "name is required"));
    const w = this.d.book.get(name);
    const bad = checkOwnership(caller, w, name);
    return bad ? asVerdict(bad) : w!;
  }

  private async tail(caller: string, a: Record<string, unknown>): Promise<Verdict> {
    const w = this.owned(caller, a);
    if ("outcome" in w) return w;
    const lines = a.lines === undefined ? undefined : a.lines;
    if (lines !== undefined && (typeof lines !== "number" || !Number.isInteger(lines) || lines < 1 || lines > 5000)) return asVerdict(refuse("bad_request", "lines is a whole number from 1 to 5000"));
    try { return granted(await this.d.agentd.tail(w.machine, w.name, lines as number | undefined)); } catch (e) { return asVerdict(refuse("agentd_failed", errText(e)), "failed"); }
  }

  private async send(caller: string, a: Record<string, unknown>): Promise<Verdict> {
    const w = this.owned(caller, a);
    if ("outcome" in w) return w;
    const text = str(a.text);
    if (!text || text.length > 4000) return asVerdict(refuse("bad_request", "text is required, at most 4000 characters"));
    if (w.endedAt) return asVerdict(refuse("worker_ended", `worker ${w.name} is not running`));
    try { await this.d.agentd.send(w.machine, w.name, text); return granted("sent"); } catch (e) { return asVerdict(refuse("agentd_failed", errText(e)), "failed"); }
  }

  /** The agent is stopped first and its profile revoked after, so an agent that still runs always has its profile. */
  private async kill(caller: string, a: Record<string, unknown>): Promise<Verdict> {
    const w = this.owned(caller, a);
    if ("outcome" in w) return w;
    if (!w.endedAt) {
      try { await this.d.agentd.kill(w.machine, w.name); } catch (e) { return asVerdict(refuse("agentd_failed", `${errText(e)}; the worker and its profile are left as they were`), "failed"); }
    }
    let note = "";
    if (!w.endedAt) {
      try { await this.d.owner.revoke(w.profileId); } catch (e) { note = `; the profile ${w.profileId} could not be revoked (${errText(e)}) and is revoked at the next spawn or restart`; }
    }
    this.d.book.remove(w.name);
    return granted(`killed ${w.name}${note}`);
  }

  private async status(caller: string): Promise<Verdict> {
    const rules = this.d.cfg.callers[caller];
    const mine = this.mine(caller).filter((w) => !w.endedAt);
    let koushi: unknown;
    try { koushi = await this.d.owner.status(); } catch (e) { koushi = { error: errText(e) }; }
    return granted({
      caller, may_start: rules.mayStart, max_concurrent: rules.maxConcurrent, cwd_under: rules.cwdUnder, needs_owner: rules.needsOwner,
      running: Object.fromEntries(rules.mayStart.map((k) => [k, mine.filter((w) => w.kind === k).length])), koushi,
    });
  }
}
