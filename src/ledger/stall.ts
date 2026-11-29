import { ProjectConfig } from "../config.js";
import { Memory } from "../memory.js";
import { settleSteps, World } from "./checks.js";
import { Ledger } from "./ledger.js";
import { Step } from "./types.js";

export interface StallItem {
  kind: "until_passed" | "silent" | "pr_ready_not_merged" | "ci_red" | "ready_not_started" | "instruction_without_task";
  /** step id, or the instruction's event id */
  id: string;
  /** the thread to wake, when known */
  thread?: string;
  detail: string;
}

export interface StallReport {
  finished: Step[];
  /** Steps whose dependencies just became satisfied: the program starts a run for each. */
  ready: Step[];
  stalled: StallItem[];
}

const HOUR = 3_600_000;
const MIN = 60_000;

/** The ten-minute check (or, read-only, the digest's view): settle what the world has settled, announce what is ready, report what is stuck. */
export async function stallCheck(
  ledger: Ledger, world: World, memory: Memory, th: ProjectConfig["stall"], now: Date, opts: { readOnly?: boolean } = {},
): Promise<StallReport> {
  // `readOnly` (the digest) looks without changing anything: settling and marking belong to the ten-minute check alone.
  const finished = opts.readOnly ? [] : await settleSteps(ledger, world);
  const ready = ledger.readySteps();
  if (!opts.readOnly) for (const s of ready) ledger.markReady(s.id);

  const stalled: StallItem[] = [];
  const t = now.getTime();
  const threadOf = (s: Step) => ledger.plan(s.plan)?.thread;

  for (const s of ledger.steps()) {
    if (s.state === "waiting" && s.until && Date.parse(s.until) <= t) {
      stalled.push({ kind: "until_passed", id: s.id, thread: threadOf(s), detail: `${s.id} ${s.title}: waiting on ${s.waiting_on}, check time ${s.until} has passed` });
    } else if (s.state === "active") {
      const age = t - Date.parse(s.updated);
      const c = s.done_when;
      let item: StallItem | undefined;
      if (c.type === "pr_merged" && c.pr !== undefined) {
        try {
          const pr = await world.gh.pr(c.repo, c.pr);
          const since = t - Date.parse(pr.updatedAt);
          if (pr.state === "open" && pr.checks === "success" && !pr.draft && pr.reviewDecision !== "CHANGES_REQUESTED" && since >= th.prReadyHours * HOUR) {
            item = { kind: "pr_ready_not_merged", id: s.id, thread: threadOf(s), detail: `${s.id} ${s.title}: ${c.repo}#${c.pr} has been ready to merge for ${Math.floor(since / HOUR)}h` };
          } else if (pr.state === "open" && pr.checks === "failure" && since >= th.ciRedHours * HOUR) {
            item = { kind: "ci_red", id: s.id, thread: threadOf(s), detail: `${s.id} ${s.title}: CI of ${c.repo}#${c.pr} has been red for ${Math.floor(since / HOUR)}h` };
          }
        } catch { /* the world is unreachable: fall back to the silence rule */ }
      }
      if (!item && age >= th.activeSilentHours * HOUR) {
        item = { kind: "silent", id: s.id, thread: threadOf(s), detail: `${s.id} ${s.title}: no movement for ${Math.floor(age / HOUR)}h` };
      }
      if (item) stalled.push(item);
    } else if (s.state === "todo" && s.ready_notified && !ready.some((r) => r.id === s.id) && t - Date.parse(s.updated) >= th.instructionMinutes * MIN && ledger.isStartable(s)) {
      stalled.push({ kind: "ready_not_started", id: s.id, thread: threadOf(s), detail: `${s.id} ${s.title}: ready since ${s.updated}, never started` });
    }
  }

  for (const i of memory.instructions()) {
    if (i.status === "open" && t - Date.parse(i.time) >= th.instructionMinutes * MIN) {
      stalled.push({ kind: "instruction_without_task", id: i.event_id, thread: i.thread, detail: `instruction without a task since ${i.time}: ${i.body.slice(0, 200)}` });
    }
  }
  return { finished, ready, stalled };
}
