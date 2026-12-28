import { PackageRegistry, type PrMeta } from "../github.js";
import type { ObservationApi } from "../read-cache.js";
import { Observation } from "./derive.js";
import { Kinds } from "./kinds.js";
import { Ledger } from "./ledger.js";
import { DoneWhen, Step } from "./types.js";

export interface CheckResult { met: boolean; evidence?: string; note?: string }

export interface World {
  gh: ObservationApi;
  packages: PackageRegistry;
  /** Run a project gate script; resolves to its exit code. */
  gate: (script: string) => Promise<number>;
  /** Whether a worker still runs. Absent: the worker is taken to run (nothing can tell yet). */
  workerAlive?: (name: string) => boolean | Promise<boolean>;
}

/**
 * Whether a worker runs, from the worker table the superagent's `worker_list` shows (`name kind state ...`, tab or space
 * separated; state `running`). A worker that is not listed is gone. The table is asked once per ten seconds, not per step.
 */
export function workerAliveFrom(port: { list(): Promise<string> }, clock: () => Date, ttlMs = 10_000): NonNullable<World["workerAlive"]> {
  let cache: { at: number; running: Set<string> } | undefined;
  return async (name) => {
    const now = clock().getTime();
    if (!cache || now - cache.at >= ttlMs || now < cache.at) {
      const running = new Set<string>();
      for (const line of (await port.list()).split("\n")) {
        const t = line.trim().split(/\s+/);
        if (t.length >= 3 && t[2] === "running") running.add(t[0]);
      }
      cache = { at: now, running };
    }
    return cache.running.has(name);
  };
}

