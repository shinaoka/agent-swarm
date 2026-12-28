import { describe, expect, it } from "vitest";
import { tmp } from "./helpers.js";


describe("the open-instructions section of a run's context (#121)", () => {
  it("is one line per instruction, capped, and names the tool that has the rest", async () => {
    const { buildContext } = await import("../src/session.js");
    const { Memory } = await import("../src/memory.js");
    const mem = new Memory(tmp());
    for (let i = 0; i < 25; i++) {
      mem.appendJsonl("instructions.jsonl", { event_id: `$e${i}`, body: `instruction ${i}\nsecond line that must not be inlined ${"x".repeat(200)}`, status: "planned", time: new Date().toISOString(), room: "!r:x" });
    }
    const { Ledger } = await import("../src/ledger/ledger.js");
    const text = buildContext({ memory: mem, ledger: new Ledger(tmp(), () => new Date("2026-12-13T00:00:00Z")), threadLog: { read: () => [] } as any, cursors: { value: { handled: [] } } as any }, undefined, []);
    const section = text.split("# Open instructions")[1]?.split("\n\n#")[0] ?? "";
    expect(section).toContain("(25)");
    expect(section).toContain("5 more: instruction_list");
    expect(section.split("\n").filter((l) => l.startsWith("- "))).toHaveLength(20);
    // one line each, and the long body is not inlined
    expect(section.split("\n").filter((l) => l.startsWith("- ")).every((l) => l.length <= 175)).toBe(true);
    expect(section).not.toContain("x".repeat(150));
  });
});


describe("instructions whose work is over, and their age (#187)", () => {
  it("resolves the instruction of a dropped plan and stops listing it; shows asked time, age and STALE", async () => {
    const { buildContext } = await import("../src/session.js");
    const { Memory } = await import("../src/memory.js");
    const { Ledger } = await import("../src/ledger/ledger.js");
    const mem = new Memory(tmp());
    const led = new Ledger(tmp(), () => new Date("2026-12-18T00:00:00Z"));
    mem.appendJsonl("instructions.jsonl", { event_id: "$old", time: "2026-12-16T00:00:00Z", body: "the owner asked for it", status: "open" });
    led.createPlan({ title: "p", instruction: "$old", steps: [{ title: "s", done_when: { type: "owner_confirms" } }] }, "superagent");
    mem.appendJsonl("instructions.jsonl", { event_id: "$old", status: "planned", plan: "p1", time: "2026-12-16T01:00:00Z" });
    const read = (now: string, stale = 24) => buildContext({ memory: mem, ledger: led, threadLog: { read: () => [] } as any, cursors: { value: { handled: [] } } as any }, undefined, [], undefined, new Date(now), "UTC", undefined, stale);
    let text = read("2026-12-18T00:00:00Z");
    // the original message time is shown, not the time the plan was recorded
    expect(text).toContain("$old [planned] asked 2026-12-16 STALE");
    // a longer threshold does not flag it
    expect(read("2026-12-18T00:00:00Z", 72)).toContain("$old [planned] asked 2026-12-16 the owner asked");
    expect(read("2026-12-18T00:00:00Z", 72)).not.toContain("STALE");
    // dropping the plan's only step resolves the instruction; the next context does not list it
    led.setState("p1.1", "dropped", { actor: "superagent", reason: "no longer needed" });
    text = read("2026-12-18T01:00:00Z");
    expect(text).not.toContain("$old [planned]");
    expect(mem.instructions().find((i) => i.event_id === "$old")!.status).toBe("resolved");
  });
});

describe("the run's context is ordered stable to changing (#308)", () => {
  it("puts open steps and instructions before the handoff, and the prefix survives a clock move and a new handoff", async () => {
    const { buildContext } = await import("../src/session.js");
    const { Memory } = await import("../src/memory.js");
    const { Ledger } = await import("../src/ledger/ledger.js");
    const mem = new Memory(tmp());
    const led = new Ledger(tmp(), () => new Date("2026-12-13T00:00:00Z"));
    mem.appendJsonl("instructions.jsonl", { event_id: "$b", body: "second instruction", status: "open", time: "2026-12-12T00:00:00Z" });
    mem.appendJsonl("instructions.jsonl", { event_id: "$a", body: "first instruction", status: "open", time: "2026-12-13T00:00:00Z" });
    led.createPlan({ title: "p", steps: [{ title: "one", done_when: { type: "owner_confirms" } }, { title: "two", done_when: { type: "owner_confirms" } }] }, "lead:demo");
    led.setState("p1.1", "active", { actor: "lead:demo" });
    led.setState("p1.2", "active", { actor: "lead:demo" });
    const deps = { memory: mem, ledger: led, threadLog: { read: () => [] } as any, cursors: { value: { handled: [] } } as any };
    await mem.rewrite("handoff.md", "handoff A\n");
    const a = buildContext(deps, undefined, [], undefined, new Date("2026-12-13T00:00:00Z"));
    await mem.rewrite("handoff.md", "handoff B\n");
    const b = buildContext(deps, undefined, [], undefined, new Date("2026-12-13T04:00:00Z"));
    // order: steps (by id), instructions (by id), handoff, ... Now
    expect(a.indexOf("# Open steps")).toBeLessThan(a.indexOf("# Open instructions"));
    expect(a.indexOf("# Open instructions")).toBeLessThan(a.indexOf("# handoff.md"));
    expect(a).toContain("p1.1 [active]");
    expect(a.indexOf("p1.1 [active]")).toBeLessThan(a.indexOf("p1.2 [active]"));
    // the instructions are in id order, not age order
    expect(a.indexOf("$a [open]")).toBeLessThan(a.indexOf("$b [open]"));
    // the stable part carries no clock time and no relative age
    const stable = a.slice(0, a.indexOf("# handoff.md"));
    expect(stable).not.toMatch(/\b\d+h ago\b/);
    expect(stable).not.toMatch(/\d\d:\d\d/);
    // a new handoff and a later clock leave the prefix up to the handoff identical
    expect(a.slice(0, a.indexOf("# handoff.md"))).toBe(b.slice(0, b.indexOf("# handoff.md")));
  });
});
