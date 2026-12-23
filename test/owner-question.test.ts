import { describe, expect, it } from "vitest";
import { Ledger } from "../src/ledger/ledger.js";
import { stallCheck } from "../src/ledger/stall.js";
import { Memory } from "../src/memory.js";
import { FakeGh, tmp } from "./helpers.js";

const STALL = { activeSilentHours: 6, prReadyHours: 6, ciRedHours: 1, instructionMinutes: 10, questionHours: 3 };

describe("a needs_owner question is delivered and watched (#231)", () => {
  const setup = () => {
    const root = tmp();
    const ledger = new Ledger(root, () => new Date("2026-12-22T04:00:00Z"), { scope: "lead:a" });
    const memory = new Memory(root);
    memory.init();
    const { steps } = ledger.createPlan({ title: "work", steps: [{ title: "merge or wait", done_when: { type: "pr_merged", repo: "org/repo", pr: 12 } }] }, "lead:a");
    return { ledger, memory, step: steps[0] };
  };

  it("records the #sir event on the step; a step with none is reported as undelivered", async () => {
    const { ledger, memory, step } = setup();
    ledger.setState(step.id, "needs_owner", { actor: "lead:a", question: "merge the partial result, or wait for GPU evidence?" });
    ledger.recordQuestion(step.id, { event: "$sir1", at: "2026-12-22T04:00:00.000Z" }, "lead:a");
    const s = ledger.step(step.id)!;
    expect(s.question_event).toBe("$sir1");
    expect(s.question_at).toBe("2026-12-22T04:00:00.000Z");
    // four hours later, delivered and unanswered: one finding, naming the event
    const later = new Date("2026-12-22T08:30:00Z");
    const rep = await stallCheck(ledger, { gh: new FakeGh() as any, packages: { published: async () => false } as any, gate: async () => 0 }, memory, STALL, later);
    const hit = rep.stalled.find((x) => x.kind === "owner_question");
    expect(hit?.detail).toMatch(/needs the owner's answer for 4h/);
    expect(hit?.detail).toContain("$sir1");
    // a fresh question (under the threshold) is quiet
    const soon = new Date("2026-12-22T06:00:00Z");
    const early = await stallCheck(ledger, { gh: new FakeGh() as any, packages: { published: async () => false } as any, gate: async () => 0 }, memory, STALL, soon);
    expect(early.stalled.some((x) => x.kind === "owner_question")).toBe(false);
  });

  it("a question that never reached #sir is reported as undelivered", async () => {
    const { ledger, memory, step } = setup();
    ledger.setState(step.id, "needs_owner", { actor: "lead:a", question: "which scope?" });
    ledger.recordQuestion(step.id, { at: "2026-12-22T04:00:00.000Z", error: "matrix down" }, "lead:a");
    const rep = await stallCheck(ledger, { gh: new FakeGh() as any, packages: { published: async () => false } as any, gate: async () => 0 }, memory, STALL, new Date("2026-12-22T08:30:00Z"));
    const hit = rep.stalled.find((x) => x.kind === "owner_question");
    expect(hit?.detail).toMatch(/never delivered to #sir/);
  });

  it("a question asking for a label the issue already has is reported as settled", async () => {
    const { ledger, memory } = setup();
    const { steps } = ledger.createPlan({ title: "impl", steps: [{ title: "tenferro-rs#3183", kind: "issue", handle: { repo: "org/repo", issue: 3183 }, done_when: { type: "issue_closed", repo: "org/repo", issue: 3183 } }] }, "lead:a");
    const step = steps[0];
    ledger.setState(step.id, "needs_owner", { actor: "lead:a", question: "can you add ai-ready to org/repo#3183?" });
    ledger.recordQuestion(step.id, { event: "$sir2", at: "2026-12-22T04:00:00.000Z" }, "lead:a");
    const gh = new FakeGh();
    (gh as any).issues.set(3183, { repo: "org/repo", number: 3183, title: "t", labels: ["ai-ready"], state: "open" });
    const rep = await stallCheck(ledger, { gh: gh as any, packages: { published: async () => false } as any, gate: async () => 0 }, memory, STALL, new Date("2026-12-22T08:30:00Z"));
    const hit = rep.stalled.find((x) => x.kind === "owner_question");
    expect(hit?.detail).toMatch(/SETTLED/);
    expect(hit?.detail).toContain("org/repo#3183");
  });
});

describe("an undelivered question is reported at once (#244)", () => {
  it("a needs_owner step whose send failed is a finding within minutes, not after the hours threshold", async () => {
    const root = tmp();
    const ledger = new Ledger(root, () => new Date("2026-12-23T09:00:00Z"), { scope: "lead:a" });
    const memory = new Memory(root); memory.init();
    const { steps } = ledger.createPlan({ title: "w", steps: [{ title: "q", kind: "decision", handle: { repo: "o/r", issue: 3 }, done_when: { type: "owner_confirms" } }] }, "lead:a");
    ledger.setState(steps[0].id, "needs_owner", { actor: "lead:a", question: "which scope?" });
    ledger.recordQuestion(steps[0].id, { at: "2026-12-23T09:00:00.000Z", error: "matrix 403 M_FORBIDDEN: sender's membership `leave` is not `join`" }, "lead:a");
    const rep = await stallCheck(ledger, { gh: new FakeGh() as any, packages: { published: async () => false } as any, gate: async () => 0 }, memory, STALL, new Date("2026-12-23T09:02:00Z"));
    const hit = rep.stalled.find((x) => x.kind === "owner_question");
    expect(hit?.detail).toMatch(/never delivered to #sir \(2m\)/);
    expect(hit?.detail).toMatch(/which scope\?/);
  });
});
