import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { parse as parseToml } from "smol-toml";
import { leadUserId, parseLead, parseProject } from "../src/config.js";
import { parseWorkers } from "../src/agentd/workers.js";
import { beforeEach, describe, expect, it } from "vitest";
import { AppserviceMatrix, MatrixError } from "../src/matrix/appservice.js";
import { WakeFilter } from "../src/matrix/wake.js";
import { parseDispatch } from "../src/dispatcher/config.js";
import { AppserviceSlots } from "../src/dispatcher/appservice-owner.js";
import { Dispatcher, type RunnerSetup } from "../src/dispatcher/dispatcher.js";
import { declareProcess, resetProcessRole } from "../src/dispatcher/process.js";
import { Approvals, WorkerBook } from "../src/dispatcher/state.js";
import { parseAnswer, parseRequest, withoutMentionPrefix } from "../src/worker-requests.js";
import { classify } from "../src/lead.js";
import { FakeAgentd, FakeOwner } from "./dispatcher-fakes.js";
import { tmp } from "./helpers.js";

const MATRIX = `[matrix]
homeserver_url = "http://127.0.0.1:6167/"
user_id = "@superagent:x"
as_token_env = "SA_AS"
[machine.here]
local = true
[machine.evo]
ssh = "agentd@evo"
key = "~/.ssh/k"
[kind.claude]
machine = "here"
template = "worker"
slots = ["@here-w1:x", "@here-w2:x"]
senders = ["@superagent:x"]
[kind.remote]
machine = "evo"
template = "worker"
slots = ["@evo-w1:x"]
senders = ["@superagent:x"]
[kind.claude-opus]
machine = "here"
template = "worker"
slots = ["@here-w3:x"]
senders = ["@superagent:x"]
[caller.superagent]
may_start = ["claude", "remote", "claude-opus"]
[lead.a]
repos = ["org/repo"]
room = "!w:x"
user = "@lead-a:x"
[lead.bare]
repos = ["org/bare"]
`;
const HOME = "/home/o";

describe("dispatch.toml [matrix]", () => {
  it("parses with the runner's wake budget defaulted, and kinds need no rooms (the lead's room is the job's)", () => {
    const c = parseDispatch(MATRIX, { home: HOME });
    expect(c.matrix).toEqual({ homeserverUrl: "http://127.0.0.1:6167", userId: "@superagent:x", asTokenEnv: "SA_AS", wake: { max: 5, windowSeconds: 600 } });
    expect(c.koushiOwnerDir).toBeUndefined();
  });
  it("is an alternative to [koushi], never both; the token is named by an environment variable", () => {
    expect(() => parseDispatch(`[koushi]\nowner_dir = "/k"\n${MATRIX}`, { home: HOME })).toThrow(/alternatives/);
    expect(() => parseDispatch(MATRIX.replace("SA_AS", "not a name"), { home: HOME })).toThrow(/as_token_env/);
    expect(() => parseDispatch(MATRIX.replace("[machine.here]", 'as_token = "x"\n[machine.here]'), { home: HOME })).toThrow(/unknown key "as_token"/);
    expect(() => parseDispatch(MATRIX.replace('"http://127.0.0.1:6167/"', '"matrix.example"'), { home: HOME })).toThrow(/homeserver_url/);
  });
  it("without [matrix] a kind still needs rooms or spaces", () => {
    expect(() => parseDispatch(MATRIX.replace(/\[matrix\][\s\S]*?\[machine.here\]/, '[koushi]\nowner_dir = "/k"\n[machine.here]'), { home: HOME })).toThrow(/needs rooms or spaces/);
  });
});

