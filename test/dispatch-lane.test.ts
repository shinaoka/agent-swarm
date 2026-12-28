import { beforeEach, describe, expect, it } from "vitest";
import { Daemon } from "../src/daemon.js";
import { LeadDaemon } from "../src/lead.js";
import { loadConfig } from "../src/config.js";
import { parseDispatch } from "../src/dispatcher/config.js";
import { Dispatcher } from "../src/dispatcher/dispatcher.js";
import { declareProcess, resetProcessRole } from "../src/dispatcher/process.js";
import { Approvals, WorkerBook } from "../src/dispatcher/state.js";
import { Ledger } from "../src/ledger/ledger.js";
import { Memory } from "../src/memory.js";
import { ThreadLog } from "../src/matrix/threadlog.js";
import { buildLeadTools, dispatchTools } from "../src/tools/index.js";
import { RequestBook, formatAnswer, parseRequest } from "../src/worker-requests.js";
import { systemClock } from "../src/util.js";
import { FakeAgentd, FakeOwner } from "./dispatcher-fakes.js";
import { DISPATCH_BASE, FakeGh, FakeMatrix, faux, makeConfigDir, router, tmp } from "./helpers.js";

const LEAD_A = `name = "lead-a"
repos = ["org/repo"]
model = "faux/m"
askers = ["ACC"]
account_id = "@lead-a:x"
`;
const MACHINES = `[machine.here]\nnote = "the superagent's own machine"\nkinds = ["claude"]\n`;
const T0 = Date.parse("2026-03-01T10:00:00Z");
const minutes = (n: number) => new Date(T0 + n * 60_000);

// ---- the lead's side ---------------------------------------------------------------------------

function leadCtx() {
  const cfg = loadConfig(makeConfigDir());
  const root = tmp();
  const memory = new Memory(root);
  memory.init();
  const matrix = new FakeMatrix();
  const ledger = new Ledger(root);
  const ctx: any = {
    cfg, memory, ledger, matrix, threadLog: new ThreadLog(tmp()), clock: systemClock, runId: "r1", actor: "lead:lead-a", gh: new FakeGh(), reader: new FakeGh(),
    repos: ["org/repo"], upstream: [], scratchDir: tmp(), subagents: { start: async () => "s" }, onOwnerReply: () => {},
  };
  const call = async (name: string, args: object) => (await buildLeadTools(ctx).find((t) => t.name === name)!.execute("c", args as never)).content[0] as { text: string };
  return { ctx, matrix, ledger, call };
}

describe("worker_request", () => {
  it("posts in #sir mentioning the superagent, and records an event on the lead's own ledger", async () => {
    const { matrix, ledger, call } = leadCtx();
    const out = await call("worker_request", { kind: "claude", repo: "org/repo", priority: 2, brief: "Fix the flaky test." });
    expect(matrix.sent).toHaveLength(1);
    expect(matrix.sent[0]).toMatchObject({ roomId: "!owner:x", mentions: ["ACC"] });
    expect(parseRequest(matrix.sent[0].body)).toEqual({ lead: "lead-a", kind: "claude", repo: "org/repo", priority: 2, brief: "Fix the flaky test." });
    expect(ledger.workerRequests()).toMatchObject([{ id: "$sent1", kind: "claude", repo: "org/repo", priority: 2, brief: "Fix the flaky test." }]);
    expect(ledger.events().map((e) => e.type)).toContain("worker_requested");
    expect(out.text).toContain("$sent1");
  });

  it("a second identical request is neither lost nor duplicated; a different one is a new request", async () => {
    const { matrix, ledger, call } = leadCtx();
    const a = { kind: "claude", repo: "org/repo", brief: "Same job." };
    await call("worker_request", a);
    const again = await call("worker_request", a);
    expect(JSON.parse(again.text)).toMatchObject({ requested: "$sent1", duplicate: true });
    expect(matrix.sent).toHaveLength(1);
    expect(ledger.workerRequests()).toHaveLength(1);
    await call("worker_request", { ...a, brief: "Another job." });
    expect(matrix.sent).toHaveLength(2);
    expect(ledger.workerRequests().map((r) => r.id)).toEqual(["$sent1", "$sent2"]);
    // once answered, the same request may be made again
    ledger.answerWorkerRequest("$sent1", "started", "w1", "superagent");
    await call("worker_request", a);
    expect(matrix.sent).toHaveLength(3);
  });

  it("a failed post keeps the request in the ledger under a local id (#239), and can be asked again", async () => {
    const { matrix, ledger, call } = leadCtx();
    matrix.send = async () => { throw new Error("matrix 500 M_UNKNOWN"); };
    await expect(call("worker_request", { kind: "claude", repo: "org/repo", brief: "b" })).rejects.toThrow(/not delivered/);
    expect(ledger.workerRequests()).toHaveLength(1);
    expect(ledger.workerRequests()[0].id).toMatch(/^local:/);
  }, 20_000);

  it("the superagent's answer reaches the lead's program, which records it before the lead reads it", async () => {
    const f = faux();
    const dir = makeConfigDir({ "leads/lead-a.toml": LEAD_TOML_ASKERS });
    const matrix = new FakeMatrix();
    const d = new LeadDaemon({ configDir: dir, lead: "lead-a", memoryDir: tmp(), stateDir: tmp(), matrix, gh: new FakeGh(), resolveModel: () => f.reg.getModel(), log: () => {} });
    d.ledger.recordWorkerRequest({ id: "$req", kind: "claude", repo: "org/repo", priority: 5, brief: "b" }, "lead:lead-a");
    router(f, { parent: [f.say("ok"), f.say("ok")] });
    await d.handleMention(matrix.incoming("$ans1", formatAnswer("$req", "waiting", "no free machine"), { sender: "ACC", room: "!owner:x", thread: "$req" }));
    await d.lanes.idle();
    expect(d.ledger.workerRequests()[0].outcome).toBeUndefined(); // told to wait: still open
    await d.handleMention(matrix.incoming("$ans2", formatAnswer("$req", "started", "worker w1 started"), { sender: "ACC", room: "!owner:x", thread: "$req" }));
    await d.lanes.idle();
    expect(d.ledger.workerRequests()[0]).toMatchObject({ outcome: "started", note: "worker w1 started" });
    f.reg.unregister();
  });
});
const LEAD_TOML_ASKERS = LEAD_A;

