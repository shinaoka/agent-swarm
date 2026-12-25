import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { Ledger } from "../src/ledger/ledger.js";
import { Memory } from "../src/memory.js";
import { SubagentRunner } from "../src/subagents.js";
import { verdictAtHead, verdictProvisional } from "../src/verdicts.js";
import { FakeGh, faux, makeConfigDir, router, tmp } from "./helpers.js";

const HEAD = "c8ba642100000000000000000000000000000000";
const PROVISIONAL = `**Verdict: CHANGES_REQUESTED (provisional — review truncated)**\nHead reviewed: ${HEAD}\n\npartial`;
const FULL = `Verdict: CHANGES_REQUESTED\nHead reviewed: ${HEAD}\n\nfull`;

function setup(existing: Array<{ author: string; commit?: string; state?: string; body: string }> = []) {
  const dir = makeConfigDir({
    "subagents/reviewer.toml": `role = "Review a PR."
model = "faux/m"
tools = ["review_post"]
result = "review"
`,
  });
  const cfg = loadConfig(dir);
  const root = tmp();
  const gh = new FakeGh();
  gh.prs.set(1, { number: 1, headSha: HEAD, title: "t", url: "u", state: "open", draft: false, author: "a", labels: [], reviewDecision: "", checks: "success", comments: 0, updatedAt: "x", reviews: existing } as any);
  const ledger = new Ledger(join(root, "ledger"));
  const f = faux();
  const runner = new SubagentRunner({
    cfg, memory: new Memory(join(root, "mem")), ledger, gh, reader: gh,
    clock: () => new Date("2026-03-01T00:00:00Z"), spend: { add() {}, refusal() { return undefined; }, takeSubagent() { return true; } } as any,
    resolveModel: () => f.reg.getModel(), deliver: () => {}, log: () => {},
    matrix: { send: async () => ({ eventId: "$s" }), getMessage: async () => ({ body: null }) }, roomLog: () => [],
  });
  return { f, gh, ledger, runner };
}

const start = async (f: ReturnType<typeof faux>, runner: SubagentRunner, calls: any[]) => {
  router(f, { parent: [], sub: calls });
  await runner.start({ role: "reviewer", task: "review", parentRun: "run-1", repo: "org/repo", pr: 1 });
  for (const p of [...runner.pending]) await p;
  f.reg.unregister();
};

describe("a provisional verdict is not the head's verdict (#198)", () => {
  it("verdictAtHead skips a provisional comment and review, and reads the full verdict at the same head", () => {
    expect(verdictProvisional(PROVISIONAL)).toBe(true);
    expect(verdictProvisional(FULL)).toBe(false);
    expect(verdictAtHead(HEAD, { comments: [{ author: "a", body: PROVISIONAL }] })).toBeUndefined();
    expect(verdictAtHead(HEAD, { reviews: [{ author: "a", commit: HEAD, state: "CHANGES_REQUESTED", body: PROVISIONAL }] })).toBeUndefined();
    expect(verdictAtHead(HEAD, { comments: [{ author: "a", body: PROVISIONAL }, { author: "a", body: FULL }] })).toMatchObject({ kind: "changes_requested", source: "comment" });
  });

  it("review_post accepts a full verdict at a head whose only verdict is provisional (the incident)", async () => {
    const { f, gh, ledger, runner } = setup([{ author: "agent-swarm-shinaoka[bot]", commit: HEAD, state: "COMMENTED", body: PROVISIONAL }]);
    await start(f, runner, [
      f.call("review_post", { body: FULL, event: "request_changes" }),
      f.call("submit_result", { verdict: "request_changes", summary: "full review", findings: [] }),
    ]);
    expect(gh.posted.filter((x) => x.startsWith("review ")).length).toBe(1);
    expect(gh.posted.some((x) => x.includes("Verdict: CHANGES_REQUESTED") && !x.includes("provisional"))).toBe(true);
    // the full verdict is recorded in the ledger (the merge gate reads it)
    expect(ledger.verdicts("org/repo", 1).length).toBe(1);
  });

  it("a provisional review moves no label and is not recorded as the head's verdict", async () => {
    const { f, gh, ledger, runner } = setup();
    await start(f, runner, [
      f.call("review_post", { body: PROVISIONAL, event: "request_changes" }),
      f.call("submit_result", { verdict: "request_changes", summary: "truncated", findings: [] }),
    ]);
    expect(gh.posted.some((x) => x.includes("provisional"))).toBe(true);
    // no xreview:requested / xreview:done changes, and no ledger verdict at the head
    expect(gh.posted.some((x) => x.startsWith("unlabel") || x.startsWith("label"))).toBe(false);
    expect(ledger.verdicts("org/repo", 1).length).toBe(0);
  });

  it("a provisional review followed by a full one at the same head records only the full verdict", async () => {
    const { f, gh, ledger, runner } = setup();
    await start(f, runner, [
      f.call("review_post", { body: PROVISIONAL, event: "request_changes" }),
      f.call("review_post", { body: FULL, event: "request_changes" }),
      f.call("submit_result", { verdict: "request_changes", summary: "full", findings: [] }),
    ]);
    expect(gh.posted.filter((x) => x.startsWith("review ")).length).toBe(2);
    expect(ledger.verdicts("org/repo", 1).length).toBe(1);
    // only the full verdict moved the labels: a CHANGES_REQUESTED keeps xreview:requested (the new head still needs a
    // review, #253) and only removes xreview:done
    expect(gh.posted.filter((x) => x.startsWith("unlabel")).length).toBe(1);
    expect(gh.posted).toContain("unlabel org/repo#1: xreview:done");
  });
});

describe("a verdict blocked by the PR body can be replaced at the same head (#276)", () => {
  it("supersede=true is the lead's way to replace one; the schema offers it", () => {
    // the option is part of the reviewer's tool, so a second verdict at a head that a body-only fix left in place is possible
    const src = readFileSync(new URL("../src/subagents.ts", import.meta.url), "utf8");
    expect(src).toContain("supersede: Type.Optional(Type.Boolean(");
    expect(src).toMatch(/at\.source !== "comment" && !p\.supersede/);
  });
});
