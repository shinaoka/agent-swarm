import { sameHead, verdictAtHead, verdictHead, verdictKind, verdictProvisional, VERDICT_CHECK } from "./verdicts.js";

/**
 * #223: an APPROVE verdict comment is not, by itself, the branch policy's gate: the repository's `verdict at head` status
 * is. On 2026-12-21 tenferro-rs#3305 got an APPROVE comment at its head while the xreview-labels run that publishes the
 * status failed (a GitHub 503); the lead and the superagent treated the verdict as done and reported "waiting for
 * auto-merge only". The program now compares the two: when a verdict at the head is APPROVE and the status is not
 * success, it refreshes the status once (a `/xreview-refresh` comment, which the workflow listens to) and reports only if
 * it still fails. The owner's stall-scan reports the same discrepancy as VERDICT-STATUS-MISMATCH.
 */
export type VerdictStatusState = "success" | "failure" | "pending" | "missing";

export interface StatusLike { name?: string; context?: string; state?: string; bucket?: string }
export interface VerdictCommentLike { author: string; body: string; at?: string }
export interface VerdictReviewLike { author: string; state?: string; commit?: string; at?: string; body?: string }
export interface VerdictRecordedLike { head: string; by: string; verdict: string }
export interface VerdictStatusMismatch {
  state: VerdictStatusState;
  by: string;
  source: string;
  kind: string;
  /** When the verdict was written (ISO), for the one-refresh dedupe. */
  at?: string;
}

/** The `verdict at head` status (a commit status, or a check run of the same name) at the head. */
export function verdictStatusState(statuses: StatusLike[] | undefined): VerdictStatusState {
  const s = (statuses ?? []).find((x) => VERDICT_CHECK.test(String(x.name ?? x.context ?? "")));
  if (!s) return "missing";
  const st = String(s.state ?? "").toUpperCase();
  if (st === "SUCCESS" || s.bucket === "pass") return "success";
  if (st === "FAILURE" || st === "ERROR" || s.bucket === "fail") return "failure";
  return "pending";
}

/** An APPROVE verdict at `head` whose `verdict at head` status is not success: undefined when they agree. */
export function verdictStatusMismatch(o: {
  head: string;
  comments?: VerdictCommentLike[];
  reviews?: VerdictReviewLike[];
  recorded?: VerdictRecordedLike[];
  statuses?: StatusLike[];
  trusted?: string[];
}): VerdictStatusMismatch | undefined {
  const at = verdictAtHead(o.head, { comments: (o.comments ?? []) as any, reviews: (o.reviews ?? []) as any, recorded: (o.recorded ?? []) as any, trusted: o.trusted });
  if (!at || at.kind !== "approve") return undefined;
  const state = verdictStatusState(o.statuses);
  if (state === "success") return undefined;
  let when: string | undefined;
  if (at.source === "comment") {
    when = (o.comments ?? []).find((c) => c.author === at.by && verdictKind(c.body) === "approve" && sameHead(verdictHead(c.body) ?? "", o.head) && !verdictProvisional(c.body))?.at;
  } else if (at.source === "review") {
    when = (o.reviews ?? []).find((r) => r.author === at.by && sameHead(String(r.commit ?? ""), o.head))?.at;
  }
  return { state, by: at.by, source: at.source, kind: at.kind, ...(when ? { at: when } : {}) };
}

/** The comment the xreview-labels workflow listens for to recompute the status. */
export const VERDICT_REFRESH = "/xreview-refresh";
export const isVerdictRefresh = (body: string): boolean => /(^|\s)\/xreview-refresh\b/.test(String(body ?? ""));

/** A refresh comment was already posted after the verdict: the one retry has been spent. */
export function refreshAlreadySent(comments: VerdictCommentLike[] | undefined, after?: string): boolean {
  return (comments ?? []).some((c) => isVerdictRefresh(c.body) && (!after || !c.at || Date.parse(c.at) > Date.parse(after)));
}

/**
 * #247: does this repository produce the `verdict at head` status at all? A repository without the shared
 * `xreview-labels.yml` has no such context: warning about it, refreshing it and queueing auto-merge "until it turns green"
 * sends the lead after a requirement it can never meet (koushi-matrix#2669).
 */
