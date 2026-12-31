import { LoadedConfig } from "../config.js";
import { GithubApi, GithubMerger, GithubReader, GithubWriter, PackageRegistry } from "../github.js";
import { Ledger } from "../ledger/ledger.js";
import { MatrixPort } from "../matrix/types.js";
import { ThreadLog } from "../matrix/threadlog.js";
import { Memory } from "../memory.js";
import { ScheduleBook } from "../agent-schedules.js";
import { RequestBook } from "../worker-requests.js";
import { SendGuard } from "../chatter.js";
import { Clock } from "../util.js";

export interface WorkerPort {
  /** `slot` absent: the dispatcher chooses the first free slot of the kind and names it in the answer (#134). */
  spawn(a: { kind: string; slot?: string; repos?: string[]; approval?: string; lead?: string; step?: string; brief?: string }): Promise<string>;
  /** Free slots per kind and this agent's own occupancy, when the port can say (#132). */
  capacity?(): Promise<{ capacity: Record<string, number>; occupancy: { running: number; target?: number } }>;
  list(): Promise<string>;
  tail(a: { name: string; lines?: number }): Promise<string>;
  send(a: { name: string; text: string }): Promise<string>;
  kill(a: { name: string }): Promise<string>;
}

export interface SubagentStarter {
  /** `repos`: when given, the only repositories the subagent's tools may name (a lead's own); absent: the whole project. */
  start(a: { role: string; task: string; repo?: string; pr?: number; thread?: string; parentRun: string; repos?: string[]; model?: string; onDone?: (r: { ok: boolean; cost: number }) => void }): Promise<string>;
}

/** A declared tool whose backing feature has not landed. A typed refusal, so nothing mistakes it for success. */
export class NotAvailableYet extends Error {
  readonly code = "not_available_yet";
  constructor(readonly tool: string, reason: string) {
    super(`not available yet: ${tool}: ${reason}`);
  }
}

/** What the tools every role shares need. */
export interface SharedContext {
  cfg: LoadedConfig;
  /** Tool calls made in this run so far: a message that only announces a check is refused while it is 0 (see SendGuard). */
  toolCalls?: () => number;
  /** The lead's work room, when the context is a lead's (the schedule tools tell the owner there). */
  workRoom?: string;
  memory: Memory;
  /** #308: the agent's state directory (where the matrix_read seen ids are kept). */
  stateDir?: string;
  matrix: MatrixPort;
  threadLog: ThreadLog;
  clock: Clock;
  runId: string;
  /** The thread this run owns, if it has one. */
  thread?: string;
  /** The room that thread lives in. A lead replies there and nowhere else. */
  replyRoom?: string;
  /** The DM this run came from, if it came from one: where the owner is told of schedule and script changes (else #sir). */
  dmRoom?: string;
  /** True when a colleague's message (a lead) woke this run: its answer stays in that message's thread. */
  colleagueThread?: boolean;
  /** The room the wake came from: a thread root means nothing in another room. */
  wokenRoom?: string;
  /** True when the message that woke this run was itself a thread reply: the answer belongs in that thread. */
  inThread?: boolean;
  /** #188: one JSON line per merge attempt, written by the lead to the project state dir (outside every slot). */
  auditMerge?: (line: Record<string, unknown>) => void;
  /** #195: crates.io / npm / PyPI, read by package_status, the publish checks and the owner-message check. */
  packages?: PackageRegistry;
  /** The lane of the run (`dispatch` for the dispatch lane): only there may a worker start or a request be answered. */
  lane?: string;
  /** This agent's own schedules and scripts. Absent: the schedule tools say they are not available. */
  schedules?: ScheduleBook;
  /** The program's rules against chatter (a repeated message, an acknowledgement to a colleague). Absent: no such rule applies. */
  guard?: SendGuard;
  /** Called by matrix_send when the owner's room (superagent) or the asker's thread (lead) was written to. */
  /** The owner was answered: the run's answer guarantee is met. */
  onOwnerReply: () => void;
  /** The owner was told what is coming, not given the answer: the run may work now, but the answer is still owed. */
  onOwnerAck?: () => void;
}

