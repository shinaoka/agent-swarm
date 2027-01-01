import { ProjectConfig } from "../config.js";
import { Memory } from "../memory.js";
import { observeSteps, settleSteps, World } from "./checks.js";
import { stepKey } from "./ledger.js";
import { conditionMissing, Ledger } from "./ledger.js";
import { Observation } from "./derive.js";
import { Step } from "./types.js";
import { observationReads } from "../read-cache.js";

export interface StallItem {
  kind:
    | "joint_missing" | "joint_dropped" | "joint_late"
    | "until_passed" | "silent" | "pr_ready_not_merged" | "ci_red" | "ready_not_started" | "instruction_without_task"
    | "park_review_due" | "changes_requested" | "no_closing_reference" | "ready_unattended" | "worker_gone"
    /** The step's PR is merged and this ledger has no record of making the merge (#101). */
    | "merged_outside"
    /** A checkable condition lacks what it needs to settle from the world (#203): the handle is incomplete. */
    | "condition_incomplete"
    /** #231: a `needs_owner` question that never reached #sir, or has waited unanswered, or is already settled. */
    | "owner_question"
    /** #309: a waiting step whose worker request is no longer in the queue (refused, cancelled or answered while waiting). */
    | "request_gone"
    /** #279: a waiting step whose measurement job(s) have ended (or can never start). */
    | "job_ended"
    /** #279: a waiting step whose crate@version is now on crates.io. */
    | "published"
    /** #279: the measurement host is empty while a step waits for a measurement. */
    | "bench_idle"
    /** #332: a waiting step whose wait is over (its after is done, or every PR/issue it names is closed after the wait began). */
    | "wait_over";
  /** step id, or the instruction's event id */
  id: string;
  /** the thread to wake, when known */
  thread?: string;
  detail: string;
  /**
   * #308: the finding's **state**, without the elapsed hours in `detail`: the same key means the same finding in the same
   * state, and the stall wake is not sent again before its recheck time. A changed head, CI, wait time or owner answer
   * changes the key and wakes at once.
   */
  key?: string;
}

export interface StallReport {
  finished: Step[];
  /** Steps whose dependencies just became satisfied: the program starts a run for each. */
  ready: Step[];
  stalled: StallItem[];
}

const HOUR = 3_600_000;
const MIN = 60_000;

/**
 * #262: a wait that crosses two ledgers is ended by the program, not by a date. When the step it names is `done`, the waiting
 * step is ready again (its owner is woken by the usual ready path); when that step is `dropped`, its date has passed, or it
 * vanished, the owner is woken with the fact. The waiting step is never closed by this: the work is still the lead's.
 */
async function settleJoints(ledger: Ledger, now: Date): Promise<{ finished: Step[]; stalled: StallItem[] }> {
  const finished: Step[] = [];
  const stalled: StallItem[] = [];
  const peers = ledger.peers();
  for (const s of ledger.steps()) {
    if (s.state !== "waiting" || !s.waiting?.on_step) continue;
    const { agent, step: id } = s.waiting.on_step;
    const peer = peers.find((v) => v.scope === agent);
    const other = peer?.step(id);
    const label = `${agent.replace(/^lead:/, "")}/${id}`;
    if (!peer) {
      stalled.push({ kind: "joint_missing", id: s.id, thread: ledger.plan(s.plan)?.thread, key: `joint_missing:${s.id}:${label}:unread`, detail: `${s.id} ${s.title}: waits for ${label}, which this program cannot read (that agent's ledger is not loaded); name the step in the superagent's plan instead (#262)` });
      continue;
    }
    if (!other) {
      stalled.push({ kind: "joint_missing", id: s.id, thread: ledger.plan(s.plan)?.thread, key: `joint_missing:${s.id}:${label}:gone`, detail: `${s.id} ${s.title}: waits for ${label}, which no longer exists in that ledger; move the step on or name the right one (#262)` });
      continue;
    }
    if (other.state === "done") {
      finished.push(ledger.wakeFromWait(s.id, `${label} is done (read at ${now.toISOString()}): the wait is over`));
      continue;
    }
    if (other.state === "dropped") {
      stalled.push({ kind: "joint_dropped", id: s.id, thread: ledger.plan(s.plan)?.thread, key: `joint_dropped:${s.id}:${label}`, detail: `${s.id} ${s.title}: waits for ${label}, which was dropped${(other as unknown as { dropped?: { reason?: string } }).dropped?.reason ? ` (${(other as unknown as { dropped?: { reason?: string } }).dropped!.reason})` : ""}; the wait will not end by itself — move the step on, name another step, or report it (#262)` });
      continue;
    }
    // The other side's date moving past this step's `until` is a fact the waiting owner should hear, once.
    const until = s.waiting.until ? Date.parse(s.waiting.until) : NaN;
    const notified = Boolean((s.extra as Record<string, unknown> | undefined)?.joint_late_notified);
    if (Number.isFinite(until) && until <= now.getTime() && !notified) {
      ledger.setFields(s.id, { extra: { ...(s.extra ?? {}), joint_late_notified: true } }, "program");
      stalled.push({ kind: "joint_late", id: s.id, thread: ledger.plan(s.plan)?.thread, key: `joint_late:${s.id}:${label}`, detail: `${s.id} ${s.title}: still waits for ${label}, now ${other.state} (ball ${peer.derive(other).ball}); its own until ${s.waiting.until} has passed — ask the other side or report it to the superagent (#262)` });
    }
  }
  return { finished, stalled };
}

