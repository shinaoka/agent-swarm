import { execFile, execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig, loadLead } from "../src/config.js";
import { Daemon } from "../src/daemon.js";
import { Agentd, shq } from "../src/dispatcher/agentd.js";
import { DispatchAudit } from "../src/dispatcher/audit.js";
import { DispatcherClient } from "../src/dispatcher/client.js";
import { parseDispatch } from "../src/dispatcher/config.js";
import { Dispatcher } from "../src/dispatcher/dispatcher.js";
import { buildOwner } from "../src/dispatcher/main.js";
import { declareProcess, resetProcessRole } from "../src/dispatcher/process.js";
import { DispatcherServer } from "../src/dispatcher/server.js";
import { Approvals, WorkerBook } from "../src/dispatcher/state.js";
import { LeadDaemon } from "../src/lead.js";
import { AppserviceMatrix } from "../src/matrix/appservice.js";
import { makeMatrix } from "../src/matrix/factory.js";
import { readJsonl } from "../src/util.js";
import { FakeGh, faux, makeConfigDir } from "../test/helpers.js";
import { ASK1, ASK2, ASK4, ASK5, BRIEF1, BRIEF2, BRIEF4, DM3, LEAD, OWNER, SA, SLOT1, SLOT2, SERVER, script } from "./script.js";
import { Tuwunel, User, freePort, tuwunelBinary } from "./tuwunel.js";

/**
 * The real end-to-end test (`npm run e2e`). Real: a Tuwunel on localhost (a database of its own per run), tmux on a private socket,
 * the `agentd` command, the dispatcher, the worker runner, the superagent's and the lead's programs with their appservices. Fake:
 * the model of the superagent and the lead (scripted tool calls), the worker CLI (`e2e/fake-claude.mjs`, stream-json) and GitHub.
 * The owner is a real Matrix user, driven through the client API.
 */
const hasTmux = spawnSync("tmux", ["-V"]).status === 0;
const hasTuwunel = spawnSync(tuwunelBinary(), ["--version"]).status === 0;
const FAKE_CLI = fileURLToPath(new URL("./fake-claude.mjs", import.meta.url));
const SRC = (p: string) => fileURLToPath(new URL(`../src/${p}`, import.meta.url));

