import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Daemon } from "../src/daemon.js";
import { LeadDaemon } from "../src/lead.js";
import { leadBudget, parseProject } from "../src/config.js";
import { Spend } from "../src/spend.js";
import { spendState } from "../src/state.js";
import { FakeGh, FakeMatrix, faux, makeConfigDir, router, tmp } from "./helpers.js";

const BASE = `name = "demo"
repositories = ["org/repo"]
[models]
superagent = "faux/m"
[matrix]
account_id = "ACC"
owner = "@owner:x"
owner_room = "!owner:x"
`;

/** A configuration directory with two leads (`demo`, `other`) and the given `[budget]` text. */
function config(budget: string): string {
  const dir = makeConfigDir();
  writeFileSync(join(dir, "project.toml"), `${BASE}${budget}`);
  mkdirSync(join(dir, "leads"));
  for (const id of ["demo", "other"]) writeFileSync(join(dir, "leads", `${id}.toml`), `name = "lead-${id}"\nrepos = ["org/repo"]\nmodel = "faux/m"\n`);
  return dir;
}

function agents(f: ReturnType<typeof faux>, budget: string, clock?: () => Date) {
  const configDir = config(budget);
  const projectStateDir = tmp();
  const sa = new FakeMatrix();
  const superagent = new Daemon({
    configDir, memoryDir: tmp(), stateDir: tmp(), projectStateDir, matrix: sa, gh: new FakeGh(), gateRunner: async () => ({ code: 0, out: "" }),
    packages: { published: async () => false }, resolveModel: () => f.reg.getModel(), log: () => {}, clock,
  });
  const lead = (id: string) => {
    const matrix = new FakeMatrix();
    const d = new LeadDaemon({ configDir, lead: id, memoryDir: tmp(), stateDir: tmp(), projectStateDir, matrix, gh: new FakeGh(), resolveModel: () => f.reg.getModel(), log: () => {}, clock });
    return { d, matrix };
  };
  return { superagent, sa, lead, projectStateDir };
}

const ask = (m: FakeMatrix, id: string) => m.incoming(id, "hello", { sender: "@owner:x", room: "!owner:x" });

describe("budgets are per agent", () => {
  it("one agent reaching its own daily_cost is refused while the other still runs, and the refusal names the budget", async () => {
    const f = faux();
    const { superagent, sa, lead } = agents(f, "[budget]\ndaily_cost = 5\n");
    const l = lead("demo");
    router(f, { parent: [f.call("matrix_send", { room: "owner", body: "Hi from the superagent.", mentions: [] }), f.say("done")] });
    l.d.spend.add(5); // the lead's day is spent
    await l.d.handleMention(ask(l.matrix, "$l1"));
    await l.d.lanes.idle();
    expect(l.matrix.sent).toHaveLength(1);
    expect(l.matrix.sent[0].body).toBe("I cannot answer today: this agent's daily cost ceiling (5) is reached.");
    // The superagent's own count is untouched and it still runs.
    expect(superagent.spend.cost).toBe(0);
    await superagent.handleMention(sa.incoming("$s1", "hello"));
    await superagent.lanes.idle();
    expect(sa.sent.map((s) => s.body)).toEqual(["Hi from the superagent."]);
    // and the reverse: the superagent spending its day does not stop a lead
    const other = lead("other");
    superagent.spend.add(5);
    expect(other.d.spend.refusal(5)).toBeUndefined();
    f.reg.unregister();
  });

  it("[budget.lead.<name>] beats the global value for that lead only, and absent fields fall back", () => {
    const p = parseProject(`${BASE}[budget]
daily_cost = 20
subagents_per_thread_per_day = 5
tool_calls_per_message = 20
[budget.lead.demo]
daily_cost = 3
subagents_per_thread_per_day = 1
tool_calls_per_message = 7
`);
    expect(leadBudget(p, "demo")).toMatchObject({ dailyCost: 3, subagentsPerThreadPerDay: 1, toolCallsPerMessage: 7, toolSecondsPerMessage: 120, turnsPerRun: 40 });
    expect(leadBudget(p, "other")).toMatchObject({ dailyCost: 20, subagentsPerThreadPerDay: 5, toolCallsPerMessage: 20 });
    expect(p.budget.dailyCost).toBe(20);
    const partial = parseProject(`${BASE}[budget]\ndaily_cost = 20\n[budget.lead.demo]\ntool_calls_per_message = 2\n`);
    expect(leadBudget(partial, "demo")).toMatchObject({ dailyCost: 20, toolCallsPerMessage: 2 });
    expect(() => parseProject(`${BASE}[budget.lead.demo]\nturns_per_run = 3\n`)).toThrow(/not a per-lead budget/);
    expect(() => parseProject(`${BASE}[budget.lead.demo]\ndaily_cost = -1\n`)).toThrow(/non-negative/);
  });

  it("an override is what the running lead enforces", async () => {
    const f = faux();
    const { superagent, lead } = agents(f, "[budget]\ndaily_cost = 20\n[budget.lead.demo]\ndaily_cost = 2\n");
    const demo = lead("demo");
    const other = lead("other");
    expect(demo.d.cfg.project.budget.dailyCost).toBe(2);
    expect(other.d.cfg.project.budget.dailyCost).toBe(20);
    expect(superagent.cfg.project.budget.dailyCost).toBe(20);
    demo.d.spend.add(2);
    other.d.spend.add(2);
    expect(demo.d.spend.refusal(demo.d.cfg.project.budget.dailyCost)).toMatchObject({ scope: "agent" });
    expect(other.d.spend.refusal(other.d.cfg.project.budget.dailyCost)).toBeUndefined();
    f.reg.unregister();
  });
});

