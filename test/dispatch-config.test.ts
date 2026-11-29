import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseDispatch } from "../src/dispatcher/config.js";
import { checkSpawn, WorkerRecord } from "../src/dispatcher/rules.js";

const HOME = "/home/o";
export const BASE = `
cwd_root = "/home/o/work"
[koushi]
owner_dir = "/koushi/owner"
[machine.here]
local = true
[machine.evo]
ssh = "agentd@evo"
key = "~/.ssh/k"
[kind.claude]
machine = "evo"
template = "worker"
slots = ["@w1:x", "@w2:x", "@w3:x"]
senders = ["@sa:x"]
rooms = ["!r:x"]
[kind.advisor]
machine = "here"
template = "advisor"
slots = ["@adv:x"]
senders = ["@sa:x"]
rooms = ["!r:x"]
[caller.superagent]
may_start = ["claude", "advisor"]
max_concurrent = { claude = 2 }
cwd_under = "~/work/koushi/"
needs_owner = ["advisor"]
`;
const bad = (from: string, to: string) => () => parseDispatch(BASE.replace(from, to), { home: HOME });

describe("dispatch.toml", () => {
  it("parses the rules of the design, with ~ expanded", () => {
    const c = parseDispatch(BASE, { home: HOME });
    expect(c.callers.superagent).toEqual({ name: "superagent", mayStart: ["claude", "advisor"], maxConcurrent: { claude: 2 }, cwdUnder: "/home/o/work/koushi", needsOwner: ["advisor"] });
    expect(c.machines.evo).toMatchObject({ ssh: "agentd@evo", key: "/home/o/.ssh/k" });
    expect(c.kinds.claude.slots).toHaveLength(3);
  });

  it("the shipped example parses", () => {
    parseDispatch(readFileSync("examples/config/dispatch.toml", "utf8"), { home: HOME });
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

  it("refuses a cwd_under that is relative or outside the allowed root", () => {
    expect(bad('"~/work/koushi/"', '"work/koushi"')).toThrow(/cwd_under must be an absolute path/);
    expect(bad('"~/work/koushi/"', '"/etc"')).toThrow(/outside cwd_root/);
    expect(bad('"~/work/koushi/"', '"/home/o/workshop"')).toThrow(/outside cwd_root/);
    expect(bad('cwd_under = "~/work/koushi/"\n', "")).toThrow(/cwd_under is required/);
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
  const cfg = parseDispatch(BASE, { home: HOME });
  const w = (name: string, kind = "claude", caller = "superagent"): WorkerRecord => ({ name, kind, caller, machine: "evo", profileId: "p", slot: "@w1:x", startedAt: "t" });
  const ask = (o: object, running: WorkerRecord[] = [], caller = "superagent") => checkSpawn(cfg, caller, { kind: "claude", name: "a", approved: false, ...o }, running, HOME);

  it("grants within the rules, defaulting cwd to cwd_under", () => {
    expect(ask({})).toEqual({ ok: true, cwd: "/home/o/work/koushi", needsOwner: false });
    expect(ask({ cwd: "~/work/koushi/pkg/../sub" })).toMatchObject({ ok: true, cwd: "/home/o/work/koushi/sub" });
  });
  it("refuses with a reason", () => {
    expect(ask({}, [], "stranger")).toMatchObject({ reason: "unknown_caller" });
    expect(ask({ kind: "codex" })).toMatchObject({ reason: "unknown_kind" });
    expect(ask({ cwd: "/home/o/work/koushi/../other" })).toMatchObject({ reason: "cwd_outside" });
    expect(ask({ cwd: "rel" })).toMatchObject({ reason: "cwd_not_absolute" });
    expect(ask({ name: "Bad Name" })).toMatchObject({ reason: "bad_name" });
    expect(ask({}, [w("a")])).toMatchObject({ reason: "name_in_use" });
    expect(ask({}, [w("x"), w("y")])).toMatchObject({ reason: "concurrency_limit" });
    expect(ask({ kind: "advisor" })).toMatchObject({ reason: "needs_owner" });
    expect(ask({ kind: "advisor", approved: true })).toMatchObject({ ok: true, needsOwner: true });
  });
});
