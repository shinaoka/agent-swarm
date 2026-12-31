import { homedir } from "node:os";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DispatchConfig } from "./config.js";
import { AgentdPort, PrepareReport } from "./agentd.js";
import { OwnerPort, OwnerSurfaceError } from "./koushi-owner.js";
import { LedgerView, stepKey as stepKeyOf } from "../ledger/ledger.js";
import type { Step } from "../ledger/types.js";
import { issueRefs, reviewOnly } from "../ai-ready.js";
import { providerOfKind } from "../review-rule.js";
import { kindFamily, modelFamily, modelFamilyOfHint } from "../worker-kinds.js";
import { checkOwnership, checkSpawn, leadOf, refuse, Refusal, WorkerRecord } from "./rules.js";
import { Verdict } from "./server.js";
import { Approvals, WorkerBook } from "./state.js";
import { Clock, systemClock } from "../util.js";

/** Where slots live, under the home directory: the one tree the dispatcher may prepare. */
/** A lease that outlives this is no lease: the machine goes back to the pool (issue #90's hard upper bound). */
const LEASE_MAX_MS = 12 * 3600_000;

const WORKERS_DIR = "projects/workers";

const granted = (result: unknown): Verdict => ({ outcome: "granted", result });
const asVerdict = (r: Refusal, outcome: "refused" | "failed" = "refused"): Verdict => ({ outcome, reason: r.reason, message: r.message });
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Refusals whose cause is the book of running workers, which `prepare()` may correct (an ended worker frees its slot and its place). */
const BOOK_DEPENDENT = new Set(["concurrency_limit", "slot_busy"]);

/** What the dispatcher needs to start a worker under the worker runner: the slot's token (from the owner port), the room, the thread. */
export interface RunnerSetup {
  homeserverUrl: string;
  /** The superagent's Matrix id: allowed to wake every worker, besides its lead. */
  superagent: string;
  /** Posts the job's first message in the lead's work room as the superagent, mentioning the slot; returns its event id (the thread root). */
  openJob(roomId: string, body: string, mentions: string[]): Promise<string>;
  /** Posts a note in the job's thread as the superagent, mentioning `mentions` (the lead): the thread of a job that did not start says so. */
  noteInThread(roomId: string, threadRoot: string, body: string, mentions: string[]): Promise<void>;
  wake: { max: number; windowSeconds: number };
}

export interface DispatcherDeps {
  cfg: DispatchConfig;
  /** Present: a Claude Code worker starts under `worker-runner`, configured when its slot is prepared. */
  runner?: RunnerSetup;
  owner: OwnerPort;
  agentd: AgentdPort;
  book: WorkerBook;
  approvals: Approvals;
  clock?: Clock;
  home?: string;
  /** One line per decision worth reading afterwards (a reap, a replacement that could not be told). */
  log?: (m: string) => void;
  /** A worker whose session vanished and which was not finished: the lead is told, in one line, instead of polling (#123). */
  onEnded?: (w: WorkerRecord) => void;
  /** The owner's message with that id, when this process can read the lead's threads: what the confirmation actually said. */
  ownerMessage?: (lead: string, eventId: string) => string | undefined;
  /** #242: the queued request a spawn is answering, so its model family can be enforced. Absent: the rule cannot run. */
  requestOf?(id: string): { kind: string; model?: string } | undefined;
  /** The open PRs of a repository, for the one-open-PR-per-issue rule (#165); `pr` reads the step's own PR (#222). Absent: the check cannot run. */
  gh?: {
    listOpen(repo: string): Promise<{ prs: Array<{ number: number; title: string; closes?: string[]; headRef?: string; headSha?: string }> }>;
    pr?(repo: string, n: number): Promise<{ number: number; title: string; state?: string; headRef?: string; headSha?: string }>;
  };
}

/**
 * What the dispatcher does with a request that has already been authenticated to a caller: check it against that
 * caller's rules, then carry it out. No judgment about whether to start an agent is made here.
 */