/**
 * #249: a superagent step that relays work which is already finished is settled before it is reported. The relay steps name
 * the lead and the step (`p900.9`), and the owner's message; when the lead's own step is done, or every crate version the
 * step names is on the registry, the relay has nothing left to do. Reporting it as "never started" woke the superagent to
 * re-plan and re-relay a release that had been published hours earlier.
 */
async function settleFinishedRelays(ledger: Ledger, world: World, now: Date): Promise<Step[]> {
  if (!ledger.scope.startsWith("sa")) return [];
  const settled: Step[] = [];
  const peers = ledger.peerViews();
  const LEAD_ALIAS: Record<string, string> = { core: "tensor4all-core", rs: "tensor4all-rs", bench: "tensor4all-bench", hpc: "hpc", koushi: "koushi", sparse: "sparse-ir" };
  for (const s of ledger.steps()) {
    if (s.state !== "todo" && s.state !== "active") continue;
    // #250: an owner_confirms step is the owner's word and nothing else. A relay settle once marked one done because an
    // unrelated lead's step was dropped; the world never decides these.
    if (s.done_when.type === "owner_confirms") continue;
    const text = `${s.title}\n${s.notes ?? ""}`;

    // 1. The lead's step this relay names. `p900.9` in the text, with a lead from the same text (`core lead:`, `lead-tensor4all-core`).
    for (const m of text.matchAll(/\b(p\d+\.\d+)\b/g)) {
      const stepId = m[1];
      // The text may name the lead (`core lead:`, `lead-tensor4all-core`, `koushi`); when it does, only that lead's ledger
      // counts — step ids repeat across plans, and matching another lead's p282.1 marked an unrelated step done (#250).
      const alias = /(?:^|\s|:)(core|rs|bench|hpc|koushi|sparse(?:-ir)?)(?:\s+lead|\s*:)/i.exec(text)?.[1]?.toLowerCase();
      const wanted = alias ? (LEAD_ALIAS[alias.replace("-ir", "")] ?? alias) : undefined;
      const candidates = wanted ? peers.filter((v) => v.scope === `lead:${wanted}`) : peers.filter((v) => v.step(stepId) && v.step(stepId)!.instruction === s.instruction);
      for (const v of candidates) {
        const target = v.step(stepId);
        if (!target) continue;
        if (target.state === "done" || target.state === "dropped") {
          settled.push(ledger.setState(s.id, "done", { actor: "program", evidence: `the relay's step ${stepId} of ${v.scope} is ${target.state} (read at ${now.toISOString()})` }));
        }
        break;
      }
      if (settled.some((x) => x.id === s.id)) break;
    }
    if (settled.some((x) => x.id === s.id)) continue;

    // 2. Every crate version the step names is on the registry: a release relay with nothing left to publish.
    const pairs = [...text.matchAll(/\b([a-z][a-z0-9_-]{2,63})[ \t]+v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/g)]
      .filter(([, n]) => !["crate", "version", "tag", "release"].includes(n)).slice(0, 20);
    if (pairs.length) {
      let all = true;
      for (const [, crate, version] of pairs) {
        const r = world.packages?.versions ? await world.packages.versions("crates", crate).catch(() => undefined) : undefined;
        const hit = r?.versions?.find((v) => v.version === version);
        if (!hit || hit.yanked) { all = false; break; }
      }
      if (all) settled.push(ledger.setState(s.id, "done", { actor: "program", evidence: `${pairs.length} crate version(s) the step names are published on crates.io (read at ${now.toISOString()})` }));
    }
  }
  return settled;
}

