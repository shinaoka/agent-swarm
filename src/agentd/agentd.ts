import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { archiveSlotDir, execGit, prepareSlot, PrepareRefused, type Git } from "./prepare.js";
import type { Command } from "./args.js";
import { DiskRecord } from "./record.js";
import { Tmux, TMUX_CONF, type Pane } from "./tmux.js";
import { Docker, mountsFor } from "./docker.js";
import { expandEnv, expandHome, type Workers } from "./workers.js";

/** Exit 2: the request is understood and refused. */
export class Refused extends Error {}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The shell command a worker's tmux session runs: wait for the log pipe to be in place, run the command, write its
 * exit code to disk, and exit with it (the pane stays, because remain-on-exit is on, so the screen can still be read).
 */
/**
 * #230: the variables a worker may inherit from the host at all. The dispatcher's environment holds AS_TOKEN, HS_TOKEN,
 * GH_APP_PRIVATE_KEY_PATH and every provider key; a worker needs none of them, and `env` in a slot printed them (#230).
 * Everything else a kind needs comes from workers.toml's `[kind.x.env]` and the slot's `env.json`, and `env -i` starts the
 * command from an empty environment, so the tmux server's global environment cannot leak either.
 */
export const WORKER_ENV_ALLOW = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR", "TERM", "TERM_PROGRAM", "SSH_AUTH_SOCK"];

/** The base environment of a worker: only the allowlisted variables, then the kind's and the slot's own. */
export function workerEnv(kindEnv: Record<string, string>, slotEnv: Record<string, string>, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of WORKER_ENV_ALLOW) { const v = source[k]; if (typeof v === "string" && v !== "") out[k] = v; }
  return { ...out, ...kindEnv, ...slotEnv };
}

export function wrapperScript(argv: string[], env: Record<string, string>, ready: string, exitFile: string): string {
  // `env -i` plus the allowlisted set: nothing else from the host or the tmux server reaches the worker (#230).
  const envPart = `env -i ${Object.entries(env).map(([k, v]) => shq(`${k}=${v}`)).join(" ")} `.trimEnd() + " ";
  return [
    `i=0; while [ ! -e ${shq(ready)} ] && [ "$i" -lt 100 ]; do sleep 0.1; i=$((i+1)); done`,
    `${envPart}${argv.map(shq).join(" ")}`,
    `c=$?; printf '%s\\n' "$c" > ${shq(exitFile)}; exit "$c"`,
  ].join("; ");
}

export interface Deps {
  tmux: Tmux;
  /** #164: the docker runtime, for kinds that declare `runtime = "docker"`. Absent: such a kind is refused. */
  docker?: Docker;
  record: DiskRecord;
  workers: () => Workers;
  stateDir: string;
  home?: string;
  /** Runs git for `prepare`. Tests replace it. */
  git?: Git;
  /** Replaces `https://github.com/` as the place repositories come from the first time. */
  gitBase?: string;
  now?: () => Date;
}

export const tmuxConfPath = (stateDir: string) => join(stateDir, "tmux.conf");

const fmtTime = (epoch: number) => (epoch ? new Date(epoch * 1000).toISOString().replace(/\.\d+Z$/, "Z") : "-");

export class Agentd {
  constructor(private d: Deps) {}

  /** Runs one parsed command and returns what to print. Throws Refused (exit 2) or any other Error (exit 3). */
  async execute(c: Command, input: { stdin?: string } = {}): Promise<string> {
    switch (c.cmd) {
      case "spawn": return this.spawn(c.kind, c.name, c.cwd);
      case "list": return this.list(c.json);
      case "tail": return this.tail(c.name, c.lines);
      case "send": return this.send(c.name, c.text);
      case "kill": return this.kill(c.name);
      case "prepare": return this.prepare(c, input.stdin);
      case "tokens": return this.putTokens(input.stdin ?? "");
      case "check": return `ok: ${Object.keys(this.d.workers()).join(", ") || "(no kinds)"}\n`;
      case "serve-ssh": throw new Error("serve-ssh is handled by main");
    }
  }

