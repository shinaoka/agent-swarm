import { LoadedConfig } from "../config.js";
import { GithubApi } from "../github.js";
import { Ledger } from "../ledger/ledger.js";
import { MatrixPort } from "../matrix/types.js";
import { ThreadLog } from "../matrix/threadlog.js";
import { Memory } from "../memory.js";
import { Clock } from "../util.js";

export interface WorkerPort {
  spawn(a: { kind: string; name: string; cwd?: string; approval?: string }): Promise<string>;
  list(): Promise<string>;
  tail(a: { name: string; lines?: number }): Promise<string>;
  send(a: { name: string; text: string }): Promise<string>;
  kill(a: { name: string }): Promise<string>;
}

export interface SubagentStarter {
  start(a: { role: string; task: string; repo?: string; pr?: number; thread?: string; parentRun: string }): Promise<string>;
}

/** The read-only slice of GitHub an advisor gets: no comment, no label, no review. */
export type GithubRead = Pick<GithubApi, "pr" | "issue" | "listOpen">;

/**
 * Everything an advisor's tools may touch. It has no ledger, no subagent starter, no workers and no scratch
 * directory: a tool cannot reach what the context does not hold. `memory` is the advisor's own.
 */
export interface AdvisorContext {
  cfg: LoadedConfig;
  memory: Memory;
  gh: GithubRead;
  /** File contents, for `repo_read`. */
  repoFile: (repo: string, path: string, ref: string) => Promise<string>;
  /** Repositories the tools may name; the superagent's tools use the project's, an advisor's its own. */
  repos: string[];
  matrix: MatrixPort;
  threadLog: ThreadLog;
  clock: Clock;
  runId: string;
  /** The thread this run owns, if it has one. */
  thread?: string;
  /** The room that thread lives in. An advisor replies there and nowhere else. */
  replyRoom?: string;
  /** Called by matrix_send when the owner's room (superagent) or the asker's thread (advisor) was written to. */
  onOwnerReply: () => void;
}

/** Everything a superagent tool may touch. A run gets one; nothing else is reachable from a tool. */
export interface ToolContext extends Omit<AdvisorContext, "gh" | "repoFile" | "repos" | "replyRoom"> {
  ledger: Ledger;
  gh: GithubApi;
  subagents: SubagentStarter;
  workers?: WorkerPort;
  scratchDir: string;
}
