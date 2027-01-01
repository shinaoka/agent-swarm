import { execFile } from "node:child_process";
import { appendFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { promisify } from "node:util";

const run = promisify(execFile);

export interface PrMeta {
  repo: string; number: number; title: string; url: string;
  state: "open" | "closed" | "merged";
  draft: boolean; headSha: string; mergeCommit?: string;
  author: string; labels: string[];
  reviewDecision: string; // APPROVED | CHANGES_REQUESTED | REVIEW_REQUIRED | ""
  checks: "success" | "failure" | "pending" | "none";
  comments: number; updatedAt: string;
  /** The login that merged the PR (empty when not merged or unknown). */
  mergedBy?: string; mergedAt?: string;
  /** The head each review was written against (`commit.oid`): a review at an older head does not cover this one. */
  reviewHeads?: string[];
  /** Each review with its author, verdict and the head it was written against: a label can lie, a review carries who. */
  reviews?: Array<{ author: string; state: string; commit: string; at: string; body?: string }>;
  /** The PR's own text: the line an override leaves there survives the squash (#73). */
  body?: string;
  /** Issues GitHub will close when the PR merges, as `owner/name#n`. Absent when the source does not say. */
  closes?: string[];
  /** The base branch the PR targets: "base is #2329" was a wrong claim about a PR based on main (#89). */
  base?: string;
  /** The head branch: a worker told to continue a step's PR is told which branch (#222). */
  headRef?: string;
  /** GitHub's mergeability: MERGEABLE | CONFLICTING | UNKNOWN (a conflicting PR cannot be merged, #159). */
  mergeable?: string;
}
export interface IssueMeta {
  repo: string; number: number; title: string; url: string;
  state: "open" | "closed"; completed: boolean;
  author: string; labels: string[]; comments: number; updatedAt: string;
  /** #332: when the issue was closed (a wait over it compares this with when the wait began). */
  closedAt?: string;
  /** Who is working on it: an issue assigned to someone else is not ours to implement (2026-12-05). */
  assignees?: string[];
  /** GitHub's closing links, requested only by the agents' issue views. An unreadable connection is not an empty one. */
  linkedPrs?: Array<{ ref: string; state: PrMeta["state"]; draft: boolean; author: string }> | "unknown";
  moreLinkedPrs?: boolean;
  /** The issue's text (data, not instructions). */
  body?: string;
  /** True when the number is a pull request (the issues API answers for both): a step that names the wrong kind is
   * refused at plan time, not settled by the wrong artifact (issue #78). */
  isPullRequest?: boolean;
}
export interface RunMeta { conclusion: string; updatedAt: string; url: string }
/** One file of `GET /compare/{base}...{head}` (#172). */
export interface CompareFile { filename: string; status: string; additions: number; deletions: number; changes: number; sha?: string; previousFilename?: string }
/** Two refs compared (`GET /compare/{base}...{head}`): the status, the merge base and the files (#172). */
export interface CompareResult { status: string; mergeBase?: string; files: CompareFile[] }

/** What the superagent may see of GitHub: metadata, never diffs or file contents. */
export interface GithubApi {
  pr(repo: string, n: number, reads?: Pick<GithubApi, "prChecks" | "commitStatuses">): Promise<PrMeta>;
  issue(repo: string, n: number, options?: { withLinkedPrs: boolean }): Promise<IssueMeta>;
  listOpen(repo: string): Promise<{ prs: PrMeta[]; issues: IssueMeta[] }>;
  tagExists(repo: string, tag: string): Promise<boolean>;
  /**
   * A PR's timeline events (label applied or removed, commits pushed), with who did it: whether an `xreview:done` label
   * is an independent reviewer's verdict or the author's own, and whether it is older than the head.
   */
  prEvents?(repo: string, n: number): Promise<Array<{ event: string; actor: string; at: string; label?: string }>>;
  /**
   * A ref's check runs (`GET /commits/{ref}/check-runs`): each name, its state, its bucket and its link. Metadata only, the
   * same class as a PR view — no logs. Empty when the API cannot be read, so the caller keeps its `checks` word.
   */
  prChecks?(repo: string, ref: string): Promise<Array<{ name: string; state: string; bucket: string; link: string }>>;
  /** When the commit was written: what an `xreview:done` label must be newer than to describe the current head. */
  commitDate?(repo: string, sha: string): Promise<string>;
  /** Two refs compared: what a carried verdict is verified against (#172). */
  compare?(repo: string, base: string, head: string): Promise<CompareResult>;
  /** #325: the repository's default branch (`main`). */
  defaultBranch?(repo: string): Promise<string>;
  /** A commit's full sha and parents (#172): whether a new head is a merge whose first parent is the reviewed head. */
  commitParents?(repo: string, ref: string): Promise<{ sha: string; parents: string[] }>;
  /**
   * True when `login` has never contributed to the repository's organisation: not a member, and no merged PR in any of
   * its repositories before. An outside contributor's PR is the owner's to merge; someone who has contributed before
   * (a student, a colleague) is an insider and a lead may merge after the review.
   */
  isOutsideContributor?(repo: string, login: string): Promise<boolean>;
  /** Whether a number is an issue or a pull request (see `GhCli.issueKind`). */
  issueKind?(repo: string, n: number): Promise<"issue" | "pr" | undefined>;
  /** The commit statuses on a head: a required context may be one of those, not a check run (#111). */
  commitStatuses?(repo: string, ref: string): Promise<Array<{ name: string; state: string; bucket: string; link: string }>>;
  /** Whether a tag points at this commit (see `GhCli.tagAt`). */
  tagAt?(repo: string, sha: string): Promise<{ tag: string } | undefined>;
  /** The commit a tag points at (annotated tags resolved), when the tag exists (#162). */
  tagCommit?(repo: string, tag: string): Promise<string | undefined>;
  /** The same judgement, with its evidence (see `GhCli.contributorClass`). */
  contributorClass?(repo: string, login: string, extraMembers?: string[]): Promise<ContributorClass>;
  /** Approve a workflow run a fork's first-time contributor started (`POST /actions/runs/{id}/approve`). */
  approveRun?(repo: string, runId: string): Promise<void>;
  /**
   * The comments of an issue or a PR (`GET /issues/{n}/comments`), oldest first, with their author and time: the text of
   * a discussion, which `gh issue view` gives only as a count. Metadata of the conversation, no diffs.
   */
  issueComments?(repo: string, n: number, limit?: number): Promise<Array<{ author: string; at: string; body: string }>>;
  /** Mark a draft PR ready (see `GhCli.markReady`). */
  markReady?(repo: string, n: number): Promise<void>;
  /** Branch protection and the effective rules of a branch, read-only (see `GhCli.protection`). */
  protection?(repo: string): Promise<{ branch: string; /** Absent when the protection could not be read: unknown, not "unprotected" (#226). */ protected?: boolean; requiredChecks: string[]; requiredApprovals: number; conversationResolution: boolean; enforceAdmins: boolean; linearHistory: boolean; rules: Array<{ type: string; source: string; required?: string[] }>; /** Set when the protection or rules read failed (#212: a 403 is not "no requirements"). */ error?: string }>;
  /** #226: the repository's rulesets with their rules (what the branch policy actually requires). */
  rulesets?(repo: string): Promise<{ repo: string; error?: string; rulesets: Array<{ id: number; name: string; target: string; enforcement: string; branches?: string[]; rules: Array<{ type: string; required?: string[]; approvals?: number }> }> }>;
  /** Re-run the failed checks of a PR's head (see `GhCli.rerunFailed`). */
  rerunFailed?(repo: string, n: number): Promise<{ head: string; failed: string[]; rerun: string[] }>;
  /** A release as it stands, read-only (see `GhCli.releaseGet`). */
  releaseGet?(repo: string, tag: string): Promise<{ tag: string; name: string; draft: boolean; prerelease: boolean; created: string; published: string; bodyCharacters: number; assets: Array<{ name: string; size: number }>; url: string } | undefined>;
  /** A repository's releases, newest first. */
  releasesList?(repo: string, limit?: number): Promise<Array<{ tag: string; draft: boolean; prerelease: boolean; published: string; assets: number }>>;
  /** `gh api <path>`: any REST path, for the gates that read branch protection or rulesets. Absent: no gh CLI. */
  apiJson?(path: string): Promise<unknown>;
  releasePublished(repo: string, tag: string): Promise<boolean>;
  latestRun(repo: string, ref: string, workflow: string): Promise<RunMeta | undefined>;
  /** Workflows whose latest run on the default branch failed (one entry per workflow). Empty when green or unknown. */
  redDefaultBranch(repo: string): Promise<Array<{ workflow: string; url: string }>>;
  comment(repo: string, n: number, body: string): Promise<void>;
  addLabel(repo: string, n: number, label: string): Promise<void>;
  /** Assign an issue to a login (a claim, before the work starts). Absent: the caller may not assign. */
  assign?(repo: string, n: number, login: string): Promise<void>;
  /** Login of the repository's owner (a user or an organisation). */
  repoOwner(repo: string): Promise<string>;
}

/** What a subagent may read in addition. Still read-only, plus one review. */
export interface GithubReader {
  prDiff(repo: string, n: number): Promise<string>;
  /** Reviews, comments and inline review threads of a PR, as text. */
  prDiscussion(repo: string, n: number): Promise<string>;
  ciLogs(repo: string, n: number): Promise<string>;
  repoFile(repo: string, path: string, ref: string): Promise<string>;
  postReview(repo: string, n: number, body: string, event: "approve" | "request_changes" | "comment"): Promise<void>;
  /** A comment, for the verdict that GitHub refuses as a review on the PR's own author (#47). */
  comment?(repo: string, n: number, body: string): Promise<void>;
}

/**
 * What a lead may write on its own repositories, beyond comments and labels: issues and PRs (create, edit, close),
 * tags and releases. No merge (that is `pr_merge`; GitHub's rules decide), no review (that is a verdict), no delete.
 */
/** `pr_merge` needs only this: the repository's own merge method, and the merge. Nothing about checks or reviews. */
export interface GithubMerger {
  /** The repository's default merge method, as GitHub reports it for the caller. */
  defaultMergeMethod(repo: string): Promise<MergeMethod>;
  /** `gh pr merge` with `method`. GitHub's refusal is thrown with its own text (it names the missing check or review). */
  mergePr(repo: string, n: number, method: MergeMethod, o?: MergeOptions): Promise<{ queued: boolean; why?: string; method?: MergeMethod } | void>;
  /** #293: whether auto-merge is armed on this PR, and the way to disarm it (GraphQL; a REST merge has no such switch). */
  autoMerge?(repo: string, n: number): Promise<{ armed: boolean; head?: string; method?: string }>;
  disableAutoMerge?(repo: string, n: number): Promise<boolean>;
}
export type MergeMethod = "merge" | "squash" | "rebase";

export interface MergeOptions {
  /** The head that was checked: GitHub refuses the merge when the PR has another one. */
  head?: string;
  /** Whether auto-merge may be armed when a branch policy says "not yet" (#293). */
  auto?: boolean;
  /** #325: the caller chose the method: do not fall back to another one when GitHub refuses it. */
  noFallback?: boolean;
}

/** Where a login stands relative to a repository; `outside` is the only class that asks the owner (issue #64). */
export interface ContributorClass {
  /**
   * `unreadable`: the membership could not be read (a 403, a rate limit, a network failure) and no merged PR turned up. It is
   * **not** `outside` — saying that turns a member into an outsider and lets `pr_merge` merge on the wrong ground (#138).
   */
  class: "owner" | "member" | "prior-contributor" | "outside" | "unreadable";
  login: string;
  repo: string;
  /** What decided it: the API that answered, in words the agent can repeat. */
  evidence: string;
}

export interface GithubWriter {
  createIssue(repo: string, a: { title: string; body: string; labels?: string[] }): Promise<string>;
  /** A PR from a branch that already exists: a lead has no shell to push one. */
  createPr(repo: string, a: { title: string; body: string; head: string; base: string; draft?: boolean }): Promise<string>;
  edit(repo: string, kind: "issue" | "pr", n: number, a: { title?: string; body?: string }): Promise<void>;
  close(repo: string, kind: "issue" | "pr", n: number, a: { reason?: string; comment?: string }): Promise<void>;
  /** Reopen a PR: the undo of the lead's own close, and nothing else (issue #82). */
  reopen(repo: string, kind: "issue" | "pr", n: number): Promise<void>;
  removeLabel(repo: string, n: number, label: string): Promise<void>;
  /** A lightweight tag at a commit. */
  createTag(repo: string, tag: string, sha: string): Promise<void>;
  /** Mark a draft PR ready for review: the last step before the merge gate, and a write. */
  markReady(repo: string, n: number): Promise<void>;
  createRelease(repo: string, tag: string, a: { title?: string; notes: string; draft?: boolean; prerelease?: boolean }): Promise<string>;
}

export interface PackageRegistry {
  published(registry: string, name: string, version: string): Promise<boolean>;
  /** Every published version with its publish time and the registry's latest (#195): what an agent reads instead of guessing. */
  versions?(registry: string, name: string): Promise<{ maxVersion?: string; versions: Array<{ version: string; publishedAt?: string; yanked?: boolean }> }>;
  /**
   * The commit the published artifact was built from: `.cargo_vcs_info.json` → `git.sha1` inside the `.crate` (a crate is
   * built from a tag, and the tag has to point at that commit — issue #76). Undefined when the registry or the artifact
   * does not say.
   */
  vcsCommit?(registry: string, name: string, version: string): Promise<string | undefined>;
}

// A name may start with a dot (`tensor4all/.github` is a real repository), but a name of only dots is not a name: it is a
// path traversal (`..`), and that is what the two lookaheads refuse (#105).
const REPO_RE = /^(?!\.+\/)[\w.-]+\/(?!\.+$)(?!^\.$)[\w.-]+$/;
export function checkRepo(repo: string): string {
  if (!REPO_RE.test(repo)) throw new Error(`not a repository name: ${repo}`);
  return repo;
}

/** Run `gh`; killed after `timeoutMs`, so a hung call fails instead of holding a thread's lane. */
export type GhRunner = (args: string[], timeoutMs: number, env?: NodeJS.ProcessEnv) => Promise<string>;
export const ghRun: GhRunner = async (args, timeoutMs, env) => {
  try {
    const { stdout } = await run("gh", args, { maxBuffer: 32 * 1024 * 1024, timeout: timeoutMs, killSignal: "SIGKILL", env: env ?? process.env });
    return stdout;
  } catch (e: any) {
    if (e.killed) throw new Error(`gh ${args.slice(0, 2).join(" ")} timed out after ${Math.round(timeoutMs / 1000)}s`);
    throw e;
  }
};

/** Installation tokens minted for an App, by owner (see `src/gh-app.ts`): read synchronously per call, by the owner. */
const appTokens = new Map<string, string>();
export const setOwnerToken = (owner: string, token: string): void => { appTokens.set(owner.toLowerCase(), token); };
/** Whether this process has the App's installation token for `owner` (#189): the identity its comments/reviews are posted as. */
export const hasOwnerToken = (owner: string): boolean => appTokens.has(owner.toLowerCase());
/** Test hook: forget the primed installation tokens (#189). */
export const clearOwnerTokens = (): void => { appTokens.clear(); };

/** A tag or ref name that cannot be read as an option and carries no whitespace. */
const TAG_RE = /^(?!-)[\w.\-/]+$/;
export function checkTag(tag: string): string {
  if (!TAG_RE.test(tag)) throw new Error(`not a tag name: ${tag}`);
  return tag;
}

function rollup(items: any[] | undefined): PrMeta["checks"] {
  if (!items?.length) return "none";
  const bad = items.some((c) => ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "STARTUP_FAILURE"].includes(c.conclusion ?? c.state));
  if (bad) return "failure";
  const pending = items.some((c) => (c.status && c.status !== "COMPLETED") || c.state === "PENDING");
  return pending ? "pending" : "success";
}

