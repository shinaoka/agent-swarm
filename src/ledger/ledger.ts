import { existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Clock, appendJsonl, ensureDir, iso, readJsonl, systemClock } from "../util.js";
import { Actor, CHECKABLE, DoneWhen, LedgerEvent, NewEvent, Plan, Step, StepState, Verdict, WorkerRequest } from "./types.js";

export class LedgerError extends Error {}

export interface StepInput {
  key?: string; // refers to this step in `after` of the same plan
  title: string;
  detail?: string;
  after?: string[]; // keys of the same plan, or existing step ids
  done_when: DoneWhen;
  owner_of_step?: string;
  planned_start?: string;
  planned_end?: string;
}

/**
 * The task ledger. `events.jsonl` is the truth; `state.sqlite` is rebuilt from it.
 * Every rule the model must not break is enforced here, not in the prompt.
 */
export class Ledger {
  readonly eventsPath: string;
  private db: DatabaseSync;
  private seq = 0;

  constructor(private root: string, private clock: Clock = systemClock) {
    this.eventsPath = join(root, "tasks", "events.jsonl");
    ensureDir(dirname(this.eventsPath));
    this.db = new DatabaseSync(join(root, "tasks", "state.sqlite"));
    this.rebuild();
  }

  /** Drop the cache and replay the log. */
  rebuild(): void {
    this.db.exec(`
      drop table if exists plans; drop table if exists steps; drop table if exists requests; drop table if exists verdicts; drop table if exists meta;
      create table plans (id text primary key, json text not null);
      create table steps (id text primary key, plan text not null, state text not null, json text not null);
      create table requests (id text primary key, json text not null);
      create table verdicts (seq integer primary key, json text not null);
      create table meta (k text primary key, v text);`);
    this.seq = 0;
    for (const e of readJsonl<LedgerEvent>(this.eventsPath)) this.apply(e);
  }

  // ---- reading -------------------------------------------------------------

  plans(): Plan[] {
    return this.db.prepare("select json from plans order by rowid").all().map((r: any) => JSON.parse(r.json));
  }
  plan(id: string): Plan | undefined {
    const r: any = this.db.prepare("select json from plans where id = ?").get(id);
    return r && JSON.parse(r.json);
  }
  step(id: string): Step | undefined {
    const r: any = this.db.prepare("select json from steps where id = ?").get(id);
    return r && JSON.parse(r.json);
  }
  steps(filter: { plan?: string; state?: StepState } = {}): Step[] {
    return this.db
      .prepare("select json from steps where (?1 is null or plan = ?1) and (?2 is null or state = ?2) order by rowid")
      .all(filter.plan ?? null, filter.state ?? null)
      .map((r: any) => JSON.parse(r.json));
  }
  events(sinceSeq = 0): LedgerEvent[] {
    return readJsonl<LedgerEvent>(this.eventsPath).filter((e) => e.seq > sinceSeq);
  }
  verdicts(repo: string, pr: number): Verdict[] {
    return this.db
      .prepare("select json from verdicts order by seq")
      .all()
      .map((r: any) => JSON.parse(r.json) as Verdict)
      .filter((v) => v.repo === repo && v.pr === pr);
  }
  /** The lead's worker requests, oldest first. Open ones have no `outcome`. */
  workerRequests(): WorkerRequest[] {
    return this.db.prepare("select json from requests order by rowid").all().map((r: any) => JSON.parse(r.json));
  }
  /** Steps whose dependencies are all done, still `todo`, not yet announced. A plan needs nobody's approval. */
  readySteps(): Step[] {
    return this.steps({ state: "todo" }).filter((s) => !s.ready_notified && this.isStartable(s));
  }
  isStartable(s: Step): boolean {
    const p = this.plan(s.plan);
    return !!p && !p.needs_owner && s.after.every((a) => this.step(a)?.state === "done");
  }

  // ---- writing ---------------------------------------------------------------

