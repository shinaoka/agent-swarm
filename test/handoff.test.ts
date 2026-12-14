import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Memory } from "../src/memory.js";
import { HANDOFF_CAP, writeCutOffHandoff } from "../src/handoff.js";

describe("a run cut off by a cap (#81)", () => {
  it("writes what it was about to ask, so the next run does not ask again", () => {
    const m = new Memory(mkdtempSync(join(tmpdir(), "handoff-")));
    writeCutOffHandoff(m, "turns", "## Ask the owner\nMay I merge tenferro-rs#2996?", "2026-12-08T08:00:00Z");
    const h = m.read("handoff.md");
    expect(h).toContain("Cut off by turns");
    expect(h).toContain("May I merge tenferro-rs#2996?");
    expect(h).toContain("do not ask the owner the same thing twice");
    // a second cut **replaces** the note: only the newest describes a run that has not been read yet, and 55 of them made
    // every run carry 18k tokens of history (#144)
    writeCutOffHandoff(m, "cost", "waiting on CI", "2026-12-08T09:00:00Z");
    const after = m.read("handoff.md");
    expect(after.match(/Cut off by/g)?.length).toBe(1);
    expect(after).toContain("Cut off by cost");
    expect(after).not.toContain("May I merge tenferro-rs#2996?");
  });
});

describe("handoff.md does not grow with its history (#144)", () => {
  it("keeps only the newest cut-off note and stays under the cap after twenty cuts", () => {
    const m = new Memory(mkdtempSync(join(tmpdir(), "handoff-cap-")));
    writeFileSync(m.path("handoff.md"), `# Handoff\n\n${"a long paragraph of what runs. ".repeat(400)}\n`);
    for (let i = 0; i < 20; i++) writeCutOffHandoff(m, "cap of 10 turns", `note ${i} ${"x".repeat(800)}`, `2026-12-13T05:${String(i).padStart(2, "0")}:00Z`);
    const h = m.read("handoff.md");
    expect(h.length).toBeLessThanOrEqual(HANDOFF_CAP + 200);
    expect(h.match(/Cut off by/g)?.length).toBe(1);
    expect(h).toContain("note 19");
  });
});
