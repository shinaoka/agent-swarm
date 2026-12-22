import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../src/ledger/ledger.js";
import { Memory } from "../src/memory.js";
import { stallCheck } from "../src/ledger/stall.js";

const T0 = new Date("2026-12-08T08:00:00Z");
const TH = { activeSilentHours: 6, prReadyHours: 6, ciRedHours: 1, instructionMinutes: 10, questionHours: 3 };
const tmp = () => mkdtempSync(join(tmpdir(), "stall-"));

describe("a red non-required check is not a stall (#80)", () => {
  it("reports ci_red only when a required context is not green", async () => {
    const l = new Ledger(tmp(), () => T0, { scope: "superagent" });
    l.createPlan({ title: "p", steps: [{ title: "wait", kind: "release", done_when: { type: "tag_exists", repo: "tensor4all/tenferro-rs", tag: "v1" } }] }, "superagent");
    const id = l.plans()[0].id + ".1";
    // a stored question (not a wait: #204 makes a wait with a future until quiet until it expires)
    l.setState(id, "needs_owner", { actor: "superagent", question: "the owner's merge?" });
    const memory = new Memory(tmp(), () => T0);
    memory.init();
    const world: any = { gh: {}, packages: { published: async () => false }, gate: async () => 1 };
    // the rollup is red, but every required context is green: tenferro-rs#2996's shape
    l.observed.set(id, { at: T0.toISOString(), pr: { state: "open", draft: false, checks: "failure", reviewDecision: "", requiredChecks: ["a", "b"], requiredRed: [], requiredGreen: ["a", "b"] } } as any);
    const green = await stallCheck(l, world, memory, TH, T0);
    expect(green.stalled.some((s) => s.kind === "ci_red")).toBe(false);
    // a required context turns red: now it is one, and the message names it
    l.observed.set(id, { at: T0.toISOString(), pr: { state: "open", draft: false, checks: "failure", reviewDecision: "", requiredChecks: ["a", "b"], requiredRed: ["b"], requiredGreen: ["a"] } } as any);
    const red = await stallCheck(l, world, memory, TH, T0);
    const ci = red.stalled.find((s) => s.kind === "ci_red") as any;
    expect(ci?.detail).toContain("b");
  });
});

describe("a step that waits is silent until its date (#84, #116)", () => {
  it("is not reported before the date, and is after it", async () => {
    const l = new Ledger(tmp(), () => T0, { scope: "superagent" });
    l.createPlan({ title: "p", steps: [{ title: "wait", kind: "release", done_when: { type: "tag_exists", repo: "tensor4all/tenferro-rs", tag: "v1" } }] }, "superagent");
    const id = l.plans()[0].id + ".1";
    l.setState(id, "waiting", { actor: "superagent", waiting_on: "the author to un-draft", until: new Date(T0.getTime() + 6 * 86400_000).toISOString() });
    const memory = new Memory(tmp(), () => T0);
    memory.init();
    const world: any = { gh: {}, packages: { published: async () => false }, gate: async () => 1 };
    // a draft PR whose only "red" is the absent review verdict
    l.observed.set(id, { at: T0.toISOString(), pr: { state: "open", draft: true, checks: "success", reviewDecision: "", requiredChecks: ["verdict at head"], requiredRed: [], requiredGreen: [] } } as any);
    const rep = await stallCheck(l, world, memory, TH, T0);
    expect(rep.stalled.filter((s) => s.id === id)).toEqual([]);
    // and the park's own date, once due, is reported
    const later = await stallCheck(l, world, memory, TH, new Date(T0.getTime() + 7 * 86400_000));
    expect(later.stalled.some((s) => s.id === id)).toBe(true);
  });
});