export type EndedHook = (w: WorkerRecord) => void;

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
      case "lead_workers": return this.leadWorkers(caller);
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
        // Everything whose pane still exists is live, including `hung`: a worker that stopped printing for ten minutes is
        // often just building, and treating it as gone made reconcile respawn (which fails, the session is there) and then
        // revoke its token — the worker died with M_UNKNOWN_TOKEN in the middle of its work (issue #70).
        live = new Set((await this.d.agentd.list(machine)).filter((e) => !/^exited/.test(e.state)).map((e) => e.name));
      } catch (e) {
        // "Cannot be asked" is also what a dead tmux server looks like (its socket is gone): nothing is running there.
        // Try the respawn path for each worker; one that cannot be reached either keeps its record untouched.
        for (const w of ws) {
          if (!w.cwd || (w.respawns ?? 0) >= 2) continue;
          try {
            await this.d.agentd.spawn(machine, { kind: w.kind, name: w.name, ...(w.cwd ? { cwd: w.cwd } : {}) });
            this.d.book.update(w.name, { respawns: (w.respawns ?? 0) + 1 });
            this.d.log?.(`respawned ${w.name} on ${machine} after the machine could not be asked (${errText(e)}); its session may be gone`);
          } catch { /* still unreachable: leave the record alone and try at the next reconcile */ }
        }
        continue;
      }
      for (const w of ws) {
        if (live.has(w.name)) continue;
        // The session is gone but the worker was never finished: a tmux server that died, a reboot, a kill that took the
        // whole server. Its slot holds the job (brief, runner config, work tree), so it is started again exactly as it
        // was; a second loss gives up and the lead is told by the stall check (worker_gone).
        if (w.cwd && (w.respawns ?? 0) < 2) {
          try {
            await this.d.agentd.spawn(machine, { kind: w.kind, name: w.name, ...(w.cwd ? { cwd: w.cwd } : {}) });
            this.d.book.update(w.name, { respawns: (w.respawns ?? 0) + 1 });
            this.d.log?.(`respawned ${w.name} on ${machine}: its session was gone although the worker had not ended`);
            continue;
          } catch (e) {
            // A spawn that fails because the session already exists means the worker is alive: its pane is not in the
            // list we were given (a `hung` state older than this list, a race), and it must not be ended or revoked.
            if (/duplicate session|already (exists|running)|session .*exists/i.test(errText(e))) {
              this.d.log?.(`${w.name} on ${machine} still has its session although the list did not show it as live: kept`);
              continue;
            }
            this.d.log?.(`could not respawn ${w.name} on ${machine} (${errText(e)}); marking it ended`);
          }
        }
        this.d.book.update(w.name, { endedAt: this.clock().toISOString() });
        // The lead owns the worker's step: it is told here, in one line, rather than finding out by asking (issue #123).
        this.d.onEnded?.(w);
        try { await this.d.owner.revoke(w.profileId); } catch { /* recover() takes it later: the book no longer needs it, but Koushi still lists it */ }
      }
    }
  }

  /**
   * The machine leases the leads hold (issue #90): a step that names an `exclusive_machine` and is still open. Read from
   * the lead's own ledger, which the dispatcher already knows the path of, so nothing has to be told twice and a lease
   * cannot be forgotten by the program that owns it. `since` is when the lease's first worker started, or now.
   */
  private leases(): Array<{ machine: string; lead: string; step: string; title: string; since: string; ageMs: number }> {
    const now = this.clock();
    const out: Array<{ machine: string; lead: string; step: string; title: string; since: string; ageMs: number }> = [];
    for (const lead of Object.values(this.d.cfg.leads)) {
      if (!lead.memory) continue;
      let held: Array<{ machine: string; step: string; title: string }> = [];
      try { held = new LedgerView(lead.memory, `lead:${lead.name}`).leases(); } catch { continue; }
      for (const h of held) {
        const first = this.d.book.list().filter((w) => w.lead === lead.name && w.step === h.step).map((w) => w.startedAt).sort()[0];
        const since = first ?? now.toISOString();
        out.push({ ...h, lead: lead.name, since, ageMs: now.getTime() - Date.parse(since) });
      }
    }
    return out;
  }

  private async prepare(): Promise<void> {
    await this.reconcile();
    await this.recover();
  }

  private async spawn(caller: string, a: Record<string, unknown>): Promise<Verdict> {
    const kind = str(a.kind);
    if (!kind) return asVerdict(refuse("bad_request", "worker_spawn needs kind"));
    // The slot is the dispatcher's choice unless the caller needs a particular one (#134): picking it by hand was wrong in four
    // of eighteen requests on 2026-12-13, and each wrong pick cost a run and left a step unstaffed.
    const asked = str(a.slot);
    const slot = asked || this.freeSlot(kind);
    if (!slot) return asVerdict(refuse("no_free_slot", `kind ${kind} on ${this.d.cfg.kinds[kind]?.machine ?? "?"} has no free slot: ${(this.d.cfg.kinds[kind]?.slots ?? []).map((x: string) => x.slice(1, x.indexOf(":"))).join(", ") || "(no slots configured)"} — every one of them runs a worker. Wait for one to end, or kill it with worker_kill.`));
    if (a.lead !== undefined && typeof a.lead !== "string") return asVerdict(refuse("bad_request", "lead must be a string"));
    if (a.repos !== undefined && (!Array.isArray(a.repos) || a.repos.some((r) => typeof r !== "string"))) return asVerdict(refuse("bad_request", "repos must be a list of owner/name"));
    const lead = a.lead as string | undefined;
    const repos = (a.repos as string[] | undefined) ?? [];
    const job = str(a.job) ?? slot;
    const approval = str(a.approval);
    if (a.brief !== undefined && (typeof a.brief !== "string" || a.brief.length > 20_000)) return asVerdict(refuse("bad_request", "brief must be a string of at most 20000 characters"));
    if (a.step !== undefined && (typeof a.step !== "string" || a.step.length > 100)) return asVerdict(refuse("bad_request", "step must be a short string"));
    const step = a.step as string | undefined;
    let brief = (a.brief as string | undefined) ?? "";
    // The lead's full instructions, when the spawn carries only its one-line brief: the details file is in the lead's memory
    // and this program runs where it is. A brief that already quotes the file is left alone (2026-12-07, #49).
    brief = withLeadDetails(brief, leadOf(this.d.cfg, lead)?.memory, step);
    // #243/#242: the *model* is not interchangeable. When the lane spawns for a queued request (it passes `request`), the
    // request's kind fixes the model family: a GPT request (`pi-mac`) may move to another machine's GPT slot, never to a
    // DeepSeek slot, and an opus request is not a sonnet slot. The lane cannot substitute a different model to keep busy.
    {
      const reqId = str(a.request);
      const req = reqId ? this.d.requestOf?.(reqId) : undefined;
      if (req) {
        const wanted = modelFamilyOfHint((req as any).model) ?? modelFamily(req.kind);
        const got = modelFamily(kind);
        if (wanted && got !== wanted) {
          return asVerdict(refuse("model_family", `the request ${reqId} asks for a ${req.kind} worker (${wanted}) and ${kind} is ${got}: the model is not interchangeable, and a verdict by another model is not the review the request needs. Answer "waiting" until a ${wanted} slot is free (or refuse), and do not start a different model for it.`));
        }
      }
    }
    const approved = approval !== undefined && this.d.approvals.valid(approval, kind, slot);
    const check = () => checkSpawn(this.d.cfg, caller, { kind, slot, lead, repos, approved }, this.d.book.list());
    // A refusal by rule must not touch Koushi (prepare() lists, and may revoke, there). Only a verdict that depends on
    // the book being current is worth a second look after reconciling: a stale book can only overcount.
    let decision = check();
    if (!decision.ok && !BOOK_DEPENDENT.has(decision.reason)) return asVerdict(decision);
    // A finished turn's session can still hold a slot (a worker started before the runner released its slot by itself).
    // Before refusing for capacity, reap what the record and the session's own log prove finished.
    if (!decision.ok && decision.reason === "concurrency_limit") {
      const reap = await this.reapFinished(kind);
      if (reap.length) this.d.log?.(`reaped ${reap.join(", ")} for kind ${kind}: their turns had ended and no message was queued`);
    }
    await this.prepare();
    decision = check();
    if (!decision.ok) return asVerdict(decision);
    const k = this.d.cfg.kinds[kind];
    // A machine lease (issue #90): while a step that needs the machine to itself is open, nothing else is placed there,
    // and the step's own worker starts only once the machine is idle of other work. The owner's approval is the one way
    // past it; the superagent has none. An expired lease (LEASE_MAX_MS) stops blocking, so a forgotten one cannot hold a
    // machine for ever.
    const lease = this.leases().find((l) => l.machine === k.machine && l.ageMs <= LEASE_MAX_MS);
    const holder = lease && lead && step && lease.lead === lead && lease.step === step;
    if (lease && !holder && !approved) {
      return asVerdict(refuse("machine_leased", `machine ${k.machine} is leased by ${lease.lead} ${lease.step} (${lease.title}) since ${lease.since}: it needs the machine to itself, so no other worker is placed there. Only the owner can override, with an approval token (approval: ...).`));
    }
    if (holder) {
      // One worker per lease, and the same slot: a replacement (or a supervisor) for the holding step is exactly what
      // started the recorder that outlived its worker on evo2 (#95). The slot the lease already recorded is the only one
      // that may start again, and only when the machine is idle.
      const mine = this.d.book.list().filter((w) => w.lead === lead && w.step === step && !w.endedAt);
      const otherSlot = mine.find((w) => w.slot !== slot);
      if (otherSlot) return asVerdict(refuse("lease_held", `machine ${k.machine} is leased to ${lead} ${step}, and ${otherSlot.name} already holds that lease's slot: one worker at a time on a leased machine. Follow ${otherSlot.name}, or kill it before another worker starts.`));
      // "Idle" is a fact about the machine, not about the book: a session the book has never seen (the driver that outlived
      // its worker) is running there and would share the measured CPUs. Ask agentd.
      let live: string[] = [];
      try { live = (await this.d.agentd.list(k.machine)).filter((e) => e.state === "running").map((e) => e.name); }
      catch { /* the machine cannot be asked: fall back to the book below */ }
      const fromBook = this.d.book.list().filter((w) => !w.endedAt && w.machine === k.machine && !(w.lead === lead && w.step === step)).map((w) => w.name);
      const busy = [...new Set([...live, ...fromBook])].filter((n) => n !== slot);
      if (busy.length) {
        return asVerdict(refuse("machine_busy", `machine ${k.machine} is leased to ${lead} ${step}, which needs it to itself: ${busy.join(", ")} still run${busy.length === 1 ? "s" : ""} there. The lease starts when the machine is idle — wait for those turns to end (worker_kill ends one now) and ask again; nothing new is placed there meanwhile.`));
      }
    }
    // A step that ends in `package_published` publishes a crate: that act needs the owner's yes, and the program can require
    // it here — the approval token the dispatcher already knows (agentd --approve), which only the owner issues (#114).
    if (step && lead) {
      const mem = leadOf(this.d.cfg, lead)?.memory;
      let publishes = false;
      let confirmedByOwner = false;
      let closed: string | undefined;
      let st: Step | undefined;
      try {
        const lv = mem ? new LedgerView(mem, `lead:${lead}`) : undefined;
        st = lv?.step(step);
        // #224: a step that is done or dropped takes no worker: its request may predate the close (p833.4 was dropped one
        // minute before its worker was granted, and the worker opened a second PR for work the lead had called off).
        if (st && (st.state === "done" || st.state === "dropped")) closed = st.state;
        publishes = !!st && st.done_when.type === "package_published";
        // #152: the owner's own message already settled an `owner_confirms` step for the same release; asking for a token
        // would repeat that same yes. The evidence is the same one `crate_publish` requires: a done owner_confirms
        // predecessor whose evidence names the crate and the version (or the tag).
        // #165: one open PR per issue. A worker for a step whose issue already has an open PR would open a second one
        // (4 of 24 PRs in tenferro-rs on 2026-12-14 were duplicates of an open swarm PR). The open PR is named; a second
        // worker only with a reason in the brief (a rebase of a member's PR, a reopen).
        // #222: the step's own PR (its handle, or the PR its condition waits on) and a branch the brief names count too:
        // one worker ran a step twice and opened two PRs for one fix (tenferro-benchmark #680/#681).
        const repo0 = (typeof st?.handle?.repo === "string" ? st.handle.repo : undefined) ?? repos[0];
        const targets = [...new Set([
          ...(st?.handle && typeof st.handle.issue === "number" ? [st.handle.issue] : []),
          ...issueRefs(brief).filter((r) => !r.repo || r.repo === repo0).map((r) => r.n),
        ])];
        if (repo0 && this.d.gh) {
          const opened = await this.d.gh.listOpen(repo0).catch(() => undefined);
          const prs = opened?.prs ?? [];
          let existing = targets.length ? prs.find((p) => targets.some((n) => p.closes?.includes(`${repo0}#${n}`))) : undefined;
          const ownPrNumber = typeof st?.handle?.pr === "number" ? st.handle.pr
            : (st?.done_when && (st.done_when.type === "pr_merged" || st.done_when.type === "review_passed") && typeof st.done_when.pr === "number" ? st.done_when.pr : undefined);
          if (!existing && ownPrNumber !== undefined && this.d.gh.pr) {
            const own = await this.d.gh.pr(repo0, ownPrNumber).catch(() => undefined);
            if (own?.state === "open") existing = own;
          }
          if (!existing) {
            const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            existing = prs.find((p) => {
              if (!p.headRef) return false;
              const tail = p.headRef.includes("/") ? p.headRef.slice(p.headRef.lastIndexOf("/") + 1) : p.headRef;
              return new RegExp(`(^|[^A-Za-z0-9_./-])${esc(p.headRef)}($|[^A-Za-z0-9_./-])`).test(brief)
                || (tail.length >= 6 && new RegExp(`\\bbranch\\s+${esc(tail)}\\b`, "i").test(brief));
            });
          }
          if (existing) {
            const branch = existing.headRef ?? "";
            const where = targets.length ? `${repo0}#${targets.join(", #")} (${lead} ${step})` : `step ${step} (${lead})`;
            // #168: a step that continues the existing PR must be able to run. The brief is the only text the dispatcher gets
            // (a lead's request has no reason field), so it counts as the reason when it names the open PR, says "no new PR",
            // or writes reason:/why:. The guard's own words named a reason but no spellings were accepted. #222: the PR's
            // branch counts as naming it too.
            const reasonGiven = (
              new RegExp(`#${existing.number}\\b`).test(brief)
              || (branch !== "" && brief.includes(branch))
              || /\b(no new pr|no second pr|no new branch|continue (on|the|with) (the )?(existing|same)|same (branch|pr)|push (only )?to (that|the same|the existing) (branch|pr))\b/i.test(brief)
              || /\b(reason|why)\s*:/i.test(brief)
              || /\b(rebase|re-?open|reopen|replace|supersede|duplicate)\b/i.test(brief)
            );
            if (!reasonGiven) {
              return asVerdict(refuse("open_pr_exists", `${where} already has an open PR #${existing.number} (${existing.title}${branch ? `, branch ${branch}` : ""}, head ${String(existing.headSha ?? "").slice(0, 8)}): push to that branch and do not open a second PR. Start a second worker only when the brief says why — name PR #${existing.number} or its branch, say "no new PR", write a reason:/why: line, or name the reason (rebase of a member's PR).`));
            }
            // #222: the worker that continues this work is told which PR it continues.
            if (step) brief = `${brief}${brief ? "\n\n" : ""}Step ${step} already has PR #${existing.number} open${branch ? ` on branch ${branch}` : ""} (head ${String(existing.headSha ?? "").slice(0, 8)}): push to that branch and do not open a second PR; report the new head.`;
          }
        }
        if (publishes && st && st.done_when.type === "package_published") {
          const name = st.done_when.name, version = st.done_when.version, tag = `v${version}`;
          for (const pred of st.after ?? []) {
            const ps = lv?.step(pred);
            if (!ps || ps.done_when.type !== "owner_confirms" || ps.state !== "done") continue;
            const ev = /^owner confirmed in (\S+)/.exec(String(lv?.doneEvidence(pred) ?? ""))?.[1];
            if (!ev) continue;
            // The owner's words: the confirmation itself says which crate and version (#152). Without them the dispatcher
            // cannot tell this release from another, so it refuses and the token path stays.
            const said = this.d.ownerMessage?.(lead, ev) ?? "";
            if (!said.includes(name) || !(said.includes(version) || said.includes(tag))) continue;
            confirmedByOwner = true;
            break;
          }
        }
      } catch { /* a ledger that cannot be read does not lift the rule */ }
      if (closed) {
        return asVerdict(refuse("step_closed", `step ${step} of lead ${lead} is ${closed}: no worker starts for a step that is closed. If the work is still wanted, the lead plans it again (a new step, a new request).`));
      }
      // #235: the owner's hold on an issue is not one step's private state: a `waiting` step until a future time, or a
      // `needs_owner` question, on the same issue refuses a worker for any of its steps until the hold ends.
      if (st) {
        const lv = mem ? new LedgerView(mem, `lead:${lead}`) : undefined;
        const hold = lv?.issueHold(stepKeyOf(st), this.clock(), step);
        if (hold) {
          const when = hold.state === "waiting" ? `until ${hold.waiting?.until}${hold.waiting?.on ? ` (${hold.waiting.on})` : ""}` : "on the owner's decision";
          return asVerdict(refuse("issue_held", `${step} is about ${stepKeyOf(st)}, which step ${hold.id} (${lead}) holds ${when}: the owner's hold covers the issue, not one step. Wait for it, or drop ${hold.id} first.`));
        }
      }
      if (publishes && !approved && !confirmedByOwner) {
        return asVerdict(refuse("publish_needs_owner", `${lead} ${step} ends when a crate is published, and publishing needs the owner's approval: a done owner_confirms step for the same crate and version in its after, or an approval token. For a token run superagent --dispatcher --config <config dir> --state <state dir> --approve ${kind}:${slot} and pass the printed token as approval. A publish step started without either is how tlinalg 0.16.0 and t4a-cuda-runtime 0.1.2 were released on 2026-12-12.`));
      }
    }
    let replacee: WorkerRecord | undefined;
    // One step, one live worker per CLI: a second worker for the same lead's step would work on the same branch twice.
    // Kinds of one CLI are variants (`pi-minisforum`, `pi-deepseek-mac`): they count as the same worker for this guard,
    // or two pi workers ran on one step for ten minutes (koushi-matrix p223.4, 2026-12-18, #182).
    if (lead && step) {
      const live = this.d.book.list().filter((w) => w.lead === lead && w.step === step && !w.endedAt && w.slot !== decision.account);
      // #327: a review by another provider may start while the worker of the same step is only idle (its turn ended):
      // #182 was about two workers that both write, and a reviewer does not write. The idle fact comes from the session's
      // own log — "turn end" (or the release line) with no "turn start" after it — the same evidence reapFinished uses.
      const isReview = reviewOnly(brief, {});
      const turnEnded = async (w: WorkerRecord): Promise<boolean> => {
        try {
          const tail = await this.d.agentd.tail(w.machine, w.name, 80);
          const marks = tail.split("\n").filter((l) => /turn start|turn end|the worker is released/.test(l));
          return /turn end|released/.test(marks[marks.length - 1] ?? "");
        } catch { return false; }
      };
      const idle: WorkerRecord[] = [];
      if (isReview) for (const w of live) if (providerOfKind(w.kind) !== providerOfKind(kind) && await turnEnded(w)) idle.push(w);
      const blocking = live.filter((w) => !idle.includes(w));
      if (idle.length) this.d.log?.(`${isReview ? "review" : "worker"} ${kind} for ${lead} ${step} may run beside idle ${idle.map((w) => `${w.name} (${w.kind})`).join(", ")}: its turn ended`);
      const same = blocking.find((w) => w.kind === kind);
      if (same) return asVerdict(refuse("duplicate_step", `lead ${lead} already runs ${same.name} for step ${step}: one step has one live worker. Follow that one, or kill it first.`));
      const names = (w: WorkerRecord) => new RegExp(`\\b${w.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(brief);
      const replaces = /\breplace[sd]?\b|\breplacement\b/i.test(brief);
      const kin = blocking.find((w) => kindFamily(w.kind) === kindFamily(kind));
      if (kin) {
        // Another kind of the same CLI is a replacement only when the brief replaces that worker by name: "Replaces the
        // earlier request" (what the lane wrote on 2026-12-18) replaces a request, not the worker that was running.
        if (!(names(kin) && replaces)) {
          return asVerdict(refuse("duplicate_step", `lead ${lead} already runs ${kin.name} (kind ${kin.kind}, a ${kindFamily(kind)} worker) for step ${step}: one step has one live ${kindFamily(kind)} worker. A replacement must replace that worker by name in the brief (name ${kin.name} and say "replaces"), and the replaced worker is told.`));
        }
        replacee = kin;
      } else {
        // A worker of another CLI is a replacement by the rule: the brief names it or says "replaces".
        const beside = blocking[0];
        if (beside && !(names(beside) || replaces)) {
          return asVerdict(refuse("duplicate_step", `lead ${lead} already runs ${beside.name} (kind ${beside.kind}) for step ${step}; a replacement must name it in the brief (or say "replaces") so both sides know.`));
        }
        replacee = beside;
      }
    }
    // The book can undercount (it never saw a worker started by hand): ask the machine about this slot before any
    // profile is made, so that case is a refusal and not a rollback. A machine that cannot be asked is left to `create`.
    try {
      if ((await this.d.agentd.list(k.machine)).some((e) => e.state === "running" && e.name === slot)) return asVerdict(refuse("slot_busy", `agentd on ${k.machine} runs a worker named ${slot} that the book does not know`));
    } catch { /* stale book: at worst one rollback, as before */ }
    const name = slot;
    // Only a local machine can be given an absolute path this program knows. A remote one is told nothing and uses its
    // kind's `cwd` (`~/projects/workers/{name}` there): sending the Mac's home made every spawn without repositories fail
    // with "cwd does not exist: /Users/…" on evo2 and looked like a broken host (issue #100).
    const local = this.d.cfg.machines[k.machine]?.local === true;
    // A remote machine gets `~/projects/workers/<slot>` (agentd expands it with its own home): the Mac's absolute path is
    // a path that cannot exist there (issue #100).
    let cwd: string | undefined = local ? join(this.d.home ?? homedir(), WORKERS_DIR, slot) : `~/${WORKERS_DIR}/${slot}`;

    // A lead's worker is invited to the lead's work room and may be woken by the lead as well as by the kind's senders
    // (the superagent). Koushi's wake filter makes this hard; the lead's own instructions are the soft side.
    const leadRules = leadOf(this.d.cfg, lead);
    const rooms = leadRules?.room && !k.rooms.includes(leadRules.room) ? [...k.rooms, leadRules.room] : k.rooms;
    const senders = leadRules?.user && !k.senders.includes(leadRules.user) ? [...k.senders, leadRules.user] : k.senders;

    // A worker under the runner needs a lead (its work room and account) and a repository to work in (prepare writes the config
    // into the slot). Refused before anything is touched.
    const runner = this.d.runner && repos.length ? this.d.runner : undefined;
    if (runner && (!leadRules?.room || !leadRules.user)) return asVerdict(refuse("runner_needs_lead", `a worker for lead ${lead ?? "(none)"} needs room and user in [lead.<name>] of dispatch.toml: the runner is told the work room and whom to report to`));

    // Half one: the profile, on the slot's own account. Nothing has been started, so a refusal here leaves nothing to
    // undo, and no other slot is tried: the superagent chose this one.
    let profileId: string;
    let accessToken: string | undefined;
    try {
      ({ profileId, accessToken } = await this.d.owner.create({ slotAccount: decision.account, template: k.template, label: name, senders, rooms, spaces: k.spaces }));
    } catch (e) {
      return this.koushiFailure(e, "no agent was started");
    }

    // The runner's config: the job's thread is opened first (the brief, as the superagent, mentioning the slot), so the
    // runner starts with a thread to follow. The config holds the token: it goes to `agentd prepare` on its standard input
    // (also over SSH) and is never written to a file here; agentd writes it into the slot with mode 0600.
    let threadRoot: string | undefined;
    let runnerConfig: string | undefined;
    if (runner) {
      try {
        if (!accessToken) throw new Error("the owner port issued no access token for the slot");
        const room = leadRules!.room!;
        threadRoot = await runner.openJob(room, `Job ${job} for ${lead}${step ? ` (step ${step})` : ""}.${brief ? `\n\n${brief}` : ""}`, [decision.account]);
        runnerConfig = JSON.stringify({
          homeserver: runner.homeserverUrl, user_id: decision.account, access_token: accessToken, room_id: room, thread_root: threadRoot, lead: leadRules!.user,
          allowed_senders: [...new Set([leadRules!.user!, runner.superagent])], wake_budget: { max: runner.wake.max, window_seconds: runner.wake.windowSeconds },
        }, null, 2) + "\n";
      } catch (e) {
        return asVerdict(refuse("runner_setup_failed", `could not set up the runner for ${slot} (${errText(e)}); ${await this.undoProfile(profileId)}${await this.abandonThread(runner, leadRules?.room, threadRoot, leadRules?.user, job, "the runner could not be set up")}`), "failed");
      }
    }

    // Between the halves: the superagent's order to prepare the slot it chose (clean directory, clones, facts, cache).
    // A job with no repositories gets no preparation; the agent starts in the slot's directory as it is.
    let prepared: PrepareReport | undefined;
    let leftover: unknown;
    if (repos.length) {
      const previous = this.d.book.list().filter((w) => w.slot === decision.account && w.endedAt).sort((x, y) => y.startedAt.localeCompare(x.startedAt))[0];
      try {
        prepared = await this.d.agentd.prepare(k.machine, { slot, repos, job, ...(step ? { step } : {}), ...((k.machine && this.d.cfg.machines[k.machine]?.factsDir) || this.d.cfg.factsDir ? { facts: (k.machine && this.d.cfg.machines[k.machine]?.factsDir) || this.d.cfg.factsDir } : {}), ...(runnerConfig ? { runner: runnerConfig } : {}) });
      } catch (e) {
        return asVerdict(refuse("prepare_failed", `agentd on ${k.machine} could not prepare slot ${slot} (${errText(e)}); ${await this.undoProfile(profileId)}${await this.abandonThread(runner, leadRules?.room, threadRoot, leadRules?.user, job, `slot ${slot} could not be prepared (${errText(e)})`)}`), "failed");
      }
      if (prepared.archived) leftover = { ...prepared.archived, notify: ["superagent", ...(previous?.lead ? [`lead:${previous.lead}`] : [])], message: `slot ${slot} held unpushed work from job ${prepared.archived.previousJob}; moved to ${prepared.archived.path}` };
      cwd = prepared.dir;
    }

    // Half two: the agent. The record is written first, so a crash after the start leaves a book that knows it.
    const rec: WorkerRecord = { name, kind, caller, ...(leadRules ? { lead: leadRules.name } : {}), ...(threadRoot ? { thread: threadRoot } : {}), machine: k.machine, cwd: cwd ?? "", ...(repos.length ? { repos, readOnly: decision.readOnly, repo: repos[0] } : {}), profileId, slot: decision.account, startedAt: this.clock().toISOString(), ...(step ? { step } : {}), ...(prepared ? { clones: prepared.clones, factsDir: prepared.factsDir, job } : {}) };
    try {
      this.d.book.remove(name); // a slot is reused: the record of its previous (ended) worker gives way
      this.d.book.add(rec);
    } catch (e) {
      return asVerdict(refuse("state_unwritable", `could not record the worker (${errText(e)}); ${await this.undoProfile(profileId)}${await this.abandonThread(runner, leadRules?.room, threadRoot, leadRules?.user, job, "the dispatcher could not record the worker")}`), "failed");
    }
    try {
      await this.d.agentd.spawn(k.machine, { kind, name, cwd });
    } catch (e) {
      this.d.book.remove(name);
      return asVerdict(refuse("agentd_failed", `agentd on ${k.machine} did not start the worker (${errText(e)}); ${await this.undoProfile(profileId)}${await this.abandonThread(runner, leadRules?.room, threadRoot, leadRules?.user, job, `agentd on ${k.machine} did not start the worker`)}`), "failed");
    }
    if (decision.needsOwner && approval) this.d.approvals.consume(approval);
    // The replaced worker is told, in its own thread: silence is how two writers on one artifact happen.
    if (replacee && runner && leadRules?.room) {
      const target = replacee.thread ? { thread: replacee.thread } : undefined;
      try {
        if (target) await runner.noteInThread(leadRules.room, target.thread, `Worker ${name} (kind ${kind}) also runs step ${step}: it is the replacement. Stop writing to this step's branch or PR and end your turn.`, [replacee.slot]);
        else this.d.log?.(`replacement ${name} for step ${step}: the worker it replaces (${replacee.name}) has no recorded thread, so it could not be told`);
      } catch (e) { this.d.log?.(`replacement ${name}: the replaced worker ${replacee.name} could not be told (${errText(e)})`); }
    }
    // #263: a facts directory that was configured and copied nothing means the workers start without facts. The Mac had no
    // `facts/` at all, silently; the answer says so, with the machine and the path, so the lead can report it.
    const factsWanted = (k.machine && this.d.cfg.machines[k.machine]?.factsDir) || this.d.cfg.factsDir;
    const factsMissing = !!factsWanted && !!prepared && !prepared.factsDir ? `WARNING: the facts directory ${factsWanted} is configured for ${k.machine} but nothing was copied into the slot (there is no such directory on that machine): the worker starts without facts/. Report this in #sir.` : undefined;
    return granted({ name, kind, machine: k.machine, slot, account: decision.account, cwd, repos, read_only: decision.readOnly, profile_id: profileId, ...(threadRoot ? { room: leadRules!.room, thread_root: threadRoot } : {}), ...(prepared ? { clones: prepared.clones, facts_dir: prepared.factsDir, env: prepared.env } : {}), ...(leftover ? { leftover } : {}), ...(factsMissing ? { warning: factsMissing } : {}) });
  }

  /**
   * The job thread was opened (the brief, mentioning the slot) but the worker will not start: say so in that thread,
   * mentioning the lead, so nothing there looks like a live job and the lead is woken to see it. Best effort; says what happened.
   */
  private async abandonThread(runner: RunnerSetup | undefined, room: string | undefined, threadRoot: string | undefined, leadUser: string | undefined, job: string, why: string): Promise<string> {
    if (!runner || !room || !threadRoot) return "";
    try {
      await runner.noteInThread(room, threadRoot, `Job ${job} did NOT start and no worker runs for it: ${why}. Nothing in this thread is live; ask the superagent again if the work is still wanted.`, leadUser ? [leadUser] : []);
      return "; the job thread says it did not start";
    } catch (e) {
      return `; the job thread could NOT be told that the job did not start (${errText(e)})`;
    }
  }

  /**
   * Free the slots of workers whose turn ended and whose session is still alive (a worker started before the runner
   * released its own slot, or one whose release failed). The evidence is the session's own log: "turn end" with no
   * "turn start" after it. At most two, and only for the kind that is short of capacity. A worker whose log cannot be
   * read is left alone.
   */
  private async reapFinished(kind: string): Promise<string[]> {
    const out: string[] = [];
    for (const w of this.d.book.list()) {
      if (out.length >= 2) break;
      if (w.endedAt || w.kind !== kind) continue;
      let tail: string;
      try { tail = await this.d.agentd.tail(w.machine, w.name, 80); } catch { continue; }
      const marks = tail.split("\n").filter((l) => /turn start|turn end|the worker is released/.test(l));
      const last = marks[marks.length - 1] ?? "";
      if (!/turn end|released/.test(last)) continue;
      try { await this.d.agentd.kill(w.machine, w.name); } catch { continue; }
      this.d.book.update(w.name, { endedAt: this.clock().toISOString() });
      try { await this.d.owner.revoke(w.profileId); } catch { /* recover() takes it later */ }
      out.push(w.name);
    }
    return out;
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
    await this.reconcile(); // a worker that died on its own must not be shown "running"
    // `repo`, `step` and the clones travel too: a list of slots without what they work on is a list nobody can act on
    // (owner, 2026-12-06: "そもそも作業内容もわからない").
    return granted(this.mine(caller).map((w) => ({
      name: w.name, kind: w.kind, machine: w.machine, state: w.endedAt ? "ended" : "running", cwd: w.cwd,
      ...(w.repo ? { repo: w.repo } : {}), ...(w.step ? { step: w.step } : {}), ...(w.lead ? { lead: w.lead } : {}),
      ...(w.clones?.length ? { repos: w.clones.map((c) => c.repo) } : {}),
      started_at: w.startedAt, ...(w.endedAt ? { ended_at: w.endedAt } : {}),
    })));
  }

  /**
   * What a lead's program asks: which workers work for it, whoever started them. The caller is the lead's own, named
   * `lead-<lead>` after a `[lead.<lead>]` (with its own secret and no right to start anything), and it sees the workers of that lead only.
   */
  /** The first free slot of `kind`, in dispatch.toml order: the lookup the request check would have done anyway (#134). */
  private freeSlot(kind: string): string | undefined {
    const k = this.d.cfg.kinds[kind];
    if (!k) return undefined;
    const busy = new Set(this.d.book.list().filter((w) => !w.endedAt).map((w) => w.name));
    for (const account of k.slots) {
      const name = account.slice(1, account.indexOf(":"));
      if (!busy.has(name)) return name;
    }
    return undefined;
  }

  private async leadWorkers(caller: string): Promise<Verdict> {
    const lead = caller.startsWith("lead-") ? caller.slice(5) : undefined;
    if (!lead || !this.d.cfg.leads[lead]) return asVerdict(refuse("not_a_lead", `${caller} is not the caller of a configured lead (lead-<name>)`));
    await this.reconcile();
    // `step` travels too: a lead can then tell a live serve from a stale binding (#45 — a step could not be staffed
    // because a worker that had stopped serving it still had its name on the step).
    const mineRows = this.d.book.list().filter((w) => w.lead === lead);
    // The target is the lead's own (`leads/<id>.toml`): the dispatcher publishes the capacity, the lead compares.
    const target = undefined as number | undefined;
    // `capacity` is the free slots per kind this lead may start, and `occupancy` is its own count against the target (#132): an
    // idle swarm is then a number the lead reads, not something it discovers an hour later.
    // A lead starts no worker itself (the superagent places them), so the capacity it needs to see is what the *superagent*
    // could start: free slots per kind across the whole book, which is the number that says "there is room for more work".
    const kinds = this.d.cfg.callers.superagent?.mayStart ?? Object.keys(this.d.cfg.kinds);
    const capacity: Record<string, number> = {};
    for (const k of kinds) {
      const busy = this.d.book.list().filter((w) => !w.endedAt && w.kind === k).length;
      capacity[k] = Math.max(0, this.d.cfg.kinds[k].slots.length - busy);
    }
    const occupancy = { running: mineRows.filter((w) => !w.endedAt).length, ...(target !== undefined ? { target } : {}) };
    return granted({ workers: mineRows.map((w) => ({ name: w.name, kind: w.kind, machine: w.machine, state: w.endedAt ? "ended" : "running", ...(w.step ? { step: w.step } : {}), started_at: w.startedAt, ...(w.endedAt ? { ended_at: w.endedAt } : {}) })), capacity, occupancy });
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
    if ("outcome" in w) {
      // The record may be gone (a prune after the worker ended) while its log is still on the machine: a tail is a read,
      // and refusing it with "unknown worker" when the log exists is the inconsistency reported in #79.
      const name = str(a.name);
      if (name && (w as Verdict).reason === "unknown_worker") {
        const lines = a.lines === undefined ? undefined : a.lines;
        for (const machine of Object.keys(this.d.cfg.machines)) {
          try {
            const text = await this.d.agentd.tail(machine, name, lines as number | undefined);
            if (text && !/no such worker/.test(text)) return granted(text);
          } catch { /* that machine does not have it */ }
        }
      }
      return w;
    }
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
      caller, may_start: rules.mayStart, max_concurrent: rules.maxConcurrent, needs_owner: rules.needsOwner,
      leads: Object.keys(this.d.cfg.leads),
      running: Object.fromEntries(rules.mayStart.map((k) => [k, mine.filter((w) => w.kind === k).length])), koushi,
    });
  }
}