// ---- the superagent's dispatch lane ---------------------------------------------------------------

function boot(f: ReturnType<typeof faux>, now: () => Date = () => minutes(0), workers?: any) {
  const matrix = new FakeMatrix();
  const d = new Daemon({
    configDir: makeConfigDir({ "leads/lead-a.toml": LEAD_A, "machines.toml": MACHINES }), memoryDir: tmp(), stateDir: tmp(), matrix, gh: new FakeGh(),
    gateRunner: async () => ({ code: 0, out: "" }), packages: { published: async () => false }, resolveModel: () => f.reg.getModel(), log: () => {}, clock: now,
    ...(workers ? { workers } : {}),
  });
  return { d, matrix };
}
const request = (priority: number, brief: string, step = "p1.1", kind = "claude") =>
  `dispatch-input: worker-request\nlead: lead-a\nkind: ${kind}\nrepo: org/repo\nstep: ${step}\npriority: ${priority}\n\n${brief}`;
const arrive = (matrix: FakeMatrix, id: string, ts: number, priority: number, brief: string, step = "p1.1", sender = "@lead-a:x", kind = "claude") =>
  matrix.incoming(id, request(priority, brief, step, kind), { sender, room: "!owner:x", ts });

describe("the dispatch lane", () => {
  it("one run takes every pending request, orders them by priority then age, and answers each lead in #sir", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    const seen: string[] = [];
    const answer = (outcome: string, extra: object) => () => {
      const id = d.requests.pending().find((r) => !seen.includes(r.id))!.id;
      seen.push(id);
      return f.call("dispatch_answer", { id, outcome, ...extra });
    };
    d.requests.grant("w1"); // as worker_spawn through the daemon's port does
    router(f, { parent: [
      f.call("dispatch_pending", {}),
      answer("started", { worker: "w1" }),
      answer("waiting", { reason: "both claude slots are busy", look_again_minutes: 30 }),
      answer("refused", { reason: "no such kind here" }),
      f.say("done"),
    ] });
    // A: older, priority 5. B: newer, priority 5. C: newest, priority 1.
    await Promise.all([
      d.handleMention(arrive(matrix, "$A", 1000, 5, "job A", "p1.1")),
      d.handleMention(arrive(matrix, "$B", 2000, 5, "job B", "p1.2")),
      d.handleMention(arrive(matrix, "$C", 3000, 1, "job C", "p1.3")),
    ]);
    await d.lanes.idle();

    expect(seen).toEqual(["$C", "$A", "$B"]); // priority first, then age
    const answers = matrix.sent;
    expect(answers).toHaveLength(3);
    // a `waiting` answer does not wake the lead (#57); the other two do
    for (const a of answers) {
      const waiting = /worker-answer \$\w+ waiting/.test(a.body);
      expect(a).toMatchObject({ roomId: "!owner:x", mentions: waiting ? [] : ["@lead-a:x"] });
    }
    expect(answers.map((a) => a.threadRoot)).toEqual(["$C", "$A", "$B"]);
    expect(answers[0].body).toContain("worker w1 started");
    expect(answers[0].body).toContain("claude for org/repo, step p1.3");
    expect(answers[0].body.startsWith("lead-input: worker-answer $C started")).toBe(true);
    expect(d.requests.pending().map((r) => r.id)).toEqual(["$A"]); // the one told to wait stays open, with its time
    f.reg.unregister();
  });

  it("a request that cannot be satisfied is answered with a reason and a time, never silence", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    router(f, { parent: [f.call("dispatch_answer", { id: "$A", outcome: "waiting", reason: "no free machine", look_again_minutes: 20 }), f.say("done")] });
    await d.handleMention(arrive(matrix, "$A", T0, 3, "job"));
    await d.lanes.idle();
    expect(matrix.sent).toHaveLength(1);
    expect(matrix.sent[0].body).toContain("no free machine");
    expect(matrix.sent[0].body).toContain("I will look again at 2026-03-01 10:20 +00:00");
    expect(matrix.sent[0]).toMatchObject({ roomId: "!owner:x", threadRoot: "$A", mentions: [] }); // it does not wake the lead (#57)
    // it stays open, with its time
    expect(d.requests.get("$A")).toMatchObject({ until: minutes(20).toISOString() });
    f.reg.unregister();
  });

  it("answers a second request for a step whose request is still open as a duplicate itself, without a model run; a started request does not block", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    d.requests.add({ id: "$R1", lead: "lead-a", kind: "claude", repo: "org/repo", step: "p1.1", priority: 3, brief: "b", sender: "@lead-a:x", room: "!owner:x", at: minutes(0).toISOString() });
    await d.handleMention(arrive(matrix, "$R2", T0 + 60_000, 3, "b again"));
    await d.lanes.idle();
    expect(matrix.sent).toHaveLength(1);
    expect(matrix.sent[0]).toMatchObject({ roomId: "!owner:x", threadRoot: "$R2", mentions: ["@lead-a:x"] });
    expect(matrix.sent[0].body).toMatch(/^lead-input: worker-answer \$R2 refused\nduplicate of request \$R1/);
    expect(d.requests.get("$R2")?.closed?.outcome).toBe("refused");
    expect(d.requests.pending().map((r) => r.id)).toEqual(["$R1"]); // nothing new reached the dispatch lane
    // a started worker does not block: the worker may have died, and the dispatcher checks the live one at spawn time
    const { d: d2, matrix: m2 } = boot(f);
    d2.requests.add({ id: "$S1", lead: "lead-a", kind: "claude", repo: "org/repo", step: "p2.2", priority: 3, brief: "b", sender: "@lead-a:x", room: "!owner:x", at: minutes(0).toISOString() });
    d2.requests.close("$S1", "started", "worker w1", minutes(1), "w1");
    await d2.handleMention(arrive(m2, "$S2", T0 + 60_000, 3, "after the worker died", "p2.2"));
    expect(d2.requests.get("$S2")?.closed).toBeUndefined();
    expect(d2.requests.pending().map((r) => r.id)).toEqual(["$S2"]);
    // #179: an open request blocks whatever its age (the ten-minute expiry let a retry sit beside the first)
    const { d: d3, matrix: m3 } = boot(f, () => minutes(11)); // the clock has moved on since $L1
    d3.requests.add({ id: "$L1", lead: "lead-a", kind: "claude", repo: "org/repo", step: "p3.3", priority: 3, brief: "b", sender: "@lead-a:x", room: "!owner:x", at: minutes(0).toISOString() });
    await d3.handleMention(arrive(m3, "$L2", T0 + 11 * 60_000, 3, "the answer never came", "p3.3"));
    expect(d3.requests.get("$L2")?.closed?.outcome).toBe("refused");
    expect(m3.sent[0].body).toMatch(/duplicate of request \$L1/);
    expect(d3.requests.pending().map((r) => r.id)).toEqual(["$L1"]);
    f.reg.unregister();
  });

  it("a request from someone who is not the lead it names is ignored; waiting without a time is refused by the tool", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    await d.handleMention(arrive(matrix, "$F", T0, 1, "forged", "p1.1", "@someone:x"));
    expect(d.requests.get("$F")).toBeUndefined();
    expect(d.requests.pending()).toEqual([]);
    d.requests.add({ id: "$A", lead: "lead-a", kind: "claude", repo: "org/repo", priority: 5, brief: "b", sender: "@lead-a:x", at: minutes(0).toISOString() });
    const tool = (await import("../src/tools/index.js")).dispatchTools({ cfg: d.cfg, matrix, threadLog: new ThreadLog(tmp()), clock: () => minutes(0) }, d.requests).find((t) => t.name === "dispatch_answer")!;
    await expect(tool.execute("c", { id: "$A", outcome: "waiting", reason: "busy" } as never)).rejects.toThrow(/look_again_minutes/);
    expect(matrix.sent).toEqual([]);
    f.reg.unregister();
  });

  it("the machines file and the queue are in the run's context; a replayed request is queued once", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    let context = "";
    router(f, { parent: [(ctx: any) => { context = JSON.stringify(ctx.messages); return f.say("looked"); }] });
    const m = arrive(matrix, "$A", T0, 2, "job A");
    await d.handleMention(m);
    await d.handleMention(m);
    await d.lanes.idle();
    expect(d.requests.pending()).toHaveLength(1);
    expect(context).toContain("the superagent's own machine");
    expect(context).toContain("Pending worker requests (1");
    f.reg.unregister();
  });
});

