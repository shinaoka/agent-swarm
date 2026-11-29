import { beforeEach, describe, expect, it } from "vitest";
import { Agentd, AgentdEntry, AgentdPort, shq } from "../src/dispatcher/agentd.js";
import { parseDispatch } from "../src/dispatcher/config.js";
import { Dispatcher } from "../src/dispatcher/dispatcher.js";
import { CreateProfile, OwnerPort, OwnerSurfaceError, OwnerUnreachable } from "../src/dispatcher/koushi-owner.js";
import { declareProcess, resetProcessRole } from "../src/dispatcher/process.js";
import { Approvals, WorkerBook } from "../src/dispatcher/state.js";
import { DISPATCH_BASE as BASE, tmp } from "./helpers.js";

/** Koushi's owner surface, in memory: the rules that matter here (a held slot, one profile per slot). */
class FakeOwner implements OwnerPort {
  profiles = new Map<string, CreateProfile>();
  held = new Set<string>();
  creates: CreateProfile[] = [];
  revokes: string[] = [];
  failCreate?: Error;
  failRevoke?: Error;
  private n = 0;
  async status() { return { role: "owner_surface", pool: [] }; }
  async profileList() { return { profiles: [...this.profiles.keys()].map((id) => ({ profile_id: id, label: this.profiles.get(id)!.label })), held_slots: [...this.held] }; }
  async create(p: CreateProfile) {
    this.creates.push(p);
    if (this.failCreate) throw this.failCreate;
    if (this.held.has(p.slotAccount)) throw new OwnerSurfaceError("profile/create", "conflict", "slot_held");
    if ([...this.profiles.values()].some((q) => q.slotAccount === p.slotAccount)) throw new OwnerSurfaceError("profile/create", "conflict", "slot_in_use");
    const id = `prof_${++this.n}`;
    this.profiles.set(id, p);
    return { profileId: id };
  }
  async setSenders() {}
  async setRooms() {}
  async setWake() {}
  async revoke(id: string) {
    this.revokes.push(id);
    if (this.failRevoke) throw this.failRevoke;
    return this.profiles.delete(id);
  }
}

class FakeAgentd implements AgentdPort {
  running = new Map<string, { machine: string; kind: string; cwd?: string }>();
  starts: any[] = [];
  killed: string[] = [];
  sent: Array<[string, string]> = [];
  fail?: Error;
  listFails = false;
  async spawn(machine: string, a: { kind: string; name: string; cwd?: string }) {
    if (this.fail) throw this.fail;
    this.starts.push({ machine, ...a });
    this.running.set(a.name, { machine, kind: a.kind, cwd: a.cwd });
  }
  async list(machine: string): Promise<AgentdEntry[]> {
    if (this.listFails) throw new Error("ssh: timeout");
    return [...this.running].filter(([, v]) => v.machine === machine).map(([name, v]) => ({ name, kind: v.kind, state: "running" }));
  }
  async tail(_m: string, name: string) { return `screen of ${name}`; }
  async send(_m: string, name: string, text: string) { this.sent.push([name, text]); }
  async kill(_m: string, name: string) { this.killed.push(name); this.running.delete(name); }
}

const HOME = "/home/o";
let owner: FakeOwner, agentd: FakeAgentd, d: Dispatcher, stateDir: string, approvals: Approvals;
const cfg = () => parseDispatch(BASE, { home: HOME });
const spawn = (a: object) => d.handle("superagent", "worker_spawn", { kind: "claude", name: "w1", ...a });

beforeEach(() => {
  resetProcessRole();
  declareProcess("dispatcher");
  owner = new FakeOwner();
  agentd = new FakeAgentd();
  stateDir = tmp();
  approvals = new Approvals(stateDir);
  d = new Dispatcher({ cfg: cfg(), owner, agentd, book: new WorkerBook(stateDir), approvals, home: HOME });
});

