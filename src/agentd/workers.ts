import { parse } from "smol-toml";
import { homedir } from "node:os";
import { join } from "node:path";
import { COMMANDS, NAME_RE } from "./args.js";

/** What a kind means: the command to run, its environment, and where it starts. */
export interface WorkerKind {
  command: string[];
  env: Record<string, string>;
  /** Working directory policy; `~` and `{name}` are expanded. Absent: the home directory. `spawn --cwd` overrides it. */
  cwd?: string;
  /**
   * #164: how the worker's process tree is owned. `tmux` (the default) is the existing one-session-per-worker; `docker` runs
   * the same command in a per-task container, so a kill of one worker's tree cannot take the host's others with it.
   */
  runtime?: "tmux" | "docker";
  /** docker: the worker image (private; it carries the CLIs at pinned versions). */
  image?: string;
  /** docker: extra mounts, `host:container[:ro]`. The slot's own directory is mounted at the same absolute path always. */
  mounts?: string[];
  /** docker: cpu and memory limits for the container. */
  cpus?: string;
  memory?: string;
}

export type Workers = Record<string, WorkerKind>;

export class WorkersError extends Error {}

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function expandHome(p: string, home = homedir()): string {
  return p === "~" ? home : p.startsWith("~/") ? join(home, p.slice(2)) : p;
}

/** An env value with `{name}` and a leading `~` expanded, as `cwd` is. */
export function expandEnv(env: Record<string, string>, name: string, home = homedir()): Record<string, string> {
  return Object.fromEntries(Object.entries(env).map(([k, v]) => [k, expandHome(v.replaceAll("{name}", name), home)]));
}

/**
 * workers.toml:
 *
 *   [kind.claude]
 *   command = ["claude", "--flag"]      # argv, never a shell string; first element non-empty
 *   cwd     = "~/work/koushi/{name}"    # optional policy
 *   [kind.claude.env]                   # optional
 *   KEY = "value"
 */
export function parseWorkers(text: string): Workers {
  let doc: Record<string, unknown>;
  try {
    doc = parse(text) as Record<string, unknown>;
  } catch (e) {
    throw new WorkersError(`workers.toml: ${(e as Error).message}`);
  }
  for (const k of Object.keys(doc)) if (k !== "kind") throw new WorkersError(`workers.toml: unknown top-level key ${JSON.stringify(k)}`);
  const kinds = doc.kind;
  if (kinds === undefined) return {};
  if (typeof kinds !== "object" || kinds === null || Array.isArray(kinds)) throw new WorkersError("workers.toml: [kind] must be a table of kinds");
  const out: Workers = {};
  const seen = new Map<string, string>();
  for (const [kind, raw] of Object.entries(kinds)) {
    const at = `kind.${kind}`;
    if (!NAME_RE.test(kind)) throw new WorkersError(`${at}: a kind is named ${NAME_RE}`);
    if ((COMMANDS as readonly string[]).includes(kind)) throw new WorkersError(`${at}: a kind may not be named like an agentd command (${kind})`);
    const lower = kind.toLowerCase();
    if (seen.has(lower)) throw new WorkersError(`${at}: shadows ${seen.get(lower)}`);
    seen.set(lower, kind);
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new WorkersError(`${at}: must be a table`);
    const t = raw as Record<string, unknown>;
    for (const key of Object.keys(t)) if (!["command", "env", "cwd", "runtime", "image", "mounts", "cpus", "memory", "docker_env"].includes(key)) throw new WorkersError(`${at}: unknown key ${JSON.stringify(key)}`);
    const command = t.command;
    if (!Array.isArray(command) || command.length === 0) throw new WorkersError(`${at}: command must be a non-empty array of strings`);
    if (!command.every((c) => typeof c === "string" && !c.includes("\0"))) throw new WorkersError(`${at}: command must be an array of strings`);
    if (command[0].trim() === "") throw new WorkersError(`${at}: command is empty (its first element is blank)`);
    const env: Record<string, string> = {};
    if (t.env !== undefined) {
      if (typeof t.env !== "object" || t.env === null || Array.isArray(t.env)) throw new WorkersError(`${at}.env: must be a table`);
      for (const [k, v] of Object.entries(t.env)) {
        if (!ENV_KEY.test(k)) throw new WorkersError(`${at}.env: bad variable name ${JSON.stringify(k)}`);
        if (typeof v !== "string" || v.includes("\0")) throw new WorkersError(`${at}.env.${k}: must be a string`);
        env[k] = v;
      }
    }
    let cwd: string | undefined;
    if (t.cwd !== undefined) {
      if (typeof t.cwd !== "string" || !(t.cwd.startsWith("/") || t.cwd === "~" || t.cwd.startsWith("~/"))) throw new WorkersError(`${at}.cwd: must be absolute or start with ~/`);
      cwd = t.cwd;
    }
    // #164: the runtime and, for docker, the image, the extra mounts and the limits. A docker kind without an image is a
    // configuration error: a container without its CLIs cannot run the command.
    const runtime = t.runtime === undefined ? "tmux" : t.runtime;
    if (runtime !== "tmux" && runtime !== "docker") throw new WorkersError(`${at}.runtime: must be tmux or docker`);
    const image = t.image === undefined ? undefined : t.image;
    if (runtime === "docker" && (typeof image !== "string" || !image.trim())) throw new WorkersError(`${at}.image: a docker kind needs the worker image`);
    if (image !== undefined && typeof image !== "string") throw new WorkersError(`${at}.image: must be a string`);
    const mounts = t.mounts === undefined ? undefined : t.mounts;
    if (mounts !== undefined && (!Array.isArray(mounts) || mounts.some((m) => typeof m !== "string" || !m.includes(":")))) throw new WorkersError(`${at}.mounts: a list of host:container[:ro]`);
    for (const k of ["cpus", "memory"] as const) if (t[k] !== undefined && typeof t[k] !== "string") throw new WorkersError(`${at}.${k}: must be a string (for example "4" / "16g")`);
    out[kind] = {
      command: command as string[], env, ...(cwd !== undefined ? { cwd } : {}),
      ...(runtime !== "tmux" ? { runtime } : {}),
      ...(typeof image === "string" ? { image } : {}),
      ...(Array.isArray(mounts) ? { mounts: mounts as string[] } : {}),
      ...(typeof t.cpus === "string" ? { cpus: t.cpus } : {}),
      ...(typeof t.memory === "string" ? { memory: t.memory } : {}),
    };
  }
  return out;
}
