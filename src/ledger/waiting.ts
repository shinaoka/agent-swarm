import { stepKey } from "./ledger.js";
import { Step } from "./types.js";

/**
 * #320: the open steps that carry an issue (`repo#N`), with whether the step still holds it. A step holds its issue while
 * it is `waiting` with a date in the future (or on another ledger's step that is not done/dropped), `needs_owner`, or
 * `parked` before its review date; once the wait expires or ends the step no longer holds it and the patrol reports the
 * issue again. The line carries the step's **current** state and notes (not an older message's reason).
 */
export interface CarriedStep {
  id: string;
  state: string;
  /** the step still holds the issue: waiting (in force), needs_owner, or parked (before its review date) */
  held: boolean;
  /** `p1.1 [waiting] waiting on X until Y — <current notes>` */
  line: string;
}

export function stepsByIssue(
  views: Array<{ scope?: string; steps(): Step[]; step(id: string): Step | undefined }>,
  now: Date,
): Map<string, CarriedStep[]> {
  const out = new Map<string, CarriedStep[]>();
  const t = now.getTime();
  for (const v of views) {
    for (const s of v.steps()) {
      if (s.state === "done" || s.state === "dropped") continue;
      let key = stepKey(s);
      if (!key && s.done_when.type === "issue_closed" && s.done_when.repo && typeof s.done_when.issue === "number") key = `${s.done_when.repo}#${s.done_when.issue}`;
      if (!key) continue;
      let held = false;
      let wait = "";
      if (s.state === "waiting") {
        const until = s.waiting?.until ? Date.parse(s.waiting.until) : NaN;
        let onOpen = false;
        if (s.waiting?.on_step) {
          const pv = views.find((x) => (x as { scope?: string }).scope === s.waiting!.on_step!.agent);
          const o = pv?.step(s.waiting.on_step.step);
          onOpen = !!o && o.state !== "done" && o.state !== "dropped";
        }
        held = (Number.isFinite(until) && until > t) || onOpen || (!s.waiting?.until && !s.waiting?.on_step);
        wait = s.waiting?.on ? `waiting on ${s.waiting.on}` : "waiting";
        if (s.waiting?.until) wait += ` until ${s.waiting.until}`;
      } else if (s.state === "needs_owner") {
        held = true;
        wait = `needs_owner${s.question ? `: ${String(s.question).slice(0, 120)}` : ""}`;
      } else if (s.state === "parked") {
        held = !!s.parked && Date.parse(s.parked.review_at) > t;
        wait = `parked${s.parked ? ` until ${s.parked.review_at}` : ""}`;
      }
      const note = String(s.notes ?? "").replace(/\s+/g, " ").trim().slice(0, 160);
      const line = `${s.id} [${s.state}]${wait ? ` ${wait}` : ""}${note ? ` — ${note}` : ""}`;
      const arr = out.get(key) ?? [];
      arr.push({ id: s.id, state: s.state, held, line });
      out.set(key, arr);
    }
  }
  return out;
}