describe("worker_spawn: the rules", () => {
  it("starts a worker: a profile first, then the agent, with the kind's senders and rooms", async () => {
    const v = await spawn({});
    expect(v).toMatchObject({ outcome: "granted", result: { name: "w1", machine: "evo", slot: "@w1:x", cwd: "/home/o/work/koushi" } });
    expect(owner.creates).toEqual([{ slotAccount: "@w1:x", template: "worker", label: "w1", senders: ["@sa:x"], rooms: ["!r:x"], spaces: [] }]);
    expect(agentd.starts).toEqual([{ machine: "evo", kind: "claude", name: "w1", cwd: "/home/o/work/koushi" }]);
  });

  it("a caller that may not start that kind is refused, and nothing is started or provisioned", async () => {
    const v = await d.handle("superagent", "worker_spawn", { kind: "codex", name: "x" });
    expect(v).toMatchObject({ outcome: "refused", reason: "unknown_kind" });
    const cfg2 = parseDispatch(BASE.replace('may_start = ["claude", "advisor"]', 'may_start = ["advisor"]').replace("{ claude = 2 }", "{}"), { home: HOME });
    d = new Dispatcher({ cfg: cfg2, owner, agentd, book: new WorkerBook(stateDir), approvals, home: HOME });
    expect(await spawn({})).toMatchObject({ outcome: "refused", reason: "kind_not_allowed" });
    expect(await d.handle("stranger", "worker_spawn", { kind: "claude", name: "x" })).toMatchObject({ outcome: "refused", reason: "unknown_caller" });
    expect(owner.creates).toEqual([]);
    expect(agentd.starts).toEqual([]);
  });

  it("the third claude when max_concurrent.claude = 2 is refused with the reason", async () => {
    expect(await spawn({ name: "a" })).toMatchObject({ outcome: "granted" });
    expect(await spawn({ name: "b" })).toMatchObject({ outcome: "granted" });
    const v = await spawn({ name: "c" });
    expect(v).toMatchObject({ outcome: "refused", reason: "concurrency_limit" });
    expect((v as any).message).toMatch(/already runs 2 of kind claude; the limit is 2/);
    expect(agentd.starts.map((s) => s.name)).toEqual(["a", "b"]);
    expect(owner.profiles.size).toBe(2);
  });

  it("a freed slot counts again: killing one worker lets the next start", async () => {
    await spawn({ name: "a" });
    await spawn({ name: "b" });
    expect(await d.handle("superagent", "worker_kill", { name: "a" })).toMatchObject({ outcome: "granted" });
    expect(owner.revokes).toEqual(["prof_1"]);
    expect(await spawn({ name: "c" })).toMatchObject({ outcome: "granted", result: { slot: "@w1:x" } });
  });

  it("needs_owner: an advisor without the owner's token is refused; with a token for it, started once", async () => {
    const adv = (a: object = {}) => d.handle("superagent", "worker_spawn", { kind: "advisor", name: "koushi", ...a });
    expect(await adv()).toMatchObject({ outcome: "refused", reason: "needs_owner" });
    expect(await adv({ approval: "made-up" })).toMatchObject({ outcome: "refused", reason: "needs_owner" });
    expect(await adv({ approval: approvals.issue("advisor", "other") })).toMatchObject({ outcome: "refused", reason: "needs_owner" });
    expect(await adv({ approval: approvals.issue("claude", "koushi") })).toMatchObject({ outcome: "refused", reason: "needs_owner" });
    expect(agentd.starts).toEqual([]);
    expect(owner.creates).toEqual([]);
    const t = approvals.issue("advisor", "koushi");
    expect(await adv({ approval: t })).toMatchObject({ outcome: "granted", result: { machine: "here" } });
    await d.handle("superagent", "worker_kill", { name: "koushi" });
    expect(await adv({ approval: t })).toMatchObject({ outcome: "refused", reason: "needs_owner" });   // used up
  });

  it("an approval expires", async () => {
    let now = 1_000;
    const a = new Approvals(stateDir, () => now);
    const t = a.issue("advisor", "k");
    expect(a.valid(t, "advisor", "k")).toBe(true);
    now += 25 * 3600_000;
    expect(a.valid(t, "advisor", "k")).toBe(false);
  });

  it("an approval that was not used because the spawn failed is still there", async () => {
    const t = approvals.issue("advisor", "koushi");
    agentd.fail = new Error("down");
    expect(await d.handle("superagent", "worker_spawn", { kind: "advisor", name: "koushi", approval: t })).toMatchObject({ outcome: "failed" });
    agentd.fail = undefined;
    expect(await d.handle("superagent", "worker_spawn", { kind: "advisor", name: "koushi", approval: t })).toMatchObject({ outcome: "granted" });
  });
});

