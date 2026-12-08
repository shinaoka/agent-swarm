import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Memory } from "../src/memory.js";
import { writeCutOffHandoff } from "../src/handoff.js";

describe("a run cut off by a cap (#81)", () => {
  it("writes what it was about to ask, so the next run does not ask again", () => {
    const m = new Memory(mkdtempSync(join(tmpdir(), "handoff-")));
    writeCutOffHandoff(m, "turns", "## Ask the owner\nMay I merge tenferro-rs#2996?", "2026-12-08T08:00:00Z");
    const h = m.read("handoff.md");
    expect(h).toContain("Cut off by turns");
    expect(h).toContain("May I merge tenferro-rs#2996?");
    expect(h).toContain("do not ask the owner the same thing twice");
    // a second cut appends, it does not replace
    writeCutOffHandoff(m, "cost", "waiting on CI", "2026-12-08T09:00:00Z");
    expect(m.read("handoff.md").match(/Cut off by/g)?.length).toBe(2);
  });
});
