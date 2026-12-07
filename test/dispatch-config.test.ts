import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseDispatch } from "../src/dispatcher/config.js";
import { checkSpawn, WorkerRecord } from "../src/dispatcher/rules.js";
import { DISPATCH_BASE as BASE } from "./helpers.js";

const HOME = "/home/o";
const bad = (from: string, to: string) => () => parseDispatch(BASE.replace(from, to), { home: HOME });

describe("dispatch.toml", () => {
  it("parses the rules of the design, with ~ expanded", () => {
    const c = parseDispatch(BASE, { home: HOME });
    expect(c.callers.superagent).toEqual({ name: "superagent", mayStart: ["claude", "advisor"], maxConcurrent: { claude: 2 }, needsOwner: ["advisor"] });
    expect(c.machines.evo).toMatchObject({ ssh: "agentd@evo", key: "/home/o/.ssh/k" });
    expect(c.kinds.claude.slots).toHaveLength(3);
  });

  it("the shipped example parses", () => {
    parseDispatch(readFileSync("examples/config/dispatch.toml", "utf8"), { home: HOME });
  });

  it("a room id may have no server part (room version 12, which Tuwunel 2.x makes); an alias needs one; anything else is refused", () => {
    const lead = (room: string) => parseDispatch(`${BASE}\n[lead.a]\nrepos = ["o/r"]\nroom = "${room}"\nuser = "@lead-a:x"\n`, { home: HOME });
    expect(lead("!3QmK9ZbYSsIJqTc76plSOksYGyMa4LU5acQ4Lpat0hQ").leads.a.room).toBe("!3QmK9ZbYSsIJqTc76plSOksYGyMa4LU5acQ4Lpat0hQ");
    expect(lead("!abc:localhost").leads.a.room).toBe("!abc:localhost");
    expect(lead("#work:localhost").leads.a.room).toBe("#work:localhost");
    for (const r of ["#work", "abc:localhost", "!", "! abc", "!a b:x"]) expect(() => lead(r), r).toThrow(/room must be a Matrix room id/);
  });

  it("refuses an unknown kind in may_start, max_concurrent and needs_owner", () => {
    expect(bad('may_start = ["claude", "advisor"]', 'may_start = ["claude", "gemini"]')).toThrow(/may_start: unknown kind "gemini"/);
    expect(bad("{ claude = 2 }", "{ gemini = 2 }")).toThrow(/max_concurrent: unknown kind "gemini"/);
    expect(bad('needs_owner = ["advisor"]', 'needs_owner = ["gemini"]')).toThrow(/needs_owner: unknown kind/);
  });

  it("refuses an impossible concurrency", () => {
    for (const n of ["0", "-1", "1.5", "65", '"two"']) expect(bad("{ claude = 2 }", `{ claude = ${n} }`), n).toThrow(/max_concurrent.claude/);
    expect(bad("{ claude = 2 }", "{ claude = 4 }")).toThrow(/can never be reached: kind claude has 3 slot/);
  });

  it("has no working-directory rules: cwd_under and [project] are refused", () => {
    expect(bad("max_concurrent =", 'cwd_under = "~/work/"\nmax_concurrent =')).toThrow(/unknown key "cwd_under"/);
    expect(() => parseDispatch(`[project]\ncwd_root = "/home/o/work"\n${BASE}`, { home: HOME })).toThrow(/unknown key "project"/);
  });

  it("a slot's name is its account's local part: it must be a lower-case name, and used once", () => {
    expect(bad('slots = ["@adv:x"]', 'slots = ["@Adv:x"]')).toThrow(/slot name "Adv" is not a lower-case name/);
    expect(bad('slots = ["@adv:x"]', 'slots = ["@adv:y", "@adv:x"]')).toThrow();
    expect(bad('slots = ["@adv:x"]', 'slots = ["@w1:y"]')).toThrow(/slot name w1 is used twice/);
  });

  it("refuses typos, bad machines, shared slots and unrestricted kinds", () => {
    expect(bad("may_start =", "may_strat =")).toThrow(/unknown key "may_strat"/);
    expect(bad('machine = "evo"', 'machine = "nowhere"')).toThrow(/not a \[machine/);
    expect(bad('ssh = "agentd@evo"', 'ssh = "-oProxyCommand=x"')).toThrow(/ssh must be/);
    expect(bad('slots = ["@adv:x"]', 'slots = ["@w1:x"]')).toThrow(/serves one kind/);
    expect(bad('rooms = ["!r:x"]\n[kind.advisor]', "rooms = []\n[kind.advisor]")).toThrow(/needs rooms or spaces/);
    expect(bad('needs_owner = ["advisor"]', 'needs_owner = ["advisor"]\nmay_start = []')).toThrow();
    expect(() => parseDispatch("x = [", { home: HOME })).toThrow(/not valid TOML/);
    expect(() => parseDispatch(BASE.replace(/\[caller[\s\S]*/, ""), { home: HOME })).toThrow(/no \[caller/);
  });
});

describe("checkSpawn", () => {
  const cfg = parseDispatch(`${BASE}
[lead.lead-a]
repos = ["org/a", "org/a2"]
upstream = ["org/up"]
`, { home: HOME });
  const w = (name: string, kind = "claude", caller = "superagent"): WorkerRecord => ({ name, kind, caller, machine: "evo", profileId: "p", slot: "@w1:x", startedAt: "t" });
  const ask = (o: object, running: WorkerRecord[] = [], caller = "superagent") => checkSpawn(cfg, caller, { kind: "claude", slot: "w1", repos: [], approved: false, ...o }, running);

  it("grants the slot the superagent chose, on its account", () => {
    expect(ask({})).toEqual({ ok: true, account: "@w1:x", needsOwner: false, readOnly: [] });
    expect(ask({ slot: "w3" })).toMatchObject({ ok: true, account: "@w3:x" });
  });
  it("refuses with a reason", () => {
    expect(ask({}, [], "stranger")).toMatchObject({ reason: "unknown_caller" });
    expect(ask({ kind: "codex" })).toMatchObject({ reason: "unknown_kind" });
    expect(ask({}, [w("x"), w("y")])).toMatchObject({ reason: "concurrency_limit" });
    expect(ask({ kind: "advisor", slot: "adv" })).toMatchObject({ reason: "needs_owner" });
    expect(ask({ kind: "advisor", slot: "adv", approved: true })).toMatchObject({ ok: true, needsOwner: true });
  });
  it("a slot that is busy, unknown or on a machine that does not match the kind is refused, each for its own reason", () => {
    expect(ask({}, [w("w1")])).toMatchObject({ reason: "slot_busy" });
    expect(ask({ slot: "nowhere" })).toMatchObject({ reason: "unknown_slot" });
    expect(ask({ slot: "Bad Slot" })).toMatchObject({ reason: "unknown_slot" });
    const wrong: any = ask({ slot: "adv" }); // the advisor's slot is on machine here, kind claude is on evo
    expect(wrong).toMatchObject({ reason: "slot_kind_mismatch" });
    expect(wrong.message).toMatch(/machine here.*machine evo/);
    expect(ask({}, [{ ...w("w1"), endedAt: "t" }])).toMatchObject({ ok: true }); // an ended worker frees its slot
  });
  it("never falls back: a busy slot is refused even when another slot of the kind is free", () => {
    expect(ask({ slot: "w1" }, [w("w1")])).toMatchObject({ ok: false, reason: "slot_busy" });
    expect(ask({ slot: "w2" }, [w("w1")])).toMatchObject({ ok: true, account: "@w2:x" });
  });
  it("repositories: the lead's own are cloned, its upstream for reading only, any other is refused with a reason", () => {
    expect(ask({ lead: "lead-a", repos: ["org/a", "org/a2"] })).toMatchObject({ ok: true, readOnly: [] });
    expect(ask({ lead: "lead-a", repos: ["org/a", "org/up"] })).toMatchObject({ ok: true, readOnly: ["org/up"] });
    const no: any = ask({ lead: "lead-a", repos: ["org/a", "org/other"] });
    expect(no).toMatchObject({ ok: false, reason: "repo_not_allowed" });
    expect(no.message).toContain("org/other");
    expect(ask({ lead: "lead-a", repos: ["org/a", "other/org/a"] })).toMatchObject({ reason: "repo_not_allowed" });
    expect(ask({ repos: ["org/a"] })).toMatchObject({ reason: "unknown_lead" }); // no lead, no repository
    expect(ask({ lead: "lead-z", repos: ["org/a"] })).toMatchObject({ reason: "unknown_lead" });
    expect(ask({ lead: "lead-z" })).toMatchObject({ reason: "unknown_lead" });
  });
});

describe("the lead's name (#75)", () => {
  it("accepts lead-<name> for [lead.<name>], and an unknown lead is unknown_lead, never repo_not_allowed", () => {
    const cfg = parseDispatch(`${BASE}
[lead.a]
repos = ["org/a", "org/a2"]
upstream = ["org/up"]
`, { home: HOME });
    const ask = (o: object) => checkSpawn(cfg, "superagent", { kind: "claude", slot: "w1", repos: [], approved: false, ...o }, []);
    // the spelling every other place uses (Matrix user, memory dir, caller) resolves to the same lead
    expect(ask({ lead: "lead-a", repos: ["org/a"] })).toMatchObject({ ok: true, readOnly: [] });
    expect(ask({ lead: "lead-a", repos: ["org/a2"] })).toMatchObject({ ok: true });
    // a repository outside that lead's list is a repository problem
    expect(ask({ lead: "lead-a", repos: ["org/other"] })).toMatchObject({ ok: false, reason: "repo_not_allowed" });
    // an unknown lead names the leads it knows, and is not a repository problem
    const no: any = ask({ lead: "lead-z", repos: ["org/a"] });
    expect(no).toMatchObject({ ok: false, reason: "unknown_lead" });
    expect(no.message).toContain("the leads are: a");
    // no lead at all, with repositories, is the same class
    expect(ask({ repos: ["org/a"] })).toMatchObject({ ok: false, reason: "unknown_lead" });
  });
});