/**
 * A parked or waiting step that is finished in the world, or that has sat for a week, is settled here (#124). The first rule
 * reads the artifact the step is about; the second drops it with a note that says to re-plan from the issue if it is still
 * wanted. A step with no key and no age is left for its lead.
 */
async function settleParked(ledger: Ledger, world: World, now: Date, maxDays: number): Promise<Step[]> {
  const settled: Step[] = [];
  for (const s of ledger.steps()) {
    if (s.state !== "parked" && s.state !== "waiting") continue;
    const key = stepKey(s);
    if (key) {
      const [repo, n] = [key.slice(0, key.lastIndexOf("#")), Number(key.slice(key.lastIndexOf("#") + 1))];
      try {
        // #288: the key may name a **PR**. The issue read returns a closed PR as `state: "closed"` whether or not it was
        // merged, and settling on that marked work done whose change is nowhere. A PR settles only when it is merged; an
        // issue settles when it is closed.
        const pr = await world.gh.pr?.(repo, n).catch(() => undefined);
        if (pr) {
          if (pr.state === "merged") {
            settled.push(ledger.setState(s.id, "done", { actor: "program", evidence: `${repo}#${n} merged (read at ${now.toISOString()}): the step it parked on is settled in the world` }));
            continue;
          }
          if (pr.state === "closed") {
            // Closed unmerged is not the completion of a `pr_merged` step: the lead drops it with a reason, and the note says why.
            continue;
          }
          continue;
        }
        const i = await world.gh.issue(repo, n).catch(() => undefined);
        if (i && i.state === "closed" && !(i as { isPullRequest?: boolean }).isPullRequest) {
          // #292: the evidence carries the answer it used (state and whether the close was completed), so a wrong settle can be
          // told apart from a right one by reading the ledger.
          settled.push(ledger.setState(s.id, "done", { actor: "program", evidence: `${repo}#${n} closed (state=closed${(i as { completed?: boolean }).completed ? ", completed" : ", not planned"}, read at ${now.toISOString()}): the step it parked on is settled in the world` }));
          continue;
        }
      } catch { /* an unreadable artifact does not settle a step */ }
    }
    // The age rule applies to the **legacy park** only: a `waiting` step carries a date its lead chose, and dropping it at
    // seven days would overrule that choice. A park had no such date that anyone honoured, which is why it is cleaned here.
    const age = now.getTime() - Date.parse(s.updated);
    if (s.state === "parked" && Number.isFinite(age) && age > maxDays * 86_400_000) {
      ledger.setState(s.id, "dropped", { actor: "program", reason: `${s.state} for ${Math.round(age / 86_400_000)} days with no change; re-plan from the issue if still wanted` });
    }
  }
  return settled;
}