describe("the stall check", () => {
  const req = (id: string, at: Date, extra = {}) => ({ id, lead: "lead-a", kind: "claude", repo: "org/repo", priority: 5, brief: "b", sender: "@lead-a:x", at: at.toISOString(), ...extra });

  it("reports a request unanswered for 10 minutes, and one past its stated wait; not an answered one", () => {
    const book = new RequestBook(tmp());
    book.add(req("$fresh", minutes(0)));
    book.add(req("$old", minutes(-11)));
    book.add(req("$waitPast", minutes(-60)));
    book.add(req("$waitFuture", minutes(-60)));
    book.add(req("$done", minutes(-60)));
    book.add(req("$refused", minutes(-60)));
    book.wait("$waitPast", minutes(-1), minutes(-30));
    book.wait("$waitFuture", minutes(15), minutes(-30));
    book.close("$done", "started", "w1", minutes(-5));
    book.close("$refused", "refused", "no", minutes(-5));
    const got = book.stalled(minutes(0)).map((s) => [s.request.id, s.why]);
    expect(got.map(([id]) => id).sort()).toEqual(["$old", "$waitPast"]);
    expect(got.find(([id]) => id === "$old")![1]).toMatch(/unanswered for 11 minutes/);
    expect(got.find(([id]) => id === "$waitPast")![1]).toMatch(/told to wait until .* passed/);
    // nine minutes is not yet ten
    expect(new RequestBook(tmp()).stalled(minutes(0))).toEqual([]);
    const b2 = new RequestBook(tmp());
    b2.add(req("$nine", minutes(-9)));
    expect(b2.stalled(minutes(0))).toEqual([]);
  });

  it("the ten-minute tick puts the stalled requests into the dispatch lane, and says nothing when there are none", async () => {
    const f = faux();
    let now = minutes(0);
    const { d } = boot(f, () => now);
    const sent: Array<[string, string, string]> = [];
    const real = d.lanes.dispatch.bind(d.lanes);
    d.lanes.dispatch = (lane, item, o) => { sent.push([lane, item.kind, item.text]); return real(lane, item, o); };
    router(f, { parent: [f.say("ok"), f.say("ok")] });
    await d.stallTick();
    expect(sent).toEqual([]);
    d.requests.add(req("$old", minutes(0)));
    now = minutes(11);
    await d.stallTick();
    await d.lanes.idle();
    expect(sent).toHaveLength(1);
    expect(sent[0][0]).toBe("job:dispatch");
    expect(sent[0][1]).toBe("dispatch");
    expect(sent[0][2]).toMatch(/STALLED: worker request \$old of lead-a .* unanswered for 11 minutes/);
    f.reg.unregister();
  });
});