  private prepare(c: Extract<Command, { cmd: "prepare" }>, stdin?: string): string {
    const root = join(this.d.home ?? homedir(), "projects", "workers");
    const base = (this.d.gitBase ?? "https://github.com/").replace(/\/?$/, "/");
    // The runner's configuration holds the slot's token: it arrives on standard input, never as a path or an argument.
    const runner = c.runnerStdin ? (stdin ?? "") : undefined;
    try {
      const r = prepareSlot({ root, slot: c.slot, repos: c.repos, facts: c.facts, job: c.job, ...(c.step !== undefined ? { step: c.step } : {}), runner, secretsDir: join(this.d.stateDir, "secrets"), git: this.d.git ?? execGit, now: this.d.now?.(), urlFor: (repo) => `${base}${repo}.git`, log: (m) => process.stderr.write(`agentd: ${m}\n`) });
      return JSON.stringify(r) + "\n";
    } catch (e) {
      if (e instanceof PrepareRefused) throw new Refused(`${e.reason}: ${e.message}`);
      throw e;
    }
  }

  /** What `prepare` left for a worker whose directory is a slot: variables such as CARGO_TARGET_DIR. */
  private slotEnv(cwd: string, home: string): Record<string, string> {
    const root = resolve(home, "projects", "workers");
    if (dirname(resolve(cwd)) !== root) return {};
    let env: Record<string, string> = {};
    try {
      const j = JSON.parse(readFileSync(join(cwd, ".agent", "env.json"), "utf8"));
      env = Object.fromEntries(Object.entries(j).filter(([, v]) => typeof v === "string")) as Record<string, string>;
    } catch { /* the slot has no env.json: only the token path below */ }
    // #227: the runner's Matrix token is not in the slot. Tell the runner where it is, outside the slot (the agent never sees
    // this variable: the runner removes it before it starts the CLI).
    const slot = basename(resolve(cwd));
    const secret = join(this.d.stateDir, "secrets", `${slot}.json`);
    if (existsSync(secret)) env.RUNNER_TOKEN_FILE = secret;
    return env;
  }

