import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface Meta {
  name: string;
  kind: string;
  cwd: string;
  started: string;
  command: string[];
}

/** ANSI escapes and carriage returns out: the raw log keeps them, what `tail` prints from it does not. */
export const stripAnsi = (s: string): string =>
  s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g, "").replace(/\r/g, "");

/**
 * What stays on disk for a worker, in `<state>/<name>/`, so a crashed worker can be read afterwards:
 *   log    everything the terminal printed (raw, appended live by tmux pipe-pane)
 *   exit   the exit code, written by the worker's wrapper when the command ends; `killed` if agentd killed it
 *   meta.json  kind, cwd, start time, command
 *   ready  (internal) the wrapper waits for it so the log misses nothing
 * Starting a worker under a name again replaces the old directory.
 */
export class DiskRecord {
  constructor(public root: string) {}

  dir(name: string): string { return join(this.root, name); }
  logPath(name: string): string { return join(this.dir(name), "log"); }
  exitPath(name: string): string { return join(this.dir(name), "exit"); }
  readyPath(name: string): string { return join(this.dir(name), "ready"); }

  begin(meta: Meta): void {
    const d = this.dir(meta.name);
    rmSync(d, { recursive: true, force: true });
    mkdirSync(d, { recursive: true, mode: 0o700 });
    writeFileSync(this.logPath(meta.name), "", { mode: 0o600 });
    writeFileSync(join(d, "meta.json"), JSON.stringify(meta, null, 2) + "\n");
  }
  ready(name: string): void { writeFileSync(this.readyPath(name), ""); }
  has(name: string): boolean { return existsSync(this.logPath(name)); }
  meta(name: string): Meta | undefined {
    try { return JSON.parse(readFileSync(join(this.dir(name), "meta.json"), "utf8")); } catch { return undefined; }
  }
  /** The exit code as written, or undefined while there is none. */
  exit(name: string): string | undefined {
    try { return readFileSync(this.exitPath(name), "utf8").trim() || undefined; } catch { return undefined; }
  }
  markKilled(name: string): void {
    if (this.exit(name) === undefined && existsSync(this.dir(name))) writeFileSync(this.exitPath(name), "killed\n");
  }
  /** The last `lines` lines of the log as plain text. */
  logTail(name: string, lines: number): string {
    const text = stripAnsi(readFileSync(this.logPath(name), "utf8")).split("\n");
    if (text[text.length - 1] === "") text.pop();
    return text.slice(-lines).join("\n") + (text.length ? "\n" : "");
  }
}
