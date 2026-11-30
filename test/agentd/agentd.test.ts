import { mkdtempSync, existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { main, type MainDeps } from "../../src/agentd/main.js";
import { parseWorkers } from "../../src/agentd/workers.js";
import { FakeTmux } from "./fake-tmux.js";

const workers = parseWorkers(`
[kind.sh]
command = ["sh", "-c", "echo hello from worker; exit 3"]
[kind.long]
command = ["sleep", "30"]
cwd = "~/w/{name}"
[kind.envy]
command = ["sh", "-c", "echo $GREETING"]
[kind.envy.env]
GREETING = "hi there"
`);

let dir: string, tmux: FakeTmux, env: NodeJS.ProcessEnv, deps: MainDeps;
const agentd = (...argv: string[]) => main(argv, env, deps);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agentd-"));
  tmux = new FakeTmux();
  env = { HOME: dir, AGENTD_STATE: join(dir, "state") };
  deps = { run: tmux.run, workers: () => workers };
});

describe("spawn", () => {
  it("starts a worker, and records its log and exit code when it exits", async () => {
    const r = await agentd("spawn", "sh", "--name", "j1", "--cwd", dir);
    expect(r).toMatchObject({ code: 0 });
    expect(await tmux.finished("j1")).toBe(3);
    const rec = join(dir, "state/j1");
    expect(readFileSync(join(rec, "exit"), "utf8")).toBe("3\n");
    expect(readFileSync(join(rec, "log"), "utf8")).toContain("hello from worker");
    expect(JSON.parse(readFileSync(join(rec, "meta.json"), "utf8"))).toMatchObject({ name: "j1", kind: "sh", cwd: dir });
    // After the worker is gone from tmux, tail reads the disk.
    await agentd("kill", "j1");
    const t = await agentd("tail", "j1");
    expect(t.stdout).toContain("hello from worker");
    expect(t.stdout).toContain("exit 3");
  });

  it("runs with the kind's environment and creates its cwd policy directory", async () => {
    await agentd("spawn", "envy", "--name", "e1");
    await tmux.finished("e1");
    expect(readFileSync(join(dir, "state/e1/log"), "utf8")).toContain("hi there");
    await agentd("spawn", "long", "--name", "l1");
    expect(existsSync(join(dir, "w/l1"))).toBe(true);
    expect(tmux.sessions.get("l1")!.cwd).toBe(join(dir, "w/l1"));
    await agentd("kill", "l1");
  });

  it("refuses an unknown kind, a duplicate name and a missing cwd with exit 2", async () => {
    expect(await agentd("spawn", "nope", "--name", "x")).toMatchObject({ code: 2, stderr: expect.stringContaining("unknown kind") });
    expect(await agentd("spawn", "long", "--name", "x", "--cwd", join(dir, "absent"))).toMatchObject({ code: 2, stderr: expect.stringContaining("cwd does not exist") });
    expect((await agentd("spawn", "long", "--name", "dup")).code).toBe(0);
    expect(await agentd("spawn", "long", "--name", "dup")).toMatchObject({ code: 2, stderr: expect.stringContaining("already exists") });
    expect(tmux.sessions.size).toBe(1);
    await agentd("kill", "dup");
  });

  it("is usage (exit 1) for a malformed line, and failed (exit 3) when tmux is missing or workers.toml is bad", async () => {
    expect((await agentd("spawn", "long")).code).toBe(1);
    expect((await main(["list"], env, { run: async () => ({ code: 127, stdout: "", stderr: "" }) })).code).toBe(3);
    expect((await main(["spawn", "long", "--name", "x"], { ...env, AGENTD_CONFIG: join(dir, "missing.toml") }, { run: tmux.run })).code).toBe(3);
    writeFileSync(join(dir, "w.toml"), `[kind.a]\ncommand=[]`);
    expect((await main(["check"], { ...env, AGENTD_CONFIG: join(dir, "w.toml") }, { run: tmux.run })).code).toBe(3);
  });
});

describe("list", () => {
  it("--json is exactly an array of {name, kind, state}", async () => {
    tmux.noServer = true;
    expect((await agentd("list", "--json")).stdout).toBe("[]\n");
    await agentd("spawn", "sh", "--name", "a", "--cwd", dir);
    await tmux.finished("a");
    await agentd("spawn", "long", "--name", "b");
    const r = await agentd("list", "--json");
    expect(JSON.parse(r.stdout)).toEqual([
      { name: "a", kind: "sh", state: "exited 3" },
      { name: "b", kind: "long", state: "running" },
    ]);
    await agentd("kill", "b");
  });

  it("reads a canned session list as the dispatcher would see it", async () => {
    const canned = async () => ({ code: 0, stderr: "", stdout: "w1\tclaude\t0\t\t1700000000\nw2\tcodex\t1\t7\t1700000500\n" });
    const r = await main(["list", "--json"], env, { run: canned, workers: () => workers });
    expect(JSON.parse(r.stdout)).toEqual([
      { name: "w1", kind: "claude", state: "running" },
      { name: "w2", kind: "codex", state: "exited 7" },
    ]);
    const h = await main(["list"], env, { run: canned });
    expect(h.stdout.split("\n")[0]).toMatch(/^NAME\s+KIND\s+STATE\s+STARTED$/);
    expect(h.stdout).toContain("2023-11-14T22:13:20Z");
  });
});

describe("tail, send, kill", () => {
  it("refuse a worker that does not exist with exit 2", async () => {
    for (const a of [["tail", "ghost"], ["send", "ghost", "y"], ["kill", "ghost"]]) expect((await agentd(...a)).code).toBe(2);
  });

  it("tail shows the screen, send types, kill removes and marks the record", async () => {
    await agentd("spawn", "envy", "--name", "t1");
    await tmux.finished("t1");
    expect((await agentd("tail", "t1", "--lines", "20")).stdout).toContain("hi there");
    expect((await agentd("send", "t1", "y")).code).toBe(2); // exited: nothing to type into
    await agentd("spawn", "long", "--name", "t2");
    expect((await agentd("send", "t2", "yes")).code).toBe(0);
    expect(tmux.sessions.get("t2")!.typed).toContain("yes");
    expect(await agentd("kill", "t2")).toMatchObject({ code: 0 });
    expect(tmux.sessions.has("t2")).toBe(false);
    expect(readFileSync(join(dir, "state/t2/exit"), "utf8")).toBe("killed\n");
    expect((await agentd("kill", "t2")).code).toBe(2);
  });
});

describe("check", () => {
  it("validates workers.toml from AGENTD_CONFIG", async () => {
    mkdirSync(join(dir, "c"));
    writeFileSync(join(dir, "c/workers.toml"), readFileSync("examples/agentd/workers.toml"));
    const r = await main(["check"], { ...env, AGENTD_CONFIG: join(dir, "c/workers.toml") }, { run: tmux.run });
    expect(r).toMatchObject({ code: 0, stdout: "ok: claude, codex, pi\n" });
  });
});