describe("a worker under the runner", () => {
  let dir: string, owner: FakeOwner, agentd: FakeAgentd, opened: Array<{ room: string; body: string; mentions: string[] }>, notes: Array<{ room: string; root: string; body: string; mentions: string[] }>, d: Dispatcher, runner: RunnerSetup;
  beforeEach(() => {
    resetProcessRole();
    declareProcess("dispatcher");
    dir = tmp();
    owner = new FakeOwner();
    owner.token = "syt_slot";
    agentd = new FakeAgentd();
    opened = [];
    notes = [];
    runner = { homeserverUrl: "http://hs.test", superagent: "@superagent:x", wake: { max: 5, windowSeconds: 600 }, openJob: async (room, body, mentions) => { opened.push({ room, body, mentions }); return "$root"; }, noteInThread: async (room, root, body, mentions) => { notes.push({ room, root, body, mentions }); } };
    d = new Dispatcher({ cfg: parseDispatch(MATRIX, { home: HOME }), owner, runner, agentd, book: new WorkerBook(dir), approvals: new Approvals(dir), home: HOME });
  });
  const spawn = (a: object) => d.handle("superagent", "worker_spawn", { kind: "claude", slot: "here-w1", lead: "a", repos: ["org/repo"], ...a });

  it("opens the job thread with the brief and hands prepare the config naming the thread and the token (as text for its standard input, no file)", async () => {
    const v: any = await spawn({ step: "p1.1", brief: "Do the thing." });
    expect(v.outcome).toBe("granted");
    expect(opened).toEqual([{ room: "!w:x", body: "Job here-w1 for a (step p1.1).\n\nDo the thing.", mentions: ["@here-w1:x"] }]);
    expect(owner.creates[0]).toMatchObject({ slotAccount: "@here-w1:x", rooms: ["!w:x"] });
    expect(agentd.prepares[0].runner).toBe(agentd.runnerConfigs[0]);
    expect(JSON.parse(agentd.runnerConfigs[0])).toEqual({
      homeserver: "http://hs.test", user_id: "@here-w1:x", access_token: "syt_slot", room_id: "!w:x", thread_root: "$root", lead: "@lead-a:x",
      allowed_senders: ["@lead-a:x", "@superagent:x"], wake_budget: { max: 5, window_seconds: 600 },
    });
    expect(readdirSync(dir).filter((n) => n.startsWith("runner"))).toEqual([]); // nothing was written to the dispatcher's own disk
    expect(v.result).toMatchObject({ room: "!w:x", thread_root: "$root" });
    expect(agentd.starts).toHaveLength(1);
  });

  it("refuses a second live worker of the same kind for the same lead's step; a different kind is a replacement, another step another worker", async () => {
    expect((await spawn({ step: "p1.1", brief: "one" })).outcome).toBe("granted");
    const v: any = await d.handle("superagent", "worker_spawn", { kind: "claude", slot: "here-w2", lead: "a", repos: ["org/repo"], step: "p1.1", brief: "two" });
    expect([v.outcome, v.reason]).toEqual(["refused", "duplicate_step"]);
    expect(agentd.starts).toHaveLength(1);
    // A replacement must name the worker it replaces (or say "replaces"): two writers on one step that do not know of
    // each other is the failure this rule exists for.
    const unannounced: any = await d.handle("superagent", "worker_spawn", { kind: "remote", slot: "evo-w1", lead: "a", repos: ["org/repo"], step: "p1.1", brief: "a stronger model for the same step" });
    expect([unannounced.outcome, unannounced.reason]).toEqual(["refused", "duplicate_step"]);
    expect(unannounced.message).toContain("here-w1");
    const replacement: any = await d.handle("superagent", "worker_spawn", { kind: "remote", slot: "evo-w1", lead: "a", repos: ["org/repo"], step: "p1.1", brief: "replaces here-w1: a stronger model for the same step" });
    expect(replacement.outcome).toBe("granted");
    const other: any = await d.handle("superagent", "worker_spawn", { kind: "claude", slot: "here-w2", lead: "a", repos: ["org/repo"], step: "p2.1" });
    expect(other.outcome).toBe("granted"); // another step is another worker
  });

  it("a second worker of the same CLI family is refused unless the brief replaces the live worker by name (#182)", async () => {
    expect((await spawn({ step: "p3.1", brief: "one" })).outcome).toBe("granted"); // claude on here-w1
    // "Replaces the earlier request" replaces a request, not the worker that is running: refused, naming here-w1
    const vague: any = await d.handle("superagent", "worker_spawn", { kind: "claude-opus", slot: "here-w3", lead: "a", repos: ["org/repo"], step: "p3.1", brief: "Replaces the earlier request for the step" });
    expect([vague.outcome, vague.reason]).toEqual(["refused", "duplicate_step"]);
    expect(vague.message).toContain("here-w1");
    expect(vague.message).toMatch(/same CLI|claude worker|live claude/);
    // naming the live worker with "replaces" is allowed, and the replaced worker is told
    const named: any = await d.handle("superagent", "worker_spawn", { kind: "claude-opus", slot: "here-w3", lead: "a", repos: ["org/repo"], step: "p3.1", brief: "replaces here-w1: a stronger model for the same step" });
    expect(named.outcome).toBe("granted");
    expect(notes.some((n) => n.body.includes("here-w3") && n.body.includes("replacement"))).toBe(true);
  });

  it("a review by another provider may start while the implementer of the same step is only idle (#327)", async () => {
    expect((await spawn({ step: "p4.1", brief: "Implement the fix." })).outcome).toBe("granted"); // claude on here-w1
    const ask = (brief: string, kind = "remote", slot = "evo-w1") => d.handle("superagent", "worker_spawn", { kind, slot, lead: "a", repos: ["org/repo"], step: "p4.1", brief });
    // the implementer's turn has not ended: the review is still a duplicate
    const early: any = await ask("Review only: independent review of PR #21 at head abcdef1; report the verdict in the job thread, post nothing to GitHub.");
    expect([early.outcome, early.reason]).toEqual(["refused", "duplicate_step"]);
    // its turn has ended (the session log says so) and no message came: the review may run beside it
    agentd.tails.set("here-w1", "turn start\nwork\n\nturn end\n");
    const ok: any = await ask("Review only: independent review of PR #21 at head abcdef1; report the verdict in the job thread, post nothing to GitHub.");
    expect(ok.outcome).toBe("granted");
    // a review by the same provider is not the cross-provider review: still a duplicate
    const sameProvider: any = await ask("Review only: independent review of PR #21 at head abcdef1; report the verdict in the job thread, post nothing to GitHub.", "claude-opus", "here-w3");
    expect([sameProvider.outcome, sameProvider.reason]).toEqual(["refused", "duplicate_step"]);
  });

  it("a machine over SSH gets the config the same way: the prepare call carries it, the thread is opened as for a local machine", async () => {
    const v: any = await d.handle("superagent", "worker_spawn", { kind: "remote", slot: "evo-w1", lead: "a", repos: ["org/repo"] });
    expect(v.outcome).toBe("granted");
    expect(agentd.prepares[0]).toMatchObject({ machine: "evo", slot: "evo-w1" });
    expect(JSON.parse(agentd.prepares[0].runner!)).toMatchObject({ user_id: "@evo-w1:x", access_token: "syt_slot", thread_root: "$root" });
  });

  it("a lead without room and user in dispatch.toml is refused before any account is touched", async () => {
    const a: any = await spawn({ lead: "bare", repos: ["org/bare"] });
    expect([a.outcome, a.reason]).toEqual(["refused", "runner_needs_lead"]);
    expect(owner.creates).toEqual([]);
    expect(opened).toEqual([]);
  });

  it("a failed prepare leaves no config file and revokes the slot's profile", async () => {
    agentd.prepareFails = new Error("disk full");
    const v: any = await spawn({});
    expect([v.outcome, v.reason]).toEqual(["failed", "prepare_failed"]);
    expect(readdirSync(dir).filter((n) => n.startsWith("runner-"))).toEqual([]);
    expect(owner.revokes).toHaveLength(1);
  });

  it("a failed prepare after the thread was opened leaves a note in that thread, mentioning the lead and not the slot", async () => {
    agentd.prepareFails = new Error("disk full");
    const v: any = await spawn({ step: "p1.1" });
    expect(v.reason).toBe("prepare_failed");
    expect(v.message).toMatch(/the job thread says it did not start/);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ room: "!w:x", root: "$root", mentions: ["@lead-a:x"] });
    expect(notes[0].body).toMatch(/Job here-w1 did NOT start and no worker runs for it: slot here-w1 could not be prepared \(disk full\)\. Nothing in this thread is live/);
  });

  it("an agent that does not start after prepare leaves the same note; a successful spawn leaves none", async () => {
    agentd.fail = new Error("no tmux");
    expect(((await spawn({})) as any).reason).toBe("agentd_failed");
    expect(notes).toHaveLength(1);
    expect(notes[0].body).toMatch(/did not start the worker/);
    agentd.fail = undefined;
    notes.length = 0;
    expect(((await spawn({})) as any).outcome).toBe("granted");
    expect(notes).toEqual([]);
  });

  it("an owner port that issues no token is a failed setup, rolled back", async () => {
    owner.token = undefined;
    const v: any = await spawn({});
    expect([v.outcome, v.reason]).toEqual(["failed", "runner_setup_failed"]);
    expect(v.message).toMatch(/no access token/);
    expect(owner.revokes).toHaveLength(1);
    expect(agentd.starts).toEqual([]);
  });

  it("a job with no repositories starts as before: no thread, no config", async () => {
    const v: any = await d.handle("superagent", "worker_spawn", { kind: "claude", slot: "here-w1", lead: "a" });
    expect(v.outcome).toBe("granted");
    expect(opened).toEqual([]);
    expect(agentd.prepares).toEqual([]);
  });
});

