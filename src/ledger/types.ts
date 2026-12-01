export type StepState = "todo" | "active" | "waiting" | "needs_owner" | "done" | "dropped";
export const STEP_STATES: StepState[] = ["todo", "active", "waiting", "needs_owner", "done", "dropped"];

export type DoneWhen =
  | { type: "pr_merged"; repo: string; pr?: number }
  | { type: "issue_closed"; repo: string; issue: number }
  | { type: "tag_exists"; repo: string; tag: string }
  | { type: "release_published"; repo: string; tag: string }
  | { type: "package_published"; registry: string; name: string; version: string }
  | { type: "ci_green"; repo: string; ref: string; workflow: string }
  | { type: "review_passed"; repo: string; pr?: number }
  | { type: "gate"; script: string }
  | { type: "owner_confirms" };

export type Actor = "program" | "superagent" | "owner" | string; // string: a worker job or subagent

export interface Step {
  id: string;
  plan: string;
  title: string;
  detail: string;
  after: string[];
  done_when: DoneWhen;
  state: StepState;
  owner_of_step: string;
  waiting_on?: string;
  until?: string;
  question?: string;
  links: string[];
  instruction?: string;
  planned_start?: string;
  planned_end?: string;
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
    | { type: "plan_unflagged"; plan: string }
    | { type: "step_added"; step: Omit<Step, "updated" | "state" | "links"> & { state?: StepState; links?: string[] } }
    | { type: "state_changed"; step: string; to: StepState; reason?: string; waiting_on?: string; until?: string; question?: string }
    | { type: "link_added"; step: string; link: string }
    | { type: "condition_updated"; step: string; done_when: DoneWhen }
    | { type: "step_ready"; step: string }
    | { type: "review_verdict"; verdict: Verdict }
    | { type: "digest_posted" }
    | { type: "worker_requested"; request: Omit<WorkerRequest, "requested" | "outcome" | "note"> }
    | { type: "worker_request_answered"; id: string; outcome: "started" | "refused"; note?: string }
  );

/** An event as the caller writes it: the ledger adds `seq` and `time`. */
export type NewEvent = LedgerEvent extends infer E ? (E extends LedgerEvent ? Omit<E, "seq" | "time"> : never) : never;

export const CHECKABLE = (d: DoneWhen): boolean => d.type !== "owner_confirms";