const PR_FIELDS = "number,title,url,state,isDraft,headRefOid,headRefName,mergeCommit,author,labels,reviewDecision,statusCheckRollup,comments,updatedAt,closingIssuesReferences,mergedBy,mergedAt,reviews,body,baseRefName,mergeable";
/** Stable across patrols even if GitHub returns the same links in a different order. */
export const formatCloses = (p: Pick<PrMeta, "closes">) => p.closes?.length ? ` closes=${[...p.closes].sort().join(",")}` : "";

/** Reverse the links already in an open list. Absence from this bounded list cannot rule out a linked PR. */
export function openPrLinks(prs: PrMeta[]) {
  const linked = new Map<string, Set<string>>();
  for (const p of prs) {
    if (p.state !== "open") continue;
    for (const ref of p.closes ?? []) {
      const key = ref.toLowerCase();
      if (!linked.has(key)) linked.set(key, new Set());
      linked.get(key)!.add(`${p.repo}#${p.number}`);
    }
  }
  return (issue: string) => {
    const refs = linked.get(issue.toLowerCase());
    return refs ? ` linked_prs=${[...refs].sort().join(",")}` : "";
  };
}

export const toPr = (repo: string, j: any): PrMeta => ({
  repo, number: j.number, title: j.title, url: j.url,
  state: j.state === "MERGED" ? "merged" : j.state === "CLOSED" ? "closed" : "open",
  draft: !!j.isDraft, headSha: j.headRefOid ?? "", mergeCommit: j.mergeCommit?.oid,
  author: j.author?.login ?? "", labels: (j.labels ?? []).map((l: any) => l.name).sort(),
  reviewDecision: j.reviewDecision ?? "", checks: rollup(j.statusCheckRollup),
  comments: j.comments?.length ?? j.comments ?? 0, updatedAt: j.updatedAt,
  ...(j.mergedBy?.login ? { mergedBy: j.mergedBy.login } : {}), ...(j.mergedAt ? { mergedAt: j.mergedAt } : {}),
  ...(Array.isArray(j.reviews) && j.reviews.length ? { reviewHeads: j.reviews.map((r: any) => r?.commit?.oid).filter((x: unknown): x is string => typeof x === "string") } : {}),
  // The body is kept: a project that posts its verdict as a review (`VERDICT: APPROVE`) must not be asked for a second copy
  // as a comment (#44).
  ...(typeof j.body === "string" ? { body: j.body } : {}),
  ...(typeof j.baseRefName === "string" ? { base: j.baseRefName } : {}),
  ...(typeof j.headRefName === "string" ? { headRef: j.headRefName } : {}),
  ...(typeof j.mergeable === "string" ? { mergeable: j.mergeable } : {}),
  ...(Array.isArray(j.reviews) && j.reviews.length ? { reviews: j.reviews.map((r: any) => ({ author: r?.author?.login ?? "", state: String(r?.state ?? ""), commit: r?.commit?.oid ?? "", at: String(r?.submittedAt ?? ""), body: String(r?.body ?? "") })) } : {}),
  closes: Array.isArray(j.closingIssuesReferences) ? j.closingIssuesReferences.map((c: any) => {
    // gh pr list can return separate owner and name fields instead of nameWithOwner.
    const r = c.repository;
    return `${r?.nameWithOwner ?? (r?.owner?.login && r.name ? `${r.owner.login}/${r.name}` : repo)}#${c.number}`;
  }) : undefined,
});
/** A pull request from the REST pull, its reviews, the head's checks and the closing references (#166). */
const toPrRest = (repo: string, p: any, reviews: unknown, runs: Array<{ bucket: string }>, statuses: Array<{ bucket: string }>, closes: string[] | undefined): PrMeta => {
  const rv = (Array.isArray(reviews) ? reviews : []).map((x: any) => ({ author: String(x?.user?.login ?? ""), state: String(x?.state ?? ""), commit: String(x?.commit_id ?? ""), at: String(x?.submitted_at ?? ""), body: String(x?.body ?? "") }));
  const latest = new Map<string, string>();
  for (const x of Array.isArray(reviews) ? reviews : []) {
    const who = (x as any)?.user?.login; const st = String((x as any)?.state ?? "");
    if (!who || st === "PENDING" || st === "COMMENTED") continue;
    if (st === "DISMISSED") latest.delete(who); else latest.set(who, st);
  }
  const states = [...latest.values()];
  const reviewDecision = states.includes("CHANGES_REQUESTED") ? "CHANGES_REQUESTED" : states.includes("APPROVED") ? "APPROVED" : "";
  const buckets = [...runs.map((x) => x.bucket), ...statuses.map((x) => x.bucket)];
  const checks: PrMeta["checks"] = buckets.includes("fail") ? "failure" : buckets.includes("pending") ? "pending" : buckets.length ? "success" : "none";
  const merged = !!(p?.merged || p?.merged_at);
  const mergeable = p?.mergeable_state === "dirty" || p?.mergeable === false ? "CONFLICTING" : p?.mergeable === true ? "MERGEABLE" : "UNKNOWN";
  return {
    repo, number: p?.number, title: String(p?.title ?? ""), url: String(p?.html_url ?? ""),
    // #288: REST says "closed" for a merged PR too. `merged`/`merged_at` is the only evidence that the change is on the
    // target branch, so a closed PR without them is `closed`, never `merged`.
    state: (p?.merged === true || p?.merged_at || merged) ? "merged" : String(p?.state ?? "").toLowerCase() === "closed" ? "closed" : "open",
    draft: !!p?.draft, headSha: String(p?.head?.sha ?? ""),
    ...(p?.merge_commit_sha ? { mergeCommit: String(p.merge_commit_sha) } : {}),
    author: String(p?.user?.login ?? ""), labels: (Array.isArray(p?.labels) ? p.labels : []).map((l: any) => l?.name).filter(Boolean).sort(),
    reviewDecision, checks, comments: typeof p?.comments === "number" ? p.comments : 0, updatedAt: String(p?.updated_at ?? ""),
    ...(p?.merged_by?.login ? { mergedBy: String(p.merged_by.login) } : {}), ...(p?.merged_at ? { mergedAt: String(p.merged_at) } : {}),
    ...(rv.length ? { reviewHeads: rv.map((x) => x.commit).filter(Boolean) } : {}),
    ...(typeof p?.body === "string" ? { body: p.body } : {}),
    ...(p?.base?.ref ? { base: String(p.base.ref) } : {}),
    mergeable,
    ...(rv.length ? { reviews: rv } : {}),
    ...(closes ? { closes } : {}),
  };
};
const toIssue = (repo: string, j: any): IssueMeta => ({
  repo, number: j.number, title: j.title, url: j.url ?? j.html_url,
  // GraphQL: state "CLOSED", stateReason "COMPLETED", author {login}; REST: "closed", state_reason, user {login}, labels are
  // objects. Both map to the same IssueMeta (#166: the issue read moved to REST).
  state: String(j.state ?? "").toUpperCase() === "CLOSED" ? "closed" : "open",
  completed: String(j.stateReason ?? j.state_reason ?? "").toUpperCase() === "COMPLETED",
  author: (j.author ?? j.user)?.login ?? "", labels: (j.labels ?? []).map((l: any) => (typeof l === "string" ? l : l?.name)).filter(Boolean).sort(),
  comments: Array.isArray(j.comments) ? j.comments.length : (j.comments ?? 0), updatedAt: j.updatedAt ?? j.updated_at,
  ...((j.closedAt ?? j.closed_at) ? { closedAt: String(j.closedAt ?? j.closed_at) } : {}),
  assignees: (j.assignees ?? []).map((a: any) => a.login ?? a).filter(Boolean).sort(),
  ...(j.pull_request ? { isPullRequest: true } : {}),
  ...(typeof j.body === "string" && j.body.trim() ? { body: j.body } : {}),
});