export async function verdictStatusProduced(o: { gh: VerdictStatusGh & { repoFile?: (repo: string, path: string, ref: string) => Promise<string> }; repo: string; head: string }): Promise<boolean> {
  // A status or check of that name at the head proves a producer exists.
  const [statuses, runs] = await Promise.all([
    o.gh.commitStatuses ? o.gh.commitStatuses(o.repo, o.head).catch(() => []) : Promise.resolve([]),
    (o.gh as any).prChecks ? (o.gh as any).prChecks(o.repo, o.head).catch(() => []) : Promise.resolve([]),
  ]);
  if ([...(statuses ?? []), ...(runs ?? [])].some((x: any) => VERDICT_CHECK.test(String(x.name ?? x.context ?? "")))) return true;
  // Else: the workflow file is the producer's source.
  if (!o.gh.repoFile) return false;
  for (const ref of [o.head, "main", "master"]) {
    const t = await o.gh.repoFile(o.repo, ".github/workflows/xreview-labels.yml", ref).catch(() => undefined);
    if (typeof t === "string" && t.length > 0) return true;
  }
  return false;
}

export interface VerdictStatusGh {
  issueComments?(repo: string, n: number): Promise<Array<{ author: string; at: string; body: string }>>;
  commitStatuses?(repo: string, ref: string): Promise<Array<{ name: string; state: string; bucket: string }>>;
  pr?(repo: string, n: number): Promise<{ reviews?: Array<{ author: string; state?: string; commit?: string; at?: string; body?: string }> }>;
  comment?(repo: string, n: number, body: string): Promise<void>;
}

/**
 * The one check after a verdict is posted (or after a merge was queued for auto-merge): read the verdict at the head and
 * the `verdict at head` status; if they disagree, post `/xreview-refresh` once, wait for the status to turn green, and
 * return whether it is still failing. `still` is what the caller reports.
 */
export async function ensureVerdictStatus(o: {
  gh: VerdictStatusGh;
  repo: string;
  pr: number;
  head: string;
  trusted?: string[];
  pollMs?: number;
  graceAttempts?: number;
  attempts?: number;
  wait?: (ms: number) => Promise<void>;
}): Promise<{ state: VerdictStatusState; mismatch?: VerdictStatusMismatch; refreshed: boolean; still: boolean }> {
  if (!o.gh.commitStatuses || !o.gh.issueComments) return { state: "missing", refreshed: false, still: false };
  const wait = o.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const pollMs = o.pollMs ?? 3000;
  const read = async () => {
    const [comments, statuses, pr] = await Promise.all([
      o.gh.issueComments!(o.repo, o.pr).catch(() => []),
      o.gh.commitStatuses!(o.repo, o.head).catch(() => []),
      o.gh.pr ? o.gh.pr(o.repo, o.pr).catch(() => undefined) : Promise.resolve(undefined),
    ]);
    return { comments, statuses, reviews: pr?.reviews ?? [] };
  };
  const check = (d: Awaited<ReturnType<typeof read>>) => verdictStatusMismatch({ head: o.head, comments: d.comments, reviews: d.reviews as any, statuses: d.statuses, trusted: o.trusted });
  let d = await read();
  let m = check(d);
  if (!m) return { state: verdictStatusState(d.statuses), refreshed: false, still: false };
  const poll = async (n: number) => {
    for (let i = 0; i < n; i++) {
      await wait(pollMs);
      d = await read();
      m = check(d);
      if (!m) return true;
    }
    return false;
  };
  // A verdict just posted leaves the previous state until its xreview-labels run finishes: give a pending/missing status
  // a moment before deciding the run did not happen. A failure also gets the same grace (the old head's failure can
  // still be the status while the new run is queued).
  if (await poll(o.graceAttempts ?? 2)) return { state: "success", refreshed: false, still: false };
  let refreshed = false;
  // Failure or missing: the one retry. A status still pending is left to the run (and to the patrol).
  if (m && m.state !== "pending" && !refreshAlreadySent(d.comments, m.at) && o.gh.comment) {
    try { await o.gh.comment(o.repo, o.pr, VERDICT_REFRESH); refreshed = true; } catch { /* the caller reports the state */ }
  }
  if (refreshed && (await poll(o.attempts ?? 5))) return { state: "success", refreshed, still: false };
  d = await read();
  m = check(d);
  return { state: verdictStatusState(d.statuses), ...(m ? { mismatch: m } : {}), refreshed, still: !!m };
}
