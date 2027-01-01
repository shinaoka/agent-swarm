/** What a decision or the program stored. `ready` and `review` are never stored: they are derived (derive.ts). */
export type StepState = "todo" | "active" | "waiting" | "needs_owner" | "parked" | "done" | "dropped";
export const STEP_STATES: StepState[] = ["todo", "active", "waiting", "needs_owner", "parked", "done", "dropped"];

export type DoneWhen =
  | { type: "pr_merged"; repo: string; pr?: number }
  | { type: "issue_closed"; repo: string; issue: number }
  | { type: "tag_exists"; repo: string; tag: string; /** When present, the tag must point at this commit (#162). */ commit?: string }
  | { type: "release_published"; repo: string; tag: string }
  /** `repo` is where the tag must be: a published crate whose tag is missing (or points elsewhere) is not released (#76). */
  | { type: "package_published"; registry: string; name: string; version: string; repo?: string }
  | { type: "ci_green"; repo: string; ref: string; workflow: string }
  | { type: "review_passed"; repo: string; pr?: number }
  | { type: "gate"; script: string }
  /**
   * #318: the owner confirms a decision. An optional `name`/`version` (and `registry`) narrows which release the step is
   * about: only a message naming that crate@version confirms it, whatever else the plan publishes.
   */
  | { type: "owner_confirms"; name?: string; version?: string; registry?: string }
  /** An umbrella: every step whose `parent` is this one is done (in this ledger or a lead's). */
  | { type: "children_done" };

export type Actor = "program" | "superagent" | "owner" | string; // string: a worker job or subagent

/** What a step points at: a PR (`repo`, `pr`), an issue, a worker, a request. Its fields are the kind's. */
export type Handle = Record<string, string | number | string[]>;
export interface Artifact { pr?: string; role?: string; [k: string]: unknown }

export interface Step {
  id: string;
  plan: string;
  title: string;
  /** Free text for the model. */
  notes: string;
  /** `superagent`, `lead:<name>`, a worker job, `owner`. */
  owner: string;
  kind?: string;
  handle?: Handle;
  after: string[];
  done_when: DoneWhen;
  /** Intermediate PRs and other output; they never complete a step. */
  artifacts: Artifact[];
  /** The stored decision. `done` is only ever written by the program, with evidence. */
  state: StepState;
  waiting?: {
    on: string;
    until: string;
    /** #262: the step in another agent's ledger this wait is about (`{agent: "lead-tensor4all-core", step: "p846.7"}`). */
    on_step?: { agent: string; step: string };
    /** #332: the pull request or issue this wait is about, so the program can check when it has merged or closed. */
    on_pr?: { repo: string; pr: number };
    on_issue?: { repo: string; issue: number };
    /** #332: when the wait began (ISO); a close before this does not make the wait over. */
    since?: string;
  };
  parked?: { reason: string; review_at: string };
  dropped?: { reason: string };
  question?: string;
  /** #231: the #sir message that carried this question to the owner (the program posts it when the step goes needs_owner). */
  question_event?: string;
  /** #231: when the question was posted, so the patrol can age it. */
  question_at?: string;
  /**
   * #319: the id of a recorded owner message that approves what this step does (e.g. merging the PR under `[[owner_merge]]`).
   * The program reads the message itself when it checks the approval.
   */
  owner_event?: string;
  /** #240: an owner hold on this step's work (`merge は owner が diff を読むまでしない`), released by the owner's later word. */
  hold?: { text: string; by: string; at: string; event?: string };
  /** The step this one serves: an id of this ledger, or `<scope>:<id>` for another agent's ledger (`sa:p1.2`). */
  parent?: string;
  /** The resource it ties up; two steps on one lane are not active at once. */
  lane?: string;
  /**
   * The machine this step needs to itself (a performance measurement): while the step is open the dispatcher places no
   * other worker there, and the step's own worker is not reassigned. Ends when the step is done, parked or dropped, or
   * after `LEASE_MAX_MS` (issue #90).
   */
  exclusive_machine?: string;
  /** Set by the program when a step was added because another lead asked (`upstream_request`). */
  requested_by?: { from: string; event: string };
  /** Set when the step carries out a hand-off from a colleague (the superagent): who handed it over and in which message. The owner's instruction, if any, is `instruction`. */
  delegated_by?: { from: string; event: string };
  /** Any other field the model wants to keep. */
  extra?: Record<string, unknown>;
  links: string[];
  instruction?: string;
  planned_start?: string;
  planned_end?: string;
  /** Time the step was added (replay: the `step_added` event). Absent only for steps from before it was kept. */
  created?: string;
  /** Time of the last event that touched the step. */
  updated: string;
  /** Set once the program has told the lane that this step is ready to start. */
  ready_notified?: boolean;
}

