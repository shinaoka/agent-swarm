import { describe, expect, it } from "vitest";
import { parseDispatch } from "../src/dispatcher/config.js";
import { Dispatcher } from "../src/dispatcher/dispatcher.js";
import { Approvals, WorkerBook } from "../src/dispatcher/state.js";
import { FakeAgentd, FakeOwner } from "./dispatcher-fakes.js";
import { tmp } from "./helpers.js";

const TOML = `[matrix]
homeserver_url = "http://127.0.0.1:6167/"
user_id = "@superagent:x"
as_token_env = "SA_AS"
[machine.here]
local = true
[kind.claude]
machine = "here"
template = "worker"
slots = ["@here-w1:x", "@here-w2:x"]
senders = ["@superagent:x"]
[kind.slow]
machine = "here"
template = "worker"
slots = ["@here-w3:x", "@here-w4:x"]
senders = ["@superagent:x"]
[caller.superagent]
may_start = ["claude", "slow"]
max_concurrent = { claude = 1, slow = 1 }
[lead.a]
repos = ["org/repo"]
`;

function setup(tail: string) {
  const cfg = parseDispatch(TOML);
  const agentd = new FakeAgentd();
  agentd.tail = async () => tail;
  const book = new WorkerBook(tmp());
  const d = new Dispatcher({ cfg, owner: new FakeOwner(), agentd, book, approvals: new Approvals(tmp()), home: tmp() });
  return { d, agentd, book };
}

const spawn = (d: Dispatcher, kind: string, slot: string, step: string, brief = "b") => d.handle("superagent", "worker_spawn", { kind, slot, lead: "a", repos: [] , step, brief });

describe("the dispatcher reaps a finished turn before refusing for capacity", () => {
  it("frees a worker whose log ends at turn end, then grants the spawn", async () => {
    const { d, agentd } = setup("turn start (1 message)\nturn end\n");
    expect((await spawn(d, "claude", "here-w1", "p1.1")).outcome).toBe("granted");
    const second: any = await spawn(d, "claude", "here-w2", "p2.1");
    expect(second.outcome).toBe("granted"); // here-w1 was reaped, so the limit of 1 is free
    expect(agentd.killed).toEqual(["here-w1"]);
  });

  it("does not reap a worker whose turn is still running", async () => {
    const { d, agentd } = setup("turn start (1 message)\nstill working\n");
    expect((await spawn(d, "claude", "here-w1", "p1.1")).outcome).toBe("granted");
    const second: any = await spawn(d, "claude", "here-w2", "p2.1");
    expect([second.outcome, second.reason]).toEqual(["refused", "concurrency_limit"]);
    expect(agentd.killed).toEqual([]);
  });
});

describe("a worker whose session vanished", () => {
  it("is started again in its slot, and given up on after two losses", async () => {
    const cfg = parseDispatch(TOML.replace('max_concurrent = { claude = 1, slow = 1 }', 'max_concurrent = { claude = 1 }'));
    const agentd = new FakeAgentd();
    const book = new WorkerBook(tmp());
    const d = new Dispatcher({ cfg, owner: new FakeOwner(), agentd, book, approvals: new Approvals(tmp()), home: tmp() });
    await d.handle("superagent", "worker_spawn", { kind: "claude", slot: "here-w1", lead: "a", repos: [], step: "p1.1", brief: "b" });
    expect(agentd.starts).toHaveLength(1);
    // the tmux server died: the session is gone, the worker had not ended
    agentd.running.delete("here-w1");
    await d.reconcile();
    expect(agentd.starts.map((s: any) => s.name)).toEqual(["here-w1", "here-w1"]); // started again
    // it dies again, and again: after two respawns the record ends instead of looping
    for (let i = 0; i < 3; i++) { agentd.running.delete("here-w1"); await d.reconcile(); }
    expect(agentd.starts.length).toBe(3); // the spawn + two respawns, then it stays ended
    expect(book.list().find((w) => w.name === "here-w1")?.endedAt).toBeTruthy();
  });
});

describe("a machine that cannot be asked", () => {
  it("is treated as a possible dead server: the worker is started again", async () => {
    const cfg = parseDispatch(TOML.replace('max_concurrent = { claude = 1, slow = 1 }', 'max_concurrent = { claude = 1 }'));
    const agentd = new FakeAgentd();
    const book = new WorkerBook(tmp());
    const d = new Dispatcher({ cfg, owner: new FakeOwner(), agentd, book, approvals: new Approvals(tmp()), home: tmp() });
    await d.handle("superagent", "worker_spawn", { kind: "claude", slot: "here-w1", lead: "a", repos: [], step: "p1.1", brief: "b" });
    expect(agentd.starts).toHaveLength(1);
    agentd.listFails = true;      // the tmux server died: agentd list cannot answer
    agentd.running.clear();
    await d.reconcile();
    expect(agentd.starts.map((s: any) => s.name)).toEqual(["here-w1", "here-w1"]);
    expect(book.list().find((w) => w.name === "here-w1")?.respawns).toBe(1);
  });
});
