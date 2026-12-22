import { describe, expect, it } from "vitest";
import { Ledger, sameArtifact, stepKey } from "../src/ledger/ledger.js";
import { buildLeadTools } from "../src/tools/index.js";
import { FakeGh, FakeMatrix, makeConfigDir, tmp } from "./helpers.js";
import { loadConfig } from "../src/config.js";
import { Memory } from "../src/memory.js";
import { ThreadLog } from "../src/matrix/threadlog.js";

const T0 = new Date("2026-12-22T06:58:00Z");
const FUTURE = "2026-12-23T06:00:00Z"; // 15:00 JST the next day

describe("an owner hold on an issue covers the issue, not one step (#235)", () => {
  it("a title that writes `repo #249` gets the issue key, so a second step for it is refused", () => {
    const a = stepKey({ handle: { repo: "tensor4all/tenferro-sci-rs", issue: 249 }, title: "x" });
    const b = stepKey({ handle: { repo: "tensor4all/tenferro-sci-rs" } as any, title: "tenferro-sci-rs #249: batched plan_many", done_when: { type: "pr_merged", repo: "tensor4all/tenferro-sci-rs" } } as any);
    expect(a).toBe("tensor4all/tenferro-sci-rs#249");
    // the bare form is the same artifact (sameArtifact), which is what the hold check compares
    expect(b).toBe("tenferro-sci-rs#249");
    expect(sameArtifact(a, b)).toBe(true);
    expect(sameArtifact(a, "tensor4all/tenferro-sci-rs#250")).toBe(false);
  });

  it("adding a second step for a held issue is refused, naming the hold and its until (#235)", () => {
    const ledger = new Ledger(tmp(), () => T0, { scope: "lead:a" });
    const { steps } = ledger.createPlan({ title: "triage #249", steps: [{ title: "owner decides", kind: "decision", handle: { repo: "tensor4all/tenferro-sci-rs", issue: 249 }, done_when: { type: "owner_confirms" } }] }, "lead:a");
    ledger.setState(steps[0].id, "waiting", { actor: "lead:a", waiting_on: "owner: do not dispatch before 2026-12-23 15:00 JST", until: FUTURE });
    expect(() => ledger.addStep("p1", { title: "tenferro-sci-rs #249: batched plan_many", done_when: { type: "pr_merged", repo: "tensor4all/tenferro-sci-rs" } } as any, "lead:a"))
      .toThrow(new RegExp(`refused: tenferro-sci-rs#249 already has an open step, p1\\.1 .*held until ${FUTURE}`));
  });

  it("issueHold is the hold, and expired holds are not", () => {
    const ledger = new Ledger(tmp(), () => T0, { scope: "lead:a" });
    const { steps } = ledger.createPlan({ title: "t", steps: [{ title: "hold", kind: "decision", handle: { repo: "o/r", issue: 249 }, done_when: { type: "owner_confirms" } }] }, "lead:a");
    expect(ledger.issueHold("o/r#249", T0)).toBeUndefined(); // todo is not a hold
    ledger.setState(steps[0].id, "waiting", { actor: "lead:a", waiting_on: "owner hold", until: FUTURE });
    expect(ledger.issueHold("o/r#249", T0)?.id).toBe("p1.1");
    expect(ledger.issueHold("o/r#249", new Date("2026-12-23T07:00:00Z"))).toBeUndefined(); // after the until: no hold
  });

  it("worker_request refuses a step whose issue another step holds", async () => {
    const root = tmp();
    const cfg = loadConfig(makeConfigDir());
    const memory = new Memory(root); memory.init();
    const ledger = new Ledger(root, () => T0, { scope: "lead:demo" });
    const matrix = new FakeMatrix();
    const gh = new FakeGh();
    const ctx: any = { cfg, memory, ledger, matrix, gh, reader: gh, threadLog: new ThreadLog(tmp()), clock: () => T0, runId: "r", thread: "$t", actor: "lead:demo", repos: ["o/tenferro-rs"], upstream: [], scratchDir: tmp(), subagents: { start: async () => "s" }, onOwnerReply: () => {} };
    const { steps } = ledger.createPlan({ title: "triage", steps: [
      { title: "hold", kind: "decision", handle: { repo: "o/tenferro-rs", issue: 249 }, done_when: { type: "owner_confirms" } },
      // the real shape: the second step names the issue only in its title ("tenferro-sci-rs #249: …") and its condition
      // waits on a PR that does not exist yet
      { title: "tenferro-rs #249: implement it", kind: "pr", handle: { repo: "o/tenferro-rs" }, done_when: { type: "pr_merged", repo: "o/tenferro-rs" } },
    ] }, "lead:demo");
    ledger.setState(steps[0].id, "waiting", { actor: "lead:demo", waiting_on: "owner hold", until: FUTURE });
    const call = (n: string, a: any) => buildLeadTools(ctx).find((t) => t.name === n)!.execute("id", a) as Promise<any>;
    await expect(call("worker_request", { kind: "claude", repo: "o/tenferro-rs", step: steps[1].id, brief: "implement #249" }))
      .rejects.toThrow(new RegExp(`which step p1\\.1 .*holds until ${FUTURE}`));
    expect(ledger.workerRequests()).toHaveLength(0);
    // after the hold expires the request goes out
    (ctx as any).clock = () => new Date("2026-12-23T07:00:00Z");
    await call("worker_request", { kind: "claude", repo: "o/tenferro-rs", step: steps[1].id, brief: "implement #249" });
    expect(ledger.workerRequests()).toHaveLength(1);
  });
});