/** The ten-minute check (or, read-only, the digest's view): settle what the world has settled, announce what is ready, report what is stuck. */
export async function stallCheck(
  ledger: Ledger, world: World, memory: Memory, th: ProjectConfig["stall"], now: Date, opts: { readOnly?: boolean } = {},
): Promise<StallReport> {
  world = { ...world, gh: observationReads(world.gh) };
  // `readOnly` (the digest) looks without changing anything: settling and marking belong to the ten-minute check alone.
  const finished = opts.readOnly ? [] : await settleSteps(ledger, world);
  // The parked steps are the mass (#124: 334 in core): most name an artifact that has since closed, and the rest have not moved
  // for a week. Both are settled by the program on this tick, with no model and no wake.
  if (!opts.readOnly) finished.push(...(await settleParked(ledger, world, now, th.parkMaxDays ?? 7)));
  // #249: a relay whose work is finished (the lead's step done, the crates published) is settled, not reported.
  if (!opts.readOnly) finished.push(...(await settleFinishedRelays(ledger, world, now)));
  // #262: a cross-ledger wait ends when the step it names is done; dropped or missing stops it being silent.
  const joints = opts.readOnly ? { finished: [], stalled: [] } : await settleJoints(ledger, now);
  finished.push(...joints.finished);
  await observeSteps(ledger, world, ledger.kinds, now);
  const ready = ledger.readySteps();
  if (!opts.readOnly) for (const s of ready) ledger.markReady(s.id);

  const stalled: StallItem[] = [...joints.stalled];
  const t = now.getTime();
  const threadOf = (s: Step) => ledger.plan(s.plan)?.thread;

  // #255: a done or dropped step is not work any more; a finding about it (a red check from before the drop, a missing
  // closing reference) sends the lead to re-argue a decision it already made. Closed steps are skipped outright.
  for (const s of ledger.steps().filter((x) => x.state !== "done" && x.state !== "dropped")) {
    const open = true;
    // #203/#206: a checkable condition whose handle lacks the PR/tag/version cannot settle by itself — but a step that is
    // declared early (dependencies still open), waits with a reason and a future `until`, is parked before its review date,
    // or is attended by a live worker/request is not a stall: the handle gets filled when the PR opens. Report it only
    // when it is the step's own turn and nobody is working on it.
    // A `waiting` step's own note is the wait (until_passed after `until`); the condition note is not added beside it.
    const waitHeld = s.state === "waiting" || (s.state === "parked" && (!s.parked || Date.parse(s.parked.review_at) > t));
    const depsPending = s.after.some((a) => ledger.step(a)?.state !== "done");
    const attended = (typeof s.handle?.request === "string" && s.handle.request !== "") || (typeof s.handle?.worker === "string" && s.handle.worker !== "" && ledger.observed.get(s.id)?.workerAlive !== false);
    const incomplete = open && !waitHeld && !depsPending && !attended ? conditionMissing(s.done_when, s) : undefined;
    if (incomplete) stalled.push({ kind: "condition_incomplete", id: s.id, thread: threadOf(s), key: `condition_incomplete:${s.id}:${incomplete}`, detail: `${s.id} ${s.title}: its condition cannot settle — ${incomplete}; put it in the step's handle or done_when (task_update handle, or task_update done_when)` });
    // An issue_closed step whose PR does not close the issue never finishes by itself: reported as soon as it is seen.
    const miss = open ? closingReferenceMissing(s, ledger.observed.get(s.id)) : undefined;
    if (miss) stalled.push({ kind: "no_closing_reference", id: s.id, thread: threadOf(s), key: `no_closing_reference:${s.id}:${miss}`, detail: `${s.id} ${s.title}: ${miss}` });
    // The worker is gone: the ball is with the owner of the step, and the next check says so again.
    if (open && s.state !== "parked" && ledger.observed.get(s.id)?.workerAlive === false && typeof s.handle?.worker === "string") {
      stalled.push({ kind: "worker_gone", id: s.id, thread: threadOf(s), key: `worker_gone:${s.id}:${s.handle.worker}`, detail: `${s.id} ${s.title}: worker ${s.handle.worker} no longer runs; the ball is with ${s.owner} (${ledger.derive(s).why})` });
    }
    // A wait, park or question is a contract: nothing about its PR is reported while it holds — `until` in the future is
    // not a stall (#204: a step waiting on a third-party author was reported every ~30 min), and a park says nothing before
    // `review_at` (#84). When the wait expires the until_passed note says so (what it waits on), not the PR line.
    const parkDue = s.state === "parked" && (!s.parked || Date.parse(s.parked.review_at) <= t);
    if (open && ((s.state === "parked" && parkDue) || s.state === "needs_owner")) {
      const p = ledger.observed.get(s.id)?.pr;
      // "Red" means a **required** context failed; the rollup alone counts checks the branch does not require (#80).
      // For a step that is only **waiting**, the wait is a contract and this block does not run (#204): the wait-expired note
      // replaces it after `until`, so the stale `repository rules review` rollup no longer wakes the lead.
      const red = p?.stale ? [] : p?.requiredRed ?? (p?.checks === "failure" ? ["(the rollup)"] : []);
      if (p?.state === "open" && red.length) stalled.push({ kind: "ci_red", id: s.id, thread: threadOf(s), key: JSON.stringify(["ci_red", s.id, s.state, s.handle?.repo, s.handle?.pr, p.headSha, [...red].sort()]), detail: `${s.id} ${s.title}: a required context of its PR failed (${red.join(", ")}) although the step is ${s.state}; ${ledger.derive(s).why}` });
      else if (p?.state === "open" && !p.stale && p.reviewDecision === "CHANGES_REQUESTED") stalled.push({ kind: "changes_requested", id: s.id, thread: threadOf(s), key: `changes_requested:${s.id}:${s.state}`, detail: `${s.id} ${s.title}: changes were requested on its PR although the step is ${s.state}; ${ledger.derive(s).why}` });
    }
    // A merge the program did not make: `pr_merge` records what it merges, so an observed merge with no record came from the
    // GitHub UI, a manual `gh pr merge` or an armed auto-merge. One line per step, so the owner learns the path exists.
    const seen = ledger.observed.get(s.id);
    if (seen?.pr?.state === "merged" && typeof s.handle?.pr === "number" && typeof s.handle?.repo === "string" && open) {
      const rec = ledger.merges().some((m) => m.repo === s.handle!.repo && m.pr === s.handle!.pr);
      if (!rec) {
        const by = seen.pr.mergedBy ? ` (merged by ${seen.pr.mergedBy}${seen.pr.mergedAt ? ` at ${seen.pr.mergedAt}` : ""})` : "";
        stalled.push({ kind: "merged_outside", id: s.id, thread: threadOf(s), key: `merged_outside:${s.id}:${seen.pr.mergedAt ?? ""}`, detail: `${s.id} ${s.title}: ${s.handle.repo}#${s.handle.pr} is merged${by} and this ledger has no record of merging it — the merge was made outside pr_merge (the GitHub UI, a manual gh pr merge, or an auto-merge); the review gate did not run` });
      }
    }
    if (s.state === "parked" && s.parked && Date.parse(s.parked.review_at) <= t) {
      stalled.push({ kind: "park_review_due", id: s.id, thread: threadOf(s), key: `park_review_due:${s.id}:${s.parked.review_at}:${s.parked.reason}`, detail: `${s.id} ${s.title}: parked (${s.parked.reason}), review date ${s.parked.review_at} has passed` });
    } else if (s.state === "waiting" && s.waiting && Date.parse(s.waiting.until) <= t) {
      stalled.push({ kind: "until_passed", id: s.id, thread: threadOf(s), key: `until_passed:${s.id}:${s.waiting.until}:${s.waiting.on}`, detail: `${s.id} ${s.title}: waiting on ${s.waiting.on}, check time ${s.waiting.until} has passed` });
    } else if (s.state === "active") {
      const age = t - Date.parse(s.updated);
      const c = s.done_when;
      let item: StallItem | undefined;
      if (c.type === "pr_merged" && c.pr !== undefined) {
        try {
          const pr = await world.gh.pr(c.repo, c.pr);
          const since = t - Date.parse(pr.updatedAt);
          if (pr.state === "open" && pr.checks === "success" && !pr.draft && pr.reviewDecision !== "CHANGES_REQUESTED" && since >= th.prReadyHours * HOUR) {
            item = { kind: "pr_ready_not_merged", id: s.id, thread: threadOf(s), key: `pr_ready_not_merged:${s.id}:${pr.checks}:${pr.reviewDecision}:${pr.draft}:${pr.headSha}`, detail: `${s.id} ${s.title}: ${c.repo}#${c.pr} has been ready to merge for ${Math.floor(since / HOUR)}h` };
          } else if (pr.state === "open" && pr.checks === "failure" && since >= th.ciRedHours * HOUR) {
            item = { kind: "ci_red", id: s.id, thread: threadOf(s), key: `ci_red:${s.id}:${pr.checks}:${pr.headSha}`, detail: `${s.id} ${s.title}: CI of ${c.repo}#${c.pr} has been red for ${Math.floor(since / HOUR)}h` };
          }
        } catch { /* the world is unreachable: fall back to the silence rule */ }
      }
      if (!item && age >= th.activeSilentHours * HOUR) {
        item = { kind: "silent", id: s.id, thread: threadOf(s), key: `silent:${s.id}:${s.updated}`, detail: `${s.id} ${s.title}: no movement for ${Math.floor(age / HOUR)}h` };
      }
      if (item) stalled.push(item);
    } else if (s.state === "todo" && s.ready_notified && !ready.some((r) => r.id === s.id) && t - Date.parse(s.updated) >= th.instructionMinutes * MIN && ledger.isStartable(s)) {
      // A lead's ready step needs a worker or a request for one; a step with either is attended.
      if (ledger.scope.startsWith("lead:")) {
        const attended = (typeof s.handle?.worker === "string" && s.handle.worker !== "") || (typeof s.handle?.request === "string" && s.handle.request !== "");
        if (!attended) stalled.push({ kind: "ready_unattended", id: s.id, thread: threadOf(s), key: `ready_unattended:${s.id}:${s.updated}`, detail: `${s.id} ${s.title}: ready since ${s.updated}, with neither a worker request nor a worker` });
        continue;
      }
      stalled.push({ kind: "ready_not_started", id: s.id, thread: threadOf(s), key: `ready_not_started:${s.id}:${s.updated}`, detail: `${s.id} ${s.title}: ready since ${s.updated}, never started` });
    }
  }

  // #231/#244: a question that waits on the owner. An hour-based threshold keeps a fresh *delivered* question quiet — but a
  // question that never reached #sir is reported at once, because the owner has seen nothing and waiting hides it (#244:
  // a 403 "membership leave" left a question undelivered, and the patrol only said so hours later).
  for (const s of ledger.steps()) {
    if (s.state !== "needs_owner") continue;
    const since = Date.parse(s.question_at ?? s.updated) || 0;
    const age = t - since;
    const hours = Math.floor(age / HOUR);
    if (!s.question_event) {
      const minutes = Math.floor(age / MIN);
      stalled.push({ kind: "owner_question", id: s.id, thread: threadOf(s), key: JSON.stringify(["owner_question", "undelivered", s.id, s.question]), detail: `${s.id} ${s.title}: needs the owner's answer and the question was never delivered to #sir (${minutes}m${minutes >= 60 ? ` = ${hours}h` : ""}): ${String(s.question ?? "").slice(0, 160)} — post it in #sir (matrix_send to the owner room) and record it, or move the step on` });
      continue;
    }
    if (age < th.questionHours * HOUR) continue;
    // The common case in the ledger: a question asking for a label that the issue already carries (ai-ready on
    // tenferro-rs#3183). Re-read the artifact before asking again; a met condition means the step is settled.
    const wantReady = /ai-ready/i.test(s.question ?? "");
    const key = stepKey(s);
    if (wantReady && key) {
      const [repo, n] = [key.slice(0, key.lastIndexOf("#")), Number(key.slice(key.lastIndexOf("#") + 1))];
      try {
        const i = await world.gh.issue(repo, n).catch(() => undefined);
        if (i?.labels?.some((l) => String(l).toLowerCase() === "ai-ready")) {
          stalled.push({ kind: "owner_question", id: s.id, thread: threadOf(s), key: `owner_question:settled:${s.id}:${s.question_event ?? ""}`, detail: `${s.id} ${s.title}: SETTLED — the question asks for ai-ready on ${repo}#${n}, which already carries it (${hours}h in needs_owner): move the step on (the answer is in the issue)` });
          continue;
        }
      } catch { /* an unreadable artifact does not settle the step */ }
    }
    stalled.push({ kind: "owner_question", id: s.id, thread: threadOf(s), key: JSON.stringify(["owner_question", "wait", s.id, s.question_event, s.question]), detail: `${s.id} ${s.title}: needs the owner's answer for ${hours}h (asked in #sir as ${s.question_event}): ${String(s.question ?? "").slice(0, 160)} — if it is still open, say what the step waits on and when it is looked at again; if the world already answered it, move the step on` });
  }

  // #249 (recurrence): an instruction the lead answered in its own thread is not a stall. The program marks it answered when
  // the lead posts into that thread (or the DM), so a run that reads the stall list does not plan finished work again.
  const answered = new Set(memory.answeredInstructions?.() ?? []);
  for (const i of memory.instructions()) {
    if (i.status === "open" && !answered.has(i.event_id) && t - Date.parse(i.time) >= th.instructionMinutes * MIN) {
      stalled.push({ kind: "instruction_without_task", id: i.event_id, thread: i.thread, key: `instruction_without_task:${i.event_id}:${i.status}`, detail: `instruction without a task since ${i.time}: ${i.body.slice(0, 200)} — check whether the work is already done (the lead's later messages in this thread, the steps it made under an older plan) before planning it again` });
    }
  }
  return { finished, ready, stalled };
}

