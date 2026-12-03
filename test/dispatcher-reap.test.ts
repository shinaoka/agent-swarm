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
