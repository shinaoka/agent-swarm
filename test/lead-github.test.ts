import { describe, expect, it } from "vitest";
import { leadGithub } from "../src/tools/context.js";
import { FakeGh } from "./helpers.js";

describe("the lead's narrowed GitHub client (#208, #215)", () => {
  it("exposes the read-only readers the tools call, and no merge or review", async () => {
    const fg = new FakeGh();
    fg.commits.set("abc", { sha: "abc", parents: ["p1"] });
    fg.compares.set("abc...def", { status: "ahead", files: [] });
    const gh: any = leadGithub(fg);
    for (const m of ["pr", "issue", "listOpen", "prChecks", "commitStatuses", "issueComments", "prEvents", "commitDate", "releasesList", "protection", "compare", "commitParents", "tagCommit"]) {
      expect(typeof gh[m], m).toBe("function");
    }
    expect(await gh.commitParents("org/repo", "abc")).toEqual({ sha: "abc", parents: ["p1"] });
    expect(await gh.compare("org/repo", "abc", "def")).toEqual({ status: "ahead", files: [] });
    expect(gh.mergePr).toBeUndefined();
    expect(gh.postReview).toBeUndefined();
  });
});
