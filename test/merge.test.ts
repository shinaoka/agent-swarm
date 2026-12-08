import { describe, expect, it } from "vitest";
import { OwnRepoMerger } from "../src/merge.js";

describe("a policy refusal when every listed requirement is met (#81)", () => {
  it("says the cause is not identified instead of printing nothing", async () => {
    const gh = {
      defaultMergeMethod: async () => "squash" as const,
      mergePr: async () => { throw new Error("X Pull request is not mergeable: the base branch policy prohibits the merge."); },
      protection: async () => ({ requiredChecks: ["rustfmt"], requiredApprovals: 0, conversationResolution: false }),
      pr: async () => ({ headSha: "abcdef1234" }),
      prChecks: async () => [{ name: "rustfmt", bucket: "pass" }],
      commitStatuses: async () => [],
    };
    const m = new OwnRepoMerger({ repos: ["org/repo"], gh: gh as any });
    await expect(m.merge({ repo: "org/repo", pr: 9 })).rejects.toThrow(/every required context is green/);
    await expect(m.merge({ repo: "org/repo", pr: 9 })).rejects.toThrow(/not identified here/);
  });
});