describe("requests during a run, and answers", () => {
  it("a request that arrives while the run is going gets its own run, not the stall tick", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    const answered: string[] = [];
    let late = false;
    const step = () => {
      if (!late) { // exactly what acceptRequest does, in the middle of the run
        late = true;
        d.requests.add({ id: "$B", lead: "lead-a", kind: "claude", repo: "org/repo", priority: 5, brief: "late", sender: "@lead-a:x", at: minutes(1).toISOString() });
        d.wakeDispatch("a worker request arrived");
      }
      const id = d.requests.pending().find((r) => !r.answeredAt)?.id;
      if (!id) return f.say("done");
      answered.push(id);
      return f.call("dispatch_answer", { id, outcome: "refused", reason: "no" });
    };
    router(f, { parent: [f.call("dispatch_pending", {}), step, step, step, step, step, step] });
    await d.handleMention(arrive(matrix, "$A", 1000, 5, "job A"));
    await d.lanes.idle();
    expect(answered).toEqual(["$A", "$B"]);
    expect(d.requests.pending()).toEqual([]);
    f.reg.unregister();
  });

  it("a run that answers nothing does not start itself again", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    let runs = 0;
    const real = d.lanes.dispatch.bind(d.lanes);
    d.lanes.dispatch = (lane, item, o) => { runs++; return real(lane, item, o); };
    router(f, { parent: [f.say("ok"), f.say("ok")] });
    await d.handleMention(arrive(matrix, "$A", 1000, 5, "job A"));
    await d.lanes.idle();
    expect(runs).toBe(1);
    f.reg.unregister();
  });

  it("dispatch_answer started refuses a worker the dispatcher never granted", async () => {
    const book = new RequestBook(tmp());
    const matrix = new FakeMatrix();
    const cfg = loadConfig(makeConfigDir());
    book.add({ id: "$R", lead: "lead-a", kind: "claude", repo: "org/repo", priority: 5, brief: "b", sender: "@lead-a:x", at: minutes(0).toISOString() });
    const tool = dispatchTools({ cfg, matrix: matrix as any, threadLog: new ThreadLog(tmp()), clock: () => minutes(0) }, book).find((t) => t.name === "dispatch_answer")!;
    await expect(tool.execute("c", { id: "$R", outcome: "started", worker: "made-up" } as never)).rejects.toThrow(/not a worker the dispatcher started/);
    expect(book.get("$R")!.closed).toBeUndefined();
    expect(matrix.sent).toEqual([]);
    book.grant("w1");
    await tool.execute("c", { id: "$R", outcome: "started", worker: "w1" } as never);
    expect(book.get("$R")!.closed).toMatchObject({ outcome: "started" });
  });

  it("accepts started for a live worker of the request's step that this run did not spawn (#305)", async () => {
    // the grant book is in memory: a restart loses it while the worker keeps serving the request
    const book = new RequestBook(tmp());
    const matrix = new FakeMatrix();
    const cfg = loadConfig(makeConfigDir());
    book.add({ id: "$R", lead: "lead-a", kind: "agy-evo", repo: "tensor4all/strided-rs", step: "p787.44", priority: 5, brief: "b", sender: "@lead-a:x", at: minutes(0).toISOString() });
    const workers = { list: async () => "evo-w1\tagy-evo\trunning\tevo\ttensor4all/strided-rs p787.44\t/home/a/workers/evo-w1\tstarted 2026-12-27T22:10:53.984Z\nevo-w2\tagy-evo\trunning\tevo\ttensor4all/tcontract-rs p787.45\t/home/a/workers/evo-w2\tstarted 2026-12-27T22:11:00.240Z" };
    const tool = dispatchTools({ cfg, matrix: matrix as any, threadLog: new ThreadLog(tmp()), clock: () => minutes(1), lane: "dispatch", workers: workers as any }, book).find((t) => t.name === "dispatch_answer")!;
    // another step's worker is still refused (the answer is not a way around the grant check)
    await expect(tool.execute("c", { id: "$R", outcome: "started", worker: "evo-w2" } as never)).rejects.toThrow(/not a worker the dispatcher started/);
    await tool.execute("c", { id: "$R", outcome: "started", worker: "evo-w1" } as never);
    expect(book.get("$R")!.closed).toMatchObject({ outcome: "started" });
    expect(book.wasGranted("evo-w1")).toBe(true);
  });
});

describe("a worker ends", () => {
  it("wakes the dispatch lane once, not once per event; and not at all when nothing waits", async () => {
    const f = faux();
    const { d } = boot(f);
    const sent: string[] = [];
    const real = d.lanes.dispatch.bind(d.lanes);
    d.lanes.dispatch = (lane, item, o) => { sent.push(`${lane}:${item.kind}`); return real(lane, item, o); };
    router(f, { parent: [f.say("ok"), f.say("ok")] });
    expect(d.workerEnded("w1")).toBe("idle");
    expect(sent).toEqual([]);
    d.requests.add({ id: "$A", lead: "lead-a", kind: "claude", repo: "org/repo", priority: 5, brief: "b", sender: "@lead-a:x", at: minutes(0).toISOString() });
    d.requests.wait("$A", minutes(30), minutes(0));
    expect([d.workerEnded("w1"), d.workerEnded("w2", "died"), d.workerEnded("w3")]).toEqual(["started", "coalesced", "coalesced"]);
    expect(sent).toEqual(["job:dispatch:dispatch"]);
    await d.lanes.idle();
    f.reg.unregister();
  });
});

// ---- the dispatcher's side -----------------------------------------------------------------------

const HOME = "/home/o";
const WITH_LEADS = `${DISPATCH_BASE}
[lead.lead-a]
repos = ["org/a"]
upstream = ["org/up"]
room = "!sir-lead-a:x"
user = "@lead-a:x"

[lead.lead-b]
repos = ["org/b"]
`;