  /**
   * #166: installation tokens for repository owners, written where the slot's `gh` finds them. They come over standard
   * input (never an argument, never a log); the App's private key stays on the Mac.
   */
  private putTokens(stdin: string): string {
    const j = JSON.parse(stdin) as Record<string, unknown>;
    if (!j || typeof j !== "object" || Array.isArray(j)) throw new Error("tokens: a JSON object {owner: token}");
    const dir = join(this.d.home ?? homedir(), ".config", "agent-swarm");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    let n = 0;
    for (const [owner, token] of Object.entries(j)) {
      if (!/^[A-Za-z0-9_.-]+$/.test(owner)) continue;
      // GitHub's installation tokens are `ghs_` plus the token body; the body may contain `.` and `-` (the 383-char format
      // returned for this App on 2026-12-15, not only the 40-char one).
      if (typeof token !== "string" || !/^ghs_[A-Za-z0-9_.-]+$/.test(token)) continue;
      const f = join(dir, `gh-app-token-${owner.toLowerCase()}`);
      // Atomic (#196): the wrapper may read the file while the dispatcher refreshes it; a truncate-then-write window
      // used to hand an empty token to a running worker, which then reported gh's "not logged in".
      const tmp = join(dir, `.gh-app-token-${owner.toLowerCase()}.${process.pid}.tmp`);
      writeFileSync(tmp, `${token}\n`, { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, f);
      // #189: the same token in each prepared slot's own HOME (the slot's gh reads only that one).
      try {
        for (const slot of readdirSync(join(this.d.home ?? homedir(), "projects", "workers"))) {
          const d = join(this.d.home ?? homedir(), "projects", "workers", slot, ".agent", "home", ".config", "agent-swarm");
          if (!existsSync(d)) continue;
          const sf = join(d, `gh-app-token-${owner.toLowerCase()}`);
          const stmp = join(d, `.gh-app-token-${owner.toLowerCase()}.${process.pid}.tmp`);
          writeFileSync(stmp, `${token}\n`, { mode: 0o600 });
          chmodSync(stmp, 0o600);
          renameSync(stmp, sf);
        }
      } catch { /* a slot being prepared has no token dir yet; the next refresh covers it */ }
      n++;
    }
    return `tokens written: ${n}\n`;
  }

  private state(p: Pane): string {
    if (!p.dead) {
      // The runner says when a turn is producing nothing (`hung`): a stuck worker then reads as stuck in `worker_list`, not
      // as one more `running` line nobody can tell apart (#32).
      try {
        const s = readFileSync(join(this.d.home ?? homedir(), "projects", "workers", p.name, ".agent", "state"), "utf8").trim();
        if (s === "hung") return "hung";
      } catch { /* no state file: the runner has not written one */ }
      return "running";
    }
    const code = this.d.record.exit(p.name) ?? (p.status !== undefined ? String(p.status) : "?");
    return `exited ${code}`;
  }

  private async spawn(kindName: string, name: string, cwdArg?: string): Promise<string> {
    const kind = this.d.workers()[kindName];
    if (!kind) throw new Refused(`unknown kind ${JSON.stringify(kindName)}`);
    const home = this.d.home ?? homedir();
    let cwd: string;
    if (cwdArg !== undefined) {
      // A caller that does not know this host's home (the dispatcher runs on the Mac) may say `~/…`: expand it here, where
      // the home is known, instead of sending a path that cannot exist (issue #100).
      const p = expandHome(cwdArg, home);
      if (!isDir(p)) throw new Refused(`cwd does not exist: ${cwdArg}`);
      cwd = p;
    } else if (kind.cwd !== undefined) {
      cwd = expandHome(kind.cwd.replaceAll("{name}", name), home);
      mkdirSync(cwd, { recursive: true });
    } else cwd = home;
    // A worker that exited leaves its pane (remain-on-exit) so its screen can be read; a slot's next job reuses the name, so that pane gives way.
    // A worker that still runs is never replaced.
    const old = (await this.d.tmux.panes()).find((p) => p.name === name);
    if (old && !old.dead) throw new Refused(`a worker named ${name} already exists (agentd kill ${name} first)`);
    if (old) await this.d.tmux.kill(name);

    mkdirSync(this.d.stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(tmuxConfPath(this.d.stateDir), TMUX_CONF);
    const r = this.d.record;
    r.begin({ name, kind: kindName, cwd, started: new Date().toISOString(), command: kind.command });
    // #238: the runner records the CLI and model it was started with next to this kind name; together they are the
    // provenance a verdict quotes (the worker cannot write it itself).
    try {
      mkdirSync(join(cwd, ".agent"), { recursive: true });
      writeFileSync(join(cwd, ".agent", "kind"), kindName + "\n", { mode: 0o644 });
      // #268: the slot has a provenance file before the runner starts (the runner overwrites it with the CLI and model it was
      // started with). A slot that lost the file refused every verdict the worker then posted.
      writeFileSync(join(cwd, ".agent", "verdict-provenance.json"), JSON.stringify({ worker: basename(cwd), kind: kindName, cli: "unknown", provider: "unknown", model: "unknown", startedAt: new Date().toISOString() }, null, 2) + "\n", { mode: 0o644 });
    } catch { /* the slot keeps no kind: the verdict says so */ }
    // #164: a docker kind runs the same command in its own container, with the slot at its own absolute path. The wrapper
    // (which writes the ready and exit files) lives in the slot, so it is visible inside the container at the same path.
    if (kind.runtime === "docker") {
      if (!this.d.docker) throw new Refused(`kind ${kindName} runs in docker, and this agentd has no docker runtime configured`);
      const spec = {
        name, image: kind.image!, cwd, command: kind.command, mounts: mountsFor(kind, cwd),
        ...(kind.cpus ? { cpus: kind.cpus } : {}), ...(kind.memory ? { memory: kind.memory } : {}),
        env: workerEnv(expandEnv(kind.env, name, home), this.slotEnv(cwd, home)),
      };
      try {
        if (await this.d.docker.exists(name)) await this.d.docker.stop(name);
        await this.d.docker.run(spec);
        r.ready(name);
      } catch (e) {
        await this.d.docker.stop(name).catch(() => {});
        throw e;
      }
      return `spawned ${name} (${kindName}) in ${cwd}
`;
    }
    try {
      await this.d.tmux.newSession(name, cwd, wrapperScript(kind.command, workerEnv(expandEnv(kind.env, name, home), this.slotEnv(cwd, home)), r.readyPath(name), r.exitPath(name)));
      await this.d.tmux.setKind(name, kindName);
      await this.d.tmux.pipeToFile(name, r.logPath(name));
      r.ready(name);
    } catch (e) {
      await this.d.tmux.kill(name).catch(() => {});
      throw e;
    }
    return `spawned ${name} (${kindName}) in ${cwd}\n`;
  }

  private async list(json: boolean): Promise<string> {
    const panes = await this.d.tmux.panes();
    const rows = panes.map((p) => ({ name: p.name, kind: p.kind || this.d.record.meta(p.name)?.kind || "", state: this.state(p), started: fmtTime(p.created) }));
    if (json) return JSON.stringify(rows.map(({ name, kind, state }) => ({ name, kind, state }))) + "\n";
    if (rows.length === 0) return "no workers\n";
    const cols = ["NAME", "KIND", "STATE", "STARTED"] as const;
    const get = (r: (typeof rows)[number], c: (typeof cols)[number]) => r[c.toLowerCase() as "name"];
    const w = cols.map((c) => Math.max(c.length, ...rows.map((r) => get(r, c).length)));
    const line = (f: (c: (typeof cols)[number]) => string) => cols.map((c, i) => f(c).padEnd(w[i])).join("  ").trimEnd() + "\n";
    return line((c) => c) + rows.map((r) => line((c) => get(r, c))).join("");
  }

  private async tail(name: string, lines: number): Promise<string> {
    if ((await this.d.tmux.panes()).some((p) => p.name === name)) return this.d.tmux.capture(name, lines);
    // #164: a docker slot's terminal output is the container's log, the closest thing to a pane.
    if (this.d.docker && (await this.d.docker.state(name))) return this.d.docker.logs(name, lines);
    if (this.d.record.has(name)) {
      const code = this.d.record.exit(name);
      return `[${name} is not in tmux any more${code ? `; exit ${code}` : ""}; from ${this.d.record.logPath(name)}]\n` + this.d.record.logTail(name, lines);
    }
    throw new Refused(`no such worker ${name}`);
  }

  private async send(name: string, text: string): Promise<string> {
    const p = (await this.d.tmux.panes()).find((x) => x.name === name);
    if (!p) throw new Refused(`no such worker ${name}`);
    if (p.dead) throw new Refused(`${name} has exited; nothing to type into`);
    await this.d.tmux.type(name, text);
    return `sent to ${name}\n`;
  }

  private async kill(name: string): Promise<string> {
    const inTmux = (await this.d.tmux.panes()).some((p) => p.name === name);
    if (!inTmux && this.d.docker && (await this.d.docker.state(name))) {
      // #164: stopping the container stops that worker's tree and nothing else on the host.
      await this.d.docker.stop(name);
      this.d.record.markKilled(name);
      const root = resolve(this.d.home ?? homedir(), "projects", "workers");
      const kept = archiveSlotDir({ slotDir: join(root, name), root, slot: name, git: this.d.git ?? execGit, now: this.d.now?.(), log: (m) => process.stderr.write(`agentd: ${m}\n`) });
      return `killed ${name}${kept}\n`;
    }
    if (!inTmux) throw new Refused(`no such worker ${name}`);
    await this.d.tmux.kill(name);
    this.d.record.markKilled(name);
    // Killing a worker must not throw its work away: the slot is archived the same way a new job archives it before it
    // takes the slot (unpushed work only, no build output). The note says where, so the lead can pick it up.
    const root = resolve(this.d.home ?? homedir(), "projects", "workers");
    const slotDir = join(root, name);
    const kept = archiveSlotDir({ slotDir, root, slot: name, git: this.d.git ?? execGit, now: this.d.now?.(), log: (m) => process.stderr.write(`agentd: ${m}\n`) });
    return `killed ${name}${kept}\n`;
  }
}

function isDir(p: string): boolean {
  try { return statSync(p).isDirectory(); } catch { return false; }
}