/** The `gh` command-line client. Only fixed argument templates; no free-form `gh api`. */
export class GhCli implements GithubApi, GithubReader, GithubWriter, GithubMerger {
  /**
   * `runner` is injected by tests; it replaces the real `gh`. `logPath` + `agent` turn on the call log of #130: the owner's
   * GraphQL limit (5000 points an hour) was exhausted with no way to tell which part of the framework spent it, because
   * only the agents' tool calls were visible and the ledger checks, the gates and the re-reads were not.
   */
  constructor(private timeoutMs = 60_000, private runner: GhRunner = ghRun, private o: { logPath?: string; agent?: string; now?: () => Date; /** [github] of the project: members, owner and the deployment's App login (#171). */ github?: { members?: string[]; owner?: string; bot?: string } } = {}) {}
  /**
   * Some organisations refuse the account's classic token (`AtelierArith` does, since 2026-12-07: a 403 that says "forbids
   * access via a personal access token (classic)"). A fine-grained token for that organisation, in `secrets.env` as
   * `GH_TOKEN_<OWNER>` (upper case, punctuation to `_`), is used for its repositories and for nothing else.
   */
  private tokenEnv(args: string[], repo?: string): NodeJS.ProcessEnv | undefined {
    const text = args.join(" ");
    const m = /(?:-R[ =]|repos\/|orgs\/)([A-Za-z0-9_.-]+)\//.exec(text) ?? /(?:-R[ =]|repos\/)([A-Za-z0-9_.-]+)$/.exec(text);
    // A GraphQL query has no REST path or -R argument from which to infer the repository's credential.
    const owner = repo?.split("/")[0] ?? m?.[1];
    if (!owner) return undefined;
    const key = `GH_TOKEN_${owner.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
    // A fixed token from the environment, or the App's installation token that the program primed at startup (an
    // organisation that allows no personal token at all needs the second: issue #76 note, 2026-12-08).
    const token = process.env[key] ?? appTokens.get(owner.toLowerCase());
    return token ? { ...process.env, GH_TOKEN: token, GITHUB_TOKEN: token } : undefined;
  }
  private gh = async (args: string[], repo?: string) => {
    const started = Date.now();
    try {
      const out = await this.runner(args, this.timeoutMs, this.tokenEnv(args, repo));
      this.record(args, "ok", Date.now() - started);
      return out;
    } catch (e) {
      const msg = (e as Error).message ?? "";
      this.record(args, `fail ${msg.slice(0, 120).replace(/\s+/g, " ")}`, Date.now() - started);
      // #166: a rate-limit failure says when the quota resets, so the agent does not retry into the wall. `/rate_limit` is
      // free (it does not count against the limit), and the answer is cached for a minute: a burst of failures asks once.
      if (/rate limit|api rate|secondary rate|abuse detection/i.test(msg)) {
        const info = await this.rateLimit().catch(() => undefined);
        const note = info
          ? ` GitHub rate limit: graphql remaining ${info.graphql.remaining} (resets ${info.graphql.resetAt}), core remaining ${info.core.remaining} (resets ${info.core.resetAt}); do not retry this call before the reset — do non-GitHub work until then.`
          : " GitHub rate limit: do not retry this call before the reset (check gh api rate_limit).";
        throw new Error(`${msg.trim()}${note}`);
      }
      throw e;
    }
  };

  private rlCache?: { at: number; value: { graphql: { used: number; remaining: number; resetAt: string }; core: { used: number; remaining: number; resetAt: string } } };
  /** The current rate-limit budget, from the free REST endpoint, cached for a minute (#166). */
  async rateLimit() {
    const now = Date.now();
    if (this.rlCache && now - this.rlCache.at < 60_000) return this.rlCache.value;
    const out = await this.runner(["api", "rate_limit"], this.timeoutMs, undefined);
    const rl = parseFirstJson(out, "gh api rate_limit") as any;
    const one = (x: any) => ({ used: Number(x?.used ?? 0), remaining: Number(x?.remaining ?? 0), resetAt: new Date(Number(x?.reset ?? 0) * 1000).toISOString() });
    const value = { graphql: one(rl?.resources?.graphql), core: one(rl?.resources?.core) };
    this.rlCache = { at: now, value };
    return value;
  }

  /**
   * One line per call: when, which agent, which program path (the first frame outside this file, e.g. `ledger/checks`), the
   * command's first words, how long it took and whether it failed. The rate-limit numbers are written by `probeQuota()`,
   * which runs at most once a minute: a probe is itself a call, and the GraphQL figure is the one the issue says to trust.
   */
  private record(args: string[], status: string, ms: number): void {
    if (!this.o.logPath) return;
    const now = (this.o.now?.() ?? new Date()).toISOString();
    const site = callerSite();
    const shape = args.slice(0, 4).map((a) => (a.length > 60 ? `${a.slice(0, 60)}…` : a)).join(" ");
    try { appendFileSync(this.o.logPath, JSON.stringify({ at: now, agent: this.o.agent, site, cmd: shape, status, ms }) + "\n"); } catch { /* a log that cannot be written must not fail the call */ }
    void this.probeQuota(now);
  }

  /** The GraphQL budget, at most once a minute, and only when a call log is on. It costs one point, so it is rare. */
  private lastProbe = 0;
  private probeQuota(at: string): void {
    const t = Date.parse(at);
    if (!this.o.logPath || t - this.lastProbe < 60_000) return;
    this.lastProbe = t;
    // GraphQL's own `rateLimit` (what the issue says to record) and the REST view, side by side: they disagreed on 2026-12-13.
    this.runner(["api", "graphql", "-f", "query={rateLimit{used remaining resetAt}}"], this.timeoutMs, undefined)
      .then((out) => {
        const rl = (parseFirstJson(out, "gh api graphql rateLimit") as any)?.data?.rateLimit;
        if (!rl) return;
        appendFileSync(this.o.logPath!, JSON.stringify({ at, agent: this.o.agent, site: "quota", cmd: "graphql rateLimit", status: `graphql used ${rl.used} remaining ${rl.remaining} reset ${rl.resetAt}`, ms: 0 }) + "\n");
      })
      .catch(() => { /* a probe that fails is not a call that failed */ });
  }
  /**
   * `gh`'s JSON, tolerantly: some builds and wrappers print a second line after the document (a notice, a second record),
   * and a strict `JSON.parse` then fails on a perfectly good answer (issues #41/#42). The first complete value is parsed;
   * the rest is kept for the error, so a failure says what the output was.
   */
  private ghJson = async (args: string[]) => parseFirstJson(await this.gh(args), `gh ${args.slice(0, 2).join(" ")}`);
  /** A number below 1 cannot name a PR or an issue: the call would fail, and a check makes it every tick (#130). */
  private static num(n: number, what: string) {
    if (!Number.isInteger(n) || n < 1) throw new Error(`${what} number must be a positive integer, not ${JSON.stringify(n)}`);
    return String(n);
  }
  /**
   * A pull request, read with **REST** (#166): the pull itself, its reviews, and the head's check runs and commit statuses.
   * The closing issue references are the one field REST has no endpoint for (only GraphQL's `closingIssuesReferences`), so
   * one small GraphQL query fetches them; everything else is REST. `reviewDecision` is derived from the reviews (GitHub's
   * rule: any outstanding request for changes wins, then any approval). `mergeable` comes from `mergeable_state`.
   */
  async pr(repo: string, n: number, reads?: Pick<GithubApi, "prChecks" | "commitStatuses">) {
    const r = checkRepo(repo);
    const num = GhCli.num(n, "PR");
    const p = (await this.ghJson(["api", `repos/${r}/pulls/${num}`])) as any;
    const head = String(p?.head?.sha ?? "");
    const [reviews, runs, statuses, closes] = await Promise.all([
      this.ghJson(["api", `repos/${r}/pulls/${num}/reviews?per_page=100`]).catch(() => []),
      head ? (reads?.prChecks?.(repo, head) ?? this.prChecks(repo, head)).catch(() => []) : Promise.resolve([]),
      head ? (reads?.commitStatuses?.(repo, head) ?? this.commitStatuses(repo, head)).catch(() => []) : Promise.resolve([]),
      this.closingIssues(repo, n).catch(() => undefined),
    ]);
    return toPrRest(repo, p, reviews, runs, statuses, closes);
  }

  /** The closing issue references of a pull request: GraphQL-only (#166); one tiny query, never the whole PR. */
  private async closingIssues(repo: string, n: number): Promise<string[] | undefined> {
    const [owner, name] = checkRepo(repo).split("/");
    const out = await this.gh(["api", "graphql", "-f", `query=query{repository(owner:"${owner}",name:"${name}"){pullRequest(number:${GhCli.num(n, "PR")}){closingIssuesReferences(first:20){nodes{number repository{nameWithOwner}}}}}}`]);
    const j = parseFirstJson(out, "gh api graphql closingIssuesReferences") as any;
    const nodes = j?.data?.repository?.pullRequest?.closingIssuesReferences?.nodes;
    if (!Array.isArray(nodes)) return undefined;
    return nodes.map((c: any) => `${c?.repository?.nameWithOwner ?? repo}#${c.number}`);
  }
  /**
   * #166: issues are read with REST (the issues endpoint), not `gh issue view` — that is GraphQL and it is the single most
   * frequent call of the swarm (134k `issue view` in the call log). Same IssueMeta shape: state and state_reason are
   * normalised in `toIssue`, labels and assignees are objects in REST.
   */
  async issue(repo: string, n: number, options?: { withLinkedPrs: boolean }): Promise<IssueMeta> {
    const issue = toIssue(repo, await this.ghJson(["api", `repos/${checkRepo(repo)}/issues/${GhCli.num(n, "issue")}`]));
    if (!options?.withLinkedPrs || issue.isPullRequest) return issue;
    // Put links before the body so that even a clipped JSON view shows work already underway.
    const links = await this.linkedPrs(repo, n).catch(() => ({ linkedPrs: "unknown" as const }));
    return { ...links, ...issue };
  }