/** Evaluate a typed completion condition against the world. Never throws: errors are `met: false`. */
export async function checkCondition(d: DoneWhen, world: World, ledger: Ledger, step?: Step): Promise<CheckResult> {
  try {
    switch (d.type) {
      case "pr_merged": {
        // `pr: 0` (or absent) is a bookkeeping slip, not a reason to wait for ever: the handle knows the PR the step is
        // about (#46 — a merged PR left the step in `waiting` and the stall check named it every ten minutes).
        const n = d.pr || (typeof step?.handle?.pr === "number" ? step.handle.pr : 0);
        if (!n) return { met: false, note: "the step names no PR (done_when.pr is 0 and the handle has none): set it with task_update done_when" };
        const pr = await world.gh.pr(d.repo, n);
        // #288: `state: "closed"` covers both "merged" and "closed without a merge" in the REST shape. A PR closed unmerged is
        // **not** on the target branch: the step stays open (the lead drops it with a reason) and the note says which it is.
        if (pr.state === "merged") return { met: true, evidence: `${d.repo}#${n} merged, commit ${pr.mergeCommit ?? "unknown"}` };
        if (pr.state === "closed") return { met: false, note: `PR ${d.repo}#${n} was closed unmerged: the work is not on the target branch — drop the step with a reason, or open a fresh PR` };
        return { met: false, note: `PR is ${pr.state}` };
      }
      case "issue_closed": {
        const i = await world.gh.issue(d.repo, d.issue);
        if (i.state !== "closed") return { met: false, note: "open" };
        // A **reasoned close** counts: "closed as not planned" is a decision someone made and recorded, and it is the only
        // close a pull request can have without merging (`pr_merged` does not apply, `owner_confirms` would ask the owner
        // about a colleague's bookkeeping). Requiring `completed` left such steps stalled for days (#104: koushi-matrix
        // #2333 and four more ledgers).
        return { met: true, evidence: `${d.repo}#${d.issue} closed${i.completed ? " as completed" : " as not planned"}` };
      }
      case "tag_exists": {
        // A tag name alone is not the tag the publish starts from: `v0.18.1` was a workspace tag at another commit while the
        // crate's release tag did not exist yet (#162). With `commit`, the tag's target is checked.
        if (d.commit && world.gh.tagCommit) {
          const at = await world.gh.tagCommit(d.repo, d.tag).catch(() => undefined);
          if (!at) return { met: false, note: `tag ${d.tag} does not exist in ${d.repo}` };
          const want = d.commit.toLowerCase();
          const got = at.toLowerCase();
          return got.startsWith(want.slice(0, 40)) || want.startsWith(got.slice(0, 40))
            ? { met: true, evidence: `tag ${d.tag} points at ${got.slice(0, 12)} in ${d.repo}` }
            : { met: false, note: `tag ${d.tag} points at ${got.slice(0, 12)}, not at the expected ${want.slice(0, 12)}` };
        }
        return (await world.gh.tagExists(d.repo, d.tag)) ? { met: true, evidence: `tag ${d.tag} exists in ${d.repo}` } : { met: false };
      }
      case "release_published":
        return (await world.gh.releasePublished(d.repo, d.tag)) ? { met: true, evidence: `release ${d.tag} published in ${d.repo}` } : { met: false };
      case "package_published": {
        if (!(await world.packages.published(d.registry, d.name, d.version))) return { met: false };
        // Published is not released: the rule is tag first, publish from the tag. The artifact says which commit it was
        // built from (`.cargo_vcs_info.json`), and no tag at that commit means the step is not done (issue #76).
        const sha = await world.packages.vcsCommit?.(d.registry, d.name, d.version);
        if (!sha || !d.repo || !world.gh.tagAt) return { met: true, evidence: `${d.name} ${d.version} on ${d.registry}${sha ? ` (built from ${sha.slice(0, 10)}; no repository to check the tag in)` : ""}` };
        const tag = await world.gh.tagAt(d.repo, sha);
        if (!tag) return { met: false, note: `${d.name} ${d.version} is on ${d.registry}, but no tag in ${d.repo} points at ${sha.slice(0, 10)}, the commit the crate was built from: tag first, then publish` };
        return { met: true, evidence: `${d.name} ${d.version} on ${d.registry}, tag ${tag.tag} at ${sha.slice(0, 10)}` };
      }
      case "ci_green": {
        const r = await world.gh.latestRun(d.repo, d.ref, d.workflow);
        return r?.conclusion === "success" ? { met: true, evidence: `latest ${d.workflow} run on ${d.ref} passed: ${r.url}` } : { met: false, note: r ? `latest run: ${r.conclusion || "running"}` : "no run" };
      }
      // A merged PR cannot be re-checked: its head no longer accepts changes, and the merge itself was the repository's gate
      // saying yes. A condition that names that head is satisfied by the merge (#91: p353.4 stayed open for 7 hours with a
      // `why` that promised a settle that could not happen).
      case "review_passed": {
        if (d.pr !== undefined) {
          const pr = await world.gh.pr(d.repo, d.pr).catch(() => undefined);
          if (pr?.state === "merged") return { met: true, evidence: `${d.repo}#${d.pr} was merged at ${pr.mergedAt ?? "a known time"}: the merge carried the verdict this condition asked for` };
        }
        if (d.pr === undefined) return { met: false, note: "PR number not filled in yet" };
        const head = (await world.gh.pr(d.repo, d.pr)).headSha;
        // Only a verdict recorded by a subagent or a worker for the PR's current head commit counts.
        const v = ledger.verdicts(d.repo, d.pr).find((x) => x.head === head && x.verdict === "approve" && x.by !== "superagent" && !x.by.startsWith("lead:"));
        return v ? { met: true, evidence: `approved by ${v.by} at ${head.slice(0, 12)}` } : { met: false, note: "no approval for the current head commit" };
      }
      case "gate": {
        const code = await world.gate(d.script);
        return code === 0 ? { met: true, evidence: `gate ${d.script} exited 0` } : { met: false, note: `gate exited ${code}` };
      }
      case "owner_confirms":
        return { met: false };
      case "children_done": {
        if (!step) return { met: false, note: "children_done needs the step" };
        const kids = ledger.children(step.id);
        if (!kids.length) return { met: false, note: "no step names this one as its parent" };
        const dropped = kids.filter((k) => k.step.state === "dropped");
        if (dropped.length) return { met: false, note: `${dropped.map((k) => k.step.id).join(", ")} dropped: the umbrella waits for the owner to decide` };
        const open = kids.filter((k) => k.step.state !== "done");
        return open.length
          ? { met: false, note: `${open.length} of ${kids.length} children not done: ${open.map((k) => k.step.id).join(", ")}` }
          : { met: true, evidence: `all ${kids.length} children done: ${kids.map((k) => k.step.id).join(", ")}` };
      }
    }
  } catch (e) {
    return { met: false, note: `check failed: ${(e as Error).message}` };
  }
}

