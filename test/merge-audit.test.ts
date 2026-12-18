import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { mergeAuditReader } from "../src/merge-audit.js";
import { tmp } from "./helpers.js";

describe("the pr_merge audit reader (#188)", () => {
  it("counts only successful pr_merge lines and re-reads a changed file", () => {
    const f = join(tmp(), "merge-audit.jsonl");
    const read = mergeAuditReader(f);
    expect(read("org/repo", 1)).toBe(false); // no file yet
    writeFileSync(f, [
      JSON.stringify({ route: "pr_merge", repo: "org/repo", pr: 1, result: "merged" }),
      JSON.stringify({ route: "pr_merge", repo: "org/repo", pr: 2, result: "refused: no APPROVE verdict" }),
      "not json",
      JSON.stringify({ route: "pr_merge", repo: "org/repo", pr: 3, result: "merged" }),
    ].join("\n") + "\n");
    expect(read("org/repo", 1)).toBe(true);
    expect(read("org/repo", 2)).toBe(false);
    expect(read("org/repo", 3)).toBe(true);
    expect(read("org/other", 1)).toBe(false);
    writeFileSync(f, JSON.stringify({ route: "pr_merge", repo: "org/repo", pr: 4, result: "merged" }) + "\n");
    expect(read("org/repo", 1)).toBe(false);
    expect(read("org/repo", 4)).toBe(true);
  });
});