describe("[lead.<name>] repos", () => {
  let owner: FakeOwner, agentd: FakeAgentd, d: Dispatcher;
  const spawn = (a: object) => d.handle("superagent", "worker_spawn", { kind: "claude", slot: "w1", lead: "lead-a", repos: ["org/a"], ...a });
  beforeEach(() => {
    resetProcessRole();
    declareProcess("dispatcher");
    owner = new FakeOwner();
    agentd = new FakeAgentd();
    d = new Dispatcher({ cfg: parseDispatch(WITH_LEADS, { home: HOME }), owner, agentd, book: new WorkerBook(tmp()), approvals: new Approvals(tmp()), home: HOME });
  });

  it("clones the lead's own repositories and its upstream (for reading); the answer says which is read only", async () => {
    expect(await spawn({ repos: ["org/a", "org/up"] })).toMatchObject({ outcome: "granted", result: { slot: "w1", repos: ["org/a", "org/up"], read_only: ["org/up"] } });
  });

  it("refuses any other repository with a reason (another lead's included), and nothing is provisioned or started", async () => {
    for (const repos of [["org/b"], ["org/a", "org/b"], ["org/secret"], ["a/org/a"]]) {
      const v: any = await spawn({ repos });
      expect(v, repos.join()).toMatchObject({ outcome: "refused", reason: "repo_not_allowed" });
      expect(v.message).toContain("org/a");
    }
    expect(owner.creates).toEqual([]);
    expect(agentd.starts).toEqual([]);
  });

  it("refuses a lead the rules do not know", async () => {
    expect(await spawn({ lead: "lead-z", repos: [] })).toMatchObject({ outcome: "refused", reason: "unknown_lead" });
    expect(await spawn({ lead: "lead-z" })).toMatchObject({ outcome: "refused", reason: "unknown_lead" }); // no repositories, an unknown lead: the lead is the problem, not a repo
  });

  it("the worker's directory is its slot's, whatever it asks: there is no path rule to cross", async () => {
    expect(await spawn({ cwd: "/etc", repos: [] })).toMatchObject({ outcome: "granted", result: { cwd: "~/projects/workers/w1" } });
    expect(agentd.starts.map((s) => s.cwd)).toEqual(["~/projects/workers/w1"]);
  });

  it("invites the worker to the lead's room and lets the lead wake it, besides the kind's senders", async () => {
    await spawn({});
    expect(owner.creates[0]).toMatchObject({ rooms: ["!r:x", "!sir-lead-a:x"], senders: ["@sa:x", "@lead-a:x"] });
    // a lead with no room or user of its own changes neither
    await d.handle("superagent", "worker_spawn", { kind: "claude", slot: "w2", lead: "lead-b", repos: ["org/b"] });
    expect(owner.creates[1]).toMatchObject({ rooms: ["!r:x"], senders: ["@sa:x"] });
  });

  it("has no per-lead quota: the per-kind limit alone applies, whoever the lead is", async () => {
    expect(() => parseDispatch(`${WITH_LEADS}\n[lead.lead-c]\nrepos = ["org/c"]\nmax_concurrent = { claude = 1 }\n`, { home: HOME })).toThrow(/unknown key "max_concurrent"/);
    expect(await spawn({ slot: "w1" })).toMatchObject({ outcome: "granted" });
    expect(await d.handle("superagent", "worker_spawn", { kind: "claude", slot: "w2", lead: "lead-b", repos: ["org/b"] })).toMatchObject({ outcome: "granted" });
    expect(await spawn({ slot: "w3" })).toMatchObject({ outcome: "refused", reason: "concurrency_limit" }); // the kind's own limit (2)
  });

  it("is checked when the file is read: repos is required, well formed, and not also upstream", () => {
    expect(() => parseDispatch(`${DISPATCH_BASE}\n[lead.x]\n`, { home: HOME })).toThrow(/lead\.x\.repos must not be empty/);
    expect(() => parseDispatch(`${DISPATCH_BASE}\n[lead.x]\nrepos = ["not a repo"]\n`, { home: HOME })).toThrow(/lead\.x\.repos: "not a repo" is not a repository/);
    expect(() => parseDispatch(`${DISPATCH_BASE}\n[lead.x]\nrepos = ["o/r"]\nupstream = ["o/r"]\n`, { home: HOME })).toThrow(/both its own and upstream/);
    expect(() => parseDispatch(`${DISPATCH_BASE}\n[lead.x]\ncwd_under = "/x/"\nrepos = ["o/r"]\n`, { home: HOME })).toThrow(/unknown key "cwd_under"/);
  });
});

describe("a request nobody woke for (#54)", () => {
  it("is picked up by the two-minute sweep when the lane is idle", async () => {
    const f = faux();
    const clock = { t: minutes(0) };
    const { d } = boot(f, () => clock.t);
    const answered: string[] = [];
    router(f, { parent: [
      () => { const id = d.requests.pending().find((r) => !r.answeredAt)?.id; if (!id) return f.say("done"); answered.push(id); return f.call("dispatch_answer", { id, outcome: "refused", reason: "no" }); },
      () => f.say("done"),
    ] });
    // a request that arrived without a wake (the failure the issue reports): older than two minutes, lane idle
    d.requests.add({ id: "$stuck", lead: "lead-a", kind: "claude", repo: "org/repo", priority: 5, brief: "stuck", sender: "@lead-a:x", at: new Date(clock.t.getTime() - 3 * 60_000).toISOString() });
    await d.tickSafe();
    await d.lanes.idle();
    expect(answered).toEqual(["$stuck"]);
    expect(d.requests.pending()).toEqual([]);
    f.reg.unregister();
  });
});

