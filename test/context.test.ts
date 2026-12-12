import { describe, expect, it } from "vitest";
import { tmp } from "./helpers.js";


describe("the open-instructions section of a run's context (#121)", () => {
  it("is one line per instruction, capped, and names the tool that has the rest", async () => {
    const { buildContext } = await import("../src/session.js");
    const { Memory } = await import("../src/memory.js");
    const mem = new Memory(tmp(), { onGitError: () => {} });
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
    expect(section.split("\n").filter((l) => l.startsWith("- ")).every((l) => l.length <= 130)).toBe(true);
    expect(section).not.toContain("x".repeat(150));
  });
});
