import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig, loadLead } from "../../src/config.js";
import { Daemon } from "../../src/daemon.js";
import { DispatchAudit } from "../../src/dispatcher/audit.js";
import { DispatcherClient } from "../../src/dispatcher/client.js";
import { parseDispatch } from "../../src/dispatcher/config.js";
import { Dispatcher } from "../../src/dispatcher/dispatcher.js";
import { buildOwner } from "../../src/dispatcher/main.js";
import { declareProcess, resetProcessRole } from "../../src/dispatcher/process.js";
import { DispatcherServer } from "../../src/dispatcher/server.js";
import { Approvals, WorkerBook } from "../../src/dispatcher/state.js";
import type { AgentdEntry, AgentdPort, PrepareArgs, PrepareReport } from "../../src/dispatcher/agentd.js";
import { main as agentdMain } from "../../src/agentd/main.js";
import { parseWorkers } from "../../src/agentd/workers.js";
import { LeadDaemon } from "../../src/lead.js";
import { makeMatrix } from "../../src/matrix/factory.js";
import { readJsonl } from "../../src/util.js";
import { FakeGh, faux, makeConfigDir, tmp } from "../helpers.js";
import { FakeHomeserver } from "./fake-homeserver.js";

/**
 * The whole basic flow, everything in-process except the real tmux and the real agentd command (run in-process through its
 * own `main`, so its arguments are parsed as on the command line): the owner asks in #sir, the superagent plans a step owned
 * by the lead, the lead asks for a worker, the dispatch lane starts one (slot account through the appservice, thread opened,
 * runner configured and prepared, spawned under tmux as `worker-runner`), the runner receives the brief, the fake CLI
 * answers, the runner posts mentioning the lead, the lead is woken and reports in #sir.
 */
const hasTmux = spawnSync("tmux", ["-V"]).status === 0;

const SERVER = "localhost";
const OWNER = `@owner:${SERVER}`, SA = `@superagent:${SERVER}`, LEAD = `@lead-a:${SERVER}`, SLOT = `@here-w1:${SERVER}`;
const SIR = `!sir:${SERVER}`, WORK = `!sirlead:${SERVER}`;
const FAKE_CLI = fileURLToPath(new URL("../runner/fake-cli.mjs", import.meta.url));
const RUNNER_SRC = fileURLToPath(new URL("../../src/runner/cli.ts", import.meta.url));
const BRIEF = "Fix the flaky test in org/repo; answer with what you changed.";

