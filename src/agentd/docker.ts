import type { Run } from "./tmux.js";
import type { WorkerKind } from "./workers.js";

/**
 * #164: a worker as its own container. One container per **task** (the runner lives inside it for the whole job, so a
 * conversation's turns still resume), the slot and everything it builds mounted at the host's own absolute paths (kache's
 * daemon deletes a `target/` whose workspace path it does not recognise, and the client only hits the cache when the paths
 * match), and no credential copied between hosts: the host's directories are mounted read-only or read-write as the CLI needs.
 *
 * The terminal output is read with `docker logs`, the closest thing to `tmux capture-pane`; `tmux` inside the container would
 * add a second server and its socket to the state, and the log is what `agentd tail` already reads for a dead worker.
 */
export interface DockerSpec {
  image: string;
  /** host:container[:ro], the slot's own directory added by the caller at the same absolute path */
  mounts?: string[];
  cpus?: string;
  memory?: string;
  /** The container's name: the slot name, so the same name addresses the worker in every command. */
  name: string;
  /** The command line: the same the tmux launcher runs. */
  command: string[];
  /** The directory the command runs in (mounted at the same path). */
  cwd: string;
  env?: Record<string, string>;
}

/** `docker run` arguments for a spec: deterministic order, so a test can read them. */
export function dockerRunArgs(s: DockerSpec): string[] {
  const args = ["run", "-d", "--init", "--name", s.name];
  // The slot is always there, at its host path; `--workdir` is the same absolute path.
  if (!s.mounts?.some((m) => m.split(":")[1] === s.cwd)) args.push("-v", `${s.cwd}:${s.cwd}`);
  for (const m of s.mounts ?? []) args.push("-v", m);
  if (s.cpus) args.push("--cpus", s.cpus);
  if (s.memory) args.push("--memory", s.memory);
  args.push("-w", s.cwd);
  for (const [k, v] of Object.entries(s.env ?? {}).sort(([a], [b]) => a.localeCompare(b))) args.push("-e", `${k}=${v}`);
  args.push(s.image, ...s.command);
  return args;
}

export class Docker {
  constructor(private exec: Run) {}

  /** Start a detached container; returns the container id docker prints. */
  async run(s: DockerSpec): Promise<string> {
    const r = await this.exec("docker", dockerRunArgs(s));
    if (r.code !== 0) throw new Error(`docker run failed (${r.code}): ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
    return r.stdout.trim();
  }

  /** Whether a container with this name exists (running or not). */
  async exists(name: string): Promise<boolean> {
    const r = await this.exec("docker", ["inspect", "-f", "{{.State.Status}}", name]);
    return r.code === 0;
  }

  /** Running means the worker may still be working; `exited` carries the code. */
  async state(name: string): Promise<{ status: string; exit?: number } | undefined> {
    const r = await this.exec("docker", ["inspect", "-f", "{{.State.Status}}|{{.State.ExitCode}}", name]);
    if (r.code !== 0) return undefined;
    const [status, code] = r.stdout.trim().split("|");
    return { status: status ?? "unknown", ...(code !== undefined && code !== "" ? { exit: Number(code) } : {}) };
  }

  async logs(name: string, lines: number): Promise<string> {
    const r = await this.exec("docker", ["logs", "--tail", String(lines), name]);
    return `${r.stdout}${r.stderr}`;
  }

  /** Stop and remove; the slot's files stay on the host (they are mounts, not the container's own). */
  async stop(name: string): Promise<void> {
    await this.exec("docker", ["stop", "--time", "10", name]);
    await this.exec("docker", ["rm", "-f", name]);
  }
}

/** The mounts a docker kind gets: the kind's own, plus the same absolute paths the worker needs on every host. */
export function mountsFor(kind: WorkerKind, slotDir: string): string[] {
  const out = [`${slotDir}:${slotDir}`, ...(kind.mounts ?? [])];
  return [...new Set(out)];
}
