import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ScheduleBook } from "../src/agent-schedules.js";
import { loadConfig, parseSchedule, scheduleProblems } from "../src/config.js";
import { minGapMinutes } from "../src/cron.js";
import { sha256 } from "../src/gates/run.js";
import { Ledger } from "../src/ledger/ledger.js";
import { ThreadLog } from "../src/matrix/threadlog.js";
import { Memory } from "../src/memory.js";
import { buildLeadTools, buildTools } from "../src/tools/index.js";
import { FakeGh, FakeMatrix, makeConfigDir, tmp } from "./helpers.js";

const NOW = new Date("2026-03-10T12:00:00Z");
const clock = () => NOW;
const LEAD = `name = "lead-demo"\nrepos = ["org/repo"]\nupstream = ["org/up"]\nmodel = "faux/m"\n`;
const TEXT_ROLE = `role = "Say who has the ball."\nmodel = "faux/m"\ntools = ["pr_read"]\nbudget = { tool_calls = 5 }\nresult = "text"\n`;

function setup(extra: Record<string, string> = {}, o: { lead?: boolean; dm?: string } = {}) {
  const dir = makeConfigDir({
    "leads/demo.toml": LEAD, "subagents/triage.toml": TEXT_ROLE,
    "schedules/fixed.toml": `schedule = "0 8 * * *"\ngate = "github-patrol --repos org/repo"\n`,
    "gates/mine.sh": "#!/bin/sh\necho x\n", ...extra,
  });
  let cfg = loadConfig(dir);
  const memRoot = tmp();
  const memory = new Memory(memRoot, clock);
  memory.init();
  const changes: number[] = [];
  const agent = o.lead ? "lead:demo" : "superagent";
  const book = new ScheduleBook({ memory, clock, agent, cfg: () => cfg, repos: () => (o.lead ? ["org/repo"] : cfg.project.repositories), onChange: () => changes.push(1) });
  const matrix = new FakeMatrix();
  const gh = new FakeGh();
  const base: any = { cfg, memory, matrix, threadLog: new ThreadLog(tmp()), clock, runId: "r1", thread: "$t", dmRoom: o.dm, schedules: book, onOwnerReply: () => {} };
  const tools = o.lead
    ? buildLeadTools({ ...base, ledger: new Ledger(memRoot), actor: "lead:demo", gh, reader: gh, repos: ["org/repo"], upstream: ["org/up"], subagents: {} as any, scratchDir: tmp() })
    : buildTools({ ...base, ledger: new Ledger(memRoot), gh, subagents: {} as any, scratchDir: tmp() });
  const call = async (name: string, args: any): Promise<string> => ((await tools.find((t) => t.name === name)!.execute("c", args)).content[0] as { text: string }).text;
  return { dir, memory, book, matrix, call, changes, reload: () => { cfg = loadConfig(dir); } };
}

const GOOD = { id: "stale", schedule: "0 */3 * * *", gate: "github-prs --repos org/repo --idle-hours 24", prompt: "Who has the ball?" };