describe("the same wait said twice (#57)", () => {
  it("is not posted again and does not wake the lead", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    router(f, { parent: [
      f.call("dispatch_answer", { id: "$A", outcome: "waiting", reason: "no claude slot free", look_again_minutes: 20 }),
      f.call("dispatch_answer", { id: "$A", outcome: "waiting", reason: "no claude slot free", look_again_minutes: 20 }),
      f.say("done"),
    ] });
    await d.handleMention(arrive(matrix, "$A", T0, 3, "job"));
    await d.lanes.idle();
    const before = matrix.sent.length;
    d.wakeDispatch("the same wait again");
    await d.lanes.idle();
    expect(matrix.sent.length).toBe(before); // nothing new was written for the same words
    f.reg.unregister();
  });
});

describe("a wake says whether the lane ran (#71)", () => {
  it("distinguishes 'started' from 'queued' and reports the last run", async () => {
    const f = faux();
    const { d } = boot(f);
    d.requests.add({ id: "$r1", lead: "lead-a", kind: "claude", repo: "org/repo", priority: 5, brief: "b", sender: "@lead-a:x", at: minutes(0).toISOString() });
    expect(d.dispatchState()).toMatchObject({ pending: 1 });
    expect(d.wakeDispatch("test")).toBe("started");
    expect(d.dispatchState().lastRunAt).toBeTruthy();
  });
});

describe("a lead's prose that claims a request (#85)", () => {
  it("is answered with the tool's format instead of vanishing", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    // a lead posts prose in its work room, mentioning the superagent: no machine header, so no queue entry exists
    const m = matrix.incoming("$prose1", "p447.2 worker request: agy, priority 4, one PR", { sender: "@lead-a:x", room: "!owner:x" });
    await d.handleMention(m);
    const sent = matrix.sent.filter((s) => s.body.includes("dispatch-input: worker-request"));
    expect(sent.length).toBe(1);
    expect(sent[0].threadRoot).toBe("$prose1");
    expect(d.requests.pending().length).toBe(0); // nothing was queued, and the lead is told why
  });
});

describe("a plain request needs no model run (#121)", () => {
  it("takes the first idle slot of its kind", async () => {
    const { firstFreeSlot } = await import("../src/worker-requests.js");
    const table = "w1\tclaude\trunning\tevo\torg/repo p1\t/ww1\tstarted now\nw2\tclaude\tended\tevo\t\t/ww2\tstarted now\nw3\tpi\tended\tevo\t\t/ww3\tstarted now";
    expect(firstFreeSlot(table, "claude")).toBe("w2");
    expect(firstFreeSlot(table, "agy")).toBeUndefined();
  });
});


describe("a dispatch-lane run leaves an answer for every request it leaves open (#180)", () => {
  it("a run that ends without answering does not leave the queue looking served", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    d.requests.add({ id: "$W1", lead: "lead-a", kind: "claude", repo: "org/repo", step: "p9.1", priority: 3, brief: "b", sender: "@lead-a:x", room: "!owner:x", at: minutes(0).toISOString() });
    router(f, { parent: [f.say("I looked; nothing to do.")] });
    expect(d.wakeDispatch("test")).toBe("started");
    await d.lanes.idle();
    // the program answers the request it left open, as waiting with a time to look again and the reason
    expect(d.requests.get("$W1")?.until).toBeTruthy();
    const answer = matrix.sent.find((m) => m.body.startsWith("lead-input: worker-answer $W1 waiting"));
    expect(answer?.body).toContain("ended without answering");
    expect(answer?.body).toContain("Looking again at");
    expect(answer?.threadRoot).toBe("$W1");
    expect(answer?.mentions).toEqual(["@lead-a:x"]);
    f.reg.unregister();
  });
});


