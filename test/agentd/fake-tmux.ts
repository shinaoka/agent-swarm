import { spawn, type ChildProcess } from "node:child_process";
import type { Run } from "../../src/agentd/tmux.js";

interface Sess { kind: string; created: number; script: string; cwd: string; child?: ChildProcess; done?: Promise<number>; status?: number; typed: string[]; pipe?: string; screen: string }

/**
 * A stand-in for `tmux -L agentd`. It keeps a session table, answers list-panes in tmux's format, and really runs the
 * wrapper script of a session with `sh` (so the exit file is the real wrapper's) and the pipe-pane command (so the log is real).
 */
export class FakeTmux {
  sessions = new Map<string, Sess>();
  calls: string[][] = [];
  noServer = false;

  run: Run = async (_cmd, argv, o) => {
    const args = argv.slice(4); // drop -L agentd -f <conf>
    this.calls.push(args);
    const [verb, ...rest] = args;
    const flag = (f: string) => rest[rest.indexOf(f) + 1];
    const target = () => (flag("-t") ?? "").replace(/^=/, "").replace(/:$/, "");
    const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
    const bad = (stderr: string) => ({ code: 1, stdout: "", stderr });
    switch (verb) {
      case "list-panes": {
        if (this.noServer && this.sessions.size === 0) return bad("no server running on /tmp/tmux-501/agentd");
        return ok([...this.sessions].map(([n, s]) => [n, s.kind, s.status !== undefined ? "1" : "0", s.status ?? "", s.created].join("\t") + "\n").join(""));
      }
      case "new-session": {
        const name = flag("-s");
        if (this.sessions.has(name)) return bad(`duplicate session: ${name}`);
        const script = rest[rest.length - 1];
        const s: Sess = { kind: "", created: 1_700_000_000, script, cwd: flag("-c"), typed: [], screen: "" };
        const child = spawn("sh", ["-c", script], { cwd: s.cwd, stdio: ["ignore", "pipe", "ignore"] });
        child.stdout!.on("data", (b) => { s.screen += b; if (s.pipe) pipeInto(s.pipe, String(b)); });
        s.child = child;
        s.done = new Promise((res) => child.on("close", (code) => { s.status = code ?? 143; res(s.status); }));
        this.sessions.set(name, s);
        return ok();
      }
      case "set-option": this.sessions.get(target())!.kind = rest[rest.length - 1]; return ok();
      case "pipe-pane": this.sessions.get(target())!.pipe = rest[rest.length - 1]; return ok();
      case "capture-pane": { const s = this.sessions.get(target()); return s ? ok(s.screen) : bad("can't find session"); }
      case "send-keys": { const s = this.sessions.get(target())!; s.typed.push(rest.slice(rest.indexOf("--") + 1 || rest.length - 1).join(" ")); void o; return ok(); }
      case "kill-session": { const s = this.sessions.get(target()); if (!s) return bad("can't find session"); s.child?.kill("SIGKILL"); this.sessions.delete(target()); return ok(); }
    }
    return bad(`fake tmux: ${verb}`);
  };

  /** Wait for a session's command to end. */
  async finished(name: string): Promise<number> { return this.sessions.get(name)!.done!; }
}

import { spawnSync } from "node:child_process";
function pipeInto(cmd: string, data: string) {
  spawnSync("sh", ["-c", cmd], { input: data });
}