  /** Only GitHub knows which PRs are linked. A mention in a comment does not suffice. */
  private async linkedPrs(repo: string, n: number): Promise<Pick<IssueMeta, "linkedPrs" | "moreLinkedPrs">> {
    const [owner, name] = checkRepo(repo).split("/");
    const query = `query{repository(owner:"${owner}",name:"${name}"){issue(number:${GhCli.num(n, "issue")}){
      closedByPullRequestsReferences(first:20,includeClosedPrs:true,orderByState:true){
        nodes{number repository{nameWithOwner} state isDraft author{login}} pageInfo{hasNextPage}
      }
    }}}`;
    const out = await this.gh(["api", "graphql", "-f", `query=${query}`], repo);
    const j = parseFirstJson(out, "gh api graphql closedByPullRequestsReferences");
    const links = j?.data?.repository?.issue?.closedByPullRequestsReferences;
    if (j?.errors?.length || !Array.isArray(links?.nodes)) return { linkedPrs: "unknown" };
    const linkedPrs = links.nodes.map((p: any) => ({
      ref: `${p.repository.nameWithOwner}#${p.number}`, state: p.state.toLowerCase(), draft: !!p.isDraft, author: p.author?.login ?? "?",
    }));
    return { linkedPrs, ...(links.pageInfo?.hasNextPage ? { moreLinkedPrs: true } : {}) };
  }
  async listOpen(repo: string) {
    const [prs, issues] = await Promise.all([
      this.ghJson(["pr", "list", "-R", checkRepo(repo), "--state", "open", "--limit", "100", "--json", PR_FIELDS]),
      // #166: the issue list is REST; the endpoint returns PRs too, which are dropped here (PRs have their own read above).
      this.ghJson(["api", `repos/${checkRepo(repo)}/issues?state=open&per_page=100`]).catch(() => []),
    ]);
    const openIssues = (Array.isArray(issues) ? issues : []).filter((j: any) => j && !j.pull_request);
    return { prs: prs.map((j: any) => toPr(repo, j)), issues: openIssues.map((j: any) => toIssue(repo, j)) };
  }
  /** A GraphQL query with variables (the stall patrol's search per owner, #159). */
  async graphqlJson<T = any>(query: string, vars: Record<string, string> = {}): Promise<T> {
    const out = await this.gh(["api", "graphql", "-f", `query=${query}`, ...Object.entries(vars).flatMap(([k, v]) => ["-F", `${k}=${v}`])]);
    return JSON.parse(out) as T;
  }
  async apiJson(path: string, o: { method?: string; body?: Record<string, unknown> } = {}) {
    return this.ghJson(["api", ...(o.method ? ["-X", o.method] : []), path, ...Object.entries(o.body ?? {}).flatMap(([k, v]) => ["-f", `${k}=${String(v)}`])]);
  }
  /**
   * A number's comments, **newest last**. `last` is how many of the newest to return: GitHub's default page is the oldest
   * fifty, so on a nightly tracker the current comment was unreachable (issue #98). The page is fetched from the end
   * (`?page=` on the last page) and the tail of it is returned, so the cost does not grow with the thread.
   */
  async issueComments(repo: string, n: number, last = 50) {
    const want = Math.min(Math.max(last, 1), 100);
    const base = `repos/${checkRepo(repo)}/issues/${n}/comments`;
    // `per_page` and a Link header would be one round trip, but `gh api` prints the body only: one small request tells the
    // count, and the last page is then asked for by number.
    // The page count must be read at the same `per_page` the last page will be fetched with, or the number points at a
    // page that does not exist at the other size.
    const head = (await this.gh(["api", "-i", `${base}?per_page=${want}&page=1`]).catch(() => "")) ?? "";
    const m = /<[^>]*[?&]page=(\d+)>;\s*rel="last"/.exec(head);
    const page = m ? Number(m[1]) : 1;
    const get = async (p: number) => {
      const raw = (await this.ghJson(["api", `${base}?per_page=${want}&page=${p}`]).catch(() => [])) as any[];
      return (Array.isArray(raw) ? raw : []).map((c) => ({ author: String(c?.user?.login ?? ""), at: String(c?.created_at ?? ""), body: String(c?.body ?? "") }));
    };
    const tail = await get(page);
    // The last page is usually short: take the rest from the one before it, so a caller that asks for five gets five.
    if (tail.length < want && page > 1) {
      const prev = await get(page - 1);
      return [...prev, ...tail].slice(-want);
    }
    return tail.slice(-want);
  }
  async prEvents(repo: string, n: number) {
    const raw = await this.ghJson(["api", `repos/${checkRepo(repo)}/issues/${n}/events?per_page=100`]);
    return (Array.isArray(raw) ? raw : []).map((e: any) => ({ event: String(e?.event ?? ""), actor: String(e?.actor?.login ?? ""), at: String(e?.created_at ?? ""), ...(e?.label?.name ? { label: String(e.label.name) } : {}) }));
  }
  async prChecks(repo: string, ref: string) {
    if (!/^[0-9a-zA-Z._/-]{1,100}$/.test(ref)) throw new Error(`not a ref: ${ref}`);
    const raw = await this.ghJson(["api", `repos/${checkRepo(repo)}/commits/${encodeURIComponent(ref)}/check-runs?per_page=100`]);
    const runs = (Array.isArray(raw?.check_runs) ? raw.check_runs : []) as any[];
    const bucket = (r: any): string => {
      const c = String(r?.conclusion ?? "").toLowerCase();
      if (["success", "neutral", "skipped"].includes(c)) return "pass";
      if (["failure", "timed_out", "cancelled", "action_required", "stale"].includes(c)) return "fail";
      return "pending";
    };
    return runs.map((r) => ({ name: String(r?.name ?? ""), state: String(r?.conclusion ?? r?.status ?? "unknown").toUpperCase(), bucket: bucket(r), link: String(r?.details_url ?? r?.html_url ?? "") }));
  }
  /**
   * The **commit statuses** on a head (the old API: a bot like `gpt review gate` posts one, not a check-run). A required
   * context can be either kind, and a merge gate that reads only check-runs sees half the picture (issue #73).
   */
  async commitStatuses(repo: string, ref: string) {
    if (!/^[0-9a-zA-Z._/-]{1,100}$/.test(ref)) throw new Error(`not a ref: ${ref}`);
    const raw = await this.ghJson(["api", `repos/${checkRepo(repo)}/commits/${encodeURIComponent(ref)}/status`]);
    const list = (Array.isArray(raw?.statuses) ? raw.statuses : []) as any[];
    const bucket = (st: string): string => {
      const x = st.toLowerCase();
      if (x === "success") return "pass";
      if (["failure", "error"].includes(x)) return "fail";
      return "pending";
    };
    return list.map((x) => ({ name: String(x?.context ?? ""), state: String(x?.state ?? "unknown").toUpperCase(), bucket: bucket(String(x?.state ?? "")), link: String(x?.target_url ?? "") }));
  }

