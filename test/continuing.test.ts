import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deltaContext, estimateTokens, headingKey, readStoredSession, sessionMemo, snapshotOf, stripThinking, writeStoredSession } from "../src/continuing.js";

const steps = (lines: string) => `# Open steps (${lines.split("\n").length} of ${lines.split("\n").length})\n${lines}`;
const ctx = (stepsBody: string, handoff: string, now: string, extra = "") => [steps(stepsBody), `# handoff.md\n\n${handoff}`, extra, `# Now\n${now}`].filter(Boolean).join("\n\n");

describe("a continuing session is sent only what changed (#309)", () => {
  it("the first run gets the full context; the next gets a line diff per section and Now", () => {
    const first = ctx("- p1.1 [active] one\n- p1.2 [active] two", "handoff A", "2026-12-28 05:00");
    const d1 = deltaContext(undefined, first);
    expect(d1.text).toBe(first);
    const second = ctx("- p1.1 [active] one\n- p1.2 [done] two\n- p1.3 [active] three", "handoff A", "2026-12-28 05:10");
    const d2 = deltaContext(d1.snapshot, second);
    // only the changed step lines and Now: not the unchanged handoff, not the rest of the steps
    expect(d2.text).toContain("# Changes since your previous run");
    expect(d2.text).toContain("+ - p1.2 [done] two");
    expect(d2.text).toContain("- - p1.2 [active] two");
    expect(d2.text).toContain("+ - p1.3 [active] three");
    expect(d2.text).not.toContain("+ - p1.1 [active] one");
    expect(d2.text).not.toContain("handoff A");
    expect(d2.text).toContain("# Now\n2026-12-28 05:10");
    // nothing changed but the clock: the delta is just Now
    const same = ctx("- p1.1 [active] one\n- p1.2 [done] two\n- p1.3 [active] three", "handoff A", "2026-12-28 05:20");
    const d3 = deltaContext(d2.snapshot, same);
    expect(d3.text).not.toContain("# Open steps");
    expect(d3.text).toContain("# Now\n2026-12-28 05:20");
    // a changed handoff is sent whole
    const h2 = deltaContext(d3.snapshot, ctx("- p1.1 [active] one\n- p1.2 [done] two\n- p1.3 [active] three", "handoff B", "2026-12-28 05:30"));
    expect(h2.text).toContain("# handoff.md\n\nhandoff B");
  });

  it("stores the snapshot and the messages, stripping thinking blocks", () => {
    const dir = mkdtempSync(join(tmpdir(), "cont-"));
    const msgs: any[] = [
      { role: "user", content: "hello", timestamp: 1 },
      { role: "assistant", content: [{ type: "thinking", thinking: "secret" }, { type: "text", text: "answer" }], timestamp: 2, api: "a", provider: "p", model: "m", usage: {}, stopReason: "stop" },
    ];
    const stripped = stripThinking(msgs) as any[];
    expect(stripped[1].content).toEqual([{ type: "text", text: "answer" }]);
    writeStoredSession(dir, { v: 1, updatedAt: "2026-12-28T00:00:00Z", messages: stripped, snapshot: snapshotOf("x") });
    const back = readStoredSession(dir)!;
    expect(back.messages).toEqual(stripped);
    expect(estimateTokens(back.messages)).toBeGreaterThan(0);
    expect(headingKey("# Open steps (3 of 4; 1 waits)")).toBe("# Open steps");
    expect(readStoredSession(join(dir, "missing"))).toBeUndefined();
  });
});

describe("MEMORY.md of a session (#308)", () => {
  it("starts from the current text, sends each change once, and takes the current text again when the session is fresh", () => {
    const a = sessionMemo(undefined, "x\ny", true);
    expect(a).toEqual({ memo: { base: "x\ny", sent: "x\ny" }, text: "" });
    expect(sessionMemo(a.memo, "x\ny", false)).toEqual({ memo: a.memo, text: "" });
    const b = sessionMemo(a.memo, "x\nz", false);
    expect(b.memo).toEqual({ base: "x\ny", sent: "x\nz" });
    expect(b.text).toContain("- y\n+ z");
    expect(b.text).not.toContain("- x");
    expect(sessionMemo(b.memo, "x\nz", false).text).toBe("");
    // back to the first text: the session must hear that too
    expect(sessionMemo(b.memo, "x\ny", false).text).toContain("- z\n+ y");
    // after a compaction the new text is in the system prompt
    expect(sessionMemo(b.memo, "x\nz", true)).toEqual({ memo: { base: "x\nz", sent: "x\nz" }, text: "" });
  });
  it("a session stored before the change has no memo: the current text is its base", () => {
    expect(sessionMemo(undefined, "x", false)).toEqual({ memo: { base: "x", sent: "x" }, text: "" });
  });
});

