import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { Agentd, execFileText, shq } from "../src/dispatcher/agentd.js";
import { parseDispatch } from "../src/dispatcher/config.js";
import { Dispatcher, withLeadDetails } from "../src/dispatcher/dispatcher.js";
import { OwnerSurfaceError, OwnerUnreachable } from "../src/dispatcher/koushi-owner.js";
import { declareProcess, resetProcessRole } from "../src/dispatcher/process.js";
import { Approvals, WorkerBook } from "../src/dispatcher/state.js";
import { Ledger, LedgerView } from "../src/ledger/ledger.js";
import { FakeAgentd, FakeOwner } from "./dispatcher-fakes.js";
import { DISPATCH_BASE as BASE, tmp } from "./helpers.js";

const HOME = "/home/o";
let owner: FakeOwner, agentd: FakeAgentd, d: Dispatcher, stateDir: string, approvals: Approvals, book: WorkerBook;
const cfg = () => parseDispatch(BASE, { home: HOME });
const spawn = (a: object) => d.handle("superagent", "worker_spawn", { kind: "claude", slot: "w1", ...a });

beforeEach(() => {
  resetProcessRole();
  declareProcess("dispatcher");
  owner = new FakeOwner();
  agentd = new FakeAgentd();
  stateDir = tmp();
  approvals = new Approvals(stateDir);
  book = new WorkerBook(stateDir);
  d = new Dispatcher({ cfg: cfg(), owner, agentd, book, approvals, home: HOME });
});

