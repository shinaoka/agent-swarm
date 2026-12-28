import type { CarryGh } from "./carry.js";
import type { GithubApi } from "./github.js";

/** One method on one client for one observation pass. Primitive tuples only.
 * Share pending work too. A failed read cannot poison a later retry. */
export function readOnce<A extends (string | number)[], V>(fetch: (...args: A) => Promise<V>) {
  const values = new Map<string, Promise<V>>();
  return (...args: A): Promise<V> => {
    const key = JSON.stringify(args);
    let promise = values.get(key);
    if (!promise) {
      promise = Promise.resolve().then(() => fetch(...args));
      values.set(key, promise);
      void promise.catch(() => values.delete(key));
    }
    return promise;
  };
}

export type ObservationApi = Pick<
  GithubApi,
  | "pr"
  | "issue"
  | "protection"
  | "prChecks"
  | "commitStatuses"
  | "latestRun"
  | "releasePublished"
  | "tagAt"
  | "tagCommit"
  | "tagExists"
>;

/** Create inside stallCheck. No write, approval or merge capabilities here.
 * Nested reads by GhCli.pr use the same readers as the required-context check. */
export function observationReads(gh: ObservationApi): ObservationApi {
  const checks = {
    prChecks: gh.prChecks && readOnce(gh.prChecks.bind(gh)),
    commitStatuses: gh.commitStatuses && readOnce(gh.commitStatuses.bind(gh)),
  };
  return {
    ...checks,
    protection: gh.protection && readOnce(gh.protection.bind(gh)),
    pr: readOnce((repo: string, n: number) => gh.pr(repo, n, checks)),
    issue: readOnce((repo: string, n: number) => gh.issue(repo, n)),
    latestRun: readOnce((repo: string, ref: string, workflow: string) => gh.latestRun(repo, ref, workflow)),
    releasePublished: (repo, tag) => gh.releasePublished(repo, tag),
    tagAt: gh.tagAt?.bind(gh),
    tagCommit: gh.tagCommit?.bind(gh),
    tagExists: (repo, tag) => gh.tagExists(repo, tag),
  };
}

/** Share evidence across rules for one review_carry invocation only. */
export function carryReads(gh: CarryGh): CarryGh {
  return {
    compare: gh.compare && readOnce(gh.compare.bind(gh)),
    commitParents: gh.commitParents && readOnce(gh.commitParents.bind(gh)),
  };
}
