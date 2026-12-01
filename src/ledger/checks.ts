import { GithubApi, PackageRegistry } from "../github.js";
import { Ledger } from "./ledger.js";
import { DoneWhen, Step } from "./types.js";

export interface CheckResult { met: boolean; evidence?: string; note?: string }

export interface World {
  gh: GithubApi;
  packages: PackageRegistry;
  /** Run a project gate script; resolves to its exit code. */
  gate: (script: string) => Promise<number>;
}

/** Evaluate a typed completion condition against the world. Never throws: errors are `met: false`. */
export async function checkCondition(d: DoneWhen, world: World, ledger: Ledger): Promise<CheckResult> {
  try {
    switch (d.type) {
      case "pr_merged": {
        if (d.pr === undefined) return { met: false, note: "PR number not filled in yet" };
        const pr = await world.gh.pr(d.repo, d.pr);
        return pr.state === "merged" ? { met: true, evidence: `${d.repo}#${d.pr} merged, commit ${pr.mergeCommit ?? "unknown"}` } : { met: false, note: `PR is ${pr.state}` };
      }
      case "issue_closed": {
        const i = await world.gh.issue(d.repo, d.issue);
        return i.state === "closed" && i.completed ? { met: true, evidence: `${d.repo}#${d.issue} closed as completed` } : { met: false, note: i.state === "closed" ? "closed, but not as completed" : "open" };
      }
      case "tag_exists":
        return (await world.gh.tagExists(d.repo, d.tag)) ? { met: true, evidence: `tag ${d.tag} exists in ${d.repo}` } : { met: false };
      case "release_published":
        return (await world.gh.releasePublished(d.repo, d.tag)) ? { met: true, evidence: `release ${d.tag} published in ${d.repo}` } : { met: false };
      case "package_published":
        return (await world.packages.published(d.registry, d.name, d.version)) ? { met: true, evidence: `${d.name} ${d.version} on ${d.registry}` } : { met: false };
      case "ci_green": {
        const r = await world.gh.latestRun(d.repo, d.ref, d.workflow);
        return r?.conclusion === "success" ? { met: true, evidence: `latest ${d.workflow} run on ${d.ref} passed: ${r.url}` } : { met: false, note: r ? `latest run: ${r.conclusion || "running"}` : "no run" };
      }
      case "review_passed": {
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
    }
  } catch (e) {
    return { met: false, note: `check failed: ${(e as Error).message}` };
  }
}

/**
 * Check every active or waiting step with a checkable condition; set `done` for the ones that are met
 * (only the program does this). Returns the steps it finished.
 */
export async function settleSteps(ledger: Ledger, world: World): Promise<Step[]> {
  const finished: Step[] = [];
  for (const s of [...ledger.steps({ state: "active" }), ...ledger.steps({ state: "waiting" }), ...ledger.steps({ state: "needs_owner" })]) {
    if (s.done_when.type === "owner_confirms") continue;
    const r = await checkCondition(s.done_when, world, ledger);
    if (r.met) finished.push(ledger.setState(s.id, "done", { actor: "program", evidence: r.evidence }));
  }
  return finished;
}
