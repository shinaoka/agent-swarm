/** The command surface of `agentd`: what a command line may say, and nothing else. */

export type Command =
  | { cmd: "spawn"; kind: string; name: string; cwd?: string }
  | { cmd: "list"; json: boolean }
  | { cmd: "tail"; name: string; lines: number }
  | { cmd: "send"; name: string; text: string }
  | { cmd: "kill"; name: string }
  | { cmd: "prepare"; slot: string; repos: string[]; facts?: string; job?: string; /** #224: the step this job serves (the slot's gh refuses a second PR for it). */ step?: string; runnerStdin?: true }
  /** Write installation tokens (a JSON object {owner: token} on standard input) for repository owners (#166). */
  | { cmd: "tokens" }
  | { cmd: "serve-ssh" }
  | { cmd: "check" };

/** Exit 1: the command line is not a command. */
export class UsageError extends Error {}

export const USAGE = `agentd spawn <kind> --name <n> [--cwd <abs-dir>]
agentd list [--json]
agentd tail <n> [--lines N]
agentd send <n> <text>
agentd kill <n>
agentd prepare <slot> --repos a/b,c/d [--facts <abs-dir>] [--job <id>] [--step <id>] [--runner-config-stdin]
                    --runner-config-stdin: the runner's configuration (JSON, it holds a token) is read from standard input,
                    checked, and written to <slot>/.agent/runner.json with mode 0600; it works the same over serve-ssh
agentd tokens         store GitHub App installation tokens for repository owners (a JSON object {owner: token} on stdin, 0600)
agentd serve-ssh      run the command in SSH_ORIGINAL_COMMAND (an authorized_keys forced command)
agentd check          validate workers.toml

exit: 0 done, 1 usage, 2 refused (duplicate name, unknown kind, no such worker, missing cwd), 3 failed (tmux, disk, config)`;

/** A worker name is a tmux session name and a directory name: no dot, colon, slash or leading dash. */
export const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const DEFAULT_TAIL_LINES = 100;
export const MAX_TAIL_LINES = 100_000;

export const COMMANDS = ["spawn", "list", "tail", "send", "kill", "prepare", "tokens", "serve-ssh", "check"] as const;

function name(v: string | undefined, what = "name"): string {
  if (v === undefined) throw new UsageError(`missing ${what}`);
  if (!NAME_RE.test(v)) throw new UsageError(`bad ${what} ${JSON.stringify(v)}: use ${NAME_RE}`);
  return v;
}

/** Splits args into positionals and the named flags; a flag may appear once. Anything else starting with `-` is an error. */
function flags(args: string[], valued: string[], bool: string[] = []): { pos: string[]; val: Record<string, string>; on: Set<string> } {
  const pos: string[] = [];
  const val: Record<string, string> = {};
  const on = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (valued.includes(a)) {
      if (a in val) throw new UsageError(`${a} given twice`);
      const v = args[++i];
      if (v === undefined) throw new UsageError(`${a} needs a value`);
      val[a] = v;
    } else if (bool.includes(a)) {
      if (on.has(a)) throw new UsageError(`${a} given twice`);
      on.add(a);
    } else if (a.startsWith("-")) {
      throw new UsageError(`unknown option ${JSON.stringify(a)}`);
    } else pos.push(a);
  }
  return { pos, val, on };
}

function exactly(pos: string[], n: number, usage: string): void {
  if (pos.length !== n) throw new UsageError(`usage: agentd ${usage}`);
}

export function parseCommand(argv: string[]): Command {
  const [c, ...rest] = argv;
  if (c === undefined) throw new UsageError("no command");
  switch (c) {
    case "spawn": {
      const f = flags(rest, ["--name", "--cwd"]);
      exactly(f.pos, 1, "spawn <kind> --name <n> [--cwd <dir>]");
      if (f.val["--name"] === undefined) throw new UsageError("spawn needs --name");
      const cwd = f.val["--cwd"];
      // `~/…` is accepted: the dispatcher runs on another host and cannot know this machine's home (issue #100).
      if (cwd !== undefined && !cwd.startsWith("/") && cwd !== "~" && !cwd.startsWith("~/")) throw new UsageError(`--cwd must be an absolute path or ~/…: ${JSON.stringify(cwd)}`);
      if (cwd !== undefined && cwd.includes("\0")) throw new UsageError("--cwd has a NUL");
      return { cmd: "spawn", kind: f.pos[0], name: name(f.val["--name"]), ...(cwd !== undefined ? { cwd } : {}) };
    }
    case "list": {
      const f = flags(rest, [], ["--json"]);
      exactly(f.pos, 0, "list [--json]");
      return { cmd: "list", json: f.on.has("--json") };
    }
    case "tail": {
      const f = flags(rest, ["--lines"]);
      exactly(f.pos, 1, "tail <n> [--lines N]");
      let lines = DEFAULT_TAIL_LINES;
      if (f.val["--lines"] !== undefined) {
        const s = f.val["--lines"];
        lines = /^[0-9]{1,9}$/.test(s) ? Number(s) : NaN;
        if (!(lines >= 1 && lines <= MAX_TAIL_LINES)) throw new UsageError(`--lines must be 1..${MAX_TAIL_LINES}`);
      }
      return { cmd: "tail", name: name(f.pos[0]), lines };
    }
    case "send": {
      // The text is taken literally (it may begin with "-"): exactly <name> <text>, no options.
      if (rest.length !== 2) throw new UsageError("usage: agentd send <n> <text>");
      if (rest[1].includes("\0")) throw new UsageError("text has a NUL");
      return { cmd: "send", name: name(rest[0]), text: rest[1] };
    }
    case "kill": {
      const f = flags(rest, []);
      exactly(f.pos, 1, "kill <n>");
      return { cmd: "kill", name: name(f.pos[0]) };
    }
    case "prepare": {
      // The slot is parsed loosely on purpose: prepare refuses a bad one with a reason, before it deletes anything.
      const f = flags(rest, ["--repos", "--facts", "--job", "--step"], ["--runner-config-stdin"]);
      exactly(f.pos, 1, "prepare <slot> --repos a/b,c/d [--facts <abs-dir>] [--job <id>] [--step <id>] [--runner-config-stdin]");
      if (f.val["--repos"] === undefined) throw new UsageError("prepare needs --repos");
      const facts = f.val["--facts"];
      if (facts !== undefined && !facts.startsWith("/")) throw new UsageError(`--facts must be an absolute path: ${JSON.stringify(facts)}`);
      const step = f.val["--step"]?.trim() || undefined;
      for (const v of [f.pos[0], f.val["--repos"], facts ?? "", f.val["--job"] ?? "", step ?? ""]) if (v.includes("\0")) throw new UsageError("a NUL in the arguments");
      return { cmd: "prepare", slot: f.pos[0], repos: f.val["--repos"].split(",").filter((r) => r !== ""), ...(facts !== undefined ? { facts } : {}), ...(f.val["--job"] !== undefined ? { job: f.val["--job"] } : {}), ...(step !== undefined ? { step } : {}), ...(f.on.has("--runner-config-stdin") ? { runnerStdin: true as const } : {}) };
    }
    case "tokens": {
      exactly(rest, 0, "tokens");
      return { cmd: "tokens" };
    }
    case "serve-ssh":
    case "check": {
      const f = flags(rest, []);
      exactly(f.pos, 0, c);
      return { cmd: c };
    }
    default:
      throw new UsageError(`unknown command ${JSON.stringify(c)}`);
  }
}
