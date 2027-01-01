import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Clock, appendJsonl, ensureDir, iso, readJsonl, systemClock } from "../util.js";
import { Derivation, Observation, derive } from "./derive.js";
import { Kind, KindError, Kinds, frameworkKinds } from "./kinds.js";
import { Actor, Artifact, CHECKABLE, DoneWhen, Handle, LedgerEvent, NewEvent, Plan, Step, StepState, Verdict, WorkerRequest } from "./types.js";


/** What a step is about, as `repo#N`: from its handle, its condition, or the first reference in its title. */
/**
 * What a checkable condition still lacks to settle from the world (#203): `pr_merged` with no PR in `done_when` or the
 * handle, a `tag_exists`/`package_published`/`ci_green` missing its tag, name or ref, ... Undefined when it can settle.
 */
export function conditionMissing(d: DoneWhen, s?: { handle?: Handle }): string | undefined {
  switch (d.type) {
    case "pr_merged": return d.pr || typeof s?.handle?.pr === "number" ? undefined : "pr_merged names no PR (done_when.pr and handle.pr are both absent)";
    // checkCondition reads review_passed's PR from done_when only (it does not fall back to the handle), so a handle PR
    // does not make this condition settle-able.
    case "review_passed": return d.pr !== undefined ? undefined : "review_passed names no PR";
    case "issue_closed": return d.repo && typeof d.issue === "number" ? undefined : "issue_closed names no issue";
    case "tag_exists": return d.tag ? undefined : "tag_exists names no tag";
    case "release_published": return d.tag ? undefined : "release_published names no tag";
    case "package_published": return d.registry && d.name && d.version ? undefined : "package_published names no registry/name/version";
    case "ci_green": return d.repo && d.ref && d.workflow ? undefined : "ci_green names no repo/ref/workflow";
    case "gate": return d.script ? undefined : "gate names no script";
    default: return undefined;
  }
}

/**
 * #207 B: does the owner's message name what this plan publishes? A message that names `crate version` (or `crate@version`)
 * of a `package_published` step, or the repository basename with that version, binds the plan's owner_confirms step without
 * the owner having to know a step id that is local to one ledger.
 */
export function namesPlanPublish(body: string, steps: Step[]): boolean {
  return (steps.filter((x) => x.done_when.type === "package_published") as Array<Step & { done_when: Extract<DoneWhen, { type: "package_published" }> }>).some((p) => namesPublished(body, p, steps));
}

/** The repository basenames a plan's steps touch (used to match a message that names the repository and a version). */
function reposOf(steps: Step[]): string[] {
  const repos = new Set<string>();
  for (const x of steps) {
    if (x.handle?.repo) repos.add(String(x.handle.repo).split("/").pop()!);
    if (x.done_when.type === "package_published" && x.done_when.repo) repos.add(x.done_when.repo.split("/").pop()!);
  }
  return [...repos];
}

/** #318: does the message name this crate (its repository) at this version? */
function namesCrateVersion(body: string, crate: string, version: string, repos: string[]): boolean {
  if (!version || !crate) return false;
  const esc = (s: string) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const named = (token: string, version: string) => new RegExp(`(^|[^A-Za-z0-9_-])${esc(token)}\\s*(?:@|v|:|：)?\\s*v?${esc(version.replace(/^v/, ""))}(?![0-9.])`, "i").test(body);
  return named(crate, version) || repos.some((r) => named(r, version));
}

/** #210: does the message name this one publishable crate (or its repository with that version)? */
function namesPublished(body: string, pub: Step & { done_when: Extract<DoneWhen, { type: "package_published" }> }, steps: Step[]): boolean {
  // #282: a malformed publish step (no crate or version) must not crash the owner's confirmation with a TypeError from
  // `.replace`; it simply names nothing.
  return namesCrateVersion(body, String(pub.done_when.name ?? ""), String(pub.done_when.version ?? ""), reposOf(steps));
}

/**
 * #318: the crate@version an owner_confirms step itself declares in its `done_when` (optional name/version): the step says
 * which release it is about, so a multi-crate message cannot be ambiguous over it.
 */
function ownPublish(s: Step): { name: string; version: string } | undefined {
  if (s.done_when.type !== "owner_confirms") return undefined;
  const d = s.done_when as { name?: string; version?: string };
  return typeof d.name === "string" && d.name && typeof d.version === "string" && d.version ? { name: d.name, version: d.version } : undefined;
}

/**
 * #318: does `step` depend on `id` through its `after` chain (within the plan)? A publish is gated by its approval through
 * the tag_exists / gate steps in between (approval → tag_exists → package_published), not only when it names the approval
 * directly in `after`; missing that hop made the plan look "legacy" and bound every open owner_confirms step of the plan.
 */
function dependsOn(step: Step, id: string, planSteps: Step[], seen: Set<string> = new Set()): boolean {
  if (seen.has(step.id)) return false;
  seen.add(step.id);
  for (const a of step.after ?? []) {
    if (a === id) return true;
    const p = planSteps.find((x) => x.id === a);
    if (p && dependsOn(p, id, planSteps, seen)) return true;
  }
  return false;
}

/** Does a `package_published` step depend on this owner confirmation (the approval that gates the publish)? */
function gatesAPublish(step: Step, planSteps: Step[]): boolean {
  return planSteps.some((x) => x.done_when.type === "package_published" && dependsOn(x, step.id, planSteps));
}

/**
 * #207/#210: the owner_confirms steps a message binds to **by what they gate**: the approval a `package_published` step
 * depends on, for a crate@version the message names. Another owner decision in the same plan is not bound by the release.
 */
export function publishApprovalSteps(body: string, planSteps: Step[]): string[] {
  const pubs = planSteps.filter((x) => x.done_when.type === "package_published") as Array<Step & { done_when: Extract<DoneWhen, { type: "package_published" }> }>;
  const out: string[] = [];
  for (const s of planSteps) {
    if (s.done_when.type !== "owner_confirms") continue;
    if (pubs.some((p) => dependsOn(p, s.id, planSteps) && namesPublished(body, p, planSteps))) out.push(s.id);
  }
  return out;
}

/**
 * #306: the sections of a message that name a lead ("For lead-hpc, ..."), cut at the next lead mention. A message that
 * names leads is read per lead: a different lead's section cannot bind this lead's step, even when the step id is the same
 * (p60.1 exists in two leads' ledgers). A message that names no lead keeps the #207 E behaviour (a bare step id matches).
 */
function leadSections(body: string, leadId: string): string[] | undefined {
  const marks: Array<{ lead: string; at: number }> = [];
  for (const m of body.matchAll(/\blead(?:[:\-]\s*|\s+)([a-z0-9][a-z0-9-]*)/gi)) marks.push({ lead: m[1].toLowerCase(), at: m.index ?? 0 });
  if (!marks.length) return undefined;
  const mine = marks.filter((m) => m.lead === leadId.toLowerCase());
  return mine.map((m) => {
    const next = marks.find((x) => x.at > m.at);
    return body.slice(m.at, next ? next.at : body.length);
  });
}

/** #207 E/B: does the owner's message name this step (its id), or what its plan publishes? */
export function ownerMessageAboutStep(body: string, step: Step, planSteps: Step[], leadId?: string): boolean {
  const idRe = new RegExp(`(^|[^\\w.])${step.id.replace(/\./g, "\\.")}($|[^\\w])`);
  // #318: an owner_confirms step that declares its own crate@version is about that release only; another step of the plan
  // does not wake for a different crate of the same plan.
  const about = (t: string) => {
    if (step.done_when.type !== "owner_confirms") return false;
    const own = ownPublish(step);
    return own ? namesCrateVersion(t, own.name, own.version, reposOf(planSteps)) : namesPlanPublish(t, planSteps);
  };
  if (leadId) {
    const sections = leadSections(body, leadId);
    if (sections !== undefined) return sections.some((t) => idRe.test(t) || about(t));
  }
  if (idRe.test(body)) return true;
  return about(body);
}

