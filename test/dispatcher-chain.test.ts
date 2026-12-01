/**
 * One real `worker_spawn` through the whole chain, nothing between the pieces replaced by a mock:
 *   the superagent's worker_* tool -> DispatcherClient -> the dispatcher's socket (DispatcherServer, audit)
 *   -> dispatch.toml rules (Dispatcher) -> OwnerClient -> a fake of Koushi's owner.sock (test/koushi-owner-fake.ts)
 *   -> the Agentd client -> agentd's own main() -> the real tmux binary.
 *
 * Hermetic: temp dirs, own socket paths, own tmux server (TMUX_TMPDIR points into the temp dir, so `tmux -L agentd`
 * is not the developer's), and the `finally`/afterEach kills that server and removes everything.
 * Not hermetic, and said so: agentd runs in this process through its `main()` rather than as a spawned `dist/` binary,
 * so the build is not a prerequisite of `npm test`; the argv, env, workers.toml and tmux are the real ones.
 * Without tmux on PATH the two cases that need a real agentd session are skipped (vitest reports them as skipped).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Agentd, Exec } from "../src/dispatcher/agentd.js";
import { DispatchAudit } from "../src/dispatcher/audit.js";
import { DispatcherClient, DispatcherRefused } from "../src/dispatcher/client.js";
import { parseDispatch } from "../src/dispatcher/config.js";
import { Dispatcher } from "../src/dispatcher/dispatcher.js";
import { OwnerClient } from "../src/dispatcher/koushi-owner.js";
import { declareProcess, resetProcessRole } from "../src/dispatcher/process.js";
import { callerSecretPath, DispatcherServer } from "../src/dispatcher/server.js";
import { Approvals, WorkerBook } from "../src/dispatcher/state.js";
import { main as agentdMain } from "../src/agentd/main.js";
import { execRun } from "../src/agentd/tmux.js";
import { workerTools } from "../src/tools/index.js";
import { readJsonl } from "../src/util.js";
import { FakeOwnerSurface } from "./koushi-owner-fake.js";

const HAS_TMUX = spawnSync("tmux", ["-V"]).status === 0;
if (!HAS_TMUX) console.warn("[dispatcher-chain] tmux is not on PATH: the cases that need a real agentd session are SKIPPED");
const withTmux = it.skipIf(!HAS_TMUX);

const DISPATCH = (home: string, ownerDir: string) => `
[project]
cwd_root = "${home}/work"
[koushi]
owner_dir = "${ownerDir}"
[machine.here]
local = true
[kind.worker]
machine = "here"
template = "worker"
slots = ["@w1:x", "@w2:x"]
senders = ["@sa:x"]
rooms = ["!r:x"]
[kind.ghost]          # defined here, but the machine's workers.toml has no such kind
machine = "here"
template = "worker"
slots = ["@g1:x"]
senders = ["@sa:x"]
rooms = ["!r:x"]
[kind.rogue]          # asks for a sender outside the template's ceiling
machine = "here"
template = "worker"
slots = ["@r1:x"]
senders = ["@sa:x", "@evil:x"]
rooms = ["!r:x"]
[kind.stray]          # its slot account is joined to a room outside its scope
machine = "here"
template = "worker"
slots = ["@s1:x"]
senders = ["@sa:x"]
rooms = ["!r:x"]
[kind.advisor]        # exists, but the superagent may not start it
machine = "here"
template = "advisor"
slots = ["@adv:x"]
senders = ["@sa:x"]
rooms = ["!r:x"]
[caller.superagent]
may_start = ["worker", "ghost", "rogue", "stray"]
cwd_under = "${home}/work/"
`;

const WORKERS = `
[kind.worker]
command = ["sh", "-c", "echo hi; sleep 1"]
`;

let root: string, home: string, state: string, ownerDir: string, dispatchDir: string, tmuxTmp: string;
let surface: FakeOwnerSurface, server: DispatcherServer;
let agentdCalls: string[][];
const agentdEnv = () => ({ HOME: home, PATH: process.env.PATH, AGENTD_STATE: state, AGENTD_CONFIG: join(home, "workers.toml") });
/** tmux of this test only: `-L agentd` lives under this TMUX_TMPDIR, and a surrounding $TMUX is dropped. */
const isolatedRun = (cmd: string, args: string[], o?: { input?: string }) => execRun("env", ["-u", "TMUX", `TMUX_TMPDIR=${tmuxTmp}`, cmd, ...args], o);

