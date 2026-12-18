import { LoadedConfig } from "../config.js";
import { GithubApi, GithubReader, GithubWriter, PackageRegistry } from "../github.js";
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
  start(a: { role: string; task: string; repo?: string; pr?: number; thread?: string; parentRun: string; repos?: string[] }): Promise<string>;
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
export type LeadGithub = Pick<GithubApi, "contributorClass" | "pr" | "issue" | "listOpen" | "comment" | "addLabel" | "assign" | "isOutsideContributor" | "approveRun" | "prEvents" | "commitDate" | "prChecks" | "issueComments" | "releaseGet" | "releasesList" | "protection" | "rerunFailed" | "commitStatuses"> & GithubWriter;
/** The subagents' readers, as a lead gets them. No `postReview`: a lead has no way to record a verdict. */
export type LeadReader = Pick<GithubReader, "prDiff" | "prDiscussion" | "ciLogs" | "repoFile">;

/** `pr_merge`: own repository, then GitHub's rules decide. Wired by the merge part (item 3). */
export interface MergePort {
  merge(a: { repo: string; pr: number }): Promise<string>;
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