describe("worker_spawn: provisioning rolls back", () => {
  it("Koushi refuses with slot_held: no agent is started, and the reason says why", async () => {
    owner.held = new Set(["@w1:x", "@w2:x", "@w3:x"]);
    const v = await spawn({});
    expect(v).toMatchObject({ outcome: "refused", reason: "koushi_slot_held" });
    expect((v as any).message).toMatch(/no agent was started/);
    expect(agentd.starts).toEqual([]);
    expect(new WorkerBook(stateDir).list()).toEqual([]);
  });

  it("a held slot is skipped for the next slot of the pool", async () => {
    owner.held = new Set(["@w1:x"]);
    expect(await spawn({})).toMatchObject({ outcome: "granted", result: { slot: "@w2:x" } });
  });

  it("other Koushi refusals stop the spawn with their own reason, typed", async () => {
    owner.failCreate = new OwnerSurfaceError("profile/create", "invalid_params", "sender_outside_ceiling");
    expect(await spawn({})).toMatchObject({ outcome: "refused", reason: "koushi_sender_outside_ceiling" });
    owner.failCreate = new OwnerSurfaceError("profile/create", "conflict", "joined_outside_scope");
    expect(await spawn({})).toMatchObject({ outcome: "refused", reason: "koushi_joined_outside_scope" });
    owner.failCreate = new OwnerUnreachable("socket gone");
    expect(await spawn({})).toMatchObject({ outcome: "failed", reason: "koushi_unreachable" });
    expect(agentd.starts).toEqual([]);
  });

  it("agentd fails after the profile was created: the profile is revoked and the request refused", async () => {
    agentd.fail = new Error("ssh: connection refused");
    const v = await spawn({});
    expect(v).toMatchObject({ outcome: "failed", reason: "agentd_failed" });
    expect((v as any).message).toMatch(/connection refused.*the profile was revoked, nothing is left running/);
    expect(owner.creates).toHaveLength(1);
    expect(owner.revokes).toEqual(["prof_1"]);
    expect(owner.profiles.size).toBe(0);
    expect(new WorkerBook(stateDir).list()).toEqual([]);
  });

  it("when the revoke also fails, the reason says so and the next spawn revokes the orphan", async () => {
    agentd.fail = new Error("down");
    owner.failRevoke = new OwnerUnreachable("koushi gone");
    const v = await spawn({});
    expect((v as any).message).toMatch(/could NOT be revoked/);
    expect(owner.profiles.size).toBe(1);
    agentd.fail = undefined;
    owner.failRevoke = undefined;
    expect(await spawn({ name: "w2" })).toMatchObject({ outcome: "granted" });
    expect(owner.revokes).toContain("prof_1");
    expect([...owner.profiles.keys()]).toEqual(["prof_2"]);
  });

  it("a worker that agentd no longer runs frees its slot and its profile", async () => {
    await spawn({ name: "a" });
    await spawn({ name: "b" });
    agentd.running.delete("a");
    const l = await d.handle("superagent", "worker_list", {});
    expect((l as any).result.map((w: any) => [w.name, w.state])).toEqual([["a", "ended"], ["b", "running"]]);
    expect(owner.profiles.size).toBe(1);
    expect(await spawn({ name: "c" })).toMatchObject({ outcome: "granted" });   // a's place is free
    expect(await spawn({ name: "a" })).toMatchObject({ outcome: "refused", reason: "name_in_use" });
  });

  it("when agentd cannot be asked, what is known is kept", async () => {
    await spawn({ name: "a" });
    agentd.listFails = true;
    expect((await d.handle("superagent", "worker_list", {}) as any).result).toHaveLength(1);
    expect(owner.profiles.size).toBe(1);
  });
});