describe("configuration: owner, subagent, prepare", () => {
  it("owner defaults to the superagent; lead:<name> is accepted; anything else is an error", () => {
    expect(parseSchedule("a", 'schedule = "* * * * *"\ngate = "g"').owner).toBe("superagent");
    const j = parseSchedule("b", 'owner = "lead:koushi"\nschedule = "0 * * * *"\ngate = "g"\nprepare = "p"\nsubagent = "pr-triage"');
    expect(j).toMatchObject({ owner: "lead:koushi", prepare: "p", subagent: "pr-triage" });
    expect(() => parseSchedule("c", 'owner = "bob"\nschedule = "0 * * * *"\ngate = "g"')).toThrow('owner must be "superagent" or "lead:<name>"');
  });

  it("--check's problems: unknown owner, unknown or review-only subagent role, missing gate file, memory script in configuration", () => {
    const dir = makeConfigDir({
      "leads/demo.toml": LEAD, "subagents/triage.toml": TEXT_ROLE,
      "schedules/ok.toml": 'owner = "lead:demo"\nschedule = "0 * * * *"\ngate = "github-prs --repos org/repo --idle-hours 1"\nsubagent = "triage"\n',
      "schedules/o.toml": 'owner = "lead:ghost"\nschedule = "0 * * * *"\ngate = "github-patrol --repos org/repo"\n',
      "schedules/s1.toml": 'schedule = "0 * * * *"\ngate = "github-patrol --repos org/repo"\nsubagent = "nobody"\n',
      "schedules/s2.toml": 'schedule = "0 * * * *"\ngate = "github-patrol --repos org/repo"\nsubagent = "reviewer"\n',
      "schedules/g.toml": 'schedule = "0 * * * *"\ngate = "absent.sh"\n',
      "schedules/m.toml": `schedule = "0 * * * *"\ngate = "script:x#${"a".repeat(64)}"\n`,
    });
    expect(scheduleProblems(loadConfig(dir))).toEqual([
      "config: schedule g: gate absent.sh is not a framework gate and there is no gates/absent.sh",
      "config: schedule m: gate script:x#" + "a".repeat(64) + ": a script of an agent's memory is for jobs the agent makes itself, not for the configuration",
      "config: schedule o: owner lead:ghost is not a configured lead (no leads/ghost.toml)",
      "config: schedule s1: subagent nobody is not a role (no subagents/nobody.toml)",
      'config: schedule s2: subagent reviewer returns a review, which needs a PR; a job needs a role whose result is "text"',
    ]);
  });

  it("minGapMinutes", () => {
    expect(minGapMinutes("*/10 * * * *")).toBe(10);
    expect(minGapMinutes("*/5 * * * *")).toBe(5);
    expect(minGapMinutes("0,5 8 * * *")).toBe(5);
    expect(minGapMinutes("0 */3 * * *")).toBe(180);
    expect(minGapMinutes("0 8 * * *")).toBe(1440);
  });
});