export interface Plan {
  id: string;
  title: string;
  thread?: string;
  instruction?: string;
  needs_owner?: string; // reason, when set
  created: string;
}

/** A worker request a lead made (`worker_request`). Its id is the Matrix event id of the request posted in `#sir`. */
export interface WorkerRequest {
  id: string;
  kind: string;
  repo: string;
  step?: string;
  /** 1 is the most urgent. */
  priority: number;
  brief: string;
  /** Where the full instructions are (a file this machine can read); the message carries only the path. */
  details?: string;
  /** The job thread the dispatcher opened for this request, once the answer named it: the lead may write there. */
  thread?: string;
  /** Time of the event that recorded it. */
  requested: string;
  /** Absent while open (nobody answered, or told to wait). */
  outcome?: "started" | "refused";
  note?: string;
}

export interface Verdict {
  repo: string;
  pr: number;
  head: string;
  verdict: "approve" | "request_changes" | "comment";
  by: string; // e.g. "subagent:reviewer"
  findings?: unknown[];
}

interface Base { seq: number; time: string; actor: Actor; evidence?: string }
export type LedgerEvent = Base &
  (
    | { type: "plan_created"; plan: Plan }
    /** Legacy: written by the phase-1 plan-approval rule, which is gone. Read when an old log replays; never written. */
    | { type: "plan_approved"; plan: string }
    | { type: "plan_flagged"; plan: string; reason: string }
    /** #266: a note about a plan that needs no decision (a dropped dependency released its dependents). */
    | { type: "plan_note"; plan: string; reason: string }
    | { type: "plan_unflagged"; plan: string }
    /** Phase-1 events carry `owner_of_step` and `detail` instead of `owner` and `notes`; the reducer reads both. */
    | { type: "step_added"; step: Partial<Step> & Pick<Step, "id" | "plan" | "title" | "after" | "done_when"> & { owner_of_step?: string; detail?: string } }
    /** Phase-1 `waiting` events carry `waiting_on` and `until`; the reducer reads both. */
    | { type: "state_changed"; step: string; to: StepState; reason?: string; waiting?: { on: string; until: string; on_step?: { agent: string; step: string }; on_pr?: { repo: string; pr: number }; on_issue?: { repo: string; issue: number }; since?: string }; waiting_on?: string; until?: string; review_at?: string; question?: string }
    | { type: "handle_set"; step: string; handle: Handle }
    /** #231: the question of a `needs_owner` step was posted to #sir (or could not be). */
    | { type: "question_asked"; step: string; event?: string; at: string; error?: string }
    /** #240: an owner hold was set (`hold` present) or released (`hold` omitted). */
    | { type: "hold_set"; step: string; hold?: { text: string; by: string; at: string; event?: string } }
    /** #319: an owner message was recorded on a step (the approval for e.g. a merge); cleared with no event. */
    | { type: "step_owner_event"; step: string; event?: string }
    /** A migrated (kind-less) step is given its kind, once. */
    | { type: "kind_set"; step: string; kind: string }
    | { type: "artifact_added"; step: string; artifact: Artifact }
    | { type: "step_edited"; step: string; fields: Partial<Pick<Step, "title" | "notes" | "owner" | "lane" | "parent">> & { extra?: Record<string, unknown> } }
    /** The first event of a log written by ledger v2. Everything before it is phase 1. */
    | { type: "schema"; version: 2 }
    | { type: "link_added"; step: string; link: string }
    | { type: "condition_updated"; step: string; done_when: DoneWhen }
    | { type: "step_ready"; step: string }
    | { type: "review_verdict"; verdict: Verdict }
    | { type: "digest_posted" }
    | { type: "worker_requested"; request: Omit<WorkerRequest, "requested" | "outcome" | "note"> }
    | { type: "worker_request_answered"; id: string; outcome?: "started" | "refused"; note?: string; thread?: string }
  );

/** An event as the caller writes it: the ledger adds `seq` and `time`. */
export type NewEvent = LedgerEvent extends infer E ? (E extends LedgerEvent ? Omit<E, "seq" | "time"> : never) : never;

export const CHECKABLE = (d: DoneWhen): boolean => d.type !== "owner_confirms";