/** One scripted model for all three agents: it reads what the run was woken with and answers the next step of that script. */
function script(f: ReturnType<typeof faux>, calls: string[]) {
  const text = (m: any): string => (typeof m.content === "string" ? m.content : (m.content ?? []).map((b: any) => b.text ?? "").join(""));
  f.reg.setResponses(Array.from({ length: 200 }, () => (ctx: any) => {
    const sys = String(ctx.systemPrompt);
    // The current message only: the run's context (the first user message) now carries the room's recent history, and a
    // scripted model that reads it would mistake yesterday's items for today's.
    // The context and the current items share one user message: the branches below are about the items, which follow
    // the last "# Now" line (the history above it is not this run's work).
    const lastUser = ctx.messages.filter((m: any) => m.role === "user").map(text).at(-1) ?? "";
    const users = lastUser.slice(Math.max(0, lastUser.lastIndexOf("# Now")));
    const at = ctx.messages.filter((m: any) => m.role === "toolResult").length;
    const lead = sys.startsWith("You are a lead");
    const pick = <T>(steps: T[]): any => (at < steps.length ? steps[at] : f.say("done"));
    const id = (re: RegExp) => re.exec(users)?.[1] ?? "?";
    let kind: string, steps: any[];
    if (!lead && users.includes("Worker requests are waiting")) {
      kind = "sa-dispatch";
      const req = id(/^- (\$\S+) \[priority/m);
      steps = [
        f.call("worker_spawn", { kind: "claude", slot: "here-w1", lead: "a", repos: ["org/repo"], step: id(/, step (\S+) \(asked/), brief: id(/brief: (.*)$/m) }),
        f.call("dispatch_answer", { id: req, outcome: "started", worker: "here-w1" }),
      ];
    } else if (!lead && users.includes("[owner, event")) {
      kind = "sa-owner";
      steps = [
        f.call("matrix_send", { room: "owner", body: "On it: lead a takes the flaky test.", mentions: [] }),
        f.call("task_plan", { instruction: id(/\[owner, event (\$\S+)\]/), title: "Fix the flaky test", steps: [{ title: "Fix the flaky test in org/repo", owner: "lead:a", done_when: { type: "owner_confirms" } }] }),
        f.call("matrix_send", { room: "work", lead: "a", body: "Lead a: please take the flaky test in org/repo (step sa:p1.1).", mentions: [LEAD], needs: "action" }),
      ];
    } else if (!lead && users.includes(`[${LEAD}, event`)) {
      // the lead's report in its work room: the superagent checks it and tells the owner in #sir
      kind = "sa-check";
      steps = [
        f.call("task_query", { view: "leads" }),
        f.call("matrix_send", { room: "owner", body: "Lead a's worker finished the flaky test in org/repo.", mentions: [OWNER] }),
      ];
    } else if (lead && users.includes("done 1:")) {
      kind = "lead-report";
      steps = [f.call("matrix_send", { report: true, body: "Report: the worker finished the flaky-test job in org/repo.", mentions: [SA], needs: "action" })];
    } else if (lead && users.includes(`[${SA}, event`)) {
      kind = "lead-ask";
      steps = [
        f.call("task_plan", { title: "Flaky test", steps: [{ title: "Fix the flaky test in org/repo", done_when: { type: "owner_confirms" } }] }),
        f.call("worker_request", { kind: "claude", repo: "org/repo", step: "p1.1", priority: 3, brief: BRIEF }),
        f.call("matrix_send", { body: "Asked for a worker.", mentions: [] }),
      ];
    } else throw new Error(`unscripted run (${lead ? "lead" : "superagent"}): ${users.slice(-300)}`);
    if (at === 0) calls.push(kind);
    return pick(steps);
  }));
}

/** `agentd`, in-process: the dispatcher's port over the command's own `main`, with real tmux (a private server) and a local git base. */
class AgentdOverMain implements AgentdPort {
  constructor(private env: NodeJS.ProcessEnv, private workers: ReturnType<typeof parseWorkers>, private log: string[] = []) {}
  private async run(argv: string[], stdin?: string): Promise<string> {
    const r = await agentdMain(argv, this.env, { workers: () => this.workers, ...(stdin !== undefined ? { stdin: () => stdin } : {}) });
    if (r.code !== 0) { this.log.push(`[agentd] ${argv[0]} exited ${r.code}: ${r.stderr.trim()}`); throw new Error(`agentd ${argv[0]} exited ${r.code}: ${r.stderr.trim()}`); }
    return r.stdout;
  }
  async spawn(_m: string, a: { kind: string; name: string; cwd?: string }) { await this.run(["spawn", a.kind, "--name", a.name, ...(a.cwd ? ["--cwd", a.cwd] : [])]); }
  async prepare(_m: string, a: PrepareArgs): Promise<PrepareReport> {
    return JSON.parse(await this.run(["prepare", a.slot, "--repos", a.repos.join(","), ...(a.facts ? ["--facts", a.facts] : []), ...(a.job ? ["--job", a.job] : []), ...(a.runner !== undefined ? ["--runner-config-stdin"] : [])], a.runner));
  }
  async list(): Promise<AgentdEntry[]> { return JSON.parse(await this.run(["list", "--json"])); }
  tail(_m: string, name: string, lines?: number) { return this.run(["tail", name, ...(lines ? ["--lines", String(lines)] : [])]); }
  async send(_m: string, name: string, text: string) { await this.run(["send", name, text]); }
  async kill(_m: string, name: string) { await this.run(["kill", name]); }
}

const until = async (what: string, f: () => boolean, ms = 20_000) => {
  const t = Date.now();
  while (!f()) {
    if (Date.now() - t > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe.skipIf(!hasTmux)("the basic flow, end to end", () => {
  let hs: FakeHomeserver;
  let sa: Daemon, lead: LeadDaemon;
  let saMatrix: ReturnType<typeof makeMatrix>, leadMatrix: ReturnType<typeof makeMatrix>;
  let server: DispatcherServer;
  let f: ReturnType<typeof faux>;
  let home: string, dispatcherDir: string, saMemory: string, leadMemory: string;
  let sock: string;
  const calls: string[] = [];
  const log: string[] = [];
  let timeline = 0;

  beforeAll(async () => {
    const t0 = Date.now();
    sock = `agentd-e2e-${process.pid}`;
    home = realpathSync(tmp()); // prepare refuses a root reached through a symlink (/var is one on macOS)
    dispatcherDir = tmp();
    saMemory = tmp();
    leadMemory = tmp();
    hs = new FakeHomeserver(SERVER);
    await hs.start();
    for (const u of [OWNER, SA, LEAD]) hs.addUser(u);
    hs.createRoom(SIR, [OWNER, SA, LEAD]);
    hs.createRoom(WORK, [LEAD, SA, OWNER]); // the owner reads the work room; a room of two would be a DM

    // the configuration of the project: the appservice backend for both programs, one lead with its own work room
    const config = makeConfigDir({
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
homeserver_url = "${hs.url}"
user_id = "${SA}"
listen = "127.0.0.1:0"
as_token_env = "SA_AS"
hs_token_env = "SA_HS"
[budget]
tool_calls_per_message = 8
min_interval_seconds = 0
`,
      "leads/a.toml": `name = "lead-a"\nrepos = ["org/repo"]\nmodel = "faux/m"\naskers = ["${SA}"]\nwork_room = "${WORK}"\nlisten = "127.0.0.1:0"\n`,
    });
    const env = { SA_AS: "sa-as", SA_HS: "sa-hs" };
    const project = loadConfig(config).project;

    // the agents' appservices come up first, so the server can be told where to push
    saMatrix = makeMatrix({ project, stateDir: tmp(), env, log: (m) => log.push(`[sa as] ${m}`) });
    await saMatrix.start!();
    leadMatrix = makeMatrix({ project, stateDir: tmp(), env: { SA_AS: "lead-as", SA_HS: "lead-hs" }, lead: loadLead(config, "a", project), log: (m) => log.push(`[lead as] ${m}`) });
    await leadMatrix.start!();
    hs.registerAppservice({ name: "superagent", asToken: "sa-as", hsToken: "sa-hs", url: `http://127.0.0.1:${(saMatrix as any).port}`, users: ["@superagent:localhost", "@[^:]+-w[0-9]+:localhost"] });
    hs.registerAppservice({ name: "lead-a", asToken: "lead-as", hsToken: "lead-hs", url: `http://127.0.0.1:${(leadMatrix as any).port}`, users: ["@lead-a:localhost"] });

    // a local git base: what `agentd prepare` clones
    const base = join(tmp(), "git");
    const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...a], { cwd, stdio: "pipe" });
    mkdirSync(join(base, "org"), { recursive: true });
    git(base, "init", "-q", "--bare", "-b", "main", "org/repo.git");
    const seed = tmp();
    git(seed, "clone", "-q", join(base, "org/repo.git"), ".");
    writeFileSync(join(seed, "flaky.txt"), "flaky\n");
    git(seed, "add", ".");
    git(seed, "commit", "-q", "-m", "seed");
    git(seed, "push", "-q", "origin", "HEAD:main");

    // the worker runner as one bundled file, run by node under tmux; the CLI it starts is the fake one behind a one-line wrapper
    const bundle = join(tmp(), "runner.mjs");
    await build({ entryPoints: [RUNNER_SRC], bundle: true, platform: "node", format: "esm", outfile: bundle, packages: "external", logLevel: "silent" });
    const wrapper = join(tmp(), "claude");
    writeFileSync(wrapper, `#!/bin/sh\nexec '${process.execPath}' '${FAKE_CLI}'\n`);
    chmodSync(wrapper, 0o755);
    const workers = parseWorkers(`[kind.claude]\ncommand = ["${process.execPath}", "${bundle}", "--cli", "claude", "--command", "${wrapper}", "--no-matrix-tools", "--turn-timeout-seconds", "30"]\n`);
    const agentd = new AgentdOverMain({ HOME: home, AGENTD_STATE: join(home, "state"), AGENTD_GIT_BASE: base, AGENTD_TMUX_SOCKET: sock }, workers, log);

    // the dispatcher, built as the program builds it: slot accounts through the superagent's registration
    declareProcess("dispatcher");
    process.env.E2E_SA_AS = "sa-as";
    const dcfg = parseDispatch(`[matrix]
homeserver_url = "${hs.url}"
user_id = "${SA}"
as_token_env = "E2E_SA_AS"
[machine.here]
local = true
[kind.claude]
machine = "here"
template = "worker"
slots = ["${SLOT}"]
senders = ["${SA}"]
[caller.superagent]
may_start = ["claude"]
[lead.a]
repos = ["org/repo"]
room = "${WORK}"
user = "${LEAD}"
`, { home });
    const { owner, runner } = buildOwner(dcfg, dispatcherDir);
    const d = new Dispatcher({ cfg: dcfg, owner, runner, agentd, book: new WorkerBook(dispatcherDir), approvals: new Approvals(dispatcherDir), home });
    server = new DispatcherServer({ dir: dispatcherDir, callers: Object.keys(dcfg.callers), handler: d.handle, audit: new DispatchAudit(join(dispatcherDir, "dispatch.jsonl")) });
    await server.start();
    resetProcessRole();
    declareProcess("superagent");

    // the superagent and the lead, with the faux model
    f = faux();
    script(f, calls);
    const resolveModel = () => f.reg.getModel();
    const interval = () => () => {};
    sa = new Daemon({ configDir: config, memoryDir: saMemory, stateDir: tmp(), matrix: saMatrix, workers: new DispatcherClient({ dir: dispatcherDir }), gh: new FakeGh(), resolveModel, interval, log: (m) => log.push(`[sa] ${m}`) });
    lead = new LeadDaemon({ configDir: config, lead: "a", memoryDir: leadMemory, stateDir: tmp(), matrix: leadMatrix, gh: new FakeGh(), resolveModel, interval, log: (m) => log.push(`[lead] ${m}`) });
    await sa.start();
    await lead.start();

    // the owner asks
    hs.say(OWNER, SIR, "Please get the flaky test in org/repo fixed.", { mentions: [SA] });
    try {
      await until("the superagent's report of the result in #sir", () => hs.messages(SIR).some((e) => e.content.body?.includes("Lead a's worker finished")));
    } catch (e) {
      throw new Error(`${(e as Error).message}\ncalls: ${calls.join(", ")}\n#sir: ${JSON.stringify(hs.messages(SIR).map((m) => [m.sender, m.content.body]))}\nwork: ${JSON.stringify(hs.messages(WORK).map((m) => [m.sender, m.content.body]))}\nserver: ${hs.requests.slice(-12).join(" | ")}\ndispatch.jsonl: ${existsSync(join(dispatcherDir, "dispatch.jsonl")) ? readFileSync(join(dispatcherDir, "dispatch.jsonl"), "utf8") : "(none)"}\ntmux: ${spawnSync("tmux", ["-L", sock, "list-sessions"]).stdout}\nworker: ${existsSync(join(home, "state", "here-w1", "log")) ? readFileSync(join(home, "state", "here-w1", "log"), "utf8").slice(-1500) : "(no log)"}\n${log.join("\n")}`);
    }
    await hs.settled();
    await sa.lanes.idle();
    await lead.lanes.idle();
    timeline = Date.now() - t0;
  }, 40_000);

  afterAll(async () => {
    await sa?.stop();
    await lead?.stop();
    await saMatrix?.stop?.();
    await leadMatrix?.stop?.();
    await server?.stop();
    spawnSync("tmux", ["-L", sock, "kill-server"]);
    await hs?.stop();
    f?.reg.unregister();
    resetProcessRole();
  });

  const shape = (e: { sender: string; content: any }) => ({ from: e.sender, to: e.content["m.mentions"]?.user_ids, thread: e.content["m.relates_to"]?.event_id, body: e.content.body });

  it("#sir carries the owner's conversation only: the ask, the acknowledgement, and the superagent's report of the result", () => {
    const sir = hs.messages(SIR);
    expect(sir).toHaveLength(3); // no lead's message is here: requests and reports live in the work room
    expect(shape(sir[0])).toEqual({ from: OWNER, to: [SA], thread: undefined, body: "Please get the flaky test in org/repo fixed." });
    expect(shape(sir[1])).toEqual({ from: SA, to: [], thread: undefined, body: "On it: lead a takes the flaky test." });
    expect(shape(sir[2])).toEqual({ from: SA, to: [], thread: undefined, body: "Lead a's worker finished the flaky test in org/repo." });
  });

  it("the work room carries the hand-off and the lead's side: the request, the answer, the report; and the job thread", () => {
    const work = hs.messages(WORK);
    const by = (re: RegExp, from?: string) => work.find((e) => re.test(e.content.body) && (!from || e.sender === from))!;
    const handoff = by(/please take the flaky test/), request = by(/dispatch-input: worker-request/), answerAck = by(/Asked for a worker/);
    const answer = by(/lead-input: worker-answer/), report = by(/Report: the worker finished/);
    const root = by(/Job here-w1/), workerAnswer = work.find((e) => e.sender === SLOT)!;
    expect(shape(handoff)).toEqual({ from: SA, to: [LEAD], thread: undefined, body: `${LEAD} Lead a: please take the flaky test in org/repo (step sa:p1.1).` });
    expect(shape(request)).toEqual({ from: LEAD, to: [SA], thread: undefined, body: `${SA} dispatch-input: worker-request\nlead: a\nkind: claude\nrepo: org/repo\nstep: p1.1\npriority: 3\n\n${BRIEF}` });
    expect(shape(answerAck)).toEqual({ from: LEAD, to: [], thread: handoff.event_id, body: "Asked for a worker." }); // the lead replies in the hand-off's thread
    expect(shape(answer)).toEqual({ from: SA, to: [LEAD], thread: request.event_id, body: `${LEAD} lead-input: worker-answer ${request.event_id} started\nRequest ${request.event_id} (claude for org/repo, step p1.1): worker here-w1 (kind claude, model claude) started. Its job thread is open in your work room with your brief: follow it there.` });
    expect(shape(report)).toEqual({ from: LEAD, to: [SA], thread: undefined, body: `${SA} Report: the worker finished the flaky-test job in org/repo.` });
    expect(shape(root)).toEqual({ from: SA, to: [SLOT], thread: undefined, body: `${SLOT} Job here-w1 for a (step p1.1).\n\n${BRIEF}` });
    expect(shape(workerAnswer)).toEqual({ from: SLOT, to: [LEAD], thread: root.event_id, body: `done 1: [message from ${SA}, event ${root.event_id}]\n${root.content.body}` });
  });

  it("the slot's account was made through the appservice: registered, logged in, in the work room and nowhere else", () => {
    expect(hs.users.has(SLOT)).toBe(true);
    expect([...hs.tokens.values()].filter((u) => u === SLOT)).toHaveLength(1);
    expect(hs.members(WORK).sort()).toEqual([LEAD, OWNER, SA, SLOT].sort());
    expect(hs.members(SIR)).not.toContain(SLOT);
    expect(hs.requests).toContain("POST /_matrix/client/v3/register");
    expect(hs.requests).toContain("POST /_matrix/client/v3/login");
  });

  it("the runner config in the slot has what the dispatcher was given, holds no token (#227), and the token is in no log of the dispatcher", () => {
    const file = join(home, "projects", "workers", "here-w1", ".agent", "runner.json");
    const j = JSON.parse(readFileSync(file, "utf8"));
    const root = hs.messages(WORK).find((e) => /Job here-w1/.test(e.content.body))!.event_id;
    expect(statSync(file).mode & 0o777).toBe(0o644); // runtime data only
    expect(j.access_token).toBeUndefined(); // #227: the token is not a file the agent may read
    expect(j).toEqual({
      homeserver: hs.url, user_id: SLOT, room_id: WORK, thread_root: root, lead: LEAD, allowed_senders: [LEAD, SA], wake_budget: { max: 5, window_seconds: 600 },
    });
    // the token lives in agentd's state dir, outside the slot
    const secret = JSON.parse(readFileSync(join(home, "state", "secrets", "here-w1.json"), "utf8"));
    expect(hs.tokens.get(secret.access_token)).toBe(SLOT);
    expect(existsSync(join(home, "projects", "workers", "here-w1", "org"))).toBe(false);
    expect(existsSync(join(home, "projects", "workers", "here-w1", "repo", "flaky.txt"))).toBe(true);
    expect(readFileSync(join(dispatcherDir, "dispatch.jsonl"), "utf8")).not.toContain(secret.access_token);
    expect(readFileSync(join(dispatcherDir, "dispatch.jsonl"), "utf8")).not.toContain("Fix the flaky test in org/repo; answer");
    const grants = readJsonl<any>(join(dispatcherDir, "dispatch.jsonl")).filter((l) => l.request === "worker_spawn").map((l) => [l.request, l.outcome]);
    expect(grants).toEqual([["worker_spawn", "granted"]]);
  });

  it("the scripted runs are exactly these, in this order of arrival", () => {
    expect(calls.slice().sort()).toEqual(["lead-ask", "lead-report", "sa-check", "sa-dispatch", "sa-owner"]);
    expect(calls.indexOf("sa-owner")).toBeLessThan(calls.indexOf("lead-ask"));
    expect(calls.indexOf("lead-ask")).toBeLessThan(calls.indexOf("sa-dispatch"));
    expect(calls.indexOf("sa-dispatch")).toBeLessThan(calls.indexOf("lead-report"));
    expect(calls.indexOf("lead-report")).toBeLessThan(calls.indexOf("sa-check"));
  });

  it("the ledgers: the superagent's step is the lead's; the lead's own step carries the request, answered as started; the request queue is closed", () => {
    expect(sa.ledger.steps().map((s) => [s.id, s.title, s.owner])).toEqual([["p1.1", "Fix the flaky test in org/repo", "lead:a"]]);
    expect(lead.ledger.steps().map((s) => [s.id, s.title, s.owner])).toEqual([["p1.1", "Fix the flaky test in org/repo", "lead:a"]]);
    const request = hs.messages(WORK).find((e) => /dispatch-input/.test(e.content.body))!.event_id;
    expect(lead.ledger.workerRequests().map((r) => [r.id, r.kind, r.repo, r.step, r.priority, r.outcome])).toEqual([[request, "claude", "org/repo", "p1.1", 3, "started"]]);
    expect(lead.ledger.events().map((e) => e.type)).toEqual(["schema", "plan_created", "step_added", "worker_requested", "worker_request_answered"]);
    expect(sa.requests.get(request)).toMatchObject({ lead: "a", kind: "claude", repo: "org/repo", step: "p1.1", priority: 3, closed: { outcome: "started" } });
    expect(sa.requests.pending()).toEqual([]);
  });

  it("is fast enough to stay in the suite: the whole flow, real tmux and three processes included, takes a few seconds, not tens", () => {
    expect(timeline).toBeLessThan(12_000);
  });
});