const until = async (what: string, f: () => boolean | Promise<boolean>, ms = 30_000) => {
  const t = Date.now();
  for (;;) {
    if (await f()) return;
    if (Date.now() - t > ms) throw new Error(`timed out (${ms} ms) waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
};

describe.skipIf(!hasTmux || !hasTuwunel)("the swarm against a real Tuwunel", () => {
  const cleanup: Array<() => void | Promise<void>> = [];
  const log: string[] = [];
  const calls: string[] = [];
  const t0 = Date.now();
  let root: string, home: string, sock: string;
  let tw: Tuwunel, owner: User;
  let SIR: string, WORK: string;
  let sa: Daemon, lead: LeadDaemon, saMatrix: AppserviceMatrix, leadMatrix: AppserviceMatrix, server: DispatcherServer, f: ReturnType<typeof faux>;
  let dispatcherDir: string, saState: string, saMemory: string, leadMemory: string, leadState: string, config: string;
  const ports = { tw: 0, sa: 0, lead: 0 };
  const AS = { sa: { as: "sa-as-token", hs: "sa-hs-token" }, lead: { as: "lead-as-token", hs: "lead-hs-token" } };
  let agentdOut: string[] = [];

  const tokenOf = (slot: string) => JSON.parse(readFileSync(join(home, "projects", "workers", slot, ".agent", "runner.json"), "utf8")).access_token as string;
  const whoamiStatus = async (token: string) => (await fetch(`${tw.url}/_matrix/client/v3/account/whoami`, { headers: { authorization: `Bearer ${token}` } })).status;
  let oldW2Token = "";
  const sirBodies = () => owner.messages(SIR);
  const shape = (e: { sender: string; body: string; mentions?: string[]; thread?: string }) => ({ from: e.sender, to: e.mentions, thread: e.thread, body: e.body });
  const settle = async () => { await sa.lanes.idle(); await lead.lanes.idle(); };
  const waitFor = (what: string, room: () => string, re: RegExp, count = 1, ms = 30_000) => until(what, async () => (await owner.messages(room())).filter((m) => re.test(m.body)).length >= count, ms);

  /** Brings the superagent's program up (a fresh one on the same state, port and memory: what a restart is). */
  async function startSuperagent() {
    const project = loadConfig(config).project;
    saMatrix = makeMatrix({ project, stateDir: saState, env: { SA_AS: AS.sa.as, SA_HS: AS.sa.hs }, log: (m) => log.push(`[sa as] ${m}`) }) as AppserviceMatrix;
    await saMatrix.start!();
    sa = new Daemon({ configDir: config, memoryDir: saMemory, stateDir: saState, matrix: saMatrix, workers: new DispatcherClient({ dir: dispatcherDir }), gh: new FakeGh(), resolveModel: () => f.reg.getModel(), interval: () => () => {}, log: (m) => log.push(`[sa] ${m}`) });
    await sa.start();
  }
  async function stopSuperagent() {
    await sa.stop();
    await saMatrix.stop();
  }

  beforeAll(async () => {
    // Everything this run makes is under one directory; every process is registered for cleanup before the next is started.
    // tmux leaves its socket file behind after kill-server: it goes too
    const dropSocket = () => { try { rmSync(join(process.env.TMUX_TMPDIR ?? "/tmp", `tmux-${process.getuid!()}`, sock), { force: true }); } catch { /* none */ } };
    const onExit = () => { spawnSync("tmux", ["-L", sock ?? "none", "kill-server"]); dropSocket(); tw?.killNow(); };
    process.on("exit", onExit);
    cleanup.push(() => { process.off("exit", onExit); });
    root = realpathSync(mkdtempSync(join(tmpdir(), "swarm-e2e-"))); // realpath: prepare refuses a root reached through a symlink, and /var is one on macOS
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    home = join(root, "home");
    mkdirSync(home);
    sock = `swarm-e2e-${process.pid}`;
    for (const d of ["dispatcher", "sa-state", "sa-memory", "lead-memory", "lead-state", "tuwunel"]) mkdirSync(join(root, d));
    dispatcherDir = join(root, "dispatcher"); saState = join(root, "sa-state"); saMemory = join(root, "sa-memory"); leadMemory = join(root, "lead-memory"); leadState = join(root, "lead-state");
    for (const k of Object.keys(ports) as Array<keyof typeof ports>) ports[k] = await freePort();

    // The server first, with the two registrations; their ports answer 200 to everything until the programs listen there.
    const placeholders: Server[] = [];
    for (const p of [ports.sa, ports.lead]) {
      const s = createServer((_q, r) => { r.writeHead(200, { "content-type": "application/json" }).end("{}"); });
      await new Promise<void>((res) => s.listen(p, "127.0.0.1", () => res()));
      placeholders.push(s);
    }
    tw = new Tuwunel({
      dir: join(root, "tuwunel"), port: ports.tw, registrationToken: "e2e-registration-token",
      appservices: [
        { id: "agent-swarm-superagent", url: `http://127.0.0.1:${ports.sa}`, asToken: AS.sa.as, hsToken: AS.sa.hs, localpart: "superagent", users: [`^@superagent:${SERVER}$`, `^@[^:]+-w[0-9]+:${SERVER}$`] },
        { id: "agent-swarm-lead-a", url: `http://127.0.0.1:${ports.lead}`, asToken: AS.lead.as, hsToken: AS.lead.hs, localpart: "lead-a", users: [`^@lead-a:${SERVER}$`] },
      ],
    });
    cleanup.push(() => tw.stop());
    await tw.start();

    // The owner and the two rooms; the agents join as themselves through their registrations.
    owner = new User(tw.url, OWNER);
    await owner.register("owner-password-for-the-e2e", "e2e-registration-token");
    SIR = await owner.createRoom({ name: "sir", invite: [SA, LEAD] });
    WORK = await owner.createRoom({ name: "sir-lead-a", invite: [SA, LEAD] });
    const joinRoom = async (room: string, user: string, token: string) => {
      const r = await fetch(`${tw.url}/_matrix/client/v3/join/${encodeURIComponent(room)}?user_id=${encodeURIComponent(user)}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" });
      if (!r.ok) throw new Error(`join ${room} as ${user}: ${r.status} ${await r.text()}`);
    };
    for (const r of [SIR, WORK]) { await joinRoom(r, SA, AS.sa.as); await joinRoom(r, LEAD, AS.lead.as); }
    for (const s of placeholders) await new Promise<void>((res) => { s.close(() => res()); s.closeAllConnections(); });

    // The configuration of the project: the appservice backend for both programs, one lead with its own work room.
    config = makeConfigDir({
      "project.toml": `name = "demo"
purpose = "A demo."
repositories = ["org/repo"]
idle_minutes = 0.0005
[models]
superagent = "faux/m"
[matrix]
backend = "appservice"
owner = "${OWNER}"
owner_room = "${SIR}"
[matrix.appservice]
homeserver_url = "${tw.url}"
user_id = "${SA}"
listen = "127.0.0.1:${ports.sa}"
as_token_env = "SA_AS"
hs_token_env = "SA_HS"
[budget]
tool_calls_per_message = 8
# The e2e scenarios are about what a message does, in seconds, not about the ten-minute interval (test/run-gate.test.ts).
min_interval_seconds = 0
`,
      "leads/a.toml": `name = "lead-a"\nrepos = ["org/repo"]\nmodel = "faux/m"\naskers = ["${SA}"]\nwork_room = "${WORK}"\nlisten = "127.0.0.1:${ports.lead}"\n`,
    });
    cleanup.push(() => rmSync(config, { recursive: true, force: true }));

    // A local git base: what `agentd prepare` clones.
    const base = join(root, "git");
    const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...a], { cwd, stdio: "pipe" });
    mkdirSync(join(base, "org"), { recursive: true });
    git(base, "init", "-q", "--bare", "-b", "main", "org/repo.git");
    const seed = join(root, "seed");
    mkdirSync(seed);
    git(seed, "clone", "-q", join(base, "org/repo.git"), ".");
    writeFileSync(join(seed, "flaky.txt"), "flaky\n");
    git(seed, "add", ".");
    git(seed, "commit", "-q", "-m", "seed");
    git(seed, "push", "-q", "origin", "HEAD:main");

    // `agentd` and `worker-runner` as the programs they are: bundled files run by node, the way the installed commands are; the CLI the
    // runner starts is the fake one behind a one-line wrapper. agentd runs as a child process, with its own HOME and tmux socket.
    const bin = join(root, "bin");
    mkdirSync(bin);
    for (const [name, entry] of [["agentd", "agentd/cli.ts"], ["runner", "runner/cli.ts"]]) {
      await build({ entryPoints: [SRC(entry)], bundle: true, platform: "node", format: "esm", outfile: join(bin, `${name}.mjs`), logLevel: "silent", banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" } });
    }
    const wrapper = join(bin, "claude");
    writeFileSync(wrapper, `#!/bin/sh\nexec '${process.execPath}' '${FAKE_CLI}'\n`);
    chmodSync(wrapper, 0o755);
    const workersToml = join(root, "workers.toml");
    writeFileSync(workersToml, `[kind.claude]\ncommand = ["${process.execPath}", "${join(bin, "runner.mjs")}", "--cli", "claude", "--command", "${wrapper}", "--no-matrix-tools", "--turn-timeout-seconds", "30"]\ncwd = "~/projects/workers/{name}"\n`);
    const agentdEnv = { PATH: process.env.PATH!, HOME: home, AGENTD_STATE: join(home, "state"), AGENTD_CONFIG: workersToml, AGENTD_GIT_BASE: base, AGENTD_TMUX_SOCKET: sock };
    cleanup.push(() => { spawnSync("tmux", ["-L", sock, "kill-server"]); dropSocket(); });
    // Every command goes the way it goes over SSH: through `agentd serve-ssh` (the restricted key's forced command), the command line in
    // SSH_ORIGINAL_COMMAND as the dispatcher quotes it and the runner's config on standard input.
    const exec = (_cmd: string, args: string[], o: { timeoutMs: number; stdin?: string }) => new Promise<string>((resolve, reject) => {
      const child = execFile(process.execPath, [join(bin, "agentd.mjs"), "serve-ssh"], { env: { ...agentdEnv, SSH_ORIGINAL_COMMAND: args.map(shq).join(" ") }, timeout: o.timeoutMs }, (err, stdout, stderr) => {
        agentdOut.push(`agentd ${args.slice(0, 2).join(" ")}: ${err ? `FAILED ${stderr.trim()}` : "ok"}`);
        err ? reject(new Error(String(stderr || err.message).trim().slice(0, 300))) : resolve(stdout);
      });
      child.stdin!.on("error", () => {});
      child.stdin!.end(o.stdin ?? "");
    });

    // The dispatcher, built as the program builds it: slot accounts through the superagent's registration, agentd the real client of the real command.
    declareProcess("dispatcher");
    process.env.E2E_SA_AS = AS.sa.as;
    const dcfg = parseDispatch(`[matrix]
homeserver_url = "${tw.url}"
user_id = "${SA}"
as_token_env = "E2E_SA_AS"
[machine.here]
local = true
[kind.claude]
machine = "here"
template = "worker"
slots = ["${SLOT1}", "${SLOT2}"]
senders = ["${SA}"]
[caller.superagent]
may_start = ["claude"]
max_concurrent = { claude = 2 }
[caller.lead-a]
may_start = []
[lead.a]
repos = ["org/repo"]
room = "${WORK}"
user = "${LEAD}"
`, { home });
    const { owner: slots, runner } = buildOwner(dcfg, dispatcherDir);
    const d = new Dispatcher({ cfg: dcfg, owner: slots, runner, agentd: new Agentd({ machines: dcfg.machines, exec }), book: new WorkerBook(dispatcherDir), approvals: new Approvals(dispatcherDir), home });
    server = new DispatcherServer({ dir: dispatcherDir, callers: Object.keys(dcfg.callers), handler: d.handle, audit: new DispatchAudit(join(dispatcherDir, "dispatch.jsonl")) });
    await server.start();
    cleanup.push(() => server.stop());
    resetProcessRole();
    declareProcess("superagent");
    cleanup.push(() => resetProcessRole());

    // The superagent and the lead, with the scripted model.
    f = faux();
    cleanup.push(() => f.reg.unregister());
    script(f, calls);
    await startSuperagent();
    cleanup.push(async () => { await sa?.stop(); await saMatrix?.stop(); });
    const project = loadConfig(config).project;
    leadMatrix = makeMatrix({ project, stateDir: leadState, env: { SA_AS: AS.lead.as, SA_HS: AS.lead.hs }, lead: loadLead(config, "a", project), log: (m) => log.push(`[lead as] ${m}`) }) as AppserviceMatrix;
    await leadMatrix.start!();
    lead = new LeadDaemon({ configDir: config, lead: "a", memoryDir: leadMemory, stateDir: leadState, matrix: leadMatrix, workers: new DispatcherClient({ dir: dispatcherDir, caller: "lead-a" }), gh: new FakeGh(), resolveModel: () => f.reg.getModel(), interval: () => () => {}, log: (m) => log.push(`[lead] ${m}`) });
    await lead.start();
    cleanup.push(async () => { await lead?.stop(); await leadMatrix?.stop(); });
  }, 120_000);

  afterAll(async () => {
    // In reverse order of creation; a failure of one does not stop the others.
    for (const c of cleanup.reverse()) { try { await c(); } catch (e) { console.error(`cleanup: ${(e as Error).message}`); } }
    console.error(`e2e: ${((Date.now() - t0) / 1000).toFixed(1)} s in all`);
  }, 60_000);

  /** What to print when a scenario times out: everything that could say why. */
  const diagnose = async (e: unknown): Promise<never> => {
    const rooms = async (r: string) => JSON.stringify((await owner.messages(r)).map((m) => [m.sender, m.thread ? "(thread)" : "", m.body.slice(0, 160)]));
    throw new Error(`${(e as Error).message}\ncalls: ${calls.join(", ")}\n#sir: ${await rooms(SIR)}\nwork: ${await rooms(WORK)}\n${agentdOut.join("\n")}\ndispatch.jsonl: ${existsSync(join(dispatcherDir, "dispatch.jsonl")) ? readFileSync(join(dispatcherDir, "dispatch.jsonl"), "utf8") : "(none)"}\ntmux: ${spawnSync("tmux", ["-L", sock, "list-sessions"]).stdout}\nworkers: ${readdirSync(join(home, "state")).map((n) => n).join(", ")}\n${log.slice(-60).join("\n")}\ntuwunel: ${tw.log().split("\n").filter((l) => /WARN|ERROR/.test(l)).slice(-15).join("\n")}`);
  };

  // ---- 1 ---------------------------------------------------------------------------------------------------------------------

  describe("1. the owner asks in #sir; the job runs to the lead's report", () => {
    let ask: string;
    beforeAll(async () => {
      ask = await owner.say(SIR, ASK1, { mentions: [SA] });
      try { await waitFor("the superagent's report in #sir", () => SIR, /Lead a's report received and checked/); await settle(); } catch (e) { await diagnose(e); }
    });

    it("#sir carries the owner's conversation only: the ask, the acknowledgement, and the superagent's checked report", async () => {
      const sir = await sirBodies();
      expect(sir).toHaveLength(3);
      expect(shape(sir[0])).toEqual({ from: OWNER, to: [SA], thread: undefined, body: ASK1 });
      expect(shape(sir[1])).toEqual({ from: SA, to: [], thread: undefined, body: "On it: lead a takes the flaky test." });
      expect(sir[2]).toMatchObject({ sender: SA, mentions: [] }); // a room of two: no mention
      expect(sir[2].thread).toBeUndefined();
    });

    it("the work room carries the hand-off, the lead's side and the job thread", async () => {
      const w = await owner.messages(WORK);
      const by = (re: RegExp, from?: string) => w.find((e) => re.test(e.body) && (!from || e.sender === from))!;
      const handoff = by(/please take the flaky test/), request = by(/dispatch-input: worker-request[^]*flaky/), answerAck = by(/Asked for a worker\./), answer = by(/lead-input: worker-answer/);
      const report = by(/Report: here-w1/), root = by(/Job here-w1/), workerAnswer = w.find((e) => e.sender === SLOT1)!;
      expect(shape(handoff)).toEqual({ from: SA, to: [LEAD], thread: undefined, body: `${LEAD} Lead a: please take the flaky test in org/repo (step sa:p1.1).` });
      expect(shape(request)).toEqual({ from: LEAD, to: [SA], thread: undefined, body: `${SA} dispatch-input: worker-request\nlead: a\nkind: claude\nrepo: org/repo\nstep: p1.1\npriority: 3\n\n${BRIEF1}` });
      expect(shape(answerAck)).toEqual({ from: LEAD, to: [], thread: handoff.event_id, body: "Asked for a worker." });
      expect(shape(answer)).toEqual({ from: SA, to: [LEAD], thread: request.event_id, body: `${LEAD} lead-input: worker-answer ${request.event_id} started\nRequest ${request.event_id} (claude for org/repo, step p1.1): worker here-w1 (kind claude, model claude) started. Its job thread is open in your work room with your brief: follow it there.` });
      expect(shape(report)).toEqual({ from: LEAD, to: [SA], thread: undefined, body: `${SA} Report: here-w1 finished step p1.1 in org/repo.` });
      expect(shape(root)).toEqual({ from: SA, to: [SLOT1], thread: undefined, body: `${SLOT1} Job here-w1 for a (step p1.1).\n\n${BRIEF1}` });
      expect(shape(workerAnswer)).toEqual({ from: SLOT1, to: [LEAD], thread: root.event_id, body: `done 1: [message from ${SA}, event ${root.event_id}]\n${root.body}` });
    });

    it("the slot's account was made through the appservice: registered, in the work room and not in #sir", async () => {
      expect(await owner.members(WORK)).toEqual([OWNER, LEAD, SA, SLOT1].sort());
      expect(await owner.members(SIR)).toEqual([OWNER, LEAD, SA].sort());
    });

    it("the runner config in the slot has what the dispatcher was given and is private; the dispatcher's log holds no token and no brief", async () => {
      const file = join(home, "projects", "workers", "here-w1", ".agent", "runner.json");
      const j = JSON.parse(readFileSync(file, "utf8"));
      const root = (await owner.messages(WORK)).find((m) => /Job here-w1/.test(m.body))!.event_id;
      // #227: runner.json is runtime data the agent may read; the Matrix token is a 0600 file outside the slot.
      expect(statSync(file).mode & 0o777).toBe(0o644);
      expect(j.access_token).toBeUndefined();
      expect(j).toEqual({ homeserver: tw.url, user_id: SLOT1, room_id: WORK, thread_root: root, lead: LEAD, allowed_senders: [LEAD, SA], wake_budget: { max: 5, window_seconds: 600 } });
      const secretFile = join(home, "state", "secrets", "here-w1.json");
      const secret = JSON.parse(readFileSync(secretFile, "utf8")) as { access_token: string };
      expect(statSync(secretFile).mode & 0o777).toBe(0o600);
      const whoami = await (await fetch(`${tw.url}/_matrix/client/v3/account/whoami`, { headers: { authorization: `Bearer ${secret.access_token}` } })).json();
      expect(whoami.user_id).toBe(SLOT1);
      expect(existsSync(join(home, "projects", "workers", "here-w1", "repo", "flaky.txt"))).toBe(true);
      const jsonl = readFileSync(join(dispatcherDir, "dispatch.jsonl"), "utf8");
      expect(jsonl).not.toContain(secret.access_token);
      expect(jsonl).not.toContain("answer with what you changed");
      expect(readJsonl<any>(join(dispatcherDir, "dispatch.jsonl")).filter((l) => l.request === "worker_spawn").slice(0, 1).map((l) => [l.request, l.outcome])).toEqual([["worker_spawn", "granted"]]);
    });

    it("the scripted runs are exactly these, in this order of arrival", () => {
      const mine = calls.filter((c) => !/crash|retry|leftover|dm|note/i.test(c) && c !== "sa-dispatch:here-w2");
      expect(mine.slice().sort()).toEqual(["lead-ask", "lead-report", "sa-check", "sa-dispatch:here-w1", "sa-owner"]);
      expect(calls.indexOf("sa-owner")).toBeLessThan(calls.indexOf("lead-ask"));
      expect(calls.indexOf("lead-ask")).toBeLessThan(calls.indexOf("sa-dispatch:here-w1"));
      expect(calls.indexOf("sa-dispatch:here-w1")).toBeLessThan(calls.indexOf("lead-report"));
      expect(calls.indexOf("lead-report")).toBeLessThan(calls.indexOf("sa-check"));
    });

    it("the ledgers: the superagent's step is the lead's; the lead's own step carries the request, answered as started; the request queue is closed", async () => {
      expect(sa.ledger.steps().map((s) => [s.id, s.title, s.owner])).toEqual([["p1.1", "Fix the flaky test in org/repo", "lead:a"]]);
      expect(lead.ledger.steps().map((s) => [s.id, s.title, s.owner])).toEqual([["p1.1", "Fix the flaky test in org/repo", "lead:a"]]);
      const request = (await owner.messages(WORK)).find((e) => /dispatch-input: worker-request/.test(e.body))!.event_id;
      expect(lead.ledger.workerRequests().map((r) => [r.id, r.kind, r.repo, r.step, r.priority, r.outcome])).toEqual([[request, "claude", "org/repo", "p1.1", 3, "started"]]);
      expect(lead.ledger.events().map((e) => e.type)).toEqual(["schema", "plan_created", "step_added", "worker_requested", "worker_request_answered"]);
      expect(sa.requests.get(request)).toMatchObject({ lead: "a", kind: "claude", repo: "org/repo", step: "p1.1", priority: 3, closed: { outcome: "started" } });
      expect(sa.requests.pending()).toEqual([]);
    });
  });

  // ---- 2 ---------------------------------------------------------------------------------------------------------------------

  describe("2. the CLI crashes mid-turn; the runner says so and the ball is with the lead", () => {
    beforeAll(async () => {
      await owner.say(SIR, ASK2, { mentions: [SA] });
      try { await until("the second worker's config", () => existsSync(join(home, "projects", "workers", "here-w2", ".agent", "runner.json"))); } catch (e) { await diagnose(e); }
      oldW2Token = tokenOf("here-w2");
      try { await waitFor("the lead's report of the crash", () => WORK, /Report: the worker for the crash crashed/); await settle(); } catch (e) { await diagnose(e); }
    });

    it("the runner posted the failure into the job thread, with the CLI's last stderr lines, mentioning the lead; the lead was woken by it", async () => {
      const w = await owner.messages(WORK);
      const job = w.find((m) => m.body.includes("Job here-w2 for a (step p2.1)"))!;
      const stopped = w.find((m) => m.body.startsWith("The worker stopped:"))!;
      expect(shape(job)).toEqual({ from: SA, to: [SLOT2], thread: undefined, body: `${SLOT2} Job here-w2 for a (step p2.1).\n\n${BRIEF2}` });
      expect(shape(stopped)).toEqual({ from: SLOT2, to: [LEAD], thread: job.event_id, body: `The worker stopped: the CLI exited with code 3.\n\nLast lines of its stderr:\nboom line 1\nboom line 2` });
      expect(w.filter((m) => m.thread === job.event_id)).toHaveLength(1); // nothing else: the crash came before any answer
      expect(calls.filter((c) => c === "lead-crashed")).toHaveLength(1);
    });

    it("the ledger of the lead: the step is active, with the crash in its notes, and the ball is with the lead, not with a worker", () => {
      const s = lead.ledger.step("p2.1")!;
      expect(s.state).toBe("active");
      expect(s.notes).toBe("The worker crashed (exit 3); the ball is back with this lead.");
      expect(lead.ledger.derive(s).ball).toBe("lead:a");
      expect(lead.ledger.workerRequests().filter((r) => r.step === "p2.1").map((r) => r.outcome)).toEqual(["started"]);
    });

    it("the lead told the owner in #sir; and agentd shows the worker gone (exited 1: the runner's own code after reporting) with the other still running", async () => {
      const report = (await owner.messages(WORK)).find((m) => m.body.includes("Report: the worker for the crash crashed"))!;
      expect(shape(report)).toEqual({ from: LEAD, to: [SA], thread: undefined, body: `${SA} Report: the worker for the crash crashed; I have the ball and will retry.` });
      const list = JSON.parse(execFileSync(process.execPath, [join(root, "bin", "agentd.mjs"), "list", "--json"], { env: { PATH: process.env.PATH!, HOME: home, AGENTD_STATE: join(home, "state"), AGENTD_CONFIG: join(root, "workers.toml"), AGENTD_TMUX_SOCKET: sock }, encoding: "utf8" }));
      expect(JSON.stringify(list)).toBe(JSON.stringify([{ name: "here-w1", kind: "claude", state: "running" }, { name: "here-w2", kind: "claude", state: "exited 1" }]));
    });
  });

  // ---- 3 ---------------------------------------------------------------------------------------------------------------------

  describe("3. the owner direct-messages the lead", () => {
    let dm: string, ask: string;
    beforeAll(async () => {
      dm = await owner.createRoom({ invite: [LEAD], direct: true });
      try {
        await until("the lead to join the DM", async () => (await owner.members(dm)).includes(LEAD));
        ask = await owner.say(dm, DM3); // no mention
        await waitFor("the lead's answer in the DM", () => dm, /The flaky test is being fixed/);
        await settle();
      } catch (e) { await diagnose(e); }
    });

    it("the lead woke without a mention, answered in the DM (in the thread of the question, naming the owner), and said nothing elsewhere", async () => {
      const m = await owner.messages(dm);
      expect(m.map(shape)).toEqual([
        { from: OWNER, to: [], thread: undefined, body: DM3 },
        { from: LEAD, to: [], thread: ask, body: "The flaky test is being fixed; a worker has the brief." },
      ]);
      expect(calls.filter((c) => c === "lead-dm")).toHaveLength(1);
    });

    it("the owner instruction is recorded in the lead's memory and planned in its own ledger", () => {
      const rows = readJsonl<any>(join(leadMemory, "instructions.jsonl"));
      const mine = rows.filter((r) => r.event_id === ask);
      expect(mine.map((r) => [r.status, r.body])).toEqual([["open", DM3], ["planned", undefined]]);
      expect(lead.ledger.plans().find((p) => p.instruction === ask)).toMatchObject({ title: "Report on the flaky test", thread: ask });
      expect(lead.ledger.steps().filter((s) => s.title === "Tell the owner where the flaky test stands").map((s) => [s.owner, s.state])).toEqual([["lead:a", "todo"]]);
    });

    it("a colleague in a room of two is heard without a mention, as data: the lead answers and no owner instruction is recorded", async () => {
      const before = calls.length;
      const room = await saMatrix.createRoom({ name: "a2a", invite: [LEAD] });
      await until("the lead to join", async () => (await saMembers(room)).includes(LEAD));
      const sent = await saMatrix.send({ roomId: room, body: "psst, lead", mentions: [LEAD] });
      await until("the lead to answer", async () => (await saMessages(room)).some((m) => m.sender === LEAD), 30_000);
      await settle();
      expect(calls.slice(before)).toContain("lead-a2a");
      expect(log.filter((l) => l.includes(`dropped ${sent.eventId}`))).toEqual([]);
      expect(readJsonl<any>(join(leadMemory, "instructions.jsonl")).filter((r) => r.event_id === sent.eventId)).toEqual([]);
      expect((await saMessages(room)).map((m) => [m.sender, m.body])).toEqual([[SA, `${LEAD} psst, lead`], [LEAD, "Noted."]]);
    });

    const saMembers = async (room: string) => Object.keys((await (await fetch(`${tw.url}/_matrix/client/v3/rooms/${encodeURIComponent(room)}/joined_members?user_id=${encodeURIComponent(SA)}`, { headers: { authorization: `Bearer ${AS.sa.as}` } })).json()).joined ?? {});
    const saMessages = async (room: string) => ((await (await fetch(`${tw.url}/_matrix/client/v3/rooms/${encodeURIComponent(room)}/messages?dir=f&limit=50&user_id=${encodeURIComponent(SA)}`, { headers: { authorization: `Bearer ${AS.sa.as}` } })).json()).chunk as any[]).filter((e) => e.type === "m.room.message").map((e) => ({ sender: e.sender as string, body: e.content.body as string }));
  });

  // ---- 4 ---------------------------------------------------------------------------------------------------------------------

  describe("4. a slot with leftover work is archived and the previous lead is told", () => {
    let ask: string;
    beforeAll(async () => {
      ask = await owner.say(SIR, `${LEAD} ${ASK4}`, { mentions: [LEAD] });
      try { await waitFor("the lead's note of the archive", () => WORK, /Noted: I will look at the archived work/); await waitFor("the retry's report", () => WORK, /Report: here-w2 finished step p2.1/); await settle(); } catch (e) { await diagnose(e); }
    });

    it("the retry's new token works and the dead worker's old token of the same slot does not", async () => {
      expect(oldW2Token).not.toBe("");
      expect(await whoamiStatus(tokenOf("here-w2"))).toBe(200);
      expect(await whoamiStatus(oldW2Token)).toBe(401);
    });

    it("the dead worker's directory moved to .archive/ with its uncommitted file, and the slot was cloned afresh", () => {
      const workers = join(home, "projects", "workers");
      const archived = readdirSync(join(workers, ".archive"));
      expect(archived).toEqual([`here-w2-here-w2-${new Date().toISOString().slice(0, 10)}`]);
      const dir = join(workers, ".archive", archived[0]);
      expect(readFileSync(join(dir, "repo", "wip.txt"), "utf8")).toBe("half a fix\n");
      expect(existsSync(join(workers, "here-w2", "repo", "wip.txt"))).toBe(false);
      expect(existsSync(join(workers, "here-w2", "repo", "flaky.txt"))).toBe(true);
    });

    it("every spawn was granted, and the superagent's text after the third carried what the dispatcher reported (the next test reads it back from #sir)", () => {
      const grants = readJsonl<any>(join(dispatcherDir, "dispatch.jsonl")).filter((l) => l.request === "worker_spawn");
      expect(grants.map((g) => [g.args.slot, g.outcome])).toEqual([["here-w1", "granted"], ["here-w2", "granted"], ["here-w2", "granted"]]);
      expect(grants.some((g) => JSON.stringify(g).includes("half a fix"))).toBe(false);
    });

    it("the superagent told the previous lead in its work room, mentioning it; the lead recorded it on its step; the retry's worker answered and the lead reported", async () => {
      const work = await owner.messages(WORK);
      const told = work.find((m) => m.body.includes("held unpushed work"))!;
      expect(told.sender).toBe(SA);
      expect(told.mentions).toEqual([LEAD]);
      expect(told.body).toMatch(new RegExp(`^${LEAD} Lead a: slot here-w2 held unpushed work of job here-w2; it was moved to ${join(home, "projects", "workers", ".archive", "here-w2-here-w2-")}\\d{4}-\\d\\d-\\d\\d\\. The ball for that work is with you\\.$`));
      expect(lead.ledger.step("p2.1")!.notes).toBe("The archived work of the crashed job is to be looked at; ball with this lead.");
      const report = work.find((m) => m.body.includes("Report: here-w2 finished step p2.1"))!;
      expect(shape(report)).toMatchObject({ from: LEAD, to: [SA], thread: undefined });
      expect(calls.filter((c) => c === "lead-retry" || c === "lead-leftover")).toEqual(["lead-retry", "lead-leftover"]);
    });
  });

  // ---- 5 ---------------------------------------------------------------------------------------------------------------------

  describe("5. the superagent is restarted while events arrive", () => {
    const sent: string[] = [];
    beforeAll(async () => {
      try {
        sent.push(await owner.say(SIR, ASK5("A"), { mentions: [SA] }));
        await waitFor("the first note to be answered", () => SIR, /Noted: Note A\./);
        await settle();
        await stopSuperagent();
        sent.push(await owner.say(SIR, ASK5("B"), { mentions: [SA] }));
        sent.push(await owner.say(SIR, ASK5("C"), { mentions: [SA] }));
        await new Promise((r) => setTimeout(r, 500));
        await startSuperagent();
        await waitFor("the notes B and C to be answered", () => SIR, /Noted: Note [BC]\./, 2, 60_000);
        await settle();
      } catch (e) { await diagnose(e); }
    });

    it("every note is answered exactly once, at the top level of #sir, by the superagent; none is lost, none twice", async () => {
      const sir = await sirBodies();
      const acks = sir.filter((m) => /^Noted: Note [ABC]\.$/.test(m.body));
      // B and C are answered by lanes of their own: the order of the two answers is not fixed; each answer is top-level
      expect(acks.map((m) => [m.sender, m.thread, m.body]).sort((x, y) => x[2]!.localeCompare(y[2]!))).toEqual([[SA, undefined, "Noted: Note A."], [SA, undefined, "Noted: Note B."], [SA, undefined, "Noted: Note C."]]);
      expect(calls.filter((c) => c === "sa-note")).toHaveLength(3);
    });

    it("the instructions are recorded once each, as answered; a replayed transaction and a replayed event add nothing", async () => {
      const rows = () => readJsonl<any>(join(saMemory, "instructions.jsonl")).filter((r) => sent.includes(r.event_id));
      // B and C run in lanes of their own, so the rows of different events may interleave; for each event: opened, then answered, once
      const perEvent = () => sent.map((id) => rows().filter((r) => r.event_id === id).map((r) => r.status));
      expect(perEvent()).toEqual([["open", "answered"], ["open", "answered"], ["open", "answered"]]);
      // the server may send a transaction again (it did not see the answer): the same id, and the same events under a new id
      const file = join(saState, "appservice", `${SA.replace(/[^\w.@-]/g, "_")}.jsonl`);
      const stored = readJsonl<any>(file);
      const txn = stored.filter((r) => r.t === "txn").map((r) => r.id as string);
      const events = await Promise.all(sent.map((id) => owner.event(SIR, id)));
      const put = (id: string) => fetch(`http://127.0.0.1:${ports.sa}/_matrix/app/v1/transactions/${id}`, { method: "PUT", headers: { authorization: `Bearer ${AS.sa.hs}`, "content-type": "application/json" }, body: JSON.stringify({ events }) });
      expect((await put(txn[txn.length - 1])).status).toBe(200);
      expect((await put("replayed-under-a-new-id")).status).toBe(200);
      await new Promise((r) => setTimeout(r, 300));
      await settle();
      expect(calls.filter((c) => c === "sa-note")).toHaveLength(3);
      expect(rows()).toHaveLength(6);
      expect(stored.filter((r) => r.t === "m" && sent.includes(r.eventId)).map((r) => r.eventId)).toEqual(sent);
      expect((await sirBodies()).filter((m) => /^Noted: Note [ABC]\.$/.test(m.body))).toHaveLength(3);
    });
  });

  // ---- 6 ---------------------------------------------------------------------------------------------------------------------

  describe("6. the runner itself is killed: no post comes, and the lead's program still learns that its worker is gone", () => {
    let step: string, postsBefore: number, w1Token: string;
    beforeAll(async () => {
      try {
        w1Token = tokenOf("here-w1");
        expect(await whoamiStatus(w1Token)).toBe(200);
        // only the step of this scenario is open work: the other steps of the lead's ledger would wake it for other reasons
        for (const s of lead.ledger.steps()) if (s.state === "todo") lead.ledger.setState(s.id, "dropped", { actor: "lead:a", reason: "not part of this scenario" });
        step = lead.ledger.createPlan({ title: "Watch the long job", steps: [{ title: "Run the long job", kind: "job", owner: "lead:a", handle: { worker: "here-w1" }, done_when: { type: "owner_confirms" } }] }, "lead:a").steps[0].id;
        lead.ledger.setState(step, "active", { actor: "lead:a" });
        postsBefore = (await owner.messages(WORK)).filter((m) => m.sender === SLOT1).length;
        const panes = spawnSync("tmux", ["-L", sock, "list-panes", "-a", "-F", "#{session_name} #{pane_pid}"], { encoding: "utf8" }).stdout.split("\n").map((l) => l.split(" "));
        const pid = Number(panes.find((p) => p[0] === "here-w1")![1]);
        spawnSync("pkill", ["-9", "-P", String(pid)]); // the runner's children first (the CLI), then the pane's own process: the runner is killed, it says nothing
        process.kill(pid, "SIGKILL");
        await until("agentd to show here-w1 gone", () => !JSON.stringify(JSON.parse(execFileSync(process.execPath, [join(root, "bin", "agentd.mjs"), "list", "--json"], { env: { PATH: process.env.PATH!, HOME: home, AGENTD_STATE: join(home, "state"), AGENTD_CONFIG: join(root, "workers.toml"), AGENTD_TMUX_SOCKET: sock }, encoding: "utf8" }))).includes('"here-w1","kind":"claude","state":"running"'));
        await lead.stallTick();
        await waitFor("the lead's report", () => WORK, /Report: the program says here-w1 is gone/);
        await settle();
      } catch (e) { await diagnose(e); }
    });

    it("the runner posted nothing; the lead was woken by the stall check, which read the dispatcher's table of its workers", async () => {
      expect((await owner.messages(WORK)).filter((m) => m.sender === SLOT1)).toHaveLength(postsBefore);
      expect(calls.filter((c) => c === "lead-gone")).toHaveLength(1);
      expect(lead.ledger.observed.get(step)?.workerAlive).toBe(false);
      expect(readJsonl<any>(join(dispatcherDir, "dispatch.jsonl")).some((l) => l.caller === "lead-a" && l.request === "lead_workers" && l.outcome === "granted")).toBe(true);
    });

    it("the dispatcher revoked the dead worker's token when it saw it gone: the old runner could not talk again", async () => {
      expect(await whoamiStatus(w1Token)).toBe(401);
    });

    it("the ball is with the lead, not with the dead worker", () => {
      expect(lead.ledger.derive(lead.ledger.step(step)!).ball).toBe("lead:a");
      expect(lead.ledger.step(step)!.notes).toBe("The program saw that worker here-w1 no longer runs; the ball is with this lead.");
    });
  });

  it("the whole run is fast enough for a script people run: well under two minutes", () => {
    expect(Date.now() - t0).toBeLessThan(120_000);
  });
});