describe("compaction of a long session (#309)", () => {
  it("summarises the older messages by a model call, keeps the tail verbatim, and stores the full text on disk", async () => {
    const { compactIfNeeded } = await import("../src/continuing.js");
    const { faux, tmp } = await import("./helpers.js");
    const { existsSync, readdirSync } = await import("node:fs");
    const f = faux();
    f.reg.setResponses([f.say("SUMMARY-TEXT")]);
    const dir = tmp();
    const messages: any[] = [
      { role: "user", content: "x".repeat(1_200_000), timestamp: 1 },
      { role: "assistant", content: [{ type: "text", text: "late reply" }], timestamp: 2, api: "a", provider: "p", model: "m", usage: {}, stopReason: "stop" },
    ];
    let handoff = "";
    const out = await compactIfNeeded({ messages, dir, model: f.reg.getModel(), transcriptPath: join(tmp(), "t.jsonl"), now: () => Date.parse("2026-12-28T00:00:00Z"), log: () => {}, writeHandoff: (t) => { handoff = t; } });
    expect(out.compacted).toBe(true);
    // #309 (part 3): the handoff is written at the compaction, from the summary
    expect(handoff).toContain("SUMMARY-TEXT");
    expect(handoff).toContain("handoff");
    expect(out.messages[0].role).toBe("user");
    expect(JSON.stringify(out.messages[0])).toContain("SUMMARY-TEXT");
    expect(JSON.stringify(out.messages)).toContain("late reply"); // the tail is kept word for word
    expect(JSON.stringify(out.messages).length).toBeLessThan(100_000); // the old text is gone from the session
    expect(existsSync(join(dir, "sessions"))).toBe(true);
    expect(readdirSync(join(dir, "sessions")).some((n) => n.startsWith("compacted-"))).toBe(true);
    f.reg.unregister();
  });
});

describe("the size of a session (#330)", () => {
  const call = (timestamp: number, usage: object): any => ({ role: "assistant", content: [{ type: "text", text: "a" }], timestamp, usage, stopReason: "stop" });
  const user = (content: string, timestamp: number): any => ({ role: "user", content, timestamp });

  it("is what the provider counted in the last call, not the length of the text", async () => {
    const { sessionTokens, estimateTokens } = await import("../src/continuing.js");
    const messages = [user("short", 1), call(2, { input: 10, output: 1 }), user("more", 3), call(4, { input: 5_000, cacheRead: 95_000, cacheWrite: 0, output: 200 })];
    expect(sessionTokens(messages)).toBe(100_200);
    expect(sessionTokens([...messages, call(5, { input: 0, output: 0 })])).toBe(100_200); // a failed call reports nothing
    expect(sessionTokens([user("short", 1)])).toBe(estimateTokens([user("short", 1)]));
  });

  it("compacts at the reported size, and not again because of a call from before the compaction", async () => {
    const { compactIfNeeded, sessionTokens } = await import("../src/continuing.js");
    const { faux, tmp } = await import("./helpers.js");
    const f = faux();
    f.reg.setResponses([f.say("SUMMARY-1"), f.say("SUMMARY-2")]);
    const deps = { dir: tmp(), model: f.reg.getModel(), transcriptPath: join(tmp(), "t.jsonl"), now: () => 1_000 };
    const messages = [user("x".repeat(100_000), 1), call(2, { input: 1_000, cacheRead: 119_000, output: 0 })];
    expect((await compactIfNeeded({ ...deps, messages })).compacted).toBe(false); // the default limit
    const limits = { compactAtTokens: 100_000, keepTokens: 10_000 };
    const first = await compactIfNeeded({ ...deps, messages, limits });
    expect(first.compacted).toBe(true);
    expect(first.messages).toHaveLength(2); // the summary and the kept call, which still says 120k
    expect(sessionTokens(first.messages)).toBeLessThan(1_000);
    expect((await compactIfNeeded({ ...deps, messages: first.messages, limits })).compacted).toBe(false);
    // a call after the compaction counts again
    expect((await compactIfNeeded({ ...deps, messages: [...first.messages, call(2_000, { input: 130_000, output: 0 })], limits })).compacted).toBe(true);
    f.reg.unregister();
  });
});

describe("the handoff written at a program stop (#309, part 3)", () => {
  it("writes the last assistant messages of the stored session (no model call), and nothing without a session", async () => {
    const { handoffAtStop, writeStoredSession } = await import("../src/continuing.js");
    const { tmp } = await import("./helpers.js");
    const dir = tmp();
    expect(handoffAtStop({ dir })).toBeUndefined();
    writeStoredSession(dir, { v: 1, updatedAt: "2026-12-30T00:00:00Z", messages: [
      { role: "user", content: "we were doing A, waiting for B", timestamp: 1 } as any,
      { role: "assistant", content: [{ type: "thinking", thinking: "secret" }, { type: "text", text: "STOP-SUMMARY: B is still open" }], timestamp: 2 } as any,
    ] });
    const out = handoffAtStop({ dir });
    expect(out).toContain("STOP-SUMMARY: B is still open");
    expect(out).not.toContain("secret");
  });
});