describe("a closed step takes its work with it (#224)", () => {
  /** The lead's ledger with one step, and the superagent that reads it as a peer. */
  const closedStep = (state: "dropped" | "done" | "todo") => {
    const leadMem = tmp();
    const l = new Ledger(leadMem, () => new Date("2026-12-21T15:43:00Z"), { scope: "lead:lead-a" });
    l.createPlan({ title: "GPU workflow", steps: [{ title: "new PR", done_when: { type: "pr_merged", repo: "org/repo", pr: 1 } }] }, "lead:lead-a");
    if (state !== "todo") l.setState("p1.1", state, { actor: "lead:lead-a", reason: "main への新 PR は作らない" });
    const matrix = new FakeMatrix();
    const d = new Daemon({
      configDir: makeConfigDir({
        "leads/lead-a.toml": LEAD_A,
        // the plain grant takes a kind's free slot from dispatch.toml (#121)
        "dispatch.toml": `[kind.claude]\nmachine = "here"\nslots = ["@w1:x", "@w2:x"]\n`,
      }), memoryDir: tmp(), leadMemory: { "lead-a": leadMem }, stateDir: tmp(), matrix, gh: new FakeGh(),
      gateRunner: async () => ({ code: 0, out: "" }), packages: { published: async () => false }, resolveModel: () => ({} as any), log: () => {}, clock: () => minutes(5),
      workers: { spawn: async () => "started worker w1", list: async () => "w1\tclaude\trunning\tevo", tail: async () => "", send: async () => "", kill: async () => "ended" },
    });
    return { d, matrix };
  };

  it("does not start a request whose step is dropped: it is closed as cancelled and answered", async () => {
    const { d, matrix } = closedStep("dropped");
    await d.handleMention(arrive(matrix, "$r1", 1000, 5, "new PR", "p1.1"));
    await d.lanes.idle();
    expect(d.requests.get("$r1")!.closed).toMatchObject({ outcome: "cancelled" });
    expect(d.requests.get("$r1")!.closed!.text).toMatch(/step p1\.1 of lead lead-a is dropped/);
    expect(matrix.sent.some((m) => m.body.includes("lead-input: worker-answer") && m.body.includes("refused"))).toBe(true);
  });

  it("starts the same request when the step is still open", async () => {
    const { d, matrix } = closedStep("todo");
    await d.handleMention(arrive(matrix, "$r2", 1000, 5, "new PR", "p1.1"));
    await d.lanes.idle();
    expect(d.requests.get("$r2")!.closed).toMatchObject({ outcome: "started" });
  });

  it("the dispatcher refuses a spawn for a closed step (step_closed)", async () => {
    resetProcessRole();
    declareProcess("dispatcher");
    const leadMem = tmp();
    const l = new Ledger(leadMem, () => new Date("2026-12-21T15:43:00Z"), { scope: "lead:lead-a" });
    l.createPlan({ title: "GPU workflow", steps: [{ title: "new PR", done_when: { type: "pr_merged", repo: "org/repo", pr: 1 } }] }, "lead:lead-a");
    l.setState("p1.1", "dropped", { actor: "lead:lead-a", reason: "main への新 PR は作らない" });
    const dir = makeConfigDir({ "leads/lead-a.toml": `name = "lead-a"\nrepos = ["org/repo"]\nroom = "!w:x"\nuser = "@lead-a:x"\nmodel = "faux/m"\naskers = ["ACC"]\naccount_id = "@lead-a:x"\n` });
    const d = new Dispatcher({
      cfg: parseDispatch(`${DISPATCH_BASE}\n[lead.lead-a]\nrepos = ["org/repo"]\nroom = "!w:x"\nuser = "@lead-a:x"\nmemory = "${leadMem}"\n`, { home: "/home/o" }),
      owner: new FakeOwner(), agentd: new FakeAgentd(), book: new WorkerBook(tmp()), approvals: new Approvals(tmp()), home: "/home/o",
    });
    expect(await d.handle("superagent", "worker_spawn", { kind: "claude", slot: "w1", lead: "lead-a", step: "p1.1", repos: ["org/repo"], brief: "new PR" })).toMatchObject({ outcome: "refused", reason: "step_closed" });
  });

  it("a lead that drops a step cancels its open request and stops its worker", async () => {
    const { ctx, matrix, ledger, call } = leadCtx();
    const killed: string[] = [];
    (ctx as any).workerPort = { list: async () => "w1\tclaude\trunning\tevo", kill: async (a: { name: string }) => { killed.push(a.name); return `ended ${a.name}`; } };
    ledger.createPlan({ title: "work", steps: [{ title: "new PR", kind: "issue", handle: { repo: "org/repo", issue: 9, worker: "w1" }, done_when: { type: "issue_closed", repo: "org/repo", issue: 9 } }] }, "lead:lead-a");
    ledger.recordWorkerRequest({ id: "$req1", kind: "claude", repo: "org/repo", step: "p1.1", priority: 5, brief: "new PR" }, "lead:lead-a");
    const out = await call("task_update", { step: "p1.1", to: "dropped", reason: "main への新 PR は作らない" });
    expect(out.text).toContain("cancelled request $req1");
    expect(out.text).toContain("stopped worker w1");
    expect(killed).toEqual(["w1"]);
    // the cancel goes to the superagent as the lead, which is the only sender its cancel is accepted from
    const cancel = matrix.sent.find((m) => m.body.startsWith("dispatch-input: worker-cancel"));
    expect(cancel).toMatchObject({ mentions: ["ACC"] });
    expect(cancel!.body).toContain("step p1.1 is dropped");
    expect(ledger.step("p1.1")!.handle?.worker).toBeUndefined();
  });
});

describe("a request is answered by the same model, never a substitute (#242/#243)", () => {
  it("refuses a DeepSeek slot for a GPT request and names what to wait for", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    d.requests.grant("mac-w9", "pi-deepseek-mac");
    router(f, { parent: [
      f.call("dispatch_pending", {}),
      f.call("dispatch_answer", { id: "$r1", outcome: "started", worker: "mac-w9", thread: "$t" }),
      f.say("done"),
    ] });
    await d.handleMention(arrive(matrix, "$r1", 1000, 5, "review PR #33", "p1.1", "@lead-a:x", "pi-mac"));
    await d.lanes.idle();
    // the request is still open and no answer was posted
    expect(d.requests.get("$r1")!.closed).toBeUndefined();
    expect(matrix.sent.some((m) => m.body.includes("worker mac-w9"))).toBe(false);
  });

  it("accepts another machine's GPT slot and names its kind and model in the answer", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    d.requests.grant("evo-w4", "pi-evo");
    router(f, { parent: [
      f.call("dispatch_pending", {}),
      f.call("dispatch_answer", { id: "$r2", outcome: "started", worker: "evo-w4", thread: "$t" }),
      f.say("done"),
    ] });
    await d.handleMention(arrive(matrix, "$r2", 1000, 5, "review PR #35", "p1.1", "@lead-a:x", "pi-mac"));
    await d.lanes.idle();
    const answer = matrix.sent.find((m) => m.body.includes("worker evo-w4"));
    expect(answer?.body).toContain("kind pi-evo");
    expect(answer?.body).toContain("model pi-gpt");
  });
});

describe("a free slot clears a stale look-again time (#269)", () => {
  it("a waiting request starts once a slot of its family is free, without waiting for its until", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    d.requests.add({ id: "$r9", lead: "lead-a", kind: "pi", model: "gpt", repo: "org/repo", step: "p1.1", priority: 1, brief: "Review PR #7 at head 0123456789abcdef0123456789abcdef01234567; post the verdict in the job thread.", at: new Date(Date.now() - 60_000).toISOString(), sender: "@lead-a:localhost", room: "$room" } as any);
    d.requests.wait("$r9", new Date(Date.now() + 1800_000), new Date(), "all GPT slots busy");
    const started: string[] = [];
    (d as any).o.workers = { list: async () => "mac-w4\tevo\tidle", spawn: async (a: any) => { started.push(a.slot); return "started mac-w4 for you"; }, send: async () => {}, kill: async () => {}, tail: async () => "" } as any;
    (d as any).cfg.dispatchKinds = { "pi-mac": { slots: ["mac-w4"] } };
    const n = await (d as any).sweepRequests();
    expect(started).toEqual(["mac-w4"]);
    expect(n).toBeGreaterThan(0);
    expect(d.requests.get("$r9")!.until).toBeUndefined();
  });
});