/** The dispatcher's `agentd` on its machine: agentd's real main(), and a record of every command it was given. */
const exec: Exec = async (cmd, args) => {
  expect(cmd).toBe("agentd");
  agentdCalls.push(args);
  const r = await agentdMain(args, agentdEnv(), { run: isolatedRun });
  if (r.code !== 0) throw new Error(r.stderr.trim());
  return r.stdout;
};
const agentdList = async () => JSON.parse((await agentdMain(["list", "--json"], agentdEnv(), { run: isolatedRun })).stdout) as Array<{ name: string; kind: string; state: string }>;
const auditLines = () => readJsonl<any>(join(dispatchDir, "dispatch.jsonl"));
const spawnTool = (c: DispatcherClient) => workerTools(c).find((t) => t.name === "worker_spawn")!;
const spawn = (c: DispatcherClient, args: object) => spawnTool(c).execute("id", args as any);

beforeEach(async () => {
  resetProcessRole();
  declareProcess("dispatcher");
  root = mkdtempSync(join(tmpdir(), "chain-"));
  home = join(root, "h"); state = join(root, "s"); ownerDir = join(root, "o"); dispatchDir = join(root, "d"); tmuxTmp = join(root, "t");
  for (const d of [join(home, "work"), tmuxTmp]) mkdirSync(d, { recursive: true });
  writeFileSync(join(home, "workers.toml"), WORKERS);
  agentdCalls = [];

  surface = new FakeOwnerSurface(ownerDir);
  surface.ceiling = { worker: ["@sa:x"], advisor: ["@sa:x"] };
  for (const s of ["@w1:x", "@w2:x", "@g1:x", "@r1:x", "@adv:x"]) surface.pool[s] = { scope: ["!r:x"], joined: ["!r:x"] };
  surface.pool["@s1:x"] = { scope: ["!r:x"], joined: ["!r:x", "!elsewhere:x"] };
  await surface.start();

  const cfg = parseDispatch(DISPATCH(home, ownerDir), { home });
  const d = new Dispatcher({
    cfg, home,
    owner: new OwnerClient({ ownerDir }),
    agentd: new Agentd({ machines: cfg.machines, exec }),
    book: new WorkerBook(dispatchDir), approvals: new Approvals(dispatchDir),
  });
  server = new DispatcherServer({ dir: dispatchDir, callers: Object.keys(cfg.callers), handler: d.handle, audit: new DispatchAudit(join(dispatchDir, "dispatch.jsonl")) });
  await server.start();
  // from here on the test plays the superagent's process
});

