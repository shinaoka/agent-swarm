import { describe, expect, it } from "vitest";
import { main } from "../../src/agentd/main.js";
import { Rejected, sshCommand, splitSshCommand } from "../../src/agentd/serve.js";
import { Agentd as Client } from "../../src/dispatcher/agentd.js";
import { declareProcess } from "../../src/dispatcher/process.js";
import { FakeTmux } from "./fake-tmux.js";
import { parseWorkers } from "../../src/agentd/workers.js";


describe("serve-ssh: the restricted key's boundary", () => {
  it("accepts exactly what the dispatcher sends (its shq quoting)", async () => {
    declareProcess("dispatcher");
    const seen: string[][] = [];
    const exec = async (_c: string, args: string[]) => { seen.push(args); return "[]"; };
    const c = new Client({ machines: { m: { ssh: "a@b", key: "/k" } as any }, exec });
    await c.spawn("m", { kind: "claude", name: "job-1", cwd: "/tmp/x y" });
    await c.send("m", "job-1", "it's a 'quoted'; text $(x)\nline2");
    await c.list("m"); await c.tail("m", "job-1", 50); await c.kill("m", "job-1");
    const lines = seen.map((a) => a[a.length - 1]);
    expect(sshCommand(lines[0])).toEqual({ cmd: "spawn", kind: "claude", name: "job-1", cwd: "/tmp/x y" });
    expect(sshCommand(lines[1])).toEqual({ cmd: "send", name: "job-1", text: "it's a 'quoted'; text $(x)\nline2" });
    expect(sshCommand(lines[2])).toEqual({ cmd: "list", json: true });
    expect(sshCommand(lines[3])).toEqual({ cmd: "tail", name: "job-1", lines: 50 });
    expect(sshCommand(lines[4])).toEqual({ cmd: "kill", name: "job-1" });
  });

  it.each([
    "spawn claude --name x; rm -rf /",
    "spawn claude --name x && id",
    "spawn claude --name x | cat",
    "spawn claude --name $(id)",
    "spawn claude --name `id`",
    "spawn claude --name x > /etc/passwd",
    "spawn claude --name x\nrm -rf /",
    "spawn claude --name \"x\"",
    "spawn claude --name x\\ y",
    "list --json; id",
    "rm -rf /",
    "bash -c id",
    "serve-ssh",
    "check",
    "agentd list",
    "spawn 'claude --name x",
    "",
    "   ",
    "'; rm -rf /; '",
    "spawn claude --name 'x; rm -rf /'",
    "kill 'x y'",
  ])("refuses %j", (line) => {
    expect(() => sshCommand(line)).toThrow(Rejected);
  });

  it("main exits 2 and runs nothing for a refused line, or none at all", async () => {
    const tmux = new FakeTmux();
    const deps = { run: tmux.run, workers: () => parseWorkers(`[kind.claude]\ncommand=["true"]`) };
    for (const line of ["spawn claude --name x; rm -rf /", undefined, "frobnicate", "serve-ssh"]) {
      const r = await main(["serve-ssh"], { HOME: "/nonexistent", ...(line === undefined ? {} : { SSH_ORIGINAL_COMMAND: line }) }, deps);
      expect(r.code).toBe(2);
    }
    expect(tmux.calls).toEqual([]);
  });

  it("main runs the one command a line names", async () => {
    const tmux = new FakeTmux();
    const r = await main(["serve-ssh"], { HOME: "/nonexistent", AGENTD_STATE: "/nonexistent", SSH_ORIGINAL_COMMAND: "'list' '--json'" }, { run: tmux.run });
    expect(r).toMatchObject({ code: 0, stdout: "[]\n" });
  });

  it("splits quotes the way the dispatcher writes them", () => {
    expect(splitSshCommand(`'a' 'b c' 'it'\\''s' bare-1.x`)).toEqual(["a", "b c", "it's", "bare-1.x"]);
    expect(splitSshCommand(`''`)).toEqual([""]);
  });
});
