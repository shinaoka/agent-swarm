import { execFile } from "node:child_process";
import { MachineConfig } from "./config.js";
import { requireDispatcher } from "./process.js";

/** Runs a program and returns its stdout; rejects on a non-zero exit or a timeout. Tests replace it: no SSH happens in them. */
export type Exec = (cmd: string, args: string[], opts: { timeoutMs: number; /** Written to the program's standard input, which is then closed. */ stdin?: string }) => Promise<string>;

export const execFileText: Exec = (cmd, args, { timeoutMs, stdin }) =>
  new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) =>
      err ? reject(new Error(String(stderr || err.message).trim().slice(0, 300))) : resolve(stdout),
    );
    // A program that exits without reading its input is reported through its exit, not as an asynchronous EPIPE.
    child.stdin?.on("error", () => {});
    child.stdin?.end(stdin ?? "");
  });

export interface AgentdEntry {
  name: string;
  kind: string;
  state: string;
}

export interface PrepareArgs { slot: string; repos: string[]; facts?: string; job?: string; /** The step this job serves (#224): the slot's `gh` refuses a second PR for it. */ step?: string; /** The runner's configuration (JSON text, it holds the slot's token): handed to `agentd prepare` on its standard input, never in an argument or a file, so it reaches a machine over SSH too. */ runner?: string }
/** What `agentd prepare` prints: see src/agentd/prepare.ts. */
export interface PrepareReport {
  slot: string;
  dir: string;
  job: string;
  archived?: { path: string; previousJob: string; leftovers: Array<{ dir: string; reasons: string[] }> };
  clones: Array<{ repo: string; sha: string }>;
  factsDir: string | null;
  env: Record<string, string>;
}

/** What the dispatcher does to a machine's `agentd`; the only place an SSH key is used. */
export interface AgentdPort {
  spawn(machine: string, a: { kind: string; name: string; cwd?: string }): Promise<void>;
  prepare(machine: string, a: PrepareArgs): Promise<PrepareReport>;
  list(machine: string): Promise<AgentdEntry[]>;
  tail(machine: string, name: string, lines?: number): Promise<string>;
  send(machine: string, name: string, text: string): Promise<void>;
  kill(machine: string, name: string): Promise<void>;
  /** Write GitHub App installation tokens (a JSON object {owner: token}) on that machine (#166). */
  putTokens?(machine: string, tokens: Record<string, string>): Promise<void>;
}

/** POSIX single-quote, for the one string `ssh` hands the remote forced command (`SSH_ORIGINAL_COMMAND`). */
export const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * `agentd` on this machine directly, elsewhere over SSH with the key of that machine's entry. The key restricts
 * what it can run to `agentd serve-ssh`, so the argument list is quoted as one command line for it.
 * `agentd list --json` is the shape this relies on: an array of `{name, kind, state}`, state `running` or other.
 */
export class Agentd implements AgentdPort {
  constructor(private o: { machines: Record<string, MachineConfig>; exec?: Exec; timeoutMs?: number }) {
    requireDispatcher("the agentd client (it holds the SSH keys)");
  }

  private async run(machine: string, args: string[], stdin?: string): Promise<string> {
    const m = this.o.machines[machine];
    if (!m) throw new Error(`unknown machine ${machine}`);
    const exec = this.o.exec ?? execFileText;
    const opts = { timeoutMs: args[0] === "prepare" ? 600_000 : (this.o.timeoutMs ?? 30_000), ...(stdin !== undefined ? { stdin } : {}) };
    if (m.local) return exec("agentd", args, opts);
    return exec("ssh", ["-i", m.key!, "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=10", m.ssh!, args.map(shq).join(" ")], opts);
  }

  async spawn(machine: string, a: { kind: string; name: string; cwd?: string }) {
    await this.run(machine, ["spawn", a.kind, "--name", a.name, ...(a.cwd ? ["--cwd", a.cwd] : [])]);
  }
  async prepare(machine: string, a: PrepareArgs): Promise<PrepareReport> {
    const out = await this.run(machine, ["prepare", a.slot, "--repos", a.repos.join(","), ...(a.facts ? ["--facts", a.facts] : []), ...(a.job ? ["--job", a.job] : []), ...(a.step ? ["--step", a.step] : []), ...(a.runner !== undefined ? ["--runner-config-stdin"] : [])], a.runner);
    const j = JSON.parse(out);
    if (!j || !Array.isArray(j.clones) || typeof j.dir !== "string") throw new Error("agentd prepare: unexpected output");
    return j as PrepareReport;
  }
  async list(machine: string): Promise<AgentdEntry[]> {
    const out = await this.run(machine, ["list", "--json"]);
    const j = JSON.parse(out);
    if (!Array.isArray(j)) throw new Error("agentd list: not an array");
    return j.map((e: any) => ({ name: String(e.name), kind: String(e.kind ?? ""), state: String(e.state ?? "") }));
  }
  tail(machine: string, name: string, lines?: number) {
    return this.run(machine, ["tail", name, ...(lines ? ["--lines", String(lines)] : [])]);
  }
  async send(machine: string, name: string, text: string) { await this.run(machine, ["send", name, text]); }
  async kill(machine: string, name: string) { await this.run(machine, ["kill", name]); }
  async putTokens(machine: string, tokens: Record<string, string>) { await this.run(machine, ["tokens"], JSON.stringify(tokens)); }
}