  private emit(e: NewEvent): LedgerEvent {
    const ev = { ...e, seq: this.seq + 1, time: iso(this.clock()) } as LedgerEvent;
    appendJsonl(this.eventsPath, ev);
    this.apply(ev);
    return ev;
  }

  /** Record a worker request the lead has posted in `#sir`. An id already recorded is not recorded twice. */
  recordWorkerRequest(r: Omit<WorkerRequest, "requested" | "outcome" | "note">, actor: Actor): void {
    if (this.workerRequests().some((x) => x.id === r.id)) return;
    if (r.step && !this.step(r.step)) throw new LedgerError(`no such step: ${r.step}`);
    this.emit({ type: "worker_requested", request: r, actor });
  }

  /** The superagent answered: a worker was started, or the request was refused for good. A request told to wait stays open. */
  answerWorkerRequest(id: string, outcome: "started" | "refused", note: string | undefined, actor: Actor): boolean {
    const r = this.workerRequests().find((x) => x.id === id);
    if (!r || r.outcome) return false;
    this.emit({ type: "worker_request_answered", id, outcome, note, actor });
    return true;
  }

  /** Create a plan with steps. Its steps may start at once: the owner is asked only what the rules reserve. */
  createPlan(input: { title: string; thread?: string; instruction?: string; steps: StepInput[] }, actor: Actor): { plan: Plan; steps: Step[] } {
    if (!input.steps.length) throw new LedgerError("a plan needs at least one step");
    const planId = `p${this.plans().length + 1}`;
    const keyToId = new Map<string, string>();
    input.steps.forEach((s, i) => keyToId.set(s.key ?? String(i + 1), `${planId}.${i + 1}`));
    for (const s of input.steps) this.validateCondition(s.done_when);
    const plan: Plan = {
      id: planId, title: input.title, thread: input.thread, instruction: input.instruction,
      created: iso(this.clock()),
    };
    this.emit({ type: "plan_created", plan, actor });
    const steps = input.steps.map((s, i) => {
      const id = `${planId}.${i + 1}`;
      const after = (s.after ?? []).map((k) => {
        const r = keyToId.get(k) ?? (this.step(k) ? k : undefined);
        if (!r) throw new LedgerError(`unknown dependency "${k}" in step "${s.title}"`);
        return r;
      });
      this.emit({
        type: "step_added", actor,
        step: {
          id, plan: planId, title: s.title, detail: s.detail ?? "", after, done_when: s.done_when,
          owner_of_step: s.owner_of_step ?? "superagent", instruction: input.instruction,
          planned_start: s.planned_start, planned_end: s.planned_end,
        },
      });
      return this.step(id)!;
    });
    return { plan: this.plan(planId)!, steps };
  }

  addStep(planId: string, s: StepInput, actor: Actor): Step {
    if (!this.plan(planId)) throw new LedgerError(`no such plan: ${planId}`);
    this.validateCondition(s.done_when);
    const id = `${planId}.${this.steps({ plan: planId }).length + 1}`;
    const after = (s.after ?? []).map((k) => {
      if (!this.step(k)) throw new LedgerError(`unknown dependency "${k}"`);
      return k;
    });
    this.emit({
      type: "step_added", actor,
      step: { id, plan: planId, title: s.title, detail: s.detail ?? "", after, done_when: s.done_when, owner_of_step: s.owner_of_step ?? "superagent", planned_start: s.planned_start, planned_end: s.planned_end },
    });
    return this.step(id)!;
  }