describe("the other requests", () => {
  it("tail, send and kill act only on the caller's own workers", async () => {
    await spawn({});
    expect(await d.handle("superagent", "worker_tail", { name: "w1", lines: 20 })).toEqual({ outcome: "granted", result: "screen of w1" });
    expect(await d.handle("superagent", "worker_send", { name: "w1", text: "y" })).toMatchObject({ outcome: "granted" });
    expect(agentd.sent).toEqual([["w1", "y"]]);
    expect(await d.handle("superagent", "worker_tail", { name: "nope" })).toMatchObject({ reason: "unknown_worker" });
    expect(await d.handle("superagent", "worker_tail", { name: "w1", lines: 0 })).toMatchObject({ reason: "bad_request" });
    new WorkerBook(stateDir).update("w1", { caller: "someone-else" });
    expect(await d.handle("superagent", "worker_kill", { name: "w1" })).toMatchObject({ outcome: "refused", reason: "not_your_worker" });
    expect(agentd.killed).toEqual([]);
  });

  it("a failed kill leaves the worker and its profile as they were", async () => {
    await spawn({});
    agentd.kill = async () => { throw new Error("ssh: timeout"); };
    expect(await d.handle("superagent", "worker_kill", { name: "w1" })).toMatchObject({ outcome: "failed", reason: "agentd_failed" });
    expect(owner.revokes).toEqual([]);
    expect(new WorkerBook(stateDir).get("w1")).toBeDefined();
  });

  it("status says what the caller may do and how much it runs; an unknown request is refused", async () => {
    await spawn({});
    expect(await d.handle("superagent", "status", {})).toMatchObject({ outcome: "granted", result: { may_start: ["claude", "advisor"], running: { claude: 1, advisor: 0 }, max_concurrent: { claude: 2 } } });
    expect(await d.handle("superagent", "profile/create", {})).toMatchObject({ outcome: "refused", reason: "unknown_request" });
  });

  it("recovery revokes a profile no worker owns (a dispatcher that died between its halves)", async () => {
    await owner.create({ slotAccount: "@w2:x", template: "worker", label: "ghost", senders: ["@sa:x"], rooms: ["!r:x"] });
    expect(await d.recover()).toEqual(["prof_1"]);
    expect(owner.profiles.size).toBe(0);
  });
});

describe("agentd over SSH, against a fake exec", () => {
  it("a local machine runs agentd directly; a remote one runs ssh with its key and one quoted command line", async () => {
    const calls: Array<[string, string[]]> = [];
    const a = new Agentd({ machines: cfg().machines, exec: async (c, args) => { calls.push([c, args]); return "[]"; } });
    await a.spawn("here", { kind: "advisor", name: "k", cwd: "/w" });
    await a.spawn("evo", { kind: "claude", name: "w1", cwd: "/home/o/work/it's" });
    await a.send("evo", "w1", "y; rm -rf ~");
    expect(calls[0]).toEqual(["agentd", ["spawn", "advisor", "--name", "k", "--cwd", "/w"]]);
    expect(calls[1][0]).toBe("ssh");
    expect(calls[1][1]).toEqual(expect.arrayContaining(["-i", "/home/o/.ssh/k", "IdentitiesOnly=yes", "agentd@evo"]));
    expect(calls[1][1].at(-1)).toBe(`'spawn' 'claude' '--name' 'w1' '--cwd' '/home/o/work/it'\\''s'`);
    expect(calls[2][1].at(-1)).toBe(`'send' 'w1' 'y; rm -rf ~'`);
    expect(shq("a b")).toBe("'a b'");
  });

  it("is not constructible outside the dispatcher process", () => {
    resetProcessRole();
    expect(() => new Agentd({ machines: {} })).toThrow(/dispatcher's alone/);
    declareProcess("superagent");
    expect(() => new Agentd({ machines: {} })).toThrow(/dispatcher's alone/);
  });
});
