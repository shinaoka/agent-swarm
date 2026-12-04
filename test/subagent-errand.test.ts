import { describe, expect, it } from "vitest";
import { dirname, join } from "node:path";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { loadConfig } from "../src/config.js";
import { Ledger } from "../src/ledger/ledger.js";
import { Memory } from "../src/memory.js";
import { SubagentRunner } from "../src/subagents.js";
import { faux, makeConfigDir, router, tmp } from "./helpers.js";

describe("an errand subagent", () => {
  it("asks a lead, reads the answer and reports one summary", async () => {
    const dir = makeConfigDir({ "subagents/liaison.toml": `role = "Ask a lead and report its answer."
model = "faux/m"
tools = ["matrix_send", "matrix_read"]
result = "text"
[budget]
tool_calls = 10
`, "leads/a.toml": `name = "lead-a"
repos = ["org/repo"]
model = "faux/m"
user_id = "@lead-a:x"
work_room = "!work-a:x"
` });
    const cfg = loadConfig(dir);
    const root = tmp();
    const sent: any[] = [];
    const f = faux();
    router(f, { parent: [f.say("done")], sub: [
      f.call("matrix_send", { lead: "a", body: "lead-a: what is the state of p35.1?" }),
      f.call("matrix_read", { lead: "a", limit: 5 }),
      f.call("submit_result", { text: "p35.1 merged; #2270 open" }),
    ] });
    const logs: string[] = [];
    const runner = new SubagentRunner({
      cfg, memory: new Memory(join(root, "mem")), ledger: new Ledger(join(root, "ledger")), gh: {} as any, reader: {} as any,
      clock: () => new Date("2026-03-01T00:00:00Z"), spend: { add() {}, refusal() { return undefined; }, takeSubagent() { return true; } } as any,
      resolveModel: () => f.reg.getModel(),
      deliver: () => {}, log: (m: string) => logs.push(m),
      matrix: { send: async (m) => { sent.push(m); return { eventId: "$s1" }; }, getMessage: async () => ({ body: null }) },
      roomLog: () => [{ eventId: "$a1", senderId: "@lead-a:x", timestampMs: Date.now(), body: "p35.1 is merged; #2270 is open" }],
    });
    const id = await runner.start({ role: "liaison", task: "ask lead-a about p35.1", parentRun: "run-1" });
    for (const p of [...runner.pending]) await p;
    expect(id).toMatch(/^sub-/);
    expect(sent.map((m) => m.roomId), logs.join(" | ")).toEqual(["!work-a:x"]);
    expect(sent[0].mentions).toEqual(["@lead-a:swarm.shinaoka"]);
    f.reg.unregister();
  });
});