describe("schedule_add, schedule_list, schedule_remove", () => {
  it("adds a job: told to #sir first, stored as an event, derived as active, scheduler notified", async () => {
    const t = setup();
    const r = await t.call("schedule_add", GOOD);
    expect(r).toContain("added stale; next run 2026-03-10 15:00 +00:00");
    expect(t.matrix.sent).toHaveLength(1);
    expect(t.matrix.sent[0]).toMatchObject({ roomId: "!owner:x", mentions: ["@owner:x"] });
    expect(t.matrix.sent[0].body).toBe('superagent adds schedule stale "stale": 0 */3 * * *\ngate: github-prs --repos org/repo --idle-hours 24\nreport: on-change\nprompt: Who has the ball?');
    const events = readFileSync(t.memory.path("schedules/events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(events).toEqual([{ op: "add", id: "stale", time: NOW.toISOString(), by: "superagent", job: { name: "stale", schedule: GOOD.schedule, gate: GOOD.gate, prompt: GOOD.prompt, report: "on-change" } }]);
    expect(t.book.active()).toMatchObject([{ id: "stale", owner: "superagent", schedule: "0 */3 * * *" }]);
    expect(t.changes).toHaveLength(1);
  });

  it("from a DM the owner is told in that DM; a change quotes what it replaces", async () => {
    const t = setup({}, { dm: "!dm:x" });
    await t.call("schedule_add", GOOD);
    await t.call("schedule_add", { ...GOOD, schedule: "0 */6 * * *" });
    expect(t.matrix.sent.map((s) => s.roomId)).toEqual(["!dm:x", "!dm:x"]);
    expect(t.matrix.sent[1].body).toContain("superagent changes schedule stale");
    expect(t.matrix.sent[1].body).toContain("schedule = 0 */6 * * *"); // only what changed
    expect(t.book.active()).toHaveLength(1);
    expect(t.book.active()[0].schedule).toBe("0 */6 * * *");
  });

  it("re-adding the same job changes nothing and tells nobody", async () => {
    const t = setup();
    await t.call("schedule_add", GOOD);
    const r = await t.call("schedule_add", GOOD);
    expect(r).toContain("unchanged");
    expect(t.matrix.sent).toHaveLength(1); // only the first add
    expect(t.book.events().map((e) => e.op)).toEqual(["add"]);
  });

  it("writing the same script twice is one notice", async () => {
    const t = setup();
    const content = "#!/bin/bash\necho hi\n";
    await t.call("script_write", { name: "x.sh", content });
    const r = await t.call("script_write", { name: "x.sh", content });
    expect(r).toContain("already holds this text");
    expect(t.matrix.sent).toHaveLength(1);
  });

  it("refuses a schedule that can run more often than every ten minutes", async () => {
    const t = setup();
    await expect(t.call("schedule_add", { ...GOOD, schedule: "*/5 * * * *" })).rejects.toThrow('refused: "*/5 * * * *" can run 5 minutes after its last run; the least is 10 minutes');
    await expect(t.call("schedule_add", { ...GOOD, schedule: "* * * * *" })).rejects.toThrow("the least is 10 minutes");
    await t.call("schedule_add", { ...GOOD, schedule: "*/10 * * * *" });
    expect(t.matrix.sent).toHaveLength(1); // refused ones told nobody and stored nothing
  });

  it("a lead's job may name only its own repositories, in a gate's arguments or a repository script", async () => {
    const t = setup({}, { lead: true });
    await expect(t.call("schedule_add", { ...GOOD, gate: "github-prs --repos org/up --idle-hours 24" })).rejects.toThrow("org/up, which is not one of this agent's repositories");
    await expect(t.call("schedule_add", { ...GOOD, gate: "github-prs --repos org/repo,org/other --idle-hours 24" })).rejects.toThrow("org/other");
    await expect(t.call("schedule_add", { ...GOOD, gate: `repo:org/up@${"c".repeat(40)}:g.sh#${"a".repeat(64)}` })).rejects.toThrow("reads org/up");
    await expect(t.call("schedule_add", { ...GOOD, gate: "github-prs --idle-hours 24" })).rejects.toThrow("needs --repos");
    expect(await t.call("schedule_add", GOOD)).toContain("added stale");
    expect(t.book.active()[0].owner).toBe("lead:demo");
    expect(t.matrix.sent[0].body).toContain("lead:demo adds schedule stale");
  });

  it("limits the number of schedules per agent (project.toml [schedules] max_per_agent, default 10), but a change is not a new one", async () => {
    const t = setup({ "project.toml": readFileSync(join(makeConfigDir(), "project.toml"), "utf8") + "[schedules]\nmax_per_agent = 2\n" });
    await t.call("schedule_add", { ...GOOD, id: "a" });
    await t.call("schedule_add", { ...GOOD, id: "b" });
    await expect(t.call("schedule_add", { ...GOOD, id: "c" })).rejects.toThrow("already has 2 schedules (the most is 2)");
    await t.call("schedule_add", { ...GOOD, id: "b", schedule: "0 9 * * *" });
    await t.call("schedule_remove", { id: "a" });
    await t.call("schedule_add", { ...GOOD, id: "c" });
    expect(t.book.active().map((j) => j.id)).toEqual(["b", "c"]);
    expect(loadConfig(makeConfigDir()).project.schedules).toEqual({ maxPerAgent: 10, scriptTimeoutSeconds: 60, scriptOutputBytes: 1048576 });
  });

  it("configuration jobs cannot be replaced or removed by an agent; the list shows both kinds", async () => {
    const t = setup();
    await expect(t.call("schedule_add", { ...GOOD, id: "fixed" })).rejects.toThrow("a job of the configuration");
    await expect(t.call("schedule_remove", { id: "fixed" })).rejects.toThrow("only the owner removes it");
    await expect(t.call("schedule_remove", { id: "stall-check" })).rejects.toThrow("a job of the configuration");
    await expect(t.call("schedule_remove", { id: "ghost" })).rejects.toThrow("no schedule ghost");
    await t.call("schedule_add", GOOD);
    const list = JSON.parse(await t.call("schedule_list", {}));
    expect(list.configuration).toHaveLength(1);
    expect(list.configuration[0]).toContain("fixed");
    expect(list.made_by_you).toHaveLength(1);
    expect(list.limit).toBe(10);
  });

  it("remove is told to the owner and appended; the active set is derived from the events", async () => {
    const t = setup();
    await t.call("schedule_add", GOOD);
    await t.call("schedule_remove", { id: "stale" });
    expect(t.matrix.sent.map((s) => s.body.split("\n")[0])).toEqual(['superagent adds schedule stale "stale": 0 */3 * * *', 'superagent removes schedule stale']);
    expect(t.book.active()).toEqual([]);
    expect(t.book.events().map((e) => e.op)).toEqual(["add", "remove"]);
  });

  it("when the owner cannot be told, nothing changes", async () => {
    const t = setup();
    t.matrix.send = async () => { throw new Error("matrix down"); };
    await expect(t.call("schedule_add", GOOD)).rejects.toThrow("matrix down");
    expect(existsSync(t.memory.path("schedules/events.jsonl"))).toBe(false);
  });

  it("a subagent job needs a role that returns text", async () => {
    const t = setup();
    await expect(t.call("schedule_add", { ...GOOD, subagent: "reviewer" })).rejects.toThrow("returns a review");
    await expect(t.call("schedule_add", { ...GOOD, subagent: "none" })).rejects.toThrow("no subagent role none");
    expect(await t.call("schedule_add", { ...GOOD, subagent: "triage" })).toContain("added stale");
    expect(t.matrix.sent[0].body).toContain("subagent: triage");
  });
});

describe("script_write and pinned references", () => {
  const SCRIPT = "#!/bin/sh\necho hi\n";

  it("stores the text, returns its sha256 and posts the full text to the owner first", async () => {
    const t = setup();
    const r = await t.call("script_write", { name: "s1.sh", content: SCRIPT });
    const h = sha256(SCRIPT);
    expect(r).toBe(`stored scripts/s1.sh; use it as script:s1.sh#${h}. The owner was told.`);
    expect(readFileSync(t.memory.path("scripts/s1.sh"), "utf8")).toBe(SCRIPT);
    expect(t.matrix.sent[0].body).toBe(`superagent adds script s1.sh (sha256 ${h}); the text is in its memory at scripts/s1.sh.`);
  });

  it("a job must name the script's current hash; changing the script gives a new hash and says what it was", async () => {
    const t = setup();
    await t.call("script_write", { name: "s1.sh", content: SCRIPT });
    const h = sha256(SCRIPT);
    await expect(t.call("schedule_add", { ...GOOD, gate: `script:s1.sh#${"0".repeat(64)}` })).rejects.toThrow(`is ${h}, not ${"0".repeat(64)}`);
    await expect(t.call("schedule_add", { ...GOOD, gate: "script:s1.sh" })).rejects.toThrow("pinned by its hash");
    await expect(t.call("schedule_add", { ...GOOD, gate: `script:nope#${h}` })).rejects.toThrow("no script nope in memory");
    await t.call("schedule_add", { ...GOOD, gate: `script:s1.sh#${h}` });
    const next = "#!/bin/sh\necho changed\n";
    const r = await t.call("script_write", { name: "s1.sh", content: next });
    expect(r).toContain(`Jobs that name ${h} are refused until you update them`);
    expect(t.matrix.sent.at(-1)!.body).toContain(`changes script s1.sh (sha256 ${sha256(next)}, was ${h})`);
  });

  it("refuses a bad name, a text without an interpreter line, and one that is too large", async () => {
    const t = setup();
    await expect(t.call("script_write", { name: "../x", content: SCRIPT })).rejects.toThrow("not a script name");
    await expect(t.call("script_write", { name: "a/b", content: SCRIPT })).rejects.toThrow("not a script name");
    await expect(t.call("script_write", { name: "x", content: "echo hi" })).rejects.toThrow("interpreter line");
    await expect(t.call("script_write", { name: "x", content: "#!/bin/sh\n" + "x".repeat(70_000) })).rejects.toThrow("at most 65536 bytes");
    expect(t.matrix.sent).toEqual([]);
    expect(existsSync(t.memory.path("scripts"))).toBe(false);
  });

  it("a configuration gate file and a repo script are accepted when pinned and own", async () => {
    const t = setup({}, { lead: true });
    await t.call("schedule_add", { ...GOOD, id: "g1", gate: "mine.sh" });
    await t.call("schedule_add", { ...GOOD, id: "g2", gate: `repo:org/repo@${"c".repeat(40)}:ci/g.sh`, prepare: "mine.sh" });
    await expect(t.call("schedule_add", { ...GOOD, id: "g3", gate: "absent.sh" })).rejects.toThrow("not a framework gate");
    await expect(t.call("schedule_add", { ...GOOD, id: "g4", gate: `repo:org/repo@main:ci/g.sh` })).rejects.toThrow("40-hex commit");
    expect(t.book.active().map((j) => j.id)).toEqual(["g1", "g2"]);
  });
});