afterEach(async () => {
  try {
    // the tmux server of this test and nothing else; harmless when none was started
    spawnSync("env", ["-u", "TMUX", `TMUX_TMPDIR=${tmuxTmp}`, "tmux", "-L", "agentd", "kill-server"], { stdio: "ignore" });
    await server.stop();
    await surface.stop();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const everySecret = () => [
  surface.secret, readFileSync(callerSecretPath(dispatchDir, "superagent"), "utf8").trim(),
];
const expectNoSecret = () => {
  const raw = readFileSync(join(dispatchDir, "dispatch.jsonl"), "utf8");
  for (const s of everySecret()) expect(raw).not.toContain(s);
};

describe("worker_spawn through the whole chain", () => {
  withTmux("1. granted: one profile/create, one agentd session, one clean audit line", async () => {
    const out = await spawn(new DispatcherClient({ dir: dispatchDir }), { kind: "worker", name: "w1" });
    expect((out.content[0] as any).text).toMatch(/started worker w1 .*slot @w1:x/);

    // the surface: exactly one profile/create, with what dispatch.toml says
    // (profile/list first: the dispatcher sweeps profiles no worker owns before it spawns)
    expect(surface.methods()).toEqual(["profile/list", "profile/create"]);
    expect(surface.requests[1].params).toEqual({ slot_account: "@w1:x", template: "worker", label: "w1", senders: ["@sa:x"], rooms: ["!r:x"] });
    expect(surface.profiles.size).toBe(1);
    expect(surface.violations).toEqual([]);

    // agentd: one session, which its own `list --json` shows, running the command of workers.toml
    expect(agentdCalls).toEqual([["spawn", "worker", "--name", "w1", "--cwd", join(home, "work")]]);
    expect(await agentdList()).toEqual([{ name: "w1", kind: "worker", state: "running" }]);
    let screen = "";
    for (let i = 0; i < 30 && !screen.includes("hi"); i++) {
      screen = (await agentdMain(["tail", "w1"], agentdEnv(), { run: isolatedRun })).stdout;
      if (!screen.includes("hi")) await new Promise((r) => setTimeout(r, 50));
    }
    expect(screen).toContain("hi");

    // the audit: one granted line, no secret
    expect(auditLines().map((l) => [l.caller, l.request, l.outcome, l.reason, l.args])).toEqual([["superagent", "worker_spawn", "granted", "ok", { kind: "worker", name: "w1" }]]);
    expectNoSecret();
  });

  it("2. refused by rule: a kind the caller may not start never reaches Koushi or agentd", async () => {
    const e = await spawn(new DispatcherClient({ dir: dispatchDir }), { kind: "advisor", name: "a1" }).catch((x) => x);
    expect(e).toBeInstanceOf(DispatcherRefused);
    expect(e.reason).toBe("kind_not_allowed");
    expect(surface.requests).toEqual([]);
    expect(surface.hellos).toBe(0);
    expect(agentdCalls).toEqual([]);
    expect(auditLines().map((l) => [l.request, l.outcome, l.reason])).toEqual([["worker_spawn", "refused", "kind_not_allowed"]]);
    expectNoSecret();
  });

  describe("3. refused by Koushi: no session is started, the audit has the refusal", () => {
    it("slot_held on every slot of the kind", async () => {
      surface.held = new Set(["@w1:x", "@w2:x"]);
      const e = await spawn(new DispatcherClient({ dir: dispatchDir }), { kind: "worker", name: "w1" }).catch((x) => x);
      expect(e).toBeInstanceOf(DispatcherRefused);
      expect(e.reason).toBe("koushi_slot_held");
      expect(e.message).toMatch(/slot_held.*no agent was started/);
      expect(surface.methods()).toEqual(["profile/list", "profile/create", "profile/create"]); // it tried the pool's next slot, as designed
      expect(surface.profiles.size).toBe(0);
      expect(surface.violations).toEqual([]);
      expect(agentdCalls).toEqual([]);
      expect(auditLines().map((l) => [l.request, l.outcome, l.reason])).toEqual([["worker_spawn", "refused", "koushi_slot_held"]]);
      expectNoSecret();
    });

    withTmux("slot_held on the first slot only: the second is used", async () => {
      surface.held = new Set(["@w1:x"]);
      const out = await spawn(new DispatcherClient({ dir: dispatchDir }), { kind: "worker", name: "w1" });
      expect((out.content[0] as any).text).toMatch(/slot @w2:x/);
      expect(surface.requests.filter((r) => r.method === "profile/create").map((r) => r.params.slot_account)).toEqual(["@w1:x", "@w2:x"]);
      expect((await agentdList()).map((x) => x.name)).toEqual(["w1"]);
    });

    it("sender_outside_ceiling", async () => {
      const e = await spawn(new DispatcherClient({ dir: dispatchDir }), { kind: "rogue", name: "r1" }).catch((x) => x);
      expect(e.reason).toBe("koushi_sender_outside_ceiling");
      expect(surface.profiles.size).toBe(0);
      expect(agentdCalls).toEqual([]);
      expect(auditLines().map((l) => l.reason)).toEqual(["koushi_sender_outside_ceiling"]);
    });

    it("joined_outside_scope", async () => {
      const e = await spawn(new DispatcherClient({ dir: dispatchDir }), { kind: "stray", name: "s1" }).catch((x) => x);
      expect(e.reason).toBe("koushi_joined_outside_scope");
      expect(e.message).toMatch(/must leave or add it/);
      expect(surface.profiles.size).toBe(0);
      expect(agentdCalls).toEqual([]);
      expect(auditLines().map((l) => l.reason)).toEqual(["koushi_joined_outside_scope"]);
    });
  });

  it("4. rollback: agentd refuses after profile/create succeeded, so the profile is revoked and nothing runs", async () => {
    // kind "ghost" has no entry in workers.toml: agentd answers `unknown kind` (exit 2) after Koushi has made the profile.
    const e = await spawn(new DispatcherClient({ dir: dispatchDir }), { kind: "ghost", name: "g1" }).catch((x) => x);
    expect(e).toBeInstanceOf(DispatcherRefused);
    expect(e.reason).toBe("agentd_failed");
    expect(e.message).toMatch(/unknown kind "ghost".*the profile was revoked, nothing is left running/);
    expect(surface.methods()).toEqual(["profile/list", "profile/create", "profile/revoke"]);
    expect(surface.requests[2].params).toEqual({ profile_id: "prof_1" });
    expect(surface.profiles.size).toBe(0);
    expect(surface.violations).toEqual([]);
    expect(agentdCalls.map((a) => a[0])).toEqual(["spawn"]);
    expect(await agentdList()).toEqual([]);
    expect(new WorkerBook(dispatchDir).list()).toEqual([]);
    expect(auditLines().map((l) => [l.request, l.outcome, l.reason])).toEqual([["worker_spawn", "failed", "agentd_failed"]]);
    expectNoSecret();
  });

  it("5. the superagent's process cannot be a caller whose secret it does not hold", async () => {
    const own = readFileSync(callerSecretPath(dispatchDir, "superagent"), "utf8").trim();
    for (const c of [new DispatcherClient({ dir: dispatchDir, secret: "wrong" }), new DispatcherClient({ dir: dispatchDir, caller: "root", secret: own })]) {
      const e = await spawn(c, { kind: "worker", name: "w1" }).catch((x) => x);
      expect(e).toBeInstanceOf(DispatcherRefused);
      expect(e.reason).toBe("bad_credential");
    }
    expect(surface.requests).toEqual([]);
    expect(surface.hellos).toBe(0);
    expect(agentdCalls).toEqual([]);
    expect(auditLines().map((l) => [l.request, l.outcome, l.reason])).toEqual([["hello", "refused", "bad_credential"], ["hello", "refused", "bad_credential"]]);
    expect(readFileSync(join(dispatchDir, "dispatch.jsonl"), "utf8")).not.toContain("wrong");
    expectNoSecret();
  });
});

describe("the fake owner surface itself, driven by the real OwnerClient", () => {
  it("answers status, create, set_senders, set_wake, revoke and the refusal tokens in Koushi's shapes", async () => {
    const c = new OwnerClient({ ownerDir });
    expect((await c.status()).role).toBe("owner_delegate");
    const p = await c.create({ slotAccount: "@w1:x", template: "worker", label: "a", senders: ["@sa:x"], rooms: ["!r:x"] });
    expect(p).toMatchObject({ profileId: "prof_1", accountId: "@w1:x" });
    await c.setSenders(p.profileId, ["@sa:x"]);
    await expect(c.setSenders(p.profileId, ["@evil:x"])).rejects.toMatchObject({ reason: "sender_outside_ceiling" });
    await c.setWake(p.profileId, "!r:x", "mentions");
    await expect(c.setWake(p.profileId, "!r:x", "all" as any)).rejects.toMatchObject({ reason: "policy_not_allowed" });
    await expect(c.create({ slotAccount: "@w1:x", template: "worker", label: "b", senders: ["@sa:x"], rooms: ["!r:x"] })).rejects.toMatchObject({ reason: "slot_in_use" });
    expect(await c.revoke(p.profileId)).toBe(true);
    expect(await c.revoke(p.profileId)).toBe(false); // idempotent
    expect(surface.violations).toEqual([]);
  });

  it("refuses a wrong credential at the hello", async () => {
    writeFileSync(join(ownerDir, "delegate.secret"), "not-it\n");
    await expect(new OwnerClient({ ownerDir }).status()).rejects.toMatchObject({ code: "unauthorized", reason: "unknown" });
  });
});
