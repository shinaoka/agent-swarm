import { describe, expect, it } from "vitest";
import { Ledger } from "../src/ledger/ledger.js";
import { stallCheck } from "../src/ledger/stall.js";
import { Memory } from "../src/memory.js";
import { cycleThrough } from "../src/ledger/flows.js";
import { FakeGh, tmp } from "./helpers.js";

const T0 = new Date("2026-12-24T10:13:00Z");
const STALL = { activeSilentHours: 6, prReadyHours: 6, ciRedHours: 1, instructionMinutes: 10, questionHours: 3 };
const world = () => ({ gh: new FakeGh() as any, packages: { published: async () => false, versions: async () => ({ versions: [] }) } as any, gate: async () => 0 });
const mk = (scope: string, title: string) => {
  const l = new Ledger(tmp(), () => T0, { scope });
  const p = l.createPlan({ title, steps: [{ title: "work", done_when: { type: "tag_exists", repo: "o/r", tag: "v1" } }] }, scope);
  return { l, id: p.steps[0].id };
};

describe("a wait that names another agent's step (#262)", () => {
  it("ends when that step is done, and the waiting step is ready again", async () => {
    const a = mk("lead:a", "waiting work");
    const b = mk("lead:b", "the other side");
    (a.l as any).peers = () => [b.l];
    a.l.setState(a.id, "waiting", { actor: "lead:a", waiting_on: "b finishes", until: "2026-12-25T00:00:00Z", on_step: { agent: "lead:b", step: b.id } } as any);
    const memory = new Memory(tmp()); memory.init();
    // the other side is not done yet: the wait holds
    let rep = await stallCheck(a.l, world() as any, memory, STALL, T0);
    expect(rep.finished.some((s) => s.id === a.id)).toBe(false);
    b.l.setState(b.id, "done", { actor: "program", evidence: "tag v1 exists" });
    rep = await stallCheck(a.l, world() as any, memory, STALL, new Date(T0.getTime() + 60_000));
    expect(rep.finished.map((s) => s.id)).toContain(a.id);
    expect(a.l.step(a.id)!.state).toBe("todo");
    expect(String(a.l.doneEvidence(a.id) ?? "")).toBe("");
  });

  it("wakes the owner when the other step is dropped, and does not close the wait", async () => {
    const a = mk("lead:a", "waiting work");
    const b = mk("lead:b", "the other side");
    (a.l as any).peers = () => [b.l];
    a.l.setState(a.id, "waiting", { actor: "lead:a", waiting_on: "b finishes", until: "2026-12-25T00:00:00Z", on_step: { agent: "lead:b", step: b.id } } as any);
    b.l.setState(b.id, "dropped", { actor: "lead:b", reason: "not wanted" });
    const memory = new Memory(tmp()); memory.init();
    const rep = await stallCheck(a.l, world() as any, memory, STALL, T0);
    const hit = rep.stalled.find((x) => x.kind === "joint_dropped");
    expect(hit?.detail).toMatch(new RegExp(`waits for b/${b.id}, which was dropped \\(not wanted\\)`));
    expect(a.l.step(a.id)!.state).toBe("waiting");
  });

  it("reports a wait that names a step nobody has", async () => {
    const a = mk("lead:a", "waiting work");
    const b = mk("lead:b", "the other side");
    (a.l as any).peers = () => [b.l];
    a.l.setState(a.id, "waiting", { actor: "lead:a", waiting_on: "b", until: "2026-12-25T00:00:00Z", on_step: { agent: "lead:b", step: "p99.9" } } as any);
    const memory = new Memory(tmp()); memory.init();
    const rep = await stallCheck(a.l, world() as any, memory, STALL, T0);
    expect(rep.stalled.find((x) => x.kind === "joint_missing")?.detail).toMatch(/no longer exists/);
  });

  it("finds the circle before a second wait closes it", () => {
    const a = mk("lead:a", "A");
    const b = mk("lead:b", "B");
    (a.l as any).peers = () => [b.l];
    (b.l as any).peers = () => [a.l];
    // A waits for B
    a.l.setState(a.id, "waiting", { actor: "lead:a", waiting_on: "b", until: "2026-12-25T00:00:00Z", on_step: { agent: "lead:b", step: b.id } } as any);
    // B waits for A closes the circle
    const circle = cycleThrough(undefined, b.l, "lead:b", b.id, "lead:a", a.id);
    expect(circle).toContain("b/" + b.id);
    expect(circle).toContain("a/" + a.id);
    // an unrelated wait is not a circle
    const c = mk("lead:c", "C");
    (b.l as any).peers = () => [a.l, c.l];
    expect(cycleThrough(undefined, b.l, "lead:b", b.id, "lead:c", c.id)).toBeUndefined();
  });

  it("a text-only wait loads and behaves as before", async () => {
    const a = mk("lead:a", "waiting work");
    a.l.setState(a.id, "waiting", { actor: "lead:a", waiting_on: "the owner answers", until: "2026-12-25T00:00:00Z" } as any);
    const memory = new Memory(tmp()); memory.init();
    const rep = await stallCheck(a.l, world() as any, memory, STALL, T0);
    expect(rep.stalled.some((x) => x.kind.startsWith("joint"))).toBe(false);
    expect(a.l.step(a.id)!.state).toBe("waiting");
  });
});

describe("the stored wait carries the link (#262)", () => {
  it("setState keeps on_step, and a plain wait keeps none", () => {
    const a = mk("lead:a", "A");
    a.l.setState(a.id, "waiting", { actor: "lead:a", waiting_on: "b", until: "2026-12-25T00:00:00Z", on_step: { agent: "lead:b", step: "p2.1" } } as any);
    expect(a.l.step(a.id)!.waiting).toMatchObject({ on: "b", until: "2026-12-25T00:00:00Z", on_step: { agent: "lead:b", step: "p2.1" } });
    expect(a.l.step(a.id)!.waiting!.since).toMatch(/^\d{4}-\d{2}-\d{2}T/); // #332: when the wait began
    const c = mk("lead:c", "C");
    c.l.setState(c.id, "waiting", { actor: "lead:c", waiting_on: "the owner", until: "2026-12-25T00:00:00Z" } as any);
    expect(c.l.step(c.id)!.waiting?.on_step).toBeUndefined();
  });
});
