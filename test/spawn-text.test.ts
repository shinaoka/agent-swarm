import { describe, expect, it } from "vitest";
import { spawnText } from "../src/dispatcher/client.js";

const base = { name: "w1", kind: "claude", machine: "here", cwd: "/w/w1", account: "@w1:x", repos: ["o/r"] };

describe("what the superagent reads after worker_spawn", () => {
  it("says nothing about leftovers when the slot was clean", () => {
    expect(spawnText(base)).not.toMatch(/ATTENTION/);
  });
  it("reports archived work with its path, the job that left it, the reasons and whom to tell", () => {
    const t = spawnText({ ...base, leftover: { path: "/w/.archive/w1-j7-2026-12-01", previousJob: "j7", leftovers: [{ dir: "repo", reasons: ["uncommitted changes"] }], notify: ["superagent", "lead:a"], message: "slot w1 held unpushed work from job j7; moved to /w/.archive/w1-j7-2026-12-01" } });
    expect(t).toContain("ATTENTION: slot w1 held unpushed work from job j7; moved to /w/.archive/w1-j7-2026-12-01. Found: repo (uncommitted changes). Tell: superagent, lead:a");
    expect(t).toContain("Nothing was deleted.");
  });
});