/** What a lead may read and write on GitHub: metadata, comments and labels, issues and PRs, tags and releases. No review, no merge, no diff here. */
export type LeadGithub = Pick<GithubApi, "contributorClass" | "pr" | "issue" | "listOpen" | "comment" | "addLabel" | "assign" | "isOutsideContributor" | "approveRun" | "prEvents" | "commitDate" | "prChecks" | "issueComments" | "releaseGet" | "releasesList" | "protection" | "rerunFailed" | "commitStatuses" | "compare" | "commitParents" | "tagCommit" | "rulesets" | "defaultBranch"> & GithubWriter;
/**
 * The narrowed GitHub client a lead's tools get: reads, comments, labels, issues, PRs, tags and releases; no review, no
 * merge. It is built here rather than inline in the lead so its surface can be tested: two tool bugs (#208 repoFile,
 * #215 compare/commitParents) were readers missing from an inline literal that no test saw.
 */
export function leadGithub(gh: GithubApi & GithubReader & GithubWriter & GithubMerger): LeadGithub {
  return {
    pr: (r, n) => gh.pr(r, n),
    issue: (r, n, options) => gh.issue(r, n, options),
    listOpen: (r) => gh.listOpen(r),
    comment: (r, n, b) => gh.comment(r, n, b),
    addLabel: (r, n, l) => gh.addLabel(r, n, l),
    removeLabel: (r, n, l) => gh.removeLabel(r, n, l),
    createIssue: (r, a) => gh.createIssue(r, a),
    createPr: (r, a) => gh.createPr(r, a),
    markReady: (r, n) => gh.markReady(r, n),
    protection: (r) => (gh.protection ? gh.protection(r) : Promise.reject(new Error("this program cannot read branch protection"))),
    rerunFailed: (r, n) => (gh.rerunFailed ? gh.rerunFailed(r, n) : Promise.reject(new Error("this program cannot re-run checks"))),
    assign: (r, n, l) => (gh.assign ? gh.assign(r, n, l) : Promise.reject(new Error("this program cannot assign issues"))),
    edit: (r, k, n, a) => gh.edit(r, k, n, a),
    close: (r, k, n, a) => gh.close(r, k, n, a),
    reopen: (r, k, n) => gh.reopen(r, k, n),
    createTag: (r, t, s) => gh.createTag(r, t, s),
    createRelease: (r, t, a) => gh.createRelease(r, t, a),
    tagCommit: (r, t) => ((gh as any).tagCommit ? (gh as any).tagCommit(r, t) : Promise.resolve(undefined)),
    compare: (r, base, head) => (gh.compare ? gh.compare(r, base, head) : Promise.reject(new Error("this program cannot read commits and diffs from GitHub"))),
    commitParents: (r, ref) => (gh.commitParents ? gh.commitParents(r, ref) : Promise.reject(new Error("this program cannot read commits and diffs from GitHub"))),
    defaultBranch: (r: string) => (gh.defaultBranch ? gh.defaultBranch(r) : Promise.resolve("")),
    isOutsideContributor: (r, l) => gh.isOutsideContributor?.(r, l) ?? Promise.resolve(false),
    contributorClass: (r, l) => gh.contributorClass?.(r, l) ?? Promise.resolve({ class: "unreadable" as const, login: l, repo: r, evidence: "this program cannot read memberships" }),
    approveRun: (r, id) => gh.approveRun?.(r, id) ?? Promise.reject(new Error("this program cannot approve runs")),
    prEvents: (r, n) => gh.prEvents?.(r, n) ?? Promise.resolve([]),
    commitDate: (r, sha) => gh.commitDate?.(r, sha) ?? Promise.resolve(""),
    prChecks: (r, ref) => gh.prChecks?.(r, ref) ?? Promise.resolve([]),
    // A required context can be a **commit status** rather than a check run (tensor4all-rs' `verdict at head` is one).
    // Without this the lead's merge gate read the head as "absent" while GitHub showed successes (#111, #120).
    commitStatuses: (r, ref) => gh.commitStatuses?.(r, ref) ?? Promise.resolve([]),
    // #226: the rulesets are what the branch policy may enforce; a read that fails names its error.
    rulesets: (r) => (gh as any).rulesets?.(r) ?? Promise.resolve({ repo: r, error: "this program cannot read rulesets", rulesets: [] }),
    issueComments: (r, n) => gh.issueComments?.(r, n) ?? Promise.resolve([]),
    releaseGet: (r, t) => gh.releaseGet?.(r, t) ?? Promise.resolve(undefined),
    releasesList: (r, n) => gh.releasesList?.(r, n) ?? Promise.resolve([]),
  } as LeadGithub;
}