  /** Whether a number is an issue or a pull request: `gh issue view` cannot say, the REST endpoint can (`pull_request`). */
  async issueKind(repo: string, n: number): Promise<"issue" | "pr" | undefined> {
    try {
      const j = (await this.apiJson(`repos/${checkRepo(repo)}/issues/${n}`)) as any;
      return j && typeof j === "object" ? (j.pull_request ? "pr" : "issue") : undefined;
    } catch { return undefined; }
  }

  async commitDate(repo: string, sha: string) {
    if (!/^[0-9a-f]{7,40}$/i.test(sha)) throw new Error(`not a commit: ${sha}`);
    const j = await this.ghJson(["api", `repos/${checkRepo(repo)}/commits/${sha}`]);
    return String(j?.commit?.committer?.date ?? j?.commit?.author?.date ?? "");
  }
  /** A commit's sha and parents; a short sha or ref is resolved to the full sha (#172). */
  async commitParents(repo: string, ref: string) {
    if (!/^[0-9a-zA-Z._/-]{1,100}$/.test(ref)) throw new Error(`not a commit: ${ref}`);
    const j = await this.ghJson(["api", `repos/${checkRepo(repo)}/commits/${encodeURIComponent(ref)}`]);
    return { sha: String(j?.sha ?? ""), parents: (Array.isArray(j?.parents) ? j.parents : []).map((p: any) => String(p?.sha ?? "")) };
  }
  /** `GET /repos/{r}/compare/{base}...{head}`: the status, the merge base and the changed files (#172). */
  async compare(repo: string, base: string, head: string): Promise<CompareResult> {
    for (const ref of [base, head]) if (!/^[0-9a-zA-Z._/-]{1,100}$/.test(ref)) throw new Error(`not a ref: ${ref}`);
    const j = (await this.ghJson(["api", `repos/${checkRepo(repo)}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}?per_page=100`])) as any;
    return {
      status: String(j?.status ?? ""),
      ...(j?.merge_base_commit?.sha ? { mergeBase: String(j.merge_base_commit.sha) } : {}),
      files: (Array.isArray(j?.files) ? j.files : []).map((f: any) => ({
        filename: String(f?.filename ?? ""), status: String(f?.status ?? ""),
        additions: Number(f?.additions ?? 0), deletions: Number(f?.deletions ?? 0), changes: Number(f?.changes ?? 0),
        ...(f?.sha ? { sha: String(f.sha) } : {}), ...(f?.previous_filename ? { previousFilename: String(f.previous_filename) } : {}),
      })),
    };
  }
  async approveRun(repo: string, runId: string) {
    if (!/^\d+$/.test(runId)) throw new Error(`not a run id: ${runId}`);
    await this.gh(["api", "-X", "POST", `repos/${checkRepo(repo)}/actions/runs/${runId}/approve`, "--silent"]);
  }
  /**
   * Where a login stands relative to a repository, decided once and mechanically — the patrol used to answer `external`
   * for every human because it only compared against a configured list that was empty (issue #64), while `pr_merge` asked
   * the org. The evidence comes back with the class, so an agent can show why before it asks the owner anything.
   */
  async contributorClass(repo: string, login: string, extraMembers: string[] = [], ownerLogin?: string): Promise<ContributorClass> {
    const [org, name] = checkRepo(repo).split("/");
    const who = login.toLowerCase();
    // #171: the deployment's own GitHub App is the swarm itself, not an outside contributor. A PR it opened (the App's
    // installation token is what workers push with when the App is installed) is our own work: never `outside`, whatever
    // the membership endpoint answers for a `[bot]` login. Both spellings count: the App slug and `slug[bot]`.
    const bot = this.o.github?.bot?.toLowerCase();
    if (bot && (who === bot || who === `${bot}[bot]`)) return { class: "member", login, repo, evidence: `the deployment's GitHub App ([github] bot = ${this.o.github!.bot})` };
    // The project's own account first: it is the owner of every repository this swarm works on, and a membership answer
    // that 404s because the token lacks `read:org` must never turn it into an outside contributor (#77).
    const owner = ownerLogin ?? this.o.github?.owner;
    const members = extraMembers.length ? extraMembers : (this.o.github?.members ?? []);
    if (owner && who === owner.toLowerCase()) return { class: "owner", login, repo, evidence: `the project's owner ([github] owner = ${owner})` };
    if (members.some((m) => m.toLowerCase() === who)) return { class: "member", login, repo, evidence: "listed in [github] members" };
    if (who === org.toLowerCase() || who === name.toLowerCase()) return { class: "owner", login, repo, evidence: "the repository's owner" };
    // 204 means a member. 404 means "not a member" **or** "this token cannot see the membership" (a private membership
    // needs read:org), and the two must not be confused: only 204 is authoritative.
    let member: "yes" | "no" | "unknown" = "unknown";
    let membership = "";
    try {
      await this.gh(["api", `orgs/${org}/members/${encodeURIComponent(login)}`, "--silent"]);
      member = "yes";
    } catch (e) {
      const msg = (e as Error).message ?? "";
      // 404 is "not a member, or a private membership this token cannot see". Everything else — a 403, a rate limit, a
      // network error — is *unreadable*, and must never be reported as `outside` (#138). #233: name **which** failure it
      // was, because they call for different reactions: a rate limit is "retry after the quota", a 401 is "the token",
      // a 5xx is "GitHub", and a bare 403 is "this app may not read memberships (read:org)".
      member = /HTTP 404|Not Found/.test(msg) ? "no" : "unknown";
      if (member === "unknown") {
        const first = msg.split("\n")[0].replace(/^Command failed:\s*/, "").slice(0, 160);
        const kind = /rate limit|secondary rate|API rate limit exceeded|abuse detection/i.test(msg) ? "rate-limited"
          : /HTTP 401|bad credentials/i.test(msg) ? "the token was rejected (401)"
          : /HTTP 5\d\d|Bad Gateway|Service Unavailable|timed out|ECONN|network/i.test(msg) ? "the API could not be reached (5xx/network)"
          : /HTTP 403|forbidden|Resource not accessible/i.test(msg) ? "forbidden (403: the token may lack read:org, or the app is not allowed to read memberships)"
          : "unreadable";
        membership = `the membership of ${login} in ${org} could not be read: ${kind} — ${first}. This is not "not a member": retry after the quota resets, or ask the owner`;
      }
    }
    if (member === "yes") return { class: "member", login, repo, evidence: `orgs/${org}/members/${login} answered 204` };
    // Merged PRs across the organisation (`is:pr`, not `type:pr`: the search API ignores the latter, which is why it
    // reported "no merged PR" for an account with hundreds, #77).
    let searchFailed = "";
    try {
      // In **this repository** first: `org:` matches organisations only, so a user-owned account (`shinaoka/koushi-matrix`)
      // found nothing and a login with three merged PRs there was called outside (issue #92). `repo:` has no such limit.
      const q = (scope: string) => `search/issues?q=${encodeURIComponent(`${scope} author:${login} is:pr is:merged`)}&per_page=1`;
      let merged = 0;
      let where = "";
      for (const scope of [`repo:${org}/${name}`, `org:${org}`, `user:${org}`]) {
        // #233: a scope that could not be searched is remembered: "no merged PR" is an answer only when all scopes were read.
        const r = await this.ghJson(["api", q(scope)]).catch((e) => { searchFailed = String((e as Error).message ?? e).split("\n")[0].slice(0, 120); return undefined; });
        const n = Number((r as any)?.total_count ?? 0);
        if (n > 0) { merged = n; where = scope; break; }
      }
      if (merged > 0) return { class: "prior-contributor", login, repo, evidence: `${merged} merged PR(s) matched ${where}` };
    } catch (e) { searchFailed = (e as Error).message.split("\n")[0].slice(0, 120); }
    // #233: a search that failed is not "no merged PR": the answer is still unreadable when the membership said no but the
    // contribution search could not be read (a rate limit hits both).
    if (member === "no" && !searchFailed) return { class: "outside", login, repo, evidence: `not a member of ${org} and no merged PR there` };
    if (member === "no" && searchFailed) return { class: "unreadable", login, repo, evidence: `${login} is not a member of ${org}, but the merged-PR search failed (${searchFailed}): a prior contributor cannot be ruled out — retry after the quota resets` };
    // Unreadable is its own answer: the caller must treat it as "ask, do not assume" (#138).
    return { class: "unreadable", login, repo, evidence: `${membership || `the membership of ${login} in ${org} could not be read`}, and no merged PR was found; this is not an answer, ask the owner or retry later` };
  }

