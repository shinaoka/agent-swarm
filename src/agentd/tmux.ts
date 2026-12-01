import { execFile } from "node:child_process";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs a program; never rejects (a missing binary is code 127). Tests inject a fake: the suite never needs tmux. */
export type Run = (cmd: string, args: string[], o?: { input?: string }) => Promise<RunResult>;

export const execRun: Run = (cmd, args, o) =>
  new Promise((resolve) => {
    const child = execFile(cmd, args, { maxBuffer: 64 * 1024 * 1024, timeout: 20_000 }, (err, stdout, stderr) => {
      if (!err) return resolve({ code: 0, stdout, stderr });
      const e = err as NodeJS.ErrnoException & { code?: number | string };
      resolve({ code: typeof e.code === "number" ? e.code : e.code === "ENOENT" ? 127 : 1, stdout: String(stdout ?? ""), stderr: String(stderr || e.message) });
    });
    if (o?.input !== undefined) child.stdin?.end(o.input);
  });

export const SOCKET = "agentd";

/** What a person would see: no status line, no mouse, nothing to resize. Read when the tmux server starts. */
export const TMUX_CONF = `# written by agentd; the user's ~/.tmux.conf is not read
set -g history-limit 50000
set -g remain-on-exit on
set -g status off
set -g mouse off
set -g set-titles off
`;

export interface Pane {
  name: string;
  kind: string;
  dead: boolean;
  /** exit status tmux saw, when the pane is dead */
  status?: number;
  /** session creation time, epoch seconds */
  created: number;
}

/** `=name:` is an exact session match (no prefix or pattern match); tmux 3.8 rejects `=name` without the colon. */
const target = (name: string) => `=${name}:`;

export class TmuxError extends Error {}

/**
 * tmux prints any control character in a format result as `_` (a tab included), so the fields are joined with a
 * printable one. Names and kinds match NAME_RE, which has no `|`.
 */
const SEP = "|";
const FORMAT = ["#{session_name}", "#{@agentd_kind}", "#{pane_dead}", "#{pane_dead_status}", "#{session_created}"].join(SEP);

/** Thin wrapper over `tmux -L agentd`. A session is one worker; its one pane is the terminal. */
export class Tmux {
  constructor(private run: Run, private conf: string, private socket: string = SOCKET) {}

  private async t(args: string[], input?: string): Promise<RunResult> {
    const r = await this.run("tmux", ["-L", this.socket, "-f", this.conf, ...args], input === undefined ? undefined : { input });
    if (r.code === 127) throw new TmuxError("tmux is not installed or not on PATH");
    return r;
  }
  private ok(r: RunResult, what: string): void {
    if (r.code !== 0) throw new TmuxError(`tmux ${what}: ${r.stderr.trim().slice(0, 300) || `exit ${r.code}`}`);
  }

  /** Sessions with their first pane. No server running is an empty list. */
  async panes(): Promise<Pane[]> {
    const r = await this.t(["list-panes", "-a", "-F", FORMAT]);
    if (r.code !== 0) {
      if (/no server running|error connecting|No such file/i.test(r.stderr)) return [];
      this.ok(r, "list-panes");
    }
    const seen = new Set<string>();
    const out: Pane[] = [];
    for (const line of r.stdout.split("\n")) {
      if (!line) continue;
      const [name, kind, dead, status, created] = line.split(SEP);
      if (seen.has(name)) continue; // a session someone split: the first pane speaks for it
      seen.add(name);
      out.push({ name, kind: kind ?? "", dead: dead === "1", ...(status !== undefined && status !== "" ? { status: Number(status) } : {}), created: Number(created) || 0 });
    }
    return out;
  }

  /** `script` is the one shell command the session runs. */
  async newSession(name: string, cwd: string, script: string): Promise<void> {
    this.ok(await this.t(["new-session", "-d", "-s", name, "-c", cwd, "-x", "200", "-y", "50", script]), "new-session");
  }
  async setKind(name: string, kind: string): Promise<void> {
    this.ok(await this.t(["set-option", "-t", target(name), "@agentd_kind", kind]), "set-option");
  }
  /** Append everything the pane prints to a file, through `sh`. */
  async pipeToFile(name: string, file: string): Promise<void> {
    this.ok(await this.t(["pipe-pane", "-t", target(name), `cat >> '${file.replace(/'/g, `'\\''`)}'`]), "pipe-pane");
  }
  /** The visible screen plus `lines` of scrollback, joined across wrapped lines, as plain text. */
  async capture(name: string, lines: number): Promise<string> {
    const r = await this.t(["capture-pane", "-p", "-J", "-S", `-${lines}`, "-t", target(name)]);
    this.ok(r, "capture-pane");
    return r.stdout;
  }
  /** Type the text literally, then Enter. */
  async type(name: string, text: string): Promise<void> {
    if (text !== "") this.ok(await this.t(["send-keys", "-t", target(name), "-l", "--", text]), "send-keys");
    this.ok(await this.t(["send-keys", "-t", target(name), "Enter"]), "send-keys");
  }
  async kill(name: string): Promise<void> {
    this.ok(await this.t(["kill-session", "-t", target(name)]), "kill-session");
  }
}
