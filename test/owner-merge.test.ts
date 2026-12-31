import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, parseProject } from "../src/config.js";
import { authorHoldFor, authorNeedsOwner, changedPaths, ownerMergeRuleFor, ownerMergeRulesFor, ownerMessageNamesPr, pathMatches, prMatchesOwnerMerge } from "../src/owner-merge.js";
import { makeConfigDir } from "./helpers.js";

describe("the owner_merge configuration (#319)", () => {
  it("parses [[owner_merge]] with and without paths, and refuses a bad entry", () => {
    const dir = makeConfigDir();
    const p = join(dir, "project.toml");
    const base = `name = "d"\n[matrix]\naccount_id = "A"\nowner = "@o:x"\nowner_room = "!r:x"\n[models]\nsuperagent = "ollama-cloud/glm-5.3-flash"\n`;
    expect(parseProject(base + `\n[[owner_merge]]\nrepo = "example/ci"\npaths = [".github/workflows/labels.yml"]\n[[owner_merge]]\nrepo = "example/all"\n`).ownerMerge).toEqual([
      { repo: "example/ci", paths: [".github/workflows/labels.yml"] },
      { repo: "example/all" },
    ]);
    expect(() => parseProject(base + `\n[[owner_merge]]\nrepo = "not a repo"\n`)).toThrow(/owner_merge\.repo/);
    expect(() => parseProject(base + `\n[[owner_merge]]\nrepo = "a/b"\npaths = "x"\n`)).toThrow(/owner_merge\.paths/);
    // the default file has no rule: nothing changes for the swarm
    expect(loadConfig(dir).project.ownerMerge).toBeUndefined();
  });

  it("matches paths and messages the way the rule says", () => {
    expect(changedPaths("diff --git a/.github/workflows/labels.yml b/.github/workflows/labels.yml\n+++ b/x\ndiff --git a/src/a.rs b/src/a.rs")).toEqual([".github/workflows/labels.yml", "src/a.rs"]);
    expect(pathMatches(".github/workflows/labels.yml", ".github/workflows/labels.yml")).toBe(true);
    expect(pathMatches(".github/workflows/labels.yml", ".github/workflows/*.yml")).toBe(true);
    expect(pathMatches("src/a.rs", "src/")).toBe(true);
    expect(pathMatches("other/a.rs", "src/")).toBe(false);
    const rule = { repo: "example/ci", paths: [".github/workflows/labels.yml"] };
    expect(ownerMergeRuleFor([rule], "EXAMPLE/CI")).toBe(rule);
    expect(ownerMergeRuleFor([rule], "example/else")).toBeUndefined();
    expect(prMatchesOwnerMerge(rule, ["src/a.rs", ".github/workflows/labels.yml"])).toBe(true);
    expect(prMatchesOwnerMerge(rule, ["src/a.rs"])).toBe(false);
    expect(prMatchesOwnerMerge({ repo: "example/all" }, ["anything"])).toBe(true); // no paths: every PR
    expect(ownerMessageNamesPr("example/ci#12: merge してよい", "example/ci", 12)).toBe(true);
    expect(ownerMessageNamesPr("merge #12", "example/ci", 12)).toBe(true);
    expect(ownerMessageNamesPr("merge #120", "example/ci", 12)).toBe(false);
    expect(ownerMessageNamesPr("example/ci#13 is fine", "example/ci", 12)).toBe(false);
    expect(ownerMessageNamesPr("other/example/ci#12", "example/ci", 12)).toBe(false);
    expect(existsSync("/nonexistent")).toBe(false);
  });
});

describe("the owner_merge rule by author (#322)", () => {
  it("parses repo = '*' and authors_except, and refuses a bad authors list", () => {
    const base = `name = "d"\n[matrix]\naccount_id = "A"\nowner = "@o:x"\nowner_room = "!r:x"\n[models]\nsuperagent = "ollama-cloud/glm-5.3-flash"\n`;
    expect(parseProject(base + `\n[[owner_merge]]\nrepo = "*"\nauthors_except = ["app/example-bot", "shinaoka"]\n`).ownerMerge).toEqual([{ repo: "*", authorsExcept: ["app/example-bot", "shinaoka"] }]);
    expect(() => parseProject(base + `\n[[owner_merge]]\nrepo = "*"\nauthors_except = "x"\n`)).toThrow(/authors_except/);
  });
  it("all rules for a repository are checked, and the author rule decides by the PR's author", () => {
    const star = { repo: "*", authorsExcept: ["app/example-bot", "shinaoka"] };
    const paths = { repo: "org/repo-a", paths: ["src/a.rs"] };
    expect(ownerMergeRulesFor([star, paths], "org/repo-a")).toEqual([star, paths]);
    expect(ownerMergeRulesFor([star], "org/other")).toEqual([star]);
    expect(ownerMergeRulesFor([paths], "org/other")).toEqual([]);
    expect(authorNeedsOwner(star, "someone")).toBe(true);
    expect(authorNeedsOwner(star, "app/example-bot")).toBe(false);
    expect(authorNeedsOwner(star, "SHINAOKA")).toBe(false);
    expect(authorHoldFor([star], "org/repo-a", "someone")).toMatch(/needs the owner's number: author someone/);
    expect(authorHoldFor([star], "org/repo-a", "shinaoka")).toBeUndefined();
    expect(authorHoldFor([paths], "org/repo-a", "someone")).toBeUndefined();
  });
});
