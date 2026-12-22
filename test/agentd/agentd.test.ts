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
[kind.expand]
command = ["sh", "-c", "echo name=$NAME dir=$DIR plain=$PLAIN"]
[kind.expand.env]
NAME = "{name}"
DIR = "~/x/{name}"
PLAIN = "a~b"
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

  it("expands {name} and a leading ~ in env values, as cwd does", async () => {
    await agentd("spawn", "expand", "--name", "x1");
    await tmux.finished("x1");
    expect(readFileSync(join(dir, "state/x1/log"), "utf8")).toContain(`name=x1 dir=${join(dir, "x/x1")} plain=a~b`);
  });

  it("refuses an unknown kind, a duplicate name and a missing cwd with exit 2", async () => {
    expect(await agentd("spawn", "nope", "--name", "x")).toMatchObject({ code: 2, stderr: expect.stringContaining("unknown kind") });
    expect(await agentd("spawn", "long", "--name", "x", "--cwd", join(dir, "absent"))).toMatchObject({ code: 2, stderr: expect.stringContaining("cwd does not exist") });
    expect((await agentd("spawn", "long", "--name", "dup")).code).toBe(0);
    expect(await agentd("spawn", "long", "--name", "dup")).toMatchObject({ code: 2, stderr: expect.stringContaining("already exists") });
    expect(tmux.sessions.size).toBe(1);
    await agentd("kill", "dup");
  });

  it("a name whose worker has exited is free again (the dead pane is replaced); one that still runs is not", async () => {
    await agentd("spawn", "sh", "--name", "again", "--cwd", dir);
    await tmux.finished("again");
    expect((await agentd("list", "--json")).stdout).toContain('"state":"exited 3"');
    expect((await agentd("spawn", "long", "--name", "again", "--cwd", dir)).code).toBe(0);
    expect(JSON.parse((await agentd("list", "--json")).stdout)).toEqual([{ name: "again", kind: "long", state: "running" }]);
    expect((await agentd("spawn", "long", "--name", "again", "--cwd", dir)).code).toBe(2);
    await agentd("kill", "again");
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
    const canned = async () => ({ code: 0, stderr: "", stdout: "w1|claude|0||1700000000\nw2|codex|1|7|1700000500\n" });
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
  it("resolve a live worker by the name the user gave, and list reports it as {name, kind, state}", async () => {
    await agentd("spawn", "long", "--name", "w2");
    // The fake prints list-panes like real tmux 3.8: control characters in the result come out as `_`.
    expect(JSON.parse((await agentd("list", "--json")).stdout)).toEqual([{ name: "w2", kind: "long", state: "running" }]);
    expect((await agentd("tail", "w2")).code).toBe(0);
    expect((await agentd("tail", "w2")).stdout).not.toContain("not in tmux any more");
    expect(await agentd("send", "w2", "hi")).toMatchObject({ code: 0 });
    const killed = await agentd("kill", "w2");
    expect(killed.code).toBe(0);
    expect(killed.stdout).toContain("killed w2"); // and a note about what happened to its slot
    expect(JSON.parse((await agentd("list", "--json")).stdout)).toEqual([]);
  });

  it("never gives tmux an inexact target: every one is =name:", async () => {
    await agentd("spawn", "long", "--name", "w2");
    await agentd("spawn", "long", "--name", "w22");
    await agentd("send", "w2", "x");
    await agentd("tail", "w2");
    await agentd("kill", "w2");
    const targets = tmux.calls.filter((c) => c.includes("-t")).map((c) => c[c.indexOf("-t") + 1]);
    expect(targets.length).toBeGreaterThan(4);
    for (const t of targets) expect(t).toMatch(/^=[a-z0-9_-]+:$/);
    expect(tmux.sessions.has("w22")).toBe(true);
    await agentd("kill", "w22");
  });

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

describe("a cwd written with ~ (#100)", () => {
  it("expands it with this machine's home, so a caller on another host can name it", async () => {
    mkdirSync(join(dir, "w/x2"), { recursive: true });
    const r = await agentd("spawn", "expand", "--name", "x2", "--cwd", "~/w/x2");
    if (r.code !== 0) console.error(r.stderr);
    expect(r).toMatchObject({ code: 0 });
    expect(tmux.sessions.get("x2")!.cwd).toBe(join(dir, "w/x2"));
  });
});

describe("a worker starts from an allowlisted environment (#230)", () => {
  it("the dispatcher's secrets never reach the worker, and the kind's/slot's own variables do", async () => {
    // the dispatcher's environment holds the secrets that were printed by `env` in a slot
    const secretEnv: NodeJS.ProcessEnv = {
      ...env,
      AS_TOKEN: "syt_AS_SENTINEL", HS_TOKEN: "hs_SENTINEL", GH_APP_PRIVATE_KEY_PATH: "/secret/key.pem",
      OLLAMA_API_KEY: "ollama_SENTINEL", COMMAND_CODE_API_KEY: "cc_SENTINEL", OPENCODE_GO_API_KEY: "og_SENTINEL",
      CLAUDE_CODE_MESSAGING_TOKEN: "ccmt_SENTINEL", PATH: "/usr/bin:/bin",
    };
    const w = parseWorkers(`
[kind.envdump]
command = ["sh", "-c", "env | sort"]
[kind.envdump.env]
KIND_OWN = "kind-value"
`);
    const t = new FakeTmux();
    const d: MainDeps = { run: t.run, workers: () => w };
    const r = await main(["spawn", "envdump", "--name", "e1", "--cwd", dir], secretEnv, d);
    expect(r.code).toBe(0);
    await t.finished("e1");
    const out = readFileSync(join(dir, "state/e1/log"), "utf8");
    for (const s of ["syt_AS_SENTINEL", "hs_SENTINEL", "/secret/key.pem", "ollama_SENTINEL", "cc_SENTINEL", "og_SENTINEL", "ccmt_SENTINEL"]) {
      expect(out, s).not.toContain(s);
    }
    expect(out).toContain("KIND_OWN=kind-value");
    expect(out).toContain("HOME=");
  });

  it("a tmux server started with the secrets does not pass them on either (env -i)", async () => {
    const w = parseWorkers(`[kind.envdump]\ncommand = ["sh", "-c", "env | sort"]\n`);
    const t = new FakeTmux({ inherit: { AS_TOKEN: "syt_AS_SENTINEL", HS_TOKEN: "hs_SENTINEL" } });
    const d: MainDeps = { run: t.run, workers: () => w };
    await main(["spawn", "envdump", "--name", "e2", "--cwd", dir], { ...env, AS_TOKEN: "syt_AS_SENTINEL", HS_TOKEN: "hs_SENTINEL" }, d);
    await t.finished("e2");
    const out = readFileSync(join(dir, "state/e2/log"), "utf8");
    expect(out).not.toContain("syt_AS_SENTINEL");
    expect(out).not.toContain("hs_SENTINEL");
  });
});