describe("a family request competes with exact-kind requests by priority (#310)", () => {
  it("a priority-2 family request starts before a later priority-4 exact-kind one on the free slot of the family", async () => {
    const f = faux();
    const { d } = boot(f);
    const started: Array<{ kind: string; slot: string }> = [];
    let busy = false;
    (d as any).o.workers = { list: async () => `evo-w8\tpi-deepseek-evo\t${busy ? "running" : "idle"}\tevo\tshinaoka/tenro-rs p62.10\t/home/u/evo-w8\tstarted x`, spawn: async (a: any) => { started.push({ kind: a.kind, slot: a.slot }); busy = true; return "started worker evo-w8 for you"; }, send: async () => {}, kill: async () => {}, tail: async () => "" } as any;
    (d as any).cfg.dispatchKinds = { "pi-deepseek-evo": { slots: ["evo-w8"] } };
    d.requests.add({ id: "$Ex", lead: "lead-a", kind: "pi-deepseek-evo", repo: "org/repo", step: "p2.1", priority: 4, brief: "implement the thing", at: new Date(Date.now() - 3_600_000).toISOString(), sender: "@lead-a:x", room: "$room" } as any);
    // the real brief of 2026-12-28: the generic mac-slot rule must not pin the request to mac
    d.requests.add({ id: "$Fam", lead: "lead-a", kind: "pi-deepseek", model: "deepseek", repo: "org/repo", step: "p1.1", priority: 2, brief: "implement; On any mac-wN slot do not run ps aux.", at: new Date(Date.now() - 60_000).toISOString(), sender: "@lead-a:x", room: "$room" } as any);
    const n = await (d as any).sweepRequests();
    expect(started).toEqual([{ kind: "pi-deepseek-evo", slot: "evo-w8" }]);
    expect(d.requests.get("$Fam")!.closed?.outcome).toBe("started");
    expect(d.requests.get("$Ex")!.closed).toBeUndefined();
    expect(n).toBeGreaterThan(0);
    f.reg.unregister();
  });

  it("same priority: the older family request starts", async () => {
    const f = faux();
    const { d } = boot(f);
    const started: string[] = [];
    let busy = false;
    (d as any).o.workers = { list: async () => `evo-w8\tpi-deepseek-evo\t${busy ? "running" : "idle"}\tevo\tx\t/home/u/evo-w8\tstarted x`, spawn: async (a: any) => { started.push(a.slot); busy = true; return "started worker evo-w8 for you"; }, send: async () => {}, kill: async () => {}, tail: async () => "" } as any;
    (d as any).cfg.dispatchKinds = { "pi-deepseek-evo": { slots: ["evo-w8"] } };
    d.requests.add({ id: "$New", lead: "lead-a", kind: "pi-deepseek", model: "deepseek", repo: "org/repo", step: "p1.2", priority: 2, brief: "newer", at: new Date(Date.now() - 60_000).toISOString(), sender: "@lead-a:x", room: "$room" } as any);
    d.requests.add({ id: "$Old", lead: "lead-a", kind: "pi-deepseek", model: "deepseek", repo: "org/repo", step: "p1.1", priority: 2, brief: "older", at: new Date(Date.now() - 120_000).toISOString(), sender: "@lead-a:x", room: "$room" } as any);
    await (d as any).sweepRequests();
    expect(d.requests.get("$Old")!.closed?.outcome).toBe("started");
    expect(d.requests.get("$New")!.closed).toBeUndefined();
    f.reg.unregister();
  });

  it("family_use = none and reviews are still respected", async () => {
    const f = faux();
    const { d } = boot(f);
    (d as any).cfg.dispatchKinds = {
      "pi-deepseek-evo": { slots: ["evo-w8"], familyUse: "none" },
      "pi-deepseek-mac": { slots: ["mac-w9"], familyUse: "reviews" },
      "pi-deepseek-minisforum": { slots: ["minisforum-w7"] },
    };
    const fam = { kind: "pi-deepseek", model: "deepseek" };
    expect((d as any).slotsFor(fam, false).map((x: any) => x.slot)).toEqual(["minisforum-w7"]);
    expect((d as any).slotsFor(fam, true).map((x: any) => x.slot)).toContain("mac-w9");
    expect((d as any).slotsFor(fam, false).map((x: any) => x.slot)).not.toContain("mac-w9");
    f.reg.unregister();
  });
});

describe("a request that names a host is not filled by another host (#290)", () => {
  it("refuses a mac worker for an 'evo slot only' request", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    (d as any).cfg.dispatchKinds = { ...(d as any).cfg.dispatchKinds, "pi-deepseek-evo": { slots: ["evo-w8"] } };
    d.requests.grant("mac-w9", "pi-deepseek-mac");
    router(f, { parent: [f.call("dispatch_pending", {}), f.call("dispatch_answer", { id: "$r3", outcome: "started", worker: "mac-w9", thread: "$t" }), f.say("done")] });
    await d.handleMention(arrive(matrix, "$r3", 1000, 5, "evo slot only: read the Slurm jobs", "p1.1", "@lead-a:x", "pi-deepseek"));
    await d.lanes.idle();
    expect(d.requests.get("$r3")!.closed).toBeUndefined();
  });
});
