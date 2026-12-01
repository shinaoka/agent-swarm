import { describe, expect, it } from "vitest";
import { parseCommand, UsageError } from "../../src/agentd/args.js";
import { parseWorkers, WorkersError } from "../../src/agentd/workers.js";
import { readFileSync } from "node:fs";

describe("agentd arguments", () => {
  it("parses every command", () => {
    expect(parseCommand(["spawn", "claude", "--name", "job-1"])).toEqual({ cmd: "spawn", kind: "claude", name: "job-1" });
    expect(parseCommand(["spawn", "claude", "--cwd", "/tmp", "--name", "j"])).toEqual({ cmd: "spawn", kind: "claude", name: "j", cwd: "/tmp" });
    expect(parseCommand(["list"])).toEqual({ cmd: "list", json: false });
    expect(parseCommand(["list", "--json"])).toEqual({ cmd: "list", json: true });
    expect(parseCommand(["tail", "j"])).toEqual({ cmd: "tail", name: "j", lines: 100 });
    expect(parseCommand(["tail", "j", "--lines", "5"])).toEqual({ cmd: "tail", name: "j", lines: 5 });
    expect(parseCommand(["send", "j", "-1; y"])).toEqual({ cmd: "send", name: "j", text: "-1; y" });
    expect(parseCommand(["kill", "j"])).toEqual({ cmd: "kill", name: "j" });
    expect(parseCommand(["serve-ssh"])).toEqual({ cmd: "serve-ssh" });
    expect(parseCommand(["prepare", "s1", "--repos", "o/r", "--runner-config-stdin"])).toEqual({ cmd: "prepare", slot: "s1", repos: ["o/r"], runnerStdin: true });
    expect(() => parseCommand(["prepare", "s1", "--repos", "o/r", "--runner-config", "/tmp/r.json"])).toThrow(UsageError); // a path is gone: the config is not named in an argument
    expect(() => parseCommand(["prepare", "s1", "--repos", "o/r", "--runner-config-stdin", "--runner-config-stdin"])).toThrow(UsageError);
  });

  it.each([
    [[]],
    [["frobnicate"]],
    [["spawn", "claude"]],
    [["spawn", "--name", "x"]],
    [["spawn", "claude", "--name", "x", "extra"]],
    [["spawn", "claude", "--name", "x; rm -rf /"]],
    [["spawn", "claude", "--name", "../x"]],
    [["spawn", "claude", "--name", "a.b"]],
    [["spawn", "claude", "--name", "x", "--name", "y"]],
    [["spawn", "claude", "--name", "x", "--cwd", "relative/dir"]],
    [["spawn", "claude", "--name", "x", "--bogus", "1"]],
    [["spawn", "claude", "--name"]],
    [["list", "extra"]],
    [["list", "--yaml"]],
    [["tail"]],
    [["tail", "j", "--lines", "0"]],
    [["tail", "j", "--lines", "abc"]],
    [["tail", "j", "--lines", "-3"]],
    [["send", "j"]],
    [["send", "j", "a", "b"]],
    [["kill"]],
    [["kill", "J"]],
    [["serve-ssh", "x"]],
  ])("rejects %j as usage", (argv) => {
    expect(() => parseCommand(argv as string[])).toThrow(UsageError);
  });
});

describe("workers.toml", () => {
  it("parses a kind with env and cwd", () => {
    const w = parseWorkers(`[kind.claude]\ncommand=["claude","-x"]\ncwd="~/w/{name}"\n[kind.claude.env]\nA="1"\n`);
    expect(w.claude).toEqual({ command: ["claude", "-x"], env: { A: "1" }, cwd: "~/w/{name}" });
  });

  it("ships an example that validates", () => {
    const w = parseWorkers(readFileSync("examples/agentd/workers.toml", "utf8"));
    expect(Object.keys(w).sort()).toEqual(["claude", "codex", "pi"]);
    expect(w.claude.command.slice(0, 3)).toEqual(["worker-runner", "--cli", "claude"]);
  });

  it.each([
    ["empty command", `[kind.a]\ncommand=[]`],
    ["blank command", `[kind.a]\ncommand=[" "]`],
    ["command as a shell string", `[kind.a]\ncommand="claude --x"`],
    ["no command", `[kind.a]\ncwd="/tmp"`],
    ["unknown key", `[kind.a]\ncommand=["a"]\nshell=true`],
    ["unknown top-level key", `x=1`],
    ["kind named like a command", `[kind.spawn]\ncommand=["a"]`],
    ["kind shadowing another by case", `[kind.a]\ncommand=["a"]\n[kind.A]\ncommand=["b"]`],
    ["bad kind name", `[kind."a b"]\ncommand=["a"]`],
    ["bad env name", `[kind.a]\ncommand=["a"]\n[kind.a.env]\n"A B"="1"`],
    ["non-string env", `[kind.a]\ncommand=["a"]\n[kind.a.env]\nA=1`],
    ["relative cwd", `[kind.a]\ncommand=["a"]\ncwd="work"`],
    ["broken toml", `[kind.a`],
  ])("refuses %s", (_n, text) => {
    expect(() => parseWorkers(text)).toThrow(WorkersError);
  });
});