/** The subagents' readers, as a lead gets them. No `postReview`: a lead has no way to record a verdict. */
export type LeadReader = Pick<GithubReader, "prDiff" | "prDiscussion" | "ciLogs" | "repoFile">;

/** `pr_merge`: own repository, then GitHub's rules decide. Wired by the merge part (item 3). */
export interface MergePort {
  /** `head`: the head the gate checked; the merge is refused when the PR has moved on. `method`: #325, the chosen merge method. */
  merge(a: { repo: string; pr: number; head?: string; method?: "squash" | "merge" | "rebase" }): Promise<string>;
}

/**
 * Everything a lead's tools may touch: its own ledger and memory, the readers, and GitHub's comment and label
 * calls. No worker port (a lead cannot start a worker), no verdict recording, no shell. A tool cannot reach what
 * the context does not hold. The superagent's memory is not here: `memory` is the lead's own.
 */
export interface LeadContext extends SharedContext {
  /** `lead:<name>`: who the ledger records as the actor. */
  actor: string;
  ledger: Ledger;
  gh: LeadGithub;
  reader: LeadReader;
  /** Repositories it is responsible for: it may read, comment, label and (later) merge here. */
  repos: string[];
  /** Repositories it depends on: it may read them and nothing else. */
  upstream: string[];
  subagents: SubagentStarter;
  scratchDir: string;
  /** The superagent's Matrix id, whom `worker_request` mentions. Default: the project's `matrix.account_id`. */
  superagentId?: string;
  /** The lead's own work room (`#sir-lead-<name>`): where it asks for workers and reports to the superagent. The owner is not there. */
  workRoom?: string;
  /** Whether a worker still runs (the lead's program reads the dispatcher's table, cached ten seconds). */
  workerAlive?: (name: string) => Promise<boolean>;
  /** A lead's own workers: read the list, look at one, end one. No start. */
  /** The lead's workers as records, with the step each carries (`lead_workers`): a stale binding is visible here (#45). */
  workerRecords?: () => Promise<Array<{ name: string; kind: string; state: string; machine: string; step?: string }>>;
  workerPort?: { list(): Promise<string>; tail?(a: { name: string; lines?: number }): Promise<string>; kill?(a: { name: string }): Promise<string> };
  /** Absent until the merge part lands: the tool then answers with a typed "not available yet". */
  merges?: MergePort;
}

/** Everything a superagent tool may touch. A run gets one; nothing else is reachable from a tool. */
export interface ToolContext extends SharedContext {
  ledger: Ledger;
  gh: GithubApi;
  subagents: SubagentStarter;
  workers?: WorkerPort;
  /** The queue of worker requests; present on the superagent, which answers them in its dispatch lane. */
  requests?: RequestBook;
  /** Wakes the dispatch lane now (the lane, not this run, starts and answers workers). */
  wakeDispatch?: (reason: string) => string;
  /** When the dispatch lane last ran, and how many requests wait: so "wake queued" is distinguishable from "lane ran". */
  dispatchState?: () => { lastRunAt?: string; pending: number };
  scratchDir: string;
}
