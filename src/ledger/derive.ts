import { Step } from "./types.js";

/** What the program last saw in the world for one step: written by the check, never by a model. */
export interface Observation {
  at: string;
  pr?: {
    state: "open" | "closed" | "merged"; draft: boolean; checks: "success" | "failure" | "pending" | "none"; reviewDecision: string; closes?: string[];
    headSha?: string; repo?: string; number?: number; stale?: boolean;
    /** Only an observation for this PR and head may suppress an idle slot offer. */
    waitForCI?: boolean;
    requiredPending?: string[]; requiredUnknown?: string[];
    /** The required contexts that failed, and the required ones that passed: a red **non-required** check is not a
     * stall, and a step waiting on a decision was reported as stalled for one (issue #80). */
    requiredRed?: string[]; requiredGreen?: string[];
    /** The base branch's required contexts, as observed; absent when the branch protects nothing. */
    requiredChecks?: string[];
    /** Who merged it and when (#183): the merged_outside stall can name the account (the App token vs the owner). */
    mergedBy?: string; mergedAt?: string;
  };
  issue?: { state: "open" | "closed"; completed: boolean };
  /** Whether the step's worker still runs. Absent: nobody can tell, and the worker is taken to run. */
  workerAlive?: boolean;
}

/** Suppress only the offer to assign a worker to a pure merge wait. */
export function waitsForCI(s: Step, o?: Observation): boolean {
  const p = o?.pr;
  return s.state === "active" && s.done_when.type === "pr_merged" && !!p?.waitForCI && !p.stale &&
    p.repo === s.done_when.repo && p.number === s.done_when.pr &&
    p.repo === s.handle?.repo && p.number === s.handle?.pr;
}

export type Derived = "todo" | "ready" | "active" | "review" | "waiting" | "needs_owner" | "parked" | "done" | "dropped";

export interface Derivation {
  state: Derived;
  /** Who must act next: `owner`, `reviewer`, `program`, `worker:<name>`, a step's owner, ... `null` when nobody has to. */
  ball: string | null;
  why: string;
}

export interface DeriveWorld {
  step(id: string): Step | undefined;
  observation(id: string): Observation | undefined;
}

const final = (s: Step) => s.state === "done" || s.state === "dropped";

/** The author's side: the worker while it runs, the step's owner once it does not. */
function authorBall(s: Step, o?: Observation): { ball: string; why: string } {
  const w = s.handle?.worker;
  if (typeof w === "string" && w) {
    if (o?.workerAlive === false) return { ball: s.owner, why: `worker ${w} no longer runs, so the ball is with the owner of the step` };
    return { ball: `worker:${w}`, why: `the author is worker ${w}` };
  }
  return { ball: s.owner, why: "no worker: the owner of the step is the author" };
}

/**
 * The table of "Tasks: the ledger the program keeps": state and ball from what was stored and what was observed.
 * Nothing here is stored; the same inputs give the same answer.
 */
export function derive(s: Step, w: DeriveWorld, depth = 0): Derivation {
  if (s.state === "done") return { state: "done", ball: null, why: "the program checked the condition" };
  if (s.state === "dropped") return { state: "dropped", ball: null, why: s.dropped?.reason ?? "dropped" };
  const o = w.observation(s.id);
  // A stored wait, park or question does not hide a PR that needs its author: red CI or requested changes are the author's now.
  const broken = o?.pr?.state === "open" && (o.pr.checks === "failure" || o.pr.reviewDecision === "CHANGES_REQUESTED")
    ? (o.pr.checks === "failure" ? "CI red" : "changes requested") : undefined;
  if (s.state === "parked" || s.state === "waiting") {
    if (broken) { const a = authorBall(s, o); return { state: "review", ball: a.ball, why: `${broken} although stored as ${s.state}: ${a.why}` }; }
    // A park is a wait with a date: it is read as one, because a state that hides a step until someone moves the date
    // forward hides finished, duplicate and owner-bound work for ever (#116: 442 parked steps, almost none ready).
    if (s.state === "parked") return { state: "waiting", ball: s.owner, why: `waiting until ${s.parked?.review_at} (stored as a park: ${s.parked?.reason ?? "no reason"})` };
    return { state: "waiting", ball: s.waiting?.on ?? s.owner, why: `waiting until ${s.waiting?.until}` };
  }
  if (s.state === "needs_owner") return { state: "needs_owner", ball: "owner", why: `${s.question ?? "waits for the owner"}${broken ? ` (and the PR has ${broken})` : ""}` };

  if (o?.pr) {
    if (o.pr.state === "merged") {
      // The truth, not a promise: a condition about that head cannot be checked any more, and the check settles it as met
      // where it can (see `review_passed` in checks.ts). Naming which case this is lets the next run act (#91).
      const c = s.done_when.type;
      const why = c === "pr_merged" ? "the PR is merged; pr_merged settles at the next check"
        : c === "review_passed" ? "the PR is merged, which satisfies review_passed at the next check"
        : c === "ci_green" ? "the PR is merged; ci_green still reads its ref at the next check"
        : `the PR is merged, and ${c} cannot be checked any more — set done_when to pr_merged or owner_confirms`;
      return { state: "active", ball: "program", why };
    }
    if (o.pr.state === "closed") return { state: "active", ball: s.owner, why: "the PR was closed without merging" };
    // Stacked on another PR: that PR's ball holder acts first.
    const base = typeof s.handle?.stacked_on === "string" ? w.step(s.handle.stacked_on) : undefined;
    if (base && !final(base) && depth < 8) {
      const b = derive(base, w, depth + 1);
      if (b.ball) return { state: "review", ball: b.ball, why: `stacked on ${base.id}: ${b.why}` };
    }
    if (o.pr.draft || o.pr.checks === "failure" || o.pr.reviewDecision === "CHANGES_REQUESTED") {
      return { state: "review", ...authorBall(s, o), why: `${o.pr.draft ? "draft" : o.pr.checks === "failure" ? "CI red" : "changes requested"}: ${authorBall(s, o).why}` };
    }
    if (waitsForCI(s, o)) return { state: "review", ball: "program", why: "approved, waiting for CI" };
    if (o.pr.reviewDecision === "APPROVED" && (o.pr.checks === "success" || o.pr.checks === "none")) return { state: "review", ball: s.owner, why: `approved${o.pr.checks === "none" ? " (no CI)" : " and green"}: whoever merges` };
    return { state: "review", ball: "reviewer", why: "the PR waits for review" };
  }

  const open = s.after.filter((id) => w.step(id)?.state !== "done");
  if (open.length) {
    const dep = w.step(open[0]);
    return { state: "todo", ball: dep && dep.owner !== s.owner ? dep.owner : s.owner, why: `waits for ${open.join(", ")}` };
  }
  const hasWorker = typeof s.handle?.worker === "string" && s.handle.worker !== "" && o?.workerAlive !== false;
  if (s.state === "active" || hasWorker) {
    const a = authorBall(s, o);
    return { state: "active", ...a };
  }
  return { state: "ready", ball: s.owner, why: "every step it follows is done" };
}