  /**
   * Move a step. `evidence` is what proves it: for `done` by the program, the check's
   * output; for `owner_confirms`, the owner's Matrix event id.
   */
  setState(
    stepId: string, to: StepState,
    a: { actor: Actor; reason?: string; waiting_on?: string; until?: string; question?: string; evidence?: string },
  ): Step {
    const s = this.step(stepId);
    if (!s) throw new LedgerError(`no such step: ${stepId}`);
    if (s.state === "done" || s.state === "dropped") throw new LedgerError(`${stepId} is ${s.state} and cannot change`);
    if (to === s.state && to !== "waiting") throw new LedgerError(`${stepId} is already ${to}`);
    switch (to) {
      case "todo":
        throw new LedgerError("a step does not go back to todo");
      case "active": {
        const open = s.after.filter((x) => this.step(x)?.state !== "done");
        if (open.length) throw new LedgerError(`${stepId} waits for ${open.join(", ")}`);
        break;
      }
      case "waiting": {
        if (!a.until || Number.isNaN(Date.parse(a.until))) throw new LedgerError("waiting needs `until`: the time to check again (ISO 8601)");
        if (Date.parse(a.until) <= this.clock().getTime()) throw new LedgerError("`until` must be in the future");
        if (!a.waiting_on) throw new LedgerError("waiting needs `waiting_on`: what the step waits for");
        break;
      }
      case "needs_owner":
        if (!a.question) throw new LedgerError("needs_owner needs `question`: one question to the owner");
        break;
      case "done": {
        if (CHECKABLE(s.done_when)) {
          if (a.actor !== "program") throw new LedgerError(`${stepId} is done when ${s.done_when.type}; only the program sets done, after checking it`);
        } else if (a.actor !== "program" && !this.isOwnerEvent(a.evidence)) {
          throw new LedgerError("owner_confirms needs the owner's Matrix event id as evidence");
        }
        if (!a.evidence) throw new LedgerError("done needs evidence");
        break;
      }
      case "dropped": {
        if (!a.reason) throw new LedgerError("dropping needs a reason");
        break;
      }
    }
    this.emit({ type: "state_changed", step: stepId, to, actor: a.actor, reason: a.reason, waiting_on: a.waiting_on, until: a.until, question: a.question, evidence: a.evidence });
    if (to === "dropped") {
      const dependents = this.steps({ plan: s.plan }).filter((d) => d.after.includes(stepId) && d.state !== "done" && d.state !== "dropped");
      if (dependents.length) {
        this.emit({ type: "plan_flagged", plan: s.plan, actor: "program", reason: `${stepId} was dropped (${a.reason}) but ${dependents.map((d) => d.id).join(", ")} depend on it` });
      }
    }
    return this.step(stepId)!;
  }

  /** Clear the owner-needed flag of a plan after the owner decided. */
  clearFlag(planId: string, ownerEvent: string): void {
    if (!this.isOwnerEvent(ownerEvent)) throw new LedgerError("clearing the flag needs the owner's Matrix event id");
    this.emit({ type: "plan_unflagged", plan: planId, actor: "owner", evidence: ownerEvent });
  }

  addLink(stepId: string, link: string, actor: Actor): void {
    if (!this.step(stepId)) throw new LedgerError(`no such step: ${stepId}`);
    this.emit({ type: "link_added", step: stepId, link, actor });
  }

  /** Fill in the PR number (or similar) of an existing condition. The condition's type cannot change. */
  fillCondition(stepId: string, patch: Partial<{ pr: number }>, actor: Actor): void {
    const s = this.step(stepId);
    if (!s) throw new LedgerError(`no such step: ${stepId}`);
    if (!("pr" in s.done_when)) throw new LedgerError("only pr_merged and review_passed take a PR number");
    this.emit({ type: "condition_updated", step: stepId, done_when: { ...s.done_when, ...patch } as DoneWhen, actor });
  }

  markReady(stepId: string): void {
    this.emit({ type: "step_ready", step: stepId, actor: "program" });
  }

  /** Only the subagent and worker machinery calls this; the superagent has no tool for it. */
  recordVerdict(v: Verdict, actor: Actor): void {
    if (v.by === "superagent") throw new LedgerError("the superagent does not review");
    if (v.by.startsWith("lead:")) throw new LedgerError("a lead does not review");
    this.emit({ type: "review_verdict", verdict: v, actor });
  }

  digestPosted(): void {
    this.emit({ type: "digest_posted", actor: "program" });
  }