describe("worker_spawn: the rules", () => {
  it("starts a worker: a profile first, then the agent, with the kind's senders and rooms", async () => {
    const v = await spawn({});
    expect(v).toMatchObject({ outcome: "granted", result: { name: "w1", machine: "evo", slot: "w1", account: "@w1:x", cwd: "~/projects/workers/w1" } });
    expect(owner.creates).toEqual([{ slotAccount: "@w1:x", template: "worker", label: "w1", senders: ["@sa:x"], rooms: ["!r:x"], spaces: [] }]);
    expect(agentd.starts).toEqual([{ machine: "evo", kind: "claude", name: "w1", cwd: "~/projects/workers/w1" }]);
  });

  it("a caller that may not start that kind is refused, and nothing is started or provisioned", async () => {
    const v = await d.handle("superagent", "worker_spawn", { kind: "codex", slot: "w1" });
    expect(v).toMatchObject({ outcome: "refused", reason: "unknown_kind" });
    const cfg2 = parseDispatch(BASE.replace('may_start = ["claude", "advisor"]', 'may_start = ["advisor"]').replace("{ claude = 2 }", "{}"), { home: HOME });
    d = new Dispatcher({ cfg: cfg2, owner, agentd, book: new WorkerBook(stateDir), approvals, home: HOME });
    expect(await spawn({})).toMatchObject({ outcome: "refused", reason: "kind_not_allowed" });
    expect(await d.handle("stranger", "worker_spawn", { kind: "claude", slot: "w1" })).toMatchObject({ outcome: "refused", reason: "unknown_caller" });
    expect(owner.creates).toEqual([]);
    expect(agentd.starts).toEqual([]);
  });

  it("the third claude when max_concurrent.claude = 2 is refused with the reason", async () => {
    expect(await spawn({ slot: "w1" })).toMatchObject({ outcome: "granted" });
    expect(await spawn({ slot: "w2" })).toMatchObject({ outcome: "granted" });
    const v = await spawn({ slot: "w3" });
    expect(v).toMatchObject({ outcome: "refused", reason: "concurrency_limit" });
    expect((v as any).message).toMatch(/already runs 2 of kind claude; the limit is 2/);
    expect(agentd.starts.map((s) => s.name)).toEqual(["w1", "w2"]);
    expect(owner.profiles.size).toBe(2);
  });

  it("a freed slot counts again: killing one worker lets the next start", async () => {
    await spawn({ slot: "w1" });
    await spawn({ slot: "w2" });
    expect(await d.handle("superagent", "worker_kill", { name: "w1" })).toMatchObject({ outcome: "granted" });
    expect(owner.revokes).toEqual(["prof_1"]);
    expect(await spawn({ slot: "w1" })).toMatchObject({ outcome: "granted", result: { account: "@w1:x" } });
  });

  it("needs_owner: an advisor without the owner's token is refused; with a token for it, started once", async () => {
    const adv = (a: object = {}) => d.handle("superagent", "worker_spawn", { kind: "advisor", slot: "adv", ...a });
    expect(await adv()).toMatchObject({ outcome: "refused", reason: "needs_owner" });
    expect(await adv({ approval: "made-up" })).toMatchObject({ outcome: "refused", reason: "needs_owner" });
    expect(await adv({ approval: approvals.issue("advisor", "other") })).toMatchObject({ outcome: "refused", reason: "needs_owner" });
    expect(await adv({ approval: approvals.issue("claude", "adv") })).toMatchObject({ outcome: "refused", reason: "needs_owner" });
    expect(agentd.starts).toEqual([]);
    expect(owner.creates).toEqual([]);
    const t = approvals.issue("advisor", "adv");
    expect(await adv({ approval: t })).toMatchObject({ outcome: "granted", result: { machine: "here" } });
    await d.handle("superagent", "worker_kill", { name: "adv" });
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
    const t = approvals.issue("advisor", "adv");
    agentd.fail = new Error("down");
    expect(await d.handle("superagent", "worker_spawn", { kind: "advisor", slot: "adv", approval: t })).toMatchObject({ outcome: "failed" });
    agentd.fail = undefined;
    expect(await d.handle("superagent", "worker_spawn", { kind: "advisor", slot: "adv", approval: t })).toMatchObject({ outcome: "granted" });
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

  it("a slot Koushi holds is refused, and no other slot is tried in its place", async () => {
    owner.held = new Set(["@w1:x"]);
    expect(await spawn({})).toMatchObject({ outcome: "refused", reason: "koushi_slot_held" });
    expect(owner.creates.map((c) => c.slotAccount)).toEqual(["@w1:x"]); // w2 and w3 were free, and not tried
    expect(agentd.starts).toEqual([]);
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
    expect(await spawn({ slot: "w2" })).toMatchObject({ outcome: "granted" });
    expect(owner.revokes).toContain("prof_1");
    expect([...owner.profiles.keys()]).toEqual(["prof_2"]);
  });

  it("a worker whose session vanished is started again, and frees its slot only after two losses", async () => {
    await spawn({ slot: "w1" });
    await spawn({ slot: "w2" });
    agentd.running.delete("w1");
    const l = await d.handle("superagent", "worker_list", {});
    // the slot still holds the job, so the dispatcher starts it again instead of ending it (a tmux server can die)
    expect((l as any).result.map((w: any) => [w.name, w.state])).toEqual([["w1", "running"], ["w2", "running"]]);
    expect(owner.profiles.size).toBe(2);
    for (let i = 0; i < 3; i++) { agentd.running.delete("w1"); await d.handle("superagent", "worker_list", {}); }
    expect(owner.profiles.size).toBe(1); // after two respawns it is ended and its profile is gone
    expect(await spawn({ slot: "w3" })).toMatchObject({ outcome: "granted" });   // w1's place is free
    expect(await spawn({ slot: "w2" })).toMatchObject({ outcome: "refused", reason: "slot_busy" });
  });

  it("a slot agentd runs but the book does not know is refused before any profile is made", async () => {
    agentd.running.set("w1", { machine: "evo", kind: "claude" });
    expect(await spawn({ slot: "w1" })).toMatchObject({ outcome: "refused", reason: "slot_busy" });
    expect(owner.creates).toEqual([]);
    expect(owner.profiles.size).toBe(0);
  });

  it("when agentd cannot be asked, what is known is kept", async () => {
    await spawn({ slot: "w1" });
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

describe("worker_spawn: preparing the slot", () => {
  const LEAD = '\n[lead.lead-a]\nrepos = ["org/repo-a", "org/repo-b"]\nupstream = ["org/up"]\n';
  const prep = (a: object) => spawn({ lead: "lead-a", ...a });
  beforeEach(() => { d = new Dispatcher({ cfg: parseDispatch(BASE + LEAD, { home: HOME }), owner, agentd, book: new WorkerBook(stateDir), approvals, home: HOME }); });
  it("prepares the chosen slot before the agent starts, and records repository+SHA and the facts path", async () => {
    const c = parseDispatch(BASE + LEAD, { home: HOME });
    c.factsDir = "/cfg/rules/facts/shared";
    d = new Dispatcher({ cfg: c, owner, agentd, book: new WorkerBook(stateDir), approvals, home: HOME });
    const v = await prep({ repos: ["org/repo-a"], job: "job-17" });
    expect(agentd.prepares).toEqual([{ machine: "evo", slot: "w1", repos: ["org/repo-a"], facts: "/cfg/rules/facts/shared", job: "job-17" }]);
    expect(agentd.starts[0].cwd).toBe("/w/w1");
    expect(v).toMatchObject({ outcome: "granted", result: { cwd: "/w/w1", facts_dir: "/w/w1/.agent/facts", clones: [{ repo: "org/repo-a", sha: "a".repeat(40) }] } });
    expect(new WorkerBook(stateDir).get("w1")).toMatchObject({ job: "job-17", factsDir: "/w/w1/.agent/facts", clones: [{ repo: "org/repo-a", sha: "a".repeat(40) }] });
  });

  it("reports what the slot held to the superagent and the previous job's lead", async () => {
    new WorkerBook(stateDir).add({ name: "old", kind: "claude", caller: "superagent", lead: "lead-b", machine: "evo", profileId: "p0", slot: "@w1:x", startedAt: "2026-11-30T00:00:00Z", endedAt: "2026-11-30T01:00:00Z" });
    agentd.archive = { path: "/w/.archive/w1-job-16-2026-12-01", previousJob: "job-16", leftovers: [{ dir: "repo-a", reasons: ["stash"] }] };
    const v = await prep({ repos: ["org/repo-a"] });
    expect(v).toMatchObject({ outcome: "granted", result: { leftover: { path: "/w/.archive/w1-job-16-2026-12-01", notify: ["superagent", "lead:lead-b"] } } });
  });

  it("a failed prepare starts nothing and revokes the profile", async () => {
    agentd.prepareFails = new Error("disk full");
    const v = await prep({ repos: ["org/repo-a"] });
    expect(v).toMatchObject({ outcome: "failed", reason: "prepare_failed" });
    expect(agentd.starts).toEqual([]);
    expect(owner.revokes).toHaveLength(1);
    expect(new WorkerBook(stateDir).get("w1")).toBeUndefined();
  });

  it("without repos nothing is prepared, and the agent starts in the slot's directory", async () => {
    await prep({});
    expect(agentd.prepares).toEqual([]);
    expect(agentd.starts[0].cwd).toBe("~/projects/workers/w1");
  });

  it("the job defaults to the slot; a lead's upstream repository is prepared too and recorded read-only", async () => {
    const v = await prep({ repos: ["org/repo-b", "org/up"] });
    expect(agentd.prepares).toMatchObject([{ slot: "w1", repos: ["org/repo-b", "org/up"], job: "w1" }]);
    expect(v).toMatchObject({ outcome: "granted", result: { account: "@w1:x", read_only: ["org/up"] } });
    expect(new WorkerBook(stateDir).get("w1")).toMatchObject({ lead: "lead-a", slot: "@w1:x", readOnly: ["org/up"], job: "w1" });
  });

  it("a repository outside the lead's refusal precedes any preparation", async () => {
    expect(await prep({ repos: ["org/other"] })).toMatchObject({ outcome: "refused", reason: "repo_not_allowed" });
    expect(agentd.prepares).toEqual([]);
    expect(owner.creates).toEqual([]);
  });

  it("the Agentd client sends the prepare command as one quoted line", async () => {
    const seen: string[][] = [];
    const a = new Agentd({ machines: { evo: { name: "evo", local: true } }, exec: async (_c, args) => { seen.push(args); return JSON.stringify({ slot: "w1", dir: "/w/w1", job: "j", clones: [], factsDir: null, env: {} }); } });
    await a.prepare("evo", { slot: "w1", repos: ["org/repo-a", "org/repo-b"], facts: "/f", job: "j" });
    expect(seen[0]).toEqual(["prepare", "w1", "--repos", "org/repo-a,org/repo-b", "--facts", "/f", "--job", "j"]);
  });

  it("the runner's config goes to prepare on standard input, locally and over SSH, and is in no argument", async () => {
    const seen: Array<{ cmd: string; args: string[]; stdin?: string }> = [];
    const a = new Agentd({ machines: cfg().machines, exec: async (cmd, args, o) => { seen.push({ cmd, args, stdin: o.stdin }); return JSON.stringify({ slot: "w1", dir: "/w/w1", job: "j", clones: [], factsDir: null, env: {} }); } });
    await a.prepare("here", { slot: "w1", repos: ["org/repo-a"], runner: '{"access_token":"secret"}\n' });
    await a.prepare("evo", { slot: "w1", repos: ["org/repo-a"], runner: '{"access_token":"secret"}\n' });
    expect(seen.map((c) => c.stdin)).toEqual(['{"access_token":"secret"}\n', '{"access_token":"secret"}\n']);
    expect(seen[0].args).toEqual(["prepare", "w1", "--repos", "org/repo-a", "--runner-config-stdin"]);
    expect(seen[1].cmd).toBe("ssh");
    expect(seen[1].args.at(-1)).toBe("'prepare' 'w1' '--repos' 'org/repo-a' '--runner-config-stdin'");
    expect(JSON.stringify(seen.map((c) => c.args))).not.toContain("secret");
  });

  it("the real exec writes the input to the program's standard input, and a program that never reads it is an ordinary exit", async () => {
    expect(await execFileText(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], { timeoutMs: 10_000, stdin: "hello" })).toBe("hello");
    for (let i = 0; i < 5; i++) await expect(execFileText("sh", ["-c", "exit 3"], { timeoutMs: 10_000, stdin: "x".repeat(200_000) })).rejects.toThrow();
  });
});

describe("lead_workers: a lead's program asks which of its workers run", () => {
  const CFG = BASE + '\n[caller.lead-lead-a]\nmay_start = []\n\n[lead.lead-a]\nrepos = ["org/repo-a"]\n\n[lead.lead-b]\nrepos = ["org/repo-b"]\n';
  beforeEach(() => { d = new Dispatcher({ cfg: parseDispatch(CFG, { home: HOME }), owner, agentd, book: new WorkerBook(stateDir), approvals, home: HOME }); });

  it("lists the workers of that lead, whoever started them, running or ended after agentd stops one; never another lead's", async () => {
    await spawn({ slot: "w1", lead: "lead-a", repos: ["org/repo-a"] });
    await spawn({ slot: "w2", lead: "lead-b", repos: ["org/repo-b"] });
    // the reply carries the workers, the free slots per kind and the lead's occupancy (#132)
    const ask = async () => ((await d.handle("lead-lead-a", "lead_workers", {})) as any).result.workers.map((w: any) => [w.name, w.state]);
    expect(await ask()).toEqual([["w1", "running"]]);
    agentd.running.delete("w1"); // the session vanished: the slot still holds the job, so it is started again
    expect(await ask()).toEqual([["w1", "running"]]);
    for (let i = 0; i < 3; i++) { agentd.running.delete("w1"); await ask(); }
    expect(await ask()).toEqual([["w1", "ended"]]); // after the bounded respawns it ends
  });

  it("a caller that is not a configured lead's is refused", async () => {
    expect(await d.handle("superagent", "lead_workers", {})).toMatchObject({ outcome: "refused", reason: "not_a_lead" });
  });
});

describe("the lead's full instructions in a one-line brief (#49)", () => {
  it("are appended from the newest reports file, once", () => {
    const dir = mkdtempSync(join(tmpdir(), "leadmem-"));
    mkdirSync(join(dir, "reports"), { recursive: true });
    writeFileSync(join(dir, "reports", "p1.1-2026-12-07T00-00-00Z.md"), "Use --force-with-lease=refs/heads/x:abc123.\n");
    const withDetails = withLeadDetails("do the thing", dir, "p1.1");
    expect(withDetails).toContain("do the thing");
    expect(withDetails).toContain("## The lead's full instructions (p1.1-");
    expect(withDetails).toContain("--force-with-lease=refs/heads/x:abc123");
    // a brief that already quotes the file is left alone, and another step gets nothing
    expect(withLeadDetails(withDetails, dir, "p1.1")).toBe(withDetails);
    expect(withLeadDetails("do the thing", dir, "p9.9")).toBe("do the thing");
    expect(withLeadDetails("do the thing", undefined, "p1.1")).toBe("do the thing");
  });
});

describe("a worker that stopped printing (#70)", () => {
  it("is not ended and its token is not revoked", async () => {
    const v = await spawn({});
    expect(v.outcome).toBe("granted");
    agentd.states.set("w1", "hung"); // the runner said it is stuck, the pane is alive
    await d.reconcile();
    expect(book.list().find((w) => w.name === "w1")?.endedAt).toBeUndefined();
    expect(owner.revokes).toEqual([]);
  });

  it("is kept when the respawn finds its session still there", async () => {
    await spawn({});
    agentd.running.delete("w1"); // the list does not show it, but tmux still has the session
    agentd.fail = new Error("tmux: duplicate session: w1");
    await d.reconcile();
    expect(book.list().find((w) => w.name === "w1")?.endedAt).toBeUndefined();
    expect(owner.revokes).toEqual([]);
  });
});

describe("a tail for a slot whose record is gone (#79)", () => {
  it("reads the machine's log instead of refusing", async () => {
    // the log exists on the host but the book has no record: a read must still work
    agentd.running.set("ghost-w1", { machine: "evo", kind: "claude" });
    const v = await d.handle("superagent", "worker_tail", { name: "ghost-w1", lines: 30 });
    expect(v).toMatchObject({ outcome: "granted", result: "screen of ghost-w1" });
  });
});

describe("a machine lease (#90)", () => {
  // a lead whose ledger declares a measurement step that needs evo2 to itself
  const withLease = async (o: { park?: boolean } = {}) => {
    const mem = join(stateDir, "mem-lead-a");
    mkdirSync(join(mem, "tasks"), { recursive: true });
    const l = new Ledger(mem, () => new Date("2026-12-10T09:00:00Z"), { scope: "lead:a" });
    l.createPlan({ title: "measure", steps: [{ title: "p298.3 six cells", exclusive_machine: "evo", done_when: { type: "tag_exists", repo: "org/repo-a", tag: "v1" } }] }, "lead:a");
    if (o.park) l.setState("p1.1", "waiting", { actor: "lead:a", waiting_on: "a date", until: "2026-12-11T00:00:00Z" });
    const c = parseDispatch(`${BASE}\n[lead.lead-a]\nrepos = ["org/repo-a"]\nmemory = "${mem}"\n`, { home: HOME });
    d = new Dispatcher({ cfg: c, owner, agentd, book: new WorkerBook(stateDir), approvals, home: HOME });
    return mem;
  };

  it("refuses another worker on the leased machine, naming the lease", async () => {
    await withLease();
    const v = await spawn({ lead: "lead-a", step: "other", repos: ["org/repo-a"] });
    expect(v).toMatchObject({ outcome: "refused", reason: "machine_leased" });
    expect((v as any).message).toContain("leased by lead-a p1.1");
  });

  it("starts the holder's worker once the machine is idle, and refuses it while others run there", async () => {
    await withLease();
    // a worker already running on the machine from another step
    book.add({ name: "w9", kind: "claude", caller: "superagent", machine: "evo", profileId: "p9", slot: "@w9:x", cwd: "/w/w9", startedAt: new Date().toISOString(), step: "old" } as any);
    const busy = await spawn({ lead: "lead-a", step: "p1.1", repos: ["org/repo-a"] });
    expect(busy).toMatchObject({ outcome: "refused", reason: "machine_busy" });
    expect((busy as any).message).toContain("w9");
    // the machine is idle: the lease-holding step starts. Ending it in the book is not enough — the lease asks agentd,
    // which is the machine (the book cannot see a session it never started, #95).
    book.update("w9", { endedAt: new Date().toISOString() } as any);
    agentd.states.set("w9", "exited 0");
    const ok = await spawn({ lead: "lead-a", step: "p1.1", repos: ["org/repo-a"] });
    expect(ok).toMatchObject({ outcome: "granted" });
  });

  it("a step that waits (no longer a park) releases the machine", async () => {
    await withLease({ park: true });
    expect(await spawn({ lead: "lead-a", step: "other", repos: ["org/repo-a"] })).toMatchObject({ outcome: "granted" });
  });
});

describe("a lease admits one worker, in its own slot (#95)", () => {
  it("refuses a second slot for the holding step, and starts it again in the slot the lease already recorded", async () => {
    const mem = join(stateDir, "mem-lead-a");
    mkdirSync(join(mem, "tasks"), { recursive: true });
    const l = new Ledger(mem, () => new Date("2026-12-10T09:00:00Z"), { scope: "lead:a" });
    l.createPlan({ title: "measure", steps: [{ title: "p475.11", exclusive_machine: "evo", done_when: { type: "tag_exists", repo: "org/repo-a", tag: "v1" } }] }, "lead:a");
    d = new Dispatcher({ cfg: parseDispatch(`${BASE}\n[lead.lead-a]\nrepos = ["org/repo-a"]\nmemory = "${mem}"\n`, { home: HOME }), owner, agentd, book: new WorkerBook(stateDir), approvals, home: HOME });
    // the lease's worker starts in w1
    expect(await spawn({ lead: "lead-a", step: "p1.1", repos: ["org/repo-a"] })).toMatchObject({ outcome: "granted" });
    // a take-over in another slot is refused while the lease's worker runs
    const take = await d.handle("superagent", "worker_spawn", { kind: "claude", slot: "w2", lead: "lead-a", step: "p1.1", repos: ["org/repo-a"] });
    expect(take).toMatchObject({ outcome: "refused", reason: "lease_held" });
    expect((take as any).message).toContain("w1 already holds that lease's slot");
  });
});

describe("a step that publishes needs the owner's approval (#114)", () => {
  it("refuses the spawn without an approval token, and starts it with one", async () => {
    const mem = join(stateDir, "mem-lead-a");
    mkdirSync(join(mem, "tasks"), { recursive: true });
    const l = new Ledger(mem, () => new Date("2026-12-12T06:00:00Z"), { scope: "lead:a" });
    l.createPlan({ title: "publish", steps: [{ title: "publish t4a", done_when: { type: "package_published", registry: "crates", name: "t4a-cuda-runtime", version: "0.1.2", repo: "tensor4all/t4a-cuda-kernels" } }] }, "lead:a");
    d = new Dispatcher({ cfg: parseDispatch(`${BASE}\n[lead.lead-a]\nrepos = ["org/repo-a"]\nmemory = "${mem}"\n`, { home: HOME }), owner, agentd, book: new WorkerBook(stateDir), approvals, home: HOME });
    const no = await spawn({ lead: "lead-a", step: "p1.1", repos: ["org/repo-a"] });
    expect(no).toMatchObject({ outcome: "refused", reason: "publish_needs_owner" });
    // the owner's token, issued for this kind and slot, unlocks it
    const token = approvals.issue("claude", "w1");
    const ok = await spawn({ lead: "lead-a", step: "p1.1", repos: ["org/repo-a"], approval: token });
    expect(ok).toMatchObject({ outcome: "granted" });
  });
});

describe("idle capacity is a number the lead can read (#132)", () => {
  it("reports the free slots per kind it may start, and its own occupancy", async () => {
    const mem = join(stateDir, "mem-lead-a");
    mkdirSync(join(mem, "tasks"), { recursive: true });
    d = new Dispatcher({
      cfg: parseDispatch(`${BASE}\n[caller.lead-lead-a]\nmay_start = ["claude"]\n[lead.lead-a]\nrepos = ["org/repo-a"]\nmemory = "${mem}"\n`, { home: HOME }),
      owner, agentd, book: new WorkerBook(stateDir), approvals, home: HOME,
    });
    const r = (await d.handle("lead-lead-a", "lead_workers", {})) as any;
    expect(r.outcome).toBe("granted");
    // three claude slots, none of them running for this lead: all three are free
    expect(r.result.capacity).toMatchObject({ claude: 3 });
    expect(r.result.occupancy).toMatchObject({ running: 0 });
  });
});

describe("the dispatcher chooses the slot when none is asked (#134)", () => {
  it("takes the first free one, skips a busy one, and names the kind's slots in a refusal", async () => {
    const ask = (over: Record<string, unknown> = {}) => d.handle("superagent", "worker_spawn", { kind: "claude", ...over }) as Promise<any>;
    const first = await ask();
    expect(first.outcome).toBe("granted");
    expect(first.result.name).toBe("w1");
    // w1 runs a worker now, so the next request takes w2 without being told
    const second = await ask();
    expect(second.outcome).toBe("granted");
    expect(second.result.name).toBe("w2");
    // an explicit slot still behaves as before, and the refusal names what the kind has
    const wrong = await ask({ slot: "nope-w9" });
    expect(wrong).toMatchObject({ outcome: "refused", reason: "unknown_slot" });
    expect(String(wrong.message)).toContain("w1");
  });

  it("refuses no_free_slot when every slot of the kind runs a worker", async () => {
    // the fixture allows two concurrent workers of this kind; three slots free them all
    const wide = new Dispatcher({ cfg: parseDispatch(BASE.replace("{ claude = 2 }", "{ claude = 3 }"), { home: HOME }), owner, agentd, book: new WorkerBook(tmp()), approvals, home: HOME });
    for (const slot of ["w1", "w2", "w3"]) expect((await wide.handle("superagent", "worker_spawn", { kind: "claude", slot })) as any).toMatchObject({ outcome: "granted" });
    const all = await wide.handle("superagent", "worker_spawn", { kind: "claude" }) as any;
    expect(all).toMatchObject({ outcome: "refused", reason: "no_free_slot" });
    expect(String(all.message)).toContain("w1, w2, w3");
  });
});

describe("a details file is inlined for a slot on another host (#137)", () => {
  it("replaces the Mac path with the text", async () => {
    const { withLeadDetails } = await import("../src/dispatcher/dispatcher.js");
    const dir = tmp();
    const file = join(dir, "brief.md");
    writeFileSync(file, "# The brief\n\nDo the thing.");
    const out = withLeadDetails(`Fix the flaky test.\n\ndetails: ${file}`, undefined, undefined);
    expect(out).toContain("Do the thing.");
    expect(out).not.toContain("details:");
  });
});

describe("a publish step whose owner_confirms predecessor is done needs no token (#152)", () => {
  const memFor = (name: string) => {
    const mem = join(stateDir, name);
    mkdirSync(join(mem, "tasks"), { recursive: true });
    return mem;
  };
  const dispatcherFor = (mem: string, ownerMessage?: (lead: string, id: string) => string | undefined) => new Dispatcher({ cfg: parseDispatch(`${BASE}\n[lead.lead-a]\nrepos = ["org/repo-a"]\nmemory = "${mem}"\n`, { home: HOME }), owner, agentd, book: new WorkerBook(stateDir), approvals, home: HOME, ...(ownerMessage ? { ownerMessage } : {}) });

  it("starts without a token when the predecessor is done from the owner's own message for the same version", async () => {
    const mem = memFor("mem-lead-a");
    const l = new Ledger(mem, () => new Date("2026-12-12T06:00:00Z"), { scope: "lead:a" });
    l.ownerEvents = () => true;
    l.ownerEventLookup = () => ({ thread: "$t", time: "2026-12-12T06:30:00.000Z", body: "owner: publish t4a-cuda-runtime 0.1.2 (p1.1 OK)" });
    const { plan, steps: first } = l.createPlan({ title: "publish", thread: "$t", steps: [
      { title: "owner agrees", done_when: { type: "owner_confirms" } },
    ] }, "lead:a");
    l.confirmByOwner(first[0].id, "$ev1");
    // the publish step names the confirmed step as its predecessor
    l.addStep(plan.id, { title: "publish t4a", after: [first[0].id], done_when: { type: "package_published", registry: "crates", name: "t4a-cuda-runtime", version: "0.1.2", repo: "tensor4all/t4a-cuda-kernels" } } as any, "lead:a");
    d = dispatcherFor(mem, (_lead, id) => (id === "$ev1" ? "owner: publish t4a-cuda-runtime 0.1.2" : undefined));
    expect(await spawn({ lead: "lead-a", step: "p1.2", repos: ["org/repo-a"] })).toMatchObject({ outcome: "granted" });
  });

  it("still refuses without a predecessor, and when the predecessor names another version", async () => {
    const mem1 = memFor("mem-lead-b");
    const l1 = new Ledger(mem1, () => new Date("2026-12-12T06:00:00Z"), { scope: "lead:a" });
    l1.ownerEvents = () => true;
    l1.ownerEventLookup = () => ({ thread: "$t", time: "2026-12-12T06:30:00.000Z", body: "owner: publish (p1.1 OK)" });
    const p1 = l1.createPlan({ title: "publish", thread: "$t", steps: [
      { title: "owner agrees", done_when: { type: "owner_confirms" } },
    ] }, "lead:a");
    l1.confirmByOwner(p1.steps[0].id, "$ev2");
    l1.addStep(p1.plan.id, { title: "publish t4a", done_when: { type: "package_published", registry: "crates", name: "t4a-cuda-runtime", version: "0.1.2", repo: "tensor4all/t4a-cuda-kernels" } } as any, "lead:a");
    const noPred = dispatcherFor(mem1, (_lead, id) => (id === "$ev2" ? "owner: publish 0.1.2" : undefined));
    expect(await noPred.handle("superagent", "worker_spawn", { kind: "claude", slot: "w1", lead: "lead-a", step: "p1.2", repos: ["org/repo-a"] })).toMatchObject({ outcome: "refused", reason: "publish_needs_owner" });

    // predecessor names 0.1.3, the publish is 0.1.2
    const mem2 = memFor("mem-lead-c");
    const l2 = new Ledger(mem2, () => new Date("2026-12-12T06:00:00Z"), { scope: "lead:a" });
    l2.ownerEvents = () => true;
    l2.ownerEventLookup = () => ({ thread: "$t", time: "2026-12-12T06:30:00.000Z", body: "owner: publish 0.1.3 (p1.1 OK)" });
    const p2 = l2.createPlan({ title: "publish", thread: "$t", steps: [
      { title: "owner agrees", done_when: { type: "owner_confirms" } },
    ] }, "lead:a");
    l2.confirmByOwner(p2.steps[0].id, "$ev3");
    l2.addStep(p2.plan.id, { title: "publish", after: [p2.steps[0].id], done_when: { type: "package_published", registry: "crates", name: "t4a-cuda-runtime", version: "0.1.2", repo: "tensor4all/t4a-cuda-kernels" } } as any, "lead:a");
    const wrong = dispatcherFor(mem2, (_lead, id) => (id === "$ev3" ? "owner: publish 0.1.3" : undefined));
    expect(await wrong.handle("superagent", "worker_spawn", { kind: "claude", slot: "w1", lead: "lead-a", step: "p1.2", repos: ["org/repo-a"] })).toMatchObject({ outcome: "refused", reason: "publish_needs_owner" });
  });
});

describe("one open PR per issue (#165)", () => {
  it("refuses a worker for an issue whose PR is already open, naming the PR; a reason in the brief passes", async () => {
    const mem = join(stateDir, "mem-lead-a");
    mkdirSync(join(mem, "tasks"), { recursive: true });
    const l = new Ledger(mem, () => new Date("2026-12-15T09:00:00Z"), { scope: "lead:a" });
    // three issues, each with its own open PR (the ledger refuses two steps on one issue)
    l.createPlan({ title: "work", steps: [5, 6, 7].map((i) => ({ title: `fix issue ${i}`, kind: "issue", handle: { repo: "org/repo-a", issue: i }, done_when: { type: "issue_closed", repo: "org/repo-a", issue: i } })) }, "lead:a");
    const gh = { listOpen: async () => ({ prs: [
      { number: 3132, title: "fix: zero-dim validation", closes: ["org/repo-a#5"] },
      { number: 3201, title: "fix: the second one", closes: ["org/repo-a#6"] },
      { number: 3301, title: "fix: the third one", closes: ["org/repo-a#7"] },
    ] }) };
    const d2 = new Dispatcher({ cfg: parseDispatch(`${BASE}\n[lead.lead-a]\nrepos = ["org/repo-a"]\nmemory = "${mem}"\n`, { home: HOME }), owner, agentd, book: new WorkerBook(stateDir), approvals, home: HOME, gh });
    const no = await d2.handle("superagent", "worker_spawn", { kind: "claude", slot: "w1", lead: "lead-a", step: "p1.1", repos: ["org/repo-a"], brief: "implement the fix" });
    expect(no).toMatchObject({ outcome: "refused", reason: "open_pr_exists" });
    expect((no as any).message).toContain("#3132");
    expect((no as any).message).toContain("fix: zero-dim validation");
    // #168: the brief the lane actually writes counts as the reason when it names the open PR, says no new PR, or has a
    // reason:/why: line — a lead's request has no reason field of its own.
    const ok = await d2.handle("superagent", "worker_spawn", { kind: "claude", slot: "w2", lead: "lead-a", step: "p1.2", repos: ["org/repo-a"], brief: "continue on the existing PR #3201 branch — do NOT open a new PR" });
    expect(ok).toMatchObject({ outcome: "granted" });
    const ok2 = await d2.handle("superagent", "worker_spawn", { kind: "claude", slot: "w3", lead: "lead-a", step: "p1.3", repos: ["org/repo-a"], brief: "reason: finish the remaining commits on the same branch; no new PR" });
    expect(ok2).toMatchObject({ outcome: "granted" });
  });
});


describe("a step's own open PR and a branch the brief names (#222)", () => {
  const setup = (memName: string, step: any, gh: any, runner?: any) => {
    const mem = join(stateDir, memName);
    mkdirSync(join(mem, "tasks"), { recursive: true });
    const l = new Ledger(mem, () => new Date("2026-12-22T03:00:00Z"), { scope: "lead:a" });
    l.createPlan({ title: "work", steps: [step] }, "lead:a");
    return new Dispatcher({ cfg: parseDispatch(`${BASE}\n[lead.lead-a]\nrepos = ["org/repo-a"]\nroom = "!w:x"\nuser = "@lead-a:x"\nmemory = "${mem}"\n`, { home: HOME }), owner, agentd, book: new WorkerBook(stateDir), approvals, home: HOME, gh, ...(runner ? { runner } : {}) });
  };

  it("refuses a new worker for a step whose PR handle is open, naming the PR and its branch; a brief that continues it passes", async () => {
    const gh = {
      listOpen: async () => ({ prs: [] }),
      pr: async (_r: string, n: number) => (n === 680 ? { number: 680, title: "Align hosted CUDA lock", state: "open", headSha: "4a7f26250000", headRef: "fix/pinned-lock", closes: [] } : undefined),
    };
    const d3 = setup("mem-lead-222a", { title: "fix the lock", kind: "issue", handle: { repo: "org/repo-a", issue: 8, pr: 680 }, done_when: { type: "issue_closed", repo: "org/repo-a", issue: 8 } }, gh);
    const no = await d3.handle("superagent", "worker_spawn", { kind: "claude", slot: "w1", lead: "lead-a", step: "p1.1", repos: ["org/repo-a"], brief: "implement the fix" });
    expect(no).toMatchObject({ outcome: "refused", reason: "open_pr_exists" });
    expect((no as any).message).toMatch(/already has an open PR #680/);
    expect((no as any).message).toContain("fix/pinned-lock");
    const ok = await d3.handle("superagent", "worker_spawn", { kind: "claude", slot: "w2", lead: "lead-a", step: "p1.1", repos: ["org/repo-a"], brief: "push to the branch of #680; no new PR" });
    expect(ok).toMatchObject({ outcome: "granted" });
  });

  it("tells the worker which PR it continues in its job brief, and reads an open PR by the branch the brief names", async () => {
    owner.token = "syt_slot";
    const opened: string[] = [];
    const runner = { homeserverUrl: "http://hs.test", superagent: "@superagent:x", wake: { max: 5, windowSeconds: 600 }, openJob: async (_room: string, body: string, _m: string[]) => { opened.push(body); return "$root"; }, noteInThread: async () => {} };
    const gh = { listOpen: async () => ({ prs: [{ number: 690, title: "Use the pinned lock", headRef: "fix/cpufreq", headSha: "adab4e000000", closes: [] }] }) };
    const d4 = setup("mem-lead-222b", { title: "fix the lock", kind: "issue", handle: { repo: "org/repo-a", issue: 10 }, done_when: { type: "issue_closed", repo: "org/repo-a", issue: 10 } }, gh, runner);
    const ok = await d4.handle("superagent", "worker_spawn", { kind: "claude", slot: "w1", lead: "lead-a", step: "p1.1", repos: ["org/repo-a"], brief: "continue branch fix/cpufreq; no new PR" });
    expect(ok).toMatchObject({ outcome: "granted" });
    expect(opened.length).toBe(1);
    expect(opened[0]).toMatch(/Step p1\.1 already has PR #690 open on branch fix\/cpufreq/);
    expect(opened[0]).toMatch(/push to that branch and do not open a second PR/);
  });
});


describe("an owner hold on an issue refuses a spawn for any of its steps (#235)", () => {
  it("a waiting step until a future time covers the issue, not one step", async () => {
    const mem = join(stateDir, "mem-lead-hold");
    mkdirSync(join(mem, "tasks"), { recursive: true });
    const l = new Ledger(mem, () => new Date("2026-12-22T06:58:00Z"), { scope: "lead:a" });
    const { steps } = l.createPlan({ title: "triage #249", steps: [{ title: "owner decides", kind: "decision", handle: { repo: "org/repo-a", issue: 249 }, done_when: { type: "owner_confirms" } }] }, "lead:a");
    l.setState(steps[0].id, "waiting", { actor: "lead:a", waiting_on: "owner: do not dispatch before 2026-12-23 15:00 JST", until: "2026-12-23T06:00:00Z" });
    // a ledger that already holds such a pair (written before this fix): append the step directly, past the duplicate check
    (l as any).emit({ type: "step_added", actor: "lead:a", step: { id: "p1.2", plan: "p1", title: "repo-a #249: implement it", notes: "", owner: "lead:a", after: [], artifacts: [], done_when: { type: "pr_merged", repo: "org/repo-a" }, state: "todo", created: "2026-12-22T08:42:00.000Z", updated: "2026-12-22T08:42:00.000Z", kind: "pr", handle: { repo: "org/repo-a" } } });
    const d2 = new Dispatcher({ cfg: parseDispatch(`${BASE}\n[lead.lead-a]\nrepos = ["org/repo-a"]\nmemory = "${mem}"\n`, { home: HOME }), owner, agentd, book: new WorkerBook(stateDir), approvals, home: HOME, clock: () => new Date("2026-12-22T08:43:00Z") });
    const no = await d2.handle("superagent", "worker_spawn", { kind: "claude", slot: "w1", lead: "lead-a", step: "p1.2", repos: ["org/repo-a"], brief: "implement #249" });
    expect(no).toMatchObject({ outcome: "refused", reason: "issue_held" });
    expect((no as any).message).toMatch(/holds until 2026-12-23T06:00:00Z/);
    // after the hold the same spawn is granted
    const d3 = new Dispatcher({ cfg: parseDispatch(`${BASE}\n[lead.lead-a]\nrepos = ["org/repo-a"]\nmemory = "${mem}"\n`, { home: HOME }), owner, agentd, book: new WorkerBook(stateDir), approvals, home: HOME, clock: () => new Date("2026-12-23T07:00:00Z") });
    expect(await d3.handle("superagent", "worker_spawn", { kind: "claude", slot: "w1", lead: "lead-a", step: "p1.2", repos: ["org/repo-a"], brief: "implement #249" })).toMatchObject({ outcome: "granted" });
  });
});
