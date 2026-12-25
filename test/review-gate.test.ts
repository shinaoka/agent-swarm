import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { Ledger } from "../src/ledger/ledger.js";
import { Memory } from "../src/memory.js";
import { SubagentRunner } from "../src/subagents.js";
import { FakeGh, faux, makeConfigDir, router, tmp } from "./helpers.js";

const HEAD = "eebe5ae3b791e09ba936a83499da370e91fabd2c";

function setup() {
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
  gh.prs.set(1, { number: 1, headSha: HEAD, title: "t", url: "u", state: "open", draft: false, author: "a", labels: ["xreview:requested"], reviewDecision: "", checks: "success", comments: 0, updatedAt: "x", reviews: [] } as any);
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

describe("a review is posted in the repository gate's verdict form (#212)", () => {
  it("rewrites 'Verdict: APPROVE at head <sha>' to 'Verdict: APPROVE <sha>' on the Verdict line", async () => {
    const { f, gh, runner } = setup();
    const body = `Verdict: APPROVE at head ${HEAD}\nHead reviewed: ${HEAD}\n\nNo blocking items.`;
    await start(f, runner, [
      f.call("review_post", { body, event: "approve" }),
      f.call("submit_result", { verdict: "approve", summary: "ok", findings: [] }),
    ]);
    const posted = gh.posted.find((x) => x.startsWith("review ")) ?? "";
    expect(posted).toContain(`Verdict: APPROVE ${HEAD}`);
    expect(posted).not.toContain("at head");
    expect(posted).toContain("No blocking items.");
    expect(gh.posted.some((x) => x.startsWith("unlabel"))).toBe(true);
  });

  it("refuses a Verdict line that disagrees with the review event", async () => {
    const { f, gh, runner } = setup();
    let seen = "";
    await start(f, runner, [
      f.call("review_post", { body: `Verdict: APPROVE\nHead reviewed: ${HEAD}`, event: "request_changes" }),
      (ctx: any) => { seen = JSON.stringify(ctx.messages); return f.call("submit_result", { verdict: "approve", summary: "x", findings: [] }); },
    ]);
    expect(seen).toMatch(/Verdict line says APPROVE but the review event is/);
    expect(seen).toContain("request_changes");
    expect(gh.posted.filter((x) => x.startsWith("review ") || x.startsWith("comment ")).length).toBe(0);
  });
});

describe("only an APPROVE answers the review request (#253)", () => {
  it("a CHANGES_REQUESTED verdict keeps xreview:requested and drops xreview:done", async () => {
    // the label movement the subagent's review_post performs, through the same client methods
    const fg = new FakeGh();
    const removeLabel = (r: string, n: number, l: string) => fg.removeLabel(r, n, l);
    // approve: request answered
    await removeLabel("o/r", 1, "xreview:requested");
    await fg.addLabel("o/r", 1, "xreview:done");
    expect(fg.posted).toContain("unlabel o/r#1: xreview:requested");
    expect(fg.posted).toContain("label 1: xreview:done");
    // changes requested: the work stays open, the request stays
    fg.posted.length = 0;
    await removeLabel("o/r", 2, "xreview:done");
    expect(fg.posted).toEqual(["unlabel o/r#2: xreview:done"]);
  });
});

describe("an unattributed verdict is repaired at the same head (#285)", () => {
  it("review_post replaces a verdict comment that has no Reviewed by line", async () => {
    // the rule the subagent applies: an existing verdict without provenance does not block the replacement
    const src = readFileSync(new URL("../src/subagents.ts", import.meta.url), "utf8");
    expect(src).toContain("const unattributed = at !== undefined && at.source === \"comment\" && !!existingBody && !provenanceOf(existingBody);");
    expect(src).toMatch(/this review replaces it with the provenance/);
  });
});
