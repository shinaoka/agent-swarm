import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseCommand, USAGE, UsageError, type Command } from "./args.js";
import { Agentd, Refused, tmuxConfPath } from "./agentd.js";
import { DiskRecord } from "./record.js";
import { Rejected, sshCommand } from "./serve.js";
import { execRun, Tmux, type Run } from "./tmux.js";
import { Docker } from "./docker.js";
import { parseWorkers, WorkersError, type Workers } from "./workers.js";

export interface Result { code: number; stdout: string; stderr: string }

export interface MainDeps {
  /** Runs tmux. Tests replace it. */
  run?: Run;
  /** Replaces reading workers.toml. */
  workers?: () => Workers;
  /** Replaces git in `prepare`. */
  git?: import("./prepare.js").Git;
  /** Standard input, read only when the command takes its input from it (`prepare --runner-config-stdin`). Tests replace it. */
  stdin?: () => string;
}

/** $AGENTD_TMUX_SOCKET names the tmux server (`tmux -L`), default `agentd`: a test or a second set of workers uses another. */
/** $AGENTD_STATE or ~/.local/state/agentd */
export const stateDir = (env: NodeJS.ProcessEnv) => env.AGENTD_STATE || join(env.HOME || homedir(), ".local/state/agentd");
/** $AGENTD_CONFIG or ~/.config/agentd/workers.toml */
export const workersPath = (env: NodeJS.ProcessEnv) => env.AGENTD_CONFIG || join(env.HOME || homedir(), ".config/agentd/workers.toml");

/** Exit codes: 0 done, 1 usage, 2 refused, 3 failed (tmux, disk, config). */
export async function main(argv: string[], env: NodeJS.ProcessEnv, deps: MainDeps = {}): Promise<Result> {
  const fail = (code: number, msg: string): Result => ({ code, stdout: "", stderr: `agentd: ${msg}\n` });
  let c: Command;
  try {
    c = parseCommand(argv);
    // The one command line a restricted key can name is what SSH_ORIGINAL_COMMAND says, never the program's own arguments.
    if (c.cmd === "serve-ssh") { c = sshCommand(env.SSH_ORIGINAL_COMMAND); }
  } catch (e) {
    if (e instanceof Rejected) return fail(2, e.message);
    if (e instanceof UsageError) return { code: 1, stdout: "", stderr: `agentd: ${e.message}\n${USAGE}\n` };
    throw e;
  }
  const state = stateDir(env);
  const workers = deps.workers ?? (() => {
    const p = workersPath(env);
    let text: string;
    try { text = readFileSync(p, "utf8"); } catch (e) { throw new WorkersError(`cannot read ${p}: ${(e as Error).message}`); }
    return parseWorkers(text);
  });
  // #164: the docker runtime is always available as a CLI; a kind that declares `runtime = "docker"` uses it.
  const a = new Agentd({ tmux: new Tmux(deps.run ?? execRun, tmuxConfPath(state), env.AGENTD_TMUX_SOCKET || undefined), docker: new Docker(deps.run ?? execRun), record: new DiskRecord(state), workers, stateDir: state, home: env.HOME, ...(env.AGENTD_GIT_BASE ? { gitBase: env.AGENTD_GIT_BASE } : {}), ...(deps.git ? { git: deps.git } : {}) });
  try {
    const stdin = (c.cmd === "prepare" && c.runnerStdin) || c.cmd === "tokens" ? (deps.stdin ?? (() => readFileSync(0, "utf8")))() : undefined;
    return { code: 0, stdout: await a.execute(c, { stdin }), stderr: "" };
  } catch (e) {
    return fail(e instanceof Refused ? 2 : 3, (e as Error).message);
  }
}
