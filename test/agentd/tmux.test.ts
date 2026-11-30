import { describe, expect, it } from "vitest";
import { Run, Tmux, TmuxError } from "../../src/agentd/tmux.js";

const rec = (reply: (args: string[]) => { code?: number; stdout?: string; stderr?: string }) => {
  const calls: string[][] = [];
  const run: Run = async (_c, args) => {
    calls.push(args);
    const r = reply(args);
    return { code: r.code ?? 0, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
  return { calls, tmux: new Tmux(run, "/c/tmux.conf") };
};

describe("tmux runner", () => {
  it("always uses the agentd socket and its own config", async () => {
    const { calls, tmux } = rec(() => ({}));
    await tmux.kill("w1");
    expect(calls[0]).toEqual(["-L", "agentd", "-f", "/c/tmux.conf", "kill-session", "-t", "=w1"]);
  });

  it("parses panes: one per session, dead status, kind", async () => {
    const { tmux } = rec(() => ({ stdout: "a\tclaude\t0\t\t1700000000\nb\tcodex\t1\t3\t1700000100\nb\tcodex\t0\t\t1700000100\n" }));
    expect(await tmux.panes()).toEqual([
      { name: "a", kind: "claude", dead: false, created: 1700000000 },
      { name: "b", kind: "codex", dead: true, status: 3, created: 1700000100 },
    ]);
  });

  it("treats no server as no sessions, other errors as failures", async () => {
    expect(await rec(() => ({ code: 1, stderr: "no server running on /tmp/tmux-1/agentd" })).tmux.panes()).toEqual([]);
    await expect(rec(() => ({ code: 1, stderr: "boom" })).tmux.panes()).rejects.toThrow(TmuxError);
    await expect(rec(() => ({ code: 127 })).tmux.panes()).rejects.toThrow(/not installed/);
  });

  it("types the text literally, then Enter", async () => {
    const { calls, tmux } = rec(() => ({}));
    await tmux.type("w", "-y; ls");
    expect(calls.map((c) => c.slice(4))).toEqual([
      ["send-keys", "-t", "=w:", "-l", "--", "-y; ls"],
      ["send-keys", "-t", "=w:", "Enter"],
    ]);
  });
});