  /** Set by the daemon: tells the ledger which Matrix event ids are the owner's. */
  ownerEvents: (id: string) => boolean = () => false;
  private isOwnerEvent(id?: string): boolean {
    return !!id && this.ownerEvents(id);
  }

  private validateCondition(d: DoneWhen): void {
    const need: Record<string, string[]> = {
      pr_merged: ["repo"], issue_closed: ["repo", "issue"], tag_exists: ["repo", "tag"], release_published: ["repo", "tag"],
      package_published: ["registry", "name", "version"], ci_green: ["repo", "ref", "workflow"], review_passed: ["repo"],
      gate: ["script"], owner_confirms: [],
    };
    const fields = need[d.type];
    if (!fields) throw new LedgerError(`unknown done_when type: ${(d as any).type}`);
    for (const f of fields) if ((d as any)[f] === undefined) throw new LedgerError(`done_when ${d.type} needs ${f}`);
  }

  // ---- reducer ---------------------------------------------------------------

  private apply(e: LedgerEvent): void {
    this.seq = Math.max(this.seq, e.seq);
    const putStep = (s: Step) => this.db.prepare("insert or replace into steps(id, plan, state, json) values (?,?,?,?)").run(s.id, s.plan, s.state, JSON.stringify(s));
    const putPlan = (p: Plan) => this.db.prepare("insert or replace into plans(id, json) values (?,?)").run(p.id, JSON.stringify(p));
    const touch = (id: string, f: (s: Step) => void) => {
      const s = this.step(id);
      if (!s) return;
      f(s);
      s.updated = e.time;
      putStep(s);
    };
    switch (e.type) {
      case "plan_created": putPlan(e.plan); break;
      case "plan_approved": break; // legacy event of the phase-1 approval rule: kept so an old log replays, changes nothing
      case "plan_flagged": { const p = this.plan(e.plan); if (p) putPlan({ ...p, needs_owner: e.reason }); break; }
      case "plan_unflagged": { const p = this.plan(e.plan); if (p) { delete p.needs_owner; putPlan(p); } break; }
      case "step_added": putStep({ state: "todo", links: [], ...e.step, updated: e.time } as Step); break;
      case "state_changed":
        touch(e.step, (s) => {
          s.state = e.to;
          s.waiting_on = e.to === "waiting" ? e.waiting_on : undefined;
          s.until = e.to === "waiting" ? e.until : undefined;
          s.question = e.to === "needs_owner" ? e.question : undefined;
        });
        break;
      case "link_added": touch(e.step, (s) => { if (!s.links.includes(e.link)) s.links.push(e.link); }); break;
      case "condition_updated": touch(e.step, (s) => { s.done_when = e.done_when; }); break;
      case "step_ready": touch(e.step, (s) => { s.ready_notified = true; }); break;
      case "review_verdict": this.db.prepare("insert into verdicts(seq, json) values (?,?)").run(e.seq, JSON.stringify(e.verdict)); break;
      case "worker_requested": this.db.prepare("insert or replace into requests(id, json) values (?,?)").run(e.request.id, JSON.stringify({ ...e.request, requested: e.time })); break;
      case "worker_request_answered": {
        const r: any = this.db.prepare("select json from requests where id = ?").get(e.id);
        if (r) this.db.prepare("update requests set json = ? where id = ?").run(JSON.stringify({ ...JSON.parse(r.json), outcome: e.outcome, note: e.note }), e.id);
        break;
      }
      case "digest_posted": this.db.prepare("insert or replace into meta(k, v) values ('digest_seq', ?)").run(String(e.seq)); break;
    }
  }

  lastDigestSeq(): number {
    const r: any = this.db.prepare("select v from meta where k = 'digest_seq'").get();
    return r ? Number(r.v) : 0;
  }

  close(): void {
    this.db.close();
  }
}

export function removeLedgerState(root: string): void {
  for (const f of ["state.sqlite", "state.sqlite-wal", "state.sqlite-shm"]) {
    const p = join(root, "tasks", f);
    if (existsSync(p)) rmSync(p);
  }
}