/**
 * Check every open step with a checkable condition; set `done` for the ones that are met (only the program does
 * this). A step that finishes has its parent checked again at once, and umbrellas (`children_done`) are checked
 * until nothing more changes, so a chain of umbrellas settles in one pass. Returns the steps it finished.
 */
export async function settleSteps(ledger: Ledger, world: World): Promise<Step[]> {
  ledger.refreshPeers();
  const finished: Step[] = [];
  const settle = async (s: Step): Promise<boolean> => {
    if (s.state === "done" || s.state === "dropped" || s.done_when.type === "owner_confirms") return false;
    const r = await checkCondition(s.done_when, world, ledger, s);
    if (!r.met) return false;
    finished.push(ledger.setState(s.id, "done", { actor: "program", evidence: r.evidence }));
    // The umbrella re-derives: the parent is checked again now, not at its next turn.
    const parent = ledger.localParent(s.parent);
    const p = parent ? ledger.step(parent) : undefined;
    if (p && p.state !== "parked") await settle(p);
    return true;
  };
  for (const s of [...ledger.steps({ state: "active" }), ...ledger.steps({ state: "waiting" }), ...ledger.steps({ state: "needs_owner" })]) await settle(s);
  // A step whose condition already holds settles whether it ever started: created after the fact (an issue that was
  // already closed, a PR that was already merged) is exactly the case that used to sit in `todo` for ever (#34). Last,
  // so a parent that waits on children sees them settled first.
  for (const s of ledger.steps({ state: "todo" })) await settle(s);
  // #195: an owner_confirms step that only gates a publish which is already on the registry is moot (t4a-gemm 0.21.0:
  // p737.2 package_published was done while p737.1 waited for the owner). Settle it instead of reporting it again.
  {
    const all = ledger.steps();
    const after = (from: string, target: string, seen = new Set<string>()): boolean => {
      if (seen.has(from)) return false; seen.add(from);
      for (const x of all) if ((x.after ?? []).includes(from) && (x.id === target || after(x.id, target, seen))) return true;
      return false;
    };
    for (const s of all) {
      if (s.done_when.type !== "owner_confirms" || s.state === "done" || s.state === "dropped") continue;
      for (const p of all) {
        if (p.done_when.type !== "package_published" || !after(s.id, p.id)) continue;
        const r = await checkCondition(p.done_when, world, ledger, p).catch(() => ({ met: false } as { met: boolean; evidence?: string }));
        if (r.met) { finished.push(ledger.setState(s.id, "done", { actor: "program", evidence: `${r.evidence}: the owner_confirms step is moot (#195)` })); break; }
      }
    }
  }
  // A dropped child never completes: the umbrella goes to the owner once for it, and stays there until someone resolves it.
  for (const s of ledger.steps()) {
    if (s.done_when.type !== "children_done" || s.state === "done" || s.state === "dropped" || s.state === "parked" || s.state === "needs_owner") continue;
    const gone = ledger.children(s.id).filter((k) => k.step.state === "dropped");
    if (!gone.length) continue;
    const question = `${gone.map((k) => `${k.ledger}:${k.step.id}`).join(", ")} was dropped (${gone[0].step.dropped?.reason ?? "no reason"}), so ${s.id} cannot complete as it stands: replace the child, move it to another parent, or drop ${s.id}`;
    if (!ledger.askedBefore(s.id, question)) ledger.setState(s.id, "needs_owner", { actor: "program", question });
  }
  // Umbrellas stand in any open state (todo, ready): their completion is the children's. Those whose children are in a lead's ledger wait for the lead's check.
  for (let again = true; again;) {
    again = false;
    for (const s of ledger.steps()) if (s.done_when.type === "children_done" && s.state !== "parked" && (await settle(s))) again = true;
  }
  return finished;
}

/** Separate required failures from progress. Missing contexts and failed reads never prove success.
 * This snapshot drives scheduling only. The merge gate reads its own evidence. */