export function stepKey(s: { handle?: { repo?: string; issue?: number; pr?: number }; done_when?: { type: string; repo?: string; issue?: number; pr?: number }; title?: string }): string | undefined {
  const h = s.handle;
  if (h?.repo) {
    if (typeof h.issue === "number") return `${h.repo}#${h.issue}`;
    if (typeof h.pr === "number") return `${h.repo}#${h.pr}`;
  }
  const d = s.done_when;
  if (d && (d.type === "issue_closed" || d.type === "pr_merged") && d.repo) {
    const n = d.type === "issue_closed" ? d.issue : d.pr;
    if (typeof n === "number") return `${d.repo}#${n}`;
  }
  // #235: the title may write `repo #249` with a space, or the repository name without its owner (the step that bypassed
  // an owner hold was titled "tenferro-sci-rs #249: …"). A bare name counts when it looks like a repository name (a
  // hyphen), so "issue #249" does not become an artifact.
  const m = /([A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*|[A-Za-z0-9][A-Za-z0-9_.-]*-[A-Za-z0-9_.-]+)\s*#(\d+)/.exec(s.title ?? "");
  return m ? `${m[1]}#${m[2]}` : undefined;
}

/**
 * Whether two step keys name the same artifact: the same `owner/name#N`, or a key written without its owner on one side
 * (`tenferro-sci-rs#249` vs `tensor4all/tenferro-sci-rs#249`). The issue number must match (#235).
 */
export function sameArtifact(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const pa = /^(.*)#(\d+)$/.exec(a);
  const pb = /^(.*)#(\d+)$/.exec(b);
  if (!pa || !pb || pa[2] !== pb[2]) return false;
  const na = pa[1], nb = pb[1];
  return na === nb || na.endsWith(`/${nb}`) || nb.endsWith(`/${na}`) || na.endsWith(nb) || nb.endsWith(na);
}

/** The advice a duplicate is refused with: what to do instead of a copy. */
export const STEP_KEY_ADVICE = "Work the existing step (task_update to active, or a worker for it) instead of adding a copy; if it is genuinely finished or no longer wanted, move it with a reason, then add the new step.";

export class LedgerError extends Error {}

export interface StepInput {
  key?: string; // refers to this step in `after` of the same plan
  title: string;
  /** `notes` is the stored name; `detail` is accepted as the phase-1 spelling. */
  notes?: string;
  detail?: string;
  after?: string[]; // keys of the same plan, or existing step ids
  /** Absent: the kind's default, filled from the handle. */
  done_when?: DoneWhen;
  /** `owner_of_step` is accepted as the phase-1 spelling. */
  owner?: string;
  owner_of_step?: string;
  kind?: string;
  handle?: Handle;
  artifacts?: Artifact[];
  parent?: string;
  lane?: string;
  /** The machine this step needs to itself (issue #90): see `Step.exclusive_machine`. */
  exclusive_machine?: string;
  extra?: Record<string, unknown>;
  requested_by?: { from: string; event: string };
  delegated_by?: { from: string; event: string };
  planned_start?: string;
  planned_end?: string;
}

const COND_FIELDS: Record<string, string[]> = {
  pr_merged: ["repo"], issue_closed: ["repo", "issue"], tag_exists: ["repo", "tag"], release_published: ["repo", "tag"],
  package_published: ["registry", "name", "version"], ci_green: ["repo", "ref", "workflow"], review_passed: ["repo"],
  gate: ["script"], owner_confirms: [], children_done: [],
};

/** Memory file that says whose memory a directory is (see lead.ts). The superagent's memory has none. */
const MARKER = ".lead";

/**
 * A ledger, read-only: the events of one agent's `tasks/events.jsonl`, replayed in memory. It has no method that
 * writes, opens no database and creates nothing, so another agent's ledger can be read by code that has no way to
 * change it: the superagent reads every lead's through this class. A truncated last line is skipped, not repaired.
 */
export class LedgerView {
  readonly eventsPath: string;
  protected plansM = new Map<string, Plan>();
  protected stepsM = new Map<string, Step>();
  protected verdictsL: Verdict[] = [];
  protected requestsM = new Map<string, WorkerRequest>();
  protected digestSeq = 0;
  protected seq = 0;
  protected schemaSeen = false;
  /** What the last check saw in the world, per step: in memory only, replaced by every check. */
  readonly observed = new Map<string, Observation>();

  constructor(protected root: string, readonly scope: string) {
    this.eventsPath = join(root, "tasks", "events.jsonl");
    this.reload();
  }

  /** Read the other agent's file again. Cheap enough to call before every check. */
  refresh(): void {
    this.reload();
  }

  protected rawEvents(): LedgerEvent[] {
    return readJsonl<LedgerEvent>(this.eventsPath, { repair: false });
  }

  protected reload(): void {
    this.plansM.clear(); this.stepsM.clear(); this.verdictsL = []; this.requestsM.clear(); this.digestSeq = 0; this.seq = 0; this.schemaSeen = false;
    for (const e of this.rawEvents()) this.apply(e);
  }

  // ---- reading -------------------------------------------------------------

  plans(): Plan[] { return [...this.plansM.values()]; }
  plan(id: string): Plan | undefined { return this.plansM.get(id); }
  step(id: string): Step | undefined { return this.stepsM.get(id); }

  /**
   * The machine leases this ledger holds: a step that names an `exclusive_machine` and is still open (not done, dropped or
   * parked — a park is the owner saying "no action until then", and it releases the machine). `since` is the caller's
   * business: the ledger knows the step, not when its worker started.
   */
  leases(): Array<{ machine: string; step: string; title: string; owner: string; state: StepState }> {
    return this.steps()
      // A step that is not being worked now does not hold a machine: a wait releases the lease, as a park did (#90, #116).
      .filter((s) => s.exclusive_machine && s.state !== "done" && s.state !== "dropped" && s.state !== "parked" && s.state !== "waiting")
      .map((s) => ({ machine: s.exclusive_machine!, step: s.id, title: s.title, owner: s.owner, state: s.state }));
  }
  /**
   * #235: an **owner hold** on an artifact: an open step about `key` that is `waiting` for a time that has not come, or
   * `needs_owner`. Another step for the same issue, or a worker request for it, must not go around it until then (the
   * owner's "do not dispatch #249 before 2026-12-23 15:00" lived only in one step's `waiting` state and was bypassed).
   */
  issueHold(key: string | undefined, now: Date, except?: string): Step | undefined {
    if (!key) return undefined;
    return this.steps().find((s) => s.id !== except && s.state !== "done" && s.state !== "dropped" && sameArtifact(stepKey(s), key)
      && (s.state === "needs_owner" || (s.state === "waiting" && !!s.waiting?.until && Date.parse(s.waiting.until) > now.getTime())));
  }
  steps(filter: { plan?: string; state?: StepState } = {}): Step[] {
    return [...this.stepsM.values()].filter((s) => (!filter.plan || s.plan === filter.plan) && (!filter.state || s.state === filter.state));
  }
  events(sinceSeq = 0): LedgerEvent[] {
    return this.rawEvents().filter((e) => e.seq > sinceSeq);
  }
  /**
   * The evidence of the step's last `done` transition: for an `owner_confirms` step, `owner confirmed in <event>` (with the
   * handler when it was relayed). A Step does not carry it, so a reader that needs the words asks here (#152).
   */
  doneEvidence(stepId: string): string | undefined {
    const e = [...this.rawEvents()].reverse().find((x: any) => x.type === "state_changed" && x.step === stepId && x.to === "done") as any;
    return e?.evidence;
  }
  verdicts(repo: string, pr: number): Verdict[] {
    return this.verdictsL.filter((v) => v.repo === repo && v.pr === pr);
  }
  lastDigestSeq(): number { return this.digestSeq; }
  /** The lead's worker requests, oldest first. Open ones have no `outcome`. */
  workerRequests(): WorkerRequest[] { return [...this.requestsM.values()]; }

  /** Steps whose dependencies are all done, still `todo`, not yet announced. A plan needs nobody's approval. */
  readySteps(): Step[] {
    return this.steps({ state: "todo" }).filter((s) => !s.ready_notified && this.isStartable(s));
  }
  isStartable(s: Step): boolean {
    const p = this.plan(s.plan);
    if (!p || p.needs_owner) return false;
    // #203: a step whose completion is the owner's word, or whose checkable condition lacks what it must name, cannot be
    // taken by a worker: the selection used to offer it every time and the lead spent a turn deciding nothing could move.
    if (s.done_when.type === "owner_confirms") return false;
    if (conditionMissing(s.done_when, s)) return false;
    // #266: a dependency that is done or dropped is satisfied.
    return s.after.every((a) => { const d = this.step(a); return !d || d.state === "done" || d.state === "dropped"; });
  }

  /** State and ball, derived from what is stored and what the last check observed. */
  derive(s: Step): Derivation {
    return derive(s, { step: (id) => this.step(id), observation: (id) => this.observed.get(id) });
  }

  /** The steps whose `parent` is this one, here and (for the writable ledger) in the read-only ledgers of the leads. */
  children(id: string): Array<{ step: Step; ledger: string }> {
    return this.ownChildren(id).map((step) => ({ step, ledger: this.scope }));
  }
  protected ownChildren(id: string): Step[] {
    return this.steps().filter((s) => s.parent === id || s.parent === `${this.scope}:${id}`);
  }
  /** The id of a parent in this ledger, or `undefined` when it names another agent's ledger. */
  localParent(parent?: string): string | undefined {
    if (!parent) return undefined;
    if (parent.startsWith(`${this.scope}:`)) return parent.slice(this.scope.length + 1);
    return /^(sa|lead:[^:]+):/.test(parent) ? undefined : parent;
  }

  // ---- reducer ---------------------------------------------------------------

  protected apply(e: LedgerEvent): void {
    this.seq = Math.max(this.seq, e.seq);
    const touch = (id: string, f: (s: Step) => void) => {
      const s = this.stepsM.get(id);
      if (!s) return;
      f(s);
      s.updated = e.time;
    };
    switch (e.type) {
      case "schema": this.schemaSeen = true; break;
      case "plan_created": this.plansM.set(e.plan.id, e.plan); break;
      case "plan_approved": break; // legacy event of the phase-1 approval rule: kept so an old log replays, changes nothing
      case "plan_flagged": { const p = this.plansM.get(e.plan); if (p) this.plansM.set(p.id, { ...p, needs_owner: e.reason }); break; }
      // #266: an informational note: no flag, no wake (the dropped dependency already released the dependents).
      case "plan_note": break;
      case "plan_unflagged": { const p = this.plansM.get(e.plan); if (p) { const q = { ...p }; delete q.needs_owner; this.plansM.set(p.id, q); } break; }
      case "step_added": {
        // Phase-1 events: `owner_of_step` is the owner, `detail` the notes, and there is no kind, handle or artifact.
        const { owner_of_step, detail, ...raw } = e.step;
        this.stepsM.set(raw.id, {
          state: "todo", links: [], artifacts: [], ...raw,
          owner: raw.owner ?? owner_of_step ?? "superagent", notes: raw.notes ?? detail ?? "", created: e.time, updated: e.time,
        } as Step);
        break;
      }
      case "state_changed":
        touch(e.step, (s) => {
          s.state = e.to;
          // Phase-1 `waiting_on`/`until` and v2 `waiting: {on, until}` mean the same.
          const w = e.waiting ?? (e.waiting_on && e.until ? { on: e.waiting_on, until: e.until } : undefined);
          // #262: the structured link to the other agent's step travels with the wait.
          s.waiting = e.to === "waiting" ? w : undefined;
          s.parked = e.to === "parked" && e.review_at ? { reason: e.reason ?? "", review_at: e.review_at } : undefined;
          if (e.to === "dropped") s.dropped = { reason: e.reason ?? "" };
          s.question = e.to === "needs_owner" ? e.question : undefined;
        });
        break;
      case "kind_set": touch(e.step, (s) => { s.kind = e.kind; }); break;
      case "handle_set": touch(e.step, (s) => { s.handle = { ...s.handle, ...e.handle }; }); break;
      // #231: the question went to the owner in #sir (or the send failed and the step stays undelivered).
      case "question_asked": touch(e.step, (s) => { if (e.event) { s.question_event = e.event; s.question_at = e.at; } else { delete s.question_event; delete s.question_at; } }); break;
      // #240: an owner hold on the step's work (a merge, usually), and its release.
      case "hold_set": touch(e.step, (s) => { if (e.hold) s.hold = e.hold; else delete s.hold; }); break;
      case "step_owner_event": touch(e.step, (s) => { if (e.event) s.owner_event = e.event; else delete s.owner_event; }); break;
      case "artifact_added": touch(e.step, (s) => { s.artifacts = [...s.artifacts, e.artifact]; }); break;
      case "step_edited": touch(e.step, (s) => { const { extra, ...f } = e.fields; Object.assign(s, f); if (extra) s.extra = { ...s.extra, ...extra }; }); break;
      case "link_added": touch(e.step, (s) => { if (!s.links.includes(e.link)) s.links.push(e.link); }); break;
      case "condition_updated": touch(e.step, (s) => { s.done_when = e.done_when; }); break;
      case "step_ready": touch(e.step, (s) => { s.ready_notified = true; }); break;
      case "review_verdict": this.verdictsL.push(e.verdict); break;
      case "worker_requested": this.requestsM.set(e.request.id, { ...e.request, requested: e.time }); break;
      case "worker_request_answered": {
        const r = this.requestsM.get(e.id);
        if (r) this.requestsM.set(e.id, { ...r, ...(e.outcome ? { outcome: e.outcome, note: e.note } : {}), ...(e.thread ? { thread: e.thread } : {}) });
        break;
      }
      case "digest_posted": this.digestSeq = e.seq; break;
    }
  }
}

/** Another agent's ledger, opened for reading only (the superagent's view of each lead). */
export function openLedgerView(root: string, scope: string): LedgerView {
  return new LedgerView(root, scope);
}

/** What the writable ledger is built with. */
export interface LedgerOptions {
  /** `sa` for the superagent, `lead:<id>` for a lead: names this ledger in `parent` references. */
  scope?: string;
  kinds?: Kinds;
  /** The other agents' ledgers this one may read, never write. */
  peers?: () => LedgerView[];
}

/**
 * The task ledger of one agent. `tasks/events.jsonl` is the truth and is only ever appended to; the state is
 * replayed from it in memory. Every rule the model must not break is enforced here, not in the prompt.
 */
export class Ledger extends LedgerView {
  kinds: Kinds;
  peers: () => LedgerView[];
  private clock: Clock;

  constructor(root: string, clock: Clock = systemClock, opts: LedgerOptions = {}) {
    const scope = opts.scope ?? "sa";
    // One writer per ledger: a memory that is marked as a lead's is never the superagent's, nor another lead's.
    const marker = join(root, MARKER);
    const marked = existsSync(marker) ? readFileSync(marker, "utf8").trim() : undefined;
    if (marked !== undefined && scope !== `lead:${marked}`) throw new LedgerError(`refusing to open the ledger of lead ${marked} for writing as ${scope}: an agent writes only its own ledger`);
    ensureDir(dirname(join(root, "tasks", "events.jsonl")));
    super(root, scope);
    this.clock = clock;
    this.kinds = opts.kinds ?? frameworkKinds();
    this.peers = opts.peers ?? (() => []);
  }

  /** Replay the log (an alias of `refresh`, kept for the tests and tools that rebuild). */
  rebuild(): void {
    this.reload();
  }

  protected rawEvents(): LedgerEvent[] {
    return readJsonl<LedgerEvent>(this.eventsPath); // the owner repairs a cut last line
  }

  /** Re-read the other agents' ledgers before a check that looks at their steps. */
  refreshPeers(): void {
    this.peerViews();
  }

  /** The other leads' ledgers, re-read, read-only. */
  peerViews(): LedgerView[] {
    const v = this.peers();
    for (const p of v) p.refresh();
    return v;
  }

  children(id: string): Array<{ step: Step; ledger: string }> {
    const own = super.children(id);
    const ref = `${this.scope}:${id}`;
    const theirs = this.peerViews().flatMap((p) => p.steps().filter((s) => s.parent === ref).map((step) => ({ step, ledger: p.scope })));
    return [...own, ...theirs];
  }

  // ---- writing ---------------------------------------------------------------

  private emit(e: NewEvent): LedgerEvent {
    // The first event of a log is its schema: everything before a `schema` event is phase 1 (see docs/design.md).
    if (!this.schemaSeen) this.write({ type: "schema", version: 2, actor: "program" });
    return this.write(e);
  }
  private write(e: NewEvent): LedgerEvent {
    const ev = { ...e, seq: this.seq + 1, time: iso(this.clock()) } as LedgerEvent;
    appendJsonl(this.eventsPath, ev);
    this.apply(ev);
    return ev;
  }

  /** What a step may be given, checked: its kind exists and is well formed, its completion is allowed for the kind. */
  private prepare(s: StepInput): { done_when: DoneWhen; kind?: Kind } {
    let kind: Kind | undefined;
    try {
      if (s.kind !== undefined) {
        kind = this.kinds.get(s.kind);
        if (s.handle) this.kinds.checkHandle(kind, s.handle, false);
      } else if (s.handle) throw new KindError("a handle needs a kind: the kind says how the handle is checked");
      let when = s.done_when;
      if (!when && kind?.defaultDoneWhen) {
        const fields = COND_FIELDS[kind.defaultDoneWhen] ?? [];
        // The condition takes the handle's fields of its own names (`repo`, `pr`, `issue`, `tag`, `script`, ...).
        const own = ["repo", "pr", "issue", "tag", "ref", "workflow", "script", "registry", "name", "version"].filter((f) => s.handle?.[f] !== undefined);
        when = { type: kind.defaultDoneWhen, ...Object.fromEntries(own.map((f) => [f, s.handle![f]])) } as DoneWhen;
        // a PR number not known yet stays empty: `pr_merged` allows it
        const missing = fields.filter((f) => s.handle?.[f] === undefined);
        if (missing.length) throw new LedgerError(`step "${s.title}" needs done_when, or a handle with ${missing.join(", ")} for the default of kind ${kind.name} (${kind.defaultDoneWhen})`);
      }
      if (!when) throw new LedgerError(`step "${s.title}" needs done_when (its kind ${s.kind ?? "(none)"} has no default)`);
      this.validateCondition(when);
      if (kind && !kind.doneWhen.includes(when.type)) throw new KindError(`kind ${kind.name} cannot be completed by ${when.type} (it allows: ${kind.doneWhen.join(", ")})`);
      return { done_when: when, kind };
    } catch (e) {
      if (e instanceof KindError) throw new LedgerError(`step "${s.title}" refused: ${e.message}`);
      throw e;
    }
  }

  private newStep(s: StepInput, id: string, plan: string, after: string[], done_when: DoneWhen, instruction?: string): NewEvent {
    const step: Partial<Step> & Pick<Step, "id" | "plan" | "title" | "after" | "done_when"> = {
      id, plan, title: s.title, notes: s.notes ?? s.detail ?? "", after, done_when, owner: s.owner ?? s.owner_of_step ?? "", artifacts: s.artifacts ?? [],
    };
    if (s.exclusive_machine !== undefined) {
      const m = String(s.exclusive_machine).trim();
      if (!m || /\s/.test(m)) throw new LedgerError(`exclusive_machine must be a machine name, not ${JSON.stringify(s.exclusive_machine)}`);
      (step as any).exclusive_machine = m;
    }
    for (const k of ["kind", "handle", "parent", "lane", "extra", "requested_by", "delegated_by", "planned_start", "planned_end"] as const) if (s[k] !== undefined) (step as any)[k] = s[k];
    if (instruction) step.instruction = instruction;
    return { type: "step_added", step, actor: "" } as NewEvent;
  }

  /** Record a worker request the lead has posted in `#sir`. An id already recorded is not recorded twice. */
  recordWorkerRequest(r: Omit<WorkerRequest, "requested" | "outcome" | "note">, actor: Actor): void {
    if (this.workerRequests().some((x) => x.id === r.id)) return;
    if (r.step && !this.step(r.step)) throw new LedgerError(`no such step: ${r.step}`);
    this.emit({ type: "worker_requested", request: r, actor });
  }

  /** The superagent answered: a worker was started, or the request was refused for good. A request told to wait stays open. */
  /** Remember the job thread a request's answer named, so the lead can write into it (#53). */
  setRequestThread(id: string, thread: string, actor: Actor): void {
    if (this.workerRequests().some((r) => r.id === id && r.thread === thread)) return;
    this.emit({ type: "worker_request_answered", id, outcome: "started", note: undefined, thread, actor } as any);
  }

  answerWorkerRequest(id: string, outcome: "started" | "refused", note: string | undefined, actor: Actor): boolean {
    const r = this.workerRequests().find((x) => x.id === id);
    if (!r || r.outcome) return false;
    this.emit({ type: "worker_request_answered", id, outcome, note, actor });
    return true;
  }

  /** Create a plan with steps. Its steps may start at once: the owner is asked only what the rules reserve. */
  /**
   * Refuse a dependency graph with a cycle: every step in it would wait forever, and the stall check would report it as
   * "waiting" for the rest of the project's life. `extra` are the edges of steps that are not written yet.
   */
  private assertAcyclic(extra: Map<string, string[]> = new Map()): void {
    const edges = new Map<string, string[]>();
    for (const s of this.steps()) edges.set(s.id, s.after ?? []);
    for (const [id, after] of extra) edges.set(id, after);
    const mark = new Map<string, 0 | 1 | 2>();
    const stack: string[] = [];
    const visit = (id: string): void => {
      const m = mark.get(id) ?? 0;
      if (m === 2) return;
      if (m === 1) {
        const at = stack.indexOf(id);
        throw new LedgerError(`refused: a dependency cycle (${[...stack.slice(at), id].join(" -> ")}): every step in it would wait forever`);
      }
      mark.set(id, 1);
      stack.push(id);
      for (const dep of edges.get(id) ?? []) if (edges.has(dep)) visit(dep);
      stack.pop();
      mark.set(id, 2);
    };
    for (const id of edges.keys()) visit(id);
  }

  createPlan(input: { title: string; thread?: string; instruction?: string; delegated_by?: { from: string; event: string }; steps: StepInput[] }, actor: Actor): { plan: Plan; steps: Step[] } {
    if (!input.steps.length) throw new LedgerError("a plan needs at least one step");
    const planId = `p${this.plans().length + 1}`;
    const keyToId = new Map<string, string>();
    input.steps.forEach((s, i) => keyToId.set(s.key ?? String(i + 1), `${planId}.${i + 1}`));
    const prepared = input.steps.map((s) => this.prepare(s)); // everything is checked before anything is written
    // A plan may not bring a second open step about an artifact another step already holds (#122), and not two about the same
    // one inside itself either.
    const inPlan = new Set<string>();
    for (const s of input.steps) {
      this.checkOneStepPerKey(s);
      const k = stepKey(s);
      if (k && inPlan.has(k)) throw new LedgerError(`refused: ${k} appears twice in this plan; one step per artifact (${STEP_KEY_ADVICE})`);
      if (k) inPlan.add(k);
    }
    for (const s of input.steps) this.checkParent(s.parent, undefined, keyToId.values());
    const afters = input.steps.map((s) => (s.after ?? []).map((k) => {
      const r = keyToId.get(k) ?? (this.step(k) ? k : undefined);
      if (!r) throw new LedgerError(`unknown dependency "${k}" in step "${s.title}"`);
      return r;
    }));
    // Before anything is written: a cycle would leave the plan permanently stuck.
    this.assertAcyclic(new Map(input.steps.map((_, i) => [`${planId}.${i + 1}`, afters[i]])));
    const plan: Plan = { id: planId, title: input.title, thread: input.thread, instruction: input.instruction, created: iso(this.clock()) };
    this.emit({ type: "plan_created", plan, actor });
    const steps = input.steps.map((s, i) => {
      const id = `${planId}.${i + 1}`;
      const ev = this.newStep({ ...s, ...(input.delegated_by && !s.delegated_by ? { delegated_by: input.delegated_by } : {}), owner: s.owner ?? s.owner_of_step ?? "superagent" }, id, planId, afters[i], prepared[i].done_when, input.instruction);
      this.emit({ ...ev, actor } );
      return this.step(id)!;
    });
    return { plan: this.plan(planId)!, steps };
  }

  addStep(planId: string, s: StepInput, actor: Actor): Step {
    const plan = this.plan(planId);
    if (!plan) throw new LedgerError(`no such plan: ${planId}`);
    const { done_when } = this.prepare(s);
    this.checkParent(s.parent);
    this.checkOneStepPerKey(s);
    const id = `${planId}.${this.steps({ plan: planId }).length + 1}`;
    const after = (s.after ?? []).map((k) => {
      if (!this.step(k)) throw new LedgerError(`unknown dependency "${k}"`);
      return k;
    });
    this.assertAcyclic(new Map([[id, after]]));
    // A step added to an existing plan carries the plan's instruction (#216: it is work planned from that instruction).
    this.emit({ ...this.newStep({ ...s, owner: s.owner ?? s.owner_of_step ?? "superagent" }, id, planId, after, done_when, plan.instruction), actor } );
    return this.step(id)!;
  }

  /**
   * Move a step. `evidence` is what proves it: for `done` by the program, the check's
   * output; for `owner_confirms`, the owner's Matrix event id.
   */
  setState(
    stepId: string, to: StepState,
    a: { actor: Actor; reason?: string; waiting_on?: string; until?: string; review_at?: string; question?: string; evidence?: string; on_step?: { agent: string; step: string }; on_pr?: { repo: string; pr: number }; on_issue?: { repo: string; issue: number } },
  ): Step {
    const s = this.step(stepId);
    if (!s) throw new LedgerError(`no such step: ${stepId}`);
    if (s.state === "done" || s.state === "dropped") throw new LedgerError(`${stepId} is ${s.state} and cannot change`);
    if (to === s.state && to !== "waiting" && to !== "parked") throw new LedgerError(`${stepId} is already ${to}`);
    const future = (what: string, v?: string) => {
      if (!v || Number.isNaN(Date.parse(v))) throw new LedgerError(`${what}: the time to check again (ISO 8601)`);
      if (Date.parse(v) <= this.clock().getTime()) throw new LedgerError(`\`${what.split(" ")[0]}\` must be in the future`);
    };
    switch (to) {
      case "todo":
        throw new LedgerError("a step does not go back to todo");
      case "active": {
        // #266: `dropped` satisfies a dependency like `done` does. A step that was superseded no longer exists as work, and
        // leaving its dependents blocked made a plan unrecoverable in place (the only way out was a new step, which a hold
        // on the same issue refused).
        const open = s.after.filter((x) => { const d = this.step(x); return d && d.state !== "done" && d.state !== "dropped"; });
        if (open.length) throw new LedgerError(`${stepId} waits for ${open.join(", ")}`);
        const busy = s.lane ? this.steps().find((o) => o.id !== s.id && o.lane === s.lane && o.state === "active") : undefined;
        if (busy) throw new LedgerError(`lane ${s.lane} is in use by ${busy.id}: two steps on one lane do not run at once`);
        break;
      }
      case "waiting": {
        future("waiting needs `until`", a.until);
        if (!a.waiting_on) throw new LedgerError("waiting needs `waiting_on`: what the step waits for");
        break;
      }
      case "parked":
        // The park is gone (#116): it hid a step until the lead moved its own date forward, and 442 steps sat in it. A step
        // that waits says when and for what; a step that needs a decision says the question.
        throw new LedgerError("`parked` is not a state any more: use `waiting` with `waiting_on` and `until` (what you wait for, and when you look again), or `needs_owner` with the one question the owner must answer");
      case "needs_owner":
        if (!a.question) throw new LedgerError("needs_owner needs `question`: one question to the owner");
        break;
      case "done": {
        if (CHECKABLE(s.done_when)) {
          if (a.actor !== "program") throw new LedgerError(`${stepId} is done when ${s.done_when.type}; only the program sets done, after checking it`);
        } else if (a.actor !== "program") {
          throw new LedgerError(`${stepId} is done when the owner confirms; use owner_confirm with the owner's message that says so: only the program writes done`);
        }
        if (!a.evidence) throw new LedgerError("done needs evidence");
        break;
      }
      case "dropped": {
        if (!a.reason) throw new LedgerError("dropping needs a reason");
        break;
      }
    }
    this.emit({
      type: "state_changed", step: stepId, to, actor: a.actor, reason: a.reason, evidence: a.evidence, question: a.question,
      ...(to === "waiting" ? { waiting: { on: a.waiting_on!, until: a.until!, ...(a.on_step ? { on_step: a.on_step } : {}), ...(a.on_pr ? { on_pr: a.on_pr } : {}), ...(a.on_issue ? { on_issue: a.on_issue } : {}), since: iso(this.clock()) } } : {}),
    });
    if (to === "dropped") {
      // #266: a dropped dependency **releases** its dependents (it is not work any more). The plan used to be flagged as
      // needing the owner, which blocked every dependent and made the plan unrecoverable in place; the release is what the
      // lead asked for by dropping the step. It is noted so the dependents' owner knows why they can start.
      const dependents = this.steps({ plan: s.plan }).filter((d) => d.after.includes(stepId) && d.state !== "done" && d.state !== "dropped");
      if (dependents.length) {
        this.emit({ type: "plan_note", plan: s.plan, actor: "program", reason: `${stepId} was dropped (${a.reason}): ${dependents.map((d) => d.id).join(", ")} no longer wait for it and can start` } );
      }
    }
    return this.step(stepId)!;
  }

  /**
   * The owner's word completes a step the program cannot check. The model names the owner's message; the program
   * decides whether that message is this step's: in the step's plan thread (or naming the step), newer than the
   * step, and not already spent on another step. Then the program writes `done`, as `program`, with that event as evidence.
   */
  /**
   * A relayed owner decision may be given by the superagent's relay event id instead of the owner's own: the lead's
   * `owner_confirm` then resolves it here (#163). Set by the lead, which keeps the relay→owner map.
   */
  resolveOwnerEvent?: (relayEventId: string) => string | undefined;

  confirmByOwner(stepId: string, eventId: string): Step {
    const s = this.step(stepId);
    if (!s) throw new LedgerError(`no such step: ${stepId}`);
    // #282: the step's condition must be a real one; a step planned without `done_when` (or with a malformed one) is refused
    // here, naming the field, instead of throwing a TypeError from a matcher deep in the release logic.
    const dw = (s as { done_when?: { type?: string } }).done_when;
    if (!dw || typeof dw.type !== "string") throw new LedgerError(`refused: ${stepId} has no completion condition (done_when): set it with task_update (done_when) before confirming it, or the program cannot tell what the owner is confirming`);
    if (s.state === "dropped") throw new LedgerError(`${stepId} is dropped and cannot change`);
    eventId = this.resolveOwnerEvent?.(eventId) ?? eventId;
    if (s.done_when.type !== "owner_confirms") throw new LedgerError(`${stepId} is done when ${s.done_when.type}, not when the owner confirms: the program checks that`);
    const ev = this.ownerEventInfo(eventId);
    if (!ev) throw new LedgerError(`${eventId} is not a message of the owner that this program has recorded: the owner must post in the room of this step's plan (the lead's work room), or the superagent must relay the owner's message here — the relay carries its "relayed-from" line and records the owner's event id, so owner_confirm works with the owner's id or with the relay's id. A message the owner wrote in #sir reaches a lead only through that relay (#163).`);
    const thread = this.plan(s.plan)?.thread;
    const body = ev.body ?? "";
    const namesById = new RegExp(`(^|[^\\w.])${stepId.replace(/\./g, "\\.")}($|[^\\w])`).test(body);
    // #207 B: the owner's message may name what the plan publishes (crate@version, or the repository + version) instead of
    // this ledger's step id. Only an open step binds this way; a done step's confirmation replacement still names the step
    // (#202). More than one open step about that release is refused, listing the ids.
    let bound = false;
    if (!namesById && s.state !== "done") {
      const planSteps = this.steps({ plan: s.plan });
      // #210: bind by the publish a step **gates** (the approval a package_published step depends on), not by any owner
      // decision in the same plan. A legacy plan whose publish steps name no approval falls back to the plan's publishes.
      // #318: the gate is transitive (approval → tag_exists → package_published); only a plan whose owner_confirms steps
      // gate no publish at all is the legacy one.
      const legacy = !planSteps.some((x) => x.done_when.type === "owner_confirms" && gatesAPublish(x, planSteps));
      const binds = (steps: Step[], id: string) => legacy ? namesPlanPublish(body, steps) : publishApprovalSteps(body, steps).includes(id);
      let matched: string | undefined;
      // #318: a step whose own done_when names its crate@version is narrowed to that release: only a message naming it
      // confirms the step, whatever else the plan publishes.
      const own = ownPublish(s);
      if (own) {
        if (namesCrateVersion(body, own.name, own.version, reposOf(planSteps))) matched = `the step's own ${own.name}@${own.version}`;
      } else if (binds(planSteps, stepId)) matched = "the plan's own publish";
      // #270: a workspace release. The message names one crate of the workspace (or the workspace repository) at the version,
      // and the publish steps may live in another plan of the same ledger (a carrier per crate). A named crate@version that
      // exists in this ledger binds this approval when it is that plan's only open owner decision — refusing sent the lead
      // back to the owner for a step id, which the owner has no reason to know.
      if (!bound && !matched && !own) {
        const namedPubs = this.steps().filter((x) => x.done_when.type === "package_published"
          && namesPublished(body, x as Step & { done_when: Extract<DoneWhen, { type: "package_published" }> }, this.steps({ plan: x.plan })));
        if (namedPubs.length) {
          const plans = new Set(namedPubs.map((x) => x.plan));
          const approvals = this.steps().filter((x) => x.done_when.type === "owner_confirms" && x.state !== "done" && x.state !== "dropped" && plans.has(x.plan));
          // Only the cross-plan case: inside one plan the #210 rule (bind by what the step gates) already decided, and a
          // second owner decision in that plan must not be bound by the release.
          if (!plans.has(s.plan) && (approvals.length === 1 || approvals.some((a) => a.id === stepId))) {
            matched = `${namedPubs[0].done_when.type === "package_published" ? namedPubs[0].done_when.name : "the workspace"} at that version`;
            bound = true;
          }
        }
      }
      if (matched) {
        if (own) {
          // #318: the step names its own crate@version and the message names it: only another open step declaring the same
          // name@version makes it ambiguous (a multi-crate approval confirms each step that declares its crate).
          const twins = this.steps().filter((x) => x.state !== "done" && x.state !== "dropped" && x.done_when.type === "owner_confirms" && JSON.stringify(ownPublish(x)) === JSON.stringify(own));
          if (twins.length > 1) throw new LedgerError(`${eventId} could confirm more than one open step (${twins.map((x) => x.id).join(", ")}), all naming ${own.name}@${own.version}: name the step you mean (one of the ledger step ids)`);
        } else {
          const open = this.steps().filter((x) => x.state !== "done" && x.state !== "dropped" && x.done_when.type === "owner_confirms" && binds(this.steps({ plan: x.plan }), x.id));
          if (open.length > 1) throw new LedgerError(`${eventId} could confirm more than one open step (${open.map((x) => x.id).join(", ")}): name the step you mean (one of these ledger step ids), or set the step's done_when to name its crate@version (name, version)`);
        }
        bound = true;
      }
    }
    const names = namesById || bound;
    if (!(thread !== undefined && ev.thread === thread) && !names) {
      const searched = this.steps({ plan: s.plan }).filter((x) => x.done_when.type === "package_published")
        .map((x) => (x.done_when.type === "package_published" ? `${x.done_when.name}@${x.done_when.version}` : "")).filter(Boolean);
      throw new LedgerError(`${eventId} is not about ${stepId}: it is neither in the thread of its plan nor does it name the step, nor the crate@version the plan publishes${searched.length ? ` (looked for ${searched.slice(0, 6).join(", ")}${searched.length > 6 ? ", …" : ""}, or any of them with the workspace repository)` : ""}. Name the step, or one crate of the release and its version, in the message.`);
    }
    if (s.created && Date.parse(ev.time) <= Date.parse(s.created)) throw new LedgerError(`${eventId} is older than ${stepId}: the owner has to confirm after the step exists`);
    const relay = this.relayOf(eventId);
    const evidence = relay ? `owner confirmed in ${eventId} (relayed by ${relay})` : `owner confirmed in ${eventId}`;
    // One owner message may settle every step it **names** ("p485.3 OK / p24.1 OK"): the naming is what makes it specific to
    // each. A message that only sits in the plan's thread confirms one step, because nothing in it says which (#118).
    const spent = this.rawEvents().find((x: any) => x.type === "state_changed" && x.to === "done" && x.evidence === evidence);
    if (spent && (spent as any).step !== stepId && !names) throw new LedgerError(`${eventId} already confirmed ${(spent as any).step}: one message confirms one step unless it names the step it confirms (name ${stepId} in it to settle both)`);
    if (s.state === "done") {
      // #202: a done owner_confirms step keeps its completion, but the recorded confirmation text may be replaced by a newer
      // owner message that **names** the step — the owner's newer approval (a complete crate list) must be usable without
      // asking the owner again. crate_publish reads the latest confirmation (doneEvidence is the last done event).
      if (spent) return s; // this exact message is already the confirmation: nothing to change
      if (!namesById) throw new LedgerError(`${stepId} is done: its confirmation can only be replaced by an owner message that names the step (a message that merely sits in the plan's thread, or only names the release, does not replace it)`);
      // #210: a later approval of another release must not replace the confirmation of the publish this step gates.
      const donePlan = this.steps({ plan: s.plan });
      if (gatesAPublish(s, donePlan) && !namesPlanPublish(body, donePlan)) {
        throw new LedgerError(`${eventId} is about another release, not the one ${stepId} gates: a done step's confirmation is only replaced by a newer owner message that names the step and its release`);
      }
      const current = /owner confirmed in (\S+)/.exec(String(this.doneEvidence(stepId) ?? ""))?.[1];
      const cur = current ? this.ownerEventInfo(current) : undefined;
      if (cur && Date.parse(ev.time) <= Date.parse(cur.time)) {
        throw new LedgerError(`${eventId} is not newer than the confirmation recorded on ${stepId} (${current}): a done step's confirmation is only replaced by a newer owner message (#202)`);
      }
      this.emit({ type: "state_changed", step: stepId, to: "done", actor: "program", evidence } as any);
      return this.step(stepId)!;
    }
    if (spent && !names) throw new LedgerError(`${eventId} already confirmed ${(spent as any).step}: one message confirms one step unless it names the step it confirms (name ${stepId} in it to settle both)`);
    return this.setState(stepId, "done", { actor: "program", evidence });
  }

  /**
   * Give a step that has no kind (a phase-1 step, migrated) its kind, once. Checked like a new step: the kind must exist and
   * allow the step's completion, and a handle it already has must fit.
   */
  setKind(stepId: string, kindName: string, actor: Actor): Step {
    const s = this.step(stepId);
    if (!s) throw new LedgerError(`no such step: ${stepId}`);
    if (s.state === "done" || s.state === "dropped") throw new LedgerError(`${stepId} is ${s.state} and cannot change`);
    if (s.kind === kindName) return s;
    // A kind may be re-declared while no worker serves the step (#155): a review request on a `pr` step had no way to say
    // "this is a review". A worker's brief was written against the old kind, so while one holds the step the kind stays.
    if (s.kind && s.handle?.worker) throw new LedgerError(`${stepId} already has kind ${s.kind}, and a worker (${s.handle.worker}) serves it: the kind cannot change while that worker runs`);
    try {
      const kind = this.kinds.get(kindName);
      if (!kind.doneWhen.includes(s.done_when.type)) throw new KindError(`kind ${kind.name} cannot be completed by ${s.done_when.type} (it allows: ${kind.doneWhen.join(", ")})`);
      if (s.handle) this.kinds.checkHandle(kind, s.handle, false);
    } catch (e) {
      if (e instanceof KindError) throw new LedgerError(`kind refused: ${e.message}`);
      throw e;
    }
    this.emit({ type: "kind_set", step: stepId, kind: kindName, actor });
    return this.step(stepId)!;
  }

  /**
   * Forget the worker on a step: the worker stopped carrying it (its turn ended, or it was re-pointed), so the name is not
   * evidence that the step is staffed. The reason is recorded, and the next `worker_request` may ask again (#45).
   */
  detachWorker(stepId: string, why: string, actor: Actor): Step {
    const s = this.step(stepId);
    if (!s) throw new LedgerError(`no such step: ${stepId}`);
    if (!s.handle?.worker) return s;
    this.emit({ type: "handle_set", step: stepId, handle: { worker: undefined } as unknown as Handle, actor });
    return this.step(stepId)!;
  }

  /** Point a step at what carries its state. Checked against the step's kind; a PR number also fills a `pr_merged` that lacked one. */
  setHandle(stepId: string, handle: Handle, actor: Actor): Step {
    const s = this.step(stepId);
    if (!s) throw new LedgerError(`no such step: ${stepId}`);
    if (s.state === "done" || s.state === "dropped") throw new LedgerError(`${stepId} is ${s.state} and cannot change`);
    if (!s.kind) throw new LedgerError(`${stepId} has no kind, so it has no handle to set`);
    try {
      this.kinds.checkHandle(this.kinds.get(s.kind), { ...s.handle, ...handle }, true);
    } catch (e) {
      if (e instanceof KindError) throw new LedgerError(`handle refused: ${e.message}`);
      throw e;
    }
    this.emit({ type: "handle_set", step: stepId, handle, actor });
    const d = s.done_when;
    const now = this.step(stepId)!;
    if ((d.type === "pr_merged" || d.type === "review_passed") && d.pr === undefined && typeof now.handle?.pr === "number") {
      this.emit({ type: "condition_updated", step: stepId, done_when: { ...d, pr: now.handle.pr }, actor });
    }
    return this.step(stepId)!;
  }

  /** An intermediate PR or other output. It never completes a step. */
  addArtifact(stepId: string, artifact: Artifact, actor: Actor): void {
    if (!this.step(stepId)) throw new LedgerError(`no such step: ${stepId}`);
    this.emit({ type: "artifact_added", step: stepId, artifact, actor });
  }

  /** The free fields: title, notes, owner, lane, parent, and any extra. Not the kind, the dependencies or the completion target. */
  setFields(stepId: string, fields: Partial<Pick<Step, "title" | "notes" | "owner" | "lane" | "parent">> & { extra?: Record<string, unknown> }, actor: Actor): Step {
    const s = this.step(stepId);
    if (!s) throw new LedgerError(`no such step: ${stepId}`);
    if (s.state === "done" || s.state === "dropped") throw new LedgerError(`${stepId} is ${s.state} and cannot change`);
    if (fields.parent !== undefined) this.checkParent(fields.parent, stepId);
    this.emit({ type: "step_edited", step: stepId, fields, actor });
    return this.step(stepId)!;
  }

  /** Clear the owner-needed flag of a plan after the owner decided. */
  clearFlag(planId: string, ownerEvent: string): void {
    if (!this.isOwnerEvent(ownerEvent)) throw new LedgerError("clearing the flag needs the owner's Matrix event id");
    this.emit({ type: "plan_unflagged", plan: planId, actor: "owner", evidence: ownerEvent });
  }

  /**
   * #231: record that a `needs_owner` step's question reached the owner (or that it did not). The event id is what the
   * patrol checks: a step with none is a question that was never delivered.
   */
  /**
   * #250: undo a `done` the program wrote on a wrong reading (an unrelated lead's step settled it). The program stays the
   * only writer of `done` for the normal path; a reopen is a correction, recorded with the reason and the actor, and the
   * step goes back to `todo` so the work can be planned again or dropped.
   */
  reopen(stepId: string, reason: string, actor: Actor): Step {
    const s = this.step(stepId);
    if (!s) throw new LedgerError(`no such step: ${stepId}`);
    if (s.state !== "done") throw new LedgerError(`${stepId} is ${s.state}, not done: nothing to reopen`);
    this.emit({ type: "state_changed", step: stepId, to: "todo", actor, reason: `reopened: ${reason}`, evidence: `reopened by ${actor}: ${reason}` } );
    return this.step(stepId)!;
  }

  /**
   * #262: the step a cross-ledger wait names is done: the wait is over and the step is ready again (its owner is woken by
   * the usual ready path). Program-only; the waiting step is never closed by it.
   */
  wakeFromWait(stepId: string, evidence: string): Step {
    const s = this.step(stepId);
    if (!s) throw new LedgerError(`no such step: ${stepId}`);
    if (s.state !== "waiting") throw new LedgerError(`${stepId} is ${s.state}, not waiting`);
    this.emit({ type: "state_changed", step: stepId, to: "todo", actor: "program", reason: "the wait is over", evidence } );
    return this.step(stepId)!;
  }

  /** #319: record the owner message that approves what a step does (or clear it with undefined). */
  setStepOwnerEvent(stepId: string, eventId: string | undefined, actor: Actor): Step {
    const s = this.step(stepId);
    if (!s) throw new LedgerError(`no such step: ${stepId}`);
    if (s.state === "dropped") throw new LedgerError(`${stepId} is dropped and cannot change`);
    if (!eventId) { delete s.owner_event; this.emit({ type: "step_owner_event", step: stepId, actor }); return this.step(stepId)!; }
    this.emit({ type: "step_owner_event", step: stepId, event: eventId, actor });
    return this.step(stepId)!;
  }

  /** #319: the recorded owner message behind an event id (body, time, thread), or undefined when this ledger has not seen it. */
  ownerEvent(eventId: string): { thread?: string; time: string; body?: string } | undefined {
    return this.ownerEventInfo(eventId);
  }

  /** #240: put an owner hold on a step (or release it with `hold` undefined). */
  setHold(stepId: string, hold: { text: string; by: string; at: string; event?: string } | undefined, actor: Actor): Step {
    const s = this.step(stepId);
    if (!s) throw new LedgerError(`no such step: ${stepId}`);
    this.emit({ type: "hold_set", step: stepId, ...(hold ? { hold } : {}), actor } );
    return this.step(stepId)!;
  }

  recordQuestion(stepId: string, r: { event?: string; at: string; error?: string }, actor: Actor): void {
    const s = this.step(stepId);
    if (!s) throw new LedgerError(`no such step: ${stepId}`);
    this.emit({ type: "question_asked", step: stepId, ...(r.event ? { event: r.event } : {}), at: r.at, ...(r.error ? { error: r.error } : {}), actor } );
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

  /** Correct a step's condition while it is open: a wrong `done_when` is bookkeeping, and the model had no repair path (#46). */
  replaceCondition(stepId: string, done_when: DoneWhen, actor: Actor): Step {
    const s = this.step(stepId);
    if (!s) throw new LedgerError(`no such step: ${stepId}`);
    if (s.state === "done" || s.state === "dropped") throw new LedgerError(`${stepId} is ${s.state}: its condition is settled`);
    this.emit({ type: "condition_updated", step: stepId, done_when, actor });
    return this.step(stepId)!;
  }

  markReady(stepId: string): void {
    this.emit({ type: "step_ready", step: stepId, actor: "program" });
  }

  /** Only the subagent and worker machinery calls this; the superagent has no tool for it. */
  /**
   * A merge this program made: the step's PR, the head it merged and the merge commit. Without it a merge that happened
   * elsewhere (the GitHub UI, `gh pr merge`, an armed auto-merge) is indistinguishable from one of ours (issue #101).
   */
  recordMerge(m: { repo: string; pr: number; head: string; mergeCommit?: string; method?: string }, actor: Actor): void {
    if (this.merges().some((x) => x.repo === m.repo && x.pr === m.pr && x.head === m.head)) return;
    this.emit({ type: "merged", merge: { ...m, at: iso(this.clock()) }, actor } as any);
  }

  /** The merges this ledger made, oldest first. */
  merges(): Array<{ repo: string; pr: number; head: string; mergeCommit?: string; method?: string; at: string; actor: string }> {
    return this.rawEvents().filter((e: any) => e.type === "merged" && e.merge).map((e: any) => ({ ...e.merge, actor: e.actor }));
  }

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
  /** Set by the daemon: the owner's message with that id (its thread, time and text), if it is one. */
  ownerEventLookup: (id: string) => { thread?: string; time: string; body?: string } | undefined = () => undefined;
  /** Set by the lead: the superagent's message that carried this owner event into the room, when it was a relay (#110). */
  relayOf: (id: string) => string | undefined = () => undefined;
  private isOwnerEvent(id?: string): boolean {
    return !!id && this.ownerEvents(id);
  }
  /** The owner's message with that id, when this process can see the owner's room (used to check what was confirmed). */
  ownerMessage(id: string): string | undefined {
    return this.ownerEventInfo(id)?.body;
  }
  private ownerEventInfo(id: string) {
    return this.ownerEvents(id) ? this.ownerEventLookup(id) : undefined;
  }

  /**
   * One open step per artifact (#122). 287 of core's drops were duplicates and one issue appeared in 35 step titles: every copy
   * cost a planning run, a check and a drop. The key is the artifact the step is about — `repo#N` from its handle, from an
   * `issue_closed`/`pr_merged` condition, or from the first `repo#N` in its title — and a second open step about the same key
   * is refused, naming the step that holds it. A closed step does not block a new one.
   */
  private checkOneStepPerKey(s: StepInput): void {
    const key = stepKey(s);
    if (!key) return;
    const held = this.steps().find((x) => x.state !== "done" && x.state !== "dropped" && sameArtifact(stepKey(x), key));
    if (held) {
      // #235: when the open step is an **owner hold** (waiting for a time, or waiting on the owner), say so: a second step
      // is not a way around it.
      const hold = held.state === "needs_owner" ? `it waits on the owner's decision${held.question ? ` (${held.question})` : ""}`
        : held.state === "waiting" && held.waiting?.until ? `it is held until ${held.waiting.until}${held.waiting.on ? ` (${held.waiting.on})` : ""}` : "";
      throw new LedgerError(`refused: ${key} already has an open step, ${held.id} "${held.title}" (${held.state})${hold ? `: ${hold}` : ""}. ${hold ? `That hold is the owner's; a second step does not go around it — wait for it, or drop ${held.id} first. ` : ""}${STEP_KEY_ADVICE}`);
    }
  }

  /** A `parent` that cannot exist is refused: a step in this ledger must be there, one in a ledger this one can read must be there too. */
  private checkParent(parent: string | undefined, self?: string, coming: Iterable<string> = []): void {
    if (parent === undefined) return;
    const local = this.localParent(parent);
    if (local !== undefined) {
      if (local === self) throw new LedgerError(`${self} cannot be its own parent`);
      if (!this.step(local) && ![...coming].includes(local)) throw new LedgerError(`parent ${parent}: no such step in this ledger`);
      return;
    }
    const m = /^(sa|lead:[^:]+):(.+)$/.exec(parent);
    const view = m ? this.peers().find((p) => p.scope === m[1]) : undefined;
    if (view && !view.step(m![2])) throw new LedgerError(`parent ${parent}: no such step in ${view.scope}`);
  }

  /** Whether `step` was already moved to `to` with exactly this question: the program asks the same thing once. */
  askedBefore(stepId: string, question: string): boolean {
    return this.rawEvents().some((e: any) => e.type === "state_changed" && e.step === stepId && e.question === question);
  }

  private validateCondition(d: DoneWhen): void {
    const fields = COND_FIELDS[d.type];
    if (!fields) throw new LedgerError(`unknown done_when type: ${(d as any).type}`);
    for (const f of fields) if ((d as any)[f] === undefined) throw new LedgerError(`done_when ${d.type} needs ${f}`);
  }

  close(): void { /* nothing is open: the state is in memory */ }
}