/** `Closes org/repo#n` (or fixes/resolves, with or without the repository) in a PR text. */
export function closesIssue(text: string, repo: string, issue: number): boolean {
  const re = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+(?:([\w.-]+\/[\w.-]+))?#(\d+)\b/gi;
  for (const m of text.matchAll(re)) if (Number(m[2]) === issue && (m[1] ?? repo).toLowerCase() === repo.toLowerCase()) return true;
  return false;
}

/** Why a step's PR does not close its issue, or `undefined`. Uses what GitHub says it will close. */
export function closingReferenceMissing(s: Step, o?: Observation): string | undefined {
  const d = s.done_when;
  if (d.type !== "issue_closed" || !o?.pr || o.pr.state !== "open" || o.pr.closes === undefined) return undefined;
  const ref = `${d.repo}#${d.issue}`;
  if (o.pr.closes.some((c) => c.toLowerCase() === ref.toLowerCase())) return undefined;
  return `its PR ${s.handle?.repo}#${s.handle?.pr} has no closing reference to ${ref} (add "Closes ${ref}" to the PR), so merging it will not close the issue`;
}

/**
 * #308: the stall findings the program has already told an agent, by key. A finding with the same key is not sent again
 * before `recheckMs` (default 6 h: the state is rechecked then, and sent again if still true); a changed key (a new head,
 * CI, wait time, owner answer) or a new finding is sent at once. A finding that disappeared is forgotten, so a recurrence
 * after a fix is news.
 */