async function observePr(gh: ObservationApi, repo: string, number: number, p: PrMeta): Promise<NonNullable<Observation["pr"]>> {
  const result: NonNullable<Observation["pr"]> = {
    repo, number, headSha: p.headSha, state: p.state, draft: p.draft, checks: p.checks, reviewDecision: p.reviewDecision,
    closes: p.closes, ...(p.mergedBy ? { mergedBy: p.mergedBy } : {}), ...(p.mergedAt ? { mergedAt: p.mergedAt } : {}),
  };
  const policy = await gh.protection?.(repo).catch(() => undefined);
  const wrongBranch = !!(p.base && policy?.branch && p.base !== policy.branch);
  const incomplete = !!gh.protection && (!policy || !!policy.error || wrongBranch);
  // #80/#226: one policy source may still give us a known requirement if another is inaccessible.
  const required = wrongBranch ? [] : [...new Set([...(policy?.requiredChecks ?? []),
    ...(policy?.rules ?? []).flatMap(r => r.required ?? [])])];
  if (required.length) {
    const [runs, statuses] = await Promise.all([
      gh.prChecks?.(repo, p.headSha).catch(() => undefined),
      gh.commitStatuses?.(repo, p.headSha).catch(() => undefined),
    ]);
    const rows = [...(runs ?? []), ...(statuses ?? [])];
    result.requiredChecks = required;
    result.requiredRed = []; result.requiredGreen = []; result.requiredPending = []; result.requiredUnknown = [];
    for (const name of required) {
      const buckets = rows.filter(r => r.name === name).map(r => r.bucket);
      // #84: absent draft review contexts are inapplicable.
      if (!buckets.length && p.draft && /verdict[ _-]*at[ _-]*head|xreview/i.test(name)) continue;
      if (buckets.includes("fail")) result.requiredRed.push(name);
      else if (buckets.includes("pending")) result.requiredPending.push(name);
      else if (buckets.length && buckets.every(b => b === "pass")) result.requiredGreen.push(name);
      else result.requiredUnknown.push(name);
    }
  } else if (incomplete) {
    result.requiredRed = []; // A rollup failure cannot identify a required failure here.
  }
  // Do not hide a missing review, a prior-head approval, a conflict or an unknown required check.
  const currentApproval = p.reviewDecision === "APPROVED" && (p.reviews
    ? p.reviews.some(r => r.state === "APPROVED" && r.commit === p.headSha)
    : !p.reviewHeads?.length || p.reviewHeads.includes(p.headSha));
  result.waitForCI = !!p.headSha && p.state === "open" && !p.draft && currentApproval &&
    p.mergeable !== "CONFLICTING" && p.checks === "pending" && !incomplete &&
    !result.requiredRed?.length && !result.requiredUnknown?.length &&
    (!required.length || !!result.requiredPending?.length);
  return result;
}

/**
 * Look at the world for every open step and keep what was seen (in memory) for `derive`: the PR on GitHub, the issue,
 * whether the worker runs. A failed look keeps the last one. Nothing is written to the ledger.
 */
export async function observeSteps(ledger: Ledger, world: World, kinds: Kinds, now: Date): Promise<void> {
  for (const s of ledger.steps()) {
    if (s.state === "done" || s.state === "dropped") { ledger.observed.delete(s.id); continue; }
    let observe: string[] = [];
    try { observe = s.kind ? kinds.get(s.kind).observe : []; } catch { /* a kind that cannot be read observes nothing */ }
    const o: Observation = { ...ledger.observed.get(s.id), at: now.toISOString() };
    const h = s.handle ?? {};
    if (typeof h.repo === "string") {
      if (observe.includes("pr") && typeof h.pr === "number") {
        try {
          const p = await world.gh.pr(h.repo, h.pr);
          o.pr = await observePr(world.gh, h.repo, h.pr, p);
        } catch { if (o.pr) o.pr = { ...o.pr, stale: true, waitForCI: false }; }
      }
      if (observe.includes("issue") && typeof h.issue === "number") {
        try { const i = await world.gh.issue(h.repo, h.issue); o.issue = { state: i.state, completed: i.completed }; } catch { /* keep the last look */ }
      }
    }
    if (observe.includes("worker") && typeof h.worker === "string" && world.workerAlive) {
      try { o.workerAlive = await world.workerAlive(h.worker); } catch { /* unknown */ }
    }
    ledger.observed.set(s.id, o);
  }
}