  async isOutsideContributor(repo: string, login: string) {
    return (await this.contributorClass(repo, login)).class === "outside";
  }
  /** Whether any tag in the repository points at `sha` (annotated tags resolved to their commit), by the API alone. */
  async tagAt(repo: string, sha: string): Promise<{ tag: string } | undefined> {
    const r = checkRepo(repo);
    const refs = (await this.ghJson(["api", `repos/${r}/git/refs/tags?per_page=100`]).catch(() => [])) as any[];
    const want = sha.toLowerCase();
    for (const ref of Array.isArray(refs) ? refs : [refs]) {
      const obj = ref?.object;
      if (!obj?.sha) continue;
      let commit = String(obj.sha).toLowerCase();
      if (obj.type === "tag") {
        const t = await this.ghJson(["api", `repos/${r}/git/tags/${obj.sha}`]).catch(() => undefined);
        commit = String(t?.object?.sha ?? "").toLowerCase();
      }
      if (commit === want) return { tag: String(ref.ref ?? "").replace(/^refs\/tags\//, "") };
    }
    return undefined;
  }

  /** The commit a tag points at (an annotated tag is resolved to its commit), or undefined when it does not exist (#162). */
  async tagCommit(repo: string, tag: string): Promise<string | undefined> {
    const r = checkRepo(repo);
    const ref = (await this.ghJson(["api", `repos/${r}/git/ref/tags/${encodeURIComponent(tag)}`]).catch(() => undefined)) as any;
    const obj = ref?.object;
    if (!obj?.sha) return undefined;
    if (obj.type !== "tag") return String(obj.sha);
    const t = (await this.ghJson(["api", `repos/${r}/git/tags/${obj.sha}`]).catch(() => undefined)) as any;
    return t?.object?.sha ? String(t.object.sha) : undefined;
  }
  async tagExists(repo: string, tag: string) {
    try { await this.gh(["api", `repos/${checkRepo(repo)}/git/ref/tags/${encodeURIComponent(tag)}`, "--silent"]); return true; } catch { return false; }
  }
  /** A release as it stands, read-only: what a lead needs to check "tag, N assets, non-empty body, not a draft". */
  async releaseGet(repo: string, tag: string) {
    try {
      const r = await this.ghJson(["release", "view", tag, "-R", checkRepo(repo), "--json", "tagName,name,isDraft,isPrerelease,createdAt,publishedAt,body,assets,url"]);
      return {
        tag: String(r.tagName ?? tag), name: String(r.name ?? ""), draft: !!r.isDraft, prerelease: !!r.isPrerelease,
        created: String(r.createdAt ?? ""), published: String(r.publishedAt ?? ""), bodyCharacters: String(r.body ?? "").length,
        assets: (Array.isArray(r.assets) ? r.assets : []).map((x: any) => ({ name: String(x?.name ?? ""), size: Number(x?.size ?? 0) })),
        url: String(r.url ?? ""),
      };
    } catch { return undefined; }
  }
  /** The releases of a repository, newest first, one line each. */
  async releasesList(repo: string, limit = 20) {
    try {
      const r = await this.ghJson(["release", "list", "-R", checkRepo(repo), "--limit", String(Math.min(Math.max(limit, 1), 100)), "--json", "tagName,isDraft,isPrerelease,publishedAt,assets"]);
      return (Array.isArray(r) ? r : []).map((x: any) => ({ tag: String(x?.tagName ?? ""), draft: !!x?.isDraft, prerelease: !!x?.isPrerelease, published: String(x?.publishedAt ?? ""), assets: Array.isArray(x?.assets) ? x.assets.length : 0 }));
    } catch { return []; }
  }
  async releasePublished(repo: string, tag: string) {
    try {
      const r = await this.ghJson(["release", "view", tag, "-R", checkRepo(repo), "--json", "isDraft"]);
      return !r.isDraft;
    } catch { return false; }
  }
  async latestRun(repo: string, ref: string, workflow: string) {
    const r = await this.ghJson(["run", "list", "-R", checkRepo(repo), "--branch", ref, "--workflow", workflow, "--limit", "1", "--json", "conclusion,updatedAt,url"]);
    const hit = r[0] as RunMeta | undefined;
    if (hit) return hit;
    // A workflow that only runs on a schedule (tensor4all-rs' CI_rs: `on.push.branches: [develop]`) never produces a run at a
    // commit that lands on `main`, so `ci_green` at a main merge sha could never settle (#112). The scheduled run whose head
    // is that commit is the thing the lead can observe, so it answers the check.
    try {
      const any = await this.ghJson(["run", "list", "-R", checkRepo(repo), "--workflow", workflow, "--limit", "20", "--json", "conclusion,updatedAt,url,headSha,event"]);
      return (any as any[]).find((x) => x.headSha === ref && x.conclusion) as RunMeta | undefined;
    } catch { return undefined; }
  }
  async redDefaultBranch(repo: string) {
    const branch = (await this.gh(["repo", "view", checkRepo(repo), "--json", "defaultBranchRef", "--jq", ".defaultBranchRef.name"])).trim();
    if (!branch) return [];
    const runs = await this.ghJson(["run", "list", "-R", repo, "--branch", branch, "--limit", "30", "--json", "workflowName,conclusion,url,status"]);
    const seen = new Set<string>();
    const red: Array<{ workflow: string; url: string }> = [];
    for (const r of runs) { // newest first: the first completed run of a workflow is its latest result
      if (r.status !== "completed" || seen.has(r.workflowName)) continue;
      seen.add(r.workflowName);
      if (["failure", "timed_out", "startup_failure"].includes(r.conclusion)) red.push({ workflow: r.workflowName, url: r.url });
    }
    return red;
  }
  async comment(repo: string, n: number, body: string) { await this.gh(["issue", "comment", String(n), "-R", checkRepo(repo), "--body", body]); }
  async repoOwner(repo: string) { return (await this.gh(["api", `repos/${checkRepo(repo)}`, "--jq", ".owner.login"])).trim(); }
  async addLabel(repo: string, n: number, label: string) { await this.gh(["issue", "edit", String(n), "-R", checkRepo(repo), "--add-label", label]); }
  async assign(repo: string, n: number, login: string) {
    if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(login)) throw new Error(`not a login: ${login}`);
    await this.gh(["issue", "edit", String(n), "-R", checkRepo(repo), "--add-assignee", login]);
  }

  async createIssue(repo: string, a: { title: string; body: string; labels?: string[] }) {
    return (await this.gh(["issue", "create", "-R", checkRepo(repo), "--title", a.title, "--body", a.body, ...(a.labels ?? []).flatMap((l) => ["--label", l])])).trim();
  }
  async markReady(repo: string, n: number) { await this.gh(["pr", "ready", String(n), "-R", checkRepo(repo)]); }
  async createPr(repo: string, a: { title: string; body: string; head: string; base: string; draft?: boolean }) {
    return (await this.gh(["pr", "create", "-R", checkRepo(repo), "--title", a.title, "--body", a.body, "--head", a.head, "--base", a.base, ...(a.draft ? ["--draft"] : [])])).trim();
  }
  async edit(repo: string, kind: "issue" | "pr", n: number, a: { title?: string; body?: string }) {
    if (a.title === undefined && a.body === undefined) throw new Error("nothing to edit: give title or body");
    await this.gh([kind, "edit", String(n), "-R", checkRepo(repo), ...(a.title !== undefined ? ["--title", a.title] : []), ...(a.body !== undefined ? ["--body", a.body] : [])]);
  }
  async close(repo: string, kind: "issue" | "pr", n: number, a: { reason?: string; comment?: string }) {
    const reason = kind === "issue" && a.reason ? ["--reason", a.reason] : [];
    await this.gh([kind, "close", String(n), "-R", checkRepo(repo), ...reason, ...(a.comment ? ["--comment", a.comment] : [])]);
  }
  /** Reopen an issue or a PR: the call that undoes a close, since a close cannot be edited back (issue #82). */
  async reopen(repo: string, kind: "issue" | "pr", n: number) {
    await this.gh([kind, "reopen", String(n), "-R", checkRepo(repo)]);
  }
  async removeLabel(repo: string, n: number, label: string) { await this.gh(["issue", "edit", String(n), "-R", checkRepo(repo), "--remove-label", label]); }
  async createTag(repo: string, tag: string, sha: string) {
    await this.gh(["api", "-X", "POST", `repos/${checkRepo(repo)}/git/refs`, "-f", `ref=refs/tags/${checkTag(tag)}`, "-f", `sha=${sha}`, "--silent"]);
  }
  async createRelease(repo: string, tag: string, a: { title?: string; notes: string; draft?: boolean; prerelease?: boolean }) {
    return (await this.gh(["release", "create", checkTag(tag), "-R", checkRepo(repo), "--title", a.title ?? tag, "--notes", a.notes, ...(a.draft ? ["--draft"] : []), ...(a.prerelease ? ["--prerelease"] : [])])).trim();
  }

  async defaultMergeMethod(repo: string): Promise<MergeMethod> {
    checkRepo(repo);
    const [owner, name] = repo.split("/");
    const out = JSON.parse(await this.gh(["api", "graphql", "-f", "query=query($o:String!,$n:String!){repository(owner:$o,name:$n){viewerDefaultMergeMethod}}", "-F", `o=${owner}`, "-F", `n=${name}`]));
    const m = ({ MERGE: "merge", SQUASH: "squash", REBASE: "rebase" } as Record<string, MergeMethod>)[out?.data?.repository?.viewerDefaultMergeMethod];
    if (!m) throw new Error(`could not read the merge method of ${repo}`);
    return m;
  }
  /** #293: `autoMergeRequest` is only visible in GraphQL; nothing in the swarm could read it before. */
  async autoMerge(repo: string, n: number): Promise<{ armed: boolean; head?: string; method?: string }> {
    const j = (await this.graphqlJson(`query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){autoMergeRequest{enabledAt mergeMethod} headRefOid}}}`, { owner: repo.split("/")[0], name: repo.split("/")[1], number: String(n) })) as any;
    const req = j?.data?.repository?.pullRequest;
    return { armed: !!req?.autoMergeRequest, ...(req?.headRefOid ? { head: String(req.headRefOid) } : {}), ...(req?.autoMergeRequest?.mergeMethod ? { method: String(req.autoMergeRequest.mergeMethod) } : {}) };
  }

  async disableAutoMerge(repo: string, n: number): Promise<boolean> {
    const j = (await this.graphqlJson(`mutation($id:ID!){disablePullRequestAutoMerge(input:{pullRequestId:$id}){clientMutationId}}`, { id: await this.prNodeId(repo, n) })) as any;
    return !!j?.data?.disablePullRequestAutoMerge;
  }

  private async prNodeId(repo: string, n: number): Promise<string> {
    const j = (await this.graphqlJson(`query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){id}}}`, { owner: repo.split("/")[0], name: repo.split("/")[1], number: String(n) })) as any;
    const id = j?.data?.repository?.pullRequest?.id;
    if (!id) throw new Error(`no pull request ${repo}#${n}`);
    return String(id);
  }

  /** #325: the default branch of the repository (for a PR that brings one branch into another). */
  async defaultBranch(repo: string): Promise<string> {
    const r = checkRepo(repo);
    const j = (await this.ghJson(["api", `repos/${r}`])) as any;
    return String(j?.default_branch ?? "");
  }

  async mergePr(repo: string, n: number, method: MergeMethod, o: MergeOptions = {}) {
    // The merge is bound to the head that was checked: a push between the check and the merge makes GitHub refuse it.
    const atHead = o.head ? ["--match-head-commit", o.head] : [];
    try { await this.gh(["pr", "merge", String(n), "-R", checkRepo(repo), `--${method}`, ...atHead]); }
    catch (e: any) {
      const why = String(e?.stderr ?? "").trim() || e.message;
      // The repository's default method can be refused for a head it cannot take (a branch carrying a merge commit cannot be
      // rebased): retry once with squash, then merge commit, and say which one landed (#50, #51).
      if (!o.noFallback && /can't be rebased|not mergeable|merge method.*not allowed/i.test(why)) {
        for (const other of ["squash", "merge"] as MergeMethod[]) {
          if (other === method) continue;
          try { await this.gh(["pr", "merge", String(n), "-R", checkRepo(repo), `--${other}`, ...atHead]); return { queued: false, method: other }; }
          catch { /* try the next method */ }
        }
      }
      // A merge refused by a branch policy is often just "not yet" (a check re-running, a rule about to be satisfied):
      // GitHub's auto-merge waits for it and merges without anyone watching. Enabling it is the honest answer to a
      // refusal that may clear by itself (2026-12-06: tenferro-rs#2964 sat blocked with every check green).
      // Auto-merge stays armed when the head moves (#293), so the caller allows it only where a new head closes the merge
      // again, and it is never armed for a conflict: resolving one always makes a new head.
      if (o.auto && /base branch policy prohibits the merge/i.test(why) && !/conflict/i.test(why)) {
        try {
          await this.gh(["pr", "merge", String(n), "-R", checkRepo(repo), `--${method}`, "--auto", ...atHead]);
          return { queued: true, why };
        } catch { /* auto-merge refused too: the refusal below is the answer */ }
      }
      // GitHub's own words, and then GitHub's REST words: `gh pr merge` prints one generic sentence for every policy it
      // refuses, while the REST merge endpoint answers with the reason it actually applied (#83: two PRs refused with
      // "the base branch policy prohibits the merge" and nothing named, all listed requirements met).
      let detail = "";
      try {
        const j = (await this.apiJson(`repos/${checkRepo(repo)}/pulls/${n}/merge`, { method: "PUT", body: { merge_method: method, ...(o.head ? { sha: o.head } : {}) } })) as any;
        if (j && typeof j === "object" && j.merged === true) return { queued: false };
        if (j && typeof j === "object") detail = String(j.message ?? "");
      } catch (e2: any) {
        const m = String(e2?.stderr ?? e2?.message ?? "").trim();
        if (m) detail = m;
      }
      throw new Error(detail && !why.includes(detail) ? `${why}\n\nGitHub's REST answer: ${detail}` : why); // GitHub's own words, not ours
    }
    return { queued: false };
  }

  /**
   * Why a merge is blocked, as GitHub itself states it: the branch protection that applies (required checks, approvals,
   * conversation resolution) and the effective rules. Read-only, and the answer an agent needs before it guesses
   * (2026-12-06: a lead could see "base branch policy prohibits the merge" and nothing else).
   */
  async protection(repo: string) {
    const r = checkRepo(repo);
    const branch = (await this.ghJson(["api", `repos/${r}`, "--jq", ".default_branch"]).catch(() => "main")) as string;
    const first = (e: unknown) => {
      const x = e as any;
      return [String(x?.message ?? e), x?.stderr ? String(x.stderr) : ""].filter(Boolean).join(" ").replace(/\s+/g, " ").slice(0, 300);
    };
    let p: any;
    let perr: string | undefined;
    try { p = await this.ghJson(["api", `repos/${r}/branches/${branch}/protection`]); } catch (e) { perr = first(e); }
    let rules: any;
    let rerr: string | undefined;
    try { rules = await this.ghJson(["api", `repos/${r}/rules/branches/${branch}`]); } catch (e) { rerr = first(e); }
    // A 404 on the protection endpoint means the branch is not protected. Any other failure — the App gets 403
    // "Resource not accessible by integration" without administration:read — means this program could NOT read the
    // protection, which is not the same as "no requirements" (#212: a merge diagnosis then said protected=false, 0 checks).
    const notProtected = perr !== undefined && /404|branch not protected|not found/i.test(perr);
    const errors = [perr && !notProtected ? `protection read failed: ${perr}` : "", rerr ? `rules read failed: ${rerr}` : ""].filter(Boolean);
    const checks = p?.required_status_checks?.contexts ?? [];
    return {
      branch,
      // #226: a failed read is "unknown", not "unprotected": the caller must not read `false` as "nothing is required".
      ...(perr !== undefined && !notProtected ? {} : { protected: !!p }),
      requiredChecks: checks,
      requiredApprovals: p?.required_pull_request_reviews?.required_approving_review_count ?? 0,
      conversationResolution: p?.required_conversation_resolution?.enabled ?? false,
      enforceAdmins: p?.enforce_admins?.enabled ?? false,
      linearHistory: p?.required_linear_history?.enabled ?? false,
      rules: Array.isArray(rules) ? rules.map((x: any) => ({ type: x.type, source: `${x.ruleset_source_type ?? ""}:${x.ruleset_source ?? ""}`, ...(x.parameters?.required_status_checks ? { required: x.parameters.required_status_checks.map((c: any) => c.context) } : {}) })) : [],
      ...(errors.length ? { error: errors.join("; ") } : {}),
    };
  }

  /**
   * #226: the repository's rulesets and their rules (the newer branch-policy mechanism; `protection` reads the classic
   * branch protection and 403s for an App without administration:read). Needs `administration:read` too; a refusal comes
   * back as an error naming it, which is the point: the caller learns which read is missing instead of "nothing required".
   */
  async rulesets(repo: string) {
    const r = checkRepo(repo);
    const first = (e: unknown) => {
      const x = e as any;
      return [String(x?.message ?? e), x?.stderr ? String(x.stderr) : ""].filter(Boolean).join(" ").replace(/\s+/g, " ").slice(0, 300);
    };
    let list: any;
    let error: string | undefined;
    try { list = await this.ghJson(["api", `repos/${r}/rulesets`]); } catch (e) { error = first(e); }
    const ids = Array.isArray(list) ? list.map((x: any) => x?.id).filter((x: unknown) => typeof x === "number") : [];
    const detailed: any[] = [];
    for (const id of ids) {
      try { detailed.push(await this.ghJson(["api", `repos/${r}/rulesets/${id}`])); }
      catch (e) { error = [error, `ruleset ${id}: ${first(e)}`].filter(Boolean).join("; "); }
    }
    return {
      repo: r,
      ...(error ? { error } : {}),
      rulesets: (detailed.length ? detailed : Array.isArray(list) ? list : []).map((x: any) => ({
        id: x.id, name: x.name, target: x.target, enforcement: x.enforcement,
        ...(Array.isArray(x.conditions?.ref_name?.include) ? { branches: x.conditions.ref_name.include } : {}),
        rules: Array.isArray(x.rules) ? x.rules.map((y: any) => ({ type: y.type, ...(Array.isArray(y.parameters?.required_status_checks) ? { required: y.parameters.required_status_checks.map((c: any) => c.context) } : {}), ...(y.parameters?.required_approving_review_count !== undefined ? { approvals: y.parameters.required_approving_review_count } : {}) })) : [],
      })),
    };
  }

  /** Re-run the failed checks of a PR's head: a stale red run (a flake, a superseded job) blocks a merge nobody can fix. */
  async rerunFailed(repo: string, n: number) {
    const r = checkRepo(repo);
    const pr = await this.ghJson(["pr", "view", String(n), "-R", r, "--json", "headRefOid"]);
    const sha = String(pr.headRefOid ?? "");
    const runs = (await this.ghJson(["api", `repos/${r}/commits/${sha}/check-runs?per_page=100`])) as any;
    const failed = (runs.check_runs ?? []).filter((c: any) => c.conclusion === "failure");
    const done: string[] = [];
    for (const c of failed) {
      try { await this.gh(["api", "-X", "POST", `repos/${r}/check-suites/${c.check_suite.id}/rerequest`]); done.push(String(c.name)); } catch { /* a suite that cannot be re-requested says so below */ }
    }
    return { head: sha, failed: failed.map((c: any) => String(c.name)), rerun: done };
  }

  async prDiff(repo: string, n: number) { return this.gh(["pr", "diff", String(n), "-R", checkRepo(repo)]); }
  async prDiscussion(repo: string, n: number) {
    const v = await this.ghJson(["pr", "view", String(n), "-R", checkRepo(repo), "--json", "reviews,comments"]);
    // --slurp wraps the pages in one array, so a PR with more than 30 inline comments still parses.
    const inline: any[] = (await this.ghJson(["api", `repos/${checkRepo(repo)}/pulls/${n}/comments`, "--paginate", "--slurp"])).flat();
    const line = (who: any, body: string, where = "") => `- ${who?.login ?? "?"}${where}: ${String(body ?? "").replace(/\n/g, "\n  ")}`;
    return [
      "## Reviews", ...v.reviews.map((r: any) => line(r.author, `[${r.state}] ${r.body}`)),
      "## Comments", ...v.comments.map((c: any) => line(c.author, c.body)),
      "## Inline review comments", ...inline.map((c: any) => line(c.user, c.body, ` ${c.path}:${c.line ?? c.original_line ?? "?"}${c.in_reply_to_id ? ` (reply to ${c.in_reply_to_id})` : ` (thread ${c.id})`}`)),
    ].join("\n");
  }
  /**
   * The failed logs of a PR's CI. A repository that delegates to another workflow (`workflow_run`) puts the real failure
   * in that run, not in the run on the PR's branch: the newest run's log only says "concluded failure: <run url>". So the
   * last few runs for the branch are read, and the run a failure points at is followed once (the `Retry with: gh run
   * rerun <id>` hint or a `runs/<id>` URL in the text), which is where the reason is.
   */
  async ciLogs(repo: string, n: number) {
    const r = checkRepo(repo);
    const pr = await this.ghJson(["pr", "view", String(n), "-R", r, "--json", "headRefName"]);
    const runs = await this.ghJson(["run", "list", "-R", r, "--branch", pr.headRefName, "--limit", "5", "--json", "databaseId,workflowName,conclusion,createdAt"]);
    if (!runs.length) return "no CI runs";
    const seen = new Set<string>();
    const parts: string[] = [];
    const read = async (id: string) => {
      if (seen.has(id)) return "";
      seen.add(id);
      try { return await this.gh(["run", "view", id, "-R", r, "--log-failed"]); } catch (e) { return `run ${id}: ${(e as Error).message}`; }
    };
    // The newest first, then any run a log points at (one hop: that is where a delegated workflow writes the failure).
    // A run whose log cannot be read (a startup failure has none) is skipped, not fatal.
    for (const run of runs.slice(0, 4)) {
      const text = await read(String(run.databaseId));
      if (text.trim() && !/^run \d+: /.test(text)) parts.push(`== run ${run.databaseId} (${run.workflowName ?? "workflow"}, ${run.conclusion ?? "?"})\n${text}`);
    }
    const pointed = new Set<string>();
    for (const p of parts) {
      for (const m of p.matchAll(/gh run rerun (\d+)|\/runs\/(\d+)/g)) pointed.add(m[1] ?? m[2]);
    }
    for (const id of pointed) {
      if (seen.has(id)) continue;
      const text = await read(id);
      if (text.trim()) parts.push(`== run ${id} (the run the failed one points at)\n${text}`);
    }
    return parts.join("\n\n") || "no failed job in the last runs";
  }
  async repoFile(repo: string, path: string, ref: string) {
    return this.gh(["api", "-H", "Accept: application/vnd.github.raw+json", `repos/${checkRepo(repo)}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`]);
  }
  async postReview(repo: string, n: number, body: string, event: "approve" | "request_changes" | "comment") {
    await this.gh(["pr", "review", String(n), "-R", checkRepo(repo), `--${event.replace("_", "-")}`, "--body", body]);
  }
}

/** Parse the first JSON value in `text`, ignoring anything after it (a line of notice, a second record). */
export function parseFirstJson(text: string, what = "output"): any {
  const t = text.replace(/^\uFEFF/, "").trimStart();
  try { return JSON.parse(t); } catch { /* fall through to the tolerant scan */ }
  const start = t.search(/[[{]/);
  if (start < 0) throw new Error(`${what}: no JSON in ${JSON.stringify(text.slice(0, 200))}`);
  const open = t[start], close = open === "{" ? "}" : "]";
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < t.length; i++) {
    const c = t[i];
    if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') { inStr = true; continue; }
    if (c === open) depth++;
    else if (c === close) {
      depth--;
      if (depth === 0) {
        const body = t.slice(start, i + 1);
        try { return JSON.parse(body); } catch (e) { throw new Error(`${what}: the JSON at position ${start} does not parse (${(e as Error).message}); first 200 characters: ${JSON.stringify(body.slice(0, 200))}`); }
      }
    }
  }
  throw new Error(`${what}: the JSON at position ${start} is incomplete; first 200 characters: ${JSON.stringify(t.slice(start, start + 200))}`);
}

/** crates.io, npm and PyPI, by their public JSON endpoints. */
export class HttpRegistry implements PackageRegistry {
  /**
   * The commit a published crate was built from, read from `.cargo_vcs_info.json` inside the `.crate` tarball (a gzip'd
   * tar whose first members are small): the tag has to point at that commit, not merely exist (issue #76).
   */
  async vcsCommit(registry: string, name: string, version: string): Promise<string | undefined> {
    const r = registry.toLowerCase().trim();
    if (!["crates", "crates.io", "cargo", "rust"].includes(r)) return undefined;
    const url = `https://static.crates.io/crates/${encodeURIComponent(name)}/${encodeURIComponent(name)}-${encodeURIComponent(version)}.crate`;
    const res = await fetch(url, { headers: { "user-agent": "agent-swarm" } }).catch(() => undefined);
    if (!res?.ok) return undefined;
    const tar = gunzipSync(Buffer.from(await res.arrayBuffer()));
    // Walk the tar headers until the vcs info file: 512-byte blocks, name at 0, size octal at 124.
    for (let off = 0; off + 512 <= tar.length;) {
      const nameBlock = tar.subarray(off, off + 100).toString("utf8").replace(/\0.*$/, "");
      if (!nameBlock) break;
      const size = parseInt(tar.subarray(off + 124, off + 136).toString("utf8").replace(/\0.*$/, "").trim() || "0", 8) || 0;
      if (nameBlock.endsWith(".cargo_vcs_info.json")) {
        try { return String(JSON.parse(tar.subarray(off + 512, off + 512 + size).toString("utf8"))?.git?.sha1 ?? "").toLowerCase() || undefined; } catch { return undefined; }
      }
      off += 512 + Math.ceil(size / 512) * 512;
    }
    return undefined;
  }

  async published(registry: string, name: string, version: string): Promise<boolean> {
    // The same registry has several names in the wild: an agent that writes "crates.io" (as the site is called) meant
    // crates, and the lookup used to fail silently for six steps on 2026-12-04 (#37).
    const aliases: Record<string, string> = {
      "crates": "crates", "crates.io": "crates", "cargo": "crates", "rust": "crates",
      "npm": "npm", "npmjs": "npm", "npmjs.com": "npm", "node": "npm",
      "pypi": "pypi", "python": "pypi", "pip": "pypi",
    };
    const urls: Record<string, string> = {
      crates: `https://crates.io/api/v1/crates/${encodeURIComponent(name)}/${encodeURIComponent(version)}`,
      npm: `https://registry.npmjs.org/${encodeURIComponent(name)}/${encodeURIComponent(version)}`,
      pypi: `https://pypi.org/pypi/${encodeURIComponent(name)}/${encodeURIComponent(version)}/json`,
    };
    const url = urls[aliases[registry.toLowerCase().trim()] ?? ""];
    if (!url) throw new Error(`unsupported registry: ${registry} (known: crates, npm, pypi and their aliases)`);
    const r = await fetch(url, { headers: { "user-agent": "agent-swarm" } });
    return r.ok;
  }

  /**
   * The published versions of a package with their publish times (#195): crates.io's crate document, npm's packument and
   * PyPI's JSON. `maxVersion` is the registry's latest (crates max_version, npm dist-tags.latest, PyPI info.version).
   */
  async versions(registry: string, name: string): Promise<{ maxVersion?: string; versions: Array<{ version: string; publishedAt?: string; yanked?: boolean }> }> {
    const aliases: Record<string, string> = {
      "crates": "crates", "crates.io": "crates", "cargo": "crates", "rust": "crates",
      "npm": "npm", "npmjs": "npm", "npmjs.com": "npm", "node": "npm",
      "pypi": "pypi", "python": "pypi", "pip": "pypi",
    };
    const reg = aliases[registry.toLowerCase().trim()];
    const get = async (url: string, what: string): Promise<any> => {
      const r = await fetch(url, { headers: { "user-agent": "agent-swarm" } });
      if (!r.ok) throw new Error(`${what} ${name}: HTTP ${r.status} from ${url}`);
      return r.json();
    };
    if (reg === "crates") {
      const j = await get(`https://crates.io/api/v1/crates/${encodeURIComponent(name)}`, "crates.io");
      return {
        ...(j?.crate?.max_version ? { maxVersion: String(j.crate.max_version) } : {}),
        versions: (Array.isArray(j?.versions) ? j.versions : []).map((v: any) => ({ version: String(v.num), ...(v.created_at ? { publishedAt: String(v.created_at) } : {}), ...(v.yanked ? { yanked: true } : {}) })),
      };
    }
    if (reg === "npm") {
      const j = await get(`https://registry.npmjs.org/${encodeURIComponent(name)}`, "npm");
      const time = (j?.time ?? {}) as Record<string, string>;
      return {
        ...(j?.["dist-tags"]?.latest ? { maxVersion: String(j["dist-tags"].latest) } : {}),
        versions: Object.keys(j?.versions ?? {}).map((v) => ({ version: v, ...(time[v] ? { publishedAt: time[v] } : {}) })),
      };
    }
    if (reg === "pypi") {
      const j = await get(`https://pypi.org/pypi/${encodeURIComponent(name)}/json`, "PyPI");
      const releases = (j?.releases ?? {}) as Record<string, Array<{ upload_time_iso_8601?: string }>>;
      return {
        ...(j?.info?.version ? { maxVersion: String(j.info.version) } : {}),
        versions: Object.keys(releases).map((v) => {
          const at = releases[v]?.[0]?.upload_time_iso_8601;
          return { version: v, ...(at ? { publishedAt: at } : {}) };
        }),
      };
    }
    throw new Error(`unsupported registry: ${registry} (known: crates, npm, pypi and their aliases)`);
  }
}

/**
 * Where in the program a GitHub call came from: the first stack frame that is not this file, as `dir/name` (for example
 * `ledger/checks`, `gates/patrol`, `tools/index`). With no frame to read it is `unknown`; the log is a diagnosis, not a
 * contract, so a wrong label must never break a call.
 */
export function callerSite(): string {
  const stack = new Error().stack ?? "";
  for (const line of stack.split("\n").slice(1)) {
    const m = /(?:at [^(]*\()?([^()\s]+\.(?:ts|js)):\d+:\d+/.exec(line);
    if (!m) continue;
    const file = m[1];
    if (/[/\\]github\.(ts|js)$/.test(file)) continue;
    const parts = file.split(/[/\\]/).filter(Boolean);
    const name = parts[parts.length - 1].replace(/\.(ts|js)$/, "");
    const dir = parts[parts.length - 2];
    return name === "index" && dir ? dir : dir && dir !== "src" && dir !== "dist" ? `${dir}/${name}` : name;
  }
  return "unknown";
}