/**
 * The lead's full instructions, appended to a one-line brief: the file it wrote (`reports/<step>-*.md`, newest) is where
 * the prohibitions and the acceptance criteria live, and a worker that gets only the one-liner has to guess them (#49).
 * Idempotent: a brief that already quotes the file is returned unchanged.
 */
export function withLeadDetails(brief: string, memory: string | undefined, step: string | undefined): string {
  // A `details:` path is a path on the machine that wrote the request — the Mac — and a slot on another host cannot read it
  // (#137). The dispatcher runs where the file is, so it inlines the text and the worker gets the brief, not a pointer.
  const inline = (text: string): string => {
    const m = /^\s*details:\s*(\S+)\s*$/m.exec(text);
    if (!m) return text;
    try {
      const body = readFileSync(m[1], "utf8").trim();
      if (!body) return text;
      return text.replace(m[0], `## The lead's full instructions (${m[1].split("/").pop()})\n${body}`);
    } catch { return text; }
  };
  brief = inline(brief);
  if (!memory || !step || brief.includes("## The lead's full instructions")) return brief;
  try {
    const file = readdirSync(join(memory, "reports")).filter((f) => f.startsWith(`${step}-`) && f.endsWith(".md")).sort().pop();
    if (!file) return brief;
    const text = readFileSync(join(memory, "reports", file), "utf8");
    if (!text.trim() || brief.includes(text.trim().slice(0, 60))) return brief;
    return `${brief}\n\n## The lead's full instructions (${file})\n${text}`.trim();
  } catch { return brief; }
}