describe("project_daily_cost", () => {
  it("stops every agent, tells the owner once, and the next UTC day starts fresh", async () => {
    const f = faux();
    let now = new Date("2026-05-01T22:00:00Z");
    const { superagent, sa, lead } = agents(f, "[budget]\ndaily_cost = 100\nproject_daily_cost = 10\n", () => now);
    const a = lead("demo");
    const b = lead("other");
    router(f, { parent: [] }); // no model call may happen
    superagent.spend.add(6);
    a.d.spend.add(4); // the sum is 10: no agent has reached its own 100
    await a.d.handleMention(ask(a.matrix, "$a1"));
    await b.d.handleMention(ask(b.matrix, "$b1"));
    await superagent.handleMention(sa.incoming("$s1", "hello"));
    await superagent.handleMention(sa.incoming("$s2", "again"));
    for (const x of [a.d, b.d, superagent]) await x.lanes.idle();
    // Refused with the project's budget named, in the words of each agent.
    expect(a.matrix.sent[0].body).toBe("I cannot answer today: the project's daily cost ceiling (10) is reached.");
    expect(b.matrix.sent[0].body).toBe("I cannot answer today: the project's daily cost ceiling (10) is reached.");
    // The owner is told once over the whole project (one agent sent the notice; no second).
    const notices = [...a.matrix.sent, ...b.matrix.sent, ...sa.sent].filter((s) => s.body.includes("No agent starts more model runs today"));
    expect(notices).toHaveLength(1);
    expect(notices[0].roomId).toBe("!owner:x");
    expect(notices[0].body).toContain("The project's daily cost ceiling (10) is reached (spent 10.00)");
    expect(superagent.memory.instructions().map((i) => i.status)).toEqual(["failed", "failed"]);
    // Next UTC day: nobody is refused.
    now = new Date("2026-05-02T00:00:01Z");
    expect(superagent.spend.refusal(100, 10)).toBeUndefined();
    expect(a.d.spend.refusal(100, 10)).toBeUndefined();
    expect(b.d.spend.projectCost).toBe(0);
    f.reg.unregister();
  });

  it("a running agent stops after its turn when another agent brings the project to the ceiling", () => {
    const dir = tmp();
    const clock = () => new Date("2026-05-01T10:00:00Z");
    const mk = (agent: string) => new Spend(spendState(tmp()), clock, { dir, agent });
    const a = mk("superagent");
    const b = mk("lead-x");
    a.add(3);
    expect(a.refusal(100, 5)).toBeUndefined();
    b.add(2);
    expect(a.refusal(100, 5)).toEqual({ scope: "project", message: "the project's daily cost ceiling (5) is reached" });
    // the agent's own budget is named first when both are reached
    expect(a.refusal(3, 5)).toMatchObject({ scope: "agent", message: "this agent's daily cost ceiling (3) is reached" });
    expect(JSON.parse(readFileSync(join(dir, "spend", "lead-x.json"), "utf8"))).toEqual({ day: "2026-05-01", cost: 2 });
  });

  it("a missing project_daily_cost means no project ceiling, not zero", async () => {
    expect(parseProject(`${BASE}[budget]\ndaily_cost = 20\n`).budget.projectDailyCost).toBeUndefined();
    expect(parseProject(`${BASE}[budget]\nproject_daily_cost = 50\n`).budget.projectDailyCost).toBe(50);
    expect(() => parseProject(`${BASE}[budget]\nproject_daily_cost = -1\n`)).toThrow(/non-negative/);
    const f = faux();
    const { superagent, sa, lead } = agents(f, "[budget]\ndaily_cost = 1000\n");
    const l = lead("demo");
    l.d.spend.add(500);
    superagent.spend.add(400);
    expect(superagent.spend.refusal(1000, undefined)).toBeUndefined();
    router(f, { parent: [f.call("matrix_send", { room: "owner", body: "Still here.", mentions: [] }), f.say("done")] });
    await superagent.handleMention(sa.incoming("$s1", "hello"));
    await superagent.lanes.idle();
    expect(sa.sent.map((s) => s.body)).toEqual(["Still here."]);
    f.reg.unregister();
  });

  it("a subagent start is refused with the budget it hit", async () => {
    const f = faux();
    const { superagent, lead } = agents(f, "[budget]\ndaily_cost = 100\nproject_daily_cost = 10\n[budget.lead.demo]\ndaily_cost = 3\n");
    const l = lead("demo");
    const start = (d: { subagents: { start(a: any): Promise<string> } }) => d.subagents.start({ role: "reviewer", task: "t", repo: "org/repo", pr: 1, parentRun: "r" });
    l.d.spend.add(3);
    await expect(start(l.d)).rejects.toThrow("refused: this agent's daily cost ceiling (3) is reached; no model runs until tomorrow");
    superagent.spend.add(7);
    const other = lead("other");
    await expect(start(other.d)).rejects.toThrow("refused: the project's daily cost ceiling (10) is reached; no model runs until tomorrow");
    f.reg.unregister();
  });
});
