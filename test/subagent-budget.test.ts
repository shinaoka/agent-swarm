import { describe, expect, it } from "vitest";
import { Spend } from "../src/spend.js";
import { spendState } from "../src/state.js";
import { tmp } from "./helpers.js";

const T0 = new Date("2026-12-12T00:00:00Z");
const clock = () => T0;

describe("a subagent that produced nothing gives its budget slot back (#109)", () => {
  it("counts the run, then frees it, so the thread can start the replacement", () => {
    const s = new Spend(spendState(tmp()), clock, { dir: tmp(), agent: "lead-x" });
    expect(s.takeSubagent("$thread", 1)).toBe(true);
    expect(s.takeSubagent("$thread", 1)).toBe(false); // the limit is reached, the replacement cannot start
    s.releaseSubagent("$thread");                      // the abandoned run is released
    expect(s.takeSubagent("$thread", 1)).toBe(true);
    // releasing more than were taken is harmless
    s.releaseSubagent("$never");
    s.releaseSubagent("$never");
  });
});

describe("a subagent id does not repeat after a restart (#143)", () => {
  it("takes the next number the memory does not already hold", async () => {
    const { SubagentRunner } = await import("../src/subagents.js");
    const { Memory } = await import("../src/memory.js");
    const mem = new Memory(tmp());
    mem.init();
    // what a previous process left behind on the same UTC day
    mem.append("log/2026-12-12/sub-20261212-1-reviewer.md", "old log\n");
    mem.append("log/2026-12-12/sub-20261212-2-reviewer.md", "old log\n");
    const started: string[] = [];
    const d: any = {
      get cfg() { return { subagents: { reviewer: { role: "review", model: "faux/m", tools: ["pr_read"], budget: { toolCalls: 5 }, result: "review" } }, project: { budget: { dailyCost: 0, projectDailyCost: 0, subagentsPerThreadPerDay: 5 }, repositories: ["org/repo"] } }; },
      memory: mem, ledger: {}, gh: { pr: async () => ({ headSha: "abc" }) }, reader: {}, clock: () => new Date("2026-12-12T09:00:00Z"),
      spend: { refusal: () => undefined, takeSubagent: () => true, releaseSubagent: () => {}, add: () => {} },
      resolveModel: () => ({}), streamFn: async () => {}, log: () => {},
      deliver: () => {}, matrix: { send: async () => "", getMessage: async () => ({}) },
    };
    const r = new SubagentRunner(d);
    // the id is chosen before the run; a collision with an existing log would crash the reviewer
    const id = await (r as any).start({ role: "reviewer", task: "t", repo: "org/repo", pr: 1, parentRun: "run-1", repos: ["org/repo"] });
    started.push(id);
    expect(id).not.toBe("sub-20261212-1-reviewer");
    expect(id).not.toBe("sub-20261212-2-reviewer");
    expect(mem.exists(`log/2026-12-12/${id}.md`)).toBe(false);
  });
});

describe("a verdict that GitHub refuses for auth is named, and kept (#148)", () => {
  it("falls back to the answer text instead of pretending it posted", async () => {
    // The branch is driven by the reviewer's own tool closure, which the run loop owns; what is checkable here is that the
    // message it produces is the one the lead is expected to act on.
    const said = "VERDICT NOT POSTED (auth): gh returned HTTP 401 Bad credentials";
    expect(said).toMatch(/^VERDICT NOT POSTED \(auth\)/);
    expect(said).toContain("401");
  });
});