describe("the slot accounts of the appservice", () => {
  const calls: string[] = [];
  const fakeAs = (o: { joined?: string[]; inviteFails?: number } = {}) => ({
    registerUser: async (u: string) => { calls.push(`register ${u}`); },
    joinedRooms: async (u: string) => { calls.push(`joined ${u}`); return o.joined ?? []; },
    leave: async (r: string, u: string) => { calls.push(`leave ${r} ${u}`); },
    invite: async (r: string, by: string, u: string) => { calls.push(`invite ${r} ${by} ${u}`); if (o.inviteFails) throw new MatrixError(o.inviteFails, "M_FORBIDDEN"); },
    join: async (r: string, u: string) => { calls.push(`join ${r} ${u}`); },
    loginUser: async (u: string) => { calls.push(`login ${u}`); return "tok"; },
    logoutUser: async (u: string) => { calls.push(`logout ${u}`); },
    send: async (r: { roomId: string; body: string; mentions: string[]; sender?: string }) => { calls.push(`send ${r.roomId} as ${r.sender}`); return { eventId: "$e" }; },
  }) as unknown as AppserviceMatrix;
  beforeEach(() => { calls.length = 0; resetProcessRole(); declareProcess("dispatcher"); });

  it("registers, takes the reused slot out of the old job's rooms, invites as the superagent, joins, logs in", async () => {
    const s = new AppserviceSlots({ as: fakeAs({ joined: ["!old:x", "!w:x"] }), homeserverUrl: "http://hs", superagentId: "@superagent:x" });
    const r = await s.create({ slotAccount: "@here-w1:x", template: "worker", label: "here-w1", senders: [], rooms: ["!w:x"] });
    expect(r.accessToken).toBe("tok");
    expect(calls).toEqual(["register @here-w1:x", "logout @here-w1:x", "joined @here-w1:x", "leave !old:x @here-w1:x", "invite !w:x @superagent:x @here-w1:x", "join !w:x @here-w1:x", "login @here-w1:x"]);
    expect(await s.openJob("!w:x", "b", [])).toBe("$e");
    expect(calls.at(-1)).toBe("send !w:x as @superagent:x");
  });

  it("an invite that says 403 (already in the room) goes on to the join; any other error stops", async () => {
    await new AppserviceSlots({ as: fakeAs({ inviteFails: 403 }), homeserverUrl: "h", superagentId: "@superagent:x" }).create({ slotAccount: "@here-w1:x", template: "worker", label: "x", senders: [], rooms: ["!w:x"] });
    expect(calls).toContain("join !w:x @here-w1:x");
    await expect(new AppserviceSlots({ as: fakeAs({ inviteFails: 500 }), homeserverUrl: "h", superagentId: "@superagent:x" }).create({ slotAccount: "@here-w1:x", template: "worker", label: "x", senders: [], rooms: ["!w:x"] })).rejects.toThrow(/500/);
  });

  it("revoking a profile logs the slot's account out of every device, so an old worker's token stops working", async () => {
    const s = new AppserviceSlots({ as: fakeAs(), homeserverUrl: "h", superagentId: "@superagent:x" });
    const { profileId } = await s.create({ slotAccount: "@here-w1:x", template: "worker", label: "x", senders: [], rooms: [] });
    calls.length = 0;
    expect(await s.revoke(profileId)).toBe(true);
    expect(calls).toEqual(["logout @here-w1:x"]);
    await expect(s.revoke("prof_1")).rejects.toThrow(/not a profile/);
  });

  it("is the dispatcher's alone", () => {
    resetProcessRole();
    expect(() => new AppserviceSlots({ as: fakeAs(), homeserverUrl: "h", superagentId: "@superagent:x" })).toThrow(/dispatcher's alone/);
  });
});

describe("the appservice's login and the headers the appservice's mention prefix hides", () => {
  it("logs a user in with m.login.application_service, as that user, and refuses a user outside the namespace", async () => {
    const seen: any[] = [];
    const m = new AppserviceMatrix({
      homeserverUrl: "http://hs.test", userId: "@superagent:x", asToken: "as", hsToken: "hs", namespaces: ["@superagent:x", "@[^:]+-w[0-9]+:x"], listen: { host: "127.0.0.1", port: 0 }, stateDir: tmp(),
      fetch: (async (u: any, i: any) => { seen.push([String(u), JSON.parse(i.body)]); return new Response(JSON.stringify({ access_token: "syt_a", user_id: "@here-w1:x" }), { status: 200 }); }) as typeof fetch,
      filter: new WakeFilter({ role: "superagent", selfId: "@superagent:x", ownerId: "@o:x" }), log: () => {},
    });
    expect(await m.loginUser("@here-w1:x")).toBe("syt_a");
    expect(seen[0][0]).toBe("http://hs.test/_matrix/client/v3/login?user_id=%40here-w1%3Ax");
    expect(seen[0][1]).toMatchObject({ type: "m.login.application_service", identifier: { type: "m.id.user", user: "here-w1" } });
    await expect(m.loginUser("@someone:x")).rejects.toThrow(/not in the namespace/);
    seen.length = 0;
    await m.logoutUser("@here-w1:x");
    expect(seen[0][0]).toBe("http://hs.test/_matrix/client/v3/logout/all?user_id=%40here-w1%3Ax");
    await expect(m.logoutUser("@someone:x")).rejects.toThrow(/not in the namespace/);
  });

  it("a request, an answer and a lead-input header are found behind the ids the appservice writes at the front of a body", () => {
    expect(withoutMentionPrefix("@a:x @b:x hello @c:x")).toBe("hello @c:x");
    expect(withoutMentionPrefix("no prefix")).toBe("no prefix");
    expect(parseRequest("@superagent:x dispatch-input: worker-request\nlead: a\nkind: claude\nrepo: o/r\npriority: 2\n\nbrief")).toEqual({ lead: "a", kind: "claude", repo: "o/r", priority: 2, brief: "brief" });
    expect(parseAnswer("@lead-a:x lead-input: worker-answer $r started\nthe text")).toEqual({ id: "$r", outcome: "started", text: "the text" });
    expect(classify("@lead-a:x lead-input: debrief j1\nreport", false)).toEqual({ kind: "debrief", text: "(j1)\nreport" });
    expect(classify("@lead-a:x just a question", false)).toEqual({ kind: "ask", text: "@lead-a:x just a question" });
  });
});

describe("the one-Mac example files (examples/local) parse and agree with one another", () => {
  const read = (f: string) => readFileSync(`examples/local/${f}`, "utf8");
  it("project, lead, dispatch, machines, workers and the Tuwunel configuration", () => {
    const project = parseProject(read("project.toml"));
    expect(project.matrix).toMatchObject({ backend: "appservice", ownerId: "@owner:localhost", appservice: { userId: "@superagent:localhost", listen: { port: 9010 } } });
    const lead = parseLead("lead-a", read("leads/lead-a.toml"), project);
    expect(leadUserId(project, lead)).toBe("@lead-a:localhost");
    expect(lead.listen).toBe("127.0.0.1:9011");
    const d = parseDispatch(read("dispatch.toml"), { home: HOME });
    expect(d.matrix).toMatchObject({ userId: project.matrix.appservice!.userId, homeserverUrl: project.matrix.appservice!.homeserverUrl });
    expect(d.leads["lead-a"]).toMatchObject({ room: lead.workRoom, user: leadUserId(project, lead) });
    expect(Object.keys(parseWorkers(read("workers.toml")))).toEqual(["claude"]);
    const tw: any = parseToml(read("tuwunel.toml"));
    expect(tw.global.server_name).toBe("localhost");
    expect(tw.global.appservice["agent-swarm-superagent"].url).toBe(`http://${project.matrix.appservice!.listen.host}:${project.matrix.appservice!.listen.port}`);
    expect(tw.global.appservice["agent-swarm-lead-a"].url).toBe(`http://${lead.listen}`);
    expect(tw.global.http.listen.address).toEqual(["127.0.0.1"]);
  });
});
