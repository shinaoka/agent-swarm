import { LoadedConfig } from "../config.js";
import { GithubApi } from "../github.js";
import { Ledger } from "../ledger/ledger.js";
import { MatrixPort } from "../matrix/types.js";
import { ThreadLog } from "../matrix/threadlog.js";
import { Memory } from "../memory.js";
import { Clock } from "../util.js";

export interface WorkerPort {
  spawn(a: { kind: string; name: string; cwd?: string }): Promise<string>;
  list(): Promise<string>;
  tail(a: { name: string; lines?: number }): Promise<string>;
  send(a: { name: string; text: string }): Promise<string>;
  kill(a: { name: string }): Promise<string>;
}

export interface SubagentStarter {
  start(a: { role: string; task: string; repo?: string; pr?: number; thread?: string; parentRun: string }): Promise<string>;
}

/** Everything a tool may touch. A run gets one; nothing else is reachable from a tool. */
export interface ToolContext {
  cfg: LoadedConfig;
  memory: Memory;
  ledger: Ledger;
  gh: GithubApi;
  matrix: MatrixPort;
  threadLog: ThreadLog;
  subagents: SubagentStarter;
  workers?: WorkerPort;
  clock: Clock;
  runId: string;
  /** The thread this run owns, if it has one. */
  thread?: string;
  scratchDir: string;
  /** Called by matrix_send when the owner's room was written to. */
  onOwnerReply: () => void;
}