export class StallDeduper {
  private sent = new Map<string, { at: number }>();
  constructor(private readonly recheckMs: number = STALL_RECHECK_MS) {}
  fresh<T extends { key?: string; detail: string }>(items: T[], now: number): T[] {
    const k = (x: { key?: string; detail: string }) => x.key ?? x.detail;
    const present = new Set(items.map(k));
    for (const old of [...this.sent.keys()]) if (!present.has(old)) this.sent.delete(old);
    const out = items.filter((x) => {
      const at = this.sent.get(k(x))?.at;
      return at === undefined || now - at >= this.recheckMs;
    });
    for (const x of out) this.sent.set(k(x), { at: now });
    return out;
  }

  /** A held finding must still be in the latest observation, with the same wake generation.
   * Check local state as well: another lane can resolve an item between two polls. */
  current(ledger: Ledger, items: StallItem[]): () => StallItem[] {
    const version = (item: StallItem) => {
      if (item.kind === "instruction_without_task") return item.id;
      const s = ledger.step(item.id);
      if (!s || s.state === "done" || s.state === "dropped") return;
      if (item.kind === "owner_question" && s.state !== "needs_owner") return;
      if (item.kind === "owner_question") return JSON.stringify([s.question, s.question_event, s.question_at]);
      if (item.kind === "until_passed") return s.state === "waiting" ? JSON.stringify(s.waiting) : undefined;
      if (item.kind === "park_review_due") return s.state === "parked" ? JSON.stringify(s.parked) : undefined;
      return JSON.stringify([s.state, s.handle, s.updated]);
    };
    const refs = items.map(item => ({
      item, version: version(item), token: this.sent.get(item.key ?? item.detail),
    }));
    return () => refs.filter(x => {
      const key = x.item.key ?? x.item.detail;
      if (!x.token || this.sent.get(key) !== x.token) return false;
      if (x.version !== undefined && version(x.item) === x.version) return true;
      this.sent.delete(key); // A cancelled wake cannot consume the next reminder.
      return false;
    }).map(x => x.item);
  }
}

/** How often a finding with the same state is sent again while it is still true. */
export const STALL_RECHECK_MS = 6 * 3_600_000;

/**
 * #309 (part 4): a `waiting` step whose worker request is no longer pending in the superagent's queue. The lead's own
 * ledger cannot see the queue; the program publishes it (`worker-queue.json` in the project state) and wakes the lead
 * with this finding, so it reads the answer in its work room and moves the step on (or asks again) instead of waiting.
 */
export function goneRequestWaits(ledger: Ledger, pending: string[]): StallItem[] {
  const set = new Set(pending);
  const out: StallItem[] = [];
  for (const s of ledger.steps()) {
    if (s.state !== "waiting" || typeof s.handle?.request !== "string" || !s.handle.request) continue;
    if (set.has(s.handle.request)) continue;
    out.push({
      kind: "request_gone", id: s.id, thread: ledger.plan(s.plan)?.thread, key: `request_gone:${s.id}:${s.handle.request}`,
      detail: `${s.id} ${s.title}: waits for worker request ${s.handle.request}, which is no longer in the queue (refused, cancelled or answered while the step waited) — read the answer in your work room and move the step on, or request a worker again`,
    });
  }
  return out;
}
